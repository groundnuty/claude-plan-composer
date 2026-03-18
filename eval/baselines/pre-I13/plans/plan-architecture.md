# Plan

## REST API v1 → v2 Migration: User Management Service

### Executive Summary

This plan outlines a phased migration of the user management service from REST API v1 to v2 over a 3-month period. The migration introduces pagination, rate limiting, and improved error responses while maintaining backward compatibility through parallel API operation and gradual client migration.

**Key Objectives:**
- Add pagination, rate limiting, and standardized error responses to v2
- Maintain v1 availability for 3 months during transition
- Zero-downtime deployment
- Minimize client breaking changes
- Establish scalable foundation for future API evolution

---

## Current State Analysis (v1)

### v1 Architecture Overview

```
Clients (Web, Mobile, Third-party)
         ↓
    API Gateway (v1)
         ↓
    ┌────────────────┬─────────────────┬──────────────────┐
    ↓                ↓                 ↓                  ↓
Auth Service    User Service     Profile Service    Session Store
    ↓                ↓                 ↓                  ↓
 JWT Token      User DB         Profile DB        Redis/Cache
Generator
```

### v1 Endpoints

**Authentication:**
- `POST /api/auth/register` - User registration
- `POST /api/auth/login` - User login
- `POST /api/auth/logout` - User logout
- `POST /api/auth/refresh` - Token refresh
- `GET /api/auth/me` - Current user info

**User Management:**
- `GET /api/users/{id}` - Get user by ID
- `PUT /api/users/{id}` - Update user
- `DELETE /api/users/{id}` - Delete user

**Profile Management:**
- `GET /api/profiles/{userId}` - Get user profile
- `PUT /api/profiles/{userId}` - Update profile
- `POST /api/profiles/{userId}/avatar` - Upload avatar

### v1 Characteristics

- **Versioning:** URL path-based (`/api/`)
- **Auth:** Bearer token (JWT)
- **Errors:** Custom format, inconsistent status codes
- **Pagination:** None (returns all records)
- **Rate Limiting:** None
- **Error Response:** `{ message: "...", code?: "..." }`

---

## Target State Design (v2)

### v2 Architecture Overview

```
Clients (Web, Mobile, Third-party)
         ↓
    ┌────────────────────────────────────────┐
    │      API Gateway (Auth Middleware)     │
    │  - Route versioning (v1 & v2)          │
    │  - JWT validation                      │
    │  - Rate limiting (per-client)          │
    └────────────────────────────────────────┘
         ↓                                ↓
    v1 Router              v2 Router (New)
         ↓                                ↓
    ┌────────────────┬──────────────────────┬───────────────────┐
    ↓                ↓                      ↓                   ↓
Auth Service    User Service        Profile Service      Telemetry Service
(Shared)        (Enhanced)          (Enhanced)           (Metrics/Tracing)
    ↓                ↓                      ↓                   ↓
 JWT Token       User DB + Cache     Profile DB + Cache   Prometheus
Generator       (Paginated Queries)  (Paginated Queries)  OpenTelemetry
```

### v2 New Features

**1. Pagination**
- Cursor-based pagination (primary)
- Offset-based pagination (fallback for simple queries)
- Default page size: 20, max: 100
- Metadata in response envelope

**2. Rate Limiting**
- Token bucket algorithm
- Per-user limits (authenticated): 1000 req/hour
- Per-IP limits (unauthenticated): 100 req/hour
- Headers: `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`

**3. Improved Error Responses**
- RFC 7807 Problem Details standard
- Structured errors with `type`, `title`, `detail`, `instance`
- Validation errors with field-level details
- Consistent HTTP status codes

### v2 Endpoints

**Authentication (Shared, v2 enhanced):**
- `POST /api/v2/auth/register` - User registration
- `POST /api/v2/auth/login` - User login (enhanced response)
- `POST /api/v2/auth/logout` - User logout
- `POST /api/v2/auth/refresh` - Token refresh
- `GET /api/v2/auth/me` - Current user info

**User Management (v2 with pagination):**
- `GET /api/v2/users` - List users (paginated)
- `GET /api/v2/users/{id}` - Get user by ID
- `PUT /api/v2/users/{id}` - Update user (enhanced validation)
- `DELETE /api/v2/users/{id}` - Delete user
- `GET /api/v2/users/{id}/activity` - User activity history (new)

**Profile Management (v2 with pagination):**
- `GET /api/v2/profiles` - List profiles (paginated)
- `GET /api/v2/profiles/{userId}` - Get user profile
- `PUT /api/v2/profiles/{userId}` - Update profile (enhanced)
- `POST /api/v2/profiles/{userId}/avatar` - Upload avatar
- `DELETE /api/v2/profiles/{userId}/avatar` - Delete avatar (new)

---

## System Architecture Components

### 1. API Gateway

**Responsibilities:**
- Request routing (v1 vs v2 detection)
- JWT token validation
- Rate limiting enforcement
- Request/response logging
- CORS handling

**Technology Stack:**
- Node.js Express/Fastify with middleware chain
- Redis for rate limit state
- JWT verification (`jsonwebtoken` lib)

**Data Flow:**
```
HTTP Request
    ↓
[API Gateway Middleware Chain]
    ↓ (Extract version, token)
[Auth Middleware] → JWT Validation
    ↓ (Extract user context)
[Rate Limit Middleware] → Redis lookup
    ↓ (Check quota, increment)
[Route Handler] → Forward to service
    ↓
[Response Formatter] → Apply version-specific envelope
    ↓
HTTP Response
```

**Configuration:**
```yaml
gateway:
  port: 3000
  rateLimiting:
    tokensPerHour:
      authenticated: 1000
      unauthenticated: 100
    bucketSize: 50  # Allow bursts
  jwtSecret: ${JWT_SECRET}
  jwtExpiryMinutes: 60
```

### 2. Authentication Service (Shared)

**Responsibilities:**
- User credential validation
- JWT token generation/validation
- Password hashing (bcrypt)
- Session management (optional 2FA)

**Core Functions:**
- `register(email, password, name)` → `{ user, token }`
- `login(email, password)` → `{ user, token, expiresAt }`
- `refresh(refreshToken)` → `{ token, expiresAt }`
- `validateToken(token)` → `{ userId, claims }` or `null`
- `logout(userId)` → `{ success }`

**Database Schema (Auth):**
```sql
CREATE TABLE users (
  id UUID PRIMARY KEY,
  email VARCHAR(255) UNIQUE NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  name VARCHAR(255),
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW(),
  deleted_at TIMESTAMP,
  status ENUM('active', 'inactive', 'suspended')
);

CREATE TABLE refresh_tokens (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id),
  token_hash VARCHAR(255) UNIQUE NOT NULL,
  expires_at TIMESTAMP NOT NULL,
  created_at TIMESTAMP DEFAULT NOW()
);

CREATE INDEX idx_users_email ON users(email);
CREATE INDEX idx_refresh_tokens_user_id ON refresh_tokens(user_id);
```

### 3. User Service (Enhanced for v2)

**Responsibilities:**
- User CRUD operations
- List users with pagination
- User activity tracking
- Query optimization via cache

**Core Functions:**
- `getUser(userId)` → `User`
- `listUsers(filters, pagination)` → `{ items, cursor, hasMore }`
- `updateUser(userId, updates)` → `User`
- `deleteUser(userId)` → `{ success }`
- `getUserActivity(userId, limit)` → `Activity[]`

**Database Schema (Users):**
```sql
CREATE TABLE user_profiles (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL UNIQUE REFERENCES users(id),
  bio TEXT,
  avatar_url VARCHAR(1024),
  phone VARCHAR(20),
  preferences JSONB,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

CREATE TABLE user_activity_log (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id),
  action VARCHAR(100) NOT NULL,
  resource_type VARCHAR(50),
  resource_id VARCHAR(255),
  metadata JSONB,
  created_at TIMESTAMP DEFAULT NOW()
);

CREATE INDEX idx_user_profiles_user_id ON user_profiles(user_id);
CREATE INDEX idx_activity_log_user_id ON user_activity_log(user_id, created_at);
```

**Cache Strategy:**
- User by ID: 5-minute TTL, invalidate on update
- User list (paginated): 2-minute TTL, invalidate on create/update/delete
- Activity log: 1-minute TTL
- Cache backend: Redis with pub/sub for invalidation

### 4. Profile Service (Enhanced for v2)

**Responsibilities:**
- Profile CRUD operations
- Avatar management (cloud storage)
- Profile search and filtering
- Preferences management

**Core Functions:**
- `getProfile(userId)` → `Profile`
- `listProfiles(filters, pagination)` → `{ items, cursor, hasMore }`
- `updateProfile(userId, updates)` → `Profile`
- `uploadAvatar(userId, file)` → `{ url }`
- `deleteAvatar(userId)` → `{ success }`

**Integration Points:**
- Avatar uploads → S3/Cloud Storage
- Event publishing → Activity Service (user updated)

### 5. Rate Limiter (New Component)

**Technology:** Redis with token bucket algorithm

**Responsibilities:**
- Track request quota per user/IP
- Enforce limits before request processing
- Generate rate limit headers

**Core Functions:**
- `checkRateLimit(clientId, clientType)` → `{ allowed, limit, remaining, resetAt }`
- `acquireToken(clientId, clientType, count=1)` → `boolean`

**Data Structure (Redis):**
```redis
# Authenticated user
HSET rate-limit:user:{userId} count 500 reset_at 1234567890

# Unauthenticated client
HSET rate-limit:ip:{ip} count 45 reset_at 1234567890
```

### 6. Response Formatter (New Component)

**Responsibilities:**
- Version-specific response envelopes
- Error standardization
- Pagination metadata

**v1 Response Format:**
```json
{
  "data": { /* resource */ },
  "message": "Success"
}
```

**v2 Response Format (Success):**
```json
{
  "status": "success",
  "data": { /* resource */ },
  "metadata": {
    "timestamp": "2026-03-18T10:30:00Z",
    "version": "2.0",
    "requestId": "req-12345"
  }
}
```

**v2 Response Format (Paginated List):**
```json
{
  "status": "success",
  "data": [ /* items */ ],
  "pagination": {
    "cursor": "eyJpZCI6IjEyMyJ9",
    "hasMore": true,
    "pageSize": 20,
    "totalCount": 500
  },
  "metadata": { /* ... */ }
}
```

**v2 Response Format (Error - RFC 7807):**
```json
{
  "type": "https://api.example.com/errors/validation-error",
  "title": "Validation Failed",
  "status": 400,
  "detail": "Request validation failed for the following fields",
  "instance": "/api/v2/users",
  "errors": [
    {
      "field": "email",
      "message": "Invalid email format",
      "code": "INVALID_EMAIL"
    }
  ],
  "requestId": "req-12345",
  "timestamp": "2026-03-18T10:30:00Z"
}
```

### 7. Telemetry Service (New Component)

**Responsibilities:**
- Request/response metrics
- Distributed tracing
- Error tracking

**Metrics to Track:**
- Request latency (p50, p95, p99)
- Error rates per endpoint
- Rate limit violations
- Cache hit/miss rates
- Database query performance

**Technology:** OpenTelemetry + Prometheus

---

## Data Flow Diagrams

### Authentication Flow (v2)

```
User Login Request
    ↓
[API Gateway]
    ↓ (Extract credentials from body)
[Auth Service.login(email, password)]
    ↓
[Database lookup user by email]
    ↓ (Found?)
    ├─ NO → HTTP 401 + Error
    │
    └─ YES
        ↓
    [bcrypt.compare(password, hash)]
        ↓
    [JWT.sign({ userId, exp, ... })]
        ↓
    [Generate refresh token + hash]
        ↓
    [INSERT refresh_token into database]
        ↓
    [Response Formatter]
        ↓
    HTTP 200 + v2 Envelope
    {
      "data": {
        "user": { id, email, name },
        "token": "eyJ...",
        "expiresAt": "2026-03-18T11:30:00Z"
      }
    }
```

### Paginated List Flow (v2)

```
GET /api/v2/users?cursor=abc123&limit=20
    ↓
[API Gateway]
    ├─ JWT validation
    └─ Rate limit check (user: 1000/hour)
    ↓
[User Service.listUsers()]
    ├─ Check Redis cache (key: "users:cursor:abc123")
    ├─ MISS:
    │   ├─ Database query (SELECT * WHERE id > cursor LIMIT 21)
    │   ├─ Store in Redis (2-min TTL)
    │   └─ Return results
    └─ HIT: Return cached results
    ↓
[Response Formatter]
    ├─ Prepare items array (20 items)
    ├─ Calculate next cursor (encodeBase64(lastItem.id))
    ├─ Set hasMore = (query returned 21 items)
    └─ Add pagination metadata
    ↓
HTTP 200 + v2 Envelope
{
  "status": "success",
  "data": [ { id, email, name }, ... ],
  "pagination": {
    "cursor": "eyJpZCI6IjEyMyJ9",
    "hasMore": true,
    "pageSize": 20
  }
}
```

### Rate Limiting Check Flow

```
HTTP Request
    ↓
[Extract client ID] → userId (if auth) or IP (if anon)
    ↓
[Redis: GET rate-limit:{type}:{id}]
    ├─ EXISTS:
    │   ├─ Check count > 0 and reset_at > now()
    │   ├─ YES: DECREMENT count, allow request
    │   └─ NO: HTTP 429 + Rate Limit Exceeded
    │
    └─ NOT EXISTS:
        ├─ SET rate-limit:{type}:{id} with initial count
        ├─ SET expiry (1 hour for user, 10 min for IP)
        └─ Allow request
    ↓
[Add rate limit headers to response]
    X-RateLimit-Limit: 1000
    X-RateLimit-Remaining: 999
    X-RateLimit-Reset: 1234567890
```

### Error Handling Flow (v2)

```
Request Processing
    ↓
[Validation Error] or [Service Error] or [Database Error]
    ↓
[Error Handler Middleware]
    ├─ Categorize error type
    ├─ Log error details (with requestId)
    ├─ Map to standard error response
    └─ HTTP Status Code (400, 401, 403, 404, 409, 500, etc.)
    ↓
[Response Formatter - Error]
    ├─ RFC 7807 structure
    ├─ Add requestId and timestamp
    └─ Include field-level errors (if validation)
    ↓
HTTP {statusCode} + Error Envelope
{
  "type": "error/...",
  "status": 400,
  "title": "...",
  "detail": "...",
  "requestId": "req-12345"
}
```

---

## Integration Points

### 1. Client → API Gateway

**Protocol:** HTTP/1.1 or HTTP/2
**Authentication:** Bearer token in `Authorization` header
**Header Requirements:**
- `Content-Type: application/json`
- `Authorization: Bearer {token}`
- `User-Agent: {client-identifier}` (for client-specific rate limiting)

**Backward Compatibility:**
- Clients continue using `/api/` (auto-routed to v1)
- Clients opt-in to `/api/v2/` (new behavior)

### 2. API Gateway → Auth Service

**Protocol:** gRPC or HTTP/REST (internal)
**Sync Communication:**
- Token validation
- User credential checks
- Permission checks

**Data Passed:**
```
{
  userId: "uuid",
  token: "jwt",
  claims: { exp, iat, userId },
  requestContext: { clientIp, userAgent }
}
```

### 3. API Gateway → User/Profile Services

**Protocol:** gRPC or HTTP/REST (internal)
**Async Communication (optional):**
- Event bus for user.updated, user.deleted
- Activity log writes via message queue

**Cache Invalidation:**
- Redis pub/sub for distributed cache invalidation
- Broadcast: `cache:invalidate:users` when user data changes

### 4. User Service → Database

**Query Optimization for v2:**
```sql
-- Cursor-based pagination
SELECT * FROM users
WHERE id > :cursor AND status = 'active'
ORDER BY id ASC
LIMIT 21;  -- Fetch 21 to detect hasMore

-- Index optimization
CREATE INDEX idx_users_id_status ON users(id, status);
```

### 5. Service → Cache (Redis)

**Cache Hierarchy:**
1. L1: User object by ID (5-min TTL)
2. L2: User list paginated (2-min TTL)
3. L3: Activity log (1-min TTL)

**Invalidation Pattern:**
```redis
# On user update
PUBLISH cache:invalidate:users '{
  "action": "invalidate",
  "pattern": "user:*"
}'

# Subscribers (all instances) invalidate matching keys
KEYS user:*
DEL matching-keys
```

### 6. Service → Cloud Storage (Avatars)

**Protocol:** S3-compatible API
**Flow:**
- Generate presigned URL for upload
- Client uploads directly to S3 (reduce server load)
- Service stores URL in database
- Cache avatar URL (1-day TTL)

### 7. Service → Observability Stack

**OpenTelemetry Integration:**
```javascript
// Trace request start to end
const span = tracer.startSpan('GET /api/v2/users');
span.setAttributes({
  userId: context.userId,
  pageSize: query.limit,
  cursor: query.cursor
});

// Log structured events
logger.info('User list fetched', {
  userId: context.userId,
  itemCount: results.length,
  cachedHit: cacheHit,
  durationMs: duration
});
```

**Metrics Exported to Prometheus:**
- `http_requests_total{method, endpoint, status, version}`
- `http_request_duration_seconds{method, endpoint, version}`
- `rate_limit_exceeded_total{client_type}`
- `cache_hits_total{service}`

---

## 3-Month Migration Timeline

### Phase 1: Infrastructure Setup (Weeks 1-2)

**Objectives:**
- Deploy new infrastructure components
- Test Redis and rate limiter
- Set up monitoring

**Deliverables:**
1. API Gateway v2 router deployed (behind feature flag)
2. Redis cluster for rate limiting and caching
3. Prometheus + Grafana dashboards
4. Database migrations applied
5. Schema validation with Zod/io-ts

**Completion Criteria:**
- All new services operational in staging
- Rate limiter tested with 10k req/sec load
- Zero errors in 24-hour staging test

### Phase 2: v2 API Implementation (Weeks 3-5)

**Objectives:**
- Implement all v2 endpoints
- Add pagination and error handling
- Complete test coverage

**Deliverables:**
1. Auth service with enhanced response format
2. User service with pagination (cursor + offset)
3. Profile service with pagination
4. Error handling middleware
5. Response formatter for v1/v2 envelopes
6. Unit tests (target: 90%+ coverage)
7. Integration tests with real database

**Completion Criteria:**
- All 10+ v2 endpoints functional
- 100 concurrent users, sustained load test passes
- Error rate < 0.1%
- p99 latency < 200ms for list queries

### Phase 3: Testing & Validation (Weeks 6-8)

**Objectives:**
- Stress test and optimization
- Client compatibility testing
- Documentation completion

**Deliverables:**
1. Load test: 1000 concurrent users
2. Chaos engineering tests (failure scenarios)
3. Integration test suite with mobile clients
4. API documentation (OpenAPI 3.0)
5. Migration guide for clients
6. Runbook for on-call engineers

**Completion Criteria:**
- Load test sustained without degradation
- Failover tested (database, Redis, service)
- Zero breaking changes in v2 API
- Documentation review completed

### Phase 4: Gradual Client Migration (Weeks 9-10)

**Objectives:**
- Enable v2 for internal clients
- Monitor real-world performance
- Gather feedback

**Deliverables:**
1. Internal web client updated to v2 (behind feature flag)
2. Mobile app v2 endpoint support
3. Third-party API key management UI (show v1 sunset date)
4. Migration dashboard (tracking adoption)

**Completion Criteria:**
- 30% of internal traffic on v2
- No P0 incidents in 1 week
- Third-party developers notified

### Phase 5: v1 Deprecation (Week 11-12)

**Objectives:**
- Deprecate v1 endpoints
- Hard cutoff timeline
- Clean up legacy code

**Deliverables:**
1. All public clients migrated to v2
2. v1 endpoints return deprecation warnings
3. v1 code archived in git branch
4. Post-migration analysis report

**Completion Criteria:**
- 95%+ traffic on v2
- v1 requests < 100/day
- Legacy code removed from main branch

### Phase 6: Post-Migration (Week 13+)

**Objectives:**
- Monitor stability
- Iterate on v2 improvements
- Plan v3

**Deliverables:**
1. Performance report (latency improvements, error rates)
2. Cost analysis (Redis, storage)
3. Lessons learned document
4. Roadmap for v2.1 enhancements

---

## Technical Specifications

### Pagination Implementation

**Cursor-Based (Recommended):**
```typescript
interface PaginationQuery {
  cursor?: string;  // Base64-encoded last ID
  limit: number;     // 1-100, default 20
}

interface PaginatedResponse<T> {
  items: T[];
  pagination: {
    cursor: string;        // Next cursor
    hasMore: boolean;      // More items available?
    pageSize: number;
    totalCount?: number;   // Optional, expensive query
  };
}

// Client usage:
// GET /api/v2/users?cursor=abc123&limit=50
// Response includes cursor for next page
// GET /api/v2/users?cursor={nextCursor}&limit=50
```

**Offset-Based (Fallback):**
```typescript
interface OffsetPaginationQuery {
  offset: number;  // Default 0
  limit: number;   // 1-100, default 20
}

// Client usage:
// GET /api/v2/users?offset=0&limit=20
// GET /api/v2/users?offset=20&limit=20
```

### Rate Limiting Implementation

**Token Bucket Algorithm:**
```
Bucket capacity: 50 tokens (burst allowance)
Refill rate: 1000 tokens/hour = ~0.278 tokens/second

Request arrives:
  ├─ Check bucket tokens > 0
  ├─ YES: Decrement, allow request
  ├─ NO: Reject with 429
  └─ Background: Refill bucket at rate

Redis data structure:
HSET rate-limit:user:{userId}
  count: 999        # Current tokens
  reset_at: 1234567890  # Unix timestamp
```

**Rate Limit Headers:**
```http
X-RateLimit-Limit: 1000
X-RateLimit-Remaining: 999
X-RateLimit-Reset: 1234567890
X-RateLimit-Retry-After: 3
```

### Error Response Standard (RFC 7807)

**HTTP Status Codes:**
- `200 OK` - Successful request
- `201 Created` - Resource created
- `204 No Content` - Successful deletion
- `400 Bad Request` - Validation error, malformed request
- `401 Unauthorized` - Missing/invalid authentication
- `403 Forbidden` - Authenticated but no permission
- `404 Not Found` - Resource not found
- `409 Conflict` - Email already exists
- `429 Too Many Requests` - Rate limit exceeded
- `500 Internal Server Error` - Server error
- `503 Service Unavailable` - Dependency failure

**Error Response Structure:**
```json
{
  "type": "https://api.example.com/errors/validation-error",
  "title": "Validation Failed",
  "status": 400,
  "detail": "One or more validation errors occurred.",
  "instance": "/api/v2/users",
  "requestId": "req-550e8400-e29b-41d4-a716-446655440000",
  "timestamp": "2026-03-18T10:30:00Z",
  "errors": [
    {
      "field": "email",
      "message": "Email must be valid",
      "code": "INVALID_EMAIL"
    },
    {
      "field": "password",
      "message": "Password must be at least 8 characters",
      "code": "PASSWORD_TOO_SHORT"
    }
  ]
}
```

---

## Backward Compatibility Strategy

### URL Versioning

```
v1 APIs:
  GET /api/users
  GET /api/users/{id}
  POST /api/auth/login

v2 APIs:
  GET /api/v2/users
  GET /api/v2/users/{id}
  POST /api/v2/auth/login

Both versions run simultaneously for 3 months
```

### Request Routing Logic

```typescript
function routeRequest(req: Request): Handler {
  const path = req.path;

  if (path.startsWith('/api/v2/')) {
    return handleV2Request(req);
  } else if (path.startsWith('/api/')) {
    return handleV1Request(req);
  } else {
    return handleNotFound();
  }
}
```

### Response Envelope Differences

**v1 (Legacy):**
```json
{
  "data": { "id": "123", "email": "user@example.com" },
  "message": "Success"
}
```

**v2 (New):**
```json
{
  "status": "success",
  "data": { "id": "123", "email": "user@example.com" },
  "metadata": {
    "timestamp": "2026-03-18T10:30:00Z",
    "version": "2.0",
    "requestId": "req-12345"
  }
}
```

### Client Migration Path

1. **Week 1-4:** v1 fully operational, v2 in staging
2. **Week 5-8:** v2 GA, internal clients start migration
3. **Week 9-10:** v2 receives 30-50% of traffic
4. **Week 11-12:** v1 endpoints deprecated (return warnings)
5. **Week 13:** v1 removed from public documentation
6. **Month 4+:** v1 deprecated tier (expensive, slow, removed features)

### Compatibility Matrix

| Feature | v1 | v2 |
|---------|----|----|
| User registration | ✓ | ✓ |
| User login | ✓ | ✓ |
| Pagination | ✗ | ✓ |
| Rate limiting headers | ✗ | ✓ |
| RFC 7807 errors | ✗ | ✓ |
| Activity logs | ✗ | ✓ |
| Profile listing | ✗ | ✓ |

---

## Data Migration & Consistency

### Schema Evolution

**v1 to v2 Database Changes:**
1. Add `activity_log` table for tracking user actions
2. Add `avatar_url` column to profiles
3. Add `status` enum to users (active, inactive, suspended)
4. Create composite indexes for pagination queries

**Migration Script:**
```sql
-- Add missing columns
ALTER TABLE user_profiles ADD COLUMN avatar_url VARCHAR(1024);
ALTER TABLE users ADD COLUMN status ENUM('active', 'inactive', 'suspended') DEFAULT 'active';

-- Create activity log table
CREATE TABLE user_activity_log (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id UUID NOT NULL REFERENCES users(id),
  action VARCHAR(100),
  metadata JSONB,
  created_at TIMESTAMP DEFAULT NOW()
);

-- Create indexes for pagination
CREATE INDEX idx_users_id_status ON users(id, status) WHERE status = 'active';
CREATE INDEX idx_activity_log_user_created ON user_activity_log(user_id, created_at);

-- Backfill activity log from audit trail
INSERT INTO user_activity_log (user_id, action, metadata, created_at)
SELECT user_id, action, metadata, timestamp FROM audit_log
WHERE timestamp > NOW() - INTERVAL '90 days';
```

### Data Consistency

**Transactional Integrity:**
- Use database transactions for multi-row updates
- Ensure cache invalidation happens atomically with data changes
- Implement idempotent endpoints (safe for retries)

**Cache Coherence:**
```typescript
async function updateUser(userId: string, updates: UserUpdate): Promise<User> {
  try {
    const updated = await db.transaction(async (tx) => {
      // 1. Update database
      const user = await tx.users.update(userId, updates);

      // 2. Publish invalidation event
      await redis.publish('cache:invalidate:users', JSON.stringify({
        action: 'delete',
        keys: [`user:${userId}`, 'users:*']
      }));

      return user;
    });

    return updated;
  } catch (error) {
    // Invalidate cache on error (pessimistic approach)
    await redis.publish('cache:invalidate:users', JSON.stringify({
      action: 'clear',
      service: 'user-service'
    }));
    throw error;
  }
}
```

---

## Testing & Validation Strategy

### Unit Tests

**Coverage Target:** 90%+

**Key Test Areas:**
1. Rate limiter token bucket logic
2. Pagination cursor encoding/decoding
3. JWT token generation and validation
4. Error response formatting
5. Cache invalidation logic
6. Input validation and sanitization

### Integration Tests

**Test Scenarios:**
1. Complete authentication flow (register → login → refresh → logout)
2. User CRUD with cache invalidation
3. Paginated list with cursor progression
4. Rate limiting under load
5. Error handling for missing resources
6. Concurrent updates to same user

### Load Testing

**Load Test Profiles:**
1. **Ramp-up:** 100 → 1000 concurrent users over 10 minutes
2. **Sustained:** 1000 concurrent users for 30 minutes
3. **Spike:** 3000 concurrent users for 2 minutes
4. **Soak:** 500 concurrent users for 4 hours

**Success Criteria:**
- p50 latency < 100ms
- p95 latency < 200ms
- p99 latency < 500ms
- Error rate < 0.1%
- Cache hit rate > 70%

### Chaos Engineering

**Failure Scenarios:**
1. Database connection pool exhaustion
2. Redis unavailable (cache fallthrough)
3. Auth service slow (timeout behavior)
4. Network partition (partial failures)
5. High CPU/memory pressure (graceful degradation)

---

## Monitoring & Observability

### Metrics

**Application Metrics:**
- Request rate (req/sec) per endpoint
- Request latency (p50, p95, p99) per endpoint
- Error rate and types
- Cache hit/miss ratio
- Rate limit violations
- JWT validation failures

**Infrastructure Metrics:**
- Database connection pool usage
- Redis memory usage and evictions
- CPU and memory utilization
- Disk I/O
- Network bandwidth

### Logging

**Structured Logging (JSON):**
```json
{
  "timestamp": "2026-03-18T10:30:00Z",
  "level": "INFO",
  "requestId": "req-550e8400-e29b-41d4-a716-446655440000",
  "userId": "user-123",
  "service": "user-service",
  "action": "user.created",
  "statusCode": 201,
  "duration": 45,
  "metadata": {
    "email": "user@example.com",
    "cacheHit": false
  }
}
```

**Log Aggregation:**
- Centralized log collection (ELK Stack, Datadog, CloudWatch)
- Query by requestId for full request trace
- Alerts for error spikes

### Distributed Tracing

**OpenTelemetry:**
```
Request ID: req-550e8400-e29b-41d4-a716-446655440000

Span hierarchy:
├─ APIGateway.handleRequest (0-45ms)
│  ├─ Auth.validateToken (0-5ms)
│  ├─ RateLimit.check (5-8ms)
│  └─ Router.route (8-45ms)
│     ├─ UserService.listUsers (10-35ms)
│     │  ├─ Cache.get (10-12ms)
│     │  └─ Database.query (12-30ms)
│     └─ ResponseFormatter.format (35-40ms)
```

### Alerting

**Alert Rules:**
1. Error rate > 1% for 5 minutes
2. p99 latency > 1000ms
3. Rate limit violations > 100/minute
4. Cache hit rate < 50% (indicates eviction pressure)
5. Database query time > 1000ms (p99)
6. Service unavailability (health check failures)

---

## Rollback Plan

### Rollback Triggers

1. **Critical bugs** in v2 affecting > 1% of requests
2. **Performance regression** (p99 latency > 500ms)
3. **Data corruption** or consistency issues
4. **Security vulnerability** in v2 code
5. **Third-party integrations** breaking due to v2 changes

### Rollback Procedures

**Quick Rollback (< 5 minutes):**
1. Feature flag v2 off (all traffic → v1)
2. Verify error rate drops
3. Notify stakeholders
4. Investigate root cause

**Graceful Rollback (< 15 minutes):**
1. Start canary deployment of v1 fix
2. Route 10% traffic to fix
3. Monitor metrics
4. Gradually increase traffic (25%, 50%, 100%)
5. If success, mark as stable
6. If failure, rollback immediately

**Data Rollback (if needed):**
1. Use transaction log (audit trail) to replay events
2. Restore from database backup (point-in-time)
3. Manually merge user changes from last backup

**Communication Plan:**
- Incident commander notifies #incident-channel
- Page on-call engineer
- Update status page
- Communicate ETA to customers

---

## Risk Mitigation

### Technical Risks

| Risk | Mitigation |
|------|-----------|
| **Cache coherence issues** | Implement versioned cache keys, pub/sub invalidation, short TTLs |
| **Rate limiter state loss** | Redis persistence (RDB snapshots), cluster replication |
| **Pagination cursor tampering** | Sign cursors with HMAC, validate on each request |
| **JWT token leakage** | Short expiry (15-60 min), refresh token rotation, HTTPS only |
| **Database migration failure** | Test migration on staging, backup before applying, rollback script |
| **Race conditions** | Database-level locks, optimistic locking with version numbers |

### Operational Risks

| Risk | Mitigation |
|------|-----------|
| **On-call fatigue during migration** | Stagger rollout, strong monitoring, playbooks for common issues |
| **Client confusion (v1 vs v2)** | Clear documentation, migration guide, deprecation warnings |
| **Third-party integration breaks** | Beta period, early access program, detailed changelog |
| **Insufficient capacity** | Load testing, headroom planning (30% extra capacity) |
| **Knowledge silos** | Runbooks, pair programming, architecture documentation |

---

## Success Criteria

### Functional Success

- [ ] All v2 endpoints operational and tested
- [ ] Pagination working for list endpoints
- [ ] Rate limiting enforced with proper headers
- [ ] RFC 7807 error responses in all failure cases
- [ ] v1 and v2 running in parallel without conflicts
- [ ] Zero data loss during migration

### Performance Success

- [ ] p50 latency < 100ms (v2 at parity with v1)
- [ ] p95 latency < 200ms
- [ ] p99 latency < 500ms
- [ ] Error rate < 0.1%
- [ ] Cache hit rate > 70% for reads
- [ ] Sustained load: 1000 concurrent users without degradation

### Adoption Success

- [ ] 30% client adoption by week 10
- [ ] 95% adoption by v1 deprecation
- [ ] Zero critical incidents during migration
- [ ] Client satisfaction survey: ≥ 4/5 stars
- [ ] Documentation completeness: 100%
- [ ] Knowledge transfer: All engineers trained on v2

### Business Success

- [ ] On-time delivery (within 3-month window)
- [ ] Budget adherence (no unplanned infrastructure costs)
- [ ] No revenue impact (zero availability issues)
- [ ] Improved API reliability metrics
- [ ] Foundation for future API enhancements

---

## Appendix: Component Interaction Matrix

```
                    ┌──────────┬──────────┬──────────┬──────────────┐
                    │  Gateway │   Auth   │   User   │   Profile    │
├─────────────────┼──────────┼──────────┼──────────┼──────────────┤
│ Gateway         │    -     │   Calls  │  Routes  │   Routes     │
│ Auth Service    │ Called   │    -     │ Shares   │    -         │
│ User Service    │ Called   │  Uses    │    -     │   Sync (cache|
│ Profile Service │ Called   │  Uses    │  Sync    │     -        │
│ Redis Cache     │ Uses     │    -     │  Uses    │   Uses       │
│ Database        │    -     │  Reads   │ Read/Wrt │  Read/Wrt    │
│ Event Bus       │ Publishes│    -     │ Publishes│  Publishes   │
│ S3/Cloud Storage│    -     │    -     │    -     │    Writes    │
└─────────────────┴──────────┴──────────┴──────────┴──────────────┘
```

---

## Appendix: Configuration Reference

**Environment Variables:**
```bash
# Gateway
GATEWAY_PORT=3000
JWT_SECRET=<random-64-char-string>
JWT_EXPIRY_MINUTES=60

# Rate Limiting
RATE_LIMIT_AUTH_PER_HOUR=1000
RATE_LIMIT_ANON_PER_HOUR=100
RATE_LIMIT_BUCKET_SIZE=50

# Database
DB_HOST=postgres.example.com
DB_PORT=5432
DB_NAME=userservice
DB_USER=app_user
DB_PASSWORD=<secure-password>
DB_POOL_SIZE=20

# Redis
REDIS_HOST=redis.example.com
REDIS_PORT=6379
REDIS_PASSWORD=<secure-password>
REDIS_DB=0

# Cloud Storage
S3_BUCKET=user-avatars
S3_REGION=us-east-1
S3_ACCESS_KEY_ID=<aws-key>
S3_SECRET_ACCESS_KEY=<aws-secret>

# Observability
TELEMETRY_ENABLED=true
OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-collector:4317
PROMETHEUS_PORT=9090
LOG_LEVEL=info
```

---

## Document History

| Version | Date | Author | Changes |
|---------|------|--------|---------|
| 1.0 | 2026-03-18 | Architecture Team | Initial migration plan with 3-month timeline, full system architecture |

