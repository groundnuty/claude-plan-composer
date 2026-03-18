# Plan

## REST API v1→v2 Migration for User Management Service
### Focus: Testing Strategy, Coverage, and Validation Gates
**Timeline**: 3-month transition with full backward compatibility

---

## 1. Executive Summary

**Objective**: Migrate user management API from v1 to v2 while maintaining backward compatibility for 3 months. V2 introduces pagination, rate limiting, and improved error responses.

**Success Criteria**:
- 95%+ unit test coverage on v2 endpoints
- 100% backward compatibility tests passing
- Zero production incidents during migration
- P99 latency maintained <200ms
- All validation gates pass before phase transitions

---

## 2. Migration Architecture & Design

### 2.1 Versioning Strategy

**Approach**: URL path versioning for explicit separation and easy monitoring

```
v1: GET  /api/v1/users
v2: GET  /api/v2/users
```

**Rationale**:
- Clear routing and metrics separation
- Allows independent scaling
- Explicit version in logs and APM
- Easier rollback decisions

### 2.2 V2 Endpoints & Features

#### 2.2.1 User Registration
```
POST /api/v2/users/register
├─ Input validation (schema & cross-field)
├─ Rate limiting per IP: 5 reqs/hour
├─ Response: 201 Created with pagination metadata
└─ Error codes: 400 (validation), 429 (rate limit), 409 (conflict)
```

#### 2.2.2 User Authentication
```
POST /api/v2/auth/login
├─ Input validation (email, password)
├─ Rate limiting per IP: 10 failed attempts/15min → 429
├─ Response: 200 OK + JWT + pagination metadata
└─ Improved error: "Invalid credentials" (not specific about email/password)
```

#### 2.2.3 Profile Management
```
GET    /api/v2/users/{id}/profile          [+ pagination]
PUT    /api/v2/users/{id}/profile          [atomic updates]
DELETE /api/v2/users/{id}/profile          [soft delete with audit trail]
```

#### 2.2.4 List Users (New)
```
GET /api/v2/users?page=1&limit=20&sort=created_at&order=desc
├─ Cursor-based pagination (preferred over offset)
├─ Default limit: 20, max: 100
├─ Response headers: X-Total-Count, X-Page, X-Has-Next
└─ Rate limiting: 100 reqs/minute per API key
```

### 2.3 Error Response Format

**V1 (Legacy)**:
```json
{
  "error": "Invalid input",
  "status": 400
}
```

**V2 (Improved)**:
```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Invalid input",
    "details": [
      {
        "field": "email",
        "issue": "invalid_email",
        "context": "Email must be a valid format"
      }
    ],
    "timestamp": "2026-03-17T10:30:00Z",
    "request_id": "req_abc123xyz"
  }
}
```

**Standard Error Codes**:
- `VALIDATION_ERROR` (400)
- `AUTHENTICATION_FAILED` (401)
- `FORBIDDEN` (403)
- `NOT_FOUND` (404)
- `CONFLICT` (409)
- `RATE_LIMITED` (429)
- `INTERNAL_ERROR` (500)

### 2.4 Rate Limiting Design

**Algorithm**: Token bucket (distributed via Redis)

**Limits**:
| Endpoint | Public | Authenticated |
|----------|--------|---------------|
| POST /register | 5/hour/IP | N/A |
| POST /login | 10/15min/IP | N/A |
| GET /users | 100/min/key | 1000/min/key |
| PUT /users/{id} | N/A | 100/min/key |
| DELETE /users/{id} | N/A | 50/min/key |

**Response Headers**:
```
X-RateLimit-Limit: 100
X-RateLimit-Remaining: 87
X-RateLimit-Reset: 1679392800
```

---

## 3. Testing Strategy

### 3.1 Test Pyramid & Allocation

```
     /\
    /  \  E2E Tests (10%)
   /----\
  /      \  Integration Tests (25%)
 /--------\
/          \ Unit Tests (65%)
```

**Total Target**: 500+ tests
- Unit: 325 tests (95%+ coverage)
- Integration: 125 tests (all endpoints)
- E2E: 50 tests (critical user journeys)

### 3.2 Unit Testing (65%)

#### 3.2.1 Endpoint Handler Tests
**File**: `test/handlers/v2.users.test.ts`

**Coverage**: 95%+

**Test Structure**:
```typescript
describe('POST /api/v2/users/register', () => {

  // Valid input paths
  describe('Valid Input', () => {
    test('should register user and return 201')
    test('should hash password before storing')
    test('should send verification email')
    test('should assign unique user_id')
  })

  // Input validation
  describe('Input Validation', () => {
    test('should reject missing email')
    test('should reject invalid email format')
    test('should reject weak passwords')
    test('should reject duplicate emails')
    test('should reject whitespace-only fields')
  })

  // Rate limiting
  describe('Rate Limiting', () => {
    test('should allow 5 reqs/hour per IP')
    test('should return 429 on 6th request within hour')
    test('should reset limit after window expires')
    test('should track by IP when unauthenticated')
  })

  // Error handling
  describe('Error Handling', () => {
    test('should return 400 with validation error details')
    test('should return 409 when email exists')
    test('should return 500 with request_id on server error')
    test('should not expose internal error messages')
  })

  // Edge cases
  describe('Edge Cases', () => {
    test('should handle concurrent registrations (same email)')
    test('should handle database connection timeout')
    test('should handle email service failure (queue for retry)')
  })
})
```

**Coverage Metrics**:
- Statements: ≥95%
- Branches: ≥92% (harder to cover all error paths)
- Functions: ≥95%
- Lines: ≥95%

**Critical Coverage Areas**:
1. All error codes (400, 401, 403, 404, 409, 429, 500)
2. Rate limiting logic (token bucket state)
3. Pagination (cursor generation, ordering, limits)
4. Input validation (schema + business rules)
5. Concurrent operations (race conditions)

#### 3.2.2 Pagination Tests
**File**: `test/pagination/cursor.test.ts`

```typescript
describe('Cursor-Based Pagination', () => {
  test('should encode cursor correctly')
  test('should decode cursor without tampering')
  test('should generate next_cursor only if more results exist')
  test('should handle empty result sets')
  test('should maintain consistent sort order')
  test('should handle max limit boundary (100)')
  test('should apply default limit (20)')
  test('should reject invalid cursor (malformed)')
  test('should reject invalid cursor (from different query)')
})
```

#### 3.2.3 Rate Limiter Tests
**File**: `test/rate-limiting/token-bucket.test.ts`

```typescript
describe('Token Bucket Rate Limiter', () => {
  test('should initialize with full bucket')
  test('should consume tokens correctly')
  test('should return remaining and reset time')
  test('should handle multiple clients independently')
  test('should refill tokens at correct rate')
  test('should handle Redis connection failure gracefully')
  test('should perform distributed operation atomically')
  test('should handle clock skew (system time changes)')
})
```

#### 3.2.4 Error Formatting Tests
**File**: `test/errors/response-format.test.ts`

```typescript
describe('Error Response Format', () => {
  test('should include request_id in all errors')
  test('should include timestamp in ISO 8601 format')
  test('should not expose stack traces to client')
  test('should provide field-level details for validation errors')
  test('should mask sensitive information')
  test('should include recovery hints for certain errors')
})
```

### 3.3 Integration Testing (25%)

#### 3.3.1 End-to-End Flow Tests
**File**: `test/integration/user-flows.test.ts`

```typescript
describe('User Registration + Auth Flow', () => {
  test('register → email verification → login → access profile')
  test('should fail login before email verification')
  test('should update profile after login')
  test('should enforce rate limits across calls')
  test('should maintain session state correctly')
})

describe('Rate Limiting Across Endpoints', () => {
  test('register rate limit separate from login rate limit')
  test('rate limit per IP for unauthenticated calls')
  test('rate limit per API key for authenticated calls')
})
```

#### 3.3.2 Database Integration Tests
**File**: `test/integration/database.test.ts`

```typescript
describe('Database Operations', () => {
  describe('User Creation', () => {
    test('should store hashed password (never plaintext)')
    test('should enforce unique email constraint')
    test('should create audit trail entry')
    test('should handle concurrent inserts (transaction)')
  })

  describe('Pagination', () => {
    test('should retrieve page 1 with 20 items')
    test('should maintain order across pages')
    test('should handle deleted users (soft delete)')
  })

  describe('Transaction Rollback', () => {
    test('should rollback all changes on error')
    test('should not leave partial data on failure')
  })
})
```

#### 3.3.3 External Service Mocking
**File**: `test/integration/external-services.test.ts`

```typescript
describe('Email Service Integration', () => {
  test('should queue verification email asynchronously')
  test('should retry on transient failures')
  test('should not block registration on email timeout')
})

describe('Session/Token Service', () => {
  test('should generate valid JWT with correct claims')
  test('should validate JWT on protected endpoints')
  test('should refresh expired tokens correctly')
})
```

### 3.4 E2E Testing (10%)

#### 3.4.1 Critical User Journeys
**File**: `test/e2e/critical-paths.test.ts`

```typescript
describe('E2E: New User Registration', () => {
  test('complete registration → email verification → first login → profile view')

  // Uses real database + services (or staging)
  // No mocks
  // Validates complete request → response cycle
  // Checks side effects (database, email, logs)
})

describe('E2E: Existing User Login + Pagination', () => {
  test('login → view users list (pagination) → update profile')
  // Tests cursor pagination with real data
  // Validates response headers (X-Total-Count, etc.)
})

describe('E2E: Rate Limiting Enforcement', () => {
  test('hit rate limit → get 429 → wait → retry succeeds')
  // Real rate limiter state
  // Validates Redis interaction
})
```

#### 3.4.2 Backward Compatibility Tests (Critical)
**File**: `test/compatibility/v1-compatibility.test.ts`

```typescript
describe('V1 API Backward Compatibility', () => {
  describe('POST /api/v1/users (register)', () => {
    test('should still work exactly as before')
    test('should return v1 error format')
    test('should not apply v2-only features')
  })

  describe('POST /api/v1/auth/login', () => {
    test('should work with v1 response format')
    test('should not include v2 pagination metadata')
  })

  describe('GET /api/v1/users/{id}/profile', () => {
    test('should return v1 format (no pagination)')
  })

  // Cross-version scenarios
  describe('Mixed v1 + v2 Usage', () => {
    test('user registered via v1 can login via v2')
    test('user password changed via v1 works in v2')
    test('v1 and v2 share same database')
  })
})
```

### 3.5 Validation Gate Tests

#### 3.5.1 Pre-Deployment Smoke Tests
**File**: `test/gates/smoke.test.ts`

```typescript
describe('Smoke Tests (Pre-Deployment)', () => {
  test('v2 register endpoint is healthy')
  test('v2 login endpoint is healthy')
  test('v2 profile endpoint is healthy')
  test('database connection works')
  test('Redis connection works')
  test('rate limiter responds <10ms')
})
```

#### 3.5.2 Regression Tests
**File**: `test/gates/regression.test.ts`

```typescript
describe('Regression Tests (Against Baseline)', () => {
  // Compare v2 behavior against v1 baseline
  test('v1 register response hasn\'t changed')
  test('v1 login latency hasn\'t regressed')
  test('v1 error messages unchanged')
  test('v2 pagination doesn\'t cause N+1 queries')
})
```

#### 3.5.3 Performance & Load Tests
**File**: `test/gates/performance.test.ts`

```typescript
describe('Performance Gates', () => {
  test('register endpoint: P99 latency < 200ms')
  test('login endpoint: P99 latency < 150ms')
  test('get profile: P99 latency < 100ms')
  test('list users (pagination): P99 latency < 300ms')
  test('rate limiter overhead < 5ms per request')
})
```

---

## 4. Coverage Requirements & Thresholds

### 4.1 Coverage by Module

| Module | Unit | Integration | E2E | Total | Gate |
|--------|------|-------------|-----|-------|------|
| Handlers | 95% | 100% | 80% | 95%+ | ✓ |
| Validators | 98% | - | - | 98% | ✓ |
| Rate Limiting | 93% | 95% | 90% | 93%+ | ✓ |
| Pagination | 95% | 95% | 100% | 95%+ | ✓ |
| Auth/JWT | 92% | 95% | 80% | 92%+ | ✓ |
| Database | 90% | 98% | 100% | 95%+ | ✓ |
| Error Handling | 96% | 98% | 90% | 96%+ | ✓ |
| **TOTAL** | **94%** | **96%** | **89%** | **94%+** | **✓** |

### 4.2 Coverage Metrics Definition

- **Statements**: Every line of code executed
- **Branches**: Every `if/else`, ternary, switch case
- **Functions**: Every function/method called
- **Lines**: Every line with executable code

### 4.3 Coverage Exclusions (Pre-approved)

```typescript
// istanbul ignore next (Legitimate exclusions)
```

- Graceful degradation fallbacks (rarely tested in CI)
- Environment-specific code (dev-only logging)
- Unreachable error handlers (defensive programming)

### 4.4 Coverage Report Tools

**Primary**: `nyc` (Istanbul)
```bash
nyc report --reporter=html --reporter=lcov --reporter=text-summary
```

**HTML Report**: `coverage/index.html`
**LCOV Report**: `coverage/lcov.info` (integrates with CI/GitHub)

---

## 5. Validation Gates (Critical Path)

### 5.1 Gate 1: Unit Test Coverage (Pre-PR)

**Trigger**: Every commit to feature branch

**Requirements**:
```
✓ Unit test coverage ≥ 94%
✓ No untested error paths
✓ All new functions have tests
```

**Fail Criteria**:
- Coverage drops below threshold
- Critical path untested (e.g., rate limiting)
- New code added without tests

**Tool**: `nyc check-coverage` in CI pipeline

**Command**:
```bash
npm run test:unit && npm run coverage:check
```

### 5.2 Gate 2: Backward Compatibility (Pre-Merge)

**Trigger**: PR to main branch with v2 changes

**Requirements**:
```
✓ All v1 endpoints work identically
✓ v1 error format unchanged
✓ v1 latency baseline maintained
✓ Mixed v1+v2 requests don't conflict
```

**Test Command**:
```bash
npm run test:compatibility
```

**Report**: Must pass before merge; results in PR comment

### 5.3 Gate 3: Integration Tests (Pre-Merge)

**Trigger**: PR to main; requires staging environment

**Requirements**:
```
✓ All 125+ integration tests pass
✓ Database transactions work correctly
✓ Rate limiter state consistent
✓ Email service queuing works
```

**Test Command**:
```bash
ENVIRONMENT=staging npm run test:integration
```

**Failure Handling**:
- If fails: automatic PR block with logs
- Automatic rerun on code push

### 5.4 Gate 4: Smoke Tests (Pre-Deployment)

**Trigger**: Before canary deploy to production

**Requirements**:
```
✓ All endpoints respond with 200/201
✓ Rate limiter initialized
✓ Database connection pool ready
✓ All external service clients ready
```

**Test Command**:
```bash
npm run test:smoke -- --environment=production --wait 30000
```

**Execution**: ~2 minutes

### 5.5 Gate 5: Load Testing (Pre-Full-Deployment)

**Trigger**: Before rolling out to 100% traffic

**Requirements**:
```
✓ P99 latency < 200ms at 1000 RPS
✓ P99.9 latency < 500ms at 1000 RPS
✓ 0 errors at normal load (500 RPS, 5 min)
✓ Rate limiter sustains 1000 RPS
✓ Memory usage stable (no leaks)
```

**Tool**: `k6` load testing

**Test Command**:
```bash
k6 run tests/load/baseline.js --vus 100 --duration 5m
```

**Pass Criteria**:
- P99: < 200ms
- Error rate: < 0.1%
- Memory growth: < 50MB

### 5.6 Gate 6: Canary Metrics (Post-Deploy Stage 1)

**Trigger**: 10% traffic to v2 endpoint (day 1)

**Duration**: 24 hours

**Requirements**:
```
✓ Error rate: < 0.5% (vs baseline <0.1%)
✓ P99 latency: < 250ms
✓ No new exceptions in logs
✓ Database query time stable
✓ Rate limiter working correctly
```

**Monitoring Tools**:
- DataDog/New Relic dashboards
- Log aggregation (CloudWatch/ELK)
- APM traces (if error rate spikes)

**Failure Path**: Automatic rollback to v1

### 5.7 Gate 7: Production Readiness (Pre-Full-Deployment)

**Trigger**: After canary succeeds; before rolling to 100%

**Requirements**:
```
✓ Zero critical bugs in canary
✓ No unexpected user complaints
✓ Runbooks reviewed + on-call trained
✓ Rollback tested in production-like env
✓ Data consistency verified
```

**Manual Review**: On-call engineer + product

---

## 6. Migration Timeline & Phases

### Phase 1: Development (Weeks 1-2)

**Activities**:
- Design v2 API & data structures
- Implement handlers, validators, pagination, rate limiting
- Write 325 unit tests (95%+ coverage)
- Write 125 integration tests
- Setup CI pipeline with gates

**Validation Gates**:
- Gate 1: Unit coverage ≥ 94%
- Gate 2: Backward compatibility tests 100% pass

**Deliverables**:
- Feature branch with v2 implementation
- Test report (unit + integration)
- API documentation

### Phase 2: Staging & Testing (Weeks 3-4)

**Activities**:
- Deploy v2 to staging environment
- Run full integration test suite
- Run 50 E2E tests
- Conduct load testing (Gate 5)
- Train on-call team

**Validation Gates**:
- Gate 3: Integration tests 100% pass
- Gate 4: Smoke tests 100% pass
- Gate 5: Load testing success
- Manual security review

**Deliverables**:
- Load test report
- Security audit clearance
- Runbook for incidents

### Phase 3: Canary Deployment (Week 5)

**Activities**:
- Deploy v2 to production (10% traffic)
- Monitor for 24 hours (Gate 6)
- Gradually increase to 50% if healthy
- Monitor for 24 hours
- Prepare rollback plan

**Validation Gates**:
- Gate 6: Canary metrics pass
- Gate 7: Production readiness check
- Manual approval to proceed

**Rollback Criteria**:
- Error rate > 1%
- P99 latency > 300ms
- Any critical bugs
- Data corruption detected

### Phase 4: Gradual Rollout (Weeks 6-8)

**Timeline**:
- Day 1: 10% traffic
- Day 2-3: 50% traffic
- Day 4-7: 90% traffic
- Week 2-4: 100% traffic
- Week 4-12: v1 sunset period (deprecated but functional)

**Monitoring**: Continuous with alerts

**Communication**:
- Week 5: Send v1 deprecation notice to customers
- Week 8: Email reminder: v1 sunset in 4 weeks
- Week 10: Email reminder: v1 sunset in 2 weeks
- Week 12: Final notice: v1 shuts down tomorrow
- Week 13: Shut down v1 endpoints

### Phase 5: V1 Deprecation (Weeks 9-12)

**Activities**:
- Monitor any remaining v1 traffic
- Support customers migrating to v2
- Collect feedback and fix bugs
- Prepare for v1 shutdown

**Monitoring**: Weekly report on v1 traffic

### Phase 6: V1 Shutdown (Week 13)

**Activities**:
- Final backup of v1 data
- Remove v1 endpoint code
- Update documentation
- Post-mortem & lessons learned

---

## 7. Testing Environment Setup

### 7.1 Local Development

**Requirements**:
```bash
# Install dependencies
npm install

# Setup test database (in-memory or Docker)
docker run -d --name test-db -e POSTGRES_PASSWORD=test postgres:15

# Run all tests
npm run test

# Watch mode
npm run test:watch

# Coverage report
npm run coverage
```

**Tools**:
- Jest/Vitest: Test runner
- Faker.js: Seed data generation
- Testcontainers: Database/Redis containers
- nock/jest.mock(): HTTP mocking

### 7.2 CI/CD Pipeline

**GitHub Actions Workflow** (`.github/workflows/test.yml`):

```yaml
on: [push, pull_request]

jobs:
  test:
    runs-on: ubuntu-latest

    services:
      postgres:
        image: postgres:15
        env:
          POSTGRES_PASSWORD: test
      redis:
        image: redis:7

    steps:
      - uses: actions/checkout@v3

      - name: Setup Node
        uses: actions/setup-node@v3
        with:
          node-version: '18'

      - name: Install dependencies
        run: npm ci

      # GATE 1: Unit test coverage
      - name: Unit Tests + Coverage
        run: npm run test:unit && npm run coverage:check

      # GATE 2: Backward compatibility
      - name: Backward Compatibility Tests
        run: npm run test:compatibility

      # GATE 3: Integration tests
      - name: Integration Tests
        run: npm run test:integration

      # GATE 4: Smoke tests
      - name: Smoke Tests
        run: npm run test:smoke

      - name: Upload coverage
        uses: codecov/codecov-action@v3
        with:
          files: ./coverage/lcov.info
```

### 7.3 Staging Environment

**Setup**:
- Separate database (PostgreSQL)
- Separate Redis instance
- Load balancer with traffic splitting (for canary)
- Monitoring dashboards
- Log aggregation

**Test Execution**:
```bash
ENVIRONMENT=staging npm run test:e2e
ENVIRONMENT=staging npm run test:load
```

### 7.4 Test Data & Fixtures

**Seeding Strategy**:
```typescript
// tests/fixtures/user.fixtures.ts
export const createTestUser = async (overrides = {}) => ({
  email: faker.internet.email(),
  password: 'Test@1234',
  name: faker.person.fullName(),
  ...overrides,
})
```

**Reset Between Tests**:
```typescript
beforeEach(async () => {
  await db.truncate(['users', 'sessions', 'audit_logs'])
})
```

---

## 8. Monitoring & Alerting (During Migration)

### 8.1 Key Metrics to Track

**Performance**:
- P50, P95, P99 latency per endpoint
- Throughput (RPS)
- Error rate (4xx, 5xx)

**Business**:
- New user registrations (v1 vs v2)
- Login success rate
- Session churn
- User retention

**Technical**:
- Database connection pool utilization
- Redis memory usage
- Rate limiter accuracy
- Cache hit ratio

### 8.2 Alerting Thresholds

| Metric | Threshold | Action |
|--------|-----------|--------|
| Error rate > 1% | 5 min | Page on-call |
| P99 latency > 300ms | 5 min | Investigate |
| Database CPU > 80% | 5 min | Scale up |
| Rate limiter accuracy < 99.5% | 1 min | Rollback |

### 8.3 Dashboards

1. **V2 Deployment Dashboard**: Real-time v1 vs v2 metrics
2. **Rate Limiter Dashboard**: Token bucket state, rejections
3. **Pagination Dashboard**: Cursor generation, query times
4. **Error Dashboard**: Error codes, stack traces, request IDs

---

## 9. Rollback Plan

### 9.1 Immediate Rollback Triggers

- Error rate > 2% for > 5 minutes
- P99 latency > 500ms for > 5 minutes
- Data corruption detected
- Critical security issue discovered
- More than 2 SEVs in production

### 9.2 Rollback Procedure

**Step 1** (Seconds): Stop routing traffic to v2
```bash
# Load balancer: disable v2 in DNS or reverse proxy
# Or: feature flag in code
```

**Step 2** (Minutes): Verify v1 stability
```bash
# Monitor error rate dropping
# Verify login success rate recovering
```

**Step 3** (Hours): Root cause analysis
```bash
# Capture logs from v2 deployment
# Review error traces
# Check data consistency
```

**Step 4** (Daily): Fix and redeploy
```bash
# Fix identified issue
# Run full test suite (Gates 1-5)
# Retest canary (Gate 6) before proceeding
```

### 9.3 Data Consistency During Rollback

**Scenario**: User registers via v2, then rollback to v1

**Solution**:
- v2 data remains in database
- v1 code doesn't modify v2 records (read-only backward compat)
- After rollback investigation, can replay v2 if issue was code-only

**Database Migration** (if needed):
```sql
-- v2 adds: user_id_v2, registration_source, metadata_v2
-- v1 ignores these columns (backward compatible)
```

---

## 10. Success Metrics & Definition of Done

### 10.1 Development Phase Done

```
✓ Unit test coverage ≥ 94% (all 325 tests passing)
✓ Integration tests 100% passing (125 tests)
✓ Backward compatibility tests 100% passing
✓ All 7 validation gates passing
✓ API documentation complete
✓ Code review approved
```

### 10.2 Deployment Phase Done

```
✓ Canary deployed to 10% traffic for 24 hours
✓ All metrics within thresholds (Gate 6)
✓ Production readiness sign-off (Gate 7)
✓ Gradual rollout to 100% traffic over 1 week
✓ Zero critical incidents
✓ On-call team trained
```

### 10.3 Migration Phase Done

```
✓ v2 endpoints handling 100% of traffic
✓ v1 running in parallel (read-only or deprecated)
✓ All users successfully transitioned
✓ v1 sunset notice sent to remaining users
✓ Zero unhandled legacy traffic
```

### 10.4 Post-Migration Phase Done (Week 13+)

```
✓ v1 endpoints shut down
✓ v1 database archived
✓ Documentation updated (removing v1 refs)
✓ Lessons learned documented
✓ Team retrospective completed
```

---

## 11. Testing Checklist

### Before PR:
- [ ] All unit tests passing (npm run test:unit)
- [ ] Coverage report ≥ 94% (npm run coverage:check)
- [ ] No linting errors (npm run lint)
- [ ] Backward compatibility tests passing
- [ ] Manual API testing in Postman/curl

### Before Merge:
- [ ] PR approved by 2 reviewers
- [ ] All CI gates passing (1-4)
- [ ] Integration tests passing in CI
- [ ] Load test comparison against baseline
- [ ] Documentation updated

### Before Staging Deploy:
- [ ] Smoke tests passing
- [ ] Runbook reviewed
- [ ] On-call team briefed
- [ ] Rollback plan documented

### Before Production Canary:
- [ ] All staging tests passing
- [ ] Load tests successful (Gate 5)
- [ ] Manual security review passed
- [ ] Monitoring dashboards ready
- [ ] Alert thresholds tuned

### Before Full Rollout:
- [ ] Canary metrics healthy (24 hours)
- [ ] Zero critical bugs in canary
- [ ] Production readiness meeting approved
- [ ] Customer communication sent
- [ ] Deployment runbook walkthrough complete

---

## 12. Risk Mitigation

| Risk | Mitigation |
|------|-----------|
| Untested error paths | 95%+ unit coverage + mutation testing |
| Rate limiter edge cases | Redis cluster testing + clock skew tests |
| Pagination cursor tampering | Cryptographic signing + validation tests |
| Database deadlocks | Transaction tests with concurrent load |
| Data loss during rollback | Backup before each phase + test restore |
| Incomplete test coverage | Coverage gates in CI + code review checklist |
| Performance regression | Performance tests in Gates 4-5 + baseline tracking |
| Security vulnerabilities | OWASP Top 10 tests + penetration testing (staging) |

---

## 13. Conclusion

This migration strategy prioritizes **testing at every stage** with **automated validation gates** preventing bad deployments. The three-month transition window provides safety for customers while the comprehensive test suite (500+ tests, 94%+ coverage) ensures code quality. Success depends on passing all gates before advancing phases, with clear rollback paths available if production issues arise.
