# Plan

## REST API Migration from v1 to v2 - User Management Service

### Executive Summary

This plan outlines the migration of a REST API for user management services from v1 to v2, introducing pagination, rate limiting, and improved error responses while maintaining backward compatibility throughout a 3-month transition period. The architecture prioritizes a dual-version approach with gradual traffic migration, comprehensive monitoring, and zero-downtime deployment.

---

## 1. Current State Analysis (v1 Architecture)

### 1.1 Existing Endpoints
- `POST /register` — User registration
- `POST /login` — Authentication (credentials-based)
- `GET /profile/:id` — User profile retrieval
- `PUT /profile/:id` — Profile updates
- `DELETE /profile/:id` — Account deletion
- `POST /logout` — Session termination

### 1.2 Current Technical Stack (Assumptions)
- **API Framework**: Node.js/Express or similar REST framework
- **Database**: Relational (PostgreSQL) or NoSQL (MongoDB)
- **Authentication**: JWT or session-based tokens
- **Error Handling**: Basic HTTP status codes (200, 400, 404, 500)
- **Rate Limiting**: None or basic IP-level limiting
- **Pagination**: Not implemented (returns full result sets)

### 1.3 Identified Gaps in v1
- No pagination mechanism for bulk operations
- Missing rate limiting exposes services to abuse/DoS
- Error responses lack detailed information (no error codes, descriptions)
- No API versioning strategy
- Limited metadata in responses (e.g., total count, page info)

---

## 2. v2 Architecture Design

### 2.1 High-Level Architecture

```
┌─────────────────────────────────────────────────────────┐
│                    Load Balancer                         │
│              (Route by Accept-Version header)            │
└────────────────┬────────────────────────────────────────┘
                 │
      ┌──────────┴──────────┐
      │                     │
      ▼                     ▼
┌──────────────┐      ┌──────────────┐
│   v1 Router  │      │   v2 Router  │
│  (Legacy)    │      │  (New)       │
└──┬───────────┘      └──┬───────────┘
   │                     │
   ▼                     ▼
┌────────────────────────────────────┐
│  API Adapter Layer (Unified Core)  │
│  - Authentication Service          │
│  - User Service                    │
│  - Authorization Middleware        │
│  - Rate Limiter                    │
│  - Pagination Engine               │
│  - Error Formatter                 │
└────┬─────────────────────────────┬─┘
     │                             │
     ▼                             ▼
┌──────────────────┐       ┌──────────────────┐
│  User Repository │       │  Cache Layer     │
│  (Data Access)   │       │  (Redis)         │
└────────┬─────────┘       └──────────────────┘
         │
         ▼
    ┌─────────┐
    │ Database│
    └─────────┘
```

### 2.2 Core Components

#### 2.2.1 Load Balancer / API Gateway
- **Responsibility**: Route requests to v1 or v2 based on `Accept-Version` header, query parameter, or URL path prefix
- **Implementation**: Nginx/HAProxy or cloud-native API Gateway
- **Config**:
  ```
  Accept-Version: application/vnd.api+v1+json  → v1 Router
  Accept-Version: application/vnd.api+v2+json  → v2 Router
  /api/v1/*                                    → v1 Router
  /api/v2/*                                    → v2 Router
  ```

#### 2.2.2 v1 Router (Legacy)
- **Responsibility**: Handle v1 requests with original behavior
- **Implementation**: Unchanged endpoint signatures and responses
- **Output Transform**: Optional wrapper to include v2 metadata (metadata opt-in flag)
- **Deprecation Header**: Include `Deprecation: true` and `Sunset` header in responses

#### 2.2.3 v2 Router (New)
- **Responsibility**: Route v2 requests with new features
- **Endpoints**:
  ```
  POST   /api/v2/users/register
  POST   /api/v2/users/login
  GET    /api/v2/users/:id
  PUT    /api/v2/users/:id
  DELETE /api/v2/users/:id
  POST   /api/v2/users/:id/logout
  GET    /api/v2/users              (new: list all users with pagination)
  ```
- **Query Parameters**:
  - `page` — Page number (default: 1)
  - `page_size` or `limit` — Items per page (default: 20, max: 100)
  - `sort_by` — Field to sort by (e.g., `created_at`, `-updated_at`)
  - `filter` — JSON filter object (URL-encoded)

#### 2.2.4 Authentication Service
- **Responsibility**: Centralized token generation, validation, refresh
- **Features**:
  - JWT generation with version claim: `{ version: "v2", ... }`
  - Token introspection
  - Refresh token rotation
  - Session invalidation
- **Data Flow**:
  - v1 tokens: Not valid for v2 (require re-login or token refresh endpoint)
  - v2 tokens: Valid for all v2 operations; backward-compatible with v1 if v1 router accepts upgraded tokens

#### 2.2.5 Rate Limiter Middleware
- **Responsibility**: Enforce rate limits per client, tenant, or user
- **Implementation**: Redis-backed token bucket or sliding window counter
- **Tiers** (configurable):
  ```
  Anonymous:     100 req/hour
  Authenticated: 1,000 req/hour per user
  Premium:       10,000 req/hour per user
  Admin:         Unlimited
  ```
- **Response Headers** (RFC 6585):
  ```
  RateLimit-Limit:       1000
  RateLimit-Remaining:   999
  RateLimit-Reset:       1647123456
  Retry-After:           60
  ```
- **Enforcement**:
  - Applied at v2 Router level
  - v1 Router: Optional (backward-compatible flag)
  - Returns `429 Too Many Requests` when limit exceeded

#### 2.2.6 Pagination Engine
- **Responsibility**: Parse pagination params, execute queries with LIMIT/OFFSET or cursor-based pagination
- **Offset-based Pagination** (initial v2):
  ```
  GET /api/v2/users?page=2&page_size=20

  Response:
  {
    "data": [ { user1 }, { user2 }, ... ],
    "meta": {
      "page": 2,
      "page_size": 20,
      "total_count": 543,
      "total_pages": 28,
      "has_next": true,
      "has_prev": true
    },
    "links": {
      "self": "/api/v2/users?page=2&page_size=20",
      "first": "/api/v2/users?page=1&page_size=20",
      "last": "/api/v2/users?page=28&page_size=20",
      "next": "/api/v2/users?page=3&page_size=20",
      "prev": "/api/v2/users?page=1&page_size=20"
    }
  }
  ```
- **Cursor-based Pagination** (future v2.1):
  ```
  GET /api/v2/users?cursor=eyJpZCI6IDUwMH0&page_size=20

  Response includes:
  "links": {
    "next_cursor": "eyJpZCI6IDUyMH0"
  }
  ```
- **Query Optimization**:
  - Add index on sort columns: `(created_at DESC, id DESC)`
  - Lazy-load count for large datasets (async meta endpoint option)

#### 2.2.7 Error Formatter Middleware
- **Responsibility**: Standardize error responses across v1 and v2
- **v1 Error Response** (preserved):
  ```json
  {
    "message": "User not found"
  }
  ```
- **v2 Error Response** (enhanced):
  ```json
  {
    "error": {
      "code": "USER_NOT_FOUND",
      "message": "User with ID 123 not found",
      "status": 404,
      "timestamp": "2026-03-18T10:30:00Z",
      "request_id": "req-12345-abc",
      "details": {
        "user_id": "123",
        "searchedIn": "primary_database"
      }
    }
  }
  ```
- **Error Code Registry**:
  ```
  USER_NOT_FOUND (404)
  INVALID_CREDENTIALS (401)
  DUPLICATE_EMAIL (409)
  VALIDATION_ERROR (400)
  RATE_LIMIT_EXCEEDED (429)
  INTERNAL_SERVER_ERROR (500)
  INVALID_TOKEN (401)
  TOKEN_EXPIRED (401)
  INSUFFICIENT_PERMISSIONS (403)
  ```

#### 2.2.8 API Adapter (Unified Core)
- **Responsibility**: Business logic layer serving both v1 and v2
- **Services**:
  - `UserService`: CRUD operations, validation
  - `AuthService`: Token lifecycle, session management
  - `AuthorizationService`: Role-based access control (RBAC)
- **Design**:
  - Router calls adapter with versioned request context
  - Adapter returns version-agnostic response object
  - Router transforms response for client

#### 2.2.9 Cache Layer (Redis)
- **Responsibility**: Reduce database load, improve latency
- **Cached Data**:
  - User profiles (TTL: 5 min, invalidate on update)
  - Authentication tokens (TTL: token expiry)
  - Rate limit counters (TTL: window duration)
  - Permission sets (TTL: 15 min)
- **Invalidation Strategy**:
  - Cache-aside (lazy load)
  - Event-driven invalidation (publish to Redis channel on user update)

#### 2.2.10 User Repository (Data Access)
- **Responsibility**: Database operations with versioning support
- **Schema Evolution**:
  - v1 schema: `users(id, email, password_hash, name, created_at, updated_at)`
  - v2 schema: Add `api_version`, `last_login_at`, `login_count` for analytics
  - Use schema migration: Add columns as nullable, default to v1 behavior
- **Indexes**:
  - `(email)` — Login queries
  - `(created_at DESC, id DESC)` — Pagination
  - `(updated_at DESC, id DESC)` — Sort by last updated

---

## 3. Data Flow Diagrams

### 3.1 Registration Flow (v1 vs v2)

#### v1 Registration
```
Client
  ├─ POST /register {email, password, name}
  │
  └─ v1 Router
      └─ UserService.register()
          ├─ Validate input
          ├─ Hash password
          ├─ INSERT users table
          └─ Return { id, email, name }
```

#### v2 Registration
```
Client
  ├─ POST /api/v2/users/register {email, password, name}
  │
  └─ v2 Router
      ├─ Rate Limiter (100/hour anonymous)
      └─ UserService.register()
          ├─ Validate input (stronger: email format, password strength)
          ├─ Hash password (bcrypt rounds: 12)
          ├─ INSERT users table + api_version='v2'
          ├─ Generate JWT with { version: 'v2', ... }
          ├─ Publish event: user.registered
          └─ Return response with meta wrapper
```

### 3.2 Authentication Flow

#### v1 Login
```
Client
  ├─ POST /login {email, password}
  │
  └─ v1 Router
      └─ AuthService.login()
          ├─ SELECT * FROM users WHERE email=?
          ├─ Verify password
          ├─ Generate token (if session-based: CREATE session)
          └─ Return { token, user_id }
```

#### v2 Login
```
Client
  ├─ POST /api/v2/users/login {email, password}
  │
  └─ v2 Router
      ├─ Rate Limiter (100/hour anonymous)
      └─ AuthService.login()
          ├─ SELECT * FROM users WHERE email=?
          ├─ Verify password
          ├─ Check if account locked (after N failed attempts)
          ├─ Generate JWT (version='v2', expires_in=3600)
          ├─ Generate refresh token (expires_in=86400)
          ├─ UPDATE users SET last_login_at=NOW(), login_count++
          ├─ Invalidate cache: users:{user_id}
          ├─ Publish event: user.login_success or user.login_failed
          └─ Return {
               data: { token, refresh_token, user { id, email, name } },
               meta: { issued_at, expires_at, version: 'v2' }
             }
```

### 3.3 Profile Retrieval with Caching

```
Client
  ├─ GET /api/v2/users/123
  ├─ Authorization: Bearer <jwt_v2>
  │
  └─ v2 Router
      ├─ AuthMiddleware.verify() — Check JWT version, exp, signature
      ├─ RateLimiter (1000/hour authenticated)
      ├─ AuthorizationMiddleware — Check if self-access or admin
      │
      └─ UserService.getById(123)
          ├─ Cache lookup: HGET users:123
          │  ├─ HIT: Return cached { id, email, name, ... }
          │  └─ MISS:
          │      ├─ SELECT * FROM users WHERE id=123
          │      ├─ HMSET users:123 { id, email, ... } EX 300
          │      └─ Return { id, email, ... }
          │
          └─ ResponseFormatter.v2()
              └─ Return {
                   data: { id, email, name, created_at, updated_at },
                   meta: { version: 'v2', timestamp, request_id }
                 }
```

### 3.4 Paginated Users List (v2 Only)

```
Client
  ├─ GET /api/v2/users?page=1&page_size=20&sort_by=-created_at
  ├─ Authorization: Bearer <jwt_v2>
  │
  └─ v2 Router
      ├─ AuthMiddleware.verify() — Require admin or service role
      ├─ RateLimiter (1000/hour authenticated)
      │
      └─ PaginationEngine.paginate()
          ├─ Parse params: page=1, limit=20, sort_col=created_at, sort_dir=DESC
          ├─ Validate: limit ≤ 100
          ├─ Build query: SELECT ... FROM users ORDER BY created_at DESC LIMIT 20 OFFSET 0
          ├─ Count total: SELECT COUNT(*) FROM users (async if > 1M rows)
          │
          └─ UserService.list()
              ├─ Execute query
              ├─ Fetch from cache if available (cache entire page)
              └─ Return {
                   data: [ { user1 }, { user2 }, ... ],
                   meta: {
                     page: 1,
                     page_size: 20,
                     total_count: 543,
                     total_pages: 28,
                     has_next: true,
                     has_prev: false
                   },
                   links: { self, first, last, next, prev }
                 }
```

---

## 4. Integration Points

### 4.1 Database Integration
- **Single Schema**: v1 and v2 share same database tables
- **Migration Strategy**:
  - Phase 1: Add v2-specific columns (`api_version`, `last_login_at`, `login_count`) as nullable
  - Phase 2: Backfill data for existing v1 users (api_version='v1')
  - Phase 3: No deprecation of v1 schema (backward compatible indefinitely)
- **Connection Pooling**: Shared pool with size 20 (v1) + 20 (v2) = 40
- **Transactions**: Maintain ACID guarantees across versions

### 4.2 Cache Integration (Redis)
- **Shared Cache Instance**: Both v1 and v2 use same Redis
- **Key Namespace**:
  ```
  users:{id}              — User profile (v1 + v2)
  token:{token_hash}      — Token validation cache (v2)
  ratelimit:{client_id}   — Rate limit counter (v2)
  session:{session_id}    — Session data (v1)
  ```
- **Invalidation Events**: Publish to `cache:invalidate` channel
  - Subscriber updates both v1 and v2 caches

### 4.3 Authentication Service Integration
- **Token Compatibility**:
  - v1 tokens (if JWT-based): No version claim, default to v1 behavior
  - v2 tokens: Explicit `version='v2'` claim, enhanced payload
  - Refresh endpoint: `POST /api/v2/users/refresh` accepts v1 or v2 tokens, returns v2 token
- **Session Management**:
  - v1: Session-based (cookie store or Redis sessions)
  - v2: Token-based (JWT with refresh token rotation)
  - Parallel support: Both work simultaneously during transition

### 4.4 Event System Integration
- **Event Publisher**: Publish to message queue (RabbitMQ, Kafka, or Redis PubSub)
- **Events Emitted**:
  ```
  user.registered          — { user_id, email, api_version, timestamp }
  user.login_success       — { user_id, ip_address, user_agent, api_version }
  user.login_failed        — { email, reason, ip_address, api_version }
  user.profile_updated     — { user_id, changed_fields, api_version }
  user.account_deleted     — { user_id, api_version, timestamp }
  ```
- **Subscribers**:
  - Analytics service: Track usage metrics
  - Audit service: Log all events for compliance
  - Cache invalidator: Update Redis on user changes
  - Email service: Send verification, password reset emails

### 4.5 Monitoring & Observability Integration
- **Metrics Export** (Prometheus format):
  ```
  api_requests_total{version="v1|v2", endpoint, status}
  api_request_duration_seconds{version, endpoint}
  rate_limit_violations_total{client_id, tier}
  database_query_duration_seconds{query_type, table}
  cache_hits_total{resource_type}
  cache_misses_total{resource_type}
  ```
- **Logging**:
  - Structured logs (JSON) with `request_id`, `version`, `user_id`, `duration_ms`
  - Log level by severity: DEBUG, INFO, WARN, ERROR
  - Centralized aggregation (ELK Stack, Splunk, or CloudWatch)
- **Tracing** (OpenTelemetry):
  - Trace requests across v1/v2 routers, services, database, cache
  - Export to Jaeger or similar

---

## 5. Migration Strategy (3-Month Timeline)

### 5.1 Month 1: Development & Internal Testing

#### Week 1: Setup Infrastructure
- **Goals**:
  - Deploy v2 router in staging
  - Set up Redis cache for v2
  - Implement rate limiter
- **Tasks**:
  - Infrastructure: Create v2 service in Kubernetes/ECS
  - Database: Run schema migration (add nullable columns)
  - Caching: Configure Redis for v2
- **Deliverables**:
  - v2 API skeleton with `/register`, `/login`, `/profile/:id` endpoints
  - Rate limiter middleware (config: 100 req/hour anonymous)
  - Error formatter for v2
- **Testing**: Unit tests for each component; integration tests with mock database

#### Week 2: Implement Core Features
- **Goals**:
  - Implement all v2 endpoints
  - Add pagination engine
  - Add authentication middleware
- **Tasks**:
  - API endpoints: `/users/register`, `/users/login`, `/users/:id`, `/users` (list)
  - Pagination: Offset-based with LIMIT/OFFSET
  - Auth: JWT generation, validation, refresh token
  - Error handling: Standardized v2 error responses
- **Testing**: E2E tests with real database (staging)
- **Code Review**: Internal team review, architecture approval

#### Week 3-4: Performance Tuning & Documentation
- **Goals**:
  - Optimize database queries
  - Document API contracts
  - Prepare client migration guide
- **Tasks**:
  - Database indexing: Add (created_at, id) index
  - Query optimization: Explain analyze for pagination queries
  - Documentation: OpenAPI 3.0 spec for v2
  - Migration guide: Breaking changes, new features, upgrade path
- **Testing**: Load testing with k6 or JMeter (target: 1000 RPS)
- **Deliverables**:
  - API documentation
  - Client migration guide
  - Performance baseline report

### 5.2 Month 2: Staged Rollout & Monitoring

#### Week 1: Canary Deployment (5% Traffic)
- **Goals**:
  - Deploy v2 to production with 5% traffic
  - Monitor error rates, latency
  - Validate functionality with real users
- **Tasks**:
  - Deploy v2 router alongside v1 (Kubernetes canary or load balancer weight)
  - Enable metrics: Request count, error rate, latency
  - Set up alerts for: Error rate > 1%, Latency p99 > 500ms
- **Monitoring**:
  - Dashboard: v1 vs v2 comparison (throughput, errors, latency)
  - Alert: Slack notification on anomalies
  - Runbook: Escalation procedure if v2 fails
- **Success Criteria**:
  - Error rate < 0.1%
  - Latency p99 < 300ms
  - No increase in database connection errors

#### Week 2: Expand Traffic (25%)
- **Goals**:
  - Increase to 25% traffic after resolving Week 1 issues
  - Validate rate limiting effectiveness
- **Tasks**:
  - Adjust traffic percentage in load balancer/API gateway
  - Monitor for rate limit false positives
  - Collect feedback from internal clients (engineers, partners)
- **Validation**:
  - Verify pagination performance with large result sets
  - Confirm rate limit headers are correct
  - Check cache hit rates (target: 80%+)

#### Week 3: Expand Traffic (50%)
- **Goals**:
  - Run 50% traffic to v2
  - Begin customer communication about transition
- **Tasks**:
  - Deploy in-app banner: "Upgrade your integration to API v2"
  - Send email to API users: Sunset date (30 days before final v1 cutoff)
  - Provision API keys with rate limit tier (based on usage)

#### Week 4: Expand Traffic (75%)
- **Goals**:
  - Drive remaining users to v2
  - Support customer migrations
- **Tasks**:
  - Offer migration support: Office hours, Slack channel
  - Proactive outreach to high-volume API users
  - Monitor v1 traffic decline
- **Target**: v1 < 25% of traffic by end of Month 2

### 5.3 Month 3: Final Cutover & Sunsetting

#### Week 1: Traffic Shift (90%)
- **Goals**:
  - Achieve 90% v2 traffic
  - Prepare for v1 sunsetting
- **Tasks**:
  - Final v1 API user outreach
  - Provide migration support for remaining users
  - Prepare v1 sunset date: 30 days out

#### Week 2-3: Monitor & Support
- **Goals**:
  - Support final customer migrations
  - Ensure v2 stability
- **Tasks**:
  - Active support channel (Slack, email)
  - Publish migration success stories
  - Gather feedback for v2.1 roadmap

#### Week 4: v1 Sunsetting
- **Goals**:
  - Sunset v1 API (return 410 Gone or 400 with deprecation message)
- **Tasks**:
  - Disable v1 endpoints after final grace period
  - Return 410 Gone with migration link: "API v1 is deprecated. Migrate to v2 at https://docs.example.com/v2-migration"
  - Monitor for stragglers (v1 requests)
  - Archive v1 code (git tag: `v1-sunsetted-20260618`)

---

## 6. Backward Compatibility Strategy

### 6.1 Dual-Version Operation

#### Request Routing
```
Accept-Version Header:
  - application/vnd.api+v1+json  → v1 Router
  - application/vnd.api+v2+json  → v2 Router
  - (no header)                  → Default to v1 (or v2 after cutover)

URL Path:
  - /api/v1/*                    → v1 Router
  - /api/v2/*                    → v2 Router
```

#### Response Wrapping (Optional v1→v2 Bridge)
v1 Router can return v2-style responses if client requests it:
```
GET /register with header X-Include-V2-Meta: true
Response:
{
  // v1 format
  "id": "123",
  "email": "user@example.com",

  // v2 metadata added
  "_meta": {
    "version": "v2",
    "timestamp": "2026-03-18T10:30:00Z",
    "request_id": "req-12345"
  }
}
```

### 6.2 Database Schema Compatibility
- **No Breaking Changes**: v1 schema columns remain unchanged
- **Additive Only**: New columns added with default/nullable values
- **Versioned Queries**:
  ```sql
  SELECT * FROM users WHERE api_version = 'v1';  -- Legacy data
  SELECT * FROM users WHERE api_version = 'v2';  -- New data
  ```

### 6.3 Token Compatibility
- **v1 Tokens**: Accepted by v1 router, rejected by v2 (401 Unauthorized)
- **Token Refresh Endpoint** (v2):
  ```
  POST /api/v2/users/refresh
  Body: { refresh_token: "old_v1_token" }
  Response: { token: "new_v2_jwt", expires_in: 3600 }
  ```
- **Grace Period**: For 3 months, v1 token refresh endpoint available

### 6.4 Error Response Compatibility
- **v1 Errors**: Preserved format `{ "message": "..." }`
- **v2 Errors**: Enhanced format `{ "error": { "code": "...", ... } }`
- **v1 Clients**: Ignore `error` field (use `message`)
- **v2 Clients**: Use `error.code` for structured handling

---

## 7. Implementation Details

### 7.1 Rate Limiting Configuration

#### Token Bucket Algorithm
```typescript
// Redis Lua script for atomic rate limit check
const rateLimitScript = `
  local client_id = KEYS[1]
  local limit = tonumber(ARGV[1])
  local window = tonumber(ARGV[2])
  local current = redis.call('INCR', client_id)
  if current == 1 then
    redis.call('EXPIRE', client_id, window)
  end
  return {current, redis.call('TTL', client_id)}
`;

// Middleware
function rateLimitMiddleware(tier = 'anonymous') {
  const limits = {
    anonymous: { limit: 100, window: 3600 },
    authenticated: { limit: 1000, window: 3600 },
    premium: { limit: 10000, window: 3600 }
  };

  return async (req, res, next) => {
    const clientId = req.user?.id || req.ip;
    const { limit, window } = limits[tier];
    const [current, ttl] = await redis.eval(rateLimitScript, 1, clientId, limit, window);

    res.set('RateLimit-Limit', limit);
    res.set('RateLimit-Remaining', Math.max(0, limit - current));
    res.set('RateLimit-Reset', Math.ceil(Date.now() / 1000) + ttl);

    if (current > limit) {
      res.set('Retry-After', ttl);
      return res.status(429).json({
        error: {
          code: 'RATE_LIMIT_EXCEEDED',
          message: `Rate limit exceeded: ${limit} requests per ${window}s`,
          retry_after: ttl
        }
      });
    }

    next();
  };
}
```

### 7.2 Pagination Query Optimization

#### Keyset-Based Offset (Optimization)
Instead of OFFSET (which scans all rows):
```sql
-- Traditional (slow for page=100):
SELECT * FROM users ORDER BY created_at DESC LIMIT 20 OFFSET 2000;

-- Keyset (fast):
SELECT * FROM users
WHERE created_at < ? OR (created_at = ? AND id < ?)
ORDER BY created_at DESC, id DESC
LIMIT 20;
```

#### Implementation
```typescript
async function paginateUsers(req) {
  const { page = 1, page_size = 20, cursor = null } = req.query;

  if (cursor) {
    // Cursor-based: decode cursor to get (created_at, id)
    const [createdAt, id] = decodeCursor(cursor);
    const rows = await db.query(`
      SELECT * FROM users
      WHERE created_at < ? OR (created_at = ? AND id < ?)
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `, [createdAt, createdAt, id, page_size + 1]);
  } else {
    // Offset-based: for page < 10
    const offset = (page - 1) * page_size;
    const rows = await db.query(`
      SELECT * FROM users
      ORDER BY created_at DESC, id DESC
      LIMIT ? OFFSET ?
    `, [page_size + 1, offset]);
  }

  const hasMore = rows.length > page_size;
  const data = rows.slice(0, page_size);
  const nextCursor = hasMore ? encodeCursor(data[data.length - 1]) : null;

  return { data, meta: { page, page_size, next_cursor: nextCursor } };
}
```

### 7.3 Cache Invalidation Pattern

#### Event-Driven Invalidation
```typescript
// When user profile updated
async function updateUserProfile(userId, updates) {
  const user = await db.users.update(userId, updates);

  // Invalidate cache
  await redis.del(`users:${userId}`);

  // Publish invalidation event
  await redis.publish('cache:invalidate', JSON.stringify({
    resource: 'users',
    id: userId,
    action: 'update'
  }));

  // Publish domain event
  await eventBus.publish('user.profile_updated', {
    user_id: userId,
    changed_fields: Object.keys(updates),
    timestamp: new Date()
  });

  return user;
}
```

---

## 8. Monitoring & Alerting

### 8.1 Key Metrics Dashboard
```
Metric                          | Threshold  | Alerting
────────────────────────────────┼────────────┼──────────
Request Volume (v1 vs v2)       | Trend      | Monitor ratio
Error Rate by Version           | > 1%       | Critical
Latency p99 by Version          | > 500ms    | Warning
Rate Limit Violations           | > 10/min   | Informational
Cache Hit Rate                  | < 70%      | Warning
Database Connection Pool Usage  | > 80%      | Warning
JWT Token Refresh Errors        | > 0.1%     | Critical
```

### 8.2 Alert Rules
```yaml
alerts:
  - name: V2ErrorRateHigh
    expr: rate(api_requests_total{version="v2", status=~"5.."}[5m]) > 0.01
    for: 5m
    action: Slack #incident, Page on-call

  - name: V1TrafficStuck
    expr: rate(api_requests_total{version="v1"}[5m]) > 0.5
    for: 30m
    annotation: "v1 still receiving >50% traffic; migration lagging"

  - name: RateLimitFalsePositives
    expr: rate(api_rate_limit_violations_total[5m]) > 10
    for: 10m
    action: Check legitimate user IP whitelist
```

### 8.3 Runbook Examples
```markdown
# Response: V2 Error Rate High (>1%)

1. Check error logs: `kubectl logs -l version=v2`
2. Identify top error codes: `sum by (error_code) rate(api_errors_total[5m])`
3. Common causes:
   - Database connection timeout: Check connection pool
   - Cache failure: Check Redis availability
   - Upstream service (auth): Check auth service health
4. Actions:
   - If database: Scale DB read replicas
   - If cache: Fail open (skip cache for 5 min)
   - If auth: Route to v1 as fallback (manual switch)
```

---

## 9. Risk Management & Rollback Plan

### 9.1 Identified Risks

| Risk | Likelihood | Impact | Mitigation |
|------|-----------|--------|-----------|
| Rate limiting blocks legitimate users | Medium | High | Whitelist trusted clients, gradual tightening |
| Database performance degrades | Medium | High | Add indexes, optimize queries, test load |
| Cache stampede on popular users | Low | Medium | Add jittered TTLs, use lock pattern |
| Token refresh breaks v1 clients | Medium | High | Maintain v1 token refresh, clear docs |
| Data inconsistency v1→v2 | Low | Critical | Shared schema, atomic updates, event log |
| Third-party integrations fail | Medium | High | Early partner communication, sandbox API |

### 9.2 Rollback Procedure

#### Scenario 1: Critical Bug in v2 (Within 30 Days)
```
Timeline: Day N (critical bug discovered)

T+0 min: Page on-call, declare incident
T+5 min: Reduce v2 traffic to 0% (flip load balancer to 100% v1)
T+10 min: Incident call with engineering team
T+30 min: Communicate status to customers (public status page)
T+60 min: Root cause analysis, fix, test in staging
T+120 min: Deploy fixed v2, increase traffic to 10%
T+240 min: Ramp to 50% if stable
```

#### Scenario 2: Database Migration Issue
```
If schema migration causes data loss or corruption:

1. Stop traffic to v2 immediately
2. Restore database from backup (point-in-time recovery)
3. Re-run migration with validation checks
4. Validate data integrity (count checks, checksums)
5. Resume gradual rollout
```

#### Scenario 3: Rate Limiting Too Aggressive
```
If v2 rate limiting blocks legitimate users:

1. Identify impacted client IPs/users
2. Add to whitelist: UPDATE rate_limit_whitelist SET tier='premium' WHERE client_id=?
3. Loosen limits temporarily (e.g., 2x) for affected cohort
4. Reach out to customers, provide API key for higher tier
```

---

## 10. Client Migration Path

### 10.1 Migration Guide Outline
```markdown
# API v2 Migration Guide

## What's New
- Pagination: All list endpoints support page, page_size, sort_by
- Rate Limiting: Enhanced with per-tier limits (see RateLimit-* headers)
- Error Responses: Structured error object with error codes
- Authentication: JWT refresh tokens with rotation

## Breaking Changes
- Error response format: { "message": "..." } → { "error": { "code": "...", ... } }
- Password: Stronger validation (min 8 chars, uppercase, number, special char)
- Email: Normalized to lowercase

## Code Examples

### Before (v1):
```javascript
const resp = await fetch('/login', {
  method: 'POST',
  body: JSON.stringify({ email: 'user@example.com', password: 'pass' })
});
const { token } = await resp.json();
```

### After (v2):
```javascript
const resp = await fetch('/api/v2/users/login', {
  method: 'POST',
  headers: { 'Accept-Version': 'application/vnd.api+v2+json' },
  body: JSON.stringify({ email: 'user@example.com', password: 'pass' })
});
const { data, meta } = await resp.json();
const token = data.token;
const expiresAt = new Date(meta.expires_at);
```

## Upgrade Timeline
- Now (2026-03-18): v2 available
- 2026-05-18: v1 deprecated (warnings)
- 2026-06-18: v1 sunset (410 Gone)
```

### 10.2 Support Channels
- **Documentation**: https://docs.example.com/api/v2
- **Email**: api-support@example.com
- **Slack**: #api-migration channel
- **Office Hours**: Weekly call (Zoom link in docs)

---

## 11. Success Criteria & Completion Checklist

### 11.1 Project Success Metrics
- ✅ 90%+ traffic on v2 by end of Month 3
- ✅ v1 error rate remains < 0.1% (no regression)
- ✅ v2 error rate < 0.1% with 500+ RPS sustained load
- ✅ Rate limiting effective (observe < 5% false positives)
- ✅ Zero data loss / corruption incidents
- ✅ Customer satisfaction > 4.5/5 on migration experience
- ✅ All unit tests pass (>90% code coverage)
- ✅ E2E tests pass in staging and production

### 11.2 Completion Checklist
- [ ] Infrastructure (v2 router, Redis, monitoring)
- [ ] v2 API endpoints (register, login, profile, list)
- [ ] Rate limiter (token bucket, Redis Lua)
- [ ] Pagination engine (offset-based, sorting)
- [ ] Error formatter (structured errors, error codes)
- [ ] Authentication service (JWT, refresh tokens)
- [ ] Cache layer (user profiles, tokens, limits)
- [ ] Database indexes (created_at, id)
- [ ] OpenAPI 3.0 documentation
- [ ] Migration guide for clients
- [ ] Load testing (k6, 1000 RPS sustained)
- [ ] Canary deployment pipeline
- [ ] Monitoring dashboard (Prometheus, Grafana)
- [ ] Alert rules (error rate, latency, rate limits)
- [ ] Runbooks (incident response)
- [ ] Rollback procedure tested
- [ ] Customer communication plan
- [ ] Final v1 sunset confirmation

---

## 12. Appendix: OpenAPI 3.0 Specification (v2)

```yaml
openapi: 3.0.0
info:
  title: User Management API v2
  version: 2.0.0
  description: REST API for user registration, authentication, and profile management

servers:
  - url: https://api.example.com/api/v2
    description: Production

paths:
  /users/register:
    post:
      summary: Register a new user
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [email, password, name]
              properties:
                email:
                  type: string
                  format: email
                password:
                  type: string
                  minLength: 8
                name:
                  type: string
                  minLength: 1
      responses:
        201:
          description: User registered successfully
          content:
            application/json:
              schema:
                $ref: '#/components/schemas/UserResponse'
        400:
          $ref: '#/components/responses/ValidationError'
        429:
          $ref: '#/components/responses/RateLimitError'

  /users/login:
    post:
      summary: Authenticate user
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required: [email, password]
              properties:
                email:
                  type: string
                password:
                  type: string
      responses:
        200:
          description: Login successful
          content:
            application/json:
              schema:
                type: object
                properties:
                  data:
                    type: object
                    properties:
                      token:
                        type: string
                        description: JWT access token
                      refresh_token:
                        type: string
                        description: Refresh token
                  meta:
                    $ref: '#/components/schemas/ResponseMeta'

  /users/{id}:
    get:
      summary: Get user profile
      parameters:
        - name: id
          in: path
          required: true
          schema:
            type: string
      security:
        - bearerAuth: []
      responses:
        200:
          description: User profile
          content:
            application/json:
              schema:
                $ref: '#/components/schemas/UserResponse'
        404:
          $ref: '#/components/responses/NotFoundError'

    put:
      summary: Update user profile
      parameters:
        - name: id
          in: path
          required: true
          schema:
            type: string
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              properties:
                name:
                  type: string
      security:
        - bearerAuth: []
      responses:
        200:
          $ref: '#/components/responses/UserResponse'
        404:
          $ref: '#/components/responses/NotFoundError'

  /users:
    get:
      summary: List users (paginated)
      parameters:
        - name: page
          in: query
          schema:
            type: integer
            default: 1
        - name: page_size
          in: query
          schema:
            type: integer
            default: 20
            maximum: 100
        - name: sort_by
          in: query
          schema:
            type: string
            enum: [created_at, -created_at, updated_at, -updated_at]
      security:
        - bearerAuth: []
      responses:
        200:
          description: Paginated users list
          content:
            application/json:
              schema:
                type: object
                properties:
                  data:
                    type: array
                    items:
                      $ref: '#/components/schemas/User'
                  meta:
                    $ref: '#/components/schemas/PaginationMeta'

components:
  schemas:
    User:
      type: object
      properties:
        id:
          type: string
        email:
          type: string
        name:
          type: string
        created_at:
          type: string
          format: date-time
        updated_at:
          type: string
          format: date-time

    UserResponse:
      type: object
      properties:
        data:
          $ref: '#/components/schemas/User'
        meta:
          $ref: '#/components/schemas/ResponseMeta'

    ResponseMeta:
      type: object
      properties:
        version:
          type: string
          example: "v2"
        timestamp:
          type: string
          format: date-time
        request_id:
          type: string

    PaginationMeta:
      type: object
      properties:
        page:
          type: integer
        page_size:
          type: integer
        total_count:
          type: integer
        total_pages:
          type: integer
        has_next:
          type: boolean
        has_prev:
          type: boolean

    Error:
      type: object
      properties:
        error:
          type: object
          properties:
            code:
              type: string
              enum: [
                USER_NOT_FOUND, INVALID_CREDENTIALS, DUPLICATE_EMAIL,
                VALIDATION_ERROR, RATE_LIMIT_EXCEEDED, INTERNAL_SERVER_ERROR,
                INVALID_TOKEN, TOKEN_EXPIRED, INSUFFICIENT_PERMISSIONS
              ]
            message:
              type: string
            status:
              type: integer
            timestamp:
              type: string
              format: date-time
            request_id:
              type: string

  responses:
    ValidationError:
      description: Validation failed
      content:
        application/json:
          schema:
            $ref: '#/components/schemas/Error'

    NotFoundError:
      description: Resource not found
      content:
        application/json:
          schema:
            $ref: '#/components/schemas/Error'

    RateLimitError:
      description: Rate limit exceeded
      content:
        application/json:
          schema:
            $ref: '#/components/schemas/Error'
      headers:
        RateLimit-Limit:
          schema:
            type: integer
        RateLimit-Remaining:
          schema:
            type: integer
        RateLimit-Reset:
          schema:
            type: integer
        Retry-After:
          schema:
            type: integer

  securitySchemes:
    bearerAuth:
      type: http
      scheme: bearer
      bearerFormat: JWT
```

---

## 13. Conclusion

This migration plan provides a structured, phased approach to upgrading the User Management API from v1 to v2 while maintaining backward compatibility and zero-downtime deployment. Key success factors include:

1. **Dual-Version Architecture**: Both v1 and v2 run in parallel with intelligent routing
2. **Gradual Traffic Migration**: Canary → 25% → 50% → 75% → 90% over 8 weeks
3. **Comprehensive Monitoring**: Real-time metrics, alerts, and runbooks
4. **Strong Testing**: Unit, integration, E2E, and load testing at each phase
5. **Clear Communication**: Regular customer updates and migration support
6. **Rollback Ready**: Documented procedures for all failure scenarios

The v2 API introduces critical improvements (pagination, rate limiting, better errors) while sharing the same database schema with v1, ensuring data consistency and enabling seamless fallback if needed. By Month 3's end, v1 is sunset and v2 becomes the canonical API.
