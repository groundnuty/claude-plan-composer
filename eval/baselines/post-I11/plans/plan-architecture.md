# Plan

## REST API v1→v2 Migration: User Management Service
**Transition Period**: 3 months | **Focus**: Backward compatibility with new capabilities

---

## 1. Executive Summary

Migrate user management service from REST API v1 to v2 while maintaining full backward compatibility during a 3-month transition. v2 introduces pagination, rate limiting, and standardized error responses as first-class features. Success metrics: zero breaking changes for v1 clients, 100% feature parity in v2, documented migration path.

---

## 2. Current State Analysis

### v1 API Surface
- **Endpoints**: User registration, login/authentication, profile CRUD, password reset
- **Response format**: Inconsistent error handling, flat JSON structures
- **Limitations**: No pagination (full dataset returns), no rate limiting, ad-hoc error codes
- **Authentication**: Token-based (bearer tokens), session management
- **Data model**: Monolithic user records without versioning

### v1 Architecture
```
Client
  ↓
API Router (Express/framework)
  ↓
Middleware Stack (Auth, Validation)
  ↓
Service Layer (Business logic)
  ↓
Data Access Layer (ORM/Query Builder)
  ↓
Database (PostgreSQL/MongoDB)
```

---

## 3. v2 Architecture Design

### 3.1 Versioning Strategy

**URL-Based Versioning** (primary):
- v1 endpoints: `/api/v1/users`, `/api/v1/auth/login`
- v2 endpoints: `/api/v2/users`, `/api/v2/auth/login`
- Each version independently routed and maintained
- No deprecated flags in v1; v1 remains stable and unchanged

**Rationale**:
- Clear separation of concerns
- Independent scaling/deployment
- Explicit contract per version
- Easier deprecation communication

### 3.2 Core Components

#### A. API Gateway & Router Layer
```
API Gateway
├── Version Detector (request → v1|v2 router)
├── V1 Router (legacy, immutable)
│   └── Routes to v1 handlers directly
├── V2 Router (new features)
│   └── Routes to v2 handlers + middleware
└── Request/Response Interceptors
    ├── Logging
    ├── Telemetry
    └── Error normalization
```

**Responsibilities**:
- Route requests based on `/v1` or `/v2` prefix
- Apply version-specific middleware stacks
- Transform responses to version-specific format
- Log version usage metrics for deprecation tracking

#### B. Middleware Stack (Version-Specific)

**V1 Middleware Stack** (unchanged):
```
Request → Auth Middleware → Validation → Business Logic → Response
```

**V2 Middleware Stack** (enhanced):
```
Request
  → Request ID (tracing)
  → Auth Middleware (enhanced)
  → Rate Limiter Middleware
  → Pagination Parser
  → Input Validation (v2 schema)
  → Business Logic
  → Response Formatter (v2 standard)
  → Error Handler (v2 format)
  → Response
```

#### C. Rate Limiting System

**Implementation**:
```
Rate Limiter Middleware (v2 only)
├── Token Bucket Algorithm (per user/API key)
├── Redis Backend (distributed state)
│   ├── Key: user_id:endpoint:minute
│   ├── Value: tokens_remaining
│   └── TTL: 60 seconds (sliding window)
├── Rate Limit Headers (response):
│   ├── X-RateLimit-Limit: 100
│   ├── X-RateLimit-Remaining: 95
│   ├── X-RateLimit-Reset: 1637712345
│   └── Retry-After: 12 (on 429)
└── Configuration (per endpoint):
    ├── Unauthenticated: 10 req/min
    ├── Authenticated: 100 req/min
    └── Admin: 500 req/min
```

**Data Flow**:
```
Request + User ID + Endpoint
  → Check Redis for token count
  → If tokens > 0: decrement & allow, else reject (429)
  → Response includes rate limit headers
  → Monitoring captures 429 rates per endpoint
```

#### D. Pagination System

**Strategy**: Cursor-based (preferred) with offset fallback for backward compatibility

**V2 Pagination Response**:
```json
{
  "data": [{ "id": "u1", "email": "user@example.com", ... }],
  "pagination": {
    "cursor": "eyJpZCI6IjEwMCJ9",
    "next_cursor": "eyJpZCI6IjEwMjAifQ==",
    "page_size": 20,
    "total_count": 542,
    "has_more": true
  }
}
```

**Parameters**:
```
GET /api/v2/users?page_size=20&cursor=...
GET /api/v2/users?page_size=20&offset=100  // alt: offset-based
```

**Implementation Layer**:
```
Pagination Parser Middleware
  ↓
Query Builder (apply LIMIT/OFFSET)
  ↓
Data Layer executes query
  ↓
Response Formatter (add pagination metadata)
  ↓
Client
```

#### E. Standardized Error Response System

**V1 Error Format** (existing, unchanged):
```json
{
  "error": "Invalid credentials",
  "code": "AUTH_001"
}
```

**V2 Error Format** (new):
```json
{
  "error": {
    "code": "USER_NOT_FOUND",
    "message": "User with ID 'abc123' does not exist",
    "status": 404,
    "details": {
      "field": "user_id",
      "value": "abc123"
    },
    "request_id": "req-789xyz",
    "documentation": "https://docs.api.com/errors/USER_NOT_FOUND",
    "timestamp": "2024-03-18T14:32:15Z"
  }
}
```

**Error Code Taxonomy** (v2):
```
Authentication errors: AUTH_*
  - AUTH_INVALID_TOKEN (401)
  - AUTH_TOKEN_EXPIRED (401)
  - AUTH_REQUIRED (401)

Validation errors: VALIDATION_*
  - VALIDATION_INVALID_EMAIL (400)
  - VALIDATION_REQUIRED_FIELD (400)

Resource errors: RESOURCE_*
  - RESOURCE_NOT_FOUND (404)
  - RESOURCE_ALREADY_EXISTS (409)

Rate limit errors: RATE_LIMIT_*
  - RATE_LIMIT_EXCEEDED (429)

Server errors: SERVER_*
  - SERVER_INTERNAL_ERROR (500)
  - SERVER_UNAVAILABLE (503)
```

**Middleware Handler**:
```
Error Handler Middleware (v2)
  ├── Catch all exceptions
  ├── Map error type → error code
  ├── Generate unique request_id
  ├── Format response to v2 schema
  ├── Log to error tracking (Sentry, etc.)
  └── Send to client with appropriate HTTP status
```

---

## 4. Data Flow Architecture

### 4.1 Request Processing Flow

```
┌─────────────────────────────────────────────────────────────────┐
│ CLIENT REQUEST (v1 or v2)                                       │
└────────────────────────┬────────────────────────────────────────┘
                         │
                         ▼
┌─────────────────────────────────────────────────────────────────┐
│ API GATEWAY (Version Detection)                                 │
│ ├─ Extract version from URL path                               │
│ ├─ Route to v1 handler OR v2 handler stack                    │
│ └─ Log API version usage metrics                               │
└────────────────────────┬────────────────────────────────────────┘
                         │
                    ┌────┴────┐
                    ▼         ▼
        ┌─────────────────┐  ┌──────────────────────┐
        │ V1 HANDLER      │  │ V2 HANDLER STACK     │
        │ (unchanged)     │  │ (with new features)  │
        │                 │  │                      │
        │ 1. Auth         │  │ 1. Request ID        │
        │ 2. Validation   │  │ 2. Auth              │
        │ 3. Business     │  │ 3. Rate Limiter      │
        │    Logic        │  │ 4. Pagination Parser │
        │ 4. Response     │  │ 5. Validation        │
        │    (v1 format)  │  │ 6. Business Logic    │
        │                 │  │ 7. Response Format   │
        │                 │  │ 8. Error Handler     │
        └────────┬────────┘  └──────────┬───────────┘
                 │                      │
                 └──────────┬───────────┘
                            ▼
                ┌─────────────────────────┐
                │ SERVICE LAYER           │
                │ (Shared business logic) │
                │                         │
                │ ├─ User Registration    │
                │ ├─ Authentication       │
                │ ├─ Profile Management   │
                │ └─ Password Reset       │
                └────────────┬────────────┘
                             │
                ┌────────────┴────────────┐
                ▼                         ▼
        ┌──────────────────┐     ┌─────────────────┐
        │ DATA ACCESS      │     │ CACHE LAYER     │
        │ (Abstraction)    │     │ (Redis)         │
        │                  │     │                 │
        │ ├─ ORM methods   │     │ ├─ User sessions│
        │ ├─ Query Builder │     │ ├─ Rate limits  │
        │ └─ Transactions  │     │ └─ Tokens       │
        └────────┬─────────┘     └────────┬────────┘
                 │                        │
                 └────────────┬───────────┘
                              ▼
                        ┌─────────────┐
                        │ DATABASE    │
                        │             │
                        │ ├─ Users    │
                        │ ├─ Sessions │
                        │ ├─ Tokens   │
                        │ └─ Audit    │
                        └─────────────┘
```

### 4.2 Example: User List with Pagination

```
GET /api/v2/users?page_size=20&cursor=abc123 (v2)
├─ Request ID middleware adds tracking
├─ Auth middleware validates token
├─ Rate limiter checks quota (Redis: user_id:GET_users:minute)
│  ├─ If exceeded: return 429 with Retry-After header
│  └─ If OK: decrement tokens, add rate limit headers to response
├─ Pagination parser:
│  ├─ Decode cursor → last_user_id = 100
│  ├─ Parse page_size = 20
│  └─ Build query: SELECT * FROM users WHERE id > 100 LIMIT 21
├─ Service layer executes:
│  ├─ Query returns 21 records (extra for has_more detection)
│  ├─ Build response pagination metadata
│  └─ Next cursor = encode(id of 20th record)
└─ Response formatter returns:
   {
     "data": [...20 users...],
     "pagination": {
       "cursor": "...",
       "next_cursor": "...",
       "page_size": 20,
       "has_more": true,
       "total_count": 542
     }
   }
   Headers: X-RateLimit-Limit: 100, X-RateLimit-Remaining: 99, X-RateLimit-Reset: ...
```

---

## 5. Integration Points

### 5.1 Client Library Integration

**Backward Compatibility Layer** (client-side):
```typescript
// Old client code (still works)
const user = await client.v1.users.get('user-123');

// New client code (uses v2)
const response = await client.v2.users.list({
  pageSize: 20,
  cursor: 'abc123'
});
const { data, pagination } = response;

// Automatic retry on 429
const backoffRetry = createExponentialBackoff(
  baseDelay: 1000,
  maxRetries: 3,
  jitterFactor: 0.1
);
await client.v2.users.list(options, { retry: backoffRetry });
```

**Client SDK Changes**:
- v1 method paths remain: `client.v1.*`
- v2 namespaced separately: `client.v2.*`
- Built-in rate limit handling (exponential backoff with jitter)
- Automatic pagination cursors handling

### 5.2 Third-Party Integrations

**Integration Point Matrix**:

| Integration | v1 Usage | Migration Path | Timeline |
|---|---|---|---|
| Webhook notifications | Used | Continue v1, optional v2 upgrade | Month 3 |
| OAuth providers | Compatible | No changes needed | N/A |
| Analytics tools | Events fired | Add v2 endpoint tracking | Week 2 |
| Monitoring/logging | Collecting logs | Update dashboards for v2 metrics | Week 1 |
| Load balancer | Routes traffic | Add v2 health checks | Week 1 |

**Webhook Evolution** (backward compatible):
```json
// v1 webhook (existing)
{
  "event": "user.created",
  "data": { "id": "...", "email": "..." }
}

// v2 webhook (same format, enhanced context)
{
  "event": "user.created",
  "data": { "id": "...", "email": "..." },
  "metadata": {
    "api_version": "v2",
    "request_id": "req-xyz",
    "timestamp": "2024-03-18T14:32:15Z"
  }
}
```

### 5.3 Monitoring & Observability Integration

**Instrumentation Points**:

```
┌──────────────────────────────────────────────────────────┐
│ OBSERVABILITY LAYER                                      │
├──────────────────────────────────────────────────────────┤
│                                                          │
│ Metrics (Prometheus):                                   │
│ ├─ api_requests_total (by version, endpoint, status)   │
│ ├─ api_request_duration_seconds (by version)           │
│ ├─ rate_limit_exceeded_total (by endpoint)             │
│ ├─ pagination_queries_total (cursor vs offset)         │
│ └─ version_migration_progress (v1 vs v2 % of traffic)  │
│                                                          │
│ Logs (Structured):                                      │
│ ├─ request_id (correlation across services)            │
│ ├─ api_version (v1 or v2)                              │
│ ├─ endpoint (normalized path)                          │
│ ├─ status_code (HTTP response code)                    │
│ ├─ response_time_ms (latency)                          │
│ ├─ rate_limit_remaining (for v2)                       │
│ └─ error_code (standardized v2 error code)             │
│                                                          │
│ Tracing (Jaeger/DataDog):                              │
│ ├─ Span: api_request                                   │
│ ├─ Tags: version, endpoint, user_id, status_code       │
│ ├─ Child spans: auth, rate_limit, db_query, cache      │
│ └─ Correlation with middleware execution               │
│                                                          │
│ Alerting:                                              │
│ ├─ Alert: error_rate_v2 > 5%                          │
│ ├─ Alert: 429_rate_trending_up                        │
│ ├─ Alert: v1_traffic > 20% (end of month 2)          │
│ └─ Alert: rate_limiter_redis_latency > 50ms          │
└──────────────────────────────────────────────────────────┘
```

---

## 6. Backward Compatibility Architecture

### 6.1 Parallel Operation Model

**Database Schema** (single schema, two interfaces):
```sql
-- Existing schema (unchanged for v1)
CREATE TABLE users (
  id BIGINT PRIMARY KEY,
  email VARCHAR(255) UNIQUE,
  password_hash VARCHAR(255),
  created_at TIMESTAMP,
  updated_at TIMESTAMP
  -- v2 adds nullable fields without altering v1 queries
);

-- v2-specific indexes (added without breaking v1)
CREATE INDEX idx_users_created_at ON users(created_at DESC);
CREATE INDEX idx_users_id_pagination ON users(id DESC);

-- Audit table (new, v2 tracks API version)
CREATE TABLE audit_log (
  id BIGINT PRIMARY KEY,
  user_id BIGINT,
  action VARCHAR(50),
  api_version VARCHAR(10),  -- tracks v1 vs v2 usage
  timestamp TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id)
);
```

**No Breaking Changes**:
- Existing columns untouched
- New columns are nullable or have defaults
- Indexes added independently
- Audit table doesn't affect v1 performance

### 6.2 Request/Response Contract Preservation

**V1 Response** (immutable):
```
GET /api/v1/users/123
→ {
    "id": "123",
    "email": "user@example.com",
    "profile": {
      "firstName": "John",
      "lastName": "Doe"
    }
  }
```

**V2 Response** (enhanced, different path):
```
GET /api/v2/users/123
→ {
    "data": {
      "id": "123",
      "email": "user@example.com",
      "profile": {
        "firstName": "John",
        "lastName": "Doe"
      },
      "created_at": "2023-01-15T10:30:00Z",
      "updated_at": "2024-03-18T14:32:15Z"
    },
    "metadata": {
      "request_id": "req-xyz",
      "api_version": "v2",
      "timestamp": "2024-03-18T14:32:15Z"
    }
  }
```

**Key Principle**: No client breaking changes. Clients choosing v1 get v1 behavior forever.

### 6.3 Authentication Token Compatibility

**Single Token Model** (works for both versions):
```
Bearer token (JWT)
├─ Payload contains: user_id, scopes, issued_at, expires_at
├─ V1 parser: validates token, extracts user_id
└─ V2 parser: validates token, extracts user_id + scopes for fine-grained access
```

**No Re-authentication Required**: Existing v1 tokens valid for v2 endpoints.

---

## 7. Migration Execution Plan

### Phase 1: Preparation (Week 1)
**Objectives**: Infrastructure ready, no API changes yet

- [ ] Set up Redis cluster for rate limiting (separate from cache)
- [ ] Deploy API gateway with version detection (feature-flagged off)
- [ ] Add request ID middleware globally (for tracing)
- [ ] Update monitoring dashboards (v1 vs v2 traffic split)
- [ ] Create error code taxonomy documentation
- [ ] Review database schema for v2 indexes

**Deliverables**: Infrastructure ready, v2 code merged behind feature flag

### Phase 2: v2 Soft Launch (Week 2-4)
**Objectives**: v2 available, gradual traffic migration, zero production impact

- [ ] Enable v2 router for internal testing (10% traffic)
- [ ] Deploy v2 middleware stack with feature flags
  - Rate limiting (log-only, don't block)
  - Pagination (optional param, default to full dataset)
  - Enhanced error formatting (log-only)
- [ ] Publish v2 API documentation + migration guide
- [ ] Release beta SDK (v2 client library)
- [ ] Run load testing: v1 vs v2 under same load
- [ ] Monitor: v2 error rates, latency, cache hit rates

**Success Criteria**:
- v2 latency ≤ 5% overhead vs v1
- Error rates identical to v1
- Zero production incidents attributed to v2

**Traffic Ramp**:
- Week 2: 5% v2 (internal + early adopters)
- Week 3: 15% v2 (beta testers)
- Week 4: 30% v2 (public beta announcement)

### Phase 3: Full v2 Availability (Week 5-8)
**Objectives**: v2 fully live, v1 deprecation notices, clients migrate

- [ ] Promote v2 to GA (general availability)
- [ ] Rate limiting enforcement enabled (start with generous limits)
- [ ] Add deprecation headers to v1 responses:
  ```
  Deprecation: true
  Sunset: Fri, 06 Jun 2024 23:59:59 GMT
  Link: <https://docs.api.com/migration>; rel="successor-version"
  ```
- [ ] Release SDKs for v2 (Node, Python, Go, Java, etc.)
- [ ] Monthly webinars: migration best practices
- [ ] Publish migration checklist for enterprise clients

**Traffic Ramp**:
- Week 5-6: 50% v2 (majority of new clients on v2)
- Week 7-8: 70% v2

### Phase 4: Transition Period (Week 9-12)
**Objectives**: Strong migration incentives, v1 deprecation path clear

- [ ] Adjust rate limits: v1 = 50 req/min, v2 = 500 req/min
  - Incentivizes migration without hard breaking
- [ ] v1 receives no new features (v2 only)
- [ ] Deprecation enforcement:
  - Month 1: Warnings in headers + logs
  - Month 2: Warnings + SDK warnings at runtime
  - Month 3 (end): Support-only, no more feature requests
- [ ] Monthly v1 traffic monitoring
  - Target: < 10% v1 by end of month 3

**Metrics Dashboard**:
```
v1 Traffic: [Graph showing decline from 100% to <10%]
v2 Features Used:
  - Pagination: 45% of list endpoints
  - Rate limit headers: 92% of clients parsing them
  - Error codes: 88% of integrations handling new format
v1 → v2 Error Patterns: Debugging guide for stranded v1 clients
```

### Phase 5: v1 Sunset (Month 4)
**Objectives**: v1 readonly, v2 standard

- [ ] v1 enters readonly mode (GET/HEAD only, no POST/PUT/DELETE)
- [ ] v1 returns 410 Gone for write operations with redirect to v2
- [ ] v1 remains online for 6 months (rollback window)
- [ ] Migrate remaining v1 clients during support window

---

## 8. Technical Considerations

### 8.1 Deployment Strategy

**Blue-Green Deployment** (per version):

```
Load Balancer
├─ Blue Canary (5%): v2 code + v1 code (testing)
├─ Green Stable (95%): current v1 (or split v1/v2 by traffic %)
└─ After metrics OK: swap canary/stable, new code = 100%
```

**Feature Flags** (for safe rollback):
```typescript
// In middleware
const useV2RateLimiter = featureFlags.isEnabled('v2.rate_limiter', {
  userId: req.user.id,
  rolloutPercentage: 30  // 30% of traffic
});

if (useV2RateLimiter) {
  // New rate limiter
} else {
  // Old behavior or pass-through
}
```

### 8.2 Rollback Plan

**Scope**: If v2 introduces bugs or performance degradation

1. **Immediate** (< 5 min):
   - Feature flag: disable v2 rate limiter → v2 becomes v1 without new features
   - Traffic reroute: 100% → blue (v1-only), 0% → green (v2)

2. **Short-term** (5-30 min):
   - Roll back v2 API code (git revert)
   - Redeploy v1 handlers
   - Drain in-flight v2 requests (graceful shutdown)

3. **Post-incident** (after rollback):
   - Root cause analysis: identify v2 issue
   - Fix + re-test in isolated environment
   - Canary redeploy at 1% (not 5%)

**RTO Target**: < 15 minutes to full v1 operation

### 8.3 Data Consistency

**Cross-Version Consistency** (single source of truth):

```
v1 Client → /api/v1/users/123
  ├─ Auth Layer (shared)
  ├─ Service Layer (shared)
  ├─ Data Access Layer (shared)
  └─ Database (shared)

v2 Client → /api/v2/users/123
  ├─ Auth Layer (shared)
  ├─ Rate Limiter (v2-only, Redis)
  ├─ Service Layer (shared)
  ├─ Data Access Layer (shared)
  └─ Database (shared)
```

**No data duplication**: same database, different query paths.

### 8.4 Rate Limiter Edge Cases

**Challenge**: Distributed rate limiter across multiple API servers

**Solution**: Redis-backed with clock skew tolerance
```
Rate Limiter Flow:
1. Client calls endpoint
2. Request hits any API server A
3. Server A checks Redis: user_token_quota:user_123:minute
4. If stale/missing: defaults to max tokens (fail-open)
5. Decrement token count in Redis
6. Return X-RateLimit-Remaining header
7. Client respects header and backs off

Failure mode (Redis down):
→ Fail-open: allow request, log incident
→ Circuit breaker: if Redis unavailable > 30s, bypass rate limiter temporarily
```

---

## 9. Testing Strategy

### 9.1 Test Categories

**Unit Tests** (v1 + v2 code paths):
```
test: v1 handlers execute unchanged
test: v2 pagination parser handles cursor decoding
test: rate limiter rejects when tokens exhausted
test: error formatter produces v2 schema
test: v1 error handler ignores v2 error enhancements
```

**Integration Tests** (cross-version):
```
test: v1 client + v2 database = data consistency
test: v1 token valid for v2 endpoint
test: v2 rate limiter doesn't affect v1 quota
test: pagination cursor valid for 24 hours then expires
```

**Load Tests** (performance regression):
```
test: v2 under 1000 req/sec ≤ 5ms p99 latency vs v1
test: v2 rate limiter Redis latency < 10ms p99
test: v2 pagination query time = O(1) with index
```

**Backward Compatibility Tests** (explicit v1 preservation):
```
test: v1 request format unchanged since day 1 (golden snapshot)
test: v1 response format matches v0 (if applicable)
test: v1 error codes not changed (mapping remains stable)
test: v1 authentication flow identical
```

### 9.2 Canary Testing

```
Deploy v2 to 5% of servers
├─ Run synthetic test suite every 5 minutes
├─ Monitor error rate (alert if > 1% difference from v1)
├─ Monitor latency (alert if p99 > 110% of v1)
├─ Monitor Redis/cache hit rates (alert if degraded)
└─ After 2 hours clean: expand to 20%, repeat, then GA
```

---

## 10. Communication & Documentation

### 10.1 Client Notification Timeline

**Week 1**: Announcement
- Blog post: "REST API v2 Launching"
- Email: v1 clients (explain benefits, no action needed yet)
- Documentation: v2 API reference + changelog

**Week 4**: Call to Action
- Email: migration guide + code examples
- Webinar: live demo + Q&A (recorded)
- SDK: release v2 version of all client libraries

**Week 8**: Gentle Pressure
- Email: "v1 deprecation starts Month 2"
- Dashboard: show v1 traffic % + time to migrate
- Support: prioritize v2 migration questions

**Week 12**: Sunset Notice
- Email: "v1 support ending on [DATE]"
- Dashboard: read-only mode warning
- Docs: final migration checklist

### 10.2 Documentation Artifacts

```
docs/
├─ MIGRATION.md
│  ├─ Step-by-step v1 → v2 upgrade
│  ├─ Code diff examples
│  └─ Troubleshooting common issues
├─ API_V2_REFERENCE.md
│  ├─ Pagination spec + examples
│  ├─ Rate limiting spec + headers
│  └─ Error codes + recovery strategies
├─ DEPRECATION_POLICY.md
│  ├─ v1 sunset timeline
│  ├─ Rollback guarantees
│  └─ Support window
└─ PERFORMANCE_GUIDE.md
   ├─ Pagination best practices
   ├─ Retry strategy for 429 errors
   └─ Caching recommendations for v2
```

---

## 11. Success Metrics & SLOs

### 11.1 Migration KPIs

| Metric | Target | Timeline |
|---|---|---|
| v2 traffic percentage | 90% | End of Month 2 |
| v1 → v2 migration rate | > 50% | End of Month 1 |
| Error rate (v2 vs v1) | ≤ 0.1% difference | Week 4 |
| API latency (v2) | ≤ 105% of v1 p99 | Week 4 |
| Rate limiter accuracy | 99.99% | Week 2 |
| v1 support tickets | < 5/week | Month 2+ |
| Rollback count | 0 (zero) | End of Month 3 |

### 11.2 Service Level Objectives

**V1 SLO** (unchanged):
- Availability: 99.95%
- Error rate: < 0.5%
- p99 latency: 500ms

**V2 SLO** (launch with high bar):
- Availability: 99.99% (better infra for v2)
- Error rate: < 0.1%
- p99 latency: 450ms (room for rate limiter overhead)

---

## 12. Risk Matrix & Mitigation

| Risk | Probability | Impact | Mitigation |
|---|---|---|---|
| Data inconsistency (v1 vs v2 read same record) | Low | Critical | Shared DB, no duplication; atomic transactions |
| Rate limiter false positives (blocks legit traffic) | Medium | High | Redis circuit breaker; fail-open; client backoff retry |
| v1 client confusion (deprecated notices) | Medium | Medium | Clear deprecation headers + email; webinars; docs |
| v2 performance lag (pagination overhead) | Low | High | Index strategy; cursor pre-compilation; load tests |
| Misconfigured clients (hitting 429 without retry) | Medium | Medium | SDK built-in retry; migration guide checklist |
| Redis failure (rate limiter offline) | Low | High | Fallback to in-memory limit per server; circuit breaker |
| Clock skew (multi-server rate limit) | Low | Medium | Leeway window (±5 sec); Redis server as time source |

---

## 13. Architecture Decisions Summary

| Decision | Rationale | Alternatives Rejected |
|---|---|---|
| URL-based versioning (/v1, /v2) | Explicit, cacheable, clear contracts | Header-based (ambiguous), parameter-based (fragile) |
| Redis for rate limiting | Distributed, atomic, low latency | In-memory (not distributed), DB (too slow) |
| Cursor-based pagination | O(1) regardless of offset, scalable | Offset-based (O(n) at large offsets) |
| Shared data access layer | Zero duplication, consistency guaranteed | Separate DALs per version (maintenance burden) |
| Feature flags for gradual rollout | Safe canary deployment, quick rollback | Big bang launch (risky) |
| Single error schema evolution | v1 immutable, v2 enhanced, no breaking | Breaking v1 (breaks clients) |

---

## 14. Conclusion

This migration architecture achieves **zero breaking changes for v1 clients** while introducing **modern API features in v2**. The 3-month transition period provides ample time for gradual adoption, with clear incentives (rate limit tiers) to encourage v2 migration without forced cutoffs. Infrastructure is designed for observability, rollback safety, and cross-version consistency.

**Critical Success Factors**:
1. Immutable v1 API (no changes, no surprises)
2. Monitored canary rollout (data-driven progression)
3. Rate limiter as soft migration incentive (not enforcement)
4. Clear communication (webinars, email, docs)
5. Comprehensive testing (load, backward compat, integration)

**Timeline**: Fully ready for v1 sunset by end of Month 3; v1 remains available in read-only mode for 6 months post-sunset.
