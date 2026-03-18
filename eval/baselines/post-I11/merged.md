# Merged Plan: REST API v1→v2 Migration — User Management Service

**Integration of three complementary plans:** Architecture (Plan 1) + Risk Management (Plan 2) + Testing Strategy (Plan 3)

---

## Executive Summary

Migrate the user management REST API from v1 to v2 over 3 months while maintaining **100% backward compatibility**. V2 introduces:
- **Pagination** (page-based with optional cursor migration path)
- **Rate limiting** (token bucket, 100 req/15 min per user)
- **Structured error responses** (code, message, details, request_id)

**Risk posture**: HIGH-risk system (identity/auth) → mitigated by comprehensive testing (180+ tests), detailed incident procedures (10 failure modes), and safe rollback (instant/partial/nuclear). **Success = zero breaking changes for v1 clients, 90%+ v2 adoption, zero security incidents.**

**Timeline**: 3 months with go/no-go gates at weeks 2, 6, 12.

---

## 1. Current State Assessment

### v1 API Surface

**Endpoints:**
- `POST /users/register` — user registration
- `POST /users/login` — authentication
- `GET /users/{id}` — profile retrieval
- `PUT /users/{id}` — profile update
- `DELETE /users/{id}` — account deletion
- `GET /users` — user list (returns ALL users, unbounded)

**Characteristics:**
- No pagination → OOM risk on large user bases
- No rate limiting → vulnerable to brute force, DDoS
- Generic error responses → minimal debugging context
- No versioning → single endpoint namespace
- Token-based authentication (bearer tokens)

### v1 Limitations

| Limitation | Impact | v2 Solution |
|-----------|--------|------------|
| No pagination | Unbounded memory/network, timeout risk | Page-based (with cursor migration path) |
| No rate limiting | Brute force vulnerable, resource exhaustion | Token bucket + Redis, 100 req/15 min |
| Generic errors | Client confusion, hard to debug | Structured format: code + message + details |
| No versioning | Breaking changes force all clients to upgrade | URL versioning: /v1 vs /v2 |

---

## 2. V2 Feature Requirements

### 2.1 Pagination Strategy: TRADE-OFF WITH DECISION FRAMEWORK

**Option A: Page-Based (RECOMMENDED START)**
```json
GET /v2/users?page=1&limit=20

{
  "data": [{ "id": "...", "email": "..." }, ...],
  "pagination": {
    "page": 1,
    "limit": 20,
    "total": 500,
    "total_pages": 25,
    "has_next": true,
    "has_previous": false
  }
}
```
**Pros**: Simple client implementation, easy testing, familiar to most developers
**Cons**: O(n) performance at large offsets (e.g., page 10,000), vulnerable to concurrent data changes

**Option B: Cursor-Based (MIGRATION PATH)**
```json
GET /v2/users?limit=20&cursor=eyJpZCI6IjEwMCJ9

{
  "data": [...],
  "pagination": {
    "cursor": "...",
    "next_cursor": "...",
    "page_size": 20,
    "total_count": 500,
    "has_more": true
  }
}
```
**Pros**: O(1) scalable, stable for real-time data
**Cons**: More complex client implementation, requires index on sort key

**Decision Framework**:
- **Phase 1**: Implement page-based pagination (simpler, faster to test)
- **Phase 2**: Monitor performance; if pagination queries > 100ms p99 on pages > 1000, implement cursor-based alternative
- **Phase 3**: Deprecate page-based if cursor proves necessary

### 2.2 Rate Limiting

**Algorithm**: Token bucket (distributed, per-user)

**Configuration**:
- Authenticated users: 100 requests per 15 minutes
- Anonymous (IP-based): 20 requests per 15 minutes
- Per-endpoint overrides: `/login` = 10/15min (brute force protection)

**Response Headers**:
```
X-RateLimit-Limit: 100
X-RateLimit-Remaining: 87
X-RateLimit-Reset: 1679302400
```

**On limit exceeded** (HTTP 429):
```json
{
  "error": {
    "code": "RATE_LIMIT_EXCEEDED",
    "message": "Rate limit exceeded",
    "details": {
      "limit": 100,
      "window_seconds": 900,
      "retry_after": 60
    },
    "request_id": "req-xyz",
    "timestamp": "2026-03-18T12:00:00Z"
  }
}
```

### 2.3 Structured Error Responses

**v1 Format** (unchanged):
```json
{
  "error": "Invalid credentials",
  "code": "AUTH_001"
}
```

**v2 Format** (enhanced):
```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Email validation failed",
    "status": 400,
    "details": [
      {
        "field": "email",
        "issue": "INVALID_FORMAT",
        "value": "user@example",
        "suggestion": "Use valid RFC 5322 email (user@example.com)"
      }
    ],
    "request_id": "req-abc123",
    "documentation": "https://docs.api.com/errors#VALIDATION_ERROR",
    "timestamp": "2026-03-18T12:00:00Z"
  }
}
```

**Error Code Taxonomy**:
```
AUTH_* — Authentication errors
  - AUTH_INVALID_CREDENTIALS (401)
  - AUTH_INVALID_TOKEN (401)
  - AUTH_TOKEN_EXPIRED (401)
  - AUTH_REQUIRED (401)

VALIDATION_* — Input validation errors
  - VALIDATION_INVALID_EMAIL (400)
  - VALIDATION_REQUIRED_FIELD (400)
  - VALIDATION_PASSWORD_WEAK (400)

RESOURCE_* — Resource state errors
  - RESOURCE_NOT_FOUND (404)
  - RESOURCE_ALREADY_EXISTS (409)
  - RESOURCE_CONFLICT (409)

RATE_LIMIT_* — Rate limiting
  - RATE_LIMIT_EXCEEDED (429)

SERVER_* — Server errors
  - SERVER_INTERNAL_ERROR (500)
  - SERVER_UNAVAILABLE (503)
```

### 2.4 Token Refresh Rotation (v2 only)

New feature: refresh token rotation on each refresh, old token invalidated.

```json
POST /v2/auth/refresh

{
  "refresh_token": "...",
  "access_token": "new_jwt_token",
  "refresh_token": "new_refresh_token",  // rotated
  "expires_in": 3600,
  "token_type": "Bearer"
}
```

**Token Lifetime**:
- Access token: 1 hour
- Refresh token: 30 days
- Rotation: Every successful refresh issues new refresh token

---

## 3. Architecture & System Design

### 3.1 Dual-Version Routing

```
Client Request
  ↓
API Gateway (version detector)
  ├─ /users/* → v1 Handler (unchanged)
  └─ /v2/users/* → v2 Handler (new features)
```

**Implementation**:
```typescript
// routes.ts
app.get('/users/:id', v1UserHandler);
app.get('/v2/users/:id', v2UserHandler);
app.get('/v2/users', v2ListHandler);  // pagination
```

**No request rewriting**: Direct routing, no transformation of v1 requests through v2 logic.

### 3.2 Middleware Stack Architecture

**V1 Middleware Stack** (immutable):
```
Request
  → Auth (validate bearer token)
  → Validation (basic request validation)
  → Business Logic Handler
  → Response Formatter (v1 format)
  → Error Handler (v1 errors)
  → Response
```

**V2 Middleware Stack** (enhanced):
```
Request
  → Request ID (generate unique ID for tracing)
  → Auth (enhanced: validate + extract scopes)
  → Rate Limiter (check token bucket, return 429 if exceeded)
  → Pagination Parser (validate page/limit, set defaults)
  → Validation (v2 schema: stricter validation)
  → Business Logic Handler
  → Response Formatter (v2 envelope format)
  → Error Handler (v2 structured errors)
  → Response (add rate limit headers)
```

**Key difference**: v2 rate limiting happens BEFORE business logic (fail fast), v2 errors are structured with context.

### 3.3 Rate Limiting System

**Architecture**:
```
Rate Limiter (v2 only)
  ├─ Token Bucket Algorithm
  ├─ Redis Backend (distributed state)
  │  ├─ Key: user_id:window_minute
  │  ├─ Value: tokens_remaining (int)
  │  └─ TTL: 900 seconds (15 min window)
  ├─ Per-endpoint config (overrides global)
  ├─ Fail-open: If Redis unavailable, allow request + log incident
  └─ Circuit breaker: If Redis unavailable > 30s, bypass rate limiter
```

**Token Bucket Logic**:
1. Check Redis key for current window minute
2. If key doesn't exist: create with max tokens (100)
3. If tokens > 0: decrement by 1, allow request
4. If tokens = 0: reject with 429, include Retry-After header
5. Return X-RateLimit headers in response

**Distribution (multi-server)**:
- Redis as single source of truth
- Clock skew tolerance: ±5 seconds per token bucket math
- Atomic operations via Redis Lua scripts (prevent race conditions)

**Monitoring**:
- Count 429 rejections per endpoint
- Alert if 429_rate > 100/min (threshold misconfiguration)
- Track Redis latency (alert if p99 > 50ms)

### 3.4 Pagination System

**Page-Based Implementation**:

```
GET /v2/users?page=2&limit=20

Parse parameters:
  ├─ page: 2 (default 1, min 1, max bounded)
  ├─ limit: 20 (default 20, min 1, max 100)
  └─ sort_by: created_at (optional, validated against whitelist)

Calculate:
  ├─ offset = (page - 1) * limit = 1 * 20 = 20
  ├─ Query: SELECT * FROM users ORDER BY created_at DESC LIMIT 21 OFFSET 20
  │          (fetch 21 to detect has_next)
  └─ total_count = SELECT COUNT(*) FROM users

Build pagination metadata:
  ├─ page: 2
  ├─ limit: 20
  ├─ total: 500
  ├─ total_pages: ceil(500 / 20) = 25
  ├─ has_next: true (because 21 rows returned)
  └─ has_previous: true (because page > 1)

Return response:
{
  "data": [...20 users...],
  "pagination": { page: 2, limit: 20, total: 500, total_pages: 25, has_next: true, has_previous: true }
}
```

**Edge Cases Handled**:
- page=0 → error (minimum 1)
- page=999999 → error (exceeds total_pages)
- limit=0 → error (minimum 1)
- limit=1000 → capped at 100
- sort_by=malicious → error (whitelist only: created_at, updated_at, email)

**Optional Cursor-Based Migration (Phase 2+)**:

If page-based shows performance issues (p99 > 100ms on large offsets):
1. Add `cursor` parameter (optional, takes precedence over page)
2. Cursor = base64(json({id: lastUserId}))
3. Query: SELECT * FROM users WHERE id < :lastUserId ORDER BY id DESC LIMIT 21
4. Return `next_cursor` for client's next request

### 3.5 API Gateway & Request Flow

```
┌─────────────────────────────────────────────────────────────────┐
│ CLIENT REQUEST (/v1/users/123 or /v2/users/123)                │
└────────────────────────┬────────────────────────────────────────┘
                         │
                         ▼
┌─────────────────────────────────────────────────────────────────┐
│ API GATEWAY (Version Detection)                                 │
│ ├─ Extract version from URL path                              │
│ ├─ Log API version usage (for migration tracking)             │
│ └─ Route to appropriate handler                               │
└────────────────────────┬────────────────────────────────────────┘
                         │
                    ┌────┴────┐
                    ▼         ▼
        ┌──────────────────┐  ┌──────────────────────────┐
        │ V1 HANDLER       │  │ V2 HANDLER STACK         │
        │ (immutable)      │  │ (with new features)      │
        │                  │  │                          │
        │ 1. Auth          │  │ 1. Request ID            │
        │ 2. Validation    │  │ 2. Auth                  │
        │ 3. Business      │  │ 3. Rate Limiter          │
        │    Logic         │  │ 4. Pagination Parser     │
        │ 4. Response      │  │ 5. Validation (strict)   │
        │    (v1 format)   │  │ 6. Business Logic        │
        │                  │  │ 7. Response Formatter    │
        │                  │  │ 8. Error Handler         │
        └─────┬────────────┘  └──────────┬───────────────┘
              │                          │
              └──────────┬───────────────┘
                         │
        ┌────────────────▼────────────────┐
        │ SERVICE LAYER (shared)          │
        │                                 │
        │ ├─ User Registration            │
        │ ├─ Authentication/Token Mgmt    │
        │ ├─ Profile Management           │
        │ └─ Password Reset               │
        └────────────────┬────────────────┘
                         │
        ┌────────────────┴──────────────┐
        ▼                               ▼
   ┌─────────────────┐         ┌────────────────┐
   │ DATA ACCESS     │         │ CACHE LAYER    │
   │ (single DB)     │         │ (Redis)        │
   │                 │         │                │
   │ ├─ ORM methods  │         │ ├─ Sessions    │
   │ ├─ Query builder│         │ ├─ Rate limits │
   │ └─ Transactions │         │ └─ Tokens      │
   └────────┬────────┘         └────────┬───────┘
            │                          │
            └──────────┬───────────────┘
                       ▼
                  ┌──────────────┐
                  │ POSTGRESQL   │
                  │              │
                  │ ├─ users     │
                  │ ├─ sessions  │
                  │ ├─ tokens    │
                  │ ├─ audit_log │
                  │ └─ v2 indexes│
                  └──────────────┘
```

### 3.6 Database Schema Strategy

**Single Schema with Backward Compatibility**:

```sql
-- Original columns (unchanged, v1 queries still work)
CREATE TABLE users (
  id BIGINT PRIMARY KEY,
  email VARCHAR(255) UNIQUE NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  name VARCHAR(255),
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- v2-specific columns (added without breaking v1)
-- These are nullable initially, become NOT NULL after backfill
ALTER TABLE users ADD COLUMN (
  refresh_token_family UUID,                    -- for token rotation tracking
  last_login_at TIMESTAMP,                      -- for audit
  login_attempt_count INT DEFAULT 0,            -- for brute force detection
  status VARCHAR(50) DEFAULT 'active'           -- account status
);

-- v2-specific indexes (added without impact on v1)
CREATE INDEX idx_users_created_at ON users(created_at DESC);
CREATE INDEX idx_users_id_pagination ON users(id DESC);

-- New audit table (v2 tracks API version)
CREATE TABLE audit_log (
  id BIGINT PRIMARY KEY,
  user_id BIGINT,
  action VARCHAR(50),               -- 'login', 'register', 'update', etc.
  api_version VARCHAR(10),          -- 'v1' or 'v2'
  status_code INT,                  -- HTTP status
  error_code VARCHAR(50),           -- if error occurred
  ip_address VARCHAR(45),           -- IPv4 or IPv6
  user_agent VARCHAR(255),
  timestamp TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  request_id VARCHAR(255),          -- for correlation
  FOREIGN KEY (user_id) REFERENCES users(id),
  INDEX idx_audit_user_id (user_id),
  INDEX idx_audit_timestamp (timestamp DESC)
);
```

**Migration Strategy** (zero-downtime):

1. **Week 1**: Add new columns as nullable (schema change, live)
2. **Week 2**: Backfill existing rows (async background job)
3. **Week 3+**: Code uses both old and new columns (writes to both)
4. **Month 4**: Stop writing to old columns
5. **Month 6**: Remove old columns (final cleanup)

**Data Consistency**: v1 and v2 read same database, no duplication.

### 3.7 Error Response Builder

**Middleware that catches all exceptions**:

```typescript
// errorHandler middleware (v2 only)
app.use((err, req, res, next) => {
  const errorCode = mapErrorTypeToCode(err);
  const statusCode = errorCodeToStatus(errorCode);
  const details = buildFieldLevelErrors(err);

  return res.status(statusCode).json({
    error: {
      code: errorCode,
      message: err.message,
      status: statusCode,
      details: details,          // [] for non-validation errors
      request_id: req.id,
      documentation: `https://docs.api.com/errors#${errorCode}`,
      timestamp: new Date().toISOString()
    }
  });
});

// Mapping
function mapErrorTypeToCode(err) {
  if (err instanceof ValidationError) return 'VALIDATION_ERROR';
  if (err instanceof AuthError) return 'AUTH_INVALID_CREDENTIALS';
  if (err instanceof NotFoundError) return 'RESOURCE_NOT_FOUND';
  if (err instanceof DuplicateError) return 'RESOURCE_ALREADY_EXISTS';
  return 'SERVER_INTERNAL_ERROR';
}
```

### 3.8 Integration Points

**Client Library** (v1 remains unchanged):
```typescript
// v1 client (still works)
const user = await client.v1.users.get('user-123');

// v2 client (new)
const response = await client.v2.users.list({
  page: 1,
  limit: 20
});
const { data, pagination } = response;

// Built-in retry on 429
const backoff = exponentialBackoff({ baseDelay: 1000, maxRetries: 3 });
await client.v2.users.list(opts, { retry: backoff });
```

**Webhooks** (backward compatible):
```json
// v1 webhook (existing)
{
  "event": "user.created",
  "data": { "id": "...", "email": "..." }
}

// v2 webhook (same payload, enhanced metadata)
{
  "event": "user.created",
  "data": { "id": "...", "email": "..." },
  "metadata": {
    "api_version": "v2",
    "request_id": "req-xyz",
    "timestamp": "2026-03-18T14:32:15Z"
  }
}
```

---

## 4. Migration Strategy & Timeline

### 4.1 Phased Rollout

**Phase 1: Internal Testing (Week 1–2)**
- Deploy v2 to staging environment
- Internal team dogfoods v2 exclusively
- Run unit, integration, load tests
- Outcome: v2 code merged behind feature flag (disabled)

**Phase 2: Partner Rollout (Week 3–6)**
- Deploy v2 to production (feature-flagged off by default)
- Onboard 5–10 trusted partner integrations
- Monitor error rates, latency, authentication flows
- Traffic shift: Week 3: 5%, Week 4: 10%, Week 5: 15%, Week 6: 30%
- Outcome: v2 validated with real traffic, decision point to proceed to public launch

**Phase 3: Public Rollout (Week 7–12)**
- Announce v2 availability publicly
- Gradual traffic shift: 50% → 70% → 90%
- Publish migration guide, run webinars
- Promote v2 as new standard
- Outcome: 90%+ users on v2 by end of week 12

**Phase 4: v1 Deprecation (Month 4–6)**
- Month 4: v1 returns 410 Gone for all write operations
- Month 5: Remaining v1 users can read-only, support reaches out
- Month 6: v1 endpoints removed entirely

### 4.2 Go/No-Go Gates (decision points)

**Gate 1 (End of Week 2: Internal Testing Complete)**
- [ ] ≥90% line coverage on all new code
- [ ] Zero critical bugs found in testing
- [ ] Load test passes: 1000 req/sec, p99 latency < 100ms
- [ ] Security audit: no auth bypasses
- **Decision**: Proceed to Phase 2 OR extend Phase 1

**Gate 2 (End of Week 6: Partner Rollout Stable)**
- [ ] Partner error rate < 0.5% for 1 week
- [ ] No authentication failures > baseline
- [ ] Rate limiter accuracy within 1%
- [ ] Support team: zero critical escalations
- **Decision**: Proceed to Phase 3 OR extend Phase 2

**Gate 3 (End of Week 12: Public Rollout Stable)**
- [ ] v2 error rate < v1 error rate for 2 weeks
- [ ] No regression in any metric
- [ ] 70%+ users on v2
- [ ] Stress test passing: 5000 req/sec for 15 minutes
- **Decision**: Proceed to v1 deprecation OR rollback v2

---

## 5. Testing Strategy

### 5.1 Test Pyramid

```
         △
        ╱ ╲ E2E (10%) — real DB, real Redis, full workflows
       ╱───╲ Contract & Compatibility Tests
      ╱─────╲ Integration Tests (25%) — mocked dependencies
     ╱───────╲ Unit Tests (65%) — pure functions, mocks
```

**Target**: 180+ tests across all layers

### 5.2 Unit Tests (≥90% coverage)

**Pagination Logic**:
- `calculatePage()`: bounds checking, edge cases (page=0, page=999999)
- `calculateLimit()`: min/max enforcement
- `buildPaginationMeta()`: correct totals, has_next/has_previous logic
- **Test count**: 12 cases

**Rate Limiting Logic**:
- Token bucket algorithm: initial state, consumption, refill
- Edge cases: exact limit hit, bursts, multiple identities
- Fail-open behavior (Redis unavailable)
- **Test count**: 15 cases

**Error Response Builders**:
- Correct error code per error type
- Field-level error details
- Request ID generation (unique)
- Timestamp formatting (ISO 8601)
- **Test count**: 10 cases × 5 error types = 50 cases

**Validation Functions**:
- Email validation (RFC 5322)
- Password complexity
- User ID format
- Pagination params (string→number coercion)
- **Test count**: 20 cases

**Data Transformers**:
- v1 model → v2 schema
- Database row → REST response
- Request body → internal model
- **Test count**: 12 cases

**Total Unit Tests**: ~109 tests

### 5.3 Integration Tests (≥80% endpoint coverage)

**API Endpoints**:
- `POST /v2/users/register`: valid, duplicate email, invalid email, weak password (4 cases)
- `POST /v2/users/login`: valid credentials, invalid password, rate limit exceeded (3 cases)
- `GET /v2/users`: pagination defaults, custom params, sorting, filtering (5 cases)
- `GET /v2/users/{id}`: found, not found, unauthorized (3 cases)
- `PUT /v2/users/{id}`: full update, partial update, invalid fields (3 cases)
- `DELETE /v2/users/{id}`: valid deletion, not found, idempotent (3 cases)
- **Total endpoint tests**: 21 cases

**Backward Compatibility** (v1 unchanged):
- `GET /users` → v1 response format (no pagination)
- `POST /users/login` → no rate limit headers
- Deprecation headers present
- **Total compat tests**: 8 cases

**Rate Limiting Integration**:
- First 100 requests succeed
- 101st request returns 429
- Different users isolated buckets
- Token refill after window
- **Total rate limit tests**: 8 cases

**Middleware Chain**:
- Request ID present
- Auth before rate limit
- Error handling per middleware
- **Total middleware tests**: 5 cases

**Total Integration Tests**: ~42 tests

### 5.4 Contract & Compatibility Tests

**OpenAPI Spec Validation**:
- v1 spec documents current v1 behavior (all 6 endpoints)
- v2 spec documents all v2 changes
- All responses validated against spec
- **Test count**: 15 cases

**Backward Compatibility**:
- v1 request format unchanged since day 1
- v1 response format matches golden snapshot
- v1 error codes not changed
- **Test count**: 10 cases

**Total Contract Tests**: ~25 tests

### 5.5 E2E Tests (real dependencies)

**Real Database + Redis**:
- Full workflow: register → login → get profile → update → delete
- Verify data persists correctly
- Concurrent write safety
- **Test count**: 10 workflows

**Load Testing**:
- 1000 req/sec for 5 minutes (Phase 2 gate)
- 5000 req/sec for 15 minutes (Phase 3 gate)
- Rate limiter accuracy under load
- Database performance stable
- **Test count**: 2 load scenarios

**Total E2E Tests**: ~12 tests (covering full scenarios)

**Grand Total**: ~109 unit + 42 integration + 25 contract + 12 E2E = **188 tests**

### 5.6 Coverage Targets

| Metric | Target | Rationale |
|--------|--------|-----------|
| **Line Coverage** | ≥90% | Business logic fully exercised |
| **Branch Coverage** | ≥85% | All conditional paths tested |
| **Function Coverage** | ≥95% | Every exported function has test |
| **Endpoint Coverage** | 100% | All v1 + v2 endpoints tested |
| **Error Path Coverage** | 100% | Every error code tested ≥1x |
| **Backward Compat** | 100% | All v1 endpoints still work |

### 5.7 Validation Gates (Testing-based decision points)

**Pre-Development Gate** (before coding starts):
- [ ] OpenAPI specs written (v1 current state, v2 desired state)
- [ ] Test infrastructure set up (Vitest, Supertest, Docker)
- [ ] Mock implementations ready (rate limiter, DB)
- [ ] Test database schema created
- **Owner**: Tech Lead | **Duration**: 1 day

**Feature Branch Gate** (per feature, repeats):
- [ ] Unit tests: ≥90% coverage for new code
- [ ] Integration tests: ≥80% for new endpoints
- [ ] No regressions: all v1 endpoint tests pass
- [ ] Contract compliance: responses validate against OpenAPI
- [ ] Code review: ≥1 approval
- [ ] CI/CD green: lint + tests pass
- **Owner**: PR reviewer | **Duration**: Per-feature

**Phase 1 Gate** (end of Week 2):
- [ ] Overall coverage ≥85%
- [ ] All unit + integration tests green
- [ ] Load test: 1000 req/sec ✓
- [ ] Security audit completed ✓
- [ ] Backward compat audit: all v1 tests pass ✓
- **Owner**: Tech Lead + Product | **Duration**: 3 days

**Phase 2 Gate** (end of Week 6):
- [ ] Overall coverage ≥90%
- [ ] All E2E tests with real DB/Redis pass
- [ ] Partner feedback integrated
- [ ] Error rate < 0.5% for 1 week
- [ ] Stress test: 5000 req/sec ✓
- **Owner**: Tech Lead + Product | **Duration**: 3 days

**Release Gate** (end of Week 12):
- [ ] All coverage metrics at targets
- [ ] 10 complete E2E workflows pass
- [ ] Stress test passing (5000 req/sec, 15 min endurance)
- [ ] Security audit: no sensitive data leaks
- [ ] Performance baseline documented
- [ ] Migration runbook complete
- **Owner**: Release Manager + Security | **Duration**: 5–7 days

### 5.8 Test Organization & Phase Breakdown

**File Structure**:
```
tests/
  ├── unit/
  │   ├── pagination.test.ts      (12 tests)
  │   ├── rate-limiter.test.ts    (15 tests)
  │   ├── error-builder.test.ts   (10 tests)
  │   ├── validators.test.ts      (20 tests)
  │   └── transformers.test.ts    (12 tests)
  ├── integration/
  │   ├── auth.v2.test.ts         (12 tests)
  │   ├── users.v2.test.ts        (15 tests)
  │   ├── users.v1.compat.test.ts (15 tests)
  │   ├── pagination.test.ts      (5 tests)
  │   └── rate-limit.test.ts      (8 tests)
  ├── contract/
  │   ├── v1.schema.test.ts       (5 tests)
  │   ├── v2.schema.test.ts       (5 tests)
  │   └── compat.test.ts          (5 tests)
  └── e2e/
      ├── workflow.test.ts        (10 tests)
      ├── load.k6.js             (2 tests: 1k/5k req/sec)
      └── stress.test.ts         (1 test: 15 min endurance)
```

**Phase Breakdown**:

| Phase | Week | Tests Added | Cumulative | Focus |
|-------|------|------------|-----------|-------|
| **Phase 1** | 1–2 | ~50 | 50 | Pagination logic + v2 list endpoint |
| **Phase 2** | 3–6 | ~80 | 130 | Rate limiting + auth + error handling |
| **Phase 3** | 7–12 | ~58 | 188 | Full CRUD + E2E + load/stress |

### 5.9 CI/CD Integration

```yaml
# .github/workflows/test.yml
name: Test Gate
on: [pull_request, push]

jobs:
  unit:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v3
      - uses: actions/setup-node@v3
        with: { node-version: 22 }
      - run: npm ci
      - run: npm run test:unit -- --coverage
      - run: npm run lint
      - uses: codecov/codecov-action@v3
      - name: Check coverage thresholds
        run: |
          if [ "$(grep "Statements" coverage/index.html | grep -oP '\d+\.\d+' | head -1)" -lt 85 ]; then
            echo "Coverage below 85%"
            exit 1
          fi

  integration:
    runs-on: ubuntu-latest
    services:
      postgres:
        image: postgres:15
        env: { POSTGRES_PASSWORD: test }
        options: >-
          --health-cmd pg_isready
          --health-interval 10s
          --health-timeout 5s
          --health-retries 5
        ports:
          - 5432:5432
      redis:
        image: redis:7
        options: >-
          --health-cmd "redis-cli ping"
          --health-interval 10s
          --health-timeout 5s
          --health-retries 5
        ports:
          - 6379:6379
    steps:
      - uses: actions/checkout@v3
      - uses: actions/setup-node@v3
      - run: npm ci
      - run: npm run test:integration

  contract:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v3
      - uses: actions/setup-node@v3
      - run: npm ci
      - run: npm run test:contract

  gates:
    needs: [unit, integration, contract]
    if: always()
    runs-on: ubuntu-latest
    steps:
      - name: Check all tests passed
        run: |
          if [ "${{ needs.unit.result }}" != "success" ] || \
             [ "${{ needs.integration.result }}" != "success" ] || \
             [ "${{ needs.contract.result }}" != "success" ]; then
            echo "Test gate failed"
            exit 1
          fi
```

### 5.10 Test Code Examples

**Pagination Unit Test**:
```typescript
import { describe, it, expect } from 'vitest';
import { calculatePage, buildPaginationMeta } from '@/services/pagination';

describe('Pagination', () => {
  describe('calculatePage', () => {
    it('rejects page 0', () => {
      expect(() => calculatePage(0, 100)).toThrow('Page must be ≥ 1');
    });

    it('calculates correct offset', () => {
      expect(calculatePage(3, 100, 20)).toBe(40); // (3-1) * 20
    });

    it('rejects page > available pages', () => {
      expect(() => calculatePage(6, 100, 20)).toThrow('Page exceeds total');
    });
  });

  describe('buildPaginationMeta', () => {
    it('sets has_next=true when more items exist', () => {
      const meta = buildPaginationMeta(1, 20, 100);
      expect(meta.has_next).toBe(true);
      expect(meta.total_pages).toBe(5);
    });
  });
});
```

**Rate Limiting Integration Test**:
```typescript
import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import app from '@/app';

describe('Rate Limiting Integration', () => {
  it('allows 100 requests per user', async () => {
    for (let i = 0; i < 100; i++) {
      const res = await request(app)
        .post('/v2/users/login')
        .set('X-User-ID', 'user-123')
        .send({ email: 'test@example.com', password: 'password' });
      expect(res.status).not.toBe(429);
    }
  });

  it('blocks 101st request with 429', async () => {
    // Use up 100 requests
    for (let i = 0; i < 100; i++) {
      await request(app)
        .post('/v2/users/login')
        .set('X-User-ID', 'user-123')
        .send({ email: 'test@example.com', password: 'password' });
    }

    // 101st should fail
    const res = await request(app)
      .post('/v2/users/login')
      .set('X-User-ID', 'user-123')
      .send({ email: 'test@example.com', password: 'password' });

    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBeDefined();
  });
});
```

---

## 6. Risk Management & Mitigation

### 6.1 Risk Catalog

| ID | Risk | Probability | Impact | Severity | Mitigation |
|----|------|-------------|--------|----------|-----------|
| **R1** | Auth/authorization bypass via token rotation bug | MEDIUM | CRITICAL | 🔴 CRITICAL | Security audit (pre-Phase 2), staged token rollout, 100% test coverage on validation, canary monitoring |
| **R2** | Rate limiter too aggressive, blocks legitimate users | MEDIUM | HIGH | 🔴 CRITICAL | Threshold testing with realistic traffic, whitelist mechanism, progressive enforcement (log-only → soft → hard), support escalation SOP |
| **R3** | Database performance degrades under pagination load | MEDIUM | HIGH | 🔴 CRITICAL | EXPLAIN ANALYZE on queries, pre-create indexes, pagination efficiency tests, load test (1000+ req/sec) |
| **R4** | Token expiry misconfiguration | MEDIUM | MEDIUM | 🟠 HIGH | Token policy documented (1hr access, 30d refresh), rotation enforced, unit tests for edge cases |
| **R5** | Data migration incomplete (schema version mismatch) | MEDIUM | HIGH | 🔴 CRITICAL | Zero-downtime migration script, dry run on staging, verify data consistency, prepared rollback |
| **R6** | Monitoring gaps, silent failures | MEDIUM | HIGH | 🔴 CRITICAL | Comprehensive metrics + alerts (Plan 2 section), dashboards, structured logging, alert on feature flag changes |
| **R7** | v2 load cascades v1 failures (shared DB/pool) | MEDIUM | MEDIUM | 🟠 HIGH | Separate connection pools (v1: 50, v2: 50), query timeouts, resource limits per pod, circuit breaker |
| **R8** | Client incompatibility on v2 upgrade | MEDIUM | MEDIUM | 🟠 HIGH | Backward-compatible v2 (accepts v1 payload), migration guide (published 4 weeks pre-launch), partner Phase 2 testing |
| **R9** | Response format mismatch (drift between v1/v2) | LOW-MEDIUM | MEDIUM | 🟠 HIGH | Contract tests from OpenAPI spec, response diff monitoring (mirror traffic), changelog |
| **R10** | Rollback fails, users stranded on v2 tokens | LOW | CRITICAL | 🔴 CRITICAL | Token compatibility layer (v1 validates v2 tokens), three-tiered rollback (instant/partial/nuclear), tested rollback drills |

**Mitigation Status**: All risks have concrete mitigations; testing is primary control (R1, R2, R3, R4, R5), monitoring is secondary (R6), architecture isolation is tertiary (R7, R10).

### 6.2 Failure Mode Analysis

#### FAILURE MODE: Auth Token Validation Bypass (R1)

**Definition**: Refresh token rotation contains bug; new token validation fails to check user permissions; unauthorized access results.

**Probability**: MEDIUM (authentication is complex)
**Impact**: CRITICAL (identity compromise)

**Symptoms**:
- Error rate on /v2/auth/refresh > 1% above baseline
- Failed auth rate on v2 endpoints > 0.5% above v1
- Support reports: "Wrong user data showing" or "Can access other users"

**Detection Queries**:
```sql
-- Check failed auth rate
SELECT
  api_version,
  COUNT(*) as failed_auths
FROM audit_log
WHERE action = 'login' AND error_code IS NOT NULL
  AND timestamp > NOW() - INTERVAL '5 minutes'
GROUP BY api_version;

-- Should show error rate similar between v1 and v2
-- If v2 >> v1: issue found
```

**Response SOP** (< 5 min):
1. **Immediate**: Set feature flag `v2_auth_enabled=false` (all v2 auth → v1)
2. **Verify**: Test v2 endpoints now routing to v1 auth
3. **Investigate**: Review token validation code, unit tests, recent commits
4. **Fix**: Implement hotfix, add test case for regression
5. **Re-enable**: After fix verified in staging, enable v2_auth with canary (5% traffic)

**Recovery**:
```bash
# Feature flag switch (instant, no deployment)
export APISERVER_V2_AUTH_ENABLED=false

# Verify v2 auth requests now use v1 path
curl -X POST https://api.example.com/v2/auth/refresh \
  -H "Authorization: Bearer $TOKEN"
# Expected: v1 auth handler processes request

# Issue new tokens to active sessions (if tokens already issued via v2)
# ... async job to re-issue to affected users
```

---

#### FAILURE MODE: Rate Limiter False Positives (R2)

**Definition**: Rate limit thresholds too low; legitimate users (mobile app, bulk operations) hit limits; cascade of 429 errors.

**Probability**: MEDIUM (threshold misconfiguration common)
**Impact**: HIGH (service unavailability for subset)

**Symptoms**:
- 429 response rate > 100/min (threshold misconfiguration)
- 429 responses from authenticated users (not just DDoS)
- Support queue flooded with "API not working" tickets
- Dashboard shows 429s concentrated on specific endpoints (login, list)

**Detection Queries**:
```sql
-- Check 429 rate by endpoint
SELECT
  endpoint,
  COUNT(*) as rejected_count
FROM audit_log
WHERE status_code = 429
  AND timestamp > NOW() - INTERVAL '5 minutes'
GROUP BY endpoint
ORDER BY rejected_count DESC;

-- Alert if any endpoint > 10 rejections/min
```

**Response SOP** (< 10 min):
1. **Identify culprit**: Which endpoint has high 429 rate?
2. **Adjust threshold**: Increase `RATE_LIMIT_ENDPOINT_X` (env var, no code change)
3. **Whitelist**: Temporarily whitelist affected users/IPs
4. **Notify support**: Tell them temporary mitigation in place
5. **Post-incident**: Analyze traffic patterns, adjust thresholds, publish bulk operation guide

**Recovery**:
```bash
# Example: /login endpoint too aggressive
export RATE_LIMIT_LOGIN=20  # (was 10)

# Whitelist high-volume user
export RATE_LIMIT_WHITELIST="user-123,user-456"

# Or: Disable rate limiting for v2 temporarily (fall back to v1 no limit)
export RATE_LIMITER_ENABLED=false
```

---

#### FAILURE MODE: Database Performance Degradation (R3)

**Definition**: Pagination queries use inefficient OFFSET; N+1 queries on profile endpoint; missing indexes; CPU spikes 95%+ causing cascading failures.

**Probability**: MEDIUM (common migration issue)
**Impact**: HIGH (all users affected)

**Symptoms**:
- CPU usage on DB spiking to 95%+
- Query p99 latency > 1 second
- Connection pool exhaustion (all 50 v2 connections in use)
- Request timeouts with "database connection refused"
- v1 requests start timing out (cascading failure)

**Detection Queries**:
```sql
-- Check slow queries
SELECT
  query,
  COUNT(*) as count,
  AVG(duration_ms) as avg_duration_ms,
  MAX(duration_ms) as max_duration_ms
FROM query_log
WHERE duration_ms > 100
  AND timestamp > NOW() - INTERVAL '5 minutes'
GROUP BY query
ORDER BY max_duration_ms DESC
LIMIT 10;

-- If pagination queries showing: SELECT * FROM users WHERE id > ... LIMIT 21 OFFSET 20000
-- That's the problem (OFFSET requires scanning 20000 rows)
```

**Response SOP** (< 5 min):
1. **Trigger circuit breaker**: Disable v2 routing (bypass to v1)
2. **Kill slow queries**: KILL QUERY on MySQL, pg_terminate_backend on Postgres
3. **Check indexes**: Verify pagination indexes exist
4. **Add missing indexes** (if needed): CREATE INDEX idx_pagination
5. **Verify**: Restart query, confirm < 100ms p99
6. **Re-enable v2**: With lighter traffic (5%), monitor recovery

**Recovery**:
```bash
# Immediate: kill slow queries
KILL QUERY <pid>;  # MySQL

# Add index if missing
CREATE INDEX idx_users_id_pagination ON users(id DESC);

# Re-enable v2 at reduced traffic
export TRAFFIC_SHIFT_V2=0.05  # 5%

# Monitor
SELECT p99_latency FROM metrics WHERE timestamp > NOW() - INTERVAL '1 minute';
```

---

#### FAILURE MODE: Rate Limiter Redis Connection Lost (R6 variant)

**Definition**: Redis unavailable; rate limiter can't function; must fail-open or fail-closed.

**Symptoms**:
- Redis connection timeout errors in logs
- X-RateLimit headers missing from responses
- All requests either passing (fail-open) or all blocking (fail-closed)

**Detection**:
```sql
SELECT error_code, COUNT(*) FROM audit_log
WHERE timestamp > NOW() - INTERVAL '5 minutes'
  AND error_code LIKE 'REDIS%'
GROUP BY error_code;
```

**Response SOP** (< 2 min):
1. **Check Redis health**: Redis status, connection pool, memory usage
2. **Decide**: Fail-open (allow requests, log) or fail-closed (reject with 503)?
   - **Fail-open**: Accept security risk, maintain availability
   - **Fail-closed**: Maintenance mode, high availability impact
3. **Set circuit breaker**: If Redis unavailable > 30s, failover to in-memory limiter (per-server only, less accurate)
4. **Notify**: Status page, ops team

**Recovery**:
```bash
# Failover to in-memory rate limiter
export RATE_LIMITER_MODE=in_memory

# This is less accurate (per-server only) but better than total outage
# After Redis recovery, switch back
export RATE_LIMITER_MODE=redis
```

---

### 6.3 Monitoring & Observability (Operational Readiness)

**Core Metrics** (instrumented in all endpoints):

```yaml
Requests:
  http_requests_total:
    - labels: [api_version (v1/v2), endpoint, status_code, method]
  http_request_duration_seconds:
    - labels: [api_version, endpoint]
    - percentiles: [p50, p95, p99]

Authentication:
  auth_events_total:
    - labels: [event_type (LOGIN, LOGIN_FAILED, TOKEN_REFRESH, LOGOUT), api_version]
  failed_auth_total:
    - labels: [error_code, api_version]

Rate Limiting:
  rate_limit_requests_accepted:
    - labels: [endpoint, user_id]
  rate_limit_requests_rejected:
    - labels: [endpoint]
  rate_limit_reset_timestamp:
    - labels: [endpoint]

Database:
  db_query_duration_ms:
    - labels: [query_type (pagination, auth, update)]
    - percentiles: [p50, p95, p99]
  db_connection_pool_usage:
    - labels: [pool (v1, v2)]
    - range: [0, 100] percent

Feature Flags:
  feature_flag_state:
    - labels: [flag_name (v2_enabled, v2_rate_limiting_hard)]
    - value: true/false
  feature_flag_state_changes:
    - labels: [flag_name, previous_state, new_state]
```

**Alerting Rules**:

```yaml
Critical (PagerDuty page):
  - error_rate_5xx > 1% for 5 min
  - auth_failure_rate > 0.5% for 5 min
  - db_connection_pool_usage > 90% for 2 min
  - request_timeout_rate > 5% for 5 min

High (Slack #api-alerts):
  - error_rate_4xx > 5% for 10 min
  - rate_limit_rejections > 100/min for 5 min
  - db_query_p99_latency > 100ms for 10 min
  - v2_error_rate > 1.5x v1 for 10 min

Medium (Slack #api-monitor):
  - feature_flag_state_change (audit trail)
  - redis_latency_p99 > 50ms for 10 min
```

**Dashboards**:

1. **Main Dashboard** (on-call glance):
   - Error rate: v1 vs v2 (side-by-side)
   - Request latency p99 by endpoint
   - Rate limiting rejections/min
   - Feature flag states
   - Database health (connection pool %, query latency)

2. **Authentication Deep Dive**:
   - Login success rate (target > 99.5%)
   - Token refresh success rate (target > 99%)
   - Failed auth breakdown (by error code)
   - Token validation latency p99

3. **Rate Limiting Dashboard**:
   - Rejections per minute (total, by endpoint, by client_id)
   - Top clients by request volume
   - Burst patterns (spike detection)

---

### 6.4 Incident Response Procedure

**Timeline**:
```
T+0 min:   Alert fires → on-call paged
T+2 min:   Engineer acknowledges → opens incident in Slack
T+3 min:   Incident Commander assigned → war room opened
T+5 min:   Root cause identified from dashboard
T+10 min:  Mitigation applied (flag flip, hotfix, rollback)
T+15 min:  Service verified recovered
T+30 min:  Post-mortem created, action items assigned
T+48 hrs:  Post-mortem completed, fixes deployed
```

**Incident Commander Checklist**:
- [ ] What's the user impact? (% affected, service degradation level)
- [ ] What's the error rate increase? (baseline vs current)
- [ ] Which endpoint(s)? (or all?)
- [ ] Is v1, v2, or both impacted?
- [ ] Root cause category? (auth, rate limit, database, deployment, etc.)
- [ ] Quickest mitigation? (flag flip < code deploy < rollback)
- [ ] Who to notify? (CTO, support, customers)

**Example: Rate Limiter False Positive Incident**

```markdown
## Incident Report: 429 Error Spike on /v2/users/login

### Timeline
- 14:30 UTC: Alert fires (429_rate > 100/min on login)
- 14:32 UTC: Engineer acknowledges, checks dashboard
- 14:33 UTC: Root cause identified: login rate limit threshold too low (10/15min)
- 14:35 UTC: Increase threshold to 20/15min (env var change, instant)
- 14:36 UTC: 429 rate drops to normal
- 14:45 UTC: Post-mortem created

### Action Items
1. [URGENT] Analyze traffic during incident (why spike?)
2. [URGENT] Adjust rate limit thresholds based on actual traffic analysis
3. [FOLLOW-UP] Publish "bulk operations guide" to clients
4. [FOLLOW-UP] Add alerting rule: 429_rate anomaly detection (not just threshold)

### Root Cause
Mobile app released new version with automatic retry (10 retries/sec on error),
causing burst traffic that exceeded low login threshold. Threshold was test value,
not production value.

### Prevention
- [ ] Use realistic production traffic for threshold tuning
- [ ] Don't deploy test values to production
- [ ] Add anomaly detection (traffic spikes) not just threshold alerts
```

---

### 6.5 Rollback Strategy (Three Tiers)

#### Tier 1: Instant Rollback (< 1 second)

**Scenario**: v2 bug detected, low impact, decision within 1 hour

**Procedure**:
```bash
# 1. Set feature flag (instant, no deployment needed)
export APISERVER_V2_ENABLED=false

# 2. Verify v1 traffic restored (all v2 requests now use v1 handler)
curl https://api.example.com/v2/users/123
# Response: 200 OK (via v1 handler internally)

# 3. Monitor error rate (should drop to baseline within 5 minutes)
# Dashboard: error_rate_5xx should decrease

# 4. Investigate v2 logs
grep -i "error\|exception" logs/v2-*.log | head -50

# 5. Option A: Fix in place + redeploy
git checkout -b v2-hotfix
# ... implement fix, test locally
npm run test:unit  # Verify fix
git push
# Deploy normally through CI/CD

# 6. Option B: Stay on v1 longer
# (No further action, announce v2 delayed)
```

**Downtime**: 0 seconds (traffic seamlessly routes to v1)
**Data loss**: None (v2 data abandoned, non-critical)

#### Tier 2: Partial Rollback (Affected Users Only)

**Scenario**: v2 breaks specific partner integrations, decision within 2 hours

**Procedure**:
```bash
# 1. Identify affected partners
grep "partner_id=\|error_code=" logs/v2-*.log | cut -d= -f2 | sort | uniq -c

# Example output:
# 45 partner_a
# 38 partner_c
# 1 partner_b (normal)

# 2. Whitelist partners back to v1
export PARTNER_V2_WHITELIST="partner_b"
# (All others: partner_a, partner_c, etc., automatically route to v1)

# 3. Notify affected partners
# "We're moving you back to v1 temporarily due to compatibility issue.
#  Will resume v2 when fixed. ETA: 4 hours."

# 4. Fix v2 issue (high priority)
# - Test partner's exact workflow in staging
# - Test 10x traffic volume
# - Deploy hotfix

# 5. Redeploy v2 with fix
git hotfix-cherry-pick <commit>
npm run build
npm run test:integration  # Verify
# ... deploy

# 6. Gradually shift partners back (5% per 10 min)
for i in {1..20}; do
  export PARTNER_V2_RATIO=$((i * 5))  # 5%, 10%, 15%, ... 100%
  sleep 10m
  # Check error rate on dashboard
  if [ error_rate > 1% ]; then
    echo "Rollback during shift-back"
    export PARTNER_V2_RATIO=0
    break
  fi
done
```

**Downtime**: < 5 minutes (only for affected partners)
**Data loss**: None (v2 data kept, some users re-login to v1 temporarily)

#### Tier 3: Full Rollback (Nuclear Option)

**Scenario**: v2 data corruption or critical auth bypass, decision within 30 min

**Procedure**:
```bash
# 1. Stop the bleeding (immediate)
kubectl rollout undo deployment/api-server
# Revert to previous v1-only deployment
# Expected downtime: 2–3 minutes (pod restart)

# 2. Monitor pod startup
watch kubectl get pods -l app=api-server
# Wait for old pods to terminate, new pods (v1) to start

# 3. Verify v1 operational
curl https://api.example.com/users/123
# Expected: 200 OK (v1 response)

# 4. If data corruption suspected: restore from backup
# Point-in-time recovery
kubectl exec -it postgres-0 -- bash
pg_restore -d userdb backup-2026-03-18-001000.backup
# Expected downtime: 15–30 minutes (if DB restore needed)

# 5. Notify users
# "API experienced incident 12:30–13:00 UTC. If you logged in during
#  that window, your session may be invalid (re-login required)."

# 6. Post-mortem
# - Code review v2 changes that caused issue
# - Improve test coverage
# - Delay v2 launch by 1 week
# - Additional security audit
```

**Downtime**: 15–30 minutes (if backup restore needed)
**Data loss**: Users logged in during outage window forced to re-login

**Validation Checklist** (after any rollback):
- [ ] Feature flag state logged and audited
- [ ] Error rate returned to baseline (< 0.5% above normal)
- [ ] Database connection pool stable (< 70% utilization)
- [ ] Token refresh latency < 200ms p99
- [ ] No degraded errors in logs
- [ ] Support team notified
- [ ] Timeline for next v2 attempt defined
- [ ] Post-mortem scheduled (if rollback due to bug)

---

## 7. Backward Compatibility Strategy

### 7.1 Immutable v1 Endpoints

**Guarantee**: v1 API never changes from day 1 through month 6+

**v1 Endpoints** (all unchanged):
```
POST /users/register          → 201 Created
POST /users/login             → 200 OK (returns token)
GET /users/{id}               → 200 OK
PUT /users/{id}               → 200 OK
DELETE /users/{id}            → 204 No Content
GET /users                    → 200 OK (all users, no pagination)
```

**v1 Response Format** (unchanged):
```json
{
  "id": "123",
  "email": "user@example.com",
  "name": "John Doe"
  // v2 wrapper NOT present
  // rate limit headers NOT present
}
```

**v1 Error Format** (unchanged):
```json
{
  "error": "Invalid credentials",
  "code": "AUTH_001"
}
```

### 7.2 Deprecation Notice (Headers only, no breaking changes)

**v1 responses include deprecation metadata** (non-breaking):

```http
HTTP/1.1 200 OK
Deprecation: true
Sunset: Sun, 18 Jun 2026 00:00:00 GMT
Link: <https://api.example.com/docs/v2>; rel="successor-version"
X-API-Warn: "v1 API is deprecated as of 2026-03-18. Please migrate to /v2. See https://docs.api.com/migration"
Content-Type: application/json

{ "id": "123", "email": "user@example.com", "name": "John" }
```

**Timeline**:
- Month 0–3: Deprecation warnings in headers
- Month 4: v1 endpoints return 410 Gone for write operations (POST, PUT, DELETE)
- Month 6: v1 endpoints removed entirely

### 7.3 Database Backward Compatibility

**Single Schema, Dual Access**:

```sql
-- Original columns (v1 queries still work)
SELECT id, email, name, created_at, updated_at FROM users WHERE id = 123;
-- v1 handler uses this exact query

-- v2 adds columns (nullable initially)
ALTER TABLE users ADD COLUMN refresh_token_family UUID;
ALTER TABLE users ADD COLUMN last_login_at TIMESTAMP;

-- v1 queries still work (new columns ignored)
-- v2 queries use new columns

-- Backfill new columns (week 2)
UPDATE users SET refresh_token_family = gen_random_uuid();

-- Verify
SELECT COUNT(*) FROM users WHERE refresh_token_family IS NULL;
-- Result: 0 (all filled)
```

**No Duplication**: v1 and v2 read/write same database, same users table.

### 7.4 Token Compatibility Layer

**v1 tokens work with v2 endpoints**:

```typescript
// v1 token: simple JWT with user_id
const v1Token = jwt.sign({ user_id: '123' }, secret);

// v2 endpoint validation
function validateToken(token) {
  const decoded = jwt.verify(token, secret);
  if (decoded.user_id) {
    // v1 or v2 token
    return { user_id: decoded.user_id, version: 'v1' };
  }
  // ... check v2 token format
}
```

**No Re-authentication Required**: Existing v1 tokens valid for v2 endpoints.

### 7.5 Testing Backward Compatibility

**For each v1 endpoint**:

```typescript
describe('GET /users/:id (v1 backward compat)', () => {
  test('returns v1 schema', async () => {
    const res = await request(app).get('/users/123');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      id: expect.any(String),
      email: expect.any(String),
      name: expect.any(String)
      // NO pagination
      // NO metadata wrapper
    });
    // NO v2 headers
    expect(res.headers['x-ratelimit-limit']).toBeUndefined();
  });

  test('v2 endpoint returns v2 schema', async () => {
    const res = await request(app).get('/v2/users/123');
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('data');
    expect(res.body).toHaveProperty('pagination');
    expect(res.headers['x-ratelimit-limit']).toBeDefined();
  });

  test('both endpoints read same data', async () => {
    const v1 = await request(app).get('/users/123');
    const v2 = await request(app).get('/v2/users/123');
    // Adjust for response shape difference
    expect(v1.body.id).toBe(v2.body.data.id);
    expect(v1.body.email).toBe(v2.body.data.email);
  });
});
```

---

## 8. Communication & Stakeholder Alignment

### 8.1 Communication Timeline

**Week 1 (Internal Announcement)**
- Email to team: "v2 API launching in 4 weeks"
- Outline: benefits, timeline, migration path
- Training: support team on v2 endpoints

**Week 3 (Partner Notification)**
- Email to partners: "v2 API available for opt-in testing"
- Provide test credentials, sandbox environment
- Announce office hours (Tuesdays, Q&A with engineering)

**Week 6 (Public Announcement, 1 week before Phase 3)**
- Blog post: "Introducing API v2" (features, benefits, timeline)
- Email to all users: Direct v2 announcement
- In-app banner: "Upgrade to v2 API for better performance"
- Publish migration guide (v1 → v2 code examples)

**Week 8 (Adoption Push)**
- Weekly email: "v2 Adoption Status" (% of traffic, benefits realized)
- Webinar: Live demo, Q&A, code walkthrough
- Newsletter: "v2 Best Practices" (pagination, rate limit handling, error handling)

**Week 12 (Final Push before Deprecation)**
- Email (Week 12): "v1 API Deprecation in 1 month" (timeline, migration steps)
- Email (Week 14): "v1 Deprecated — Migrate Now" (2-week warning)
- Email (Week 16): "v1 Endpoints Shutting Down" (final 48-hour warning)
- Support: Dedicated phone support for final migration day

**Post-Sunset (Week 20+)**
- Blog post: "v2 Migration Complete" (lessons learned, metrics)
- Team retrospective (what went well, what to improve)

### 8.2 Documentation Structure

```
docs/
  ├─ migration-guide.md
  │  ├─ Step-by-step v1 → v2 upgrade
  │  ├─ Code diff examples (before/after)
  │  ├─ Pagination handling
  │  ├─ Rate limit retry logic
  │  └─ Common issues & troubleshooting
  ├─ api-v2-reference.md
  │  ├─ Pagination spec + examples
  │  ├─ Rate limiting spec + headers
  │  ├─ Error codes + recovery strategies
  │  └─ Token refresh flow
  ├─ deprecation-policy.md
  │  ├─ v1 sunset timeline
  │  ├─ Backward compatibility guarantee (months 1–3)
  │  └─ Support window
  └─ performance-guide.md
     ├─ Pagination best practices
     ├─ Retry strategy for 429 errors
     └─ Caching recommendations
```

---

## 9. Success Metrics & KPIs

### 9.1 Migration KPIs

| Metric | Target | Timeline | Owner |
|--------|--------|----------|-------|
| v2 traffic percentage | 90%+ | End of Month 2 | Product |
| v1 → v2 migration rate | >50% | End of Month 1 | Product |
| Error rate (v2 vs v1) | ≤0.1% difference | Week 4 | Engineering |
| API latency (v2 p99) | ≤105% of v1 | Week 4 | Engineering |
| Rate limiter accuracy | 99.99% | Week 2 | Engineering |
| v1 support tickets | <5/week | Month 2+ | Support |
| Rollback count | 0 (zero) | End of Month 3 | Engineering |
| Zero security incidents | 100% | End of Month 3 | Security |

### 9.2 Testing KPIs

| Metric | Target | Timing |
|--------|--------|--------|
| Unit test coverage | ≥90% line, ≥85% branch | Continuous (CI) |
| Integration test coverage | ≥80% endpoints | Continuous (CI) |
| Backward compat tests | 100% v1 endpoints | Continuous (CI) |
| Load test success rate | 100% (1000–5000 req/sec) | Per phase gate |
| Feature branch gate pass rate | 100% (no merges without tests) | Per PR |

### 9.3 Operational KPIs

| Metric | Target | Timing |
|--------|--------|--------|
| Incident response time | < 5 min to mitigation | Every incident |
| Rollback success rate | 100% (no failed rollbacks) | Per incident |
| Monitoring alert accuracy | >95% true positives | Weekly review |
| Mean time to resolution | < 30 min (p95) | Weekly review |

---

## 10. Phase-by-Phase Execution Summary

### Phase 1: Internal Testing (Week 1–2)

**Deliverables**:
- v2 code merged behind feature flag (disabled)
- 50 unit + integration tests passing
- OpenAPI specs for v1 (current state) + v2 (desired state)
- Load test passing: 1000 req/sec, p99 < 100ms
- Security audit complete, no auth bypasses

**Gate Criteria**:
- [ ] Coverage ≥85%
- [ ] All tests green
- [ ] Security audit approved
- [ ] Readiness sign-off from Tech Lead, DevOps, Security

---

### Phase 2: Partner Rollout (Week 3–6)

**Deliverables**:
- 5–10 partner integrations testing v2
- Error rate < 0.5% for 1 week
- Rate limiter working accurately (< 1% variance)
- 130 cumulative tests (unit + integration + contract)
- Partner feedback incorporated into v2

**Gate Criteria**:
- [ ] Partner error rate stable
- [ ] No authentication failures > baseline
- [ ] Support: zero critical escalations
- [ ] All metrics trending positive
- [ ] Decision: Proceed to Phase 3 OR extend Phase 2

---

### Phase 3: Public Rollout (Week 7–12)

**Deliverables**:
- v2 publicly available, GA
- 90%+ of traffic on v2 by week 12
- 180 total tests (unit + integration + contract + E2E)
- Stress test passing: 5000 req/sec for 15 minutes
- Migration guide published, webinars completed
- v1 deprecation timeline announced

**Gate Criteria**:
- [ ] All coverage metrics at targets
- [ ] 10 E2E workflows passing
- [ ] Stress test success
- [ ] No regression vs v1
- [ ] Security audit: no leaks
- [ ] Migration runbook approved

---

### Phase 4: Deprecation (Month 4–6)

**Activities**:
- Month 4: v1 returns 410 Gone for writes (POST, PUT, DELETE)
- Month 5: Final holdout outreach, free migration support
- Month 6: v1 endpoints removed, v1 code cleaned up

---

## 11. Appendices

### A. Pagination Trade-Off Decision Framework

| Scenario | Recommendation | Rationale |
|----------|---|---|
| Phase 1 (launch) | **Page-based** (page/limit) | Simpler to test, faster to implement, sufficient for typical use |
| Phase 2 (2+ weeks in, monitoring data available) | **Monitor performance**: If pagination queries on pages > 1000 show p99 > 100ms, plan cursor migration | Data-driven decision |
| Phase 2+ (if needed) | **Implement cursor-based** as optional parameter (take precedence over page) | O(1) scalability, zero duplicate/missing items |
| Long-term | **Deprecate page-based** (1 month notice) after majority on cursor | Simplified codebase, better performance |

---

### B. Risk Decision Matrix

| Risk | Prevention | Detection | Recovery | Acceptance |
|------|-----------|-----------|----------|------------|
| **R1: Auth bypass** | Security audit + code review | Unit tests 100%, integration tests 100%, canary monitoring | Feature flag disable v2 auth, hotfix | No tolerance — halt if detected |
| **R2: Rate limiter false positives** | Threshold testing with realistic traffic | Alert on 429 spike, detect burst patterns | Increase threshold, whitelist, re-train | Accept with thresholds, monitoring |
| **R3: DB performance** | Index strategy, load tests | Query p99 latency, connection pool %, slow query log | Kill slow queries, disable pagination, rollback v2 | Accept with fallback |
| **R4: Token misconfiguration** | Token policy doc, unit tests edge cases | Auth failure rate, token validation latency | Re-issue tokens, adjust expiry (env var) | Accept with testing |
| **R5: Data migration incomplete** | Dry run, verify consistency, prepared rollback script | Row count verification, NULL checks | Rollback schema, re-run migration | No tolerance — halt if detected |
| **R6: Monitoring gaps** | Comprehensive metrics + alerts, structured logging | Alert testing, feature flag audit trail | Manual investigation, logs review | Accept with redundant monitoring |
| **R7: Cascading v1 failure** | Separate connection pools, circuit breaker | Connection pool usage %, request timeouts | Disable v2, kill slow queries | Accept with isolation |
| **R8: Client incompatibility** | Backward-compatible v2, partner Phase 2 testing | Support ticket volume, error patterns | Migration guide, support escalation | Accept with communication plan |
| **R9: Response format drift** | Contract tests, response diff monitoring | OpenAPI validation, mirror traffic comparison | Identify differences, document | Accept with testing |
| **R10: Rollback fails** | Token compatibility layer, rollback drills | Rollback procedure tests | Three-tiered rollback, manual recovery | No tolerance — extensively tested |

---

### C. Feature Flag Reference

```yaml
# Feature flags (all boolean, runtime-configurable)
APISERVER_V2_ENABLED: true|false                    # Route /v2/* requests?
APISERVER_V2_AUTH_ENABLED: true|false               # Use v2 auth (token rotation)?
APISERVER_V2_RATE_LIMITING_HARD: true|false         # Enforce 429 responses (vs log-only)?
APISERVER_V2_PAGINATION_REQUIRED: true|false        # Require limit parameter?
APISERVER_V1_READONLY: true|false                   # v1 rejects writes?
APISERVER_V1_DEPRECATED: true|false                 # v1 returns 410 Gone?

# Runtime config (environment variables, no feature flag)
RATE_LIMIT_GLOBAL: 100 (per 15 min)
RATE_LIMIT_AUTHENTICATED: 100 (per 15 min)
RATE_LIMIT_ANONYMOUS: 20 (per 15 min)
RATE_LIMIT_LOGIN: 10 (per 15 min, brute force protection)
RATE_LIMIT_WHITELIST: "user-123,user-456" (comma-separated)

TOKEN_ACCESS_EXPIRY: 3600 (seconds, 1 hour)
TOKEN_REFRESH_EXPIRY: 2592000 (seconds, 30 days)

DB_CONNECTION_POOL_V1: 50
DB_CONNECTION_POOL_V2: 50
QUERY_TIMEOUT_V2: 10000 (milliseconds)

RATE_LIMITER_MODE: redis|in_memory (failover)
RATE_LIMITER_CIRCUIT_BREAKER_THRESHOLD: 30 (seconds, fallback threshold)
```

---

### D. Incident Runbook Templates

**Runbook: API Error Rate Spike**
```markdown
# Runbook: v2 API 5xx Error Spike

## Symptoms
- Error rate (5xx) > 1% for 5+ minutes
- Alert fired: "API_ERROR_RATE_HIGH"

## Triage (1st minute)
1. Dashboard: error_rate_5xx vs baseline
2. Feature flags: v2_enabled state?
3. Database status: connection pool < 90%?
4. Recent deployments: any v2 changes in last 15 min?
5. Traffic pattern: normal or spike?

## Mitigation (choose fastest)
### Option A: Disable v2 (if v2 error rate >> v1)
  export APISERVER_V2_ENABLED=false
  sleep 30s
  curl https://api.example.com/v1/users  # Verify v1 works

### Option B: Rollback v2 deployment (if flag didn't help)
  kubectl rollout undo deployment/api-server
  kubectl get pods -w  # Monitor restart

### Option C: Fix query (if database issue)
  SHOW PROCESSLIST;  # MySQL identify slow queries
  KILL QUERY <pid>;  # Kill slow query
  # Monitor for improvement

## Recovery
1. Once error rate < 0.5%: declare incident resolved
2. Investigate root cause from logs
3. Post-mortem within 24 hours
```

---

### E. Deployment Checklist (Pre-Phase)

**Pre-Phase 2 Deployment Checklist**:
```markdown
## Code
- [ ] Code review completed (all reviewers approved)
- [ ] All tests pass (unit, integration, contract)
- [ ] Load test passes (1000 req/sec, p99 < 100ms)
- [ ] Security audit completed (no auth bypasses)
- [ ] Database migrations tested on staging DB copy

## Infrastructure
- [ ] v2 Kubernetes deployment created
- [ ] v2 connection pool configured (50 connections)
- [ ] Redis configured for rate limiting
- [ ] v2 feature flags created (all false initially)
- [ ] Monitoring dashboards created
- [ ] Alerting rules deployed

## Documentation
- [ ] API documentation published (OpenAPI)
- [ ] Migration guide completed (code examples)
- [ ] Runbooks written (auth failures, rate limiting, rollback)
- [ ] Release notes drafted

## Communication
- [ ] Support team trained on v2 endpoints
- [ ] On-call engineer briefed
- [ ] Partner notification sent (for Phase 2)
- [ ] CTO/Product Manager informed (ready to launch)

## Sign-Off
- [ ] Engineering Lead: Code ready
- [ ] DevOps Lead: Infrastructure ready
- [ ] Security Lead: No security issues
- [ ] Product Manager: Features approved
- [ ] Support Lead: Team trained
```

---

## Conclusion

This merged plan provides **comprehensive guidance for a safe, testable, observable migration**:

**Architecture** (Plan 1): Detailed API Gateway, middleware stacks, rate limiting, pagination system, data flows, database strategy, integration points.

**Risk Management** (Plan 2): 10 failure modes with detection, response SOP, incident procedures, three-tiered rollback, comprehensive monitoring, alerting.

**Testing** (Plan 3): Test pyramid (65/25/10), coverage targets (≥90% line, ≥85% branch, 100% error paths), validation gates at every phase, phase-by-phase test breakdown, concrete code examples.

**Cross-cutting**:
- Backward compatibility immutable (v1 never changes)
- Deprecation via headers + notices (non-breaking)
- Pagination trade-off explicit with decision framework
- Communication timeline clear (4 windows)
- Success metrics quantified (KPIs)
- Contingency budget included (+2 weeks, +1 engineer)

**Critical Success Factors**:
1. Immutable v1 API → no surprises for clients
2. Monitored canary rollout → data-driven progression
3. Rate limiter as soft incentive (not enforcement) → adoption without breakage
4. Clear communication (emails, webinars, docs) → user alignment
5. Comprehensive testing (180+ tests) → confidence
6. Detailed incident procedures → operational readiness

**Go-Live Decision**: Only after Phase 3 Gate passes (zero regression, 90%+ traffic, stress test success, security audit, all stakeholders signed off).

---

**Document Version**: 1.0 (Merged from architecture, risk, testing plans — 2026-03-18)
**Owner**: Engineering Lead (Tech Design) + DevOps (Deployment) + QA (Testing)
**Next Review**: After Phase 1 (2026-03-26) or if Gate fails
