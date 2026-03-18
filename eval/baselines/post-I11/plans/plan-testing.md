# Plan: REST API v1→v2 Migration with Comprehensive Testing Strategy

## Executive Summary

This plan guides a 3-month migration of a user management REST API from v1 to v2, adding pagination, rate limiting, and improved error responses while maintaining full backward compatibility. **Testing is the primary control mechanism**, with multiple validation gates ensuring zero regression and safe coexistence of both API versions.

---

## 1. Current State Assessment

### v1 API Endpoints
- `POST /users/register` — user registration
- `POST /users/login` — authentication
- `GET /users/{id}` — profile retrieval
- `PUT /users/{id}` — profile update
- `DELETE /users/{id}` — account deletion
- `GET /users` — user list (no pagination)

### v1 Characteristics
- **No pagination**: all users returned in single response
- **No rate limiting**: vulnerable to abuse
- **Generic error responses**: HTTP status codes only, minimal detail
- **No versioning**: single endpoint namespace
- **Synchronous operations**: all requests completed in single call

### Known Limitations
- Large user lists cause OOM or timeout
- No protection against brute-force login attempts
- Client confusion on failed requests (missing error codes/reasons)
- Hard to extend without breaking clients

---

## 2. V2 Feature Requirements

### 2.1 Pagination
- **List endpoint**: `GET /v2/users?page=1&limit=20&sort_by=created_at&sort_order=asc`
- **Response wrapper**:
  ```json
  {
    "data": [...],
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
- **Cursor-based alternative** (optional Phase 2): stable pagination for real-time data

### 2.2 Rate Limiting
- **Token bucket algorithm**: 100 requests per 15 minutes per user
- **Anonymous limits**: 20 requests per 15 minutes per IP
- **Headers**:
  ```
  X-RateLimit-Limit: 100
  X-RateLimit-Remaining: 87
  X-RateLimit-Reset: 1647302400
  ```
- **429 response** when exceeded with `Retry-After` header

### 2.3 Improved Error Responses
- **Structured error format**:
  ```json
  {
    "error": {
      "code": "VALIDATION_ERROR",
      "message": "Invalid email format",
      "details": [
        {
          "field": "email",
          "issue": "INVALID_FORMAT",
          "suggestion": "Use valid RFC 5322 email"
        }
      ],
      "timestamp": "2026-03-18T12:00:00Z",
      "request_id": "req_abc123xyz"
    }
  }
  ```
- **Standard error codes**: `AUTH_FAILED`, `VALIDATION_ERROR`, `RESOURCE_NOT_FOUND`, `RATE_LIMITED`, `SERVER_ERROR`
- **Request tracing**: every response includes unique `request_id`

### 2.4 Backward Compatibility
- **Dual routing**: `/users/...` (v1) routes to v1 handlers, `/v2/users/...` to v2
- **v1 endpoint stability**: no breaking changes to existing endpoints
- **Deprecation headers**: v1 endpoints return `Deprecation: true` + `Sunset` date
- **Migration timeline**: v1 fully supported for 3 months, then sunset

---

## 3. Testing Strategy

### 3.1 Test Pyramid

```
        △
       ╱ ╲  E2E/Integration (10%) — real DB, real rate limiter
      ╱───╲ Contract & Compatibility Tests
     ╱─────╲ Integration Tests (25%) — mocked dependencies
    ╱───────╲ Unit Tests (65%) — pure functions, mocks
```

### 3.2 Unit Test Suite (65% of tests)

**Scope**: Individual functions, handlers, validators in isolation

#### Test Categories

1. **Pagination Logic**
   - `calculatePage()`: page bounds, edge cases (page=0, page=999999)
   - `calculateLimit()`: min/max enforcement (1–100 items)
   - `buildPaginationMeta()`: correct totals and has_next/has_previous
   - Offset calculation for cursor-based (Phase 2)
   - Tests per function: 8–12 cases

2. **Rate Limiting Logic**
   - Token bucket algorithm:
     - Initial bucket state (100 tokens)
     - Token consumption and refill
     - Time-based expiry
   - Edge cases:
     - Exact limit hit (100/100)
     - Burst requests (10 in 1 second)
     - Multiple identities (user vs. IP)
   - Tests per function: 10–15 cases

3. **Error Response Builders**
   - Correct error code assignment for each error type
   - Field-level error details with suggestions
   - Request ID generation and uniqueness
   - Timestamp formatting (ISO 8601)
   - Tests: 8–10 cases per error type (5 error types)

4. **Validation Functions**
   - Email validation: valid/invalid RFC 5322 formats
   - Password complexity: length, special chars, uppercase/lowercase
   - User ID format: UUID, numeric ID, null/empty
   - Pagination params: string→number coercion, negative values
   - Tests: 6–10 cases per validator

5. **Data Transformation**
   - v1 user model → v2 user schema (new fields, dropped fields)
   - Database row → REST response (null handling, date formatting)
   - Request body → internal model (snake_case → camelCase conversion)
   - Tests: 5–8 cases per transformer

**Tools**: Vitest (unit test framework), Sinon/Jest for mocks, fast in-memory test doubles

**Target Coverage**: ≥90% line coverage for all business logic

---

### 3.3 Integration Test Suite (25% of tests)

**Scope**: Components working together with mocked external dependencies (DB, cache, auth)

#### Test Categories

1. **API Endpoint Tests (v2)**
   - `POST /v2/users/register`:
     - Happy path: valid email/password → user created with 201 status
     - Duplicate email → 409 Conflict
     - Invalid email → 400 Bad Request with field errors
     - Password too weak → 400 with suggestions
   - `POST /v2/users/login`:
     - Valid credentials → 200 + JWT token + rate limit headers
     - Invalid password → 401 Unauthorized
     - Rate limit exceeded → 429 with Retry-After
   - `GET /v2/users`:
     - Default pagination (page=1, limit=20)
     - Custom pagination params
     - Sort by created_at, updated_at, name
     - Filter by role, status (if applicable)
     - Verify pagination metadata accuracy
   - `GET /v2/users/{id}`:
     - Existing user → 200 + user data
     - Non-existent user → 404 with structured error
     - Unauthorized access (wrong user) → 403 Forbidden
   - `PUT /v2/users/{id}`:
     - Valid update → 200 + updated user
     - Partial update → only updated fields changed
     - Invalid fields → 400 with field-level errors
   - `DELETE /v2/users/{id}`:
     - Valid deletion → 204 No Content
     - Non-existent user → 404
     - Already deleted → 404 (idempotent)

2. **Backward Compatibility Tests (v1)**
   - `GET /users` → v1 response (no pagination wrapper) even after v2 release
   - `POST /users/login` → no rate limit headers in v1 (only in v2)
   - `GET /users/{id}` → old response schema
   - Error responses from v1 → minimal format (HTTP status only)
   - Deprecation headers present on all v1 responses

3. **Rate Limiting Integration**
   - Mocked token bucket storage (Redis or in-memory)
   - Request sequence: 100 successful, 101st returns 429
   - Verify X-RateLimit headers decrease correctly
   - Verify token refill after 15-minute window
   - Different identities (user_id) have separate buckets
   - Anonymous requests (IP-based) limited separately

4. **Error Response Consistency**
   - All error types return structured format (never raw exceptions)
   - Request ID present in all responses
   - Timestamp in ISO 8601 format
   - Error code matches HTTP status
   - Field-level errors only on 400 responses
   - No sensitive data in error messages

5. **Middleware Chain**
   - Request → Auth → RateLimit → Validation → Handler → ErrorHandler → Response
   - Verify each middleware runs in correct order
   - Verify middleware can short-circuit (rate limit before auth)
   - Verify error from early middleware reaches client correctly

**Tools**: Supertest (HTTP assertions), mocked database layer, in-memory rate limit store, Vitest

**Target Coverage**: ≥80% endpoint coverage, all happy paths + critical error paths

---

### 3.4 Contract & Compatibility Tests (10% of tests)

**Scope**: v1 and v2 APIs meet clients' expectations across transition period

#### Test Categories

1. **v1 Contract Tests** (backward compatibility guarantee)
   - OpenAPI 3.0 spec for v1 (document all responses)
   - Generate consumer contract tests from spec
   - Verify actual responses match schema
   - Example:
     ```
     GET /users/123
     Expected: { id: string, name: string, email: string }
     Actual response validated against schema
     ```

2. **v2 Contract Tests** (forward compatibility specification)
   - OpenAPI 3.0 spec for v2 (document all changes)
   - Paginated endpoints: verify pagination object always present
   - Error responses: always include error.code and error.details
   - Headers: X-RateLimit-* always present on v2

3. **Request/Response Schema Validation**
   - All requests/responses automatically validated against OpenAPI
   - Fails fast during integration tests if response doesn't match schema
   - Tools: Ajv (JSON Schema validator), openapi-enforcer

4. **Migration Path Validation**
   - Clients can upgrade incrementally (v1 requests still work)
   - Clients using v2 don't break when v1 sunsets (3 months)
   - v1 deprecation headers guide clients to v2 documentation

**Tools**: OpenAPI generators, Prism (mock server from spec), Ajv validators

**Target**: ≥95% spec compliance (no undocumented endpoints or behaviors)

---

### 3.5 E2E/Integration Tests (10% of tests)

**Scope**: Real database, real rate limiter (or production-like), full request flow

#### Test Categories

1. **Real Database Tests**
   - Spin up PostgreSQL/MongoDB in Docker container
   - Test register → login → get profile → update profile → delete
   - Verify data persists correctly in DB
   - Verify concurrent writes don't corrupt data
   - Tests: 5–10 full workflows

2. **Real Rate Limiter Tests**
   - Use Redis or production rate limiter
   - Send 100 requests, verify 101st blocked
   - Verify refill after window expires
   - Multiple concurrent clients
   - Tests: 3–5 realistic traffic patterns

3. **Migration Workflow E2E**
   - Phase 1: Register user via v1, login via v1
   - Phase 2: Same user logs in via v2 (backward compat)
   - Phase 3: Switch to v2 register/login
   - Verify user data consistent across versions

**Tools**: Testcontainers (Docker orchestration), Redis test utilities, real test DB

**Target**: ≥1 full workflow per major feature (register, login, list, update, delete)

---

## 4. Test Coverage Goals

### 4.1 Metrics & Targets

| Metric | Target | Rationale |
|--------|--------|-----------|
| **Line Coverage** | ≥90% | Business logic fully exercised |
| **Branch Coverage** | ≥85% | All conditional paths tested |
| **Function Coverage** | ≥95% | Every exported function has at least one test |
| **Endpoint Coverage** | ≥90% | All v1 + v2 endpoints tested |
| **Error Path Coverage** | 100% | Every error code tested at least once |
| **Rate Limiting Coverage** | 100% | Edge cases (exact limit, expiry, concurrency) |
| **Backward Compat Coverage** | 100% | All v1 endpoints still work after v2 release |

### 4.2 Coverage Dashboard

- **CI/CD integration**: Coverage reports in GitHub Actions
- **Trends**: Track coverage over time (should monotonically increase)
- **Thresholds**: Fail CI if coverage drops below targets
- **Report**: HTML coverage report generated per test run

```bash
# Example CI step
npm run test -- --coverage
# → generates coverage/index.html
# → fails if coverage < threshold
```

### 4.3 Exclusions

- Exclude `main.ts` entry point (minimal logic)
- Exclude third-party library adapters (e.g., `db-adapter.ts` wrapping ORM)
- Exclude pure data transfer objects (no logic)

---

## 5. Validation Gates

### 5.1 Pre-Development Gate

**Before writing v2 code**: verify we can test it

- [ ] Design OpenAPI specs for v1 (document current state)
- [ ] Design OpenAPI specs for v2 (document desired state)
- [ ] Set up test infrastructure (Vitest, Supertest, Docker)
- [ ] Establish baseline coverage metrics
- [ ] Create test database schema
- [ ] Create mock rate limiter

**Owner**: Tech Lead
**Duration**: 1 day
**Output**: Specs + test framework ready

---

### 5.2 Feature Branch Gate

**For each feature** (pagination, rate limiting, error handling):

1. **Unit Test Coverage**: ≥90% for new code
2. **Integration Test Coverage**: ≥80% for new endpoints
3. **No Regressions**: All v1 endpoint tests still pass
4. **Contract Compliance**: New responses validate against OpenAPI spec
5. **Code Review**: At least 1 approval from code owner

**Validation steps**:
```bash
# Run on each PR
make test:unit         # unit tests + coverage report
make test:integration  # integration tests + v1 compat tests
make test:contract     # OpenAPI validation
npm run lint           # code quality
```

**Gate Decision**: Require all checks ✓ before merge

**Owner**: Pull Request reviewer
**Duration**: Per-feature (typically 2–3 hours of testing)

---

### 5.3 Phase Integration Gate

**At end of each 1-month phase**:

1. **Coverage Maintained**: Overall coverage ≥90%
2. **All E2E Tests Pass**: Real DB + real rate limiter tests 100% pass
3. **Load Test Pass**: 1000 req/sec for 5 minutes, rate limiting works
4. **Backward Compat Audit**: All v1 endpoints tested manually + automated
5. **Documentation Updated**: OpenAPI specs, migration guide, changelog

**Load Test Example**:
```bash
npm run test:load -- --duration=5m --rps=1000 --endpoints=all
# Verifies rate limiting doesn't crash under load
# Verifies rate limit headers accurate
```

**Gate Decision**: Can only proceed to next phase if all checks ✓

**Owner**: Product Owner + Tech Lead
**Duration**: 2–3 days per phase

---

### 5.4 Release Gate (Month 3)

**Before v2 goes to production**:

1. **Coverage**: All metrics at target (≥90% line, ≥85% branch, 100% error paths)
2. **E2E Success**: 10 complete workflows (register→login→update→delete) pass with real DB/Redis
3. **Backward Compat**: v1 endpoints 100% unchanged (all tests pass)
4. **Stress Test**: 5000 req/sec for 15 minutes, rate limiter accurate, no data loss
5. **Security Audit**: No sensitive data in logs, errors don't leak system details
6. **Performance Baseline**: v2 endpoints within 10% of v1 latency
7. **Migration Plan**: Runbook for v1 sunset (month 4–6)

**Gate Decision**: Only release if all checks ✓

**Owner**: Release Manager + Security
**Duration**: 5–7 days pre-release

---

## 6. Backward Compatibility Approach

### 6.1 Dual Routing

```
Client
  ├─ GET /users/123       → v1 Handler
  ├─ GET /v2/users/123    → v2 Handler
  ├─ POST /users/login    → v1 Handler
  └─ POST /v2/users/login → v2 Handler
```

**Implementation**:
```typescript
// routes.ts
app.get('/users/:id', v1UserHandler);
app.get('/v2/users/:id', v2UserHandler);
```

### 6.2 Deprecation Strategy

**v1 endpoints return deprecation metadata**:
```
HTTP/1.1 200 OK
Deprecation: true
Sunset: Sun, 18 Jun 2026 00:00:00 GMT
Link: <https://api.example.com/docs/v2>; rel="successor-version"
Content-Type: application/json

{ "id": "123", "name": "John" }
```

**Timeline**:
- Month 0: v2 released, v1 deprecated (warnings)
- Month 1–3: Both v1 + v2 fully operational
- Month 4: v1 endpoints return 410 Gone
- Month 6: v1 code removed

### 6.3 Testing Backward Compatibility

**For each v1 endpoint**:
```typescript
describe('GET /users/:id (v1 backward compat)', () => {
  test('returns v1 schema', async () => {
    const res = await request(app).get('/users/123');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      id: string,
      name: string,
      email: string
      // Note: NO pagination, NO rate limit headers
    });
  });

  test('v2 endpoint returns v2 schema', async () => {
    const res = await request(app).get('/v2/users/123');
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty('pagination'); // v2 only
    expect(res.headers['x-ratelimit-limit']).toBeDefined(); // v2 only
  });

  test('both endpoints read same user data', async () => {
    const v1 = await request(app).get('/users/123');
    const v2 = await request(app).get('/v2/users/123');
    expect(v1.body.id).toBe(v2.body.data.id); // adjusted for v2 wrapper
  });
});
```

### 6.4 Database Migrations

**Strategy**: Zero-downtime migrations with backward compat

- Add new columns (e.g., `last_login_at`) without dropping old columns
- Code reads from new columns, writes to both old + new (sync period)
- After month 3, stop writing to old columns
- Remove old columns in month 6

**Testing**:
```typescript
test('creates user with both v1 and v2 fields', async () => {
  const user = await User.create({ ... });
  expect(user.email).toBeDefined();      // v1 field
  expect(user.created_at).toBeDefined(); // v2 field (new)
});
```

---

## 7. Implementation Phases (3 Months)

### Phase 1: Foundation (Month 0, weeks 1–3)

**Goals**: Set up infrastructure, implement pagination, write tests

| Week | Tasks | Tests | Validation |
|------|-------|-------|-----------|
| 1 | Specs (OpenAPI), test infra, scaffolding | Foundation tests | Pre-Dev Gate ✓ |
| 2 | Pagination logic + `/v2/users` endpoint | Unit (pagination) 12 tests | Feature Branch Gate ✓ |
| 3 | Integration tests for `/v2/users`, v1 compat | Integration (list) 8 tests | Phase 1 Gate ✓ |

**Deliverables**:
- `/v2/users` endpoint with pagination
- OpenAPI spec for v2
- 50+ unit + integration tests
- Coverage ≥85%

**Test Count**: ~50 tests

---

### Phase 2: Rate Limiting & Errors (Month 1–2, weeks 4–7)

**Goals**: Implement rate limiting, improved error responses, register/login v2

| Week | Tasks | Tests | Validation |
|------|-------|-------|-----------|
| 4 | Rate limiter logic + token bucket | Unit (rate limit) 15 tests | Feature Branch Gate ✓ |
| 5 | Error response builders + error handling | Unit (errors) 10 tests | Feature Branch Gate ✓ |
| 6 | v2 register/login + rate limit integration | Integration (auth) 12 tests | Feature Branch Gate ✓ |
| 7 | Contract tests, load tests | E2E (load) 1000 req/sec test | Phase 2 Gate ✓ |

**Deliverables**:
- Rate limiting on all v2 endpoints
- Structured error responses
- `/v2/users/register` + `/v2/users/login`
- Load test passing (1000 req/sec)
- Contract tests validating OpenAPI spec

**Test Count**: ~80 tests (cumulative 130)

---

### Phase 3: Polish & Release (Month 2–3, weeks 8–12)

**Goals**: Final testing, documentation, migration runbook

| Week | Tasks | Tests | Validation |
|------|-------|-------|-----------|
| 8 | Complete v2 endpoints (PUT, DELETE) | Integration (full CRUD) 10 tests | Feature Branch Gate ✓ |
| 9 | E2E workflows (real DB + Redis) | E2E (workflows) 10 tests | Feature Branch Gate ✓ |
| 10 | Security audit, performance baseline | Security + perf tests 5 tests | Phase 3 Gate ✓ |
| 11–12 | Stress tests, migration docs, release prep | Stress test (5000 req/sec) | Release Gate ✓ |

**Deliverables**:
- Complete v2 API (all CRUD operations)
- 150+ comprehensive tests
- Coverage ≥90% line, ≥85% branch
- Migration runbook for v1 sunset
- Performance baseline documented
- Stress test passing (5000 req/sec)

**Test Count**: ~50 new tests (cumulative 180)

---

## 8. Risk Mitigation

### 8.1 Identified Risks

| Risk | Probability | Impact | Mitigation |
|------|-------------|--------|-----------|
| **Rate limiter bug causes false blocks** | High | High | Unit + integration tests, load tests with real limiter |
| **Backward compat broken** | Medium | Critical | Dual routing, v1 compat tests on every change |
| **Coverage gaps miss bugs** | Medium | High | Branch coverage ≥85%, mandatory code review |
| **Pagination off-by-one errors** | Medium | Medium | 12+ unit tests for edge cases, E2E verification |
| **Error handling misses cases** | Medium | Medium | Error matrix in tests, 100% error code coverage |
| **Performance degrades** | Medium | Medium | Performance baseline test, load tests |
| **Data corruption in migration** | Low | Critical | Zero-downtime migration approach, dual-write testing |
| **Rate limit window miscalculation** | Low | Medium | Time-based unit tests with mocked clocks |

### 8.2 Testing-Based Mitigations

1. **Branch coverage ≥85%**: Catches logic errors in conditions
2. **Load tests (1000–5000 req/sec)**: Validates rate limiter under stress
3. **E2E with real DB/Redis**: Catches integration issues
4. **Backward compat tests on every change**: Prevents accidental breaking changes
5. **Contract tests from OpenAPI spec**: Ensures API matches documentation
6. **Time-mocking in unit tests**: Catches clock-related bugs

### 8.3 Rollback Plan

If critical bug found in production:

1. **Immediate**: Revert v2 deployment
2. **Short-term**: Disable v2 endpoints (return 503)
3. **Medium-term**: Fix bug, re-test, redeploy
4. **Communication**: Notify clients via status page

**Testing helps prevent**: Most bugs caught before release via feature branch gate

---

## 9. Success Criteria

### 9.1 Quality Metrics

- [ ] **Line coverage**: ≥90% for all phases
- [ ] **Branch coverage**: ≥85%
- [ ] **Error path coverage**: 100% (every error code tested)
- [ ] **Endpoint coverage**: 100% of v1 + v2 endpoints tested
- [ ] **Backward compat**: All v1 tests pass throughout migration
- [ ] **Load performance**: 5000 req/sec without errors
- [ ] **Rate limiting accuracy**: Within 1% of configured limits
- [ ] **Zero production incidents**: No bugs from API changes

### 9.2 Timeline & Milestones

- **End of Phase 1**: Pagination + 50 tests + pre-dev gate passed
- **End of Phase 2**: Rate limiting + errors + 130 tests + phase 2 gate passed
- **End of Phase 3**: Complete v2 + 180 tests + release gate passed
- **Month 4**: Begin v1 deprecation (410 Gone responses)
- **Month 6**: v1 code removal complete

### 9.3 Stakeholder Sign-Off

| Stakeholder | Sign-Off Criteria | Timeline |
|-------------|-------------------|----------|
| **Tech Lead** | Coverage targets met, tests pass | End of each phase |
| **Product Owner** | Feature completeness, backward compat | End of Phase 2, 3 |
| **Security** | No sensitive data leaks, audit passed | Week 10–11 |
| **DevOps** | Load test passing, deployment runbook ready | Week 11 |
| **QA** | E2E tests green, stress test passed | Week 12 |

---

## 10. Tools & Frameworks

### 10.1 Testing Stack

| Layer | Tool | Purpose |
|-------|------|---------|
| **Unit Testing** | Vitest 3.0+ | Fast test runner, mocking, coverage |
| **HTTP Testing** | Supertest | Route testing, assertions |
| **Mocking** | Sinon / Vitest.mock | Dependency mocking |
| **Schema Validation** | Ajv + OpenAPI Enforcer | Contract testing |
| **Load Testing** | k6 or Apache Bench | Rate limiting, stress testing |
| **API Spec** | OpenAPI 3.0 (Swagger) | Contract definition |
| **Database Testing** | Testcontainers | Docker-based test DB |
| **Coverage Reporting** | Vitest + c8 | Coverage metrics, HTML reports |

### 10.2 Test File Structure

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
  │   └── rate-limit.integration.test.ts (8 tests)
  ├── contract/
  │   ├── v1.schema.test.ts       (5 tests)
  │   ├── v2.schema.test.ts       (5 tests)
  │   └── compat.test.ts          (5 tests)
  └── e2e/
      ├── workflow.test.ts        (10 tests)
      ├── load.test.ts            (1 test: 5000 req/sec)
      └── stress.test.ts          (1 test: 15 min endurance)
```

### 10.3 CI/CD Integration

```yaml
# .github/workflows/test.yml
name: Test Gate
on: [pull_request]
jobs:
  unit:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v3
      - uses: node/setup-node@v3
      - run: npm run test:unit -- --coverage
      - run: npm run lint
      - uses: codecov/codecov-action@v3

  integration:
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
      - uses: node/setup-node@v3
      - run: npm run test:integration

  contract:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v3
      - uses: node/setup-node@v3
      - run: npm run test:contract

  gates:
    needs: [unit, integration, contract]
    runs-on: ubuntu-latest
    steps:
      - run: |
          if [[ ${{ job.status }} == "failure" ]]; then
            echo "Test gate failed"
            exit 1
          fi
```

### 10.4 Example Test: Pagination Edge Case

```typescript
// tests/unit/pagination.test.ts
import { describe, it, expect } from 'vitest';
import { calculatePage, buildPaginationMeta } from '@/services/pagination';

describe('Pagination', () => {
  describe('calculatePage', () => {
    it('rejects page 0', () => {
      expect(() => calculatePage(0, 100)).toThrow('Page must be ≥ 1');
    });

    it('accepts page 1', () => {
      expect(calculatePage(1, 100)).toBe(0); // offset 0
    });

    it('rejects page > available pages', () => {
      // 100 items, 20/page = 5 pages max
      expect(() => calculatePage(6, 100, 20)).toThrow('Page exceeds total');
    });

    it('calculates correct offset for page 3, limit 20', () => {
      expect(calculatePage(3, 100, 20)).toBe(40); // offset = (3-1) * 20
    });
  });

  describe('buildPaginationMeta', () => {
    it('has_next true when more items exist', () => {
      const meta = buildPaginationMeta(1, 20, 100);
      expect(meta.has_next).toBe(true);
      expect(meta.has_previous).toBe(false);
    });

    it('has_next false on last page', () => {
      const meta = buildPaginationMeta(5, 20, 100); // page 5, 100 items, 20/page
      expect(meta.has_next).toBe(false);
      expect(meta.has_previous).toBe(true);
    });

    it('calculates total_pages correctly', () => {
      expect(buildPaginationMeta(1, 20, 100).total_pages).toBe(5);
      expect(buildPaginationMeta(1, 20, 101).total_pages).toBe(6);
      expect(buildPaginationMeta(1, 20, 1).total_pages).toBe(1);
    });
  });
});
```

### 10.5 Example Integration Test: Rate Limiting

```typescript
// tests/integration/rate-limit.test.ts
import { describe, it, expect, beforeEach } from 'vitest';
import request from 'supertest';
import app from '@/app';
import { InMemoryRateLimiter } from '@/services/rate-limiter';

describe('Rate Limiting Integration', () => {
  let limiter: InMemoryRateLimiter;

  beforeEach(() => {
    limiter = new InMemoryRateLimiter(100, 15 * 60); // 100/15min
  });

  it('allows first 100 requests', async () => {
    for (let i = 0; i < 100; i++) {
      const res = await request(app)
        .post('/v2/users/login')
        .set('X-User-ID', 'user-123')
        .send({ email: 'test@example.com', password: 'password' });

      expect(res.status).not.toBe(429);
      expect(res.headers['x-ratelimit-remaining']).toBe(String(99 - i));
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
    expect(res.headers['x-ratelimit-remaining']).toBe('0');
    expect(res.headers['retry-after']).toBeDefined();
  });

  it('isolates limits per user', async () => {
    // User A uses 50
    for (let i = 0; i < 50; i++) {
      await request(app)
        .post('/v2/users/login')
        .set('X-User-ID', 'user-a')
        .send({ email: 'a@example.com', password: 'password' });
    }

    // User B can still use 100
    for (let i = 0; i < 100; i++) {
      const res = await request(app)
        .post('/v2/users/login')
        .set('X-User-ID', 'user-b')
        .send({ email: 'b@example.com', password: 'password' });

      expect(res.status).not.toBe(429);
    }

    // User B's 101st fails
    const res = await request(app)
      .post('/v2/users/login')
      .set('X-User-ID', 'user-b')
      .send({ email: 'b@example.com', password: 'password' });

    expect(res.status).toBe(429);
  });
});
```

---

## 11. Appendix: OpenAPI Spec Summary

### v1 API (unchanged)

```yaml
openapi: 3.0.0
info:
  title: User Management API (v1 - Deprecated)
  version: 1.0.0
  deprecated: true
paths:
  /users:
    get:
      deprecated: true
      responses:
        200:
          content:
            application/json:
              schema:
                type: array
                items: { $ref: '#/components/schemas/UserV1' }
  /users/{id}:
    get:
      deprecated: true
      responses:
        200:
          content:
            application/json:
              schema: { $ref: '#/components/schemas/UserV1' }
```

### v2 API

```yaml
openapi: 3.0.0
info:
  title: User Management API (v2)
  version: 2.0.0
paths:
  /v2/users:
    get:
      parameters:
        - name: page
          in: query
          schema: { type: integer, default: 1, minimum: 1 }
        - name: limit
          in: query
          schema: { type: integer, default: 20, minimum: 1, maximum: 100 }
      responses:
        200:
          content:
            application/json:
              schema:
                properties:
                  data:
                    type: array
                    items: { $ref: '#/components/schemas/UserV2' }
                  pagination: { $ref: '#/components/schemas/PaginationMeta' }
        429:
          description: Rate limited
          headers:
            X-RateLimit-Limit:
              schema: { type: integer }
            X-RateLimit-Remaining:
              schema: { type: integer }
            Retry-After:
              schema: { type: integer }
  /v2/users/register:
    post:
      requestBody:
        content:
          application/json:
            schema: { $ref: '#/components/schemas/RegisterRequest' }
      responses:
        201:
          content:
            application/json:
              schema: { $ref: '#/components/schemas/UserV2' }
        400:
          content:
            application/json:
              schema: { $ref: '#/components/schemas/ErrorResponse' }
components:
  schemas:
    UserV2:
      type: object
      properties:
        id: { type: string }
        email: { type: string, format: email }
        name: { type: string }
        created_at: { type: string, format: date-time }
        updated_at: { type: string, format: date-time }
    PaginationMeta:
      type: object
      properties:
        page: { type: integer }
        limit: { type: integer }
        total: { type: integer }
        total_pages: { type: integer }
        has_next: { type: boolean }
        has_previous: { type: boolean }
    ErrorResponse:
      type: object
      required: [error]
      properties:
        error:
          type: object
          required: [code, message]
          properties:
            code:
              type: string
              enum: [VALIDATION_ERROR, AUTH_FAILED, RESOURCE_NOT_FOUND, RATE_LIMITED, SERVER_ERROR]
            message: { type: string }
            details:
              type: array
              items:
                type: object
                properties:
                  field: { type: string }
                  issue: { type: string }
                  suggestion: { type: string }
            timestamp: { type: string, format: date-time }
            request_id: { type: string }
```

---

## 12. Checklist: Validation Gates

### Pre-Development Gate
- [ ] v1 OpenAPI spec written
- [ ] v2 OpenAPI spec written
- [ ] Test infrastructure set up (Vitest, Supertest, Docker)
- [ ] Mock rate limiter implemented
- [ ] Test database schema created
- [ ] Coverage thresholds documented

### Feature Branch Gate (repeats per feature)
- [ ] Unit tests: ≥90% coverage for new code
- [ ] Integration tests: ≥80% coverage for new endpoints
- [ ] No regressions: all v1 endpoint tests pass
- [ ] Contract compliance: responses validate against OpenAPI
- [ ] Code review: ≥1 approval
- [ ] CI/CD green: lint + test gates pass

### Phase Gate (end of each month)
- [ ] Overall coverage ≥85%
- [ ] All E2E tests pass (real DB + Redis)
- [ ] Load test pass: 1000 req/sec for 5 minutes
- [ ] Backward compat audit: all v1 endpoints tested
- [ ] Documentation updated: OpenAPI, migration guide, changelog

### Release Gate (Month 3)
- [ ] Line coverage ≥90%
- [ ] Branch coverage ≥85%
- [ ] Error path coverage 100%
- [ ] E2E workflow success: 10 complete scenarios
- [ ] Stress test: 5000 req/sec for 15 minutes
- [ ] Security audit: no sensitive data leaks
- [ ] Performance baseline: v2 within 10% of v1
- [ ] Migration runbook approved by DevOps
- [ ] All stakeholders signed off

---

## Summary

This plan provides a structured 3-month migration from REST API v1 to v2 with **testing as the primary control mechanism**. The comprehensive testing strategy (180+ tests across unit, integration, contract, and E2E layers) ensures:

✅ Zero regression (v1 fully backward compatible)
✅ All v2 features thoroughly validated (pagination, rate limiting, errors)
✅ High code quality (≥90% line coverage, ≥85% branch coverage)
✅ Safe coexistence of v1 + v2 during transition
✅ Confident v1 sunset after 3 months

Multiple validation gates at feature, phase, and release levels catch bugs early and ensure only production-ready code ships. Success is measured by metrics: coverage targets, load test performance, zero production incidents, and on-time delivery.

