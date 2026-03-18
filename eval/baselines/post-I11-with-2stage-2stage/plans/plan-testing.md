# Plan

## REST API v1→v2 Migration: User Management Service

**Project Duration:** 3 months (Phase 1: 4 weeks, Phase 2: 4 weeks, Phase 3: 4 weeks)
**Focus Areas:** Pagination, Rate Limiting, Error Handling, Backward Compatibility, Comprehensive Testing

---

## 1. Executive Summary

This plan outlines a structured migration of the User Management Service REST API from v1 to v2, introducing pagination, rate limiting, and improved error responses while maintaining full backward compatibility throughout a 3-month transition window. The strategy emphasizes comprehensive testing with staged validation gates to ensure zero regressions and seamless client transitions.

---

## 2. Phase Overview

### Phase 1: Foundation & Testing Infrastructure (Weeks 1-4)
- Establish comprehensive test harness
- Design v2 API specification
- Implement validation gates
- Create dual-mode server (v1+v2)

### Phase 2: Feature Implementation & Validation (Weeks 5-8)
- Implement v2 endpoints with pagination/rate-limiting
- Comprehensive testing across all scenarios
- Performance & load testing
- Backward compatibility verification

### Phase 3: Rollout & Stabilization (Weeks 9-12)
- Shadow traffic testing
- Gradual client migration
- Monitoring & alerting
- v1 sunset planning

---

## 3. API Design

### v1 Current State
```
GET    /api/v1/users
POST   /api/v1/users
GET    /api/v1/users/{id}
PUT    /api/v1/users/{id}
POST   /api/v1/auth/register
POST   /api/v1/auth/login
GET    /api/v1/profile
PUT    /api/v1/profile
```

**Limitations:**
- No pagination (all users returned)
- No rate limiting
- Generic error responses (200 with error fields)
- No filtering/sorting
- Unbounded response sizes

### v2 Improvements
```
GET    /api/v2/users?page=1&limit=20&sort=created_at&order=desc&filter[status]=active
POST   /api/v2/users
GET    /api/v2/users/{id}
PUT    /api/v2/users/{id}
DELETE /api/v2/users/{id}
POST   /api/v2/auth/register
POST   /api/v2/auth/login
POST   /api/v2/auth/logout
POST   /api/v2/auth/refresh
GET    /api/v2/profile
PUT    /api/v2/profile
GET    /api/v2/profile/preferences
PUT    /api/v2/profile/preferences
```

**v2 Enhancements:**
- Pagination (limit, offset, cursor options)
- Rate limiting (headers: X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset)
- Structured error responses (HTTP status codes + RFC 7807 Problem Details)
- Filtering & sorting
- DELETE endpoint
- Session management (logout, refresh)
- Sub-resources (preferences)

---

## 4. Test Strategy

### 4.1 Testing Pyramid

```
                    ▲
                   /E\
                  / E \
                 /  E  \        E2E Tests (5%)
                /_______\       - Client workflows
               /         \
              / I T       \
             /  I T  \     \    Integration Tests (30%)
            /____I T__\     \   - API contracts
           /            \    \  - Database interactions
          / U  U  U      \    \ - Rate limiting behavior
         /___U__U__U_____ \____\

        Unit Tests (65%)
        - Business logic
        - Error handling
        - Validation
        - Pagination logic
```

### 4.2 Unit Test Strategy (Target: 85% coverage)

#### 4.2.1 Auth Module
```
✓ register()
  - valid registration
  - duplicate email rejection
  - password validation (min 8 chars, complexity)
  - email format validation
  - error response structure

✓ login()
  - valid credentials
  - invalid credentials (incorrect password, user not found)
  - account locked after N failures
  - error response structure (no user enumeration)

✓ logout()
  - token invalidation
  - session cleanup

✓ refresh()
  - valid refresh token
  - expired token rejection
  - token rotation
```

#### 4.2.2 User Management Module
```
✓ getUsers()
  - pagination: page=1, limit=20, limit=100
  - boundary cases: empty list, single user, large dataset
  - sorting: by created_at, by name, by email
  - filtering: by status, by role, by email_verified
  - invalid params (page=0, limit=-1, limit=1001)
  - response structure (data[], pagination metadata)

✓ getUser(id)
  - existing user
  - non-existent user (404)
  - deleted user (404)

✓ createUser()
  - valid user creation
  - email already exists (409)
  - invalid email format (400)
  - password requirements
  - response includes user ID

✓ updateUser(id)
  - update name, email, status
  - partial updates
  - email uniqueness validation
  - immutable fields (created_at, user_id)
  - authorization checks (own profile vs admin)

✓ deleteUser(id)
  - soft delete (status → inactive)
  - idempotency (second delete returns 404 or success)
  - cascade effects on related data
```

#### 4.2.3 Profile Module
```
✓ getProfile()
  - authenticated user's profile
  - unauthenticated returns 401
  - includes preferences sub-resource

✓ updateProfile()
  - update bio, avatar, timezone
  - validation (bio max 500 chars)
  - immutable fields

✓ getPreferences()
  - defaults for new users
  - notification settings structure

✓ updatePreferences()
  - update notification settings
  - update theme preference
  - validation (valid enum values)
```

#### 4.2.4 Error Handling
```
✓ Validation Errors (400)
  - missing required fields
  - invalid data types
  - constraint violations (email format, length)

✓ Authentication Errors (401)
  - missing/invalid token format
  - expired token
  - invalid signature

✓ Authorization Errors (403)
  - insufficient permissions
  - resource ownership violation

✓ Not Found (404)
  - user not found
  - resource not found

✓ Conflict (409)
  - duplicate email
  - constraint violations

✓ Rate Limit (429)
  - headers set correctly
  - response body includes retry-after

✓ Server Errors (500)
  - database connection failure
  - generic message (no internal details)
  - includes trace ID for debugging
```

#### 4.2.5 Rate Limiting
```
✓ Token Bucket Algorithm
  - refills at specified rate (e.g., 100 req/min)
  - respects burst capacity
  - per-endpoint limits (login: 5/min, general: 100/min)
  - per-client identification (IP, API key, user_id)
  - reset time accurate (X-RateLimit-Reset header)
```

#### 4.2.6 Pagination
```
✓ Limit-Offset Pagination
  - page parameter (1-indexed)
  - limit parameter (1-1000, default 20)
  - offset calculation correct
  - total count accurate
  - has_more flag correct

✓ Cursor Pagination (optional v2 feature)
  - opaque cursor generation
  - cursor validity verification
  - cursor expiry handling
```

### 4.3 Integration Test Strategy (Target: 75% coverage)

#### 4.3.1 End-to-End Workflows
```
✓ Registration + Login Flow
  - register new user → login with credentials → access protected resource
  - verify user created in database
  - verify token issued

✓ Token Lifecycle
  - login → receive token + refresh_token
  - use token for requests
  - refresh_token before expiry → new token
  - logout → token invalidated

✓ User CRUD with Pagination
  - create 100 users
  - list with pagination (20 per page)
  - verify total count
  - verify all users accessible via pagination
  - update user from page 3
  - delete user, verify pagination adjusts

✓ Rate Limit Enforcement
  - login endpoint: 5 requests → succeed, 6th → 429
  - wait for reset → request succeeds
  - general endpoints: 100 requests → succeed, 101st → 429
  - per-client isolation (different IPs get separate buckets)

✓ Profile Management
  - get profile → update → verify changes
  - get preferences → update notification settings → verify
  - attempt to modify immutable fields → 400

✓ Authorization Checks
  - user cannot access other user's profile
  - user cannot delete other users (non-admin)
  - admin can delete any user
  - regular user cannot access /api/v2/admin routes
```

#### 4.3.2 Database Integration
```
✓ Transaction Safety
  - concurrent user creation with unique email constraint
  - update consistency
  - delete cascades

✓ Data Integrity
  - user count matches pagination total
  - timestamps (created_at, updated_at) accurate
  - soft deleted users excluded from queries
  - status transitions valid

✓ Query Performance
  - pagination query indexed (< 100ms for 1M records)
  - filtering query efficient
  - sorting without full table scan
```

#### 4.3.3 Error Scenario Integration
```
✓ Concurrent Operations
  - simultaneous user registration (email conflict)
  - simultaneous updates to same user
  - simultaneous deletes

✓ State Consistency
  - rate limit state accurate under concurrent requests
  - token state consistent
  - session state cleanup after logout

✓ Graceful Degradation
  - database timeout → 503 with proper error message
  - cache miss → fallback to database
  - third-party service failure (if any) → isolated, doesn't break user service
```

### 4.4 E2E Test Strategy (Target: 50% critical paths coverage)

#### 4.4.1 Critical User Journeys
```
✓ New User Signup & Profile Setup
  1. Register account
  2. Verify email (if required)
  3. Login
  4. Set profile picture
  5. Configure notification preferences
  6. Verify settings persisted

✓ User Discovery
  1. Admin lists all users (paginated)
  2. Filter by status
  3. Sort by registration date
  4. Export list (or download)
  5. Verify permissions per role

✓ Account Deletion (GDPR Scenario)
  1. User requests account deletion
  2. Confirmation email sent
  3. Delete after confirmation
  4. Verify all user data removed (or anonymized)
  5. Verify user cannot login

✓ Rate Limit Enforcement (Client Perspective)
  1. Make rapid requests
  2. Receive 429 response with X-RateLimit-Reset
  3. Wait and retry
  4. Request succeeds

✓ Token Refresh Flow
  1. Login → tokens issued
  2. Wait for token near expiry
  3. Use refresh_token → new tokens issued
  4. Verify seamless session continuation
  5. Logout → tokens invalidated
```

#### 4.4.2 Cross-Browser & Client Compatibility
```
✓ API Client Compatibility
  - Web client (JavaScript/TypeScript)
  - Mobile client (iOS/Android)
  - Desktop client (Electron)
  - CLI tool (curl/httpie)
  - Testing tools (Postman, Insomnia)

✓ HTTP Method & Header Handling
  - Content-Type: application/json
  - Authorization: Bearer {token}
  - X-API-Version header parsing (if required)
  - CORS headers (if applicable)
  - Conditional requests (If-Modified-Since)
```

### 4.5 Backward Compatibility Testing

#### 4.5.1 v1 API Continuity
```
✓ All v1 endpoints remain functional
  - GET /api/v1/users → returns all users (no pagination required)
  - GET /api/v1/users/{id} → unchanged
  - POST /api/v1/auth/login → unchanged token format
  - response structure identical to original
  - error responses in original format (if possible)

✓ Existing Clients Unaffected
  - no breaking changes to v1 contracts
  - v1 response format preserved
  - v1 performance maintained or improved

✓ Gradual Client Migration Path
  - v1 clients can coexist with v2 clients
  - no forced upgrade deadline (until month 3)
  - migration guide provided
```

#### 4.5.2 Data Migration Validation
```
✓ Backward Compat for v1 Responses
  - v1 /api/v1/users response == original format
  - v1 /api/v1/users/{id} response == original
  - no new required fields in v1

✓ v2 Graceful Handling of v1 Requests
  - v1 client making v2 requests → clear error with migration guide
  - v1 request to v2 endpoint → 400 with helpful message
```

### 4.6 Performance Testing

#### 4.6.1 Load Testing
```
✓ Throughput Under Load
  - Baseline: v1 API @ 1000 req/sec
  - v2 with pagination: maintain 1000+ req/sec
  - v2 with rate limiting: no performance degradation for compliant clients
  - p99 latency: < 500ms (v1 and v2)

✓ Pagination Impact
  - page=1, limit=20: < 100ms
  - page=100, limit=20 (2000 offset): < 200ms
  - page=10000, limit=20: < 300ms (with indexed query)

✓ Rate Limiting Overhead
  - per-request rate limit check: < 5ms (in-memory, no DB calls)
  - distributed rate limiting (if applicable): < 20ms

✓ Memory Usage
  - no memory leaks during sustained load
  - connection pool stable (no exhaustion)
  - cache hit ratio > 90% (if caching implemented)
```

#### 4.6.2 Stress Testing
```
✓ Spike Handling
  - 10x normal traffic → graceful degradation (not crash)
  - queue requests if needed
  - shed requests with 429 (rate limit) or 503 (overloaded)

✓ Recovery
  - after traffic spike, return to normal latency < 30 sec
  - no data corruption
  - no orphaned connections

✓ Rate Limiter Under Stress
  - distributed rate limiter: consistent across instances
  - no race conditions allowing request over limit
```

#### 4.6.3 Endurance Testing
```
✓ Multi-hour Load
  - 8-hour test @ 500 req/sec
  - no memory leaks
  - no performance degradation over time
  - all requests succeed (error rate < 0.1%)
```

---

## 5. Test Coverage Requirements

### 5.1 Coverage Targets by Component

| Component | Unit | Integration | E2E | Overall |
|-----------|------|-------------|-----|---------|
| Auth Module | 90% | 85% | 100% | 90% |
| User Management | 85% | 80% | 100% | 85% |
| Profile Module | 85% | 75% | 80% | 82% |
| Pagination | 95% | 90% | 100% | 95% |
| Rate Limiting | 90% | 90% | 100% | 92% |
| Error Handling | 95% | 90% | 80% | 90% |
| Authorization | 90% | 85% | 100% | 90% |
| **Codebase Overall** | **88%** | **85%** | **92%** | **88%** |

### 5.2 Line Coverage vs Branch Coverage

- **Line Coverage Target:** 85%+ (statements executed)
- **Branch Coverage Target:** 80%+ (conditional paths)
- **Function Coverage Target:** 90%+ (all functions called)
- **Statement Coverage Target:** 85%+ (all executable lines)

### 5.3 Untested Code Policy

- Exclusions allowed for:
  - UI rendering code (if separate)
  - Infrastructure provisioning code
  - Mock/test utilities
  - Generated code (swagger stubs, migrations)
- All business logic must be tested (no exclusions)
- Security-critical paths: 100% coverage required

---

## 6. Validation Gates

### 6.1 Pre-Deployment Gates (Sprint Completion)

**Gate 1: Unit Test Success**
```
Criteria:
- All unit tests pass
- Code coverage >= 88%
- No skipped tests (x.only, .skip)
- No flaky tests (run 3x consecutively)
- No warnings in test output

Command: npm run test:unit
Blocker: YES - must pass before integration testing
```

**Gate 2: Integration Test Success**
```
Criteria:
- All integration tests pass
- Database state verified after each test
- No orphaned data (cleanup verified)
- Concurrent test runs succeed (no race conditions)

Command: npm run test:integration
Blocker: YES - must pass before E2E
Timeout: 10 minutes
```

**Gate 3: Linting & Code Quality**
```
Criteria:
- ESLint: 0 errors, 0 warnings
- Type checking: no TypeScript errors
- Code formatting: Prettier check passes
- Security scan: no high/critical vulnerabilities

Command: npm run lint && npm run type-check
Blocker: YES
```

**Gate 4: Backward Compatibility Verification**
```
Criteria:
- v1 API responds identically to current production
- Response diff < 0.1% variance (allowed: timestamps)
- No v1 endpoint latency regression > 5%
- All v1 client libraries still work (run integration tests with v1 mocks)

Command: npm run test:backward-compat
Blocker: YES for Phase 2+ onwards
```

### 6.2 Staging Validation Gates (Pre-Rollout)

**Gate 5: E2E Test Suite**
```
Criteria:
- All critical journeys pass
- Error scenarios handled gracefully
- Rate limiting enforced correctly
- Pagination works for all filter/sort combinations

Command: npm run test:e2e
Blocker: YES
Timeout: 15 minutes
Environment: Staging (must use staging DB, external services)
```

**Gate 6: Load Testing**
```
Criteria:
- Throughput >= baseline (1000 req/sec)
- p99 latency <= 500ms
- Error rate < 0.1% under sustained load
- Rate limiter enforces limits correctly

Command: npm run test:load
Blocker: YES for Phase 2+
Duration: 5 minutes baseline
Tool: k6, Apache JMeter, or Locust
```

**Gate 7: Compatibility Matrix Testing**
```
Criteria:
- Auth flow works with all client types
- Pagination works with JavaScript, Python, curl
- Error responses parseable by all clients
- Rate limit headers present in all responses

Command: npm run test:compatibility-matrix
Blocker: YES
Clients Tested:
  - JavaScript (fetch, axios)
  - Python (requests)
  - Go (net/http)
  - Ruby (net/http)
  - CLI (curl)
```

**Gate 8: Data Integrity Verification**
```
Criteria:
- No data corruption during migration
- User count matches v1 and v2
- Timestamps preserved
- Soft deletes enforced (deleted users not returned)

Command: npm run test:data-integrity
Blocker: YES
Database: Staging clone (read-only verification)
```

### 6.3 Production Validation Gates (Post-Rollout)

**Gate 9: Smoke Tests (Continuous)**
```
Criteria:
- Critical endpoints respond < 1 second
- Authentication succeeds for 99.9% of requests
- Error rate < 0.1%

Command: npm run test:smoke (runs every 5 min)
Blocker: YES (triggers rollback if fails)
Threshold: 3 consecutive failures = rollback
```

**Gate 10: Regression Testing (Post-Deploy)**
```
Criteria:
- v1 endpoint response matches baseline (byte-for-byte, timestamps ignored)
- v2 endpoint response structure matches specification
- No new errors in error logs

Command: npm run test:regression
Blocker: YES (must complete within 1 hour post-deploy)
Baseline: Previous production golden files
```

---

## 7. Implementation Roadmap

### Week 1-2: Test Infrastructure

**Deliverables:**
- [ ] Unit test harness set up (Jest/Vitest config)
- [ ] Integration test environment (test DB, fixtures)
- [ ] E2E test framework (Playwright/Cypress if UI needed, or API-only)
- [ ] Load testing setup (k6 scripts)
- [ ] CI/CD pipeline with test gates
- [ ] Test data factories (users, auth tokens, profiles)
- [ ] Golden baselines (v1 API responses captured)

**Tests Written (0% feature code):**
- [ ] Auth module: 30 unit tests
- [ ] User management: 40 unit tests
- [ ] Profile: 20 unit tests
- [ ] Error handling: 25 unit tests
- [ ] Pagination: 35 unit tests
- [ ] Rate limiting: 30 unit tests

**Gate Pass Criteria:** All tests fail initially (red), CI pipeline operational

### Week 3-4: v2 API Implementation (Phase 1 Complete)

**Deliverables:**
- [ ] v2 API spec (OpenAPI/Swagger)
- [ ] Dual-mode server (v1 + v2 routing)
- [ ] Pagination implementation (limit-offset, cursor optional)
- [ ] Rate limiting middleware (token bucket)
- [ ] Error response standardization (RFC 7807)
- [ ] Database migrations (if schema changes)

**Code Coverage Gates:**
- [ ] Unit tests: 88%+
- [ ] Integration tests: 85%+
- [ ] All gates passing

**Phase 1 Exit Criteria:**
- [ ] v1 and v2 coexist, v1 unmodified
- [ ] Test coverage >= 88%
- [ ] All pre-deployment gates passing

### Week 5-6: Feature Completion & Validation (Phase 2 Mid-point)

**Deliverables:**
- [ ] All v2 endpoints implemented (auth, users, profile)
- [ ] Pagination tested across all v2 endpoints
- [ ] Rate limiting per endpoint verified
- [ ] Authorization checks enforced
- [ ] Error responses in proper format

**Validation:**
- [ ] Backward compatibility tests: PASS
- [ ] Integration tests: 85%+ pass rate
- [ ] Load test baseline: documented (1000 req/sec)

### Week 7-8: Performance & Stress Testing (Phase 2 Complete)

**Deliverables:**
- [ ] Load testing results (throughput, latency p50/p95/p99)
- [ ] Stress testing results (spike handling, recovery)
- [ ] Performance optimization (if needed)
- [ ] Rate limiter tuning (per-endpoint limits optimized)
- [ ] Pagination query optimization (indexed)

**Validation Gates:**
- [ ] Load test: PASS
- [ ] Compatibility matrix: PASS
- [ ] E2E critical journeys: PASS
- [ ] Data integrity: PASS

**Phase 2 Exit Criteria:**
- [ ] v2 production-ready
- [ ] All validation gates passing
- [ ] Performance meets or exceeds v1

### Week 9-10: Shadow Traffic & Canary (Phase 3 Early)

**Deliverables:**
- [ ] Shadow traffic setup (% of v1 requests duplicated to v2)
- [ ] Canary deployment (5% traffic to v2)
- [ ] Monitoring & alerts configured
- [ ] Rollback plan validated
- [ ] Client migration guide published

**Validation:**
- [ ] v2 receives shadow traffic, responds correctly
- [ ] Canary error rate < 0.1%
- [ ] v1 unaffected by v2 shadow traffic

### Week 11-12: Gradual Rollout & Sunset (Phase 3 Complete)

**Timeline:**
- Week 11:
  - [ ] Canary: 5% → 25% (if error rate < 0.05%)
  - [ ] Smoke tests passing continuously
  - [ ] Client migration incentives (performance, features)

- Week 12:
  - [ ] 25% → 50% rollout
  - [ ] v1 sunset notice issued (sunset in 3 months)
  - [ ] Support for v1 issues minimal (v2 prioritized)

- Month 3 (Week 13-16):
  - [ ] 50% → 100% rollout
  - [ ] v1 API deprecated (read-only mode)
  - [ ] Final migration push for remaining v1 clients
  - [ ] v1 API shutdown (after confirmed client migration)

---

## 8. Test Execution & Monitoring

### 8.1 Test Suite Execution

```bash
# Unit tests (5 min)
npm run test:unit

# Integration tests (10 min)
npm run test:integration

# E2E tests (15 min)
npm run test:e2e

# All tests with coverage report (30 min)
npm run test:all

# Pre-commit hook (quick smoke)
npm run test:smoke

# Load testing (5-30 min depending on duration)
npm run test:load -- --duration=5m --vus=100

# Full CI pipeline (45 min)
npm run ci:test
```

### 8.2 CI/CD Integration

**GitHub Actions / GitLab CI Pipeline:**

```yaml
on: [push, pull_request]

jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v3
      - uses: actions/setup-node@v3
        with:
          node-version: 18

      # Gate 1: Lint & Type Check
      - run: npm run lint
      - run: npm run type-check

      # Gate 2: Unit Tests
      - run: npm run test:unit -- --coverage
      - uses: codecov/codecov-action@v3
        with:
          files: ./coverage/coverage-final.json
          fail_ci_if_error: true
          thresholds: 'lines:85,branches:80,functions:90'

      # Gate 3: Integration Tests
      - run: npm run test:integration

      # Gate 4: Backward Compat
      - run: npm run test:backward-compat

      # Gate 5: E2E Tests
      - run: npm run test:e2e
      - uses: actions/upload-artifact@v3
        if: failure()
        with:
          name: e2e-screenshots
          path: test/e2e/screenshots/

      # Gate 6: Load Test (staging only)
      - if: github.event_name == 'pull_request' && github.base_ref == 'main'
        run: npm run test:load -- --vus=50 --duration=2m

      # Report Results
      - run: npm run test:report
      - uses: actions/upload-artifact@v3
        with:
          name: test-report
          path: reports/
```

### 8.3 Test Failure Escalation

**Priority 1 (Block Deploy):**
- Unit test failure
- Integration test failure
- Code coverage < target
- Security scan finding (high/critical)
- Backward compatibility test failure

**Priority 2 (Review):**
- Load test performance regression > 10%
- E2E test flakiness (> 20% failure rate)
- Linting warnings

**Priority 3 (Information):**
- Load test performance regression 5-10%
- Coverage < 1% off target
- Deprecation warnings

---

## 9. Rollback Strategy

### 9.1 Rollback Criteria

Automatic rollback triggered if:
- Error rate > 1% for v2 endpoints (1 hour window)
- p99 latency > 1 second (10 minute average)
- Rate limiter incorrectly rejecting valid requests (> 0.1% false positives)
- Authentication failure rate > 0.1%
- Data corruption detected
- Smoke test fails 3 consecutive times

### 9.2 Rollback Procedure

```
1. Alert triggered (automatic or manual)
2. PagerDuty alert sent to on-call engineer
3. Confirm alert is not false positive (check client errors, monitoring)
4. Execute rollback:
   - git revert <v2-commit>
   - deploy to prod
   - verify v1 API responding
5. Post-incident review within 24 hours
6. Root cause analysis & fix
7. Re-test additional scenarios
8. Re-deploy with enhanced monitoring
```

### 9.3 Rollback Testing

**Pre-deployment Rollback Dry-run:**
- Deploy v2 to production
- Trigger rollback after 5 minutes
- Verify v1 fully functional post-rollback
- Check no data was lost or corrupted
- Verify monitoring alerts cleared

---

## 10. Success Metrics & Monitoring

### 10.1 Key Performance Indicators (KPIs)

| Metric | Target | Measurement |
|--------|--------|-------------|
| Test Coverage | 88% | codecov.io |
| Critical Path E2E Success | 99.9% | CI logs |
| v2 API Error Rate | < 0.1% | CloudWatch / DataDog |
| v2 API p99 Latency | < 500ms | CloudWatch / New Relic |
| v1 Regression | 0% | Golden baseline diff |
| Client Migration Rate | 90% by week 12 | API logs (User-Agent, version header) |
| Rate Limiter Accuracy | 99.99% | Load test metrics |

### 10.2 Monitoring Setup

**Production Monitoring:**
```
Dashboards:
- API Health: error rate, latency, throughput
- Authentication: login success rate, token refresh rate
- Rate Limiting: requests allowed/rejected, top offenders
- Database: connection pool, query latency, slowlog
- Errors: error rate by endpoint, error type distribution

Alerts:
- Error rate > 1% for 5 min → Page oncall
- Latency p99 > 1s for 5 min → Page oncall
- Rate limiter false positives > 0.1% → Page oncall
- Test failure in smoke test suite → Slack #alerts
- Coverage drop > 1% → Slack #engineering
```

### 10.3 Test Reporting

**Weekly Test Reports:**
- Unit test coverage trend
- Integration test pass rate
- E2E test pass rate & execution time
- Flaky tests identified
- Coverage gaps by module
- Performance trends (latency, throughput)

---

## 11. Risk Mitigation

### 11.1 High-Risk Areas

| Risk | Probability | Impact | Mitigation |
|------|-------------|--------|-----------|
| Rate limiter false positives (reject valid requests) | Medium | High | Extensive load testing, edge case tests, staged rollout |
| Backward compat broken (v1 clients fail) | Low | High | All v1 endpoints tested against golden baselines, v1 code unchanged |
| Pagination off-by-one errors | Medium | Medium | Comprehensive unit + integration tests, manual spot checks |
| Performance regression | Medium | High | Load test baseline, continuous monitoring, quick rollback |
| Data corruption during migration | Low | Critical | Backup before migration, read-only verification, rollback tested |
| Concurrent request race conditions | Medium | High | Concurrent testing, database constraint testing, mutex validation |

### 11.2 Mitigation Actions

- **Weekly risk review** with team
- **Smoke test every 5 minutes** (production)
- **Shadow traffic to v2** (no impact on clients, detects real-world issues)
- **Staged rollout** (5% → 25% → 50% → 100%)
- **Instant rollback capability** (tested, <5 min execution)
- **Runbooks** for all failure scenarios
- **On-call rotation** during rollout

---

## 12. Deliverables & Sign-Off

### Phase 1 Sign-Off (Week 4)
- [ ] Test infrastructure operational
- [ ] v1 & v2 coexist without conflicts
- [ ] 88%+ code coverage achieved
- [ ] All pre-deployment gates passing
- [ ] Backward compatibility verified

**Sign-off:** Tech Lead + QA Lead

### Phase 2 Sign-Off (Week 8)
- [ ] All v2 features implemented & tested
- [ ] Load testing results documented
- [ ] Performance meets/exceeds v1
- [ ] All staging validation gates passing
- [ ] Rollback procedure tested & documented

**Sign-off:** Tech Lead + DevOps Lead + Product Manager

### Phase 3 Sign-Off (Week 12)
- [ ] 100% traffic on v2 (or target achieved)
- [ ] Production smoke tests passing continuously
- [ ] Client migration > 90%
- [ ] v1 API stable (read-only, deprecated)
- [ ] Post-launch monitoring report completed

**Sign-off:** Tech Lead + Product Manager + Customer Success

---

## 13. Appendix: Test Case Examples

### 13.1 Sample Unit Test: Pagination

```typescript
describe('User Pagination', () => {
  it('should return page 1 with 20 users by default', () => {
    const users = paginate(createMockUsers(100), { page: 1, limit: 20 });
    expect(users.data).toHaveLength(20);
    expect(users.pagination.page).toBe(1);
    expect(users.pagination.total).toBe(100);
    expect(users.pagination.hasMore).toBe(true);
  });

  it('should reject invalid limit (> 1000)', () => {
    expect(() => paginate([], { page: 1, limit: 1001 }))
      .toThrow('Limit must be between 1 and 1000');
  });

  it('should handle offset correctly for page 5, limit 20', () => {
    const users = createMockUsers(100);
    const result = paginate(users, { page: 5, limit: 20 });
    expect(result.data[0].id).toBe(users[80].id); // offset = 4 * 20
  });

  it('should return hasMore=false on last page', () => {
    const users = paginate(createMockUsers(25), { page: 2, limit: 20 });
    expect(users.pagination.hasMore).toBe(false);
  });
});
```

### 13.2 Sample Integration Test: Rate Limiting

```typescript
describe('Rate Limiting Integration', () => {
  it('should enforce per-endpoint limits (login: 5/min)', async () => {
    const requests = Array(6).fill().map(() =>
      apiClient.post('/api/v2/auth/login', validCredentials)
    );

    const results = await Promise.all(requests);
    const successes = results.filter(r => r.status === 200).length;
    const rateLimited = results.filter(r => r.status === 429).length;

    expect(successes).toBe(5);
    expect(rateLimited).toBe(1);
  });

  it('should return correct X-RateLimit headers', async () => {
    const response = await apiClient.get('/api/v2/users');
    expect(response.headers['x-ratelimit-limit']).toBe('100');
    expect(response.headers['x-ratelimit-remaining']).toBeLessThanOrEqual(100);
    expect(response.headers['x-ratelimit-reset']).toMatch(/\d{10}/); // unix timestamp
  });

  it('should reset limits after window expires', async () => {
    // Make 5 requests (hit limit)
    await makeRequests(5, '/api/v2/auth/login');

    // 6th request should fail
    let response = await apiClient.post('/api/v2/auth/login', validCredentials);
    expect(response.status).toBe(429);

    // Wait for window to reset (1 minute)
    jest.advanceTimersByTime(60000);

    // Request should succeed
    response = await apiClient.post('/api/v2/auth/login', validCredentials);
    expect(response.status).toBe(200);
  });
});
```

### 13.3 Sample E2E Test: User Registration Flow

```typescript
describe('User Registration E2E', () => {
  it('should complete full registration and login flow', async () => {
    const testUser = {
      email: `user-${Date.now()}@example.com`,
      password: 'SecurePassword123!',
      fullName: 'Test User',
    };

    // Register
    const registerRes = await apiClient.post('/api/v2/auth/register', testUser);
    expect(registerRes.status).toBe(201);
    expect(registerRes.body.user.id).toBeTruthy();
    expect(registerRes.body.user.email).toBe(testUser.email);

    // Login
    const loginRes = await apiClient.post('/api/v2/auth/login', {
      email: testUser.email,
      password: testUser.password,
    });
    expect(loginRes.status).toBe(200);
    expect(loginRes.body.token).toBeTruthy();
    expect(loginRes.body.refreshToken).toBeTruthy();

    // Access protected resource
    const profileRes = await apiClient.get('/api/v2/profile', {
      headers: { Authorization: `Bearer ${loginRes.body.token}` },
    });
    expect(profileRes.status).toBe(200);
    expect(profileRes.body.email).toBe(testUser.email);

    // Logout
    const logoutRes = await apiClient.post(
      '/api/v2/auth/logout',
      {},
      { headers: { Authorization: `Bearer ${loginRes.body.token}` } }
    );
    expect(logoutRes.status).toBe(200);

    // Token should be invalid now
    const invalidRes = await apiClient.get('/api/v2/profile', {
      headers: { Authorization: `Bearer ${loginRes.body.token}` },
    });
    expect(invalidRes.status).toBe(401);
  });
});
```

---

## 14. Conclusion

This comprehensive migration plan emphasizes rigorous testing at all levels, with clear validation gates preventing regressions and ensuring backward compatibility. By following this structured approach with 88%+ code coverage, staged deployment, and continuous monitoring, the REST API migration can be executed with minimal risk while maintaining service continuity for existing clients.

**Total Effort:** 3 months
**Test Suite Size:** ~250 unit tests, ~80 integration tests, ~20 E2E tests
**Target Coverage:** 88% overall
**Success Criterion:** Zero breaking changes, < 0.1% error rate post-rollout, 90%+ client migration within 3 months
