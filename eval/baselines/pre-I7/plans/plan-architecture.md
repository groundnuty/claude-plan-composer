# Plan

## REST API Migration: User Management Service (v1 → v2)

### Executive Summary

This plan outlines the migration of a user management service REST API from v1 to v2, introducing pagination, rate limiting, and improved error handling while maintaining backward compatibility during a 3-month transition period. The migration follows a parallel deployment model with gradual client migration, reducing operational risk and allowing for controlled rollback if needed.

**Key Objectives:**
- Add pagination support for list endpoints
- Implement distributed rate limiting (per-user and global)
- Standardize error response format across all endpoints
- Maintain v1 API stability during transition
- Enable zero-downtime deployment

---

## Current State Analysis (v1 Architecture)

### v1 System Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                     Client Applications                      │
│              (Web, Mobile, Third-party Services)             │
└────────────────────────┬────────────────────────────────────┘
                         │
                    ┌────▼────┐
                    │ API GW   │ (REST endpoint: api.service.com/v1)
                    └────┬────┘
                         │
        ┌────────────────┼────────────────┐
        │                │                │
    ┌───▼────┐    ┌─────▼──────┐   ┌────▼──────┐
    │ User   │    │ Auth       │   │ Profile   │
    │ Handler│    │ Handler    │   │ Handler   │
    └───┬────┘    └─────┬──────┘   └────┬──────┘
        │                │              │
        └────────────────┼──────────────┘
                         │
                    ┌────▼────┐
                    │Database  │ (PostgreSQL)
                    │ Users    │
                    │ Sessions │
                    │ Profiles │
                    └─────────┘
```

### v1 Endpoints

**User Registration & Authentication:**
- `POST /v1/auth/register` - Create new user account
- `POST /v1/auth/login` - Authenticate and get JWT token
- `POST /v1/auth/refresh` - Refresh expired token
- `POST /v1/auth/logout` - Invalidate session

**User Management:**
- `GET /v1/users` - List all users (no pagination, all results)
- `GET /v1/users/{id}` - Get single user
- `POST /v1/users` - Create user (admin only)
- `PUT /v1/users/{id}` - Update user
- `DELETE /v1/users/{id}` - Delete user

**Profile Management:**
- `GET /v1/profiles/{user_id}` - Get user profile
- `PUT /v1/profiles/{user_id}` - Update profile
- `GET /v1/profiles` - List all profiles (no pagination)

### v1 Limitations

1. **No Pagination:** List endpoints return all records, causing performance issues
2. **No Rate Limiting:** Vulnerable to abuse and DoS attacks
3. **Inconsistent Error Responses:** Error format varies by endpoint
4. **Missing Metadata:** No information about result sets, API versions
5. **Authentication Gaps:** No rate limiting on login attempts
6. **No Deprecation Signaling:** Clients receive no warning of v1 sunset

---

## v2 Architecture Design

### v2 System Architecture

```
┌───────────────────────────────────────────────────────────────┐
│                    Client Applications                        │
│          (Web, Mobile, Third-party Services, Legacy)          │
└───────────────┬──────────────────────────┬────────────────────┘
                │                          │
        ┌───────▼───────┐        ┌────────▼─────────┐
        │ API GW v1     │        │ API GW v2        │
        │ /api/v1/*     │        │ /api/v2/*        │
        └────────┬──────┘        └────────┬─────────┘
                 │                        │
            ┌────▼────────────────────────▼────────┐
            │     Unified Service Layer            │
            │  (Handlers, Middleware, Utilities)   │
            └────┬─────────────────────────────────┘
                 │
    ┌────────────┼─────────────┬──────────────────┐
    │            │             │                  │
┌───▼───┐   ┌───▼────┐   ┌────▼──────┐   ┌──────▼──────┐
│ Auth  │   │ User   │   │ Profile   │   │ Rate Limit  │
│ Svc   │   │ Svc    │   │ Svc       │   │ Service     │
└───┬───┘   └───┬────┘   └────┬──────┘   └──────┬──────┘
    │           │             │                 │
    └───────────┼─────────────┼─────────────────┘
                │             │
        ┌───────▼─────────────▼────────┐
        │  Data Access Layer (DAL)     │
        │  ├─ User Repository          │
        │  ├─ Profile Repository       │
        │  ├─ Session Repository       │
        │  └─ Rate Limit Repository    │
        └───────┬──────────────────────┘
                │
        ┌───────▼──────────────────┐
        │     Persistence Layer    │
        │ ┌─────────┐  ┌─────────┐ │
        │ │PostgreSQL  │Redis     │ │
        │ │(Users, etc)│(Cache,  │ │
        │ │            │Rate lim)│ │
        │ └─────────┘  └─────────┘ │
        └──────────────────────────┘
```

### v2 New Features & Improvements

**Pagination Framework:**
- Query parameters: `page`, `limit` (default 20, max 100)
- Response metadata: `total`, `page`, `limit`, `has_next`
- Cursor-based pagination option for large datasets

**Rate Limiting:**
- Per-user rate limits: 100 requests/minute
- Global rate limits: 10,000 requests/minute
- Authentication-specific limits: 5 login attempts/5 minutes
- Header responses: `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`
- Redis-backed distributed counters

**Error Response Standardization:**
```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Descriptive error message",
    "status": 400,
    "details": [
      {
        "field": "email",
        "message": "Invalid email format"
      }
    ],
    "request_id": "req_123abc",
    "timestamp": "2026-03-18T10:30:45Z"
  }
}
```

---

## System Components

### 1. API Gateway Layer

**Component: API Router**
- Responsibility: Route requests to v1 or v2 handlers based on URL path
- Location: `routes/index.ts`
- Dependencies: Express/Fastify, middleware chain
- Input: HTTP request
- Output: Routed request to appropriate handler

**Component: Request Validator Middleware**
- Responsibility: Validate request format, headers, body schema
- Location: `middleware/validator.ts`
- Uses: Zod/Joi schema validation
- Input: Raw request
- Output: Validated request object or error

**Component: Authentication Middleware**
- Responsibility: Extract and verify JWT tokens
- Location: `middleware/auth.ts`
- Input: Request with Authorization header
- Output: Authenticated user context or 401 response

### 2. Business Logic Layer (Shared)

**Component: User Service**
- Responsibility: User CRUD operations, registration, account management
- Location: `services/user.ts`
- Methods:
  - `createUser(email, password, profile)` → User
  - `getUser(id)` → User
  - `listUsers(page, limit, filters)` → PaginatedResult<User>
  - `updateUser(id, updates)` → User
  - `deleteUser(id)` → void
  - `getUserByEmail(email)` → User | null

**Component: Authentication Service**
- Responsibility: Credential validation, JWT issuance, session management
- Location: `services/auth.ts`
- Methods:
  - `register(email, password)` → {user, token, refreshToken}
  - `login(email, password)` → {user, token, refreshToken}
  - `verifyToken(token)` → PayloadUser | null
  - `refreshToken(refreshToken)` → {token, refreshToken}
  - `logout(userId, sessionId)` → void
  - `validatePassword(plain, hashed)` → boolean

**Component: Profile Service**
- Responsibility: User profile CRUD operations
- Location: `services/profile.ts`
- Methods:
  - `getProfile(userId)` → Profile
  - `updateProfile(userId, updates)` → Profile
  - `listProfiles(page, limit, filters)` → PaginatedResult<Profile>

**Component: Rate Limiter Service**
- Responsibility: Check and enforce rate limits
- Location: `services/rate-limiter.ts`
- Methods:
  - `checkLimit(userId, endpoint, windowMs)` → {allowed, remaining, resetTime}
  - `incrementCounter(userId, endpoint)` → void
  - `getRemainingQuota(userId)` → RateLimitStatus
- Storage: Redis with sliding window algorithm

### 3. Data Access Layer (Repository Pattern)

**Component: User Repository**
- Responsibility: Database queries for users
- Location: `repositories/user.ts`
- Methods:
  - `find(id)` → User
  - `findByEmail(email)` → User | null
  - `findMany(filters, offset, limit)` → User[]
  - `countTotal(filters)` → number
  - `insert(data)` → User
  - `update(id, data)` → User
  - `delete(id)` → void

**Component: Profile Repository**
- Responsibility: Database queries for profiles
- Location: `repositories/profile.ts`
- Similar structure to User Repository

**Component: Session Repository**
- Responsibility: Session token storage and validation
- Location: `repositories/session.ts`
- Methods:
  - `create(userId, token, expiresAt)` → Session
  - `find(token)` → Session
  - `invalidate(sessionId)` → void
  - `deleteExpired()` → void

**Component: Rate Limit Cache**
- Responsibility: Distributed rate limit counters
- Location: `repositories/rate-limit.ts`
- Storage: Redis
- Methods:
  - `getCounter(userId, endpoint, window)` → number
  - `incrementCounter(userId, endpoint, window)` → number
  - `setExpiry(key, ttl)` → void

### 4. Middleware Layer

**Component: Rate Limit Middleware**
- Responsibility: Enforce rate limits before reaching handlers
- Location: `middleware/rate-limit.ts`
- Checks rate limit state, returns 429 if exceeded
- Sets response headers: `X-RateLimit-*`

**Component: Error Handler Middleware**
- Responsibility: Catch and format all errors consistently
- Location: `middleware/error-handler.ts`
- Transforms domain errors to standardized response format
- Generates request IDs, logs errors

**Component: Response Formatter Middleware**
- Responsibility: Format successful responses consistently
- Location: `middleware/response-formatter.ts`
- Wraps data in response envelope with metadata

**Component: Deprecation Warning Middleware**
- Responsibility: Add deprecation headers to v1 responses
- Location: `middleware/deprecation.ts`
- Headers: `Deprecation: true`, `Sunset: 2026-06-18T00:00:00Z`

### 5. API Route Handlers

**v1 Handlers (Legacy Support):**
- `handlers/v1/auth.ts` - Registration, login, logout
- `handlers/v1/users.ts` - User listing (all results), CRUD
- `handlers/v1/profiles.ts` - Profile operations

**v2 Handlers (New Features):**
- `handlers/v2/auth.ts` - Enhanced auth with better error messaging
- `handlers/v2/users.ts` - Paginated user listing, same CRUD
- `handlers/v2/profiles.ts` - Paginated profile listing

---

## Data Flow & Integration Points

### Authentication Flow (v1 & v2 compatible)

```
Client Request
    │
    ├─→ API Gateway (route to v1 or v2)
    │
    ├─→ Request Validator
    │   └─→ Schema validation (email, password format)
    │
    ├─→ Rate Limit Check (login endpoint: 5 attempts/5 min)
    │   └─→ Redis counter check
    │
    ├─→ Auth Handler (POST /auth/login)
    │
    ├─→ Auth Service
    │   ├─→ User Repository.findByEmail()
    │   ├─→ Database query (PostgreSQL)
    │   ├─→ Password hash comparison
    │   └─→ JWT generation (HS256)
    │
    ├─→ Session Repository.create()
    │   └─→ Store session token in PostgreSQL
    │
    ├─→ Response Formatter
    │   ├─→ Wrap {user, token, refreshToken}
    │   ├─→ Add metadata (v1/v2 specific)
    │   ├─→ Add deprecation headers (v1 only)
    │
    └─→ HTTP Response (200/401/429/500)
        ├─ Success: {user, token}
        ├─ Error: {error: {code, message, details}}
        └─ Rate limited: 429 with X-RateLimit headers
```

### User List with Pagination (v2)

```
Client Request: GET /api/v2/users?page=2&limit=20&role=admin
    │
    ├─→ Request Validator
    │   └─→ Validate page (int, ≥1), limit (int, 1-100), filters
    │
    ├─→ Authentication Middleware
    │   └─→ Verify JWT, extract user context
    │
    ├─→ Authorization Check
    │   └─→ Verify user has permission to list users
    │
    ├─→ Rate Limit Check
    │   └─→ Check per-user quota (100 req/min)
    │   └─→ Redis: increment user counter for "GET /users"
    │
    ├─→ User Handler v2
    │
    ├─→ User Service.listUsers()
    │   ├─→ Calculate offset: (page - 1) * limit
    │   ├─→ Call User Repository.findMany(filters, offset, limit)
    │   ├─→ Call User Repository.countTotal(filters)
    │   └─→ Return {users, total, page, limit, hasNext}
    │
    ├─→ Database Queries (PostgreSQL)
    │   ├─→ SELECT * FROM users WHERE role=? LIMIT ? OFFSET ?
    │   └─→ SELECT COUNT(*) FROM users WHERE role=?
    │
    ├─→ Response Formatter
    │   ├─→ {
    │   │     "data": [{user objects}],
    │   │     "meta": {
    │   │       "total": 523,
    │   │       "page": 2,
    │   │       "limit": 20,
    │   │       "has_next": true
    │   │     }
    │   │   }
    │
    └─→ HTTP 200 + X-RateLimit headers
```

### Error Handling Flow (v2)

```
Request → Handler → Business Logic
    │
    ├─→ Error occurs (ValidationError, NotFoundError, etc.)
    │
    ├─→ Error Thrown
    │   ├─ DomainError subclass with code and context
    │   └─ Stack trace captured
    │
    ├─→ Error Handler Middleware
    │   ├─→ Catch error (try/catch wrapper)
    │   ├─→ Map domain error to HTTP status (400, 401, 404, 500)
    │   ├─→ Generate request ID (uuid)
    │   ├─→ Log error with context (request_id, user_id, error)
    │   ├─→ Sanitize error message (don't leak internals)
    │   └─→ Format response
    │
    ├─→ Response
    │   {
    │     "error": {
    │       "code": "VALIDATION_ERROR",
    │       "message": "Email must be valid",
    │       "status": 400,
    │       "details": [{"field": "email", "message": "..."}],
    │       "request_id": "req_abc123",
    │       "timestamp": "2026-03-18T10:30:45Z"
    │     }
    │   }
    │
    └─→ HTTP 400/401/404/500 + error headers
```

### Integration Points Summary

| Component | v1 Integration | v2 Integration | Shared | Notes |
|-----------|---|---|---|---|
| PostgreSQL | User, Session, Profile tables | Same tables | Yes | No schema changes needed |
| Redis | Optional (caching) | Rate limit storage | Partial | v2 requires Redis |
| JWT Library | Token generation/validation | Same logic | Yes | Shared algorithm (HS256) |
| Email Service | Password reset notifications | Same | Yes | Async queue pattern |
| Logging | JSON logs with request ID | Enhanced logging | Yes | Elasticsearch/CloudWatch |
| Monitoring | Basic health checks | Enhanced metrics | Partial | v2 adds latency tracking |

---

## Migration Strategy & Phases

### Phase 1: Preparation (Week 1-2)

**Deliverables:**
1. Set up v2 routes without removing v1
2. Create new middleware stack (rate limiter, error handler)
3. Implement Redis for distributed rate limiting
4. Add deprecation headers to v1 endpoints
5. Deploy to staging with both versions active

**Tasks:**
- Scaffold v2 route handlers that delegate to shared services
- Configure Redis client with connection pooling
- Add request ID generation (uuid v4)
- Create error domain classes (ValidationError, NotFoundError, etc.)
- Update API documentation with v2 specs and migration guide
- Set up feature flag for rate limiting (disabled initially)

**Testing:**
- Unit tests for each v2 handler
- Integration tests for auth flow (both versions)
- Load test rate limiting with Redis
- Backward compatibility tests (v1 still works)

**Metrics:**
- All v1 endpoints pass existing regression suite
- v2 endpoints 100% test coverage
- Response time p99 < 100ms for simple queries

### Phase 2: Staged v2 Rollout (Week 3-6)

**Deployment Timeline:**
- Week 3: Internal users + staging
- Week 4: Beta customers (10% traffic)
- Week 5: Early adopters (25% traffic)
- Week 6: General availability (100% traffic to v2)

**Traffic Routing (gradual migration):**

```
Week 3: Internal (100% v1)
  └─ /api/v2 available for internal testing only

Week 4: Beta (90% v1, 10% v2 via header override)
  └─ Client-opt-in: use X-API-Version: 2 header

Week 5: Early Adopters (75% v1, 25% v2)
  └─ Account-level opt-in via API settings
  └─ Canary: 5% auto-routed to v2

Week 6: Dual Stack (50% v1, 50% v2)
  └─ Default v2, opt-in to v1
  └─ Documentation emphasizes v2

Week 12+: v1 Sunset (5% v1, 95% v2)
  └─ Only legacy customers on v1
  └─ Announce v1 sunset date
```

**Client Migration Path:**

Option A (Header Override):
```javascript
// Client code
const options = {
  headers: {
    'X-API-Version': '2',
    'Authorization': `Bearer ${token}`
  }
};
fetch('/api/users?page=1&limit=20', options);
```

Option B (Account Settings):
```
Dashboard → Settings → API Version → Select v2
// Automatically route all requests to /api/v2
```

Option C (Code Migration):
```javascript
// Before (v1)
const users = await api.get('/api/v1/users');
// After (v2)
const users = await api.get('/api/v2/users', { page: 1, limit: 20 });
```

**Monitoring During Rollout:**
- Error rate per version
- Latency percentiles (p50, p95, p99)
- Rate limit hit frequency
- Client migration % over time
- Breaking change incidents

### Phase 3: Stabilization & v1 Deprecation (Week 7-12)

**Activities:**
- Monitor v1 → v2 migration metrics
- Address breaking changes reported by clients
- Optimize hot paths in v2
- Plan v1 shutdown communication

**Deprecation Timeline:**
- Week 7: Announce v1 sunset (June 18, 2026)
- Week 8: Send email campaign to remaining v1 users
- Week 10: Display deprecation banners in API responses
- Week 12: Send final deadline reminders

**v1 Endpoint Patches (if needed):**
- Minimal bug fixes only
- No new features
- Security patches required
- Performance improvements only if critical

**Metrics Gate:**
- ≥ 90% of customers migrated to v2
- Zero breaking changes in 1 week
- Error rate ≤ 0.1% on v2
- Rate limit false positives < 0.5%

### Phase 4: v1 Sunset (Week 13)

**Actions:**
- Remove v1 routes from production
- Archive v1 documentation
- Update SDKs to v2-only
- Decommission v1 infrastructure

**Post-Sunset Runbook:**
- If critical incident: restore v1 from backup (1-hour RTO)
- Customer support: migration assistance during week 13
- Monitoring: watch error rates for 48 hours post-sunset

---

## Backward Compatibility Approach

### Strategy: URL-Based Dual Stack

**Architecture Decision:**
- v1 routes: `/api/v1/*` (legacy clients)
- v2 routes: `/api/v2/*` (new clients)
- Shared business logic layer (no code duplication)
- Separate response formatters for each version

**Handler Pattern:**

```typescript
// Shared service (both versions use)
const userService = {
  async listUsers(filters: UserFilters, page: number, limit: number) {
    const offset = (page - 1) * limit;
    const users = await userRepository.findMany(filters, offset, limit);
    const total = await userRepository.countTotal(filters);
    return { users, total, page, limit };
  }
};

// v1 Handler (all users, no pagination)
export async function listUsersV1(req: Request, res: Response) {
  const result = await userService.listUsers({}, 1, Number.MAX_SAFE_INTEGER);
  res.json({ users: result.users }); // Simple response
}

// v2 Handler (paginated with metadata)
export async function listUsersV2(req: Request, res: Response) {
  const page = parseInt(req.query.page) || 1;
  const limit = Math.min(parseInt(req.query.limit) || 20, 100);
  const result = await userService.listUsers(filters, page, limit);
  res.json({
    data: result.users,
    meta: {
      total: result.total,
      page: result.page,
      limit: result.limit,
      has_next: (page * limit) < result.total
    }
  });
}
```

### Compatibility Guarantees

| Aspect | v1 | v2 | Notes |
|--------|----|----|-------|
| Database schema | Unchanged | Unchanged | No migrations needed |
| Authentication | JWT (HS256) | JWT (HS256) | Same algorithm |
| User objects | Same fields | Same fields + metadata | v2 adds optional fields |
| Error format | Varies | Standardized | v1 continues to vary |
| Pagination | Not supported | Supported | v1 returns all records |
| Rate limiting | Not enforced | Enforced | v1 unaffected |
| Deprecated in | — | Week 7+ | Headers warn clients |

### Breaking Change Policy

**What v2 does NOT change:**
- User schema (email, password_hash, etc.)
- Authentication method (JWT)
- Endpoint paths (duplicated for v2, not replaced)
- Database access patterns

**What v2 DOES change:**
- Response envelope structure (adds `meta`, wraps `data`)
- Error format (standardized schema)
- Pagination (new parameters)
- Rate limit enforcement

**Migration Guide for Clients:**

```markdown
## v1 → v2 Migration

### Response Format Change
// v1
GET /api/v1/users → [user, user, ...]

// v2
GET /api/v2/users → { data: [user, ...], meta: {...} }

### Error Handling Change
// v1
{ message: "...", error: "..." } // varies by endpoint

// v2
{
  error: {
    code: "ERROR_CODE",
    message: "...",
    details: [...]
  }
}

### Pagination
// v1 (not available)
GET /api/v1/users → returns all users

// v2 (required)
GET /api/v2/users?page=1&limit=20
```

---

## New Features Implementation

### 1. Pagination Feature

**Implementation:**

```typescript
// Service layer (shared by v1 and v2)
interface PaginationParams {
  page: number;      // 1-indexed
  limit: number;     // 1-100
  offset?: number;   // calculated from page/limit
}

interface PaginatedResult<T> {
  data: T[];
  total: number;
  page: number;
  limit: number;
  has_next: boolean;
  has_prev: boolean;
}

// Repository (database)
async findMany(
  filters: UserFilters,
  offset: number,
  limit: number
): Promise<User[]> {
  return await db.query(
    `SELECT * FROM users WHERE ... LIMIT $1 OFFSET $2`,
    [limit, offset]
  );
}

async countTotal(filters: UserFilters): Promise<number> {
  const result = await db.query(
    `SELECT COUNT(*) FROM users WHERE ...`
  );
  return result.rows[0].count;
}

// v2 Handler
async function listUsersV2(req: Request, res: Response) {
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const limit = Math.min(Math.max(1, parseInt(req.query.limit) || 20), 100);
  const offset = (page - 1) * limit;

  const [users, total] = await Promise.all([
    userRepository.findMany(filters, offset, limit),
    userRepository.countTotal(filters)
  ]);

  res.json({
    data: users,
    meta: {
      total,
      page,
      limit,
      has_next: (page * limit) < total,
      has_prev: page > 1
    }
  });
}
```

**Optimization Considerations:**
- Index on commonly filtered columns (role, created_at)
- Count caching (invalidate on write)
- Cursor-based pagination for very large datasets (future)

### 2. Rate Limiting Feature

**Implementation:**

```typescript
// Rate Limit Service (uses Redis)
interface RateLimitConfig {
  userId: string;
  endpoint: string;        // e.g., "POST /auth/login"
  windowMs: number;        // 60000 for 1 minute
  maxRequests: number;     // 5 for login attempts
}

async function checkLimit(config: RateLimitConfig): Promise<RateLimitStatus> {
  const key = `ratelimit:${config.userId}:${config.endpoint}`;
  const now = Date.now();
  const windowStart = now - config.windowMs;

  // Remove old entries from sorted set
  await redis.zremrangebyscore(key, 0, windowStart);

  // Count requests in current window
  const count = await redis.zcard(key);

  if (count >= config.maxRequests) {
    const oldest = await redis.zrange(key, 0, 0);
    const resetTime = parseInt(oldest[0]) + config.windowMs;
    return {
      allowed: false,
      remaining: 0,
      resetTime,
      retryAfterSeconds: Math.ceil((resetTime - now) / 1000)
    };
  }

  // Add current request to set
  await redis.zadd(key, now, `${now}:${randomId()}`);
  await redis.expire(key, Math.ceil(config.windowMs / 1000));

  return {
    allowed: true,
    remaining: config.maxRequests - count - 1,
    resetTime: now + config.windowMs,
    retryAfterSeconds: 0
  };
}

// Middleware
async function rateLimitMiddleware(req: Request, res: Response, next: Function) {
  const config = getRateLimitConfig(req.path, req.user?.id);
  if (!config) {
    return next(); // No limit for this endpoint
  }

  const status = await rateLimiter.checkLimit(config);

  res.setHeader('X-RateLimit-Limit', config.maxRequests);
  res.setHeader('X-RateLimit-Remaining', status.remaining);
  res.setHeader('X-RateLimit-Reset', Math.floor(status.resetTime / 1000));

  if (!status.allowed) {
    return res.status(429).json({
      error: {
        code: 'RATE_LIMIT_EXCEEDED',
        message: 'Too many requests',
        retry_after_seconds: status.retryAfterSeconds
      }
    });
  }

  next();
}
```

**Rate Limit Tiers:**
- Public endpoints (login, register): 5 attempts / 5 minutes
- Authenticated endpoints (general): 100 requests / 1 minute
- Admin endpoints: 1000 requests / 1 minute
- Global limit: 10,000 requests / 1 minute (all users combined)

**Redis Key Structure:**
```
ratelimit:user123:POST /auth/login    → Sorted set of timestamps
ratelimit:user123:GET /api/v2/users   → Sorted set of timestamps
ratelimit:global:*                    → Counter across all requests
```

### 3. Improved Error Responses

**Error Taxonomy:**

```typescript
// Base error class
class APIError extends Error {
  constructor(
    public code: string,
    public message: string,
    public status: number,
    public details?: ErrorDetail[]
  ) {
    super(message);
  }
}

// Domain errors
class ValidationError extends APIError {
  constructor(details: ErrorDetail[]) {
    super('VALIDATION_ERROR', 'Validation failed', 400, details);
  }
}

class NotFoundError extends APIError {
  constructor(resource: string) {
    super('NOT_FOUND', `${resource} not found`, 404);
  }
}

class AuthenticationError extends APIError {
  constructor() {
    super('UNAUTHORIZED', 'Invalid credentials', 401);
  }
}

class RateLimitError extends APIError {
  constructor(public retryAfterSeconds: number) {
    super('RATE_LIMIT_EXCEEDED', 'Too many requests', 429);
  }
}

// Error handler middleware
app.use((err: any, req: Request, res: Response, next: Function) => {
  const requestId = req.id;

  if (err instanceof APIError) {
    logger.warn({
      level: 'warn',
      requestId,
      userId: req.user?.id,
      error: err.code,
      path: req.path
    });

    return res.status(err.status).json({
      error: {
        code: err.code,
        message: err.message,
        status: err.status,
        details: err.details || [],
        request_id: requestId,
        timestamp: new Date().toISOString()
      }
    });
  }

  // Unexpected error
  logger.error({
    level: 'error',
    requestId,
    userId: req.user?.id,
    error: err.message,
    stack: err.stack,
    path: req.path
  });

  res.status(500).json({
    error: {
      code: 'INTERNAL_ERROR',
      message: 'An unexpected error occurred',
      status: 500,
      request_id: requestId,
      timestamp: new Date().toISOString()
    }
  });
});
```

---

## Risk Management

### Technical Risks

| Risk | Probability | Impact | Mitigation |
|------|------------|--------|-----------|
| Redis connection failure | Medium | High | Fallback to local rate limiting, circuit breaker pattern |
| Database query performance degradation with pagination | Low | High | Index optimization, query analysis, load testing |
| Breaking changes in v2 not caught | Low | Critical | Comprehensive backwards compatibility test suite |
| Race conditions in rate limiting | Low | Medium | Redis Lua scripts for atomic operations |
| Memory leak in rate limit storage | Low | Medium | Automatic key expiration (TTL), monitoring memory usage |

### Operational Risks

| Risk | Probability | Impact | Mitigation |
|------|------------|--------|-----------|
| v1 unavailable during migration | Low | Critical | Parallel running for 3 months, quick rollback plan |
| Customer confusion on migration path | Medium | Medium | Clear documentation, email campaigns, support training |
| Incomplete migration leaving orphaned clients | Medium | Medium | Announce sunset date early, automated migration warnings |
| Rate limiting too aggressive | Medium | Medium | Conservative limits initially, adjust based on metrics |

### Mitigation Strategies

**Testing & Validation:**
```bash
# Pre-deployment testing
npm run test:unit              # All components
npm run test:integration       # v1 & v2 endpoints together
npm run test:backwards-compat   # Response format compatibility
npm run test:load              # Rate limiting under load
npm run test:chaos             # Redis failure, DB delays
```

**Rollback Plan:**
```
Trigger: Error rate > 5% or p99 latency > 500ms for v2
  ├─ Step 1: Roll back v2 routes (remove routes/v2.ts)
  ├─ Step 2: Restore traffic to v1 (point load balancer to v1 instance)
  ├─ Step 3: Keep Redis for v1 (rate limiting optional)
  ├─ Step 4: Investigate root cause
  ├─ Step 5: Fix and redeploy when confident
  └─ Expected RTO: 5-15 minutes
```

**Canary Deployment:**
```
Primary (90%) → Production instance (v1+v2)
Canary (10%) → Secondary instance (v2 only, watch metrics)

If canary error rate < production: increase canary to 50%
If canary latency < production: increase canary to 100%
```

---

## Testing Strategy

### Unit Tests

**Coverage Targets:**
- Auth Service: 95% (password validation, token generation)
- User Service: 95% (filtering, pagination logic)
- Rate Limiter: 98% (boundary conditions, edge cases)
- Error Handlers: 100% (all error types)

**Example Unit Tests:**

```typescript
describe('Rate Limiter Service', () => {
  it('should allow request within limit', async () => {
    const status = await rateLimiter.checkLimit({
      userId: 'user123',
      endpoint: 'GET /users',
      windowMs: 60000,
      maxRequests: 5
    });
    expect(status.allowed).toBe(true);
    expect(status.remaining).toBe(4);
  });

  it('should reject request exceeding limit', async () => {
    for (let i = 0; i < 5; i++) {
      await rateLimiter.checkLimit({ /* config */ });
    }
    const status = await rateLimiter.checkLimit({ /* config */ });
    expect(status.allowed).toBe(false);
    expect(status.remaining).toBe(0);
  });

  it('should reset counter after window expires', async () => {
    await rateLimiter.checkLimit({ /* config */ });
    jest.useFakeTimers().advanceTimersByTime(61000);
    const status = await rateLimiter.checkLimit({ /* config */ });
    expect(status.allowed).toBe(true);
  });
});

describe('User Service - Pagination', () => {
  it('should return correct page with metadata', async () => {
    const result = await userService.listUsers({}, 2, 10);
    expect(result.users).toHaveLength(10);
    expect(result.page).toBe(2);
    expect(result.limit).toBe(10);
    expect(result.has_next).toBe(result.total > 20);
  });

  it('should handle out-of-range page gracefully', async () => {
    const result = await userService.listUsers({}, 9999, 10);
    expect(result.users).toEqual([]);
    expect(result.has_next).toBe(false);
  });
});
```

### Integration Tests

**v1 ↔ v2 Compatibility:**
```typescript
describe('v1 ↔ v2 Backwards Compatibility', () => {
  it('should accept v1 auth request and work with v2 client', async () => {
    // Register via v1
    const registerRes = await fetch('/api/v1/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email: 'test@test.com', password: 'pass' })
    });
    const { token } = await registerRes.json();

    // Use token with v2
    const listRes = await fetch('/api/v2/users', {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    expect(listRes.status).toBe(200);
    const { data, meta } = await listRes.json();
    expect(Array.isArray(data)).toBe(true);
    expect(meta.page).toBe(1);
  });

  it('should standardize error format in v2', async () => {
    const res = await fetch('/api/v2/users/invalid', {
      headers: { 'Authorization': `Bearer ${token}` }
    });
    const { error } = await res.json();
    expect(error.code).toBeDefined();
    expect(error.message).toBeDefined();
    expect(error.request_id).toBeDefined();
    expect(error.timestamp).toBeDefined();
  });
});
```

### Load & Chaos Tests

```typescript
describe('Rate Limiting Under Load', () => {
  it('should handle concurrent requests correctly', async () => {
    const promises = Array(100).fill(null).map(() =>
      fetch('/api/v2/users', {
        headers: { 'Authorization': `Bearer ${token}` }
      })
    );

    const results = await Promise.all(promises);
    const rateLimited = results.filter(r => r.status === 429).length;

    // Expect ~95 to succeed (100 requests / 5 remaining per second)
    expect(rateLimited).toBeGreaterThan(0);
    expect(rateLimited).toBeLessThan(10);
  });
});

describe('Redis Connection Failure', () => {
  it('should fall back gracefully when Redis is unavailable', async () => {
    await redis.shutdown();

    const res = await fetch('/api/v2/users', {
      headers: { 'Authorization': `Bearer ${token}` }
    });

    // Should either:
    // Option 1: Return 503 with clear message
    expect([200, 503]).toContain(res.status);

    await redis.reconnect();
  });
});
```

---

## Monitoring & Observability

### Key Metrics

**API Metrics:**
- Request volume per endpoint (v1 vs v2)
- Error rate per endpoint (5xx, 4xx)
- Latency percentiles (p50, p95, p99, p999)
- Rate limit hits per user
- Cache hit rates

**Business Metrics:**
- % clients migrated to v2
- Top 10 failing endpoints
- Pagination usage patterns
- Error types distribution

**Infrastructure Metrics:**
- Redis memory usage (rate limit keys)
- PostgreSQL query times
- Database connection pool utilization
- JWT validation time

### Logging

**Request/Response Logging:**
```json
{
  "timestamp": "2026-03-18T10:30:45.123Z",
  "request_id": "req_abc123xyz789",
  "level": "info",
  "method": "GET",
  "path": "/api/v2/users",
  "status": 200,
  "latency_ms": 45,
  "user_id": "user123",
  "api_version": "v2",
  "query_params": {"page": 1, "limit": 20},
  "response_size_bytes": 2048,
  "rate_limit_remaining": 99
}
```

**Error Logging:**
```json
{
  "timestamp": "2026-03-18T10:30:45.123Z",
  "request_id": "req_abc123xyz789",
  "level": "error",
  "error_code": "VALIDATION_ERROR",
  "error_message": "Email must be valid",
  "error_details": [{"field": "email", "message": "Invalid format"}],
  "user_id": "user123",
  "path": "/api/v2/auth/register",
  "status": 400
}
```

### Alerting Rules

| Alert | Threshold | Action |
|-------|-----------|--------|
| Error rate spike | > 5% for 5 min | Page on-call engineer |
| Latency p99 | > 500ms for 10 min | Investigate database |
| Rate limit false positives | > 1% | Review limits config |
| Redis unavailable | Connection refused | Fallback to local, escalate |
| Database down | No connections | Immediate incident response |
| v1 traffic > 50% | After week 8 | Escalate to product |

### Dashboards

**v1 ↔ v2 Migration Dashboard:**
- Real-time traffic split (v1 % vs v2 %)
- Error rate comparison
- Latency comparison (p50, p95, p99)
- Top endpoints by volume

**Rate Limiting Dashboard:**
- Requests rejected per hour
- Busiest endpoints
- User with highest rate limit hits
- Redis memory usage

**Health Dashboard:**
- Database connection pool
- Cache hit rate
- Request queue depth
- Error rate by type

---

## Timeline & Milestones

### Overall Timeline: 13 Weeks (Q2 2026)

```
Week 1-2:   Phase 1 - Preparation
Week 3-6:   Phase 2 - Staged Rollout
Week 7-12:  Phase 3 - Stabilization & Deprecation
Week 13:    Phase 4 - v1 Sunset
```

### Detailed Milestones

**Week 1 (Mar 18-24):**
- [x] Set up v2 route structure
- [x] Implement rate limiting middleware + Redis integration
- [x] Create standardized error handler
- [ ] Write unit tests for all new components
- [ ] Deploy to staging environment

**Week 2 (Mar 25-31):**
- [ ] Comprehensive integration testing
- [ ] Performance benchmarking (v1 vs v2)
- [ ] Update API documentation
- [ ] Internal team training on v2
- [ ] Prepare monitoring dashboards

**Week 3 (Apr 1-7):**
- [ ] Deploy v2 to production (internal only)
- [ ] Enable feature flag for internal users
- [ ] Canary testing with 5% traffic
- [ ] Fix any edge cases
- [ ] Create migration guide for customers

**Week 4 (Apr 8-14):**
- [ ] Beta launch: 10% of customers opt-in
- [ ] Send migration guide to beta users
- [ ] Monitor error rates closely
- [ ] Fix reported issues
- [ ] Collect feedback for improvements

**Week 5 (Apr 15-21):**
- [ ] Early adopter phase: 25% of customers
- [ ] Auto-canary: 5% of traffic routed to v2
- [ ] Increase canary to 25% if metrics good
- [ ] Optimize hot paths if needed
- [ ] Blog post: "v2 is here, migration guide"

**Week 6 (Apr 22-28):**
- [ ] General availability: v2 as default
- [ ] Set default API version to v2 in SDKs
- [ ] Move 50% of traffic to v2 automatically
- [ ] Continue monitoring

**Week 7 (Apr 29-May 5):**
- [ ] Announce v1 sunset date (Jun 18, 2026)
- [ ] Send email to all remaining v1 users
- [ ] Provide migration incentives
- [ ] Update support documentation

**Week 8-12 (May 6-Jun 2):**
- [ ] Email campaigns (2-3x per week)
- [ ] Support team helping with migrations
- [ ] Monitor migration %, watch for holdouts
- [ ] Address any remaining issues
- [ ] Final communication: 2-week warning

**Week 13 (Jun 3-9):**
- [ ] Final deadline (June 9)
- [ ] Automated migration of remaining users (if possible)
- [ ] Turn off v1 routes
- [ ] Archive v1 documentation
- [ ] Post-incident review

### Go/No-Go Criteria

**After Phase 1 (Week 2):**
- ✅ All tests passing (unit + integration)
- ✅ v2 latency ≤ v1 latency
- ✅ Zero breaking changes identified
- ✅ Documentation complete

**Before Phase 2 (Week 3):**
- ✅ Monitoring in place (dashboards, alerts)
- ✅ Rollback plan documented and tested
- ✅ On-call rotation assigned
- ✅ Customer communication drafted

**Before Week 6 GA:**
- ✅ ≥ 50% customers opted into v2
- ✅ Error rate ≤ 0.1% on v2
- ✅ No critical issues in 1 week
- ✅ Customer feedback positive

**Before Week 13 Sunset:**
- ✅ ≥ 95% customers on v2
- ✅ < 5% traffic on v1
- ✅ No issues in 2 weeks
- ✅ Rollback plan archived

---

## Success Metrics

### Performance Metrics

| Metric | Target | Baseline | Measurement |
|--------|--------|----------|-------------|
| API latency (p50) | < 50ms | 100ms | Weekly average |
| API latency (p99) | < 200ms | 300ms | Weekly average |
| Error rate | < 0.1% | 0.2% | Real-time monitoring |
| Rate limit hit rate | < 1% | N/A | Real-time monitoring |
| Pagination query time | < 100ms | N/A | Load test |
| Rate limit check time | < 5ms | N/A | Benchmark test |

### Business Metrics

| Metric | Target | By When |
|--------|--------|---------|
| v2 adoption | 50% | Week 6 |
| v2 adoption | 90% | Week 10 |
| Customer satisfaction (v2) | 4.5/5 | Week 8 |
| Support tickets (migration) | < 10/week | Week 10 |
| Zero production incidents | 100% | Week 13 |

### Technical Metrics

| Metric | Target | Method |
|--------|--------|--------|
| Test coverage | > 90% | Codecov |
| Backwards compatibility score | 100% | Integration tests |
| Feature completeness | 100% | Checklist |
| Documentation quality | 4.5/5 | Peer review |
| Code review turn-around | < 24 hours | GitHub |

### Adoption Metrics

**Tracking v2 Migration:**
```sql
-- Weekly report
SELECT
  DATE_TRUNC('week', created_at) as week,
  api_version,
  COUNT(DISTINCT user_id) as users,
  SUM(request_count) as requests
FROM api_metrics
GROUP BY 1, 2
ORDER BY 1 DESC;

-- Customer adoption
SELECT
  COUNT(*) as total_customers,
  COUNT(CASE WHEN default_api_version = 'v2' THEN 1 END) as v2_customers,
  ROUND(100.0 * COUNT(CASE WHEN default_api_version = 'v2' THEN 1 END) / COUNT(*), 1) as v2_percent
FROM customers;
```

---

## Resource Requirements

### Team

- **1 Backend Engineer** (lead) - API implementation, testing
- **1 DevOps/Infra Engineer** - Monitoring, deployment, Redis setup
- **1 Product Manager** - Customer communication, rollout strategy
- **1 Tech Writer** - Documentation, migration guides
- **0.5 QA Engineer** - Test planning, edge case testing

**Estimated Effort: 8 weeks FTE**

### Infrastructure

**New Services:**
- Redis cluster (3-node, HA):
  - Development: 2GB RAM
  - Staging: 4GB RAM
  - Production: 16GB RAM (high availability)

**Existing Services (scaled):**
- PostgreSQL: No schema changes, monitoring enhanced
- API servers: No new servers needed

**Monitoring:**
- Datadog / CloudWatch dashboard
- PagerDuty integration
- Slack alerts

### Costs (Estimated)

| Item | Monthly Cost | Notes |
|------|--------------|-------|
| Redis cluster (HA) | $500-1000 | Including backups, monitoring |
| Monitoring tools | $200-400 | Already budgeted |
| Temporary capacity scaling | $500-1500 | During load testing |
| **Total** | **~$1200-2900** | 3-month project |

---

## Communication Plan

### Stakeholder Communication

**Week 1:**
- [ ] Engineering team kickoff
- [ ] Architecture review with senior engineers
- [ ] Share migration plan with product team

**Week 2:**
- [ ] Update roadmap with v1 sunset date (June 18, 2026)
- [ ] Inform sales team (impacts new customer onboarding)
- [ ] Prepare customer announcement (schedule for Week 7)

**Week 7:**
- [ ] Email to all customers: "v1 sunset announcement"
- [ ] Blog post: "API v2 launch, migration guide"
- [ ] Webinar: "Migrating to API v2" (optional)

**Week 10:**
- [ ] Follow-up email: "Migrate now, final 2 weeks"
- [ ] Support ticket templates prepared
- [ ] In-app notification: "Your API version is deprecated"

**Week 13:**
- [ ] Final deadline email
- [ ] Celebrate successful migration (internal)
- [ ] Post-mortem meeting

### Customer Messaging Template

**Email Subject:** "Deprecation Notice: API v1 Sunset on June 18, 2026"

```
Dear API User,

We're excited to announce the availability of our new REST API v2,
featuring improved pagination, rate limiting, and error handling.

To ensure a smooth transition:

TIMELINE:
- Today: v2 available (parallel with v1)
- March 30: Migration guide published
- May 6: Final deadline for migration
- June 18: v1 will be discontinued

MIGRATION STEPS:
1. Read the migration guide: https://docs.example.com/migrate-to-v2
2. Update your client library to use /api/v2 routes
3. Test in staging first
4. Deploy to production

NEW FEATURES IN v2:
- Pagination support with metadata
- Rate limiting with clear headers
- Standardized error responses
- Better performance

NEED HELP?
- Migration guide: https://docs.example.com/v2-guide
- Support: support@example.com
- Office hours: Tuesdays 2-3 PM UTC

Thank you for using our API!

Best regards,
API Team
```

---

## Conclusion

This migration plan provides a comprehensive roadmap for evolving the user management API from v1 to v2 with minimal disruption. By employing a staged rollout, maintaining backward compatibility, and providing clear communication pathways, we achieve:

1. **Technical Excellence:** New features (pagination, rate limiting, error standardization) improve reliability and developer experience
2. **Risk Mitigation:** Parallel operation for 3 months allows safe migration with easy rollback
3. **Customer Success:** Clear migration path and supportive timeline reduce friction
4. **Operational Readiness:** Enhanced monitoring and testing ensure production stability

**Critical Success Factors:**
- Execute Phase 1 preparation completely before any production traffic
- Monitor error rates obsessively during canary phases
- Maintain clear, honest communication with customers
- Keep v1 stable and responsive during transition period
- Have a practiced rollback plan ready at all times

**Next Steps:**
1. Present plan to architecture review board
2. Assign team members and establish sprint schedule
3. Set up Redis infrastructure in staging
4. Begin Phase 1 implementation (Week 1-2)
