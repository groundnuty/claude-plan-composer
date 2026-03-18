# Plan: REST API Migration from v1 to v2 — User Management Service

## Executive Summary

This plan defines a 3-month migration strategy for transitioning a user management service from v1 to v2 REST API while maintaining backward compatibility, adding pagination/rate limiting, and improving error handling. The strategy employs parallel APIs with gradual client migration, supported by robust testing and monitoring.

---

## 1. Current State Analysis (v1)

### 1.1 Existing API Surface

**Core Endpoints:**
- `POST /users/register` — User registration
- `POST /users/login` — Authentication (returns session token)
- `GET /users/profile` — User profile retrieval
- `PUT /users/profile` — Profile updates
- `DELETE /users/{id}` — Account deletion

**Authentication Model:**
- Session-based tokens stored in HTTP-only cookies
- No built-in rate limiting
- Basic error responses (HTTP status codes, minimal JSON details)

**Data Model:**
- Users table with: id, email, password_hash, full_name, created_at, updated_at
- Sessions table with: token, user_id, expires_at
- No pagination (all results in single response)

### 1.2 Current Architecture Components

```
┌─────────────────────────────────────────┐
│        Client Applications              │
│  (Web, Mobile, Third-party integrations)│
└────────────────────┬────────────────────┘
                     │
        ┌────────────▼─────────────┐
        │   API Gateway / LB       │
        │  (No rate limiting)      │
        └────────────┬─────────────┘
                     │
        ┌────────────▼─────────────────┐
        │  User Management Service v1  │
        │  ├─ Auth Handler            │
        │  ├─ User Handler            │
        │  └─ Session Manager         │
        └────────────┬─────────────────┘
                     │
        ┌────────────▼─────────────┐
        │  PostgreSQL Database      │
        │  ├─ users table          │
        │  └─ sessions table       │
        └──────────────────────────┘
```

**Limitations:**
- No pagination: large datasets returned in single payload
- No rate limiting: vulnerability to abuse
- Minimal error context: clients struggle with debugging
- No versioning strategy: breaking changes force simultaneous client updates

---

## 2. Target State (v2)

### 2.1 Enhanced API Surface

**New Features:**
- Pagination with cursor and offset strategies
- Rate limiting (per-user and per-IP)
- Structured error responses (RFC 7807 Problem Details)
- API versioning header support
- Enhanced filtering and sorting
- Webhook support for profile changes

**New Endpoints:**
- `GET /v2/users` — List all users (paginated, admin only)
- `POST /v2/users` — Register user (improved validation)
- `POST /v2/auth/login` — Enhanced login (supports refresh tokens)
- `POST /v2/auth/refresh` — Refresh token endpoint
- `GET /v2/users/{id}` — Get user by ID
- `PUT /v2/users/{id}` — Update user profile
- `DELETE /v2/users/{id}` — Delete account
- `GET /v2/users/{id}/audit-log` — User activity audit trail (new)
- `POST /v2/users/{id}/verify-email` — Email verification (new)

### 2.2 Target Architecture

```
┌──────────────────────────────────────┐
│      Client Applications             │
│  (v1 and v2 compatible)             │
└──────────────┬───────────────────────┘
               │
       ┌───────▼────────────┐
       │  API Gateway       │
       │  ├─ Rate Limiter   │
       │  ├─ Request Log    │
       │  └─ Router         │
       └───────┬────────────┘
               │
      ┌────────┴────────┐
      │                 │
  ┌───▼────────┐   ┌──▼─────────┐
  │  v1 Router │   │  v2 Router  │
  │  (Legacy)  │   │  (New)      │
  └───┬────────┘   └──┬──────────┘
      │               │
  ┌───▼────────────────▼────────┐
  │  Core Business Logic Layer   │
  │  ├─ Auth Service            │
  │  ├─ User Service            │
  │  ├─ Rate Limiter Service    │
  │  └─ Audit Service           │
  └───┬────────────────┬─────────┘
      │                │
  ┌───▼────────────────▼────────┐
  │   Data Access Layer          │
  │  ├─ User Repository          │
  │  ├─ Session Repository       │
  │  ├─ Audit Log Repository     │
  │  └─ Rate Limit Repository    │
  └───┬────────────────┬─────────┘
      │                │
  ┌───▼────────────────▼──────────┐
  │   Persistence Layer            │
  │  ├─ PostgreSQL (users, etc.)  │
  │  ├─ Redis (sessions/rate-lim) │
  │  └─ Kafka (audit events)      │
  └────────────────────────────────┘
```

---

## 3. Architecture Components

### 3.1 API Gateway Layer

**Responsibilities:**
- Route requests to v1 or v2 handlers based on Accept header or path prefix
- Apply rate limiting before business logic execution
- Log all inbound requests (method, path, user, timestamp)
- Enforce authentication (verify tokens/cookies)
- Add correlation IDs for distributed tracing

**Technologies:**
- Kong or NGINX (rate limiting, request logging)
- OpenTelemetry for distributed tracing

**Rate Limiting Rules:**
```
v2 Tier 1 (Free): 100 requests/hour per user or IP
v2 Tier 2 (Pro):  1000 requests/hour per user
Admin:            No limit
```

Implementation:
- Token bucket algorithm using Redis
- Per-user + per-IP enforcement (stricter applies)
- Response includes `X-RateLimit-Remaining`, `X-RateLimit-Reset` headers

### 3.2 Versioning & Routing Layer

**Design:**
- Parallel v1 and v2 implementations coexist
- Client specifies version via `Accept` header (`application/vnd.api+json;version=2`) or URL path (`/v1/*` vs `/v2/*`)
- Fallback: default to v1 if no version specified

**Router Logic:**
```typescript
// Pseudocode
function route(request) {
  const version = extractVersion(request);
  if (version === '2') {
    return v2Handler(request);
  } else {
    return v1Handler(request);  // Default to v1
  }
}
```

**Headers:**
- `API-Version: 2.0` in response
- `Deprecated: true` in v1 responses (after month 1)
- `Sunset: <date>` in v1 responses (v1 EOL date = 3 months from launch)

### 3.3 Authentication Service

**v1 Behavior (unchanged):**
- Session-based tokens in HTTP-only cookies
- In-memory session store or Redis

**v2 Enhancements:**
- Dual support: cookies (for backward compat) + JWT Bearer tokens
- JWT payload:
  ```json
  {
    "sub": "user_id",
    "email": "user@example.com",
    "iat": 1234567890,
    "exp": 1234571490,
    "type": "access",
    "scopes": ["read:profile", "write:profile"]
  }
  ```
- Refresh tokens: 7-day expiry, stored in secure Redis with revocation support
- Token rotation: new refresh token issued on each use
- Scopes for fine-grained permissions

**Endpoints:**
- `POST /v2/auth/login` — returns `{ access_token, refresh_token, expires_in }`
- `POST /v2/auth/refresh` — renew access token using refresh token
- `POST /v2/auth/logout` — invalidate refresh token

**Service Interface:**
```typescript
interface AuthService {
  generateTokens(userId: string): Promise<{ accessToken, refreshToken }>;
  validateToken(token: string): Promise<TokenPayload>;
  revokeToken(token: string): Promise<void>;
  verifyRefreshToken(token: string): Promise<UserId>;
}
```

### 3.4 User Service

**Responsibilities:**
- User CRUD operations
- Data validation (email format, password strength)
- Normalization (trimming, lowercasing email)
- Audit trail tracking

**v2 Enhancements:**
- Pagination support (limit, offset, cursor)
- Filtering (by email domain, creation date range)
- Sorting (by email, created_at, updated_at)
- Soft deletes: `deleted_at` column (preserve audit trail)

**Service Interface:**
```typescript
interface UserService {
  register(userData: RegistrationPayload): Promise<User>;
  getUser(userId: string): Promise<User>;
  listUsers(filters: { limit, offset, sortBy }): Promise<{
    items: User[],
    total: number,
    nextCursor: string
  }>;
  updateProfile(userId: string, changes: ProfileUpdate): Promise<User>;
  deleteAccount(userId: string): Promise<void>;
  verifyEmail(token: string): Promise<void>;
}
```

### 3.5 Rate Limiter Service

**Stateless Design:**
- Calculation done per-request, not pre-computed
- Uses Redis for atomic counter operations
- Graceful degradation: if Redis unavailable, allow request (log incident)

**Storage:**
```
Redis Key: rate_limit:{type}:{identifier}:{window}
Value: Counter (int)
TTL: Window duration (3600 seconds for hourly)

Example:
rate_limit:user:user_123:hour:2026-03-18-09
rate_limit:ip:192.168.1.1:hour:2026-03-18-09
```

**Service Interface:**
```typescript
interface RateLimitService {
  checkLimit(identifier: string, tier: 'free' | 'pro'): Promise<{
    allowed: boolean;
    remaining: number;
    resetAt: Date;
  }>;
}
```

### 3.6 Audit Service

**New Component in v2:**
- Immutable event log for compliance and debugging
- Events: user.created, user.updated, user.deleted, auth.login, auth.refresh

**Storage:**
- PostgreSQL `audit_logs` table for retention
- Apache Kafka for real-time event streaming (future: analytics pipeline)

**Schema:**
```sql
CREATE TABLE audit_logs (
  id UUID PRIMARY KEY,
  user_id UUID,
  action VARCHAR(50),
  resource_type VARCHAR(50),
  resource_id UUID,
  changes JSONB,
  ip_address INET,
  user_agent TEXT,
  timestamp TIMESTAMPTZ DEFAULT NOW(),
  INDEX (user_id, timestamp)
);
```

**Service Interface:**
```typescript
interface AuditService {
  logEvent(event: AuditEvent): Promise<void>;
  getAuditLog(userId: string, limit: number): Promise<AuditEvent[]>;
}
```

### 3.7 Error Handling Layer (RFC 7807)

**Unified Error Response Format (v2):**
```json
{
  "type": "https://api.service.com/errors/validation-error",
  "title": "Validation Error",
  "status": 400,
  "detail": "Email format is invalid",
  "instance": "/users",
  "errors": [
    {
      "field": "email",
      "message": "Invalid email format",
      "code": "INVALID_FORMAT"
    }
  ],
  "trace_id": "req-12345-abcde"
}
```

**Standard HTTP Status Codes & Mapping:**
| Error | v1 | v2 |
|-------|----|----|
| Invalid input | 400 Bad Request | 400 + RFC 7807 |
| Unauthorized | 401 Unauthorized | 401 + RFC 7807 |
| Forbidden | 403 Forbidden | 403 + RFC 7807 |
| Rate limited | 429 (added) | 429 + `Retry-After` |
| Internal error | 500 Internal Server Error | 500 + trace ID |

**Middleware:**
```typescript
app.use(errorHandler(async (err, req, res) => {
  const errorResponse = {
    type: mapErrorType(err),
    title: err.name,
    status: err.statusCode,
    detail: err.message,
    instance: req.path,
    trace_id: req.id,  // Correlation ID
    ...(err.field && { errors: [{ field: err.field, message: err.message, code: err.code }] })
  };

  res.status(err.statusCode).json(errorResponse);
}));
```

---

## 4. Data Flow Diagrams

### 4.1 Registration Flow (v2)

```
Client Request
    │
    ▼
[API Gateway] ──┬─► Rate Limiter Check ──X(reject if limited)
                │
                ▼
        [Versioning Router]
                │
                ▼
        [Auth Middleware]
                │ (registration doesn't require auth)
                ▼
        [v2 Registration Handler]
                │
                ├─► Validate Input (email, password, name)
                │
                ├─► Check Email Uniqueness (User Repository)
                │       │
                │       └─► PostgreSQL Query
                │
                ├─► Hash Password (bcrypt)
                │
                ├─► Create User Record
                │       │
                │       └─► PostgreSQL Insert
                │
                ├─► Generate Email Verification Token
                │       │
                │       └─► Store in Redis (expires 24h)
                │
                ├─► Send Verification Email (async)
                │
                ├─► Log Audit Event (user.created)
                │       │
                │       └─► Audit Service → PostgreSQL
                │
                └─► Return 201 Created + User Object
```

### 4.2 Login Flow (v2)

```
Client Request: POST /v2/auth/login
    │
    ▼
[API Gateway]
    │
    ├─► Rate Limiter Check (stricter per-IP limit for auth)
    │       └─► After 5 failures: lock IP for 15 min
    │
    ▼
[Versioning Router] → [v2 Auth Handler]
    │
    ├─► Validate Credentials Format
    │
    ├─► Fetch User from DB
    │       │
    │       └─► User Repository → PostgreSQL
    │
    ├─► Compare Password Hash
    │       │
    │       └─► bcrypt.compare()
    │
    ├─► If Valid:
    │   ├─► Generate Access Token (15 min expiry)
    │   ├─► Generate Refresh Token (7 day expiry)
    │   ├─► Store Refresh Token in Redis
    │   ├─► Log Audit Event (auth.login_success)
    │   └─► Return 200 + Tokens
    │
    └─► If Invalid:
        ├─► Increment Failed Attempt Counter (Redis)
        ├─► Log Audit Event (auth.login_failed)
        └─► Return 401 Unauthorized
```

### 4.3 Profile Update Flow (v2)

```
Client Request: PUT /v2/users/{id}
    │
    ▼
[API Gateway] → [Rate Limiter]
    │
    ▼
[Versioning Router] → [Auth Middleware]
    │       ├─► Extract Bearer Token from header
    │       ├─► Validate Token (Auth Service)
    │       │   └─► Redis Cache Check
    │       └─► Verify User ID matches token
    │
    ▼
[v2 Profile Update Handler]
    │
    ├─► Validate Input (schema validation)
    │
    ├─► Fetch Current User
    │   └─► User Repository → PostgreSQL
    │
    ├─► Calculate Change Delta
    │
    ├─► Apply Update
    │   └─► User Repository → PostgreSQL UPDATE
    │
    ├─► Log Audit Event (user.updated)
    │   ├─► Include Change Delta
    │   ├─► Audit Service → PostgreSQL
    │   └─► Emit to Kafka (event streaming)
    │
    ├─► Trigger Webhook (if subscribed)
    │   └─► Async: POST to registered webhook URL
    │
    └─► Return 200 + Updated User Object
```

### 4.4 Paginated List Users Flow (v2)

```
Client Request: GET /v2/users?limit=20&offset=0&sort=created_at:desc
    │
    ▼
[API Gateway] → [Rate Limiter] → [Auth Middleware]
    │       ├─► Verify Token
    │       └─► Check 'admin' scope
    │
    ▼
[v2 List Users Handler]
    │
    ├─► Parse Pagination Parameters
    │   ├─► limit = min(requested_limit, max_limit=100)
    │   └─► offset from request
    │
    ├─► Build SQL Query
    │   ├─► SELECT * FROM users WHERE deleted_at IS NULL
    │   ├─► ORDER BY created_at DESC
    │   └─► LIMIT 20 OFFSET 0
    │
    ├─► Fetch Data + Count Total
    │   ├─► Count Query: SELECT COUNT(*) FROM users WHERE deleted_at IS NULL
    │   └─► Data Query (with pagination)
    │
    ├─► Construct Response
    │   ├─► items: [User, User, ...]
    │   ├─► pagination: {
    │   │     total: 1250,
    │   │     limit: 20,
    │   │     offset: 0,
    │   │     nextCursor: "offset:20",
    │   │     hasMore: true
    │   │   }
    │
    └─► Return 200 + Paginated Response
```

---

## 5. Backward Compatibility Strategy

### 5.1 Dual API Operation (0-3 months)

**Phase 1 (Months 1-2): Monitoring & Gradual Migration**
- Both v1 and v2 APIs operational
- v1 APIs deprecated but functional
- Clients receive deprecation notices in response headers
- Metrics collected on v1 usage

**Phase 2 (Month 3): Final Sunset**
- v1 APIs read-only or disabled
- All clients migrated to v2
- Legacy data migration complete

### 5.2 Data Compatibility Layer

**Normalization:**
- v1 requests translated to internal v2 model
- v2 responses converted to v1 format for v1 clients (adapter pattern)

**Adapter Example:**
```typescript
// v1 Response Adapter
function adaptToV1Format(v2User: User): V1User {
  return {
    id: v2User.id,
    email: v2User.email,
    full_name: v2User.fullName,
    created_at: v2User.createdAt,
    updated_at: v2User.updatedAt,
    // Omit: createdAt (v2 camelCase), deletedAt
  };
}

// v1 Request Adapter
function adaptFromV1Format(v1Data: V1Registration): UserService.RegisterPayload {
  return {
    email: v1Data.email,
    password: v1Data.password,
    fullName: v1Data.full_name,
  };
}
```

### 5.3 Migration Path for Clients

**Timeline:**
1. **Week 1-2:** v2 Beta announcement (documentation, SDK updates)
2. **Week 3-8:** Client migration window (v1 fully supported, v2 encouraged)
3. **Week 9-12:** v1 deprecation period (responses include `Sunset` header)
4. **Week 13+:** v1 endpoints return 410 Gone or redirect

**SDK Support:**
- v2 SDKs released for: JavaScript/TypeScript, Python, Go, Ruby
- Auto-discovery of API version based on Accept header

---

## 6. Integration Points

### 6.1 External Service Integrations

**Email Service (SendGrid/Mailgun):**
- Registration: send verification email
- Profile changes: notify user of changes
- Integration point: Async queue (Bull/RabbitMQ)

**Webhook Delivery:**
- Events: user.created, user.updated, user.deleted, auth.login
- Retry logic: exponential backoff, max 5 attempts
- Signature verification: HMAC-SHA256

**API Contract Example:**
```json
{
  "id": "webhook-event-12345",
  "timestamp": "2026-03-18T09:27:03Z",
  "event": "user.updated",
  "data": {
    "user_id": "user_456",
    "changes": {
      "full_name": { "old": "John", "new": "John Doe" }
    }
  },
  "signature": "sha256=abcdef123456"
}
```

### 6.2 Analytics & Monitoring Integration

**OpenTelemetry Instrumentation:**
- Trace all API calls (request → business logic → database)
- Metrics: response times, error rates, rate-limit rejections
- Export to: Jaeger (local dev), Datadog (production)

**Event Streaming (Kafka):**
- Topic: `user-events`
- Partitions: by user_id (ordering guarantee)
- Consumers: analytics pipeline, audit service, real-time dashboards

**Logging:**
- Structured JSON logs: request ID, user ID, action, timestamp
- Log aggregation: ELK stack or CloudWatch

### 6.3 Cache Integration (Redis)

**Usage:**
1. **Session Storage:** `sessions:{session_id}` → expires in 1 hour
2. **Rate Limiting:** `rate_limit:{type}:{identifier}:{window}` → expires per window
3. **Token Blacklist:** `revoked_tokens:{token_hash}` → expires at token expiry
4. **Email Verification:** `email_tokens:{token_hash}` → expires in 24 hours
5. **Failed Auth Attempts:** `failed_auth:{ip}` → expires in 15 minutes

**Connection Pooling:**
- Sentinel for HA (master-slave replication)
- Cluster mode for horizontal scaling
- Connection pool: min 10, max 50 connections

---

## 7. Implementation Timeline & Phases

### Phase 1: Foundation (Week 1-2)
- [x] Design review and approval
- [ ] Set up v2 code structure (versioning, routing)
- [ ] Implement Auth Service with JWT support
- [ ] Add Rate Limiter Service
- [ ] Create error handling layer (RFC 7807)

**Deliverables:**
- v2 Authentication working (login, refresh, logout)
- Rate limiting functional on all v2 endpoints
- Structured error responses

### Phase 2: Core APIs (Week 3-5)
- [ ] Implement User Service (CRUD, validation)
- [ ] Add Pagination (offset + cursor strategies)
- [ ] Implement Audit Service
- [ ] Create database migrations (audit_logs table, soft deletes)
- [ ] Build v1→v2 adapters

**Deliverables:**
- All v2 user endpoints operational
- Pagination with filtering/sorting
- Audit trail logging
- v1 clients still functional

### Phase 3: Testing & Monitoring (Week 6-8)
- [ ] Unit tests (services, handlers, middleware)
- [ ] Integration tests (end-to-end flows)
- [ ] Load testing (rate limiter, pagination)
- [ ] Set up OpenTelemetry tracing
- [ ] Canary deployment to staging

**Deliverables:**
- >85% code coverage
- Load test results (latency p99, throughput)
- Monitoring dashboards live
- v2 APIs proven stable

### Phase 4: Migration & Sunset (Week 9-12)
- [ ] Client migration support (SDKs, documentation)
- [ ] Monitor v1 usage metrics
- [ ] Gradual traffic shift to v2 (10% → 50% → 100%)
- [ ] Disable v1 APIs
- [ ] Post-migration review

**Deliverables:**
- All clients migrated
- v1 endpoints deprecated/removed
- Final metrics and lessons learned

---

## 8. Testing Strategy

### 8.1 Unit Tests

**Coverage by Component:**
- Auth Service: token generation, validation, refresh
- User Service: validation, filtering, pagination
- Rate Limiter: counter logic, window calculation
- Error handling: exception mapping, response formatting

**Example Test:**
```typescript
describe('RateLimitService', () => {
  it('should reject request after limit exceeded', async () => {
    // Make 100 requests
    for (let i = 0; i < 100; i++) {
      await service.checkLimit('user_123', 'free');
    }

    // 101st should be rejected
    const result = await service.checkLimit('user_123', 'free');
    expect(result.allowed).toBe(false);
    expect(result.remaining).toBe(0);
  });
});
```

### 8.2 Integration Tests

**Flows to Test:**
- Registration → Email verification → Login → Profile update
- Refresh token rotation
- Rate limiting across multiple users
- Audit log creation on every operation
- Error cases: duplicate email, invalid tokens, expired sessions

**Test Database:**
- Isolated PostgreSQL instance per test suite
- Transactions rolled back after each test
- Seeded with baseline data

### 8.3 Load Testing

**Tools:** Apache JMeter or k6

**Scenarios:**
1. Steady-state: 100 concurrent users making requests
2. Spike: 1000 concurrent users for 5 minutes
3. Rate limit test: 500 users attempting 200 requests each in 1 hour

**Success Criteria:**
- p99 response time: <500ms
- Error rate: <0.1%
- Rate limiter rejects correctly without service degradation

### 8.4 Backward Compatibility Tests

- v1 client can still register, login, update profile
- v1 response format matches old schema
- v2 client works with new endpoints
- Cross-version token validity (if applicable)

---

## 9. Deployment Strategy

### 9.1 Blue-Green Deployment

**Setup:**
1. Blue environment: v1 + v1-only logic
2. Green environment: v1 + v2 combined (backward compatible)

**Deployment Steps:**
1. Deploy Green (v1 + v2) to staging, validate
2. Shift 10% traffic to Green (canary)
3. Monitor error rates, latency (1 hour)
4. Shift 50% traffic to Green (2 hours)
5. Shift 100% traffic to Green
6. Keep Blue ready for instant rollback

**Rollback Plan:**
- If error rate >1%: immediate rollback to Blue
- Data consistency check: validate database state
- Notify team and customers

### 9.2 Database Migration

**Zero-Downtime Strategy:**
1. Add new columns (audit_logs, deleted_at) in separate migration
2. Deploy app with column handling (nullable initially)
3. Back-fill historical data in background job
4. Add NOT NULL constraint in second migration (week later)

**Migrations:**
```sql
-- Migration 1: Add audit_logs table (idempotent)
CREATE TABLE IF NOT EXISTS audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID,
  action VARCHAR(50),
  resource_type VARCHAR(50),
  resource_id UUID,
  changes JSONB,
  ip_address INET,
  user_agent TEXT,
  timestamp TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_audit_logs_user_id_timestamp
  ON audit_logs(user_id, timestamp DESC);

-- Migration 2: Add soft delete column
ALTER TABLE users ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_users_deleted_at ON users(deleted_at)
  WHERE deleted_at IS NULL;

-- Migration 3: Update views/queries to filter deleted_at
-- (App code change, not SQL)
```

### 9.3 Feature Flags

**v2 Feature Rollout:**
```typescript
interface FeatureFlags {
  enableV2Auth: boolean;           // Enable v2 auth endpoints
  enableRateLimiting: boolean;     // Enable rate limiter
  enableAuditLogging: boolean;     // Log to audit_logs
  v2TrafficPercentage: number;     // % of traffic to route to v2
}

// Usage
if (flags.enableV2Auth && request.apiVersion === 'v2') {
  return v2AuthHandler(request);
}
```

---

## 10. Monitoring & Observability

### 10.1 Key Metrics

**API Performance:**
- Request latency (p50, p95, p99)
- Request throughput (RPS)
- Error rate by endpoint
- Error type breakdown (4xx, 5xx)

**Rate Limiting:**
- Rejections per hour (by tier)
- Abuse patterns detected
- False positive rejections

**Authentication:**
- Login success/failure rates
- Token refresh rate
- Session duration
- Logout rate

**Data Quality:**
- Audit log completeness (% of actions logged)
- Pagination cursor validity
- Cache hit rates (Redis)

**Example Dashboard Panels:**
```
┌────────────────────────────────────┐
│ API Health (Last 24 Hours)        │
├────────────────────────────────────┤
│ Requests: 1.2M                     │
│ Errors: 0.08% (< threshold)        │
│ P99 Latency: 320ms (< threshold)   │
│ Rate Limit Hits: 450 (expected)    │
└────────────────────────────────────┘
```

### 10.2 Alerting Rules

| Alert | Threshold | Action |
|-------|-----------|--------|
| Error rate > 1% | 5 min window | Page on-call |
| P99 latency > 1s | 10 min window | Page on-call |
| Database connection pool exhausted | Any | Page on-call |
| Redis unavailable | Immediate | Alert (graceful degrade) |
| v1 endpoint abuse (>1000 req/min) | Per-IP | Block IP, alert security |

### 10.3 Logging Strategy

**Structured Logging Format:**
```json
{
  "timestamp": "2026-03-18T09:27:03.123Z",
  "level": "INFO",
  "request_id": "req-12345-abcde",
  "user_id": "user_456",
  "service": "user-management",
  "action": "user.register",
  "status_code": 201,
  "response_time_ms": 145,
  "ip_address": "192.168.1.1",
  "api_version": "v2",
  "message": "User registered successfully"
}
```

**Log Retention:**
- Application logs: 30 days
- Audit logs (database): 7 years (compliance)
- Error logs: 90 days with full context

---

## 11. Rollback & Contingency Plan

### 11.1 Immediate Rollback Triggers

1. **Error Rate >2%:** Automatic rollback to Blue
2. **Database Connection Failures:** Trigger circuit breaker
3. **Rate Limiter Malfunction:** Disable (allow all) and alert
4. **Auth Token Validation Failure:** Fall back to v1 sessions

### 11.2 Data Consistency Checks

**Post-Deployment Validation:**
```sql
-- Check audit logs are being created
SELECT COUNT(*) FROM audit_logs
WHERE created_at > NOW() - INTERVAL '10 minutes';

-- Verify no data loss in user table
SELECT COUNT(*) FROM users WHERE deleted_at IS NOT NULL;

-- Check token revocation working
PING redis BLPOP revoked_tokens 0;
```

### 11.3 Recovery Procedures

**If v2 Unstable:**
1. Revert traffic back to v1 immediately
2. Scale up v1 servers (traffic surge expected)
3. Investigation in parallel (post-mortem after stability)
4. Hotfix in staging, re-test, redeploy

**If Database Corrupted:**
1. Restore from backup (hourly snapshots)
2. Re-apply missing changes from transaction log
3. Validate data integrity before re-enabling service

**Communication Plan:**
- Incident page: StatusPage.io
- Customer notification: Email within 5 minutes
- Public postmortem: Published within 24 hours

---

## 12. Risk Assessment & Mitigation

| Risk | Likelihood | Impact | Mitigation |
|------|-----------|--------|------------|
| Rate limiter bypassed | Medium | High | Load testing, code review, monitoring |
| Token expiry edge cases | Medium | Medium | Comprehensive unit tests, canary testing |
| Audit log explosion (storage) | Low | Medium | Archival strategy, index optimization |
| Redis unavailable | Low | Medium | Graceful degrade to in-memory, alert |
| Client migration fails | Low | High | SDKs, documentation, support channels |
| Database migration locks table | Low | High | Online migration tools (pg_dump with –single-transaction) |

---

## 13. Success Criteria

### 13.1 Technical Metrics (Deployment Success)
- ✓ All v2 endpoints operational with <500ms p99 latency
- ✓ Rate limiter functioning (zero false rejections)
- ✓ Error rates <0.1% in first week of production
- ✓ Audit trail complete (100% of actions logged)
- ✓ Zero data loss during migration

### 13.2 Business Metrics (Migration Success)
- ✓ >90% of v1 clients migrated within 2 months
- ✓ Zero production incidents related to v2
- ✓ Customer support ticket reduction (clearer error messages)
- ✓ API scalability improved (handle 2x current traffic)

### 13.3 Quality Metrics
- ✓ Code coverage >85%
- ✓ All integration tests passing
- ✓ Load test success: handle 1000 concurrent users
- ✓ Backward compatibility confirmed (v1 clients unaffected)

---

## 14. Post-Migration Activities

### 14.1 Optimization (Month 4)
- Analyze performance data: identify slow endpoints
- Implement caching strategies (query-level)
- Optimize database indexes based on actual query patterns
- Consider read replicas for list operations

### 14.2 Feature Enhancements
- Webhook delivery with retry logic
- Advanced filtering (date ranges, search)
- Batch operations endpoint (register multiple users)
- Role-based access control (admin, user, guest)

### 14.3 Documentation
- API reference: OpenAPI/Swagger spec
- Migration guide: client library updates
- Architecture overview: system design
- Troubleshooting guide: common errors and solutions

### 14.4 Deprecation Timeline Publication
Announce to stakeholders:
```
v1 API Deprecation Schedule:
- 2026-06-18: v1 Sunset (no new clients)
- 2026-09-18: v1 Read-only mode
- 2026-12-18: v1 Complete shutdown
```

---

## 15. Appendices

### 15.1 Entity-Relationship Diagram (ERD)

```
┌─────────────────┐          ┌──────────────────┐
│     Users       │          │  Audit_Logs      │
├─────────────────┤          ├──────────────────┤
│ id (PK)         │◄─────────│ user_id (FK)     │
│ email (UNIQUE)  │ 1       ∞│ id (PK)          │
│ password_hash   │          │ action           │
│ full_name       │          │ resource_type    │
│ created_at      │          │ resource_id      │
│ updated_at      │          │ changes (JSONB)  │
│ deleted_at      │          │ ip_address       │
└─────────────────┘          │ user_agent       │
                             │ timestamp        │
                             └──────────────────┘

┌──────────────────┐
│ Rate_Limit_Keys  │ (Redis, ephemeral)
├──────────────────┤
│ identifier       │
│ counter          │
│ expires_at       │
└──────────────────┘
```

### 15.2 API Versioning Strategy (Accept Header Examples)

```
Request v1:
GET /users
Accept: application/json
→ Response format: v1

Request v2:
GET /v2/users
Accept: application/vnd.api+json;version=2
→ Response format: v2

Request v2 (header fallback):
GET /users
API-Version: 2.0
Accept: application/json
→ Response format: v2
```

### 15.3 Sample Error Response (RFC 7807)

```json
HTTP/1.1 429 Too Many Requests
Content-Type: application/problem+json

{
  "type": "https://api.service.com/errors/rate-limit-exceeded",
  "title": "Rate Limit Exceeded",
  "status": 429,
  "detail": "You have exceeded your hourly request limit of 100",
  "instance": "/v2/users/profile",
  "trace_id": "req-xyz-789",
  "retry_after": 3600,
  "limits": {
    "limit": 100,
    "remaining": 0,
    "reset_at": "2026-03-18T10:27:03Z"
  }
}
```

---

## Conclusion

This migration plan provides a structured 3-month transition from v1 to v2 while maintaining backward compatibility and introducing critical features (pagination, rate limiting, improved error handling). The architecture leverages component separation, clear data flows, and comprehensive testing to minimize risk and ensure system stability throughout the transition period.

**Key Success Factors:**
1. Parallel API operation (no forced simultaneous updates)
2. Clear deprecation timeline (3 months advance notice)
3. Robust monitoring and alerting (catch issues early)
4. Comprehensive testing (unit, integration, load)
5. Blue-green deployments (instant rollback capability)
6. Strong client support (SDKs, documentation, migration guides)
