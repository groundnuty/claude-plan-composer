# Plan: REST API v1 → v2 Migration with Testing-First Approach

## Executive Summary

Migrate user management REST API from v1 to v2 over a 3-month period, introducing pagination, rate limiting, and improved error handling while maintaining full backward compatibility. **Testing is a first-class concern**, with automated validation gates at every phase preventing regressions and ensuring safe rollout.

**Key Principle**: No code ships without passing comprehensive test suite + validation gates. Backward compatibility verified via contract testing and live traffic replay.

---

## 1. Current State Analysis (v1)

### v1 API Surface
```
POST   /api/v1/users/register
POST   /api/v1/users/login
GET    /api/v1/users/me
PATCH  /api/v1/users/me
POST   /api/v1/users/logout
GET    /api/v1/users/:id (admin only)
GET    /api/v1/users (admin, no pagination)
DELETE /api/v1/users/:id (admin only)
```

### Current Limitations
- **No pagination**: `/api/v1/users` returns all records (unbounded)
- **No rate limiting**: vulnerable to brute force & DoS
- **Poor error responses**: inconsistent status codes, minimal error details
- **No versioning in response schema**: breaking changes = API breaks
- **No transaction guarantees**: concurrent updates possible
- **No request tracking**: difficult to debug client issues

### Existing Test Coverage
- Unit tests: ~60% (controllers, services)
- Integration tests: ~40% (database, auth flows)
- No contract tests
- No backward compatibility tests
- Manual regression testing

---

## 2. v2 API Design

### v2 Endpoints with New Features
```
POST   /api/v2/users/register
       • rate-limited: 5 requests/hour per IP
       • improved error response (code, details, timestamp)

POST   /api/v2/users/login
       • rate-limited: 10 requests/hour per IP
       • exponential backoff after 3 failures

GET    /api/v2/users/me
       • unchanged from v1

PATCH  /api/v2/users/me
       • idempotency key support (Idempotency-Key header)

POST   /api/v2/users/logout
       • unchanged from v1

GET    /api/v2/users?page=1&page_size=20&sort=created_at
       • pagination: page, page_size, total_count, has_next
       • filtering: status, role, created_after
       • sorting: created_at, updated_at, email

GET    /api/v2/users/:id
       • unchanged behavior, better errors

DELETE /api/v2/users/:id
       • soft delete by default (flag: ?hard=true)
       • improved error responses
```

### Error Response v1 → v2
```yaml
# v1 (inconsistent)
POST /api/v1/users/register
← {"error": "Email already exists"}

# v2 (standardized)
POST /api/v2/users/register
← {
    "status": 409,
    "code": "EMAIL_ALREADY_EXISTS",
    "message": "User with this email already registered",
    "details": {
      "field": "email",
      "value": "user@example.com"
    },
    "timestamp": "2026-03-18T09:59:35Z",
    "request_id": "req_abc123def456"
  }
```

### Rate Limiting Headers (v2)
```
Response headers:
  RateLimit-Limit: 10
  RateLimit-Remaining: 8
  RateLimit-Reset: 1710916775

When limit exceeded:
  429 Too Many Requests
  Retry-After: 3600
```

---

## 3. Testing Strategy (CRITICAL - PRIMARY FOCUS)

### 3.1 Test Pyramid & Coverage Targets

```
       ▲
       │      E2E (5% - critical user journeys)
       │    ╱
       │   ╱  Integration (25% - API + DB + Auth)
       │  ╱
       │ ╱  Unit (70% - business logic, rate limit calc)
       │
       └─────────────────────────────────
```

**Coverage Targets**:
- **Line coverage**: 85% minimum (v1 baseline: 60%)
- **Branch coverage**: 75% minimum (v1 baseline: 45%)
- **Route coverage**: 100% (all endpoints tested)
- **Error path coverage**: 100% (every error condition)

### 3.2 Unit Test Suite (Target: 150 tests)

#### Controller Tests (40 tests)
```typescript
// test/unit/controllers/users.v2.test.ts

describe('UsersControllerV2', () => {
  describe('POST /api/v2/users/register', () => {
    it('creates user with valid email/password', () => {
      // Assert: user created, password hashed, 201 response
    })
    it('rejects duplicate email with 409', () => {
      // Assert: error code EMAIL_ALREADY_EXISTS
    })
    it('rejects invalid email with 400', () => {
      // Assert: validation error details
    })
    it('enforces rate limit 5/hour per IP', () => {
      // 6th request → 429, RateLimit-* headers
    })
    it('includes request_id in error response', () => {
      // Assert: response.body.request_id exists
    })
  })

  describe('GET /api/v2/users (pagination)', () => {
    it('returns page_size items with page=1', () => {
      // 20 default, respects limit
    })
    it('calculates total_count correctly', () => {
      // With 95 users: total_count=95, page_size=20
    })
    it('sets has_next=true when more pages exist', () => {
      // Assert: has_next === true for page=1 of 5
    })
    it('filters by status=active', () => {
      // Only returns active users
    })
    it('sorts by created_at DESC', () => {
      // Assert: first user.created_at > last user.created_at
    })
    it('rejects invalid page_size (>100)', () => {
      // 400 error, field validation error
    })
  })

  describe('PATCH /api/v2/users/me (idempotency)', () => {
    it('updates profile with valid data', () => {
      // Standard update
    })
    it('returns same response for duplicate Idempotency-Key', () => {
      // 2nd request with same key → same response, no DB write
    })
    it('rejects different data with same Idempotency-Key', () => {
      // 422 Unprocessable Entity
    })
    it('expires idempotency key after 24h', () => {
      // After 24h, key can be reused
    })
  })
})
```

#### Service Tests (50 tests)
```typescript
// test/unit/services/rate-limiter.test.ts

describe('RateLimiter', () => {
  describe('check(key, limit, window)', () => {
    it('increments counter on each call', () => {
      // counter: 1 → 2 → 3
    })
    it('resets counter after window expires', () => {
      // 5s window, wait 6s, counter resets
    })
    it('returns remaining quota', () => {
      // limit=10, calls=3, remaining=7
    })
    it('blocks after limit exceeded', () => {
      // 10 calls, 11th rejected
    })
    it('handles concurrent requests correctly', () => {
      // 10 concurrent requests, last one rejected
    })
    it('supports exponential backoff multiplier', () => {
      // After 3 failures, 4th attempt blocked 2x longer
    })
  })
})

// test/unit/services/pagination.test.ts

describe('Pagination', () => {
  describe('paginate(items, page, pageSize)', () => {
    it('calculates offset correctly', () => {
      // page=2, pageSize=20, offset=20
    })
    it('handles page=0 (treat as page=1)', () => {
      // offset=0
    })
    it('caps pageSize at maximum', () => {
      // requested=200, max=100, actual=100
    })
    it('calculates has_next correctly', () => {
      // total=95, page=4, pageSize=20, has_next=false
    })
    it('returns cursor token for keyset pagination', () => {
      // cursor='eyJpZCI6IjEyMyJ9'
    })
  })
})
```

#### Error Handling Tests (30 tests)
```typescript
// test/unit/errors/response-formatter.test.ts

describe('ErrorResponseFormatter', () => {
  it('formats 400 validation error with field details', () => {
    // Assert: code, message, details.field, details.value
  })
  it('formats 409 conflict with context', () => {
    // Assert: EMAIL_ALREADY_EXISTS with current email
  })
  it('formats 429 rate limit with Retry-After', () => {
    // Assert: 429, message, Retry-After header
  })
  it('formats 500 internal error with request_id', () => {
    // Assert: generic message, request_id, no internals
  })
  it('includes timestamp in ISO 8601 format', () => {
    // Assert: timestamp matches /^\d{4}-\d{2}-\d{2}T/
  })
})
```

#### Backward Compatibility Tests (30 tests)
```typescript
// test/unit/compatibility/response-schema.test.ts

describe('ResponseSchema Compatibility', () => {
  it('v1 error response is valid JSON', () => {
    // Assert: parses without error
  })
  it('v2 error response includes v1 fields', () => {
    // Assert: .status, .code compatible with v1
  })
  it('v1 user object subset of v2', () => {
    // Assert: all v1 fields present in v2
  })
  it('null/undefined fields handled consistently', () => {
    // v1 vs v2 both omit vs include null
  })
})
```

### 3.3 Integration Test Suite (Target: 50 tests)

#### Database Integration (15 tests)
```typescript
// test/integration/db/users.integration.test.ts

describe('Users Repository (v2)', () => {
  beforeEach(async () => {
    // Spin up test DB, seed 10 users
    await db.migrate()
    await db.seed(USERS_FIXTURE)
  })

  afterEach(async () => {
    // Cleanup, reset sequences
    await db.truncate()
  })

  describe('findPaginated(filters, page, pageSize)', () => {
    it('returns correct page with offset', async () => {
      // Assert: page=2, size=3, gets users 4-6
    })
    it('applies filters AND conditions', async () => {
      // status=active AND role=user
    })
    it('calculates total_count from unfiltered set', async () => {
      // filters reduce results but total_count shows full set
    })
    it('handles pagination with concurrent inserts', async () => {
      // Simulate insert during pagination
    })
  })

  describe('idempotent PATCH (users/:id)', () => {
    it('stores idempotency key + response', async () => {
      // Assert: table user_idempotency_keys exists
    })
    it('returns cached response on duplicate key', async () => {
      // 2nd request same key → same response
    })
    it('expires key after 24h', async () => {
      // SELECT FROM user_idempotency_keys expired
    })
  })
})
```

#### API Integration (20 tests)
```typescript
// test/integration/api/users.v2.integration.test.ts

describe('UsersAPI v2 (with real server)', () => {
  let server, testUserToken

  beforeEach(async () => {
    server = await startTestServer()
    testUserToken = await registerAndLogin()
  })

  afterEach(async () => {
    await server.close()
  })

  describe('End-to-end registration → login → profile update', () => {
    it('completes happy path with v2 endpoints', async () => {
      // 1. POST /api/v2/users/register
      // 2. POST /api/v2/users/login
      // 3. GET /api/v2/users/me
      // 4. PATCH /api/v2/users/me
      // Assert: all 200/201 responses
    })
    it('rate limit: register blocked after 5 attempts', async () => {
      // 5 register attempts OK, 6th returns 429
    })
    it('rate limit: login exponential backoff after 3 failures', async () => {
      // 1st failed: immediate retry OK
      // 4th failed: 2x backoff required
    })
  })

  describe('Pagination integration', () => {
    it('returns links for next/prev pages', async () => {
      // Assert: response includes _links.next, _links.prev
    })
    it('keyset pagination cursor valid across requests', async () => {
      // Get cursor from page 1, use for page 2
    })
  })

  describe('Error handling integration', () => {
    it('validation error includes field + value', async () => {
      // POST invalid email → code, message, details.field
    })
    it('409 conflict shows existing resource', async () => {
      // Duplicate email → includes existing user ID in details
    })
  })
})
```

#### Authentication & Authorization (15 tests)
```typescript
// test/integration/auth/auth.v2.integration.test.ts

describe('Auth Flows v2', () => {
  it('JWT token valid after login', async () => {
    // decode(token), assert sub, iat, exp
  })
  it('expired token rejected with 401', async () => {
    // Set token exp to past, assert 401
  })
  it('admin endpoints require admin role', async () => {
    // GET /api/v2/users without admin → 403
  })
  it('soft delete respects permission', async () => {
    // Admin can soft delete, user cannot
  })
})
```

### 3.4 Contract Testing (Consumer-Driven, 25 tests)

**Purpose**: Ensure v1 clients don't break when v2 is deployed. Clients are contracts.

```typescript
// test/contract/v1-client-contracts.test.ts

describe('v1 Client Contracts (backward compatibility)', () => {
  /**
   * v1 clients EXPECT:
   * - POST /api/v1/users/register returns 201 with {id, email, created_at}
   * - GET /api/v1/users/:id returns 200 with user object
   * - 4xx errors return status code + message field
   */

  describe('Contract: POST /api/v1/users/register', () => {
    it('returns 201 with id, email, created_at', async () => {
      const res = await client.post('/api/v1/users/register', {
        email: 'test@example.com',
        password: 'Test123!'
      })
      assert.equal(res.status, 201)
      assert.ok(res.body.id)
      assert.ok(res.body.email)
      assert.ok(res.body.created_at)
    })
    it('includes status field (v1 contract)', async () => {
      // v1 clients may read .status, cannot break
      const res = await client.post('/api/v1/users/register', {...})
      assert.ok(typeof res.body.status !== 'undefined')
    })
  })

  describe('Contract: GET /api/v1/users/:id', () => {
    it('returns user with all v1 fields', async () => {
      // Verify: id, email, name, created_at, updated_at
    })
    it('returns 404 for missing user', async () => {
      // Not 410 Gone, must be 404 to match v1
    })
  })

  describe('Contract: Error responses', () => {
    it('4xx always includes message field', async () => {
      // v1 clients read response.message
    })
    it('5xx always includes error_id for debugging', async () => {
      // Traceable errors
    })
  })
})
```

### 3.5 Backward Compatibility Testing via Traffic Replay (E2E)

**Purpose**: Record v1 traffic in production, replay against v2 to validate responses.

```typescript
// test/e2e/traffic-replay.test.ts

describe('Traffic Replay: v1 → v2', () => {
  /**
   * Approach:
   * 1. Record 1000 v1 API requests from prod (1 week)
   * 2. Replay against v2 staging
   * 3. Assert: response code 200/201 ≥ 95% (allow minor diffs)
   * 4. Assert: response body schema matches v1
   */

  let trafficLog

  beforeAll(async () => {
    trafficLog = await loadTrafficLog('prod-v1-traffic-2026-03-18.ndjson')
    // 1000 real requests: POST /api/v1/users/register, GET /api/v1/users/:id, etc.
  })

  it('replays 1000 requests, ≥95% success rate', async () => {
    const results = await replayTraffic(trafficLog, {
      baseURL: 'http://localhost:3000',
      concurrency: 10,
      timeout: 5000
    })

    const successRate = results.success / results.total
    assert.ok(successRate >= 0.95, `only ${successRate*100}% passed`)

    // Log failures for investigation
    results.failures.forEach(f => {
      console.log(`REPLAY FAIL: ${f.method} ${f.path} - ${f.reason}`)
    })
  })

  it('response schema matches v1 for all endpoints', async () => {
    const schemas = await loadV1Schemas()

    for (const request of trafficLog.slice(0, 100)) {
      const response = await replay(request)
      const schema = schemas[`${request.method} ${request.path}`]
      assert.ok(validate(response.body, schema))
    }
  })
})
```

### 3.6 Load & Stress Testing (Rate Limiter)

**Purpose**: Validate rate limiting works correctly under load.

```typescript
// test/load/rate-limiter.load.test.ts

describe('Rate Limiter Load Tests', () => {
  it('handles 100 concurrent register attempts, limits to 5/hour', async () => {
    const results = await Promise.allSettled(
      Array(100).fill().map(() =>
        client.post('/api/v2/users/register', {...})
      )
    )

    const successes = results.filter(r => r.value?.status === 201).length
    const rateLimited = results.filter(r => r.value?.status === 429).length

    assert.equal(successes, 5, 'exactly 5 register succeeds')
    assert.equal(rateLimited, 95, 'exactly 95 rate limited')
  })

  it('reset rate limit after window expires', async () => {
    await makeRequests(5) // limit hit
    assert.equal(await testRequest().status, 429)

    await sleep(3600000 + 1000) // wait 1h + 1s
    assert.equal(await testRequest().status, 201) // succeeds
  })
})
```

### 3.7 Regression Test Suite (Golden Baselines)

**Purpose**: Detect unintended behavior changes.

```typescript
// test/regression/golden-baselines.test.ts

describe('Regression: Golden Baselines', () => {
  /**
   * Baselines captured from v1 (current prod):
   * 1. Response latency p95 < 200ms
   * 2. Database query count per endpoint (N ± 1)
   * 3. JWT token size < 500 bytes
   * 4. Pagination cursor format consistency
   */

  const baselines = loadBaselines('baselines.json')

  it('GET /api/v2/users p95 latency < 200ms', async () => {
    const latencies = []
    for (let i = 0; i < 100; i++) {
      const start = Date.now()
      await client.get('/api/v2/users')
      latencies.push(Date.now() - start)
    }

    const p95 = percentile(latencies, 95)
    assert.ok(p95 < baselines.endpoints['/api/v2/users'].latency_p95)
  })

  it('login does not increase DB query count', async () => {
    const queries = captureQueries(async () => {
      await client.post('/api/v2/users/login', {...})
    })

    assert.equal(
      queries.length,
      baselines.endpoints.login.query_count,
      'query count regression'
    )
  })
})
```

### 3.8 Security-Specific Tests (15 tests)

```typescript
// test/security/security.test.ts

describe('Security Tests', () => {
  it('rate limit bypasses prevent header spoofing', async () => {
    // Fake X-Forwarded-For to bypass IP-based rate limit
    const res = await client.post('/api/v2/users/register', {...}, {
      headers: { 'X-Forwarded-For': '192.0.2.1' }
    })
    // Assert: rate limit still applies per actual IP
  })

  it('password never logged in errors or logs', async () => {
    const logs = captureLogger(async () => {
      await client.post('/api/v2/users/register', {
        email: 'test@example.com',
        password: 'SecretPass123'
      })
    })

    assert.ok(!logs.includes('SecretPass123'))
  })

  it('idempotency key length validated', async () => {
    const res = await client.patch('/api/v2/users/me', {...}, {
      headers: { 'Idempotency-Key': 'x'.repeat(10000) }
    })
    assert.equal(res.status, 400)
  })

  it('SQL injection in pagination params blocked', async () => {
    const res = await client.get(
      "/api/v2/users?sort=created_at'; DROP TABLE users;--"
    )
    assert.equal(res.status, 400)
  })
})
```

---

## 4. Test Coverage & Validation Gates

### 4.1 Automated Coverage Gates (CI/CD)

**All code must pass before merge:**

```yaml
# .github/workflows/test.yml
test-gates:
  coverage:
    line: 85%        # fail build if < 85%
    branch: 75%      # fail build if < 75%
    function: 90%    # fail build if < 90%

  test-results:
    min-pass-rate: 99%         # fail if >1% tests fail
    unit-test-count: ≥150      # enforce test count
    integration-test-count: ≥50

  performance:
    endpoint-p95-latency: <200ms  # monitor regression
    error-rate: <0.1%             # 99.9% success in tests

  security:
    no-secrets-in-logs: true
    no-vulnerable-deps: true
    sast-scan: clean
```

### 4.2 Manual Validation Gates (Code Review Checklist)

Before PRs are merged, reviewer must verify:

```markdown
## Code Review Validation Gate (v1 → v2 Migration)

### Testing
- [ ] All unit tests pass (`npm test -- unit`)
- [ ] All integration tests pass (`npm test -- integration`)
- [ ] Contract tests pass for v1 clients (`npm test -- contract`)
- [ ] Traffic replay ≥95% success rate
- [ ] New endpoints have 100% code coverage
- [ ] Error paths tested (validation, 409, 429, 5xx)
- [ ] Rate limiting tested (normal + edge cases)
- [ ] Pagination tested (page 1, last page, empty result)
- [ ] Idempotency tested (duplicate key scenarios)

### Backward Compatibility
- [ ] v1 response schema still valid for all endpoints
- [ ] No removed fields from v1 responses
- [ ] v1 error contract satisfied (status, message)
- [ ] v1 clients can still authenticate

### Performance
- [ ] No query count regression (baseline check)
- [ ] Pagination latency <200ms p95
- [ ] Rate limiter memory bounded (no leak)

### Security
- [ ] No secrets in error messages
- [ ] Rate limiter works correctly (header spoofing tested)
- [ ] SQL injection attempts blocked
- [ ] Auth token validation tested

### Documentation
- [ ] API docs updated with v2 examples
- [ ] Breaking changes (if any) documented
- [ ] Migration guide provided for clients
```

### 4.3 Staging Validation Gate (Before Production)

Before deploying v2 to production, run full E2E suite:

```bash
# 1. Deploy v2 to staging
# 2. Run all test suites
npm run test:all

# 3. Traffic replay (1000 real requests from prod logs)
npm run test:replay

# 4. Load test (spike testing)
npm run test:load

# 5. Smoke tests (manual critical paths)
npm run test:smoke

# 6. Performance baseline (capture v2 metrics)
npm run test:baseline:capture

# 7. All must PASS before production deployment
```

### 4.4 Production Canary Gate

Deploy v2 to 10% traffic first:

```yaml
monitoring-gates:
  error-rate:
    alert: if > 1.0% (prod baseline 0.1%)
    rollback: if > 5.0%

  latency:
    alert: if p95 > 250ms (baseline 200ms)
    rollback: if p95 > 500ms

  rate-limit-accuracy:
    alert: if false positives > 0.1%
    rollback: if > 1.0%

  backward-compatibility:
    alert: if v1 client errors increase
    rollback: automatic

  duration: 24 hours before 100% rollout
```

---

## 5. Implementation Timeline (3 months)

### Phase 1: Development & Testing (Weeks 1-4)

**Goal**: v2 code ready, comprehensive tests written, 0 defects.

#### Week 1: Architecture & Test Planning
- [ ] Finalize v2 API design doc
- [ ] Create test strategy doc (this plan)
- [ ] Setup test infrastructure (test DB, fixtures, CI)
- [ ] Create 50% of unit tests (scaffolding + happy paths)

#### Week 2: v2 Implementation
- [ ] Implement rate limiter service + tests (40 tests)
- [ ] Implement pagination + tests (30 tests)
- [ ] Implement idempotency middleware + tests (15 tests)
- [ ] Implement v2 error formatter + tests (25 tests)
- [ ] **Coverage gate**: 75% line coverage achieved

#### Week 3: Integration & Contract Testing
- [ ] Implement all v2 endpoints (register, login, users list, update, delete)
- [ ] Write integration tests (50 tests)
- [ ] Write contract tests for v1 compatibility (25 tests)
- [ ] Write traffic replay tests
- [ ] **Coverage gate**: 85% line coverage achieved

#### Week 4: Load Testing & Hardening
- [ ] Load test rate limiter (concurrent requests)
- [ ] Load test pagination (large result sets)
- [ ] Security tests (15 tests: SQL injection, secret leakage, etc.)
- [ ] Performance regression tests (baseline capture)
- [ ] **All gates pass**: 85% coverage, 100% E2E success

**Deliverable**: v2 branch with 300+ tests, ready for staging.

---

### Phase 2: Staging & Validation (Weeks 5-8)

**Goal**: v2 proven stable in staging, backward compatibility verified, ready for canary.

#### Week 5: Staging Deployment
- [ ] Deploy v2 alongside v1 to staging
- [ ] Run full test suite on staging (300+ tests)
- [ ] Run traffic replay (1000 prod requests)
- [ ] Monitor error rate, latency (should match v1)
- [ ] Create runbooks for common issues

#### Week 6: Canary Testing (10% traffic)
- [ ] Deploy v2 canary to production (10% traffic)
- [ ] Monitor: error rate, latency, rate limiter accuracy
- [ ] Validate: v1 clients unaffected
- [ ] If issues: rollback immediately, investigate
- [ ] Daily review: error logs, user feedback

#### Week 7: Expanded Canary (50% traffic)
- [ ] Increase v2 traffic to 50%
- [ ] Same monitoring + validation
- [ ] Performance baseline confirmed (p95 <200ms)
- [ ] Zero regression bugs in v2

#### Week 8: Full Rollout (100% traffic)
- [ ] v2 handles 100% traffic
- [ ] v1 still running (dual deployment)
- [ ] All monitoring green
- [ ] Ready to deprecate v1

**Deliverable**: v2 proven stable in production, backward compatibility verified.

---

### Phase 3: Deprecation & Cleanup (Weeks 9-12)

**Goal**: Migrate clients from v1 → v2, eventually sunset v1.

#### Week 9: Deprecation Announcement
- [ ] Announce v1 EOL date (Week 12 end)
- [ ] Send emails to all API clients
- [ ] Publish migration guide
- [ ] Offer support for migration questions

#### Week 10-11: Client Migration Support
- [ ] Monitor v1 usage declining
- [ ] Support incoming migration issues
- [ ] Create v1→v2 migration examples
- [ ] Run v1 usage analytics

#### Week 12: v1 Sunset
- [ ] All major clients migrated to v2
- [ ] Remove v1 code from main (keep in branch for 6 months)
- [ ] Remove v1 tests
- [ ] Final monitoring: error rate stable
- [ ] Decommission v1 servers (after 24h grace period)

**Deliverable**: v1 EOL, v2 stable, clients migrated.

---

## 6. Validation Gates by Phase

### Gate 1: Unit Tests Pass (Week 1)
```
PASS: 150 unit tests all green
PASS: 85% line coverage, 75% branch
FAIL: Block merge
```

### Gate 2: Integration Tests Pass (Week 3)
```
PASS: 50 integration tests all green
PASS: Contract tests for v1 (25 tests) all green
PASS: Traffic replay ≥95% success
FAIL: Block merge
```

### Gate 3: Security Tests Pass (Week 4)
```
PASS: 15 security tests all green
PASS: No secrets in logs
PASS: SQL injection blocked
FAIL: Block merge
```

### Gate 4: Staging Validation (Week 5)
```
PASS: Error rate ≤ 0.1% (matches v1)
PASS: Latency p95 <200ms (baseline)
PASS: 1000-request replay ≥95%
FAIL: Fix, re-test in staging
```

### Gate 5: Canary Validation (Week 6)
```
PASS: 24h no errors > baseline + 2σ
PASS: v1 client errors not increased
PASS: Rate limiter working correctly
FAIL: Rollback v2, investigate
```

### Gate 6: Production Rollout (Week 8)
```
PASS: 100% traffic on v2, all monitoring green
PASS: v1→v2 migration plan published
FAIL: Keep dual deployment longer
```

---

## 7. Rollback Strategy

### Immediate Rollback Triggers
- Error rate > 5% (vs. 0.1% baseline)
- Latency p95 > 500ms (vs. 200ms baseline)
- Critical security breach
- Data corruption detected
- Rate limiter false positives > 1%

### Rollback Procedure
```bash
# 1. Detect issue (automated alert or manual)
# 2. Immediate action: shift traffic back to v1
kubectl set image deployment/api-v2 app=api:v1

# 3. Verify v1 stable (30s)
curl https://api.example.com/api/v1/users/me
# Should return 200 OK

# 4. Investigate root cause
# 5. Post-incident review

# 6. Re-test in staging before re-deploy
```

### Zero-Downtime Dual Deployment
During Weeks 5-8, both v1 and v2 run:
```
Request → Load Balancer
  → v1 (90%), v2 (10%)  [Week 6]
  → v1 (50%), v2 (50%)  [Week 7]
  → v1 (0%), v2 (100%)  [Week 8]
```

---

## 8. Monitoring & Observability

### Key Metrics to Track (v2 Deployment)

```
Application Metrics:
  - Request count by endpoint (POST /api/v2/users, etc.)
  - Response time (p50, p95, p99)
  - Error count by code (200, 201, 400, 409, 429, 500)
  - Rate limit: rejected requests (should match config)
  - Pagination: total_count accuracy, has_next correctness

Database Metrics:
  - Query count by endpoint (regression detection)
  - Query latency (pagination query performance)
  - Connection pool usage (no leaks)

Security Metrics:
  - Failed login attempts per IP
  - Rate limit accuracy (false positives/negatives)
  - Unusual pagination patterns (potential attack)

Business Metrics:
  - Registration success rate
  - User login success rate
  - Profile update success rate

Backward Compatibility:
  - v1 vs v2 error rate comparison
  - v1 client success rate (not increased errors)
  - Traffic distribution (% v1 vs v2)
```

### Logging & Tracing

```
Every request logged in NDJSON:
{
  "timestamp": "2026-03-18T10:00:00Z",
  "request_id": "req_abc123",
  "method": "POST",
  "path": "/api/v2/users/register",
  "status": 201,
  "latency_ms": 45,
  "version": "v2",
  "rate_limit_remaining": 4,
  "queries": 3,
  "user_id": "user_xyz"
}

Alerts:
  - error_rate > 1.0% (page oncall)
  - latency p95 > 250ms (warning)
  - rate limiter failing (critical)
  - v1 client error spike (warning)
```

---

## 9. Risks & Mitigation

### Risk 1: Backward Compatibility Break
**Impact**: v1 clients suddenly fail
**Mitigation**:
- Contract tests (25 tests) prevent this
- Traffic replay (1000 requests) catches edge cases
- Code review gate requires v1 schema validation
- Canary deployment (10% traffic) allows quick rollback

### Risk 2: Rate Limiter False Positives
**Impact**: Legitimate users blocked
**Mitigation**:
- Load tests validate accuracy under normal load
- Allow whitelist for critical clients
- Monitor false positive rate in canary
- Fast rollback if >1% false positives

### Risk 3: Performance Regression
**Impact**: Slower response times, user dissatisfaction
**Mitigation**:
- Baseline tests capture v1 performance
- Integration tests verify query count (no N+1)
- Load tests check pagination latency
- P95 latency monitored in canary

### Risk 4: Database Scaling Issue
**Impact**: Pagination queries on large tables slow
**Mitigation**:
- Test pagination with 10M+ user records in staging
- Index strategy: (status, created_at) for filtering
- Query analysis: EXPLAIN ANALYZE in tests
- Load tests to 1000 req/s

### Risk 5: Rate Limiter Redis Failure
**Impact**: Rate limiting unavailable, spam/brute-force
**Mitigation**:
- Use Redis with replication (HA setup)
- Fallback to in-memory limiter (degrades gracefully)
- Tests cover both scenarios
- Monitor Redis health

### Risk 6: Canary/Production Rollout Issues
**Impact**: Unforeseen bugs in real traffic
**Mitigation**:
- 24h canary at 10% traffic before expansion
- Automated rollback triggers (error rate, latency)
- On-call support during rollout weeks
- Runbooks for common issues

---

## 10. Success Metrics & Exit Criteria

### Phase 1 Exit Criteria (Week 4)
```
✓ 300+ tests written, all passing
✓ 85% line coverage, 75% branch coverage
✓ All validation gates green
✓ Code review approved by 2 reviewers
✓ Security audit passed
✓ API docs updated
```

### Phase 2 Exit Criteria (Week 8)
```
✓ v2 stable in staging (1 week no issues)
✓ Traffic replay ≥95% success
✓ Canary rollout complete (100% traffic)
✓ Error rate ≤ 0.1% (baseline)
✓ Latency p95 <200ms (baseline)
✓ All v1 client tests still passing
✓ Production monitoring healthy
```

### Phase 3 Exit Criteria (Week 12)
```
✓ v1 usage <5% of total traffic
✓ Major clients migrated to v2
✓ Migration support requests resolved
✓ v1 EOL date reached, servers decomissioned
✓ v2 stable for 4 weeks
✓ All monitoring green
```

---

## 11. Test Execution & CI/CD Setup

### Running Tests Locally

```bash
# Unit tests (fast, ~30s)
npm run test:unit

# Integration tests (slower, ~60s, needs test DB)
npm run test:integration

# All tests
npm run test

# Specific test file
npm run test -- test/unit/services/rate-limiter.test.ts

# Coverage report
npm run test:coverage
# Generates: coverage/lcov-report/index.html
```

### CI/CD Pipeline

```yaml
# .github/workflows/test.yml
name: Test & Coverage Gates

on: [push, pull_request]

jobs:
  unit-tests:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v3
      - uses: actions/setup-node@v3
      - run: npm install
      - run: npm run test:unit
      - run: npm run test:coverage

      - name: Check coverage gates
        run: |
          npx nyc check-coverage --lines 85 --branches 75 --functions 90

  integration-tests:
    runs-on: ubuntu-latest
    services:
      postgres:
        image: postgres:15
        options: >-
          --health-cmd pg_isready
          --health-interval 10s
          --health-timeout 5s
          --health-retries 5
        env:
          POSTGRES_PASSWORD: test
    steps:
      - uses: actions/checkout@v3
      - uses: actions/setup-node@v3
      - run: npm install
      - run: npm run test:integration
        env:
          DATABASE_URL: postgres://postgres:test@localhost:5432/test

  contract-tests:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v3
      - run: npm run test:contract

  security-tests:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v3
      - run: npm audit
      - run: npm run test:security

  gate-validation:
    needs: [unit-tests, integration-tests, contract-tests, security-tests]
    if: always()
    runs-on: ubuntu-latest
    steps:
      - run: |
          if [ "${{ needs.unit-tests.result }}" != "success" ]; then
            echo "❌ Unit tests failed"
            exit 1
          fi
          if [ "${{ needs.integration-tests.result }}" != "success" ]; then
            echo "❌ Integration tests failed"
            exit 1
          fi
          echo "✓ All gates passed - PR approved for merge"
```

### Local Test Database Setup

```bash
# Create test DB
createdb user_api_test

# Run migrations
npm run db:migrate -- --env test

# Seed fixtures
npm run db:seed -- --env test

# Or all-in-one
npm run test:setup
```

---

## 12. Documentation & Knowledge Base

### Artifacts Created

```
docs/
  ├── API_V2_SPECIFICATION.md
  │   └── All v2 endpoints, request/response examples
  │
  ├── MIGRATION_GUIDE.md
  │   └── v1 → v2 for API clients
  │
  ├── TESTING_STRATEGY.md
  │   └── This document (how to test the migration)
  │
  ├── BACKWARD_COMPATIBILITY.md
  │   └── What v1 clients must know
  │
  ├── RATE_LIMITING.md
  │   └── How rate limiting works, limits per endpoint
  │
  ├── RUNBOOKS/
  │   ├── ROLLBACK.md (procedure + automation)
  │   ├── CANARY_DEPLOYMENT.md
  │   ├── MONITORING.md (alerts, dashboards)
  │   └── TROUBLESHOOTING.md
  │
  └── EXAMPLES/
      ├── v1-to-v2-client-migration.md
      ├── pagination-examples.md
      ├── rate-limit-handling.md
      └── idempotency-key-usage.md
```

---

## 13. Approval & Sign-Off

### Required Sign-Offs Before Production

- [ ] **Engineering Lead**: Test strategy complete, adequate coverage
- [ ] **QA**: All test suites passing, no regressions
- [ ] **Security**: Security tests passed, no vulnerabilities
- [ ] **DevOps**: Infrastructure ready, monitoring configured, rollback automation tested
- [ ] **Product**: Migration timeline acceptable, client communication ready

---

## Appendix A: Test Coverage Checklist

```
ROUTES:
  ✓ POST /api/v2/users/register
  ✓ POST /api/v2/users/login
  ✓ GET /api/v2/users/me
  ✓ PATCH /api/v2/users/me
  ✓ POST /api/v2/users/logout
  ✓ GET /api/v2/users (pagination)
  ✓ GET /api/v2/users/:id
  ✓ DELETE /api/v2/users/:id

FEATURES:
  ✓ Rate limiting (register, login)
  ✓ Pagination (page, page_size, sorting, filtering)
  ✓ Idempotency (PATCH /api/v2/users/me)
  ✓ Error handling (400, 409, 429, 500)
  ✓ Backward compatibility (v1 clients)
  ✓ Security (SQL injection, secret leakage)

ERROR CODES:
  ✓ 201 Created
  ✓ 200 OK
  ✓ 400 Bad Request (validation)
  ✓ 401 Unauthorized
  ✓ 403 Forbidden
  ✓ 404 Not Found
  ✓ 409 Conflict (duplicate email)
  ✓ 422 Unprocessable Entity (idempotency)
  ✓ 429 Too Many Requests (rate limit)
  ✓ 500 Internal Server Error

TEST COUNTS:
  ✓ Unit: 150 tests
  ✓ Integration: 50 tests
  ✓ Contract: 25 tests
  ✓ Load: 10 tests
  ✓ Security: 15 tests
  ✓ Regression: 20 tests
  ─────────────────
  Total: 270+ tests
```

---

## Appendix B: Sample v1 → v2 Contract Test

```typescript
// test/contract/v1-migration.test.ts
import { describe, it, assert } from 'vitest'

describe('v1 → v2 Migration: API Contract', () => {
  /**
   * GUARANTEE: When we deploy v2 alongside v1, existing v1 clients
   * MUST continue to work without changes.
   *
   * v1 clients:
   * - Call POST /api/v1/users/register
   * - Read response: { status: 201, body: { id, email, created_at } }
   * - Parse errors: { status: 4xx, message: "..." }
   *
   * These expectations CANNOT CHANGE.
   */

  it('v1 registration contract: POST /api/v1/users/register → 201', async () => {
    const res = await client.post('/api/v1/users/register', {
      email: 'alice@example.com',
      password: 'Alice123!'
    })

    assert.equal(res.status, 201, 'must be 201')
    assert.ok(res.body.id, 'must have id')
    assert.equal(res.body.email, 'alice@example.com')
    assert.ok(res.body.created_at, 'must have created_at')
  })

  it('v1 error contract: duplicate email → 409', async () => {
    await client.post('/api/v1/users/register', {
      email: 'bob@example.com',
      password: 'Bob123!'
    })

    const res = await client.post('/api/v1/users/register', {
      email: 'bob@example.com',
      password: 'Different123!'
    })

    assert.equal(res.status, 409, 'must be 409 conflict')
    assert.ok(res.body.message, 'must have message')
  })

  it('v1 auth contract: POST /api/v1/users/login', async () => {
    const res = await client.post('/api/v1/users/login', {
      email: 'charlie@example.com',
      password: 'Charlie123!'
    })

    assert.equal(res.status, 200)
    assert.ok(res.body.token, 'must return JWT token')
  })
})
```

---

## Summary

This testing-first migration plan ensures:

1. **Zero Regressions**: 270+ comprehensive tests across unit, integration, contract, load, security
2. **Backward Compatibility**: v1 clients unaffected; contract tests + traffic replay guarantee it
3. **Staged Rollout**: Canary deployment with automated rollback triggers minimize risk
4. **Validation Gates**: Every phase gated by test results, code review, monitoring alerts
5. **Clear Ownership**: Each test type has clear purpose (detect bugs, verify contracts, catch performance regressions)
6. **Documentation**: All artifacts (API spec, migration guide, runbooks) created during implementation

**Key Metric**: v2 ready for production only when 100% of validation gates are green and 24h canary successful.
