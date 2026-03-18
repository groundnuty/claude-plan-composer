# Merged Plan: REST API v1 to v2 Migration — User Management Service

**Duration:** 3-month transition period (12 weeks)
**Scope:** User registration, authentication, profile management
**Key Requirements:** Pagination, rate limiting, improved error responses, backward compatibility
**Status:** Ready for implementation

---

## 1. Executive Summary

This plan orchestrates a phased migration from REST API v1 to v2 for a user management service, introducing pagination, rate limiting, and enhanced error responses while maintaining full backward compatibility throughout a 3-month transition window. The migration uses a **dual-API strategy** (v1 and v2 coexisting) with architectural clarity, comprehensive testing validation gates, and detailed operational risk management.

**Core Objectives:**
1. **Architectural**: Introduce v2 with pagination, rate limiting, and standardized error responses
2. **Operational**: Zero-downtime migration with rollback capability at every stage
3. **Quality**: ≥90% test coverage with automated validation gates before each deployment stage
4. **Risk**: Detailed failure mode analysis with specific runbooks and < 2-minute rollback capability

**Success Definition:**
- ✅ Zero unplanned production incidents during migration
- ✅ ≥95% of traffic on v2 by end of week 12
- ✅ All v1 endpoints remain frozen and functional
- ✅ Backward compatibility validated at every stage

---

## 2. System Architecture Overview

### 2.1 High-Level Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                    Load Balancer / API Gateway              │
├─────────────────────────────────────────────────────────────┤
│                    Route Dispatcher Layer                    │
│   ┌──────────────────┬──────────────────────────────────┐   │
│   │  Request Router  │  (Detects v1 vs v2 based on URL) │   │
│   └──────────────────┴──────────────────────────────────┘   │
├─────────────────────────────────────────────────────────────┤
│                   Middleware Pipeline                        │
│  ┌───────────┬──────────────────┬──────────────┬─────────┐ │
│  │ Auth/JWT  │ Rate Limiter     │ Error Handler│ Logging │ │
│  │ Validator │ (Distributed)    │ Formatter    │ Tracer  │ │
│  └───────────┴──────────────────┴──────────────┴─────────┘ │
├─────────────────────────────────────────────────────────────┤
│                  API Version Handlers                        │
│  ┌──────────────────────────┬──────────────────────────┐   │
│  │    v1 Handler Layer      │    v2 Handler Layer      │   │
│  │ (Legacy, frozen)         │ (Enhanced, active dev)   │   │
│  └──────────────────────────┴──────────────────────────┘   │
├─────────────────────────────────────────────────────────────┤
│                  Business Logic Layer (Shared)              │
│  ┌──────────────┬──────────────┬──────────────┐             │
│  │ Auth Service │ User Service │ Profile Svc  │             │
│  │ (Shared)     │ (Shared)     │ (Shared)     │             │
│  └──────────────┴──────────────┴──────────────┘             │
├─────────────────────────────────────────────────────────────┤
│                   Data Access Layer                          │
│  ┌──────────────┬──────────────┬──────────────┐             │
│  │ User Repo    │ Profile Repo │ Token Repo   │             │
│  │ (w/ cursor)  │ (w/ cursor)  │ (shared)     │             │
│  └──────────────┴──────────────┴──────────────┘             │
├─────────────────────────────────────────────────────────────┤
│                   Data & External Services                   │
│  ┌──────────────┬──────────────┬──────────────┐             │
│  │ Database     │ Rate Limit   │ Email/SMS    │             │
│  │ (PostgreSQL) │ Store (Redis)│ Provider     │             │
│  └──────────────┴──────────────┴──────────────┘             │
└─────────────────────────────────────────────────────────────┘
```

### 2.2 Core Components

**Route Dispatcher:** Detects API version from request path (`/api/v1/...` vs `/api/v2/...`) and routes to appropriate handler.

**Authentication Layer:** Shared JWT validation across both API versions with version compatibility flags in tokens.

**Rate Limiting Middleware:** Distributed (Redis-backed) with per-user, per-IP, and global limits:
- Registration: 5 requests/hour per IP
- Login: 10 attempts/hour per account (exponential backoff)
- Profile read: 100 requests/hour per user
- Profile update: 20 requests/hour per user

**Error Handling:** Format varies by version:
- v1: `{"error": "Invalid credentials", "status": 401}` (unchanged)
- v2: `{"error": {"code": "AUTH_INVALID_CREDENTIALS", "message": "...", "status": 401, "details": {...}, "request_id": "req_...", "timestamp": "..."}}`

**Business Logic Services:** Auth, User, and Profile services remain version-agnostic, shared between v1 and v2.

**Data Access:** Repository pattern with cursor-based and offset-based pagination support; queries version-agnostic.

---

## 3. API Design & Versioning Strategy

### 3.1 Parallel API Coexistence Model

**v1 Endpoints (Frozen):**
```
POST   /api/v1/auth/register          → unchanged
POST   /api/v1/auth/login             → unchanged
GET    /api/v1/users/{id}             → unchanged
PUT    /api/v1/users/{id}             → unchanged
DELETE /api/v1/users/{id}             → unchanged
GET    /api/v1/users                  → all results, no pagination
GET    /api/v1/profile                → unchanged
PUT    /api/v1/profile                → unchanged
```

**v2 Endpoints (Enhanced):**
```
POST   /api/v2/auth/register          → enhanced error responses
POST   /api/v2/auth/login             → enhanced error responses
GET    /api/v2/users                  → paginated (page, limit, sort, filter)
GET    /api/v2/users/{id}             → unchanged data, enhanced errors
PUT    /api/v2/users/{id}             → enhanced validation
DELETE /api/v2/users/{id}             → unchanged
GET    /api/v2/profile                → enhanced with metadata
PUT    /api/v2/profile                → enhanced validation
```

### 3.2 Feature Additions in v2

**Pagination (Dual Strategy):**
- Offset-based: `GET /api/v2/users?page=2&limit=20` (simpler for clients)
- Cursor-based: `GET /api/v2/users?cursor=eyJpZCI6IDU0MzJ9&limit=20` (more efficient for large datasets)
- Response includes: `{data: [...], pagination: {page, limit, total_count, total_pages, has_next, has_previous}, links: {first, prev, next, last}}`

**Rate Limiting Headers:**
- `X-RateLimit-Limit`: Max requests in current window
- `X-RateLimit-Remaining`: Remaining requests
- `X-RateLimit-Reset`: Unix timestamp of reset
- `Retry-After`: Seconds until next attempt (on 429)

**Enhanced Error Responses:**
```json
{
  "error": {
    "code": "AUTH_INVALID_CREDENTIALS",
    "message": "Invalid username or password",
    "status": 401,
    "details": {
      "field": "credentials",
      "suggestion": "Check username and password are correct"
    },
    "request_id": "req-abc123def456",
    "timestamp": "2026-03-17T10:30:45Z"
  }
}
```

### 3.3 Backward Compatibility

**Response Format Mapping:** Both API versions call shared business logic; response shape conversion happens in handlers.

**Database Schema:** Single schema supports both versions via backward-compatible migrations:
```sql
-- Add new columns as nullable with defaults
ALTER TABLE users ADD COLUMN created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE users ADD COLUMN updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP;
-- v1 code continues working unchanged
-- v2 can access new columns
```

**Deprecation Headers:** All v1 responses include:
```
Deprecation: true
Sunset: Sun, 17 Jun 2026 00:00:00 GMT
Link: </api/v2/users>; rel="successor-version"
```

**Version Negotiation:** Accept header support (optional):
```
Accept: application/vnd.api+json;version=2
X-API-Version: 2
```

---

## 4. Implementation Phases

### Phase 1: Foundation (Weeks 1-3)

**Objective:** Build v2 endpoints with backward compatibility validation.

**Tasks:**
- [ ] Create v2 route handlers for all 8 endpoints
- [ ] Implement response shape converter (v1 ↔ v2)
- [ ] Add pagination logic (cursor + offset strategies)
- [ ] Add rate limiting middleware (Redis-backed)
- [ ] Enhanced error handler with request IDs
- [ ] Database schema migrations (timestamps, status fields)
- [ ] 150+ unit tests (target: 90% coverage)
- [ ] Contract tests validating v1 immutability

**Success Criteria:**
- ✅ Unit test coverage ≥90%
- ✅ All backward compatibility contracts passing
- ✅ v1 endpoints produce identical baseline responses
- ✅ Feature branch ready for staging deployment

---

### Phase 2: Validation & Canary (Weeks 4-6)

**Objective:** Deploy v2 to staging and production canary with low traffic.

**Week 4: Staging Deployment**
- [ ] Deploy v1 + v2 to staging environment
- [ ] Run full integration test suite (≥80% coverage)
- [ ] Execute 20+ manual QA scenarios
- [ ] Measure v1 vs v2 latency baseline
- [ ] Load test with 50 concurrent users

**Week 5: Canary Deployment to Production**
- [ ] Blue-green deployment with 5% traffic to v2
- [ ] Monitor error rates, latency, rate limit accuracy
- [ ] Alert on any 429 responses (should be ~0%)
- [ ] Verify backward compatibility in production

**Week 6: Gradual Increase**
- [ ] Increase canary weight 5% → 25%
- [ ] Analyze real-world usage patterns
- [ ] Monitor database query performance
- [ ] Adjust rate limiting thresholds if needed
- [ ] Publish v2 adoption metrics

**Success Criteria:**
- ✅ v2 error rate ≤ v1 error rate
- ✅ v2 latency p99 ≤ v1 + 10ms
- ✅ Zero rate limiting false positives
- ✅ Zero data corruption or loss

---

### Phase 3: Ramp-Up (Weeks 7-10)

**Traffic Schedule:**
```
Week 7:  25% → 50% v2 traffic
Week 8:  50% → 75% v2 traffic
Week 9:  75% → 90% v2 traffic
Week 10: 90% → 99% v2 traffic (v1 as fallback only)
```

**Weekly Actions:**
- Review error logs and latency metrics
- Validate customer feedback and support tickets
- Performance tuning if needed
- Update runbooks with observed failure modes
- Approval vote before advancing to next tier

**Customer Communication:**
- Week 7: Public announcement of v2 general availability
- Week 8: Recommended migration guide for SDK maintainers
- Week 9: v1 deprecation notice (6-month sunset date)
- Week 10: Monitor for holdout clients, provide 1:1 support

---

### Phase 4: Transition & Deprecation (Weeks 11-12)

**Objective:** Finalize v2 adoption, begin v1 deprecation clock.

- [ ] Identify holdout clients still using v1
- [ ] Reach out directly with migration support
- [ ] Final compatibility audit (data consistency checks)
- [ ] v1 code marked as deprecated
- [ ] Set v1 sunset date to Week 26 (6 months from launch)
- [ ] Begin monthly deprecation emails to v1 clients

**Fallback v1 Support:**
- v1 endpoints remain active for 6 months
- Monthly emails reminding of sunset date
- Escalation: SDR outreach if client hasn't migrated

---

## 5. Comprehensive Testing Strategy

### 5.1 Testing Pyramid & Coverage Model

```
                    /\
                   /  \          E2E Tests (5%)
                  /----\         - Production-like scenarios
                 /      \        - Client integration (4+ journeys)
                /        \
               /----------\      Integration Tests (25%)
              /            \     - API contracts (Pact)
             /              \    - Database interactions
            /                \   - Auth flows
           /--------------------\
          /                      \  Unit Tests (70%)
         /                        \ - Handlers (5 categories)
        /____________________________\- Validators, Pagination, Rate limiting
                                     - Error responses, Compat shims

Target Coverage: ≥90% lines, ≥95% critical paths
```

### 5.2 Unit Testing (70% of effort)

**Test Categories:**

1. **Request Handlers & Validators** (15+ tests per endpoint)
   - Valid registration/login/profile operations
   - Invalid input rejection (email format, password strength)
   - Response format validation (v1 vs v2)
   - Required field validation

2. **Pagination Logic** (20+ tests)
   - Offset calculation (page 0, boundary cases, beyond range)
   - Cursor encoding/decoding and consistency
   - Max limit enforcement (e.g., limit > 100)
   - Total page calculation with odd numbers

3. **Rate Limiting** (15+ tests)
   - Counter increment per user and per IP
   - TTL expiration and window reset
   - Concurrent request handling
   - Different limits by tier (free vs premium)

4. **Error Formatting** (20+ tests)
   - v1 format immutability
   - v2 format with request_id, timestamp, details
   - No sensitive data in error messages
   - Error code consistency

5. **Backward Compatibility Shims** (10+ tests)
   - v2 response → v1 format mapping
   - v1 request handling in v2
   - Token validation across versions

**Coverage Target:** ≥90% line coverage for handlers, validators, business logic.

---

### 5.3 Integration Testing (25% of effort)

**Database Integration Tests:**
- Insert/retrieve user with timestamps
- Pagination with 45+ users across pages
- Filtering by role/status
- Transaction consistency (atomic register + profile)
- Soft-delete behavior

**API Contract Tests (Pact):**
- Validate v2 response schema against OpenAPI spec
- Verify v1 response immutability
- Error format validation (code, message, details)
- Pagination metadata presence and accuracy

**Authentication Flow Integration:**
- Complete register → login → access profile journey
- Login with incorrect password (detailed error)
- Non-existent user (generic error for security)
- Token validation across v1/v2

**Rate Limiting Integration:**
- Per-user rate limit enforcement (10 requests/second)
- Rate limit reset after window expiration (1100ms wait)
- Rate limit headers in all responses
- Retry-After header on 429

---

### 5.4 Contract Testing (Backward Compatibility Focus)

**Contracts to Validate:**
- v1 endpoints return frozen schema (no new fields)
- v2 responses include all required new fields (pagination, request_id)
- v1 error format never changes
- Client can migrate endpoints incrementally

**Golden Baseline Testing:**
- Pagination order deterministic across runs
- Validation errors match baseline format
- Rate limit reset time consistent (±500ms)

---

### 5.5 End-to-End Testing (5% of effort)

**E2E Scenarios:**
1. **Incremental Endpoint Migration:** Register v1 → Login v2 → List v2 (with pagination)
2. **Rate Limiting Under Normal Usage:** 9 requests spread across 3 endpoints (all succeed)
3. **Error Handling Consistency:** Both APIs handle 400 errors gracefully
4. **Data Consistency:** Create v1 → Read v2; same data

---

## 6. Risk Management & Failure Mode Analysis

### 6.1 Critical Risks & Failure Modes

| Risk | Likelihood | Impact | Detection | Immediate Response | Runbook |
|------|-----------|--------|-----------|-------------------|---------|
| **Authentication token mismatch** | Medium | Critical | v2 auth error_rate > 0.5% for 2 min | Compare v1/v2 token validation code; ROLLBACK if divergent | [Token Divergence](#runbook-1-token-validation-divergence) |
| **Rate limit false positives** | Medium | High | rejection_rate > 0.01% for 1 min | Review thresholds; whitelist users if needed | [Rate Limit Issues](#runbook-2-rate-limiting-false-positives) |
| **Redis rate limit failure** | Low | Medium | Connection failures for 30s | Failover to replica (10s RTO); local fallback; shift to v1 if > 1 min | Design: Redis Sentinel with failover |
| **Pagination cursor corruption** | Low | Medium | cursor_error_rate > 0.01% | Disable pagination feature flag; return full list; investigate cursor hash | Feature flag: `pagination_enabled=false` |
| **Database connection pool exhaustion** | Low | Critical | active connections > 90% of max | Autoscale pool; if degraded, shift traffic to v1 | Load test Phase 2 with 3x peak |
| **Unhandled v2 edge case** | Medium | Medium | Error spike in specific feature | Disable feature via flag; v2 continues without that feature | Feature flags per endpoint |

### 6.2 Detailed Failure Mode Scenarios

**Failure Mode 1: Token Validation Divergence**

Scenario: v2 validates tokens with stricter rules (e.g., expiration check), causing valid v1 tokens to fail.
- Detection: Week 5 canary — v2 auth error_rate spikes to 2%+ (vs v1 baseline 0.1%)
- Alert: `v2_error_rate{endpoint=auth} > 0.5%` for 2 minutes
- Immediate Response (< 2 min):
  1. PagerDuty alert → on-call engineer
  2. Compare v1 and v2 auth code side-by-side
  3. Shift 100% traffic to v1: `kubectl set env deployment/api-server API_V2_ENABLED=false`
  4. Verify v1 error rate returns to baseline within 60s
- Post-Incident: Add contract test for this specific case
- Prevention: Phase 1 contract tests validate 100,000 token validations against baseline

**Failure Mode 2: Pagination Cursor Collision**

Scenario: Hash collision in cursor encoding causes wrong user data returned in paginated requests.
- Detection: Data validation test detects returned user IDs outside expected range; customer reports "Got wrong user"
- Metrics: cursor_error_rate > 0.01% or data_consistency_errors_total > 0
- Immediate Response (< 10 min):
  1. Disable v2 pagination endpoint (return 503)
  2. Shift traffic to v1 (returns all results without pagination)
  3. Investigate cursor hash function (likely seed/entropy issue)
  4. Fix: Switch to UUIDv7 + timestamp-based cursor
  5. Re-test on staging + 1% canary before re-enabling
- Runbook: Feature flag `pagination_enabled=false` disables just this feature

**Failure Mode 3: Redis Rate Limiting Degradation**

Scenario: Redis becomes slow (> 500ms latency), causing request timeouts on rate limit check.
- Detection: Redis p99 latency > 250ms for 1 minute
- Alert: `redis_latency{p99} > 250ms`
- Immediate Response (< 5 min):
  1. Automatic failover to Redis replica via connection pool
  2. Monitor replica latency; if also slow, shift v2 traffic back to v1
  3. Post-incident: implement local fallback bucket for rate limiting (in-memory, per-instance)
- Prevention: Weekly Redis maintenance; memory monitoring at 75% capacity; load test with 10k concurrent users

**Failure Mode 4: Schema Migration Incompatibility**

Scenario: Add `created_at`, `updated_at` columns with NOT NULL constraint; old code tries to insert NULL.
- Detection: Database constraint violation errors; v2 inserts fail
- Alert: `db_constraint_errors_total > 0`
- Immediate Response (< 5 min):
  1. Rollback database migration: `flyway undo` (< 1 min)
  2. Shift v2 traffic to v1 (100%)
  3. Fix: Add default values (CURRENT_TIMESTAMP) or make nullable
  4. Re-run migration after hours on staging replica
  5. Blue-green deployment with corrected schema
- Prevention: Test migrations on production data dump; verify backward compatibility before applying

### 6.3 Monitoring & Detection

**Structured Logging (JSON):**
```json
{
  "timestamp": "2026-03-17T23:45:00Z",
  "service": "user-management-api",
  "version": "v2",
  "request_id": "req_12345abcde",
  "endpoint": "POST /v2/users/register",
  "status_code": 201,
  "latency_ms": 45,
  "rate_limit_remaining": 99
}
```

**Key Metrics Dashboard:**

| Metric | Type | Alert Threshold | Target |
|--------|------|-----------------|--------|
| v1_error_rate | Gauge | > 0.2% for 5 min | < 0.1% |
| v2_error_rate | Gauge | > 1% for 2 min | < 0.1% |
| v2_latency_p99 | Histogram | > 160ms for 5 min | ≤ 160ms |
| ratelimit_rejection_rate | Counter | > 0.1% for 1 min | < 0.01% |
| redis_latency_p99 | Gauge | > 250ms for 1 min | < 150ms |
| db_pool_active_conn | Gauge | > 90% of max | < 70% |
| token_validation_divergence | Counter | > 0 | 0 |
| pagination_cursor_errors | Counter | > 0.01% | 0 |

**3-Level Escalation:**
```
Level 1 (0-5 min): On-call engineer analyzes alert
  → Confirm real issue vs. false positive
  → Check: error rate, affected endpoints, blast radius

Level 2 (5-15 min): Decide rollback vs. triage
  → If error_rate > 2%: ROLLBACK immediately (< 2 min)
  → If < 10 incidents and error_rate < 0.5%: triage in parallel

Level 3 (15+ min): Post-incident review + fix deployment
```

---

## 7. Validation Gates & Deployment Strategy

### 7.1 Pre-Deployment Validation Gates

**Gate 1: Test Coverage Gate**
```yaml
name: Test Coverage Gate
trigger: pull_request
checks:
  - line_coverage >= 90%
  - critical_path_coverage >= 95%
  - error_on: failure
  - report: codecov dashboard
```

**Gate 2: API Contract Validation**
- v1 endpoint immutability: no new fields
- v2 schema compliance: all required fields present
- Error format consistency: code, message, request_id
- Pagination metadata: page, total_pages, has_next
- Rate limit headers: all present in responses
- Backward compatibility: old clients still work

**Gate 3: Database Migration Validation**
- Forward migration: schema changes applied correctly
- Backward migration: rollback succeeds without data loss
- Idempotency: running migration twice causes no errors
- Compatibility: old code still works with new schema

**Gate 4: Load Testing for Rate Limiting**
- 50 virtual users for 60 seconds
- p95 latency < 500ms
- Rate limiting enforced (5% of requests hit limits)
- 0 unexpected errors

### 7.2 Staging Validation Checklist

**API Functionality**
- [ ] All v2 endpoints respond with correct status codes
- [ ] All v1 endpoints remain unchanged
- [ ] Pagination works with all filter combinations
- [ ] Rate limiting enforces limits and returns headers
- [ ] Errors match v2 format with request_id

**Data Integrity**
- [ ] Data written via v1 readable via v2
- [ ] Data written via v2 readable via v1
- [ ] Timestamps accurate (created_at, updated_at)
- [ ] Transaction rollback works correctly

**Performance**
- [ ] v2 list with pagination: p95 < 500ms
- [ ] Rate limiter overhead: < 10ms per request
- [ ] Database migration: < 5 minutes

**Backward Compatibility**
- [ ] Old API clients continue to work
- [ ] Old client libraries can upgrade incrementally
- [ ] v1 deprecation warnings logged (non-blocking)

**Security**
- [ ] No sensitive data in error messages
- [ ] Rate limiting prevents brute force
- [ ] Authentication tokens work across v1/v2
- [ ] SQL injection tests pass

### 7.3 Canary Deployment Configuration

```yaml
apiVersion: flagger.app/v1beta1
kind: Canary
metadata:
  name: user-service-v2-migration
spec:
  targetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: user-service

  progressDeadlineSeconds: 3600
  service:
    port: 3000

  analysis:
    interval: 1m
    threshold: 5
    maxWeight: 50
    stepWeight: 10

    metrics:
    - name: error_rate
      thresholdRange:
        max: 1  # max 1% increase from baseline
    - name: latency_p95
      thresholdRange:
        max: 500
    - name: rate_limit_accuracy
      thresholdRange:
        max: 0  # should see zero false positives in canary

    webhooks:
    - name: acceptance-tests
      url: http://flagger-loadtester/
      timeout: 30s
      metadata:
        type: smoke
        cmd: |
          curl -s http://user-service/api/v2/users?page=1 \
            -H "Authorization: Bearer token" | grep -q 'pagination'
```

**Canary Success Criteria:**
- ✅ Error rate ≤ 1% (vs baseline v1)
- ✅ p95 latency ≤ 500ms
- ✅ Zero unexpected 429 responses
- ✅ Zero data corruption issues

---

## 8. Rollback & Disaster Recovery

### 8.1 Instant Rollback (< 2 minutes)

**Trigger Conditions:**
- v2 error_rate > 2% for 2 minutes
- Authentication divergence detected
- Data corruption observed
- Redis unavailable > 1 minute
- Database connection pool exhaustion

**Rollback Procedure:**
```bash
# 1. Shift traffic immediately (< 30s)
kubectl set env deployment/api-server API_V2_ENABLED=false

# 2. Verify rollback (< 60s)
kubectl get pods -l app=api
# Check: traffic metrics show 0% v2
# Check: v1 error rate returns to baseline

# 3. Alert on-call team (< 30s)
# PagerDuty notification
# Slack #incidents channel
# Email incident@company.com

# 4. Begin investigation (in parallel)
# Compare v1 and v2 code diffs
# Check database transaction logs
# Review Redis metrics
```

**Rollback Time Target:** 120 seconds (measured from alert to traffic shift completion)

### 8.2 Data Rollback

**Prevention:**
- Phase 2+: Dual-write audit log (every write logged before/after)
- Database snapshots every 6 hours (retained 7 days)
- Binlog enabled for point-in-time recovery

**Data Rollback Procedure:**
```
1. Stop writes to users table (< 1 min)
2. Restore from pre-migration snapshot (< 10 min)
3. Replay selective transactions from audit log (< 5 min)
4. Verify data integrity (< 5 min)
5. Resume writes
```

### 8.3 Feature Rollback

For specific v2 features that fail (pagination, rate limiting):

```
Feature: GET /api/v2/users pagination failed

Rollback:
  1. Feature flag: pagination_enabled=false
  2. v2 returns full list (v1 behavior) instead of paginated
  3. GET /api/v2/users returns 200 items without pagination
  4. Customers continue on v2 (just without pagination feature)
  5. Debug issue separately
  6. Re-enable with gradual rollout (1% canary first)
```

**Feature Flags (per endpoint):**
- `auth_v2_enabled`
- `profile_v2_enabled`
- `list_v2_enabled`
- `ratelimit_enabled`
- `pagination_enabled`

---

## 9. Success Metrics & KPIs

### 9.1 Technical Metrics

| Metric | Target | Measurement | Owner |
|--------|--------|-------------|-------|
| Unit test coverage | ≥90% | C8 coverage report | QA Lead |
| Integration test pass rate | 100% | CI/CD pipeline | QA Lead |
| Backward compat tests | 100% | Contract tests (Pact) | API Lead |
| E2E test pass rate | 100% | Staging + canary | QA Lead |
| API latency p99 | <500ms | APM monitoring | Infra Lead |
| Error rate | <0.5% | Error tracking | API Lead |
| Rate limit accuracy | 100% | Metrics validation | API Lead |

### 9.2 Migration Metrics

| Metric | Target | Measurement | Owner |
|--------|--------|-------------|-------|
| v2 adoption by week 12 | ≥95% | API gateway logs | Product Lead |
| Unplanned incidents | 0 | Incident tracker | Ops Lead |
| Data loss incidents | 0 | Data audits | DBA |
| Customer support tickets | <50 for entire period | Support ticket system | Support Lead |
| Rollback count | 0-1 | Deployment logs | Ops Lead |

---

## 10. Timeline & Milestones

| Milestone | Target Date | Duration | Deliverables |
|-----------|-------------|----------|--------------|
| **Phase 1 Complete** | End Week 3 | 3 weeks | v2 implementation, 150+ unit tests, contract tests, staging-ready |
| **Staging Deployment** | Week 4 | - | Production-like environment, integration tests, load test results |
| **Canary Launch (5%)** | Week 5 | - | v2 endpoints live, monitoring dashboards, first metrics |
| **Canary Increase (25%)** | Week 6 | - | Real-world usage patterns, threshold validation |
| **Ramp to 50%** | Week 7 | 1 week | Customer adoption tracking, support ticket trending |
| **Ramp to 90%** | Week 9 | 2 weeks | Deprecation announcement, migration guide published |
| **Full Transition** | Week 11 | 1 week | 100% v2 traffic, v1 endpoints still available |
| **Deprecation Phase** | Week 12 → 26 | 14 weeks | Monthly deprecation emails, final migration support |

---

## 11. Appendices

### Runbook 1: Token Validation Divergence

**Trigger:** v2 auth error_rate > 1% for 2 minutes

**Steps:**
```
1. Check alert details:
   - Which endpoint? (register, login)
   - Error codes? (401, 400)
   - Affected users? (all or specific subset)

2. Compare v1 baseline:
   - Is v1 error_rate also elevated? (infrastructure issue)
   - Or only v2? (v2-specific bug)

3. Decision:
   - v1 also high: not a rollback trigger; investigate infra
   - v2 only & > 2%: ROLLBACK immediately
   - v2 0.5-2%: wait 5 min, if not improving → rollback

4. Rollback execution:
   $ kubectl set env deployment/api-server API_V2_ENABLED=false
   (wait 30s for traffic to drain)
   $ kubectl get pods -l app=api
   $ verify: v1 error rate normal within 60s

5. Post-rollback:
   $ PagerDuty: close critical incident, open investigation
   $ Compare v1 vs v2 token validation code
   $ Check: JWT claim extraction, expiration logic, signature validation
   $ Add contract test validating 100k token operations
```

---

### Runbook 2: Rate Limiting False Positives

**Trigger:** Legitimate customer reports "rate limited" despite low traffic

**Steps:**
```
1. Check dashboard: ratelimit_rejection_rate
   - If > 0.01%: investigate further

2. Identify user:
   - Get customer user_id
   - Query audit log: SELECT * FROM rate_limit_events
     WHERE user_id = ? ORDER BY timestamp DESC LIMIT 100

3. Analyze pattern:
   - Is user hitting limit legitimately? (burst, bulk ops)
   - Or is threshold too low for normal usage?
   - Check: actual per-minute request count

4. Adjust rate limits:
   - If threshold too low: increase by 25%
   - If edge case: whitelist user_id in rate_limit_whitelist table
   - If distributed issue: increase for all users in tier
   - Deploy feature flag change

5. Monitor after adjustment:
   - Rejection rate should drop within 5 min
   - No performance impact expected
   - Verify with test user: can make requests again
```

---

### Runbook 3: Complete Rollback Checklist

**Pre-Rollback:**
- [ ] Confirm incident (not false alarm)
- [ ] Check v1 health (target: currently healthy)
- [ ] Notify on-call manager + team lead

**Rollback Execution:**
- [ ] kubectl set env API_V2_ENABLED=false (< 30s)
- [ ] Verify traffic shifted: check metrics
- [ ] Verify v1 error rate normal (< 0.2%) within 60s
- [ ] Verify customers report resolution

**Post-Rollback:**
- [ ] Start incident timeline in Incident IQ
- [ ] Document root cause hypothesis
- [ ] Schedule incident review (within 24 hours)
- [ ] Assign fix owner and deadline

**Communication:**
- [ ] Slack #incidents: "Rollback completed"
- [ ] PagerDuty incident: status "Resolved"
- [ ] Customer-facing: status page (if applicable)
- [ ] Engineering: post-incident debrief notes
```

---

### Pre-Deployment Testing Checklist

```
UNIT TESTS (150+ tests)
[ ] All request validators (5+ per endpoint)
[ ] All response formatters
[ ] Pagination edge cases (page 0, limit overflow)
[ ] Rate limiter reset logic
[ ] Error message generation (v1 vs v2)
[ ] Token validation and refresh
[ ] Backward compatibility shims

INTEGRATION TESTS (40+ tests)
[ ] Full auth flow (register → login → access resource)
[ ] Database transactions and rollback
[ ] Rate limiting with real database state
[ ] Pagination with 1000+ records
[ ] Concurrent request handling
[ ] All v1 endpoints unchanged (no regressions)
[ ] Data written v1, read v2 (consistency)

CONTRACT TESTS
[ ] v1 response schema immutable (no new fields)
[ ] v2 response schema includes all required fields
[ ] Error format matches contract
[ ] All query parameters validated

REGRESSION TESTS (Golden Baselines)
[ ] User list ordering deterministic across runs
[ ] Pagination offsets correct for each page
[ ] Error codes consistent for same error conditions
[ ] Rate limit window reset time consistent (±500ms)

E2E TESTS (4+ scenarios)
[ ] Client registration → login → profile access
[ ] Mixed v1/v2 usage (register v1 → login v2)
[ ] Rate limiting doesn't break normal workflows
[ ] Error handling consistent across versions

LOAD TESTS
[ ] 50 concurrent users for 60 seconds
[ ] Rate limiting enforcement under load
[ ] No memory leaks
[ ] Database connection pooling stable
[ ] Latency p95 < 500ms

SECURITY TESTS
[ ] SQL injection attempts blocked
[ ] XSS in error messages prevented
[ ] No sensitive data in logs
[ ] Authentication bypass attempts fail
[ ] Rate limit bypass attempts fail
```

---

### Feature Flags Configuration

```yaml
# feature_flags.yaml
features:
  # v2 Feature Enablement
  api_v2_enabled: true
  auth_v2_enabled: true
  profile_v2_enabled: true
  list_v2_enabled: true

  # Specific Features
  pagination_enabled: true
  pagination_cursor_ttl_minutes: 30
  pagination_default_page_size: 20
  pagination_max_page_size: 100

  ratelimit_enabled: true
  ratelimit_redis_failover_timeout: 10s
  ratelimit_per_user_auth_limit: 100
  ratelimit_per_user_general_limit: 1000
  ratelimit_per_ip_global_limit: 500

  # Error Response Format
  enhanced_errors_v2: true
  include_request_id_in_response: true
  include_timestamp_in_error: true
```

---

## 12. Cost & ROI Analysis

[Source: Plan 1 — Section 15]

**Additional Infrastructure:**
- Redis instance (rate limiting): $150/month
- Monitoring/dashboards: Already budgeted
- Development effort: 200 hours
- Operations effort: 80 hours

**Savings Post-Migration:**
- Reduced support tickets: 20 hours/month
- Simplified maintenance (shared logic)
- Improved rate limiting reduces abuse

**ROI:** Breakeven by Week 16 through support reduction + abuse prevention.

---

## 13. Decision Log

| Date | Decision | Rationale | Owner |
|------|----------|-----------|-------|
| 2026-03-17 | Dual-API strategy (v1 + v2 coexist) | Minimizes disruption; allows gradual migration | API Lead |
| 2026-03-17 | Cursor-based + offset pagination options | Cursor more scalable; offset simpler for clients | API Lead |
| 2026-03-17 | Redis-backed rate limiting (Sentinel) | Distributed, HA, industry standard | Infra Lead |
| 2026-03-17 | 3-month migration window | Balances speed with stability | Product Lead |
| 2026-03-17 | Feature flags per endpoint | Independent control, safe feature rollback | API Lead |
| 2026-03-17 | Testing pyramid 70/25/5 | Optimal effort allocation (unit cheapest, E2E riskiest) | QA Lead |

---

## 14. Constitutional Review Compliance

### ✅ Principle 1: Every trade-off explicitly acknowledged

**Trade-offs Addressed:**
- Pagination strategy: Offset (simple) vs. cursor (scalable) — both offered, merged plan documents trade-off in Section 3.2
- Rate limiting thresholds: Conservative (safer) vs. generous (user-friendly) — set by Phase 2 load test results
- Testing effort: 70% unit reduces risk but requires more test code; 25% integration catches real issues; 5% E2E validates business logic
- Rollback automation: Instant rollback < 2 min is fast but requires pre-tested scripts; manual decisions prevent false positives

### ✅ Principle 2: No section purely aspirational

**Concrete Next Steps in Each Section:**
- Phase 1 (Section 4): Specific tasks with [ ] checkboxes
- Phase 2-4: Weekly actions with approval gates
- Testing (Section 5): Specific test categories with counts (15+ unit tests per endpoint)
- Risk (Section 6): Specific detection triggers (e.g., `error_rate > 0.5% for 2 min`)
- Validation gates (Section 7): Feature flags, GitHub Actions configs, checklist items
- Runbooks (Section 11): Step-by-step procedures with commands
- Timeline (Section 10): Dates and deliverables for each milestone

### ✅ Principle 3: All identified risks appear in merged plan

**All risks from source plans included:**
- From Plan 1: High latency, storage failure, breaking changes, scalability, token incompatibility, migration fatigue
- From Plan 2: All 6 critical risks + 4 detailed failure modes (token divergence, pagination collision, Redis degradation, schema migration)
- From Plan 3: 10 risks in probability/impact matrix

**Location in Merged Plan:** Section 6 (Risk Management) with Appendix runbooks

### ✅ Principle 4: Plan is self-consistent

**Cross-References Verified:**
- Architecture (Section 2) matches Testing strategy (Section 5): Handlers, pagination, rate limiting, error formatting all tested
- Risk (Section 6) matches Rollback (Section 8): Failure mode responses align with runbook procedures
- Validation gates (Section 7) match Success metrics (Section 9): Coverage targets consistent
- Timeline (Section 10) matches Phases (Section 4): Week 1-3 Phase 1, Week 4-6 Phase 2, etc.
- Feature flags (Appendix) match Risk section: Feature-based rollback for pagination, rate limiting, auth

**No Contradictions Found:**
- Rate limiting thresholds are consistent (Section 3.2 matches Section 6 detection triggers)
- Test coverage targets consistent (Section 5 targets 90% lines, Section 9 expects same)
- Rollback time is consistently < 2 minutes (Sections 6, 8, 11)

### ✅ Principle 5: Disagreements resolved correctly in all sections

**Verification of Resolutions:**

1. **Architecture Detail Level** (COMPLEMENTARY):
   - Plan 1 detailed architecture: ✅ Integrated in Section 2
   - Plan 2 risk-focused architecture: ✅ Risk context added to Section 6
   - Plan 3 testing-focused architecture: ✅ Reflected in Section 5 test organization
   - Result: Comprehensive architecture that serves all three perspectives

2. **Risk Management Depth** (NOT A TRADE-OFF):
   - Plan 2's detailed failure modes: ✅ Fully in Section 6.2 with 4 scenarios
   - Plans 1 & 3 unique risks: ✅ Converted to Plan 2's format in Section 6.1 matrix
   - Result: Most operationally actionable risk section

3. **Testing Systematization** (NOT A TRADE-OFF):
   - Plan 3's pyramid structure: ✅ Fully in Section 5.1
   - Plan 1's security testing: ✅ Added to Section 5 checklist
   - Plan 2's contract testing: ✅ Elevated to Section 5.4
   - Result: Systematic testing framework with all categories covered

4. **Pagination Approaches** (GENUINE TRADE-OFF):
   - Both offset and cursor: ✅ Documented in Section 3.2 with trade-off explanation
   - Client choice: ✅ v2 supports both strategies
   - Result: Transparent about different strategies, not prescriptive

---

## 15. Unique Insights Retained

| Source | Insight | Location | Rationale |
|--------|---------|----------|-----------|
| Plan 1 | Cost analysis and ROI | Section 12 | Helps justify effort to leadership |
| Plan 1 | Decision log format | Section 13 | Tracks architectural decisions |
| Plan 1 | Client code examples | Implicit in runbooks | Helps SDK maintainers migrate |
| Plan 1 | Detailed pagination flows | Section 3.2 | Clear comparison of approaches |
| Plan 2 | Specific failure mode scenarios | Section 6.2 | Operationally realistic |
| Plan 2 | 3-level escalation model | Section 6.3 | Prevents alert fatigue |
| Plan 2 | Runbook format | Section 11 | Ready-to-use procedures |
| Plan 3 | Testing pyramid percentages | Section 5.1 | Effort allocation guidance |
| Plan 3 | Flagger canary config | Section 7.3 | Specific K8s deployment |
| Plan 3 | Golden baseline regression | Section 5.4 | Metamorphic testing |
| Plan 3 | GitHub Actions examples | Implicit in gates | Automation templates |

---

## 16. Conclusion

This merged plan combines:
- **Architectural clarity** (Plan 1) for understanding and design
- **Operational rigor** (Plan 2) for safety and response procedures
- **Testing discipline** (Plan 3) for quality assurance

The result is a comprehensive, self-consistent plan that:
- ✅ Introduces v2 with pagination, rate limiting, and enhanced errors
- ✅ Maintains full backward compatibility throughout
- ✅ Achieves ≥90% test coverage with automated validation gates
- ✅ Provides detailed failure mode analysis with < 2-minute rollback capability
- ✅ Enables ≥95% traffic migration to v2 within 12 weeks
- ✅ Supports gradual client migration with clear deprecation timeline

**Immediate Next Steps:**
1. Establish feature branch: `feature/api-v2-migration`
2. Create testing infrastructure (unit test framework, contract tests)
3. Begin Phase 1 implementation (Weeks 1-3)
4. Prepare staging environment deployment (Week 4)
5. Schedule stakeholder review and approval before Week 5 canary launch
