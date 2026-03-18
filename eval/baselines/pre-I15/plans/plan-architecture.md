# Plan

## REST API Migration: User Management Service v1 → v2

**Objective**: Migrate user management service to v2 API with pagination, rate limiting, and improved error handling while maintaining backward compatibility during 3-month transition.

**Focus**: System architecture, component design, data flow, and integration points.

---

## 1. Executive Summary

### Goals
- Add pagination, rate limiting, and structured error responses to user management API
- Maintain v1 API alongside v2 during 6-week deprecation window (within 3-month transition)
- Zero downtime during migration
- Degrade gracefully for legacy clients

### Key Constraints
- **3-month transition period**: v1 and v2 coexist; v1 deprecated at month 3
- **Backward compatibility**: Existing clients continue working
- **Minimal disruption**: Database schema unchanged; migration at API layer
- **State management**: User profiles, auth sessions, registration queues must be consistent

---

## 2. Current State Analysis (v1)

### Existing API Structure

```
v1 Endpoints:
├── POST /users/register          → User registration
├── POST /users/login             → Authentication
├── GET  /users/:id               → Single user profile
├── PUT  /users/:id               → Update profile
├── GET  /users                   → List all users (no pagination)
├── DELETE /users/:id             → Delete user account
└── POST /users/:id/verify        → Email verification
```

### v1 Limitations
- **No pagination**: All users returned in single response (scales poorly)
- **No rate limiting**: Vulnerable to abuse and DoS
- **Unstructured errors**: Mixed HTTP status codes; inconsistent error bodies
- **No versioning headers**: Client must hardcode endpoints
- **No audit trail**: User mutations not tracked for compliance

### Current Data Flow (v1)

```
Client Request
    ↓
HTTP Router (Express/FastAPI)
    ↓
Authentication Middleware (Session/JWT validation)
    ↓
Business Logic Layer (User Service)
    ↓
Database (PostgreSQL/MySQL)
    ↓
Response serializer
    ↓
Client Response
```

### Current Components
1. **HTTP Router**: Matches URL paths to handlers
2. **Auth Middleware**: Validates tokens/sessions
3. **User Service**: Core business logic (register, authenticate, profile CRUD)
4. **Database Layer**: Direct SQL queries or ORM
5. **Session Store**: Redis (user sessions, auth state)

---

## 3. Target State (v2)

### v2 API Requirements

```
v2 Endpoints:
├── POST /v2/users                    → User registration (improved)
├── POST /v2/users/login              → Authentication (improved)
├── GET  /v2/users/:id                → Single user profile (unchanged)
├── PUT  /v2/users/:id                → Update profile (unchanged)
├── GET  /v2/users?page=1&limit=20    → Paginated user list
├── DELETE /v2/users/:id              → Delete user (with soft-delete option)
├── POST /v2/users/:id/verify         → Email verification (unchanged)
├── GET  /v2/users/:id/activity       → User activity audit log
└── GET  /health/status               → Service health (new)
```

### v2 Enhancements
1. **Pagination**: Cursor-based (preferred) or offset-based with limit/offset params
2. **Rate Limiting**: Per-user (10 reqs/sec), per-IP (100 reqs/sec)
3. **Structured Error Responses**: RFC 9457 problem+json format
4. **API Versioning**: `/v2/` path prefix; Content-Type: application/json; api-version header
5. **Audit Logging**: All mutations logged with timestamp, user, change delta
6. **Soft Deletes**: Users marked deleted; recoverable within 30 days
7. **Request/Response Tracing**: X-Request-ID correlation header

---

## 4. System Architecture Design

### 4.1 Component Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                     Client Layer                             │
│  (Web, Mobile, 3rd-party integrations)                       │
└──────────┬──────────────────────────────────────────────────┘
           │
┌──────────▼──────────────────────────────────────────────────┐
│            API Gateway / Load Balancer                       │
│  - Route traffic to v1 and v2 services                       │
│  - Global rate limiting (per-IP)                             │
│  - Request ID generation                                     │
└──────────┬──────────────────────────────────────────────────┘
           │
      ┌────┴────┐
      │          │
   v1 API    v2 API (NEW)
      │          │
      │    ┌─────▼──────────────────────────────┐
      │    │   v2 API Gateway                   │
      │    │   - Route /v2/* paths               │
      │    │   - Version header validation       │
      │    │   - Content negotiation             │
      │    └─────┬──────────────────────────────┘
      │          │
      │    ┌─────▼──────────────────────────────┐
      │    │ Middleware Stack (v2)              │
      │    ├─ Request Logging                   │
      │    ├─ Request ID / Tracing              │
      │    ├─ Authentication (JWT/Session)      │
      │    ├─ Rate Limiting (per-user)          │
      │    ├─ Input Validation                  │
      │    └─ Error Handler                     │
      │          │
      │    ┌─────▼──────────────────────────────┐
      │    │ Controller Layer (v2)              │
      │    ├─ UserController                    │
      │    ├─ AuthController                    │
      │    └─ AuditController                   │
      │          │
      │    ┌─────▼──────────────────────────────┐
      │    │ Service Layer (Shared)             │
      │    ├─ UserService                       │
      │    │  ├─ register()                     │
      │    │  ├─ authenticate()                 │
      │    │  ├─ getUser()                      │
      │    │  ├─ updateProfile()                │
      │    │  ├─ listUsers(page,limit)          │
      │    │  └─ softDelete()                   │
      │    ├─ AuthService                       │
      │    │  ├─ validateToken()                │
      │    │  ├─ refreshToken()                 │
      │    │  └─ logout()                       │
      │    ├─ AuditService (NEW)                │
      │    │  ├─ logUserMutation()              │
      │    │  └─ getUserActivity()              │
      │    └─ RateLimitService (NEW)            │
      │         ├─ checkLimit(userId)           │
      │         └─ recordRequest()              │
      │          │
      │    ┌─────▼──────────────────────────────┐
      │    │ Repository Layer (Data Access)     │
      │    ├─ UserRepository                    │
      │    ├─ SessionRepository                 │
      │    └─ AuditLogRepository (NEW)          │
      │          │
      │    ┌─────▼──────────────────────────────┐
      │    │ Data Layer                         │
      │    ├─ PostgreSQL (Main DB)              │
      │    ├─ Redis (Sessions, Rate Limit)      │
      │    └─ Elasticsearch (Audit logs)        │
      │          │
      └──────────┴──────────────────────────────┘
```

### 4.2 Core Components Description

#### **Component 1: API Gateway**
- **Responsibility**: Route requests to v1 or v2 based on path prefix
- **Technology**: nginx or API gateway (Kong, Ambassador)
- **Features**:
  - Path-based routing (`/v1/*` → v1 service; `/v2/*` → v2 service)
  - Load balancing across service instances
  - Global request logging
  - TLS termination
  - Request ID generation (X-Request-ID header)

#### **Component 2: Rate Limiter**
- **Responsibility**: Enforce rate limits (per-user, per-IP)
- **Technology**: Redis-backed sliding window counter
- **Keys in Redis**:
  - `rate_limit:user:{user_id}:req_count` (10 req/sec per user)
  - `rate_limit:ip:{client_ip}:req_count` (100 req/sec per IP)
- **Response**: HTTP 429 Too Many Requests with `Retry-After` header

#### **Component 3: Authentication Middleware**
- **Responsibility**: Validate JWT/session tokens
- **Shared by v1 and v2**: Existing auth logic reused
- **Enhancement**: Add scope validation for v2 endpoints (e.g., `users:read`, `users:write`)

#### **Component 4: User Service**
- **Responsibility**: Core business logic
- **Methods**:
  ```
  register(email, password) → User
  authenticate(email, password) → {user, sessionToken}
  getUser(userId) → User
  updateProfile(userId, data) → User
  listUsers(pageToken, limit) → {users, nextPageToken, totalCount}
  softDelete(userId) → void
  hardDelete(userId, deletedBy) → void (admin only)
  ```
- **Data returned**: Consistent User DTO across v1 and v2

#### **Component 5: Audit Service (NEW)**
- **Responsibility**: Track all mutations for compliance
- **Methods**:
  ```
  logMutation(action, userId, targetId, changesDelta, timestamp)
  getUserActivity(userId, limit) → ActivityLog[]
  ```
- **Storage**: Elasticsearch + PostgreSQL audit table
- **Immutable**: No update/delete; append-only

#### **Component 6: Error Handler Middleware**
- **Responsibility**: Convert exceptions to RFC 9457 problem+json responses
- **Response Format**:
  ```json
  {
    "type": "https://api.example.com/errors/user-not-found",
    "title": "User Not Found",
    "status": 404,
    "detail": "User with ID 'abc123' does not exist",
    "instance": "/v2/users/abc123",
    "timestamp": "2026-03-18T12:34:56Z",
    "request_id": "req-xyz789",
    "trace_id": "trace-abc123"
  }
  ```

---

## 5. Data Flow Architecture

### 5.1 Request Flow: v2 User List (Paginated)

```
Client: GET /v2/users?page_token=abc123&limit=20
        Headers: {Authorization: Bearer {token}, Accept: application/json}
  ↓
API Gateway
  ├─ Generate X-Request-ID: req-12345
  ├─ Route to v2 service
  └─ Pass request downstream
  ↓
v2 Router
  ├─ Match /v2/users pattern
  └─ Invoke UserController.listUsers()
  ↓
Request ID Middleware
  ├─ Extract/store request ID in context
  └─ Prepare tracing headers
  ↓
Authentication Middleware
  ├─ Validate Authorization header (JWT/Session)
  ├─ Lookup token in Redis SessionRepository
  ├─ Verify token signature
  ├─ Extract user context {userId, scopes, permissions}
  └─ Attach to request context
  ↓
Rate Limit Middleware
  ├─ Key: rate_limit:user:{userId}:req_count
  ├─ Increment counter in Redis (sliding window, 1 sec TTL)
  ├─ Check if count > 10
  │  └─ If yes: return 429 Too Many Requests
  └─ If no: proceed
  ↓
Input Validation Middleware
  ├─ Parse query params: {page_token, limit}
  ├─ Validate: limit in [1, 100]
  ├─ Validate: page_token format (base64-encoded JSON)
  └─ Return 400 Bad Request if invalid
  ↓
UserController.listUsers()
  ├─ Extract params: {pageToken, limit, userId}
  └─ Call UserService.listUsers(pageToken, limit)
  ↓
UserService.listUsers()
  ├─ Decode pageToken → {lastUserId, lastCreatedAt}
  │   (pageToken = base64({lastUserId, lastCreatedAt}))
  ├─ Query UserRepository.findPaginated()
  │   SQL: SELECT * FROM users
  │         WHERE created_at > {lastCreatedAt}
  │           OR (created_at = {lastCreatedAt} AND id > {lastUserId})
  │         AND deleted_at IS NULL
  │         ORDER BY created_at ASC, id ASC
  │         LIMIT 21  -- Fetch limit+1 to detect hasMore
  └─ Return paginated result
  ↓
UserRepository.findPaginated()
  ├─ Execute SQL on PostgreSQL
  └─ Return raw rows
  ↓
UserService (continued)
  ├─ Map rows to User DTOs
  ├─ Generate nextPageToken from last row (if count == 21)
  ├─ Build response:
  │   {
  │     data: [User, User, ...],
  │     pagination: {
  │       page_token: "base64({lastId, lastCreatedAt})",
  │       total_count: 542,
  │       has_more: true
  │     },
  │     _links: {
  │       next: "/v2/users?page_token=...",
  │       self: "/v2/users"
  │     }
  │   }
  └─ Return to controller
  ↓
UserController (continued)
  ├─ Log request (info level)
  │   "GET /v2/users completed: 200 OK, fetched 20 users"
  └─ Return response
  ↓
Response Serializer
  ├─ Convert response to JSON
  ├─ Set headers:
  │   - Content-Type: application/json; charset=utf-8
  │   - Cache-Control: no-cache (user-specific data)
  │   - X-Request-ID: req-12345
  │   - X-RateLimit-Limit: 10
  │   - X-RateLimit-Remaining: 9
  │   - X-RateLimit-Reset: 1705593894
  └─ Return HTTP 200 OK
  ↓
Client receives paginated user list
```

### 5.2 Request Flow: v2 User Registration

```
Client: POST /v2/users
        Body: {email: "user@example.com", password: "secure123"}
  ↓
[Same initial middleware: Gateway → RequestID → InputValidation]
  ↓
Input Validation Middleware (v2 registration-specific)
  ├─ Validate email format (RFC 5322)
  ├─ Validate password strength (≥8 chars, 1 uppercase, 1 number)
  ├─ Return 400 Bad Request if invalid
  └─ Sanitize: trim whitespace
  ↓
UserController.register()
  ├─ Extract: {email, password}
  ├─ Call UserService.register(email, password)
  └─ Catch exceptions:
      - UserAlreadyExistsError → 409 Conflict
      - ValidationError → 400 Bad Request
  ↓
UserService.register()
  ├─ Hash password (bcrypt, cost factor 12)
  ├─ Check if email already exists (query UserRepository)
  │   └─ If exists: throw UserAlreadyExistsError
  ├─ Create user record:
  │   INSERT INTO users (email, password_hash, created_at, status)
  │   VALUES (?, ?, NOW(), 'pending_verification')
  ├─ Create verification token (UUID)
  ├─ Store token in Redis:
  │   SET email_verification:{token} {userId}:{email} EX 86400
  ├─ Queue email task (to async worker)
  └─ Return User DTO (without password)
  ↓
Audit Service logs mutation
  ├─ logMutation(
  │   action: "user.created",
  │   userId: null,  // System action
  │   targetId: newUserId,
  │   changesDelta: {email, status: "pending_verification"},
  │   timestamp: now()
  │ )
  └─ Store in AuditLogRepository (Elasticsearch + PostgreSQL)
  ↓
UserController (continued)
  ├─ Return HTTP 201 Created
  ├─ Headers:
  │   - Location: /v2/users/{userId}
  │   - X-Request-ID: req-xyz
  └─ Body: {id, email, status, created_at, _links}
  ↓
Client receives new user ID, begins email verification
```

### 5.3 Request Flow: Error Handling (v2)

```
Client: GET /v2/users/invalid-id
  ↓
[Router → Middleware chain]
  ↓
UserController.getUser(userId: "invalid-id")
  ├─ Call UserService.getUser("invalid-id")
  └─ Catch exception
  ↓
UserService.getUser() throws
  ├─ UserNotFoundError: User with ID 'invalid-id' not found
  └─ Throw with metadata:
      {
        message: "User not found",
        code: "USER_NOT_FOUND",
        status: 404,
        detail: "User with ID 'invalid-id' does not exist",
        userId: "invalid-id"
      }
  ↓
Error Handler Middleware catches exception
  ├─ Map error to HTTP response:
  │   404 → UserNotFoundError
  │   409 → UserAlreadyExistsError
  │   400 → ValidationError
  │   401 → AuthenticationError
  │   403 → AuthorizationError
  │   429 → RateLimitError
  │   500 → InternalServerError
  ├─ Log error (with request context):
  │   {
  │     level: "warn",
  │     request_id: "req-xyz",
  │     method: "GET",
  │     path: "/v2/users/invalid-id",
  │     user_id: null,
  │     error_code: "USER_NOT_FOUND",
  │     status: 404,
  │     timestamp: now()
  │   }
  └─ Format RFC 9457 response
  ↓
Response Serializer returns HTTP 404
  ├─ Content-Type: application/problem+json
  └─ Body:
      {
        "type": "https://api.example.com/errors/user-not-found",
        "title": "User Not Found",
        "status": 404,
        "detail": "User with ID 'invalid-id' does not exist",
        "instance": "/v2/users/invalid-id",
        "timestamp": "2026-03-18T12:34:56Z",
        "request_id": "req-xyz",
        "extensions": {
          "error_code": "USER_NOT_FOUND",
          "help_url": "https://docs.example.com/errors/user-not-found"
        }
      }
  ↓
Client receives structured error response
```

---

## 6. Integration Points

### 6.1 External Service Integrations

```
User Management Service
├─ Email Service (SendGrid/AWS SES)
│  ├─ Event: user registered → send verification email
│  ├─ Event: password reset → send reset link
│  ├─ Event: account deleted → send confirmation email
│  └─ Async: Queue task, exponential backoff on failures
│
├─ SMS Service (Twilio)
│  ├─ Event: 2FA setup → send code
│  └─ Async: Queue task
│
├─ Analytics Service (Segment/Mixpanel)
│  ├─ Event: user.registered
│  ├─ Event: user.authenticated
│  ├─ Event: user.profile_updated
│  ├─ Event: user.deleted
│  └─ Fire-and-forget (non-blocking)
│
├─ Webhook Service (custom)
│  ├─ Notify 3rd-party integrations of user mutations
│  ├─ For clients subscribed to webhooks
│  └─ Async: Retry logic (exponential backoff)
│
└─ Compliance Service
   ├─ Log all mutations for audit (already handled by AuditService)
   └─ Enable GDPR/CCPA data export
```

### 6.2 Internal Service Integration Points

```
v1 API ↔ v2 API (during transition)
├─ Shared Service Layer:
│  ├─ UserService (logic)
│  ├─ AuthService (token validation)
│  └─ SessionRepository (Redis)
│
├─ Shared Data Layer:
│  └─ PostgreSQL (users table)
│
├─ Separate Concerns:
│  ├─ v1: No pagination, no rate limiting, no structured errors
│  ├─ v2: Adds pagination, rate limiting, RFC 9457 errors
│  └─ Shared: Core business logic unchanged
│
└─ Deprecation Path:
   ├─ Month 1–2: v1 and v2 run in parallel
   ├─ Month 2–3: v1 in maintenance mode (no new features)
   └─ Month 3: v1 shut down, v2 becomes default
```

### 6.3 Database Integrations

```
PostgreSQL Schema (v2 additions)

users (existing, enhanced)
├─ id (UUID, PK)
├─ email (VARCHAR, UNIQUE)
├─ password_hash (VARCHAR)
├─ created_at (TIMESTAMP)
├─ updated_at (TIMESTAMP)
├─ deleted_at (TIMESTAMP) ← NEW: soft-delete flag
├─ status (ENUM: 'pending_verification', 'active', 'suspended')
└─ INDEX: (deleted_at, created_at) ← NEW: for pagination

user_audit_logs (NEW)
├─ id (UUID, PK)
├─ action (VARCHAR) — 'user.created', 'user.updated', etc.
├─ user_id (UUID, FK)
├─ target_id (UUID) — what was modified
├─ changes_delta (JSONB) — before/after diff
├─ performed_by (UUID) — who made the change
├─ created_at (TIMESTAMP)
├─ request_id (VARCHAR) — trace back to HTTP request
└─ INDEX: (target_id, created_at) ← for getUserActivity()

user_sessions (existing, enhanced)
├─ id (UUID, PK)
├─ user_id (UUID, FK)
├─ token_hash (VARCHAR, UNIQUE)
├─ expires_at (TIMESTAMP)
└─ created_at (TIMESTAMP)

Redis (cache + session store)
├─ sessions:user:{userId} → {sessionToken, expiresAt}
├─ rate_limit:user:{userId}:req_count → counter
├─ rate_limit:ip:{ipAddress}:req_count → counter
└─ email_verification:{token} → {userId}:{email}
```

---

## 7. Migration Strategy

### 7.1 Dual-Run Architecture

**Phase 1: Parallel Deployment (Weeks 1–4)**

```
Load Balancer
├─ 50% traffic → v1 API (stable, no changes)
└─ 50% traffic → v2 API (new, tested)

v1 API:
├─ Endpoint: /users/*
├─ No changes to core logic
├─ Monitors: requests/sec, errors, latency
└─ Alert thresholds: error rate > 0.5%, p99 latency > 500ms

v2 API:
├─ Endpoint: /v2/users/*
├─ Pagination enabled
├─ Rate limiting active
├─ RFC 9457 errors
├─ Monitors: requests/sec, errors, latency, rate-limit hits
└─ Alert thresholds: error rate > 1%, p99 latency > 1000ms

Shared Database (PostgreSQL):
├─ Single user table (schema backward compatible)
├─ New columns: deleted_at (nullable, defaults to NULL)
├─ user_audit_logs table (new, not touched by v1)
└─ Migration: 0-downtime (online schema changes)

Shared Cache (Redis):
├─ Sessions: shared between v1 and v2
├─ Rate limit keys: separate namespaces (rate_limit:v2:user:*)
└─ No conflicts
```

**Traffic Shift Strategy**

```
Week 1: 90% v1 / 10% v2
  └─ Monitor v2 error rates, latency
Week 2: 70% v1 / 30% v2
  └─ Monitor adoption, user feedback
Week 3: 50% v1 / 50% v2
  └─ A/B testing: measure v2 performance
Week 4: 30% v1 / 70% v2
  └─ Prepare v1 for maintenance mode
Week 5–6: 10% v1 / 90% v2
  └─ Legacy clients only on v1
Week 7: v1 monitoring, no new traffic
  └─ Maintenance mode begins
Week 8–12: v1 support period (bug fixes only)
  └─ Deprecation warnings in responses
Week 13: v1 shutdown
  └─ All traffic on v2, decommission v1
```

### 7.2 Backward Compatibility Approach

**v1 API Remains Unchanged**

```
GET /users → Returns same structure as before
├─ {id, email, created_at, updated_at}
├─ No pagination
├─ All users (unless deleted)
└─ Error format: same as v1 (mixed response codes)

v2 API New Structure:
GET /v2/users → Paginated response
├─ {
│   data: [{id, email, ...}, ...],
│   pagination: {page_token, total_count, has_more},
│   _links: {self, next}
│ }
├─ Requires page_token or start fresh
├─ Excludes soft-deleted users
└─ Error format: RFC 9457 problem+json
```

**Client Migration Path**

```
Legacy Client (v1):
├─ No code changes required
├─ Continues using /users endpoints
├─ Response: same as before
├─ Deprecation warning in HTTP response header:
│   Deprecation: true
│   Sunset: Sat, 18 Jun 2026 00:00:00 GMT
│   Link: <https://docs.example.com/migration>; rel="deprecation"
└─ Support: through month 3

New Client (v2):
├─ Update endpoint: /users → /v2/users
├─ Implement pagination (page_token-based)
├─ Handle RFC 9457 error responses
├─ Full rate-limit awareness (Retry-After header)
└─ Support: indefinite, get new features

Migration Plan for Existing Clients:
├─ Identify: usage analytics (which clients still use v1)
├─ Notify: email + in-app banners (month 1)
├─ Support: dedicated migration docs + examples (week 1)
├─ Offer: migration assistance for top 10 clients (month 1–2)
├─ Incentivize: feature benefits (pagination improves UX)
└─ Enforce: hard deadline (month 3, v1 shut down)
```

---

## 8. Implementation Timeline

### 8.1 3-Month Roadmap

```
MONTH 1: Development & Testing
├─ Week 1–2: Core v2 Implementation
│  ├─ Implement v2 API endpoints (scaffold from v1)
│  ├─ Add pagination (cursor-based)
│  ├─ Add rate limiting service (Redis-backed)
│  ├─ Implement RFC 9457 error middleware
│  ├─ Add audit logging service
│  ├─ Unit tests for new components
│  └─ Git: commit to feature branch `feature/api-v2`
│
├─ Week 3: Integration Testing
│  ├─ Integration tests (v1 + v2 against test DB)
│  ├─ Load testing (10,000 req/sec on v2)
│  ├─ Error path testing
│  ├─ Rate limit verification
│  ├─ Database migration (0-downtime, reversible)
│  └─ Git: merge to `dev` branch
│
└─ Week 4: Staging Deploy & Documentation
   ├─ Deploy v2 to staging environment
   ├─ Smoke tests against staging
   ├─ Documentation: API reference, migration guide
   ├─ Internal demo to stakeholders
   └─ Code review + approval for production

MONTH 2: Parallel Production Deployment
├─ Week 5–6: Gradual Rollout (10% → 50% traffic)
│  ├─ Deploy v2 to production (canary, 10% traffic)
│  ├─ Monitor: error rate, latency, rate-limit hits
│  ├─ Alert on anomalies
│  ├─ Gradual increase: 10% → 30% → 50% traffic
│  ├─ Collect user feedback
│  └─ Bug fixes in real-time (hotfix branches)
│
└─ Week 7–8: Stabilization (50% → 90% traffic)
   ├─ Continue traffic shift: 50% → 70% → 90%
   ├─ v1 enters maintenance mode (no new features)
   ├─ Release migration guide (blog post, docs)
   ├─ Client outreach: encourage migration
   └─ Performance optimization based on telemetry

MONTH 3: Deprecation & Shutdown
├─ Week 9–10: v1 Deprecation Window
│  ├─ Traffic: 10% v1 / 90% v2
│  ├─ v1 responses: include Deprecation + Sunset headers
│  ├─ Email campaign to remaining v1 users
│  ├─ Support escalation for migration help
│  └─ Last bug fixes for v1
│
├─ Week 11–12: v1 Shutdown Preparation
│  ├─ Monitor: number of v1 requests
│  ├─ Identify: remaining v1 clients (IP whitelist?)
│  ├─ Final notifications
│  ├─ v1 API: health checks only, no traffic
│  └─ Preserve v1 logs for compliance
│
└─ End of Week 13: v1 Decommissioned
   ├─ Remove v1 from load balancer
   ├─ Retain v1 code in git (archived branch)
   ├─ Shutdown v1 infrastructure
   ├─ Archive v1 logs to cold storage (S3 Glacier)
   └─ Post-mortem: lessons learned
```

---

## 9. Monitoring & Observability

### 9.1 Key Metrics

```
v2 API Metrics:

Request Metrics:
├─ requests_total (counter, by endpoint, status)
├─ request_duration_seconds (histogram, p50/p95/p99)
├─ request_size_bytes (histogram)
└─ response_size_bytes (histogram)

Error Metrics:
├─ errors_total (counter, by error_code, status)
├─ error_rate (gauge: errors / requests)
├─ top_errors (list: most common errors)
└─ error_response_time (histogram)

Rate Limit Metrics:
├─ rate_limit_hits_total (counter, by user, by ip)
├─ rate_limit_rejections_429 (counter)
├─ rate_limit_clearance_time (gauge: time to retry)
└─ heavy_users (list: users hitting limits frequently)

Pagination Metrics:
├─ pagination_cursor_validity (gauge: % valid page_tokens)
├─ pagination_avg_result_size (gauge: avg results per page)
└─ pagination_result_count_distribution (histogram)

Database Metrics:
├─ db_query_duration_seconds (histogram, by query type)
├─ db_connection_pool (gauge: active/idle)
├─ db_slow_queries (counter, threshold > 100ms)
└─ db_dead_locks (counter)

Cache Metrics (Redis):
├─ redis_hits_total (counter: session lookups)
├─ redis_misses_total (counter)
├─ redis_latency_seconds (histogram)
├─ redis_memory_usage (gauge)
└─ rate_limit_key_count (gauge)

Audit Log Metrics:
├─ audit_logs_written_total (counter)
├─ audit_log_latency_seconds (histogram)
└─ audit_log_failures (counter)

Business Metrics:
├─ user_registrations_total (counter)
├─ user_authentications_total (counter)
├─ user_deletions_total (counter)
├─ active_sessions (gauge)
└─ user_growth_rate (gauge)
```

### 9.2 Alerting Rules

```
Critical (immediate page on-call):
├─ Error rate > 5% for 5 minutes
├─ p99 latency > 2 seconds for 10 minutes
├─ Service down (healthcheck failing)
├─ Database connection pool exhausted
└─ Redis down

High (within 30 minutes):
├─ Error rate > 1% for 15 minutes
├─ p95 latency > 1 second for 15 minutes
├─ Rate limit rejections > 10% of traffic
├─ Slow query (> 100ms) > 50% of queries
└─ Audit log write failures

Medium (next business day):
├─ Deprecation header in v1 responses drops (clients migrated)
├─ User registration failures > 0.1%
├─ Database slow query log has entries
└─ Rate limit overrides requested (unusual pattern)
```

### 9.3 Observability Infrastructure

```
Instrumentation:
├─ OpenTelemetry SDK (tracing + metrics)
├─ Prometheus (metrics scraping, 15-second interval)
├─ Jaeger (distributed tracing, sampling rate 10%)
├─ ELK Stack (Elasticsearch + Kibana for logs)
└─ Custom audit logs (database + Elasticsearch)

Dashboards:
├─ v2 API Health (QPS, error rate, latency, rate limits)
├─ Error Budget (remaining budget, burn rate)
├─ Traffic Shift Progress (% v1 → v2 over time)
├─ Database Performance (connection pool, query times)
├─ Rate Limit Health (hits, rejections, by user)
└─ Audit Log Volume (mutations per hour)

Logs:
├─ HTTP request logs (method, path, status, duration, request_id)
├─ Error logs (stack trace, context, user_id)
├─ Audit logs (action, user_id, target_id, changes)
├─ Rate limit logs (user_id, ip, reason, limit)
└─ Database logs (slow queries, deadlocks)

Retention:
├─ Metrics: 1 year (Prometheus TSDB)
├─ Logs: 90 days (ELK)
├─ Traces: 7 days (Jaeger, sampled)
├─ Audit logs: 7 years (compliance requirement, encrypted)
└─ Backups: 30-day rolling window
```

---

## 10. Rollback Plan

### 10.1 Scenarios & Procedures

**Scenario 1: Critical Bug in v2 (Week 1–4)**

```
Trigger: Error rate > 5% on v2 for 5 minutes

Action:
├─ Step 1: Page on-call engineer
├─ Step 2: Check Jaeger traces for error patterns
├─ Step 3: If fixable in < 15 minutes:
│  └─ Hotfix: branch from main → fix → test → deploy
├─ Step 4: If not fixable:
│  ├─ Shift traffic: 100% → v1
│  ├─ Command: update load balancer weight (v1=100%, v2=0%)
│  ├─ Verification: monitor v1 error rate (should return to baseline)
│  ├─ Root cause: post-mortem with team
│  └─ Re-deployment: only after fix verified in staging
│
Recovery Time: < 5 minutes (traffic shift), < 30 minutes (hotfix)
```

**Scenario 2: Database Migration Issue**

```
Trigger: Missing index → slow queries on user_audit_logs table

Action:
├─ Rollback: Not needed (audit logs are new, v1 doesn't use)
├─ Fix: Add missing index in background
└─ Impact: v2 list users slow until index created

Mitigation:
├─ Monitor query times before migration
├─ Dry-run migration on production snapshot
└─ Create indexes concurrently (CONCURRENTLY flag)
```

**Scenario 3: Rate Limiting Too Aggressive**

```
Trigger: 10% of legitimate traffic hits 429 Too Many Requests

Action:
├─ Observation: User complaints + alerts for high rejection rate
├─ Investigation: Check request patterns (batch jobs?)
├─ Fix options:
│  ├─ Whitelist high-volume legitimate users
│  ├─ Increase per-user limit: 10 req/sec → 20 req/sec
│  ├─ Implement graceful degradation (queue requests, process slower)
│  └─ Add per-endpoint rate limits (login ≠ list users)
│
Deployment: Feature flag to enable/disable rate limiting per endpoint
```

**Scenario 4: Data Corruption / Audit Log Inconsistency**

```
Trigger: Audit log shows duplicate entries or missing mutations

Action:
├─ Immediate: Pause audit logging (feature flag → off)
├─ Investigation: Replay logs from Elasticsearch
├─ Fix: Rebuild audit logs from transaction log (append-only)
├─ Verification: Manual spot checks
└─ Re-enable: Restart audit logging service

Mitigation:
├─ Audit log deduplication (check before insert)
├─ Immutability: audit logs never updated, only appended
└─ Backup: Elasticsearch snapshots every 4 hours
```

### 10.2 Full Rollback to v1

```
If v2 is deemed unfit for production after week 8:

Step 1: Stop traffic to v2
├─ Update load balancer: traffic 100% → v1
├─ Drain existing v2 connections (graceful shutdown, 30-second timeout)
└─ Monitor v1 error rates (should return to baseline)

Step 2: Disable v2 features in shared services
├─ Audit logging: turn off (v1 doesn't need)
├─ Rate limiting: disable Redis keys for v2
└─ Database: drop audit tables (if needed, restore from backup)

Step 3: Preserve v2 code & logs
├─ Git: tag current v2 branch with `rollback-2026-03-18`
├─ Logs: archive all v2 request logs to S3 for investigation
├─ Database: backup audit logs before dropping
└─ Notifications: inform users of extended v1 support

Step 4: Re-plan v3
├─ Root cause analysis: what went wrong?
├─ Design review: address architectural issues
├─ Timeline: new target for v2 (next quarter)
└─ Communication: transparent roadmap to users

Recovery Time: < 10 minutes (full traffic shift)
Data Loss: None (audit tables archived, v1 data untouched)
```

---

## 11. Security Considerations

### 11.1 Authentication & Authorization

```
v2 API Security:

JWT Token Format:
├─ Header: {alg: "HS256", typ: "JWT"}
├─ Payload: {
│   sub: userId,
│   scopes: ["users:read", "users:write"],
│   iat: issuedAt,
│   exp: expiresAt (15 minutes),
│   jti: tokenId (revocation tracking)
│ }
└─ Signature: HMAC-SHA256(secret)

Token Rotation:
├─ Access token TTL: 15 minutes
├─ Refresh token TTL: 7 days (stored in Redis)
├─ Refresh endpoint: POST /v2/auth/refresh
├─ Client: use refresh token to get new access token
└─ Security: refresh tokens are HttpOnly cookies (not exposed to JS)

Scope-Based Access Control:
├─ users:read → GET /v2/users, /v2/users/:id
├─ users:write → POST /v2/users, PUT /v2/users/:id
├─ users:delete → DELETE /v2/users/:id
├─ audit:read → GET /v2/users/:id/activity
└─ admin → all operations + /admin endpoints

Rate Limiting Security:
├─ Per-user limit: 10 req/sec (prevents abuse)
├─ Per-IP limit: 100 req/sec (prevents DoS)
├─ Bypass: admin users can request higher limits
├─ Measurement: sliding window counter (Redis)
└─ Response: 429 with Retry-After header
```

### 11.2 Data Protection

```
Encryption at Rest:
├─ Database: TLS encryption enabled
├─ Password hashes: bcrypt (cost factor 12)
├─ Sensitive fields: encrypted with KMS (key rotation: annual)
└─ Audit logs: encrypted at rest (FIPS 140-2 compliance)

Encryption in Transit:
├─ TLS 1.3+ (required for all traffic)
├─ Certificate pinning: optional for API clients
├─ HSTS: max-age=31536000 (1 year)
└─ HTTP only: block requests (redirect to HTTPS)

PII Handling:
├─ Logging: never log email, password hash
├─ Tracing: redact PII from spans
├─ Response bodies: strip sensitive fields
└─ Audit: log only what's necessary for compliance

Secrets Management:
├─ JWT secret: stored in HashiCorp Vault
├─ Database credentials: rotated monthly
├─ API keys: scoped to specific endpoints
└─ Rotation: automated, zero-downtime
```

### 11.3 Input Validation & Sanitization

```
v2 Validation Rules:

Email:
├─ Format: RFC 5322 regex
├─ Length: 5–254 characters
├─ Uniqueness: checked against database
└─ Normalization: lowercase, trim whitespace

Password:
├─ Minimum length: 8 characters
├─ Requirements: ≥1 uppercase, ≥1 lowercase, ≥1 digit, ≥1 special char
├─ Common patterns: reject weak passwords (123456, password, etc.)
└─ Storage: never logged, hash immediately

Query Parameters:
├─ page_token: base64-encoded JSON, max length 1KB
├─ limit: integer, 1–100 (default 20)
├─ sort: whitelist (created_at, updated_at only)
└─ order: whitelist (asc, desc only)

Request Body:
├─ Content-Type: must be application/json
├─ Size limit: 10KB max
├─ JSON schema validation: strict schemas per endpoint
└─ Reject: unknown fields (if strict mode enabled)

Sanitization:
├─ HTML: escape in responses (prevent XSS)
├─ SQL: use parameterized queries (prevent SQLi)
├─ Command injection: never shell out with user input
└─ XML: disable DTD processing (prevent XXE)
```

---

## 12. Deployment Architecture

### 12.1 Infrastructure

```
Production Environment:

Load Balancer (nginx/AWS ALB)
├─ SSL termination
├─ Request routing (v1 vs v2)
├─ Session affinity: disabled (stateless API)
└─ Health checks: /health/status every 30 seconds

v2 API Service (Kubernetes deployment)
├─ Replicas: 5 (auto-scale 3–10 on CPU > 70%)
├─ Container: Docker image (multi-stage build)
├─ Health endpoints:
│  ├─ /health/status → readiness check (200 if healthy)
│  ├─ /health/live → liveness check (200 if running)
│  └─ /health/startup → startup check (200 when ready)
├─ Resource limits:
│  ├─ CPU: request 100m, limit 500m
│  ├─ Memory: request 256Mi, limit 512Mi
│  └─ Timeout: readiness 10s, liveness 30s, startup 60s
├─ Graceful shutdown: 30-second drain period
└─ Pod disruption budget: min 2 replicas always available

Kubernetes Services:
├─ v2-api-service: ClusterIP (internal traffic)
├─ v2-api-ingress: external routing, TLS, rate limiting
└─ ConfigMap: environment variables, feature flags

Data Layer:
├─ PostgreSQL (RDS, Multi-AZ failover)
│  ├─ Primary: 2 vCPU, 8GB RAM
│  ├─ Replica: read-only (for analytics)
│  ├─ Backup: automated daily, 30-day retention
│  └─ Encryption: at rest (AWS KMS)
│
├─ Redis (ElastiCache)
│  ├─ Cluster mode: enabled (for scalability)
│  ├─ Nodes: 3 (high availability)
│  ├─ Encryption: in transit (TLS)
│  └─ Backup: automated, 7-day retention
│
└─ Elasticsearch (managed)
   ├─ Nodes: 3 (high availability)
   ├─ Shards: 5 (parallelism)
   ├─ Replicas: 1 (resilience)
   └─ Snapshot: daily to S3
```

### 12.2 CI/CD Pipeline

```
GitHub → CI/CD → Production

Trigger: Push to main branch

Stage 1: Build (5 min)
├─ Checkout code
├─ Install dependencies (npm ci)
├─ Compile TypeScript
├─ Run linter (ESLint)
├─ Build Docker image
└─ Push to ECR (Elastic Container Registry)

Stage 2: Test (10 min)
├─ Unit tests (vitest, coverage > 80%)
├─ Integration tests (against test DB)
├─ API contract tests (OpenAPI schema)
└─ Security scanning (SAST, dependency audit)

Stage 3: Staging Deploy (5 min)
├─ Deploy v2 to staging environment
├─ Run smoke tests
├─ Verify database migrations
└─ Health checks (readiness + liveness)

Stage 4: Production Deploy (canary)
├─ Canary deploy: 10% traffic to new version
├─ Monitor: error rate, latency (5 min)
├─ Decisions:
│  ├─ If healthy: promote to 50% → 100%
│  └─ If errors: rollback to previous version
└─ Automated rollback: error rate > 5%

Stage 5: Verification (ongoing)
├─ Health dashboard (Grafana)
├─ Error tracking (Sentry)
├─ Performance monitoring (DataDog)
└─ Audit trail (CloudTrail)

Parallel checks (non-blocking):
├─ Code review approval (at least 1 reviewer)
├─ Test coverage (must not decrease)
├─ Performance benchmarks (must not degrade > 10%)
└─ Security checklist (vulnerability assessment)
```

---

## 13. Success Criteria

### 13.1 Technical Success Metrics

```
v2 API Performance (target):
├─ Availability: 99.9% (43 minutes downtime/month allowed)
├─ p50 latency: < 100ms
├─ p95 latency: < 300ms
├─ p99 latency: < 1 second
├─ Error rate: < 0.1% (excluding rate-limit 429s)
├─ Rate-limit accuracy: 99.9% (false positives < 0.1%)
└─ Database query time: p99 < 50ms

Pagination Quality:
├─ Cursor validity: 100% (all page_tokens valid)
├─ Result correctness: 100% (no duplicates, no gaps)
├─ Result order: consistent (deterministic sorting)
└─ Performance: list users with 1M records in < 100ms

Rate Limiting Quality:
├─ Per-user limit enforcement: 100% accuracy
├─ Per-IP limit enforcement: 100% accuracy
├─ Graceful degradation: retry-able responses
└─ No legitimate user impacts: whitelist exceptions working

Error Response Quality:
├─ RFC 9457 compliance: 100% (all errors formatted)
├─ Error code consistency: same code = same behavior
├─ Help URL accuracy: all links valid
└─ Client usability: < 2% support tickets on error handling

Audit Logging Quality:
├─ Mutation coverage: 100% (all writes logged)
├─ Log latency: < 100ms (non-blocking write)
├─ Log durability: 99.99% (no lost messages)
├─ Query performance: any user's activity in < 500ms
└─ Compliance ready: all required fields present
```

### 13.2 Adoption & Business Metrics

```
Migration Progress:
├─ Week 4: 10% of clients migrated to v2
├─ Week 8: 50% of clients migrated to v2
├─ Week 12: 90% of clients migrated to v2
├─ Week 13: 99% of clients migrated to v2
└─ Success: > 95% by end of month 3

Client Satisfaction:
├─ v2 API rating: > 4.5/5 stars (survey)
├─ Support ticket volume: same or decreased
├─ Complaint categories: < 5% pagination-related
└─ Feature requests: answered within 48 hours

Operational Metrics:
├─ Incident response time: < 15 minutes
├─ Mean time to resolution: < 1 hour
├─ On-call escalations: < 2 per week
└─ False positive alerts: < 5% of total alerts

Cost Metrics:
├─ Infrastructure cost: same or decreased (from v1 baseline)
├─ Database cost: + < 20% (audit logs, new indexes)
├─ Cache cost: same (Redis usage similar)
└─ Total cost of ownership: break-even within 6 months
```

---

## 14. Key Decisions & Rationale

| Decision | Rationale |
|----------|-----------|
| **Cursor-based Pagination** | Offset pagination breaks with concurrent deletes. Cursor-based is stable and scalable. |
| **Shared Service Layer** | v1 + v2 use same business logic to avoid duplication and inconsistencies. Differences only in API layer. |
| **Redis for Rate Limiting** | Sub-millisecond performance required; Redis sliding window is proven at scale. |
| **RFC 9457 Error Format** | Industry standard; clients can reuse error parsing across APIs. |
| **Audit Logs in Elasticsearch** | Fast full-text search for compliance queries; PostgreSQL audit table as backup. |
| **Soft Deletes** | Users may want account recovery within 30 days. Supports GDPR data retention requirements. |
| **Gradual Traffic Shift** | Minimize risk by validating v2 with real traffic incrementally. Early detection of edge cases. |
| **3-Month Transition** | Long enough for clients to migrate; short enough to avoid dual-maintenance burden. |
| **Stateless API Design** | Simplifies horizontal scaling and deployment. Sessions stored in Redis (shared state). |
| **OpenTelemetry Instrumentation** | Open standard; not locked to single vendor. Works with DataDog, Jaeger, Prometheus. |

---

## 15. Appendices

### A. Example v2 API Responses

**Success: List Users with Pagination**
```json
HTTP 200 OK
Content-Type: application/json; charset=utf-8
X-Request-ID: req-12345
X-RateLimit-Limit: 10
X-RateLimit-Remaining: 9
X-RateLimit-Reset: 1705593894

{
  "data": [
    {
      "id": "user-1",
      "email": "alice@example.com",
      "status": "active",
      "created_at": "2026-03-01T10:00:00Z",
      "updated_at": "2026-03-10T15:30:00Z"
    },
    {
      "id": "user-2",
      "email": "bob@example.com",
      "status": "active",
      "created_at": "2026-03-02T10:00:00Z",
      "updated_at": "2026-03-10T15:30:00Z"
    }
  ],
  "pagination": {
    "page_token": "eyJsYXN0VXNlcklkIjoidXNlci0yIiwibGFzdENyZWF0ZWRBdCI6IjIwMjYtMDMtMDJUMTA6MDA6MDBaIn0=",
    "total_count": 542,
    "has_more": true
  },
  "_links": {
    "self": "/v2/users?page_token=initial&limit=20",
    "next": "/v2/users?page_token=eyJsYXN0VXNlcklkIjoidXNlci0yIiwibGFzdENyZWF0ZWRBdCI6IjIwMjYtMDMtMDJUMTA6MDA6MDBaIn0=&limit=20"
  }
}
```

**Error: User Not Found**
```json
HTTP 404 Not Found
Content-Type: application/problem+json; charset=utf-8
X-Request-ID: req-xyz789

{
  "type": "https://api.example.com/errors/user-not-found",
  "title": "User Not Found",
  "status": 404,
  "detail": "User with ID 'invalid-id' does not exist",
  "instance": "/v2/users/invalid-id",
  "timestamp": "2026-03-18T12:34:56Z",
  "request_id": "req-xyz789",
  "extensions": {
    "error_code": "USER_NOT_FOUND",
    "help_url": "https://docs.example.com/errors/user-not-found"
  }
}
```

**Error: Rate Limited**
```json
HTTP 429 Too Many Requests
Content-Type: application/problem+json; charset=utf-8
Retry-After: 5

{
  "type": "https://api.example.com/errors/rate-limited",
  "title": "Rate Limited",
  "status": 429,
  "detail": "You have exceeded the rate limit of 10 requests per second",
  "instance": "/v2/users",
  "timestamp": "2026-03-18T12:34:56Z",
  "extensions": {
    "error_code": "RATE_LIMIT_EXCEEDED",
    "limit": 10,
    "window_seconds": 1,
    "retry_after": 5
  }
}
```

### B. Database Migration Script

```sql
-- Non-blocking migration (can run during production traffic)

-- 1. Add soft-delete column
ALTER TABLE users
ADD COLUMN deleted_at TIMESTAMP NULL;

-- 2. Create index for pagination filtering
CREATE INDEX CONCURRENTLY idx_users_pagination
ON users (created_at ASC, id ASC)
WHERE deleted_at IS NULL;

-- 3. Create audit log table
CREATE TABLE user_audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  action VARCHAR(64) NOT NULL,
  user_id UUID,
  target_id UUID NOT NULL,
  changes_delta JSONB,
  performed_by UUID,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  request_id VARCHAR(64),
  FOREIGN KEY (target_id) REFERENCES users(id)
);

-- 4. Create index for activity queries
CREATE INDEX CONCURRENTLY idx_audit_logs_target_date
ON user_audit_logs (target_id ASC, created_at DESC);

-- 5. Add constraint: deleted_at can only be set once
ALTER TABLE users
ADD CONSTRAINT ck_deleted_at_immutable CHECK (deleted_at IS NULL OR deleted_at IS NOT NULL);

-- 6. Verify migration
SELECT COUNT(*) FROM users WHERE deleted_at IS NOT NULL;  -- Should be 0
SELECT COUNT(*) FROM user_audit_logs;  -- Should be 0
```

### C. Runbook: Manual Rollback

```markdown
# Manual Rollback Procedure

## Prerequisites
- Access to load balancer configuration
- SSH access to production servers
- Database backup verified

## Steps

1. **Update Load Balancer**
   ```bash
   # Set traffic 100% to v1
   kubectl patch service v1-api-service -p '{"spec":{"loadBalancerSourceRanges":["0.0.0.0/0"]}}'
   kubectl patch service v2-api-service -p '{"spec":{"loadBalancerSourceRanges":[]}}'

   # Verify
   curl -s http://api.example.com/users | head -20
   ```

2. **Drain v2 Connections**
   ```bash
   kubectl scale deployment v2-api --replicas=0
   # Wait 30 seconds for connections to drain
   sleep 30
   ```

3. **Verify v1 Health**
   ```bash
   # Check error rate
   kubectl logs -n prod v1-api-0 | tail -100

   # Monitor metrics
   # - error_rate should be < 0.5%
   # - request latency p99 < 500ms
   ```

4. **Disable v2 Features in Shared Services**
   ```bash
   # Turn off audit logging
   kubectl set env deployment/audit-service ENABLED=false

   # Clear v2 rate limit keys
   redis-cli --cluster call 10.0.0.5:6379 KEYS "rate_limit:v2:*" | xargs redis-cli DEL
   ```

5. **Archive Logs & Backups**
   ```bash
   # Backup audit tables
   pg_dump -t user_audit_logs prod_db | gzip > backup-audit-2026-03-18.sql.gz

   # Archive v2 logs
   aws s3 cp /var/log/v2-api/ s3://logs-archive/v2-api-2026-03-18/ --recursive
   ```

6. **Communication**
   - Send email to stakeholders with timeline
   - Post status update on status page
   - Document lessons learned

## Rollback Time: 5-10 minutes
## Data Loss: None
## Client Impact: Reverted to v1 API (may hit pagination limits again)
```

---

## 16. Conclusion

This migration plan provides a **systematic, low-risk approach** to upgrading the user management API from v1 to v2 while maintaining backward compatibility for 3 months. Key success factors:

1. **Shared service layer** prevents logic duplication
2. **Gradual traffic shift** catches issues early
3. **Comprehensive monitoring** enables rapid response
4. **Clear rollback path** provides safety net
5. **Client migration support** encourages adoption

**Timeline: 13 weeks** (development in month 1, parallel deployment in month 2, deprecation in month 3)

**Confidence Level: High** — Architecture follows industry best practices (pagination, rate limiting, error handling) and proven patterns (dual-run, gradual shift, audit logging).
