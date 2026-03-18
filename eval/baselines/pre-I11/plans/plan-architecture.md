# Plan: REST API Migration from v1 to v2 - User Management Service

## Executive Summary

This plan outlines a phased migration of a user management service from REST API v1 to v2 over a 3-month transition period. The v2 API introduces pagination, rate limiting, and improved error handling while maintaining full backward compatibility through a dual-version API gateway pattern. The migration prioritizes minimal disruption to existing clients through gradual deprecation and comprehensive observability.

**Timeline**: 3 months (13 weeks)
**Risk Level**: Medium (backward compatibility critical)
**Key Success Factor**: Seamless client migration with zero downtime

---

## Current State Analysis (v1 Architecture)

### Existing API Endpoints
- `POST /auth/register` - User registration
- `POST /auth/login` - Authentication
- `POST /auth/logout` - Session termination
- `GET /users/{id}` - Fetch user profile
- `PUT /users/{id}` - Update user profile
- `DELETE /users/{id}` - Delete user account
- `GET /users` - List all users (no pagination)

### v1 Limitations
- **No pagination**: Full user lists cause memory/performance issues at scale
- **No rate limiting**: Susceptible to brute force and DDoS attacks
- **Generic error responses**: HTTP status codes only, minimal error context
- **Single response format**: No versioning in response payload
- **No request validation errors**: Validation failures return 500 instead of 400
- **Missing audit trails**: No structured logging of API access patterns

### v1 Technology Stack
- Framework: Express.js or similar HTTP server
- Authentication: JWT with Redis session store
- Database: PostgreSQL (assumed)
- Logging: Basic text file or console
- Deployment: Monolithic service or containerized app

---

## Target State (v2 Architecture)

### Enhanced API Features

#### 1. Pagination
- Cursor-based and offset-based pagination options
- Configurable page sizes (default: 20, max: 100)
- Response includes: `page`, `pageSize`, `totalCount`, `hasNextPage`, `nextCursor`
- Consistent across all list endpoints

#### 2. Rate Limiting
- Per-user: 1000 requests/hour
- Per-IP: 10,000 requests/hour
- Per-tenant: 50,000 requests/hour (multi-tenant support)
- Rate limit headers in all responses
- Graceful degradation with 429 Too Many Requests

#### 3. Improved Error Responses
- Structured error format: `{ code, message, details, timestamp, requestId }`
- Validation errors: 400 Bad Request with field-level details
- Auth errors: 401 Unauthorized with clear reason
- Rate limit: 429 Too Many Requests with retry-after header
- Server errors: 500 Internal Server Error with unique request ID

#### 4. API Versioning
- Explicit version in Accept header: `Accept: application/vnd.api+json;version=2`
- Fallback to default behavior if not specified
- Response includes `api-version` header
- Deprecation headers warn v1 clients

---

## System Architecture - Component Model

```
┌─────────────────────────────────────────────────────────────┐
│                      CLIENT APPLICATIONS                     │
│  (Web, Mobile, Third-party integrations)                     │
└──────────────────────────┬──────────────────────────────────┘
                           │
        ┌──────────────────┴──────────────────┐
        │                                     │
┌───────▼─────────────────┐    ┌────────────▼──────────────┐
│   API GATEWAY / ROUTER  │    │  DEPRECATION MIDDLEWARE   │
│  (Version Detection)    │    │  (v1 → v2 warnings)       │
└───────┬─────────────────┘    └────────────┬──────────────┘
        │                                   │
   ┌────┴────────────────────────────────────┘
   │
   ├────────────────────┬─────────────────────┐
   │                    │                     │
┌──▼────────────┐  ┌───▼────────────┐  ┌────▼──────────┐
│  V1 ADAPTER   │  │  V2 HANDLER    │  │  SHARED LAYER │
│  (Legacy API) │  │  (New Features)│  │  (Core Logic) │
└──┬────────────┘  └───┬────────────┘  └────┬──────────┘
   │                   │                    │
   ├───────────────────┼────────────────────┤
   │
   ├─────────────────────┬──────────────────────┐
   │                     │                      │
┌──▼──────────────┐ ┌───▼───────────────┐ ┌──▼──────────────┐
│ PAGINATION MGR  │ │ RATE LIMIT CACHE  │ │  ERROR FORMAT   │
│ (Cursor/Offset) │ │ (Redis)           │ │  TRANSFORMER    │
└──┬──────────────┘ └───┬───────────────┘ └──┬──────────────┘
   │                    │                     │
   └────────────────────┼─────────────────────┘
                        │
   ┌────────────────────┴──────────────────────┐
   │                                           │
┌──▼────────────────────┐     ┌───────────────▼──┐
│  AUTHENTICATION LAYER │     │  AUDIT LOGGING   │
│  (JWT + Session Mgr)  │     │  (Structured)    │
└──┬────────────────────┘     └───┬──────────────┘
   │                              │
   └──────────────┬───────────────┘
                  │
   ┌──────────────┴───────────────┐
   │                              │
┌──▼──────────────────┐  ┌───────▼─────────────┐
│  DATABASE LAYER     │  │  EXTERNAL SERVICES │
│  (PostgreSQL)       │  │  (Email, etc.)      │
└─────────────────────┘  └─────────────────────┘
```

### Component Descriptions

#### 1. **API Gateway / Router**
- **Responsibility**: Route requests to v1 or v2 handlers based on headers/URL path
- **Detection Logic**:
  - Check `Accept` header version
  - Check URL path prefix (`/api/v1/` vs `/api/v2/`)
  - Default to v1 for backward compatibility
- **Output**: Deduplicated request object for downstream handlers

#### 2. **V1 Adapter**
- **Responsibility**: Legacy API compatibility layer
- **Functions**:
  - Accept v1-formatted requests
  - Transform to internal format
  - Call shared core logic
  - Transform responses to v1 format (no pagination fields, generic errors)
  - Add deprecation warnings to responses

#### 3. **V2 Handler**
- **Responsibility**: Modern API implementation
- **Functions**:
  - Enforce v2 request/response schemas
  - Apply pagination
  - Apply rate limiting
  - Return structured errors
  - Include audit trail metadata

#### 4. **Shared Core Logic Layer**
- **Responsibility**: Business logic independent of API version
- **Modules**:
  - User service (registration, profile management)
  - Authentication service (JWT validation, session management)
  - Authorization rules engine
  - Data transformation utilities

#### 5. **Pagination Manager**
- **Responsibility**: Implement pagination strategies
- **Strategies**:
  - **Offset-based**: `page=1&pageSize=20`
  - **Cursor-based**: `cursor=abc123&pageSize=20` (preferred for large datasets)
  - **Keyset pagination**: For real-time feeds
- **Output**: Paginated results with metadata

#### 6. **Rate Limiting Cache**
- **Responsibility**: Track and enforce rate limits
- **Data Structure**:
  ```
  user:{userId}:requests: [timestamp_1, timestamp_2, ...]
  ip:{clientIP}:requests: [...]
  tenant:{tenantId}:requests: [...]
  ```
- **Algorithm**: Sliding window with Redis TTL
- **Return**: Headers with `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`

#### 7. **Error Format Transformer**
- **Responsibility**: Convert internal exceptions to structured error responses
- **Mapping**:
  - `ValidationError` → 400 with field details
  - `AuthenticationError` → 401 with reason
  - `AuthorizationError` → 403 with reason
  - `NotFoundError` → 404 with resource info
  - `TooManyRequests` → 429 with retry-after
  - `InternalError` → 500 with request ID

#### 8. **Authentication Layer**
- **Responsibility**: Validate and issue tokens
- **Components**:
  - JWT validation (signature, expiration, claims)
  - Session store (Redis for distributed systems)
  - Refresh token mechanism
  - Multi-factor authentication hooks (for future)

#### 9. **Audit Logging**
- **Responsibility**: Structured event logging for compliance
- **Event Types**:
  - User registration (with IP, timestamp)
  - Login attempts (success/failure)
  - Profile updates (what changed)
  - API access (rate limit events)
- **Output**: ELK stack or similar aggregation

---

## Data Flow

### Flow 1: User Registration (v2 with all new features)

```
CLIENT REQUEST
  ↓
API GATEWAY (detects v2 from Accept header)
  ↓
DEPRECATION CHECK (not applicable for v2)
  ↓
V2 HANDLER (receives request)
  ↓
RATE LIMIT CHECK
  ├─ Lookup: redis.get('ip:{ip}:requests')
  ├─ Compare against 10,000/hour threshold
  └─ If exceeded: return 429
  ↓
REQUEST VALIDATION (schema enforcement)
  ├─ Email format, password strength, required fields
  └─ If invalid: return 400 with field errors
  ↓
AUTHENTICATION CHECK
  └─ Skip for registration endpoint
  ↓
SHARED CORE LOGIC: User Registration Service
  ├─ Check email uniqueness (database query)
  ├─ Hash password (bcrypt)
  ├─ Create user record
  ├─ Generate JWT token
  └─ Issue session
  ↓
AUDIT LOGGING
  ├─ Event: USER_REGISTERED
  ├─ Metadata: email, ip, timestamp, requestId
  └─ Destination: structured log (ELK/CloudWatch)
  ↓
ERROR TRANSFORMER (if exception occurred)
  └─ Convert to structured error response
  ↓
V2 RESPONSE FORMATTER
  ├─ Add api-version header
  ├─ Add rate limit headers
  ├─ Add request ID for tracing
  └─ Return: { data: { userId, email, createdAt }, requestId }
  ↓
CLIENT RESPONSE
```

### Flow 2: List Users with Pagination (v2)

```
CLIENT REQUEST
  ├─ URL: GET /api/v2/users?page=2&pageSize=20&sort=createdAt:desc
  └─ Header: Accept: application/vnd.api+json;version=2
  ↓
API GATEWAY
  └─ Route to V2 HANDLER
  ↓
AUTHENTICATION MIDDLEWARE
  ├─ Validate JWT token
  ├─ Check token expiration
  └─ If invalid: return 401
  ↓
AUTHORIZATION CHECK
  ├─ Verify user has permission to list users
  └─ Implement role-based access (admin vs regular user)
  ↓
RATE LIMIT CHECK
  ├─ redis.get('user:{userId}:requests')
  ├─ Compare against 1,000/hour threshold
  └─ If exceeded: return 429 with retry-after
  ↓
PAGINATION MANAGER
  ├─ Parse query: page=2, pageSize=20, sort=createdAt:desc
  ├─ Calculate SQL OFFSET: (2-1) * 20 = 20
  ├─ Build SQL: SELECT * FROM users ORDER BY createdAt DESC LIMIT 20 OFFSET 20
  └─ Execute query
  ↓
DATABASE QUERY
  ├─ Fetch 21 records (detect hasNextPage)
  ├─ Count total users (separate query or cached)
  └─ Return results
  ↓
PAGINATION RESPONSE BUILD
  ├─ Remove extra record used for hasNextPage detection
  ├─ Build cursor: base64(id={lastId},createdAt={lastCreatedAt})
  └─ Return metadata:
      {
        page: 2,
        pageSize: 20,
        totalCount: 150,
        hasNextPage: true,
        nextCursor: "abc123",
        data: [...]
      }
  ↓
AUDIT LOGGING
  ├─ Event: API_LIST_USERS
  ├─ Metadata: userId, filters, page, requestId
  └─ Non-sensitive (no user data logged)
  ↓
V2 RESPONSE FORMATTER
  ├─ Add headers:
      X-RateLimit-Limit: 1000
      X-RateLimit-Remaining: 998
      X-RateLimit-Reset: 1700000000
      X-Request-ID: req_xyz
      API-Version: 2
  └─ Return full pagination response
  ↓
CLIENT RESPONSE (HTTP 200)
```

### Flow 3: Legacy v1 Client Request (backward compatibility)

```
CLIENT REQUEST (OLD v1 client)
  ├─ URL: GET /api/users
  └─ No Accept header (defaults to v1)
  ↓
API GATEWAY
  ├─ Detects v1 (no version specified)
  └─ Routes to V1 ADAPTER
  ↓
V1 ADAPTER
  ├─ Accepts v1 request format
  └─ Transforms to internal format
  ↓
DEPRECATION MIDDLEWARE
  ├─ Log: "v1 API used by client"
  ├─ Add response header: Deprecation: true
  ├─ Add header: Sunset: 2024-12-31T00:00:00Z
  └─ Add body warning: "This API version is deprecated. Migrate to v2."
  ↓
RATE LIMIT CHECK (still applies)
  └─ Uses same Redis tracking (shared quota)
  ↓
SHARED CORE LOGIC
  └─ User listing service (no pagination logic)
  ↓
V1 RESPONSE FORMATTER
  ├─ Do NOT include pagination fields
  ├─ Return simple array: { users: [...] }
  ├─ Include deprecation headers
  ├─ Do NOT add structured error fields
  └─ Compatibility: responses look identical to v1
  ↓
CLIENT RESPONSE (HTTP 200)
```

---

## Integration Points

### 1. **Database Integration**
- **Connection**: PostgreSQL with connection pooling
- **Migration Path**:
  - Phase 1: No schema changes (v2 uses existing tables)
  - Phase 2: Add optional columns (pagination cursor hints, audit fields)
  - Phase 3: Denormalization for performance (read replicas)
- **Backward Compatibility**: All queries remain compatible

### 2. **Session Store (Redis)**
- **Use Cases**:
  - JWT token blacklist for logout
  - Rate limiting counters
  - Session persistence (distributed)
- **Integration**:
  - v1 and v2 share same session store
  - Consistent cache key format
  - TTL: 1 hour for sessions, 1 hour for rate limits

### 3. **Authentication System**
- **Shared JWT Provider**:
  - Both v1 and v2 validate same tokens
  - Token format unchanged
  - Claims structure backward compatible
- **Deprecation Path**:
  - v1 clients continue using current auth
  - v2 clients can opt-in to new auth features (e.g., MFA)

### 4. **Audit Logging System**
- **Integration Points**:
  - Structured JSON logs (no text logs)
  - Destination: CloudWatch, ELK, or Datadog
  - Schema: `{ timestamp, requestId, userId, action, metadata, ip, userAgent }`
- **v1 vs v2**:
  - v1: Optional logging (may not capture all events)
  - v2: Mandatory structured logging

### 5. **Email Service** (for registration confirmation)
- **Shared Service**: Both versions use same email provider
- **API Contract**: Unchanged
- **Audit Trail**: Log all email sends with v2 request ID

### 6. **Monitoring & Observability**
- **Metrics**:
  - API response time (separate buckets for v1 vs v2)
  - Error rates by endpoint version
  - Rate limit violations (track abuse patterns)
  - Pagination depth (identify problematic queries)
- **Tracing**: Distributed tracing with request ID propagation
- **Alerting**:
  - Alert on v1 usage spike (means migration stalled)
  - Alert on high 429 rates (rate limit tuning needed)

### 7. **API Documentation**
- **Integration**: OpenAPI/Swagger specs
- **Maintenance**:
  - Separate specs for v1 and v2
  - Schema validation at build time
  - Client SDKs generated from specs

---

## Migration Strategy - 3-Month Timeline

### **Month 1: Foundation & Infrastructure (Weeks 1-4)**

#### Week 1-2: Architecture Setup
- **Tasks**:
  - Set up API gateway with version detection
  - Create V1 Adapter and V2 Handler skeleton
  - Establish shared core logic layer
  - Set up rate limiting Redis cluster
- **Deliverables**:
  - API gateway routing logic
  - Handler registration system
  - Rate limit data structures
- **Testing**: Unit tests for routing logic

#### Week 3-4: Core v2 Features
- **Tasks**:
  - Implement pagination manager (offset + cursor)
  - Implement rate limiting enforcement
  - Build structured error formatter
  - Create audit logging system
- **Deliverables**:
  - Pagination working for /users list endpoint
  - Rate limit headers in responses
  - 400/401/429 errors with proper format
- **Testing**: Integration tests with mock database

#### **Milestone**: Core infrastructure deployed to staging

---

### **Month 2: V2 API Implementation & Testing (Weeks 5-8)**

#### Week 5-6: Endpoint Implementation
- **Migrate endpoints to v2**:
  - `POST /api/v2/auth/register` - with validation
  - `POST /api/v2/auth/login` - with rate limiting
  - `GET /api/v2/users/{id}` - with auth check
  - `PUT /api/v2/users/{id}` - with audit logging
  - `DELETE /api/v2/users/{id}` - with soft delete audit
  - `GET /api/v2/users` - with pagination
  - `POST /api/v2/auth/logout` - with blacklist
- **Each endpoint includes**:
  - Request validation (zod or joi schemas)
  - Rate limiting check
  - Structured error responses
  - Audit trail logging
- **Testing**:
  - Unit tests for each endpoint
  - Contract tests vs v1 behavior
  - Performance benchmarks

#### Week 7-8: V1 Adapter & Backward Compatibility
- **Tasks**:
  - Implement V1 Adapter layer
  - Map v1 requests to shared core logic
  - Transform responses back to v1 format
  - Add deprecation headers
  - Test v1 clients against adapter
- **Deliverables**:
  - V1 clients work without modification
  - Deprecation warnings logged and returned
  - Performance parity with original v1
- **Testing**:
  - Regression tests (v1 should behave identically)
  - Client compatibility testing
  - Load testing (v1 vs v2 performance)

#### **Milestone**: v2 API fully functional, v1 fully backward compatible

---

### **Month 3: Rollout & Transition (Weeks 9-13)**

#### Week 9: Staging Deployment & Validation
- **Tasks**:
  - Deploy dual-version API to staging
  - Run full integration tests
  - Performance testing (throughput, latency)
  - Security audit (authentication, rate limiting)
  - Load testing (concurrent v1 + v2 requests)
- **Validation**:
  - v1 clients produce identical responses
  - v2 clients get pagination/rate limits
  - Deprecation warnings appear correctly
  - Rate limits enforced across mixed workloads
- **Testing**: Full end-to-end test suite

#### Week 10: Production Canary (5% traffic)
- **Rollout Strategy**:
  - Deploy to production with feature flag
  - Route 5% of traffic to new v2 handler
  - 95% continue on v1 adapter (backward compatible)
- **Monitoring**:
  - Error rate comparison (v1 baseline vs v2)
  - Response latency (P50, P95, P99)
  - Rate limit violation frequency
  - Database query performance
- **Actions**:
  - If issues: rollback via feature flag (instant)
  - If healthy: increase to 25% after 24 hours

#### Week 11: Production Full Rollout (100% traffic)
- **Tasks**:
  - Remove feature flag (all traffic to dual-version API)
  - Monitor for 48 hours
  - Collect metrics on client version mix
- **Monitoring**:
  - v1 vs v2 request ratio
  - Deprecation warning frequency
  - Rate limit impact on different client types

#### Week 12: Client Migration Campaign
- **Communication Plan**:
  - **Week 10**: Send notice to all API consumers (email + docs)
    - Link to migration guide
    - Sunset date: 3 months from Week 10
  - **Week 11**: Provide migration tooling (SDK update guide, examples)
  - **Week 12**: Active outreach (support tickets, office hours)
  - Timeline: "Migrate by end of Month 3 (Week 13)"
- **Support**:
  - Dedicated Slack channel for migration questions
  - Migration guide documentation
  - Example clients (JavaScript, Python, etc.)
  - Office hours for guidance

#### Week 13: Stabilization & Cleanup
- **Tasks**:
  - Address final migration stragglers
  - Analyze usage patterns
  - Identify any problematic clients
  - Document lessons learned
  - Plan v1 sunset (Phase 2, post-transition)
- **Metrics**:
  - % of clients migrated to v2
  - Remaining v1 traffic ratio
  - Most common v1 endpoints still in use
- **Deliverable**: Migration report with recommendations

#### **Milestone**: Successful dual-version operation established

---

## Backward Compatibility Approach

### 1. **Request Compatibility**
- **v1 requests continue working** without modification
- **URL Paths**: Accept both `/api/v1/` and unversioned `/api/`
- **Headers**: Optional `Accept` header; default to v1 if missing
- **Query Parameters**: v1 parameters ignored but not cause errors

### 2. **Response Compatibility**
- **v1 Response Format**:
  ```json
  {
    "status": "success",
    "data": {
      "userId": "123",
      "email": "user@example.com"
    }
  }
  ```
- **v2 Response Format** (same data, enhanced):
  ```json
  {
    "data": {
      "userId": "123",
      "email": "user@example.com"
    },
    "meta": {
      "requestId": "req_xyz",
      "timestamp": "2024-01-15T10:30:00Z",
      "apiVersion": "2"
    }
  }
  ```
- **Guarantee**: v1 response structure preserved; v2 adds fields (not breaking)

### 3. **Error Compatibility**
- **v1 Error Format**:
  ```json
  {
    "error": "Unauthorized"
  }
  ```
- **v2 Error Format**:
  ```json
  {
    "error": {
      "code": "INVALID_CREDENTIALS",
      "message": "Email or password is incorrect",
      "timestamp": "2024-01-15T10:30:00Z"
    }
  }
  ```
- **Transition**: v1 clients ignore extra fields; v2 clients use structured info

### 4. **Authentication Compatibility**
- **Token Format**: Unchanged (same JWT structure)
- **Validation**: Both versions validate tokens identically
- **Session Store**: Shared (logout in one affects both)
- **Refresh Mechanism**: Works for both versions

### 5. **Deprecation Headers**
- **Added to all v1 responses**:
  ```
  Deprecation: true
  Sunset: Wed, 31 Dec 2024 00:00:00 GMT
  X-API-Warn: "This API version is deprecated. Migrate to v2: https://docs.example.com/migrate-to-v2"
  ```
- **Purpose**: Signal to clients they need to migrate
- **Schedule**: Persist headers throughout 3-month transition

### 6. **Feature Flagging**
- **Dual-Version API**: Feature flag enables/disables v2
- **Rollback Plan**:
  - If issues discovered, set `ENABLE_V2_API=false`
  - All traffic routes to v1 adapter immediately
  - Zero downtime rollback
- **Per-Client Overrides**: Allow beta customers opt-in to v2 early

---

## Implementation Phases - Technical Details

### Phase 1: Core Infrastructure (Week 1-4)

**Component: API Gateway**
```typescript
// Pseudo-code
function apiGateway(req) {
  const version = detectVersion(req);
  // version = "v1" (default) or "v2"

  if (version === "v1") {
    return v1Adapter(req);
  } else if (version === "v2") {
    return v2Handler(req);
  }
}

function detectVersion(req) {
  // Priority: Accept header > URL path > default
  const accept = req.headers.accept;
  if (accept?.includes("version=2")) return "v2";
  if (req.path.startsWith("/api/v2/")) return "v2";
  return "v1"; // default
}
```

**Component: Rate Limit Manager**
```typescript
interface RateLimitConfig {
  perUser: { limit: 1000, window: "1h" };
  perIP: { limit: 10000, window: "1h" };
  perTenant: { limit: 50000, window: "1h" };
}

function checkRateLimit(req) {
  const key = `ip:${req.ip}:requests`;
  const count = redis.increment(key);
  const ttl = redis.ttl(key);

  if (count > CONFIG.perIP.limit) {
    return { allowed: false, retryAfter: ttl };
  }

  return {
    allowed: true,
    remaining: CONFIG.perIP.limit - count,
    resetAt: Date.now() + ttl
  };
}
```

**Component: Pagination Manager**
```typescript
interface PaginationParams {
  page?: number;      // 1-indexed
  pageSize?: number;  // 1-100, default 20
  cursor?: string;    // base64 encoded
  sort?: string;      // "field:asc" or "field:desc"
}

function buildPaginationQuery(params, baseQuery) {
  if (params.cursor) {
    // Cursor-based pagination
    const { lastId, lastValue } = decodeCursor(params.cursor);
    return baseQuery
      .where(`id > ${lastId}`)
      .or(`(id = ${lastId} AND value > ${lastValue})`)
      .limit(params.pageSize + 1); // +1 to detect hasNextPage
  } else {
    // Offset-based pagination
    const offset = (params.page - 1) * params.pageSize;
    return baseQuery
      .offset(offset)
      .limit(params.pageSize + 1);
  }
}

function formatPaginationResponse(results, params) {
  const hasMore = results.length > params.pageSize;
  const data = hasMore ? results.slice(0, -1) : results;

  return {
    data,
    pagination: {
      page: params.page,
      pageSize: params.pageSize,
      totalCount: getTotalCount(), // cached or separate query
      hasNextPage: hasMore,
      nextCursor: hasMore ? encodeCursor(data[data.length - 1]) : null
    }
  };
}
```

### Phase 2: V2 Endpoint Implementation (Week 5-8)

**Endpoint: GET /api/v2/users (with pagination)**
```typescript
async function listUsersV2(req, res) {
  // 1. Auth check
  const user = validateJWT(req.headers.authorization);
  if (!user) return res.status(401).json(structuredError("INVALID_TOKEN"));

  // 2. Rate limit check
  const rateLimitResult = checkRateLimit(req);
  if (!rateLimitResult.allowed) {
    return res
      .status(429)
      .header("Retry-After", rateLimitResult.retryAfter)
      .json(structuredError("RATE_LIMITED"));
  }

  // 3. Parse & validate pagination params
  const params = validatePaginationParams(req.query);
  if (params.error) {
    return res.status(400).json(structuredError("INVALID_PARAMS", params.error));
  }

  // 4. Authorization check
  if (user.role !== "admin" && user.id !== req.query.filter?.userId) {
    return res.status(403).json(structuredError("FORBIDDEN"));
  }

  // 5. Query database
  const query = buildPaginationQuery(params, db.users);
  const results = await query.execute();

  // 6. Format response
  const response = formatPaginationResponse(results, params);

  // 7. Audit log
  auditLog("LIST_USERS", {
    userId: user.id,
    filters: req.query.filter,
    pageSize: params.pageSize,
    requestId: req.id
  });

  // 8. Send response with headers
  res
    .status(200)
    .header("X-RateLimit-Limit", rateLimitResult.limit)
    .header("X-RateLimit-Remaining", rateLimitResult.remaining)
    .header("X-RateLimit-Reset", rateLimitResult.resetAt)
    .header("X-Request-ID", req.id)
    .header("API-Version", "2")
    .json({
      data: response.data,
      pagination: response.pagination,
      meta: {
        requestId: req.id,
        timestamp: new Date().toISOString(),
        apiVersion: "2"
      }
    });
}
```

### Phase 3: V1 Adapter Implementation (Week 7-8)

**Component: V1 Adapter**
```typescript
async function v1Adapter(req, res) {
  // Transform v1 request to internal format
  const internalReq = transformV1Request(req);

  // Call shared core logic (same as v2)
  const result = await executeSharedLogic(internalReq);

  // If successful, transform back to v1 format
  if (result.success) {
    return res
      .status(200)
      .header("Deprecation", "true")
      .header("Sunset", "Wed, 31 Dec 2024 00:00:00 GMT")
      .header("X-API-Warn", "Deprecated API version. Migrate to v2.")
      .json(transformToV1Format(result.data));
  }

  // If error, transform to v1 format
  if (result.error) {
    const statusCode = mapErrorToStatus(result.error);
    return res
      .status(statusCode)
      .header("Deprecation", "true")
      .json({ error: result.error.message }); // v1 format
  }
}

function transformV1Request(req) {
  // Map v1 query params to internal format
  return {
    endpoint: mapV1EndpointToInternal(req.path),
    userId: extractUserIdV1(req),
    body: req.body,
    query: {
      // v1 doesn't have pagination, so we add reasonable defaults
      page: 1,
      pageSize: 100, // legacy clients expect all data
      skipPagination: true // flag for shared logic
    },
    auth: extractAuthV1(req)
  };
}

function transformToV1Format(data) {
  // Remove v2-specific fields
  const { pagination, meta, ...v1Data } = data;

  if (Array.isArray(v1Data.data)) {
    // For list endpoints, flatten to v1 structure
    return {
      status: "success",
      data: v1Data.data
    };
  }

  // For single-object endpoints
  return {
    status: "success",
    data: v1Data.data
  };
}
```

---

## Testing & Validation Strategy

### 1. **Unit Tests** (Target: 85% coverage)
- **Rate Limiting Logic**: Test sliding window algorithm
- **Pagination**: Test cursor encoding/decoding, edge cases (empty, single page)
- **Error Formatter**: Test all error types map correctly
- **Version Detection**: Test all detection methods
- **Request Validation**: Test schema validation for all v2 endpoints

### 2. **Integration Tests**
- **v1 → shared core → v1 adapter**: End-to-end v1 flows
- **v2 → shared core → v2 handler**: End-to-end v2 flows
- **Mixed workload**: v1 and v2 requests interleaved
- **Rate limit interactions**: v1 and v2 share same limits
- **Database**: Actual database queries (test database)

### 3. **Contract Tests**
- **v1 Regression**: v1 client behavior identical to original
- **v2 Contract**: v2 responses match OpenAPI spec
- **Pagination Contract**: Cursor format stable across versions

### 4. **Performance Tests**
- **Latency**: v1 vs v2 endpoint response times (should be <50ms delta)
- **Throughput**: Requests/second for both versions
- **Rate Limiting**: Verify enforcement doesn't bottleneck
- **Database**: Query performance with pagination

### 5. **Security Tests**
- **Authentication**: JWT validation works for both versions
- **Rate Limiting**: Bypassing not possible
- **Input Validation**: Injection attacks prevented
- **Authorization**: Role-based access control enforced

### 6. **Compatibility Tests**
- **Legacy Clients**: Old SDKs still work
- **New Clients**: New SDKs get all v2 features
- **Mixed Deployments**: v1 and v2 coexist

### Test Matrix
| Endpoint | v1 | v2 | Integration | Load |
|----------|----|----|-------------|------|
| POST /auth/register | ✓ | ✓ | ✓ | ✓ |
| POST /auth/login | ✓ | ✓ | ✓ | ✓ |
| GET /users | ✓ | ✓ (paginated) | ✓ | ✓ |
| GET /users/{id} | ✓ | ✓ | ✓ | ✓ |
| PUT /users/{id} | ✓ | ✓ | ✓ | ✓ |
| DELETE /users/{id} | ✓ | ✓ | ✓ | ✓ |

---

## Risk Assessment & Mitigation

### Risk 1: **API Gateway Routing Failures**
- **Impact**: Requests routed to wrong handler (HIGH)
- **Probability**: Medium (version detection can fail)
- **Mitigation**:
  - Extensive unit tests for routing logic
  - Feature flag to disable v2 instantly
  - Canary deployment (5% → 25% → 100%)
  - Metrics: Track routing errors
- **Rollback**: 1 minute (feature flag flip)

### Risk 2: **Rate Limiting Breaks v1 Clients**
- **Impact**: Existing clients suddenly getting 429 (HIGH)
- **Probability**: Medium (threshold miscalibration)
- **Mitigation**:
  - Conservative initial limits (generous)
  - Monitor 24h canary for rate limit events
  - Adjust limits based on actual traffic patterns
  - Audit log rate limit violations
- **Rollback**: Increase limits or disable rate limiting for specific clients

### Risk 3: **Database Performance Degradation with Pagination Queries**
- **Impact**: Slow list endpoints cause timeout cascade (MEDIUM)
- **Probability**: Low (pagination queries well-optimized)
- **Mitigation**:
  - Add database indexes on sort columns
  - Test pagination with 1M+ user records
  - Use cursor-based pagination for large datasets
  - Implement query timeout
- **Rollback**: Disable pagination for large lists, return partial results

### Risk 4: **Session State Inconsistency**
- **Impact**: User logged in v1, logout doesn't work in v2 (MEDIUM)
- **Probability**: Low (shared session store)
- **Mitigation**:
  - Use same Redis session store for both versions
  - Test mixed session lifecycle (login v1, logout v2)
  - Verify token blacklist shared
- **Rollback**: Clear all sessions, force re-login

### Risk 5: **Silent Data Corruption During Audit Logging**
- **Impact**: Audit trail incomplete, compliance issue (LOW)
- **Probability**: Low (structured logging proven)
- **Mitigation**:
  - Test audit log format extensively
  - Verify logs arrive in ELK/CloudWatch
  - Alert on logging failures
  - Store locally as fallback
- **Rollback**: Disable audit logging, enable after investigation

### Risk 6: **Client Migration Stalls (many clients remain on v1)**
- **Impact**: Operational burden supporting two versions long-term (MEDIUM)
- **Probability**: Medium (clients slow to migrate)
- **Mitigation**:
  - Clear communication plan (Week 10)
  - Migration guide + examples + support channel
  - Consider mandatory deprecation date (post-transition)
  - Identify stragglers at Week 12, proactive outreach
- **Rollback**: Extend transition period, provide client-side upgrade assistance

### Risk 7: **Third-Party Integrations Break**
- **Impact**: Partners' integrations fail after v2 rollout (HIGH)
- **Probability**: Low (backward compatibility guaranteed)
- **Mitigation**:
  - Notify all API consumers in Week 10
  - Provide SDK updates + migration guide
  - Beta program for early testing (Week 9)
  - Dedicated support for integrations
- **Rollback**: Run both versions indefinitely if needed

---

## Success Metrics

### Quantitative Metrics
| Metric | v1 Baseline | v2 Target | Measurement |
|--------|------------|-----------|-------------|
| API Response Time (p95) | 150ms | <150ms | APM tool |
| Error Rate | 0.5% | <0.5% | Log aggregation |
| Rate Limit Violations | N/A | <0.1% | Structured logs |
| Pagination Query Time | N/A | <50ms | Database slow query log |
| Throughput (req/s) | 1000 | ≥1000 | Load test |
| Availability | 99.9% | 99.9% | Uptime monitoring |
| Client Migration % | 0% | 90% by Week 13 | Analytics |

### Qualitative Metrics
- **Adoption**: Clients proactively upgrading to v2
- **Satisfaction**: Zero support issues related to v2 bugs
- **Documentation**: Migration guide rated helpful
- **Architecture**: Code quality improved (less duplication)
- **Operations**: Fewer incident escalations

### Observability Dashboard
- **Real-time**: Request volume (v1 vs v2), error rate, p95 latency
- **Historical**: Trend of v1 vs v2 traffic ratio over weeks
- **Alerts**:
  - v1 traffic spike (migration stalled)
  - v2 error rate > 1%
  - Rate limit violations > 1% of requests

---

## Rollout Checklist

### Pre-Deployment (Week 9)
- [ ] All unit tests passing (target: 85% coverage)
- [ ] Integration tests passing (v1 regression + v2 functionality)
- [ ] Performance tests show <50ms delta (v1 vs v2)
- [ ] Security audit completed (OWASP top 10)
- [ ] Rate limiting load tested with 10x expected traffic
- [ ] Database indexes added, query plans optimized
- [ ] Canary deployment script tested
- [ ] Rollback procedure documented and tested
- [ ] On-call guide updated (escalation paths)
- [ ] Client communication drafted (Week 10 sending)

### Production Deployment (Week 10)
- [ ] Feature flag set: `ENABLE_V2_API=false` (start with v2 disabled)
- [ ] Enable feature flag for 5% traffic
- [ ] Monitor metrics for 24h:
  - Error rate (alert if >1%)
  - P95 latency (alert if >200ms)
  - Rate limit violations (alert if >1%)
- [ ] Check logs for unexpected errors
- [ ] Verify deprecation headers appear in v1 responses
- [ ] Confirm audit logs flowing to ELK/CloudWatch
- [ ] Increase to 25% traffic (safe for 48h)
- [ ] If any issues, rollback via feature flag (instant)

### Client Communication (Week 10-11)
- [ ] Send email to all API consumers
  - Announcement: v2 live, v1 still supported
  - Timeline: migrate by Week 13
  - Sunset: v1 support ends 2024-12-31
- [ ] Publish migration guide (docs)
- [ ] Provide SDK updates
- [ ] Open dedicated Slack channel for questions
- [ ] Schedule office hours for support

### Stabilization (Week 12-13)
- [ ] Monitor v1 vs v2 traffic ratio daily
- [ ] Identify clients still on v1, send proactive outreach
- [ ] Gather feedback on v2 experience
- [ ] Document issues and resolutions
- [ ] Plan Phase 2 (post-transition v1 deprecation)

---

## Deployment Architecture

### High Availability Setup
```
┌─────────────────────────────────────┐
│      Load Balancer (ALB)            │
│  (Route by Host/Path)               │
└────┬───────────────────────────┬────┘
     │                           │
┌────▼───────────────┐  ┌───────▼─────────────┐
│   API Service      │  │   API Service       │
│   Instance 1       │  │   Instance 2        │
│                    │  │                     │
│ ┌────────────────┐ │  │ ┌────────────────┐  │
│ │ API Gateway    │ │  │ │ API Gateway    │  │
│ │ (v1 or v2)    │ │  │ │ (v1 or v2)    │  │
│ └────┬───────────┘ │  │ └────┬───────────┘  │
│      │             │  │      │              │
│ ┌────▼───────────┐ │  │ ┌────▼───────────┐  │
│ │ Shared Logic   │ │  │ │ Shared Logic   │  │
│ │ (Core Service) │ │  │ │ (Core Service) │  │
│ └────┬───────────┘ │  │ └────┬───────────┘  │
│      │             │  │      │              │
│ ┌────▼───────────┐ │  │ ┌────▼───────────┐  │
│ │ DB Conn Pool   │ │  │ │ DB Conn Pool   │  │
│ └────────────────┘ │  │ └────────────────┘  │
└─────────┬──────────┘  └─────────┬───────────┘
          │                       │
          └───────────┬───────────┘
                      │
         ┌────────────▼──────────────┐
         │ PostgreSQL Primary         │
         │ (multi-AZ replication)     │
         └────────────────────────────┘

Shared Infrastructure:
  - Redis Cluster (rate limiting, sessions)
  - CloudWatch / ELK (logging)
  - APM (datadog/newrelic)
```

### Feature Flag Configuration
```yaml
# config/feature-flags.yaml
features:
  enable_v2_api:
    enabled: true
    rolloutPercentage: 100  # Week 10: start at 5, increase to 25, then 100
    exemptClients: []       # List of clients to exclude from rollout

  require_v2_migration:
    enabled: false
    startDate: "2024-12-01" # v1 sunset date (Phase 2)
    warmingPeriod: 7days
```

---

## Documentation Requirements

### For Internal Team
1. **Migration Guide** (internal)
   - Component responsibilities
   - Debugging checklist
   - Common issues + solutions

2. **Operations Runbook**
   - Canary deployment steps
   - Rollback procedures
   - On-call escalation

3. **Architecture Decision Records (ADRs)**
   - Why cursor pagination (vs offset)
   - Why shared rate limit store (vs per-version)
   - Why dual-adapter pattern (vs rewrite)

### For API Consumers
1. **v2 Migration Guide** (public)
   - Step-by-step upgrade instructions
   - Code examples (Node, Python, Go)
   - FAQ: rate limits, pagination, errors

2. **OpenAPI Specs**
   - v1 spec (frozen)
   - v2 spec (active)
   - SDK generation configs

3. **Support Channels**
   - Migration Slack channel
   - Office hours schedule
   - Escalation email

---

## Conclusion

This plan establishes a **systematic, low-risk migration** of the user management service from REST API v1 to v2 over 3 months. By implementing a **dual-version API gateway**, **shared core logic layer**, and **comprehensive backward compatibility**, we ensure:

✅ **Zero downtime** for existing clients
✅ **Gradual adoption** of v2 features
✅ **Operational flexibility** with feature flags
✅ **Full observability** with structured logging and metrics
✅ **Clear migration path** with client support

The architecture emphasizes **separation of concerns** (API adapters vs core logic), **composability** (rate limiting, pagination, error handling as independent modules), and **observability** (audit trails, metrics, distributed tracing).

**Key Success Factor**: Consistent communication with API consumers starting Week 10, combined with proactive support, will drive the 90% migration target by Week 13, enabling Phase 2 v1 sunset planning with confidence.
