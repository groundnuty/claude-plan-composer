# Plan: REST API Migration from v1 to v2 - User Management Service

## Executive Summary

This plan outlines the migration of a user management REST API from v1 to v2, introducing pagination, rate limiting, and improved error responses while maintaining full backward compatibility for 3 months. The architecture is designed as a layered system with versioned routing, unified middleware, and a gradually deprecating v1 shim layer.

---

## 1. Current State Analysis

### V1 API Structure
- **Endpoints**:
  - `POST /users` - Registration
  - `POST /auth/login` - Authentication
  - `GET /users/{id}` - Profile retrieval
  - `PUT /users/{id}` - Profile update
  - `DELETE /users/{id}` - Account deletion

- **Limitations**:
  - No pagination (returns all results)
  - No rate limiting (vulnerable to abuse)
  - Generic error responses (non-standard HTTP status codes)
  - No request/response versioning headers
  - Limited filtering and sorting capabilities
  - No per-user resource limits

---

## 2. V2 Requirements & Goals

### Feature Additions
1. **Pagination**: Cursor-based + offset pagination, configurable page sizes
2. **Rate Limiting**: Per-user and per-IP limits, quota headers
3. **Improved Error Responses**: RFC 7807 Problem Details format
4. **Enhanced Filtering**: Query parameters for advanced filtering
5. **API Versioning Headers**: Content negotiation via Accept headers
6. **Deprecation Signaling**: Sunset/Deprecated headers on v1 routes

### Non-Functional Goals
- Maintain 99.9% availability during migration
- Zero breaking changes to v1 API
- Client-driven migration timeline
- Clear deprecation communication (6-week warning before shutdown)

---

## 3. System Architecture

### 3.1 High-Level Architecture Diagram

```
┌─────────────────────────────────────────────────────────────┐
│                     API Gateway / Load Balancer              │
└──────────────────────────┬──────────────────────────────────┘
                           │
        ┌──────────────────┼──────────────────┐
        │                  │                  │
    ┌───▼────┐        ┌────▼────┐       ┌────▼────┐
    │ Router │        │ Router  │       │ Router  │
    │ (v1)   │        │ (v2)    │       │(Legacy) │
    └───┬────┘        └────┬────┘       └────┬────┘
        │                  │                  │
        └──────────────────┼──────────────────┘
                           │
        ┌──────────────────┼──────────────────┐
        │                  │                  │
    ┌───▼──────────────────▼──────────────────▼───┐
    │      Unified Middleware Stack               │
    │  ┌─────────────────────────────────────┐   │
    │  │ 1. Request Logging & Tracing        │   │
    │  │ 2. Authentication (JWT/OAuth2)      │   │
    │  │ 3. Rate Limiting Enforcement        │   │
    │  │ 4. Request Validation               │   │
    │  │ 5. Content Negotiation              │   │
    │  │ 6. CORS & Security Headers          │   │
    │  └─────────────────────────────────────┘   │
    └───┬──────────────────────────────────────────┘
        │
        └─────────────────┬─────────────────────┐
                          │                     │
        ┌─────────────────▼──────┐    ┌────────▼───────┐
        │  Service Layer         │    │ V1 Adapter     │
        │  ┌──────────────────┐  │    │ (Shim Layer)   │
        │  │ UserService      │  │    │                │
        │  │ - register()     │  │    │ Transforms v1  │
        │  │ - login()        │  │    │ requests →     │
        │  │ - getProfile()   │  │    │ v2 format      │
        │  │ - updateProfile()│  │    │                │
        │  │ - deleteAccount()│  │    │ Converts v2    │
        │  └──────────────────┘  │    │ responses →    │
        │                        │    │ v1 format      │
        └─────────────────┬──────┘    └────────┬───────┘
                          │                     │
        ┌─────────────────▼─────────────────────▼────┐
        │     Repository & Data Access Layer         │
        │  ┌──────────────────────────────────────┐  │
        │  │ UserRepository                       │  │
        │  │ - create(userData)                   │  │
        │  │ - findById(id)                       │  │
        │  │ - find(filters, pagination, sort)    │  │
        │  │ - update(id, changes)                │  │
        │  │ - delete(id)                         │  │
        │  └──────────────────────────────────────┘  │
        └─────────────────┬─────────────────────────┘
                          │
        ┌─────────────────▼─────────────────────────┐
        │     Database Layer                        │
        │  ┌──────────────────────────────────────┐ │
        │  │ Primary (MySQL/PostgreSQL)           │ │
        │  └──────────────────────────────────────┘ │
        │  ┌──────────────────────────────────────┐ │
        │  │ Cache (Redis)                        │ │
        │  │ - User profiles (TTL: 5min)          │ │
        │  │ - Rate limit counters (TTL: 1min)    │ │
        │  └──────────────────────────────────────┘ │
        └───────────────────────────────────────────┘
```

### 3.2 Component Breakdown

#### **A. Router Layer (Request Routing)**

| Component | Responsibility | Implementation |
|-----------|-----------------|-----------------|
| **V1 Router** | Route v1 endpoints, apply deprecation headers | Express/FastifyRouter with middleware |
| **V2 Router** | Route v2 endpoints with new features | Separate router instance, strict validation |
| **Legacy Router** | Fallback for unrecognized versions | 404 responder |

#### **B. Middleware Stack (Unified Processing)**

| Middleware | Purpose | V1 Application | V2 Application |
|-----------|---------|------------------|-----------------|
| **Request Logging** | Distributed tracing, audit trail | ✓ | ✓ |
| **Auth** | JWT/OAuth2 validation | ✓ | ✓ |
| **Rate Limiting** | Enforce quotas per user/IP | Mock/log only | Enforce |
| **Request Validation** | Schema validation (Zod/Joi) | Basic | Strict |
| **Content Negotiation** | API version selection | Accept header parse | Required |
| **Security Headers** | CORS, CSP, X-Frame-Options | ✓ | ✓ |
| **Error Handler** | Standardize error responses | Adapter applied | Native |

#### **C. Service Layer (Business Logic)**

**UserService** (Single instance, shared):
```typescript
class UserService {
  async register(input: RegisterInput): Promise<User>
  async login(credentials: Credentials): Promise<AuthToken>
  async getProfile(userId: string): Promise<UserProfile>
  async updateProfile(userId: string, changes: ProfileUpdate): Promise<UserProfile>
  async deleteAccount(userId: string): Promise<void>
  async listUsers(filters?: Filter[], pagination?: Pagination, sort?: Sort[]): Promise<PaginatedResult<User>>
}
```

All methods return v2-native data structures. V1 adapter transforms outputs.

#### **D. V1 Adapter/Shim Layer**

Purpose: Translate v1 requests → internal v2 format, v2 responses → v1 format

```typescript
class V1Adapter {
  // Request transformation
  transformRegisterRequest(v1Req): RegisterInput
  transformLoginRequest(v1Req): Credentials

  // Response transformation
  transformUserResponse(v2User): V1UserFormat
  transformErrorResponse(v2Error): V1ErrorFormat

  // Metadata injection
  addDeprecationHeaders(res): void  // Sunset, Deprecated headers
}
```

#### **E. Repository Layer (Data Access)**

**UserRepository**:
```typescript
class UserRepository {
  async create(userData: UserCreateInput): Promise<User>
  async findById(id: string, opts?: {cache?: boolean}): Promise<User | null>
  async find(
    filters?: Filter[],
    pagination?: {limit, cursor?, offset?},
    sort?: SortOption[]
  ): Promise<{data: User[], cursor?: string, total?: number}>
  async update(id: string, changes: UserUpdateInput): Promise<User>
  async delete(id: string): Promise<void>
}
```

#### **F. Cache Layer (Redis)**

| Key Pattern | TTL | Purpose |
|-----------|-----|---------|
| `user:{id}` | 5 min | Profile cache (L1) |
| `rate-limit:{userId}:{window}` | 1 min | Rate limit counters |
| `rate-limit:{ip}:{window}` | 1 min | IP-based rate limits |
| `session:{token}` | 24h | Auth session cache |

#### **G. Database Layer**

**Primary DB Schema** (unified, backward compatible):
```sql
-- Users table (V2 design, v1-compatible)
CREATE TABLE users (
  id UUID PRIMARY KEY,
  email VARCHAR(255) UNIQUE NOT NULL,
  password_hash VARCHAR(512) NOT NULL,
  first_name VARCHAR(255),
  last_name VARCHAR(255),
  profile_data JSONB,  -- Flexible profile extension
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  deleted_at TIMESTAMP,  -- Soft delete support
  INDEX idx_email (email),
  INDEX idx_created_at (created_at DESC)
);

-- Rate limit tracking
CREATE TABLE rate_limit_logs (
  id UUID PRIMARY KEY,
  user_id UUID,
  ip_address VARCHAR(45),
  endpoint VARCHAR(255),
  timestamp TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_user_timestamp (user_id, timestamp),
  INDEX idx_ip_timestamp (ip_address, timestamp)
);
```

---

## 4. API Design & Versioning

### 4.1 Endpoint Mapping

#### V1 Endpoints (with deprecation warnings)
```
POST /users
  Header: Deprecated: true, Sunset: <3-month deadline>

POST /auth/login
  Header: Deprecated: true

GET /users/{id}
  Header: Deprecated: true

PUT /users/{id}
  Header: Deprecated: true

DELETE /users/{id}
  Header: Deprecated: true
```

#### V2 Endpoints (new capabilities)
```
POST /v2/users (Registration)
GET /v2/users (List with pagination/filtering)
GET /v2/users/{id} (Get profile)
POST /v2/users/{id} (Update profile)
DELETE /v2/users/{id} (Delete account)

POST /v2/auth/login (Authentication)
POST /v2/auth/refresh (Token refresh - NEW)
POST /v2/auth/logout (Session invalidation - NEW)

GET /v2/users/{id}/audit-log (NEW - activity history)
```

### 4.2 Request/Response Format Evolution

#### V1 Format (Legacy)
```json
// Request
{
  "email": "user@example.com",
  "password": "secret"
}

// Response (inconsistent error codes)
{
  "status": "success",
  "data": { "id": "123", "email": "..." },
  "error": null
}

// Error (non-standard)
{
  "error": "Invalid credentials",
  "code": "AUTH_FAILED"
}
```

#### V2 Format (Standardized)
```json
// Request
{
  "email": "user@example.com",
  "password": "secret",
  "first_name": "John",
  "last_name": "Doe"
}

// Success Response
{
  "data": {
    "id": "550e8400-e29b-41d4-a716-446655440000",
    "email": "user@example.com",
    "first_name": "John",
    "last_name": "Doe",
    "created_at": "2026-03-18T10:30:00Z",
    "updated_at": "2026-03-18T10:30:00Z"
  },
  "meta": {
    "api_version": "2.0",
    "timestamp": "2026-03-18T10:30:00Z"
  }
}

// List Response with Pagination
{
  "data": [
    { "id": "...", "email": "...", ... },
    { "id": "...", "email": "...", ... }
  ],
  "pagination": {
    "cursor": "eyJvZmZzZXQiOjIwfQ==",
    "limit": 20,
    "has_more": true,
    "total": 150
  },
  "meta": {
    "api_version": "2.0"
  }
}

// Error Response (RFC 7807)
{
  "type": "https://api.example.com/errors/invalid-credentials",
  "title": "Invalid Credentials",
  "status": 401,
  "detail": "The email or password provided is incorrect.",
  "instance": "/v2/auth/login",
  "request_id": "req-550e8400-e29b-41d4-a716",
  "trace_id": "trace-550e8400-e29b-41d4-a716"
}
```

### 4.3 Versioning Strategy

**Header-based negotiation** (primary):
```
Accept: application/vnd.api+json; version=2.0
Accept: application/json; api-version=2
```

**URL-based routing** (secondary):
```
/v2/users  → V2 service paths
/users     → V1 adapter wraps v2, applies v1 format
```

**Client-driven timeout**: Accept header validation
- If client sends `version=1` explicitly → serve v1
- If client sends `version=2` → serve v2
- If ambiguous → default to v2 with deprecation warning

---

## 5. Pagination Implementation

### 5.1 Pagination Strategy

**Cursor-based pagination** (recommended for v2):
- Stateless, index-friendly
- Resistant to data insertion/deletion race conditions
- Suitable for large datasets

**Offset pagination** (fallback for v2, legacy for v1):
- Simple for UI implementation
- Limit to 1000 max offset (prevents deep pagination performance issues)

### 5.2 Cursor Structure & Flow

```typescript
// Cursor format (base64-encoded JSON)
{
  "offset": 20,
  "sort_key": "created_at",
  "sort_order": "DESC",
  "filters": {"status": "active"}
}

// Encoding
const cursor = Buffer.from(JSON.stringify(params)).toString('base64')
// eyJvZmZzZXQiOjIwLCJzb3J0X2tleSI6ImNyZWF0ZWRfYXQiLCJzb3J0X29yZGVyIjoiREVTQyJ9

// Request
GET /v2/users?limit=20&cursor=eyJvZmZzZXQ6MjB9&sort=-created_at&filter[status]=active
```

### 5.3 Implementation Details

```typescript
// Controller level
async listUsers(req: Request): Promise<void> {
  const {limit = 20, cursor, sort = '-created_at', filter = {}} = req.query

  const pagination = {
    limit: Math.min(limit, 100),
    cursor: cursor ? Buffer.from(cursor, 'base64').toString() : undefined
  }

  const result = await userService.listUsers(
    parseFilters(filter),
    pagination,
    parseSort(sort)
  )

  res.json({
    data: result.data,
    pagination: {
      cursor: result.nextCursor ? Buffer.from(...).toString('base64') : null,
      limit: pagination.limit,
      has_more: result.has_more,
      total: result.total
    }
  })
}

// Repository level
async find(filters, pagination, sort) {
  let query = db.table('users')

  // Apply filters
  for (const filter of filters) {
    query = query.where(filter.field, filter.op, filter.value)
  }

  // Apply sort
  for (const {field, order} of sort) {
    query = query.orderBy(field, order)
  }

  // Apply pagination
  let offset = 0
  if (pagination.cursor) {
    const decoded = JSON.parse(Buffer.from(pagination.cursor, 'base64').toString())
    offset = decoded.offset
  }

  const limit = pagination.limit
  const data = await query.offset(offset).limit(limit + 1).toArray()

  const hasMore = data.length > limit
  const items = hasMore ? data.slice(0, -1) : data

  return {
    data: items,
    nextCursor: hasMore ? encodeNextCursor(offset + limit) : null,
    has_more: hasMore,
    total: await query.count()
  }
}
```

---

## 6. Rate Limiting Architecture

### 6.1 Rate Limiting Strategy

**Token Bucket Algorithm**:
- Per-user: 1000 requests/hour (configurable)
- Per-IP: 5000 requests/hour (burst-friendly for proxies)
- Sliding window using Redis ZADD with timestamps

### 6.2 Rate Limit Configuration

```yaml
# Rate Limiting Tiers
rate_limits:
  authenticated_user:
    requests_per_hour: 1000
    burst_size: 100
  unauthenticated_user:
    requests_per_hour: 100
    burst_size: 20
  ip_based:
    requests_per_hour: 5000
    burst_size: 500
  endpoint_specific:
    "POST /v2/auth/login":
      requests_per_hour: 30
      burst_size: 5
    "POST /v2/users":
      requests_per_hour: 10
      burst_size: 2
```

### 6.3 Rate Limit Enforcement & Headers

```typescript
// Middleware
async function rateLimitMiddleware(req, res, next) {
  const userId = req.user?.id
  const ipAddress = req.ip
  const endpointKey = `${req.method} ${req.path}`

  const key = userId
    ? `rate-limit:user:${userId}`
    : `rate-limit:ip:${ipAddress}`

  const config = getRateLimitConfig(req)
  const limit = await checkRateLimit(redis, key, config)

  // Response headers (RFC 6585)
  res.set({
    'X-RateLimit-Limit': limit.maxRequests,
    'X-RateLimit-Remaining': limit.remaining,
    'X-RateLimit-Reset': limit.resetTimestamp,
    'Retry-After': limit.remaining === 0 ? limit.retryAfterSeconds : undefined
  })

  if (limit.exceeded) {
    return res.status(429).json({
      type: 'https://api.example.com/errors/rate-limit-exceeded',
      title: 'Rate Limit Exceeded',
      status: 429,
      detail: `Rate limit of ${config.requests_per_hour} requests/hour exceeded.`,
      retry_after: limit.retryAfterSeconds
    })
  }

  next()
}

// Redis implementation (sliding window)
async function checkRateLimit(redis, key, config) {
  const now = Date.now() / 1000  // Unix seconds
  const window = now - 3600  // Last hour

  // Remove old entries
  await redis.zremrangebyscore(key, '-inf', window)

  // Count requests in window
  const count = await redis.zcard(key)

  const remaining = Math.max(0, config.requests_per_hour - count)
  const exceeded = count >= config.requests_per_hour

  if (!exceeded) {
    await redis.zadd(key, now, `${now}-${uuid()}`)  // Record new request
    await redis.expire(key, 3600)  // TTL: 1 hour
  }

  return {
    remaining,
    exceeded,
    maxRequests: config.requests_per_hour,
    resetTimestamp: Math.floor(window) + 3600,
    retryAfterSeconds: exceeded ? 60 : 0
  }
}
```

### 6.4 V1 Rate Limiting Behavior

For v1 endpoints, rate limiting is **logged but not enforced**:
```typescript
// V1 middleware patch
if (req.path.startsWith('/users') && !req.path.startsWith('/v2')) {
  const limit = await checkRateLimit(...)
  if (limit.exceeded) {
    logger.warn('v1-rate-limit-exceeded', {userId, ip, count: limit.count})
    // Don't block - only warn for gradual migration
  }
  next()
}
```

---

## 7. Error Handling & Response Standardization

### 7.1 Error Response Format (RFC 7807)

```typescript
interface ErrorResponse {
  type: string  // URI to error type documentation
  title: string  // HTTP status text
  status: number  // HTTP status code
  detail: string  // Specific error description
  instance: string  // Request URI path
  request_id: string  // Tracing ID
  trace_id: string  // Distributed trace ID
  extensions?: {  // Domain-specific fields
    code?: string
    field_errors?: Record<string, string[]>
    retry_after?: number
  }
}
```

### 7.2 Common Error Cases

```typescript
// Validation error (400)
{
  type: 'https://api.example.com/errors/validation-failed',
  title: 'Bad Request',
  status: 400,
  detail: 'Request validation failed',
  instance: '/v2/users',
  extensions: {
    field_errors: {
      email: ['Email is required', 'Email format is invalid'],
      password: ['Password must be at least 8 characters']
    }
  }
}

// Authentication error (401)
{
  type: 'https://api.example.com/errors/unauthorized',
  title: 'Unauthorized',
  status: 401,
  detail: 'Invalid authentication credentials',
  instance: '/v2/users/550e8400/profile'
}

// Rate limit (429)
{
  type: 'https://api.example.com/errors/rate-limit-exceeded',
  title: 'Too Many Requests',
  status: 429,
  detail: 'Rate limit exceeded: 1000 requests per hour',
  extensions: {
    retry_after: 45
  }
}

// Not found (404)
{
  type: 'https://api.example.com/errors/resource-not-found',
  title: 'Not Found',
  status: 404,
  detail: 'User with ID 550e8400-e29b-41d4-a716 not found',
  instance: '/v2/users/550e8400-e29b-41d4-a716'
}
```

### 7.3 Error Response Middleware

```typescript
// Global error handler
app.use((err, req, res, next) => {
  const errorId = generateRequestId()
  const traceId = req.traceId || errorId

  logger.error('request-error', {
    traceId,
    errorId,
    path: req.path,
    method: req.method,
    status: err.status || 500,
    error: err.message,
    stack: process.env.NODE_ENV === 'development' ? err.stack : undefined
  })

  const response = mapErrorToResponse(err, {
    instance: req.path,
    request_id: errorId,
    trace_id: traceId
  })

  // V1 adapter: transform to v1 format if needed
  const version = getApiVersion(req)
  const finalResponse = version === '1'
    ? v1Adapter.transformErrorResponse(response)
    : response

  res.status(response.status).json(finalResponse)
})

// Error mapping function
function mapErrorToResponse(err, context) {
  const mapping = {
    ValidationError: {
      status: 400,
      type: 'https://api.example.com/errors/validation-failed'
    },
    AuthenticationError: {
      status: 401,
      type: 'https://api.example.com/errors/unauthorized'
    },
    AuthorizationError: {
      status: 403,
      type: 'https://api.example.com/errors/forbidden'
    },
    NotFoundError: {
      status: 404,
      type: 'https://api.example.com/errors/resource-not-found'
    },
    RateLimitError: {
      status: 429,
      type: 'https://api.example.com/errors/rate-limit-exceeded'
    }
  }

  const config = mapping[err.constructor.name] || {
    status: 500,
    type: 'https://api.example.com/errors/internal-server-error'
  }

  return {
    type: config.type,
    title: HTTP_STATUS_TEXTS[config.status],
    status: config.status,
    detail: err.message,
    ...context,
    extensions: {
      code: err.code,
      ...err.extensions
    }
  }
}
```

---

## 8. Backward Compatibility Strategy

### 8.1 V1 Shim Implementation

All V1 requests route through an adapter layer that:
1. Accepts v1 request format
2. Transforms to v2 internal format
3. Calls v2 service methods
4. Transforms v2 response back to v1 format
5. Adds deprecation headers

```typescript
// V1 request handler example
app.post('/users', async (req, res, next) => {
  try {
    // Transform v1 → v2
    const v2Input = v1Adapter.transformRegisterRequest(req.body)

    // Call v2 service
    const v2User = await userService.register(v2Input)

    // Transform v2 → v1
    const v1User = v1Adapter.transformUserResponse(v2User)

    // Add deprecation headers
    res.set({
      'Deprecated': 'true',
      'Sunset': new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toUTCString(),
      'Warning': '299 - "Deprecated API version. Migrate to v2"'
    })

    res.json({
      status: 'success',
      data: v1User,
      error: null
    })
  } catch (err) {
    next(err)
  }
})
```

### 8.2 Compatibility Matrix

| Feature | V1 Behavior | V2 Behavior | Notes |
|---------|------------|------------|-------|
| **Pagination** | N/A (returns all) | Cursor/offset based | V1 adapter sets limit=9999 internally |
| **Rate Limiting** | Not enforced | Enforced with 429 | V1 logged, not blocked |
| **Error Format** | Generic custom | RFC 7807 | V1 adapter maps back to custom format |
| **Filtering** | No support | Query params | V1 ignores filters |
| **Sorting** | No support | Query params | V1 ignores sort order |
| **Versioning** | None | Accept header | V1 is default for legacy clients |
| **Response Structure** | `{status, data, error}` | `{data, meta}` | Adapter transforms |

### 8.3 Migration Timeline

```
Week 1-2: Release v2 (parallel with v1, v1 unaffected)
  - V1 endpoints operational
  - V2 endpoints available
  - Deprecation headers on v1

Week 3-8: Migration Period (6 weeks)
  - Clear communication: email, docs, banners
  - Gradual v1 client migration
  - Rate limiting logged (not enforced) on v1

Week 9-12: Enforcement Phase (final month)
  - Rate limiting enforced on v1 (if still in use)
  - Final deprecation warnings

Post-Week 12: Shutdown (after 3 months)
  - V1 endpoints return 410 Gone
  - Archive v1 docs
```

---

## 9. Data Flow & Integration Points

### 9.1 Request Processing Flow (V2)

```
1. Client Request
   ├─ POST /v2/users
   ├─ Headers: {Authorization: Bearer token, Accept: application/json}
   └─ Body: {email, password, first_name, last_name}

2. API Gateway / Load Balancer
   ├─ TLS termination
   ├─ Request routing (v2 path)
   └─ Forwarding to service

3. Router Layer (V2Router)
   ├─ Route matching: POST /v2/users
   └─ Handler: registerController

4. Middleware Stack
   ├─ RequestLogging: {trace_id, request_id, timestamp}
   ├─ Authentication: JWT validation, user context injection
   ├─ RateLimiting: token bucket check, headers injection
   ├─ RequestValidation: Zod schema validation
   └─ ContentNegotiation: version=2 confirmation

5. Controller (registerController)
   ├─ Extract validated body
   ├─ Call userService.register()
   └─ Transform response

6. Service Layer (UserService.register)
   ├─ Hash password (bcrypt)
   ├─ Check email uniqueness (cache + db)
   ├─ Create user record (db)
   ├─ Invalidate cache (email index)
   ├─ Generate JWT token
   └─ Return User object

7. Repository Layer (UserRepository.create)
   ├─ SQL INSERT
   ├─ Conflict check (unique email)
   ├─ Return created entity
   └─ Cache invalidation (redis DEL)

8. Database Layer
   ├─ Execute INSERT
   ├─ Trigger audit log
   └─ Return inserted record

9. Response Composition
   ├─ Transform data: User → {id, email, first_name, last_name, created_at}
   ├─ Add metadata: {api_version: "2.0", timestamp}
   ├─ Inject headers: {X-RateLimit-*, Vary: Accept}
   └─ Serialize to JSON

10. Client Response
    └─ 201 Created
        ├─ Headers: {Content-Type: application/json, Sunset: ...}
        └─ Body:
           {
             "data": {id, email, ...},
             "meta": {api_version: "2.0", timestamp}
           }
```

### 9.2 V1 Request Processing Flow (with Adapter)

```
1. Client Request (Legacy)
   └─ POST /users
      Body: {email, password}

2. Router Layer (V1Router)
   ├─ Route matching: POST /users
   └─ Handler: registerControllerV1

3. Middleware Stack
   ├─ RequestLogging
   ├─ Authentication
   ├─ RateLimiting (logged, not enforced)
   └─ RequestValidation

4. V1 Adapter - Request Transform
   └─ v1Input {email, password}
      ↓
      v2Input {email, password, first_name: null, last_name: null}

5. Service Layer (same as v2)
   └─ userService.register(v2Input)
      Returns: v2User object

6. V1 Adapter - Response Transform
   └─ v2User {id, email, first_name, last_name, created_at}
      ↓
      v1User {id, email}  (filtered fields)

7. Response with Deprecation Headers
   └─ 200 OK
      ├─ Deprecated: true
      ├─ Sunset: <date 3 months from now>
      ├─ Content-Type: application/json
      └─ Body:
         {
           "status": "success",
           "data": {id, email},
           "error": null
         }
```

### 9.3 Integration Points & Dependencies

```
┌─────────────────────────────────────────────────────────┐
│                   External Integrations                   │
└────────────┬──────────────────────────────────┬──────────┘
             │                                  │
       ┌─────▼────────┐               ┌────────▼──────┐
       │ Email Service │               │ Auth Provider  │
       │ (Nodemailer)  │               │ (OAuth2/OIDC)  │
       └─────┬────────┘               └────────┬───────┘
             │                                  │
       {Verification Emails}          {Token Validation}
             │                                  │
    ┌────────▼──────────────────────────────────▼────────┐
    │         UserService (Core Domain)                   │
    │ - register() → email verification                   │
    │ - login() → oauth2 token call                       │
    │ - getProfile() → query user data                    │
    │ - updateProfile() → cache invalidation              │
    │ - deleteAccount() → soft delete + audit             │
    └────────┬───────────────────────────────────┬───────┘
             │                                   │
        ┌────▼──────────────────────────┬────────▼────┐
        │ UserRepository (DAO)           │ Cache Layer │
        │ - CRUD operations              │ (Redis)     │
        │ - Query builders               │ - user:*    │
        │ - Transaction handling         │ - rate-limit│
        └────┬───────────────────────────┴────────┬───┘
             │                                    │
    ┌────────▼────────────────────────────────────▼─────┐
    │           Primary Database (MySQL/PostgreSQL)      │
    │  - users table                                      │
    │  - audit logs (events)                              │
    │  - rate limit logs (optional)                       │
    └──────────────────────────────────────────────────┘
```

### 9.4 Cache Invalidation Strategy

```typescript
// User profile update cache flow
async updateProfile(userId: string, changes: ProfileUpdate) {
  // 1. DB update
  const updated = await userRepository.update(userId, changes)

  // 2. Invalidate caches
  await redis.del(`user:${userId}`)  // Profile cache
  await redis.del(`user:${userId}:profile`)  // Extended profile

  // 3. Publish event (for other services)
  await eventBus.publish('user.updated', {
    userId,
    changes,
    timestamp: new Date()
  })

  // 4. Log audit
  await auditLog.record({
    userId,
    action: 'profile_update',
    changes,
    timestamp: new Date()
  })

  return updated
}

// Cache read pattern (cache-aside)
async getProfile(userId: string) {
  // 1. Try cache
  const cached = await redis.get(`user:${userId}`)
  if (cached) {
    return JSON.parse(cached)
  }

  // 2. DB miss → query
  const user = await userRepository.findById(userId)
  if (!user) return null

  // 3. Populate cache (5 min TTL)
  await redis.setex(`user:${userId}`, 300, JSON.stringify(user))

  return user
}
```

---

## 10. Monitoring & Observability

### 10.1 Metrics to Track

```typescript
// Prometheus metrics (in service)
const metrics = {
  // Request metrics
  request_duration_seconds: new Histogram({
    name: 'api_request_duration_seconds',
    help: 'Request duration',
    labelNames: ['method', 'path', 'status', 'version']
  }),

  request_total: new Counter({
    name: 'api_requests_total',
    help: 'Total requests',
    labelNames: ['method', 'path', 'status', 'version']
  }),

  rate_limit_exceeded_total: new Counter({
    name: 'api_rate_limit_exceeded_total',
    help: 'Rate limit violations',
    labelNames: ['user_id', 'ip', 'version']
  }),

  // Database metrics
  db_query_duration_seconds: new Histogram({
    name: 'db_query_duration_seconds',
    help: 'Query duration',
    labelNames: ['operation', 'table', 'status']
  }),

  // Cache metrics
  cache_hit_total: new Counter({
    name: 'cache_hit_total',
    labelNames: ['key_pattern']
  }),

  cache_miss_total: new Counter({
    name: 'cache_miss_total',
    labelNames: ['key_pattern']
  })
}
```

### 10.2 Logging Strategy

```typescript
// Structured logging (JSON)
logger.info('user.registered', {
  trace_id: req.traceId,
  request_id: req.requestId,
  user_id: newUser.id,
  email: newUser.email,
  timestamp: new Date().toISOString(),
  version: 'v2'
})

logger.warn('rate_limit.exceeded', {
  trace_id: req.traceId,
  user_id: req.user?.id,
  ip: req.ip,
  limit: config.requests_per_hour,
  current: count,
  endpoint: `${req.method} ${req.path}`,
  version: getApiVersion(req)
})

logger.error('user.registration.failed', {
  trace_id: req.traceId,
  error: err.message,
  code: err.code,
  email: req.body.email,
  version: 'v2'
})
```

### 10.3 Alerting Rules

| Alert | Condition | Action |
|-------|-----------|--------|
| **API Error Rate High** | Error rate > 5% for 5 min | Page on-call |
| **Rate Limit Spike** | Rate limit hits > 100/min | Investigate abuse |
| **Database Latency** | p95 query time > 500ms | Scale DB |
| **Cache Miss Rate High** | Miss rate > 20% | Increase TTL or capacity |
| **V1 Usage Increase** | V1 requests increasing instead of decreasing | Alert migration team |

---

## 11. Testing Strategy

### 11.1 Test Coverage Plan

```
Unit Tests (70% coverage)
├─ Service layer: business logic, error cases
├─ Repository: query building, data mapping
├─ Middleware: auth, rate limiting, validation
└─ Adapter: v1 ↔ v2 transformations

Integration Tests (15% coverage)
├─ Service → Repository → DB
├─ Middleware chain execution
├─ Cache invalidation workflows
└─ Error handling end-to-end

Contract Tests (10% coverage)
├─ V1 response format validation
├─ V2 response schema validation
├─ Pagination cursor correctness
└─ Rate limit header compliance

Load Tests (post-release)
├─ Rate limiting under load
├─ Cache hit rate simulation
├─ Concurrent user operations
└─ Backward compatibility stress
```

### 11.2 Test Examples

```typescript
// Service layer test (pagination)
describe('UserService.listUsers', () => {
  it('returns paginated results with cursor', async () => {
    // Setup
    const users = Array.from({length: 30}, (_, i) =>
      createUser({id: `user-${i}`})
    )
    await userRepository.save(users)

    // Test
    const result = await userService.listUsers(
      [],
      {limit: 10, cursor: undefined},
      [{field: 'created_at', order: 'DESC'}]
    )

    // Assert
    expect(result.data).toHaveLength(10)
    expect(result.has_more).toBe(true)
    expect(result.nextCursor).toBeDefined()
  })
})

// Middleware test (rate limiting)
describe('rateLimitMiddleware', () => {
  it('enforces rate limit on v2, logs on v1', async () => {
    const req = createMockRequest({
      path: '/v2/users',
      user: {id: 'user-1'},
      headers: {'accept': 'application/json; version=2'}
    })

    // Hit rate limit
    for (let i = 0; i < 1001; i++) {
      await middleware(req, res, next)
    }

    // V2 should reject
    expect(res.status).toHaveBeenCalledWith(429)
  })
})

// Adapter test (v1 ↔ v2 transformation)
describe('V1Adapter', () => {
  it('transforms v1 register request to v2 format', () => {
    const v1Input = {
      email: 'user@example.com',
      password: 'secret123'
    }

    const v2Input = adapter.transformRegisterRequest(v1Input)

    expect(v2Input).toEqual({
      email: 'user@example.com',
      password: 'secret123',
      first_name: null,
      last_name: null
    })
  })

  it('transforms v2 user response back to v1 format', () => {
    const v2User = {
      id: '550e8400-e29b-41d4-a716',
      email: 'user@example.com',
      first_name: 'John',
      last_name: 'Doe',
      created_at: '2026-03-18T10:30:00Z'
    }

    const v1User = adapter.transformUserResponse(v2User)

    expect(v1User).toEqual({
      id: '550e8400-e29b-41d4-a716',
      email: 'user@example.com'
    })
  })
})
```

---

## 12. Rollback & Incident Recovery

### 12.1 Rollback Procedures

**If V2 issues detected (within first week)**:
```bash
# 1. Immediate: Disable V2 routing
redis-cli SET api:v2:enabled false

# 2. Traffic fallback: Route to v1 only
nginx -s reload  # updates upstream config

# 3. Clear bad caches
redis-cli FLUSHDB  # or specific pattern cleanup

# 4. Investigate & fix (parallel env)

# 5. Canary re-enable: Route 10% to v2
# Monitor error rates, latency

# 6. Gradual rollout: 25% → 50% → 100%
```

**If data corruption**:
```bash
# 1. Stop writes to primary
mysqldump --single-transaction > backup-$(date +%s).sql

# 2. Identify affected users (query audit log)
SELECT DISTINCT user_id FROM audit_logs
WHERE action IN ['user.created', 'user.updated']
AND created_at > '2026-03-18 10:30:00'

# 3. Restore from transaction log or backup
mysql < backup-1234567890.sql

# 4. Invalidate all caches
redis-cli FLUSHDB

# 5. Verify data integrity checks
SELECT COUNT(*) FROM users WHERE email IS NULL
```

### 12.2 High-Availability Setup

```
Primary API Servers (Kubernetes cluster)
├─ Pod 1: Node A (3 replicas)
├─ Pod 2: Node B (3 replicas)
└─ Pod 3: Node C (3 replicas)

Load Balancer (Round-robin)
├─ Health check: GET /health (interval: 10s)
├─ Unhealthy pod removal (after 3 failures)
└─ Connection draining: 30s graceful shutdown

Database Replication
├─ Primary: MySQL (transactional, strong consistency)
├─ Replica 1: Read-only for analytics
├─ Replica 2: Standby for failover (30s promotion)
└─ Backup: Daily snapshots

Cache Cluster (Redis)
├─ Master: Cache writes
├─ Replica: Automatic failover
└─ Backup: RDB persistence (hourly)
```

---

## 13. Deployment Plan

### 13.1 Deployment Stages

**Stage 1: Code & Infrastructure (Week 1)**
```bash
# Build & test
npm run build
npm run test:unit
npm run test:integration

# Docker image
docker build -t api:v2-rc1 .
docker push docker.io/company/api:v2-rc1

# Kubernetes deployment (canary 5%)
kubectl apply -f deploy/v2-canary.yaml
kubectl set env deployment/api-v2-canary \
  FEATURE_FLAG_V2=true \
  TRAFFIC_PERCENTAGE=5
```

**Stage 2: Monitoring & Validation (Week 1-2)**
```bash
# Monitor metrics
kubectl logs -f deployment/api-v2-canary
kubectl top pod -l app=api-v2-canary

# Test compatibility
curl -H "Accept: application/json; version=2" https://api.example.com/v2/users
curl -H "Accept: application/json; version=1" https://api.example.com/users

# Load testing
artillery quick --count 100 --num 1000 https://api.example.com/v2/users/list
```

**Stage 3: Gradual Rollout (Week 2-3)**
```bash
# 10% traffic
kubectl set env deployment/api TRAFFIC_PERCENTAGE_V2=10

# 25% traffic
kubectl set env deployment/api TRAFFIC_PERCENTAGE_V2=25

# 50% traffic (continue monitoring)
kubectl set env deployment/api TRAFFIC_PERCENTAGE_V2=50

# 100% traffic
kubectl set env deployment/api TRAFFIC_PERCENTAGE_V2=100

# Decommission canary
kubectl delete deployment api-v2-canary
```

### 13.2 Deployment Configuration

```yaml
# kubernetes/deployment-v2.yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: api
  namespace: production
spec:
  replicas: 5
  selector:
    matchLabels:
      app: api
  template:
    metadata:
      labels:
        app: api
        version: v2
    spec:
      containers:
      - name: api
        image: docker.io/company/api:v2.0.0
        ports:
        - containerPort: 3000
        env:
        - name: NODE_ENV
          value: production
        - name: API_VERSION
          value: "2"
        - name: V1_BACKWARD_COMPAT
          value: "true"
        - name: REDIS_URL
          valueFrom:
            secretKeyRef:
              name: redis-credentials
              key: url
        - name: DATABASE_URL
          valueFrom:
            secretKeyRef:
              name: db-credentials
              key: url
        livenessProbe:
          httpGet:
            path: /health
            port: 3000
          initialDelaySeconds: 10
          periodSeconds: 10
        readinessProbe:
          httpGet:
            path: /ready
            port: 3000
          initialDelaySeconds: 5
          periodSeconds: 5
        resources:
          requests:
            memory: "256Mi"
            cpu: "250m"
          limits:
            memory: "512Mi"
            cpu: "1000m"
---
apiVersion: v1
kind: Service
metadata:
  name: api
  namespace: production
spec:
  type: LoadBalancer
  ports:
  - port: 443
    targetPort: 3000
    protocol: TCP
  selector:
    app: api
```

---

## 14. Communication & Documentation

### 14.1 Client Migration Guide

**For API Consumers**:
```markdown
# V1 → V2 Migration Guide

## Timeline
- Week 1-2: V2 released (v1 still supported)
- Week 3-8: 6-week migration window
- Week 9-12: Final enforcement phase
- After Week 12: V1 endpoints return 410 Gone

## Key Changes
1. **Pagination**: Use `?cursor=...` and `?limit=20` instead of fetching all
2. **Rate Limiting**: Handle 429 responses with Retry-After header
3. **Error Format**: Expect RFC 7807 error objects (no more custom format)
4. **URL Path**: `/v2/...` instead of `/...`

## Migration Checklist
- [ ] Update Accept header: `Accept: application/json; version=2`
- [ ] Implement pagination for list endpoints
- [ ] Add exponential backoff for 429 responses
- [ ] Parse RFC 7807 error format
- [ ] Test with staging environment

## Example Request (V1 → V2)
\`\`\`javascript
// V1
fetch('/users', {headers: {'Content-Type': 'application/json'}})

// V2
fetch('/v2/users', {
  headers: {
    'Content-Type': 'application/json',
    'Accept': 'application/json; version=2'
  }
})
\`\`\`
```

### 14.2 Internal Documentation

```markdown
# V2 API Architecture (Internal)

## Component Overview
- **Router**: Separate v1/v2 routing logic
- **Adapter**: V1 ↔ V2 format translation
- **Service**: Unified business logic
- **Cache**: Redis for profiles & rate limits
- **DB**: Single schema, backward compatible

## Configuration
- Rate limits: `config/rate-limits.yaml`
- Deprecation timeline: `config/deprecation.yaml`
- Cache TTLs: Service layer constants

## Debugging
- Enable request tracing: `DEBUG=api:* npm start`
- Check adapter transformations: `logger.debug('adapter-transform', ...)`
- Monitor cache hits: `redis-cli --stat`
```

---

## 15. Risk Mitigation

### 15.1 Identified Risks

| Risk | Impact | Mitigation |
|------|--------|-----------|
| **v1 Clients Break** | High | Comprehensive adapter tests, canary deployment |
| **Cache Corruption** | High | Cache invalidation strategy, periodic flush |
| **Rate Limit False Positives** | Medium | Gradual enforcement, logging phase first |
| **Migration Deadline Missed** | Medium | Clear timeline, weekly check-ins |
| **Data Loss During Transition** | Critical | Atomic updates, backup before each phase |
| **Performance Regression** | Medium | Load tests before release, metrics tracking |

### 15.2 Contingency Plans

```
If V1 Adapter fails (broken compatibility):
  1. Revert code (git revert)
  2. Clear caches (redis flush)
  3. Redeploy previous version
  4. Investigate in staging
  5. Test with real v1 client samples

If Rate Limiting Too Aggressive:
  1. Disable enforcement (toggle flag)
  2. Reduce limit thresholds (50% → 1500/hour)
  3. Extend enforcement phase (6 weeks → 12 weeks)
  4. Re-enable gradually

If Data Inconsistency Detected:
  1. Stop new writes (toggle write flag)
  2. Query affected user IDs
  3. Backup primary DB
  4. Restore from audit log or backup
  5. Validate data integrity
  6. Resume writes
```

---

## 16. Success Criteria

### Functional Success
- ✅ V1 endpoints fully operational with deprecation headers
- ✅ V2 endpoints support pagination (cursor + offset)
- ✅ Rate limiting enforced on v2, logged on v1
- ✅ RFC 7807 error responses on v2, backward-compatible on v1
- ✅ Zero breaking changes to v1 API
- ✅ 100% test coverage on adapter layer

### Performance Success
- ✅ API latency p95 < 200ms (v2)
- ✅ Cache hit rate > 80%
- ✅ Rate limit checks < 10ms overhead
- ✅ No increase in error rates (< 0.5%)

### Migration Success
- ✅ > 80% of clients on v2 by week 8
- ✅ Zero support tickets from v1 clients
- ✅ Deprecation warnings visible to 100% of v1 users
- ✅ Smooth v1 shutdown after 3 months

---

## Appendix A: Configuration Files

### Rate Limiting Config
```yaml
# config/rate-limits.yaml
rate_limits:
  authenticated:
    requests_per_hour: 1000
    burst_size: 100
  unauthenticated:
    requests_per_hour: 100
    burst_size: 20
  endpoints:
    "POST /v2/auth/login":
      requests_per_hour: 30
      burst_size: 5
    "POST /v2/users":
      requests_per_hour: 10
      burst_size: 2
```

### Deprecation Timeline Config
```yaml
# config/deprecation.yaml
deprecation:
  v1_sunset_date: "2026-06-18T00:00:00Z"
  warning_period_days: 30
  enforcement_phase_starts: "2026-04-18T00:00:00Z"
  v1_enforcement:
    rate_limit_enabled: true
    strict_validation: false
  shutdown:
    returns_410_gone: true
```

---

## Appendix B: Key Technologies

| Layer | Technology | Rationale |
|-------|-----------|-----------|
| **Runtime** | Node.js + TypeScript | Type safety, async/await |
| **Framework** | Express.js / Fastify | Lightweight, middleware stack |
| **Database** | MySQL / PostgreSQL | ACID compliance, complex queries |
| **Cache** | Redis | Sub-millisecond latency, rate limit tracking |
| **ORM** | TypeORM / Prisma | Query building, migrations |
| **Validation** | Zod / Joi | Schema validation, error messages |
| **Auth** | JWT / OAuth2 | Stateless, industry-standard |
| **Logging** | Winston / Pino | Structured logging, performance |
| **Metrics** | Prometheus | Observable rate limit behavior |
| **Container** | Docker + Kubernetes | Scalability, canary deployments |

---

## Appendix C: Glossary

- **Adapter Pattern**: Transform v1 requests/responses through a compatibility layer
- **Cursor-based Pagination**: Stateless pagination using encoded position markers
- **Rate Limiting**: Request quota enforcement per user/IP
- **Token Bucket**: Algorithm that allows bursts while enforcing average rate
- **RFC 7807**: Standard format for HTTP error responses (Problem Details)
- **Soft Delete**: Logical deletion (timestamp) instead of actual removal
- **Cache Aside**: Load pattern (check cache, if miss load from DB, populate cache)
- **Canary Deployment**: Gradual rollout to small subset before full release
- **Backward Compatibility**: v1 clients continue to work unchanged

---

## Summary

This architecture provides:
1. **Layered separation** of v1 (legacy) and v2 (new) concerns
2. **Unified service layer** ensuring business logic consistency
3. **Adapter pattern** for transparent backward compatibility
4. **Three-month transition** with clear timeline and deprecation signals
5. **Robust pagination, rate limiting, and error handling** for v2
6. **Observable data flow** through structured logging and metrics
7. **Canary deployment** strategy to minimize risk
8. **Comprehensive testing** from unit to load testing

The plan enables parallel API versions without code duplication, allows clients to migrate at their own pace, and provides a safe shutdown path for v1 after the transition period.