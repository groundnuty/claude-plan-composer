# Plan: REST API Migration from v1 to v2 for User Management Service

## Executive Summary

This plan outlines a structured migration from User Management Service API v1 to v2, introducing pagination, rate limiting, and improved error responses while maintaining backward compatibility for 3 months. The plan prioritizes a comprehensive testing strategy with explicit coverage requirements and validation gates to ensure zero regression.

---

## 1. Migration Overview

### 1.1 Current State (v1)
- **Endpoints**: User registration, authentication, profile management
- **Response format**: Inconsistent error handling, no pagination support
- **Rate limiting**: None
- **Error responses**: Varied formats across endpoints

### 1.2 Target State (v2)
- **Pagination**: Cursor-based and offset-based pagination for list endpoints
- **Rate limiting**: Per-user and per-IP rate limiting (100 req/min per user, 1000 req/min per IP)
- **Error standardization**: RFC 7807 Problem Details + consistent error codes
- **Backward compatibility**: Full v1 API support during 3-month transition

### 1.3 Migration Timeline
- **Weeks 1-2**: Design finalization, test infrastructure setup
- **Weeks 3-6**: Implementation and testing (v1 and v2 parallel)
- **Weeks 7-10**: Beta release, monitoring, user feedback integration
- **Weeks 11-12**: GA release, v1 deprecation notices
- **Weeks 13+**: v1 sunset (at 3-month mark)

---

## 2. v2 API Design Specification

### 2.1 Version Routing
```
v1: GET /api/v1/users
v2: GET /api/v2/users
```

### 2.2 Pagination (v2 Only)
**List Endpoints:**
- `GET /api/v2/users?limit=20&offset=0` (offset-based)
- `GET /api/v2/users?limit=20&cursor=abc123` (cursor-based)
- `GET /api/v2/users/me/profile-history?limit=10&cursor=xyz`

**Response Format:**
```json
{
  "data": [...],
  "pagination": {
    "limit": 20,
    "offset": 0,
    "total": 150,
    "has_next": true,
    "has_prev": false,
    "cursor": "next_cursor_token"
  }
}
```

### 2.3 Rate Limiting (v2 Only)
**Headers:**
```
X-RateLimit-Limit: 100
X-RateLimit-Remaining: 95
X-RateLimit-Reset: 1647864000
X-RateLimit-Bucket: per-user
```

**429 Response:**
```json
{
  "type": "https://api.service.com/docs/errors#rate-limited",
  "title": "Too Many Requests",
  "status": 429,
  "detail": "Rate limit of 100 requests per minute exceeded",
  "instance": "/api/v2/users",
  "retry_after": 45
}
```

### 2.4 Standardized Error Responses (v2)
**Format (RFC 7807):**
```json
{
  "type": "https://api.service.com/docs/errors#invalid-input",
  "title": "Invalid Input",
  "status": 400,
  "detail": "Email format is invalid",
  "instance": "/api/v2/users",
  "errors": [
    {
      "field": "email",
      "code": "invalid_format",
      "message": "Must be a valid email address"
    }
  ]
}
```

**Error Codes (Canonical):**
- `authentication_required` (401)
- `invalid_credentials` (401)
- `forbidden` (403)
- `invalid_input` (400)
- `resource_not_found` (404)
- `rate_limited` (429)
- `internal_error` (500)

---

## 3. Backward Compatibility Strategy

### 3.1 Dual-Version Support
- **v1 endpoints** continue to work unchanged for 3 months
- **v2 endpoints** support new features (pagination, rate limiting)
- **Shared business logic** reduces drift between versions

### 3.2 v1 Behavior Preservation
- v1 endpoints use legacy error format for 3-month window
- No rate limiting enforced on v1 (only monitored)
- No pagination on v1 list endpoints
- Same response structure, field names, data types

### 3.3 Migration Path for Clients
**Phase 1 (Weeks 1-4)**: v1 available, v2 in beta
**Phase 2 (Weeks 5-12)**: Both v1 and v2 fully supported
**Phase 3 (Weeks 13+)**: v1 deprecated, v2 required

---

## 4. Testing Strategy (CRITICAL SECTION)

### 4.1 Test Pyramid & Scope

```
                    /\
                   /  \
                  / E2E \          (15% of tests, 80% coverage target)
                 /______\
                /        \
               /Integration\     (25% of tests, 85% coverage target)
              /____________\
             /              \
            /   Unit Tests    \  (60% of tests, 95% coverage target)
           /________________\
```

### 4.2 Test Categories & Acceptance Criteria

#### 4.2.1 Unit Tests (95% Coverage Target)
**Scope:** Utility functions, validators, rate limiters, pagination logic

**Test Cases:**
- **Pagination Logic**:
  - Offset-based: boundary conditions (limit=0, offset=-1, offset>total)
  - Cursor-based: cursor validity, cursor expiry, invalid tokens
  - Edge cases: empty result sets, single item, large offsets
  - Test count: 18 tests per pagination type (36 total)

- **Rate Limiting**:
  - Per-user bucket isolation
  - Per-IP bucket isolation
  - Token refresh timing
  - Burst handling (exceed limit, recover)
  - Reset time accuracy
  - Test count: 24 tests

- **Error Response Builder**:
  - RFC 7807 compliance (type, title, status, detail, instance)
  - Field-level error collection
  - Custom error codes mapping
  - Nested error objects
  - Test count: 16 tests

- **Input Validation**:
  - Email format (valid, invalid, boundary cases)
  - Password strength (min length, special chars, unicode)
  - Username uniqueness (concurrent validation)
  - Profile fields (nullable, type checking, length limits)
  - Test count: 20 tests

**Acceptance Criteria:**
- Minimum 95% code coverage for core business logic
- All edge cases covered (null, empty, overflow, underflow)
- No untested error paths
- Mocking strategy for external dependencies (DB, cache)

#### 4.2.2 Integration Tests (85% Coverage Target)
**Scope:** API endpoints (v1 and v2), database interactions, cache layer

**v1 API Integration Tests (Regression Suite):**
- `POST /api/v1/auth/register`: success, duplicate email, invalid input, weak password
- `POST /api/v1/auth/login`: success, invalid credentials, non-existent user
- `GET /api/v1/users/me`: with auth, without auth, revoked token
- `PATCH /api/v1/users/me/profile`: success, partial update, invalid field, auth failure
- Test count: 16 tests (4 per endpoint)

**v2 API Integration Tests (New Features):**
- `GET /api/v2/users?offset=0&limit=20`: pagination correctness, boundary conditions
- `GET /api/v2/users?cursor=xyz`: cursor pagination, cursor expiry
- Rate limiting enforcement: headers presence, 429 on exceeded, reset accuracy
- `POST /api/v2/auth/register`: with error response standardization
- `GET /api/v2/users/me?include=activity_log`: optional field expansion
- Test count: 24 tests

**Backward Compatibility Tests:**
- v1 responses unchanged (schema validation against v1 snapshot)
- v1 error format preserved (legacy error wrapper)
- v1 with v2 database schema compatibility
- Concurrent v1/v2 requests on same resource
- Test count: 12 tests

**Rate Limiting Tests:**
- Rate limit headers on all v2 endpoints
- Enforcement at request 100 (per-user limit)
- Reset timing (within 1 second accuracy)
- Per-IP limits (separate bucket from per-user)
- Test count: 16 tests

**Database Transaction Tests:**
- User creation isolation (concurrent registrations)
- Auth token generation and validation
- Profile updates with concurrent reads
- Test count: 8 tests

**Cache Behavior Tests:**
- Cache invalidation on profile update
- Cache expiry (stale data detection)
- Cache-aside pattern correctness
- Test count: 6 tests

**Acceptance Criteria:**
- All happy paths tested (success scenarios)
- All error paths tested (each error code exercised at least once)
- Auth state fully tested (authenticated, unauthenticated, revoked)
- Database/cache interactions validated
- 85% endpoint coverage minimum

#### 4.2.3 Contract/Schema Tests (100% Coverage Target)
**Scope:** API contract compliance, OpenAPI spec validation, schema evolution

**Schema Validation Tests:**
- v2 responses validate against OpenAPI spec (Swagger)
- v1 responses validate against legacy schema
- Required fields presence (all v2 endpoints)
- Field type checking (string, number, boolean, array, object)
- Field format validation (email, date-time, UUID)
- Test count: 20 tests

**Breaking Change Detection:**
- Response field addition (backwards compatible, should succeed)
- Response field removal (breaking change, test fails)
- Field type change (breaking change)
- Status code change (breaking change)
- Required field behavior change
- Test count: 12 tests

**Acceptance Criteria:**
- 100% of v2 endpoint responses validated against spec
- Automated detection of breaking changes vs. safe changes
- Schema diff report on each release

#### 4.2.4 Performance & Load Tests (Regression Detection)
**Scope:** Latency, throughput, resource usage under load

**Test Scenarios:**
- **Pagination Performance**:
  - Retrieve page 1 with 20 items: < 100ms
  - Retrieve page 50 with 20 items: < 200ms (offset-based)
  - Cursor pagination: < 150ms (consistent regardless of position)
  - Test count: 6 tests with timing assertions

- **Rate Limiting Overhead**:
  - Single request latency with rate limiting: +5ms max
  - Rate limiting check (hit/miss decision): < 10ms
  - Test count: 4 tests

- **Load Test** (sustained traffic):
  - 100 concurrent users, 10 requests each
  - Success rate: 99.9%
  - p95 latency: < 500ms
  - Test count: 2 tests (v1, v2)

**Acceptance Criteria:**
- Latency not degraded by > 10% vs. baseline
- No memory leaks under load
- Rate limiter doesn't block legitimate requests

#### 4.2.5 Security Tests
**Scope:** Authentication, authorization, injection, data exposure

**Test Cases:**
- **Authentication**:
  - Missing token: 401 Unauthorized
  - Invalid token: 401 Unauthorized
  - Expired token: 401 Unauthorized
  - Token format validation (Bearer scheme)
  - Test count: 8 tests

- **Authorization**:
  - Access own profile: allowed
  - Access other user's profile: 403 Forbidden
  - Admin vs. non-admin access
  - Test count: 6 tests

- **Input Injection**:
  - SQL injection in email field
  - XSS payload in profile name
  - NoSQL injection in queries
  - Test count: 9 tests

- **Data Exposure**:
  - Password hash not in responses
  - Internal IDs not leaked
  - Sensitive fields in error messages (audit trail)
  - Test count: 6 tests

- **Rate Limiting Bypass**:
  - Forged X-Forwarded-For header: no bypass
  - Multiple auth tokens: separate buckets
  - Test count: 4 tests

**Acceptance Criteria:**
- No security issues in automated testing
- Manual security review (internal)
- OWASP Top 10 coverage

#### 4.2.6 Compatibility Tests (Zero-Regression Guarantee)
**Scope:** v1 vs. v2, database schema evolution, client compatibility

**Golden Baseline Tests:**
- Capture v1 response snapshots before migration
- Compare v1 responses during and after v2 implementation
- Diff any changes (should be none)
- Test count: 32 tests (one per v1 endpoint × scenario)

**Database Migration Tests:**
- Run migration script on test database
- Verify no data loss
- Check column additions (nullable by default)
- Verify indexes created
- Validate foreign keys
- Test count: 8 tests

**Client SDK Tests** (if applicable):
- Legacy client (uses v1 endpoints): all tests pass
- New client (uses v2 endpoints): all tests pass
- Dual-version scenario (some v1, some v2): coherent state
- Test count: 12 tests

**Acceptance Criteria:**
- Zero breaking changes to v1 responses
- 100% compatibility with existing clients
- All v1 endpoints return identical data before/after v2 deployment

#### 4.2.7 End-to-End Tests (80% Coverage Target)
**Scope:** Full user workflows, cross-service interactions

**User Journey Tests:**
1. **Registration → Login → Profile Access**:
   - Register new user via `/api/v2/auth/register`
   - Verify email (if required)
   - Login via `/api/v2/auth/login`
   - Access profile via `/api/v2/users/me`
   - Assert all data persisted correctly
   - Test count: 2 tests (success, validation failure)

2. **Profile Update → History Retrieval**:
   - Create user
   - Update profile (name, avatar, bio)
   - Paginate through profile history
   - Verify audit trail
   - Test count: 3 tests

3. **Rate Limiting in Real Workflow**:
   - Authenticate user
   - Fire 100 requests rapidly
   - Assert 101st request returns 429
   - Wait for reset
   - Request succeeds
   - Test count: 1 test

4. **Error Recovery Workflow**:
   - Attempt invalid registration (weak password)
   - Capture error response format
   - Correct input and retry
   - Assert success
   - Test count: 2 tests

**Acceptance Criteria:**
- All critical user paths work end-to-end
- Realistic usage patterns tested
- Client receives proper error responses for recovery

### 4.3 Test Infrastructure & Tools

#### 4.3.1 Testing Stack
- **Unit Tests**: Jest/Vitest with 95% coverage threshold
- **Integration Tests**: Supertest (HTTP assertions) + Docker Compose (test DB)
- **Schema Tests**: json-schema validators + custom OpenAPI validator
- **Load Tests**: k6 or Artillery for 100-user scenarios
- **Contract Tests**: Pact JS or OpenAPI contract testing library
- **Golden Baseline**: Jest snapshots (committed to repo)

#### 4.3.2 Test Data Management
```
/test/fixtures/
  ├── users/
  │   ├── valid-user.json
  │   ├── invalid-email.json
  │   └── weak-password.json
  ├── auth/
  │   ├── valid-token.json
  │   ├── expired-token.json
  │   └── invalid-token.json
  └── migrations/
      └── initial-schema.sql
```

#### 4.3.3 Continuous Integration Pipeline
```yaml
on: pull_request
jobs:
  unit-tests:
    runs-on: ubuntu-latest
    steps:
      - checkout
      - install dependencies
      - run: npm run test:unit
      - upload coverage to codecov
      - fail if coverage < 95%

  integration-tests:
    runs-on: ubuntu-latest
    services:
      postgres:
        image: postgres:15
        env:
          POSTGRES_PASSWORD: test
    steps:
      - checkout
      - install dependencies
      - run: npm run test:integration
      - fail if coverage < 85%

  schema-tests:
    runs-on: ubuntu-latest
    steps:
      - checkout
      - run: npm run test:schema
      - fail on schema violations

  load-tests:
    runs-on: ubuntu-latest
    steps:
      - checkout
      - run: npm run test:load
      - fail if latency regression > 10%

  security-tests:
    runs-on: ubuntu-latest
    steps:
      - checkout
      - run: npm run test:security
      - fail on any security issues

  compatibility-tests:
    runs-on: ubuntu-latest
    services:
      postgres:
        image: postgres:15
    steps:
      - checkout
      - run: npm run test:compat
      - fail if any v1 regression detected
```

---

## 5. Coverage Requirements & Validation Gates

### 5.1 Code Coverage Thresholds (Enforcement)

| Layer | Target | Tool | Enforcement |
|-------|--------|------|-------------|
| Unit | 95% | Jest/Vitest + Codecov | PR blocks if < 95% |
| Integration | 85% | Supertest + Istanbul | PR blocks if < 85% |
| E2E | 80% | Cucumber/Playwright | PR warning if < 80% |
| **Overall** | **90%** | **Codecov** | **PR blocks if < 90%** |

### 5.2 Test Count Targets

| Category | Target | Status |
|----------|--------|--------|
| Unit Tests | 200+ | Counted above: ~150 |
| Integration Tests | 100+ | Counted above: ~82 |
| E2E Tests | 25+ | Counted above: ~10 |
| **Total** | **325+** | **~242 outlined (expand as needed)** |

### 5.3 Validation Gates (PR Merge Blockers)

#### Gate 1: Code Coverage (Automated)
```
✓ Unit test coverage: ≥ 95%
✓ Integration test coverage: ≥ 85%
✓ Overall coverage: ≥ 90%
✓ No uncovered critical paths
```
- Tool: Codecov + GitHub Status Check
- Trigger: Every PR
- Fail Action: Block merge

#### Gate 2: Test Pass Rate (Automated)
```
✓ All unit tests pass (0 failures)
✓ All integration tests pass (0 failures)
✓ All schema tests pass (0 violations)
✓ No flaky tests detected (3-run consistency)
```
- Tool: GitHub Actions
- Trigger: Every PR
- Fail Action: Block merge

#### Gate 3: Backward Compatibility (Automated)
```
✓ v1 response snapshots: 100% match
✓ v1 error format: unchanged
✓ v1 field names: unchanged
✓ v1 status codes: unchanged
```
- Tool: Jest snapshot testing + custom diff
- Trigger: Every PR that touches API code
- Fail Action: Block merge + require explicit approval

#### Gate 4: Performance Regression (Automated)
```
✓ Latency p95: no increase > 10%
✓ Memory usage: no increase > 5%
✓ Rate limiter overhead: < 5ms
```
- Tool: Regression test dashboard (custom or DataDog)
- Trigger: Every PR that touches core logic
- Fail Action: Require performance review comment

#### Gate 5: Security (Automated + Manual)
```
✓ No injection vulnerabilities detected (automated)
✓ No auth bypass found (automated)
✓ No data exposure issues (automated)
✓ Manual security review (for critical changes)
```
- Tool: OWASP ZAP + manual review checklist
- Trigger: Every PR + manual review for auth/validation changes
- Fail Action: Block merge until resolved

#### Gate 6: OpenAPI Spec Compliance (Automated)
```
✓ All v2 endpoints documented in spec
✓ All responses validate against spec
✓ No undocumented parameters
✓ Error responses match RFC 7807
```
- Tool: OpenAPI validator
- Trigger: Every PR that modifies endpoints
- Fail Action: Block merge

#### Gate 7: Database Migration Safety (Automated)
```
✓ Migration script runs without errors on test DB
✓ No data loss detected
✓ Foreign key constraints intact
✓ Indexes created successfully
```
- Tool: Custom migration test script
- Trigger: Every PR that modifies schema
- Fail Action: Block merge

### 5.4 Pre-Release Validation Checklist

Before beta release (Week 6):
- [ ] All validation gates passing for ≥ 1 week
- [ ] Code coverage stable at target thresholds
- [ ] Backward compatibility baseline established (v1 golden snapshots)
- [ ] Load test baseline established (p95 latency)
- [ ] Security review completed
- [ ] Manual E2E testing completed (5 user journeys)
- [ ] Documentation updated (API docs, migration guide)

Before GA release (Week 12):
- [ ] Beta period complete with zero critical bugs
- [ ] Monitor v2 adoption rate (target: 80% of requests by Week 11)
- [ ] v1 deprecation notice published 4 weeks prior (Week 8)
- [ ] Final compatibility pass (v1 endpoints tested)
- [ ] Performance metrics stable (no regressions from Week 6 baseline)

---

## 6. Test Implementation Details

### 6.1 Example Unit Test: Pagination Validator

```typescript
// test/unit/pagination.test.ts
describe('PaginationValidator', () => {
  describe('offset-based pagination', () => {
    it('should accept valid offset and limit', () => {
      const result = validatePagination({
        offset: 0,
        limit: 20,
        total: 100
      });
      expect(result.valid).toBe(true);
    });

    it('should reject negative offset', () => {
      const result = validatePagination({
        offset: -1,
        limit: 20,
        total: 100
      });
      expect(result.valid).toBe(false);
      expect(result.error).toContain('offset');
    });

    it('should handle offset beyond total', () => {
      const result = validatePagination({
        offset: 150,
        limit: 20,
        total: 100
      });
      expect(result.valid).toBe(true);
      expect(result.data.length).toBe(0);
      expect(result.hasNext).toBe(false);
    });

    it('should generate correct cursor for next page', () => {
      const result = validatePagination({
        offset: 0,
        limit: 20,
        total: 100
      });
      expect(result.nextCursor).toBeDefined();
      expect(result.hasNext).toBe(true);
    });
  });

  describe('cursor-based pagination', () => {
    it('should decode valid cursor token', () => {
      const cursor = generateCursor({ offset: 20, limit: 20 });
      const result = decodeCursor(cursor);
      expect(result.offset).toBe(20);
      expect(result.limit).toBe(20);
    });

    it('should reject tampered cursor', () => {
      const invalid = Buffer.from('invalid').toString('base64');
      expect(() => decodeCursor(invalid)).toThrow();
    });

    it('should handle expired cursor gracefully', () => {
      const expiredCursor = 'expired_cursor_from_week_ago';
      expect(() => decodeCursor(expiredCursor)).toThrow(
        'Cursor expired'
      );
    });
  });
});
```

### 6.2 Example Integration Test: v1 Backward Compatibility

```typescript
// test/integration/v1-compat.test.ts
describe('v1 API Backward Compatibility', () => {
  let server: Express;
  let db: Database;

  beforeAll(async () => {
    // Start server with both v1 and v2 routes
    server = createApp();
    await db.migrate();
  });

  afterEach(async () => {
    await db.clear();
  });

  describe('POST /api/v1/auth/register', () => {
    it('should return response matching v1 golden snapshot', async () => {
      const response = await request(server)
        .post('/api/v1/auth/register')
        .send({
          email: 'user@example.com',
          password: 'SecurePass123!',
          firstName: 'John',
          lastName: 'Doe'
        });

      expect(response.status).toBe(201);
      // Compare against v1 golden snapshot
      expect(response.body).toMatchSnapshot('v1-register-201');
    });

    it('should return v1-formatted error on duplicate email', async () => {
      const payload = {
        email: 'user@example.com',
        password: 'SecurePass123!',
        firstName: 'John',
        lastName: 'Doe'
      };

      // Register first user
      await request(server)
        .post('/api/v1/auth/register')
        .send(payload);

      // Register duplicate
      const response = await request(server)
        .post('/api/v1/auth/register')
        .send(payload);

      expect(response.status).toBe(400);
      // Verify v1 error format (legacy, NOT RFC 7807)
      expect(response.body).toHaveProperty('error');
      expect(response.body.error).toEqual('Email already registered');
      expect(response.body).not.toHaveProperty('type'); // v2 marker
    });
  });

  describe('GET /api/v1/users/me', () => {
    it('should work with auth token generated in v2', async () => {
      // Register and login via v2
      const registerRes = await request(server)
        .post('/api/v2/auth/register')
        .send({
          email: 'user@example.com',
          password: 'SecurePass123!',
          firstName: 'John'
        });

      const token = registerRes.body.data.token;

      // Access profile via v1 with v2 token
      const profileRes = await request(server)
        .get('/api/v1/users/me')
        .set('Authorization', `Bearer ${token}`);

      expect(profileRes.status).toBe(200);
      expect(profileRes.body).toMatchSnapshot('v1-profile-200');
    });
  });
});
```

### 6.3 Example Rate Limiting Test

```typescript
// test/integration/rate-limiting.test.ts
describe('Rate Limiting (v2 only)', () => {
  let server: Express;
  let cache: RateLimitCache;

  beforeAll(async () => {
    server = createApp();
    cache = new RedisCache();
  });

  it('should enforce per-user rate limit at 100 req/min', async () => {
    const token = createAuthToken({ userId: 'user123' });

    // Fire 100 successful requests
    for (let i = 0; i < 100; i++) {
      const res = await request(server)
        .get('/api/v2/users/me')
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(200);
      expect(res.headers['x-ratelimit-remaining']).toBe(String(99 - i));
    }

    // 101st request should fail
    const res = await request(server)
      .get('/api/v2/users/me')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(429);
    expect(res.body.type).toContain('rate-limited');
    expect(res.body.status).toBe(429);
    expect(res.headers['retry-after']).toBeDefined();
    expect(parseInt(res.headers['retry-after'])).toBeLessThan(60);
  });

  it('should reset limit after 1 minute', async () => {
    const token = createAuthToken({ userId: 'user456' });

    // Exhaust limit
    for (let i = 0; i < 100; i++) {
      await request(server)
        .get('/api/v2/users/me')
        .set('Authorization', `Bearer ${token}`);
    }

    // Verify blocked
    let res = await request(server)
      .get('/api/v2/users/me')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(429);

    // Fast-forward time by 61 seconds
    jest.useFakeTimers();
    jest.advanceTimersByTime(61000);

    // Should succeed now
    res = await request(server)
      .get('/api/v2/users/me')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);

    jest.useRealTimers();
  });

  it('should provide accurate rate limit headers', async () => {
    const token = createAuthToken({ userId: 'user789' });

    const res = await request(server)
      .get('/api/v2/users/me')
      .set('Authorization', `Bearer ${token}`);

    expect(res.headers['x-ratelimit-limit']).toBe('100');
    expect(res.headers['x-ratelimit-remaining']).toBe('99');
    expect(res.headers['x-ratelimit-reset']).toBeDefined();

    const resetTime = parseInt(res.headers['x-ratelimit-reset']);
    const now = Math.floor(Date.now() / 1000);
    const secondsUntilReset = resetTime - now;

    expect(secondsUntilReset).toBeGreaterThan(0);
    expect(secondsUntilReset).toBeLessThanOrEqual(60);
  });
});
```

### 6.4 Example Schema/Contract Test

```typescript
// test/contract/openapi-validation.test.ts
describe('OpenAPI Contract Validation', () => {
  const openapi = loadOpenAPISpec('./openapi.yaml');
  const validator = new OpenAPIValidator(openapi);

  describe('v2 endpoints', () => {
    it('should validate GET /api/v2/users response against spec', async () => {
      const response = await request(server)
        .get('/api/v2/users')
        .set('Authorization', `Bearer ${validToken}`);

      const validation = validator.validateResponse(
        'GET',
        '/api/v2/users',
        response.status,
        response.body
      );

      expect(validation.valid).toBe(true);
      expect(validation.errors).toEqual([]);
    });

    it('should reject response missing required pagination fields', () => {
      const invalidResponse = {
        data: [/* users */],
        // Missing 'pagination' field
      };

      const validation = validator.validateResponse(
        'GET',
        '/api/v2/users',
        200,
        invalidResponse
      );

      expect(validation.valid).toBe(false);
      expect(validation.errors[0]).toContain('pagination');
    });

    it('should detect breaking changes to existing fields', async () => {
      // Capture original response type
      const originalResponse = await request(server)
        .get('/api/v2/users')
        .set('Authorization', `Bearer ${validToken}`);

      const originalType = typeof originalResponse.body.data[0].email;

      // Simulate breaking change: email field changed from string to object
      const breakingResponse = {
        data: [{
          id: 'user123',
          email: { address: 'user@example.com' }, // Breaking change!
          createdAt: '2024-01-01T00:00:00Z'
        }],
        pagination: { /* ... */ }
      };

      const validation = validator.validateResponse(
        'GET',
        '/api/v2/users',
        200,
        breakingResponse
      );

      expect(validation.valid).toBe(false);
      expect(validation.errors[0]).toContain('type mismatch');
    });
  });

  describe('error response format', () => {
    it('should comply with RFC 7807 for all 4xx/5xx', async () => {
      const response = await request(server)
        .post('/api/v2/auth/register')
        .send({ email: 'invalid' }); // Invalid email

      expect(response.status).toBe(400);

      // RFC 7807 required fields
      expect(response.body).toHaveProperty('type');
      expect(response.body).toHaveProperty('title');
      expect(response.body).toHaveProperty('status');
      expect(response.body).toHaveProperty('detail');

      // Validate against spec
      const validation = validator.validateErrorResponse(
        response.status,
        response.body
      );
      expect(validation.valid).toBe(true);
    });
  });
});
```

---

## 7. Rollout Strategy

### Phase 1: Closed Beta (Week 6-7)
- v2 endpoints available on beta subdomain
- Internal testing + partner integration testing
- 0% of production traffic
- Collect feedback on pagination, rate limiting, error format
- **Validation gate**: 100% of integration tests passing + security review clean

### Phase 2: Gradual Canary (Week 8-11)
- v2 endpoints available in production
- Route increasing % of production traffic to v2
- Week 8: 5% of users to v2
- Week 9: 25% of users to v2
- Week 10: 50% of users to v2
- Week 11: 100% of users to v2
- **Validation gate**: p95 latency stable, error rate < 0.1%, no regressions

### Phase 3: Sunset v1 (Week 13+)
- v1 endpoints removed
- Clients must migrate to v2
- Legacy error format deprecated

### Monitoring During Rollout
- Real-time alerting on error rate increase (> 0.1%)
- Latency monitoring (p95 must not increase > 10%)
- Rate limit enforcement metrics (false positive rate)
- Backwards compatibility validation (daily snapshot comparison)

---

## 8. Risks & Mitigation

| Risk | Impact | Mitigation |
|------|--------|-----------|
| **v1 regression during v2 development** | High | Golden baseline snapshots + automated compat tests (Gate 3) + manual E2E before each release |
| **Rate limiter misconfiguration** | Medium | Load tests + per-bucket validation tests (9+ tests) + gradual rollout |
| **Pagination cursor expiry issues** | Medium | Unit tests for cursor decode (8+ tests) + E2E pagination test + monitoring |
| **Database migration failure** | High | Migration test suite (8 tests) + dry-run on staging + rollback plan documented |
| **Client SDK breakage** | High | Contract tests (20+ tests) + compatibility layer + SDK version pinning guidance |
| **Security vulnerability missed** | Critical | OWASP ZAP + manual security review (Gate 5) + penetration testing before GA |

---

## 9. Success Criteria

### Quantitative
- [ ] Code coverage ≥ 90% overall (95% unit, 85% integration, 80% E2E)
- [ ] All 325+ tests passing in CI
- [ ] Zero v1 regressions detected (100% golden baseline match)
- [ ] Zero security vulnerabilities in automated testing
- [ ] Latency increase < 10% (v1 → v2)
- [ ] 80%+ of requests on v2 by end of Week 11

### Qualitative
- [ ] v1 and v2 APIs fully documented in OpenAPI spec
- [ ] Migration guide published and adopted
- [ ] Zero critical bugs reported during beta
- [ ] Team confidence in rollout (sign-off from QA lead)

---

## 10. Appendix: Test Checklist

### Pre-Implementation
- [ ] Finalize v2 API spec (OpenAPI YAML)
- [ ] Set up test infrastructure (Docker, CI/CD, coverage reporting)
- [ ] Create test data fixtures
- [ ] Define golden baselines (v1 responses)

### During Implementation
- [ ] Write unit tests alongside code (95% coverage)
- [ ] Write integration tests for each endpoint pair (v1 + v2)
- [ ] Run compat tests after each v1 change
- [ ] Generate coverage reports weekly

### Pre-Release
- [ ] Freeze feature development (code freeze)
- [ ] Run full test suite 3 consecutive times (0 flakes)
- [ ] Manual E2E testing (5 critical user journeys)
- [ ] Security review + penetration testing
- [ ] Performance baseline established

### Monitoring
- [ ] Set up SLO dashboard (latency, error rate)
- [ ] Configure alerting (errors > 0.1%, latency > 500ms p95)
- [ ] Daily regression report (golden baseline diff)
