# Plan: REST API v1→v2 Migration with Comprehensive Testing & Validation Gates

## 1. Executive Summary

This plan outlines a structured 3-month API migration strategy for a user management service from v1 to v2. The migration introduces pagination, rate limiting, and improved error responses while maintaining **full backward compatibility**. Testing and validation gates are the cornerstone—every feature release must pass multiple regression gates before production deployment.

**Key Principle**: Measure first, change second. Every test phase produces baseline metrics that inform rollout decisions.

---

## 2. Current State Assessment

### v1 API Surface
- **Endpoints**: User registration, login/auth, profile CRUD, password reset
- **Response Format**: Fixed JSON objects (no pagination)
- **Error Handling**: Inconsistent status codes, plain-text error messages
- **Rate Limiting**: None (vulnerable to abuse)
- **Authentication**: Bearer token (JWT or session-based)
- **Data Constraints**: No explicit validation specs

### Known Gaps
- No list-level pagination (full user dumps in single response)
- Missing structured error responses
- No rate limit feedback to clients
- Inconsistent field naming/types across endpoints
- No API versioning headers or deprecation signals

---

## 3. v2 Feature Requirements

### 3.1 Pagination
- **List Endpoints**: All `/users`, `/profiles`, `/logs` return paginated results
- **Parameters**: `page`, `limit` (default 20, max 100)
- **Metadata**: Include `total`, `page_count`, `current_page`, `has_next`
- **Cursor Support** (optional Phase 2): Append cursor-based pagination for large datasets

### 3.2 Rate Limiting
- **Tier 1** (Unauthenticated): 10 req/min per IP
- **Tier 2** (Authenticated): 100 req/min per user ID
- **Headers**: `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`
- **Status Code**: `429 Too Many Requests` with retry-after

### 3.3 Improved Error Responses
- **Standard Format**:
  ```json
  {
    "error": {
      "code": "INVALID_EMAIL",
      "message": "Email format is invalid",
      "details": {
        "field": "email",
        "value": "user@invalid"
      }
    }
  }
  ```
- **Status Codes**: 400 (validation), 401 (auth), 403 (forbidden), 409 (conflict), 429 (rate limit), 500 (server)

### 3.4 Backward Compatibility
- **Dual Stack**: v1 routes remain fully operational
- **Route Versioning**: `/api/v1/*` and `/api/v2/*` serve in parallel
- **Graceful Deprecation**: HTTP `Deprecation` header signals v1 sunset (month 1 of transition)
- **No Breaking Changes**: v1 clients unaffected for 3 months

---

## 4. Testing Strategy & Validation Gates

### 4.1 Testing Pyramid

```
                    E2E / Production Tests (10%)
                   /          \
                Integration Tests (30%)
               /                   \
          Unit Tests (60%)
```

#### **Layer 1: Unit Tests (Target Coverage: 85%)**

**Scope**: Individual functions, validators, formatters
- **Pagination Logic**
  - Test offset calculation for page/limit combos
  - Boundary cases: page=0, limit=1000, page > max
  - Metadata generation accuracy
  - Test with 0, 1, 5, 100, 1000 items

- **Rate Limiting**
  - Token bucket algorithm correctness
  - Per-IP and per-user tracking
  - Expiration of rate limit windows
  - Edge case: clock skew, burst handling

- **Error Formatters**
  - Validation errors map to standard schema
  - Field errors include nested paths (e.g., "address.zip")
  - Sensitive data (passwords, tokens) never leak in error payloads
  - Different error types (validation, auth, server) format correctly

- **Request Validators**
  - Email regex: valid/invalid cases
  - Password strength: length, special chars, unicode
  - Pagination params: coercion, bounds checking
  - JSON schema compliance

**Test Technology**:
- Jest/Vitest with snapshot testing for error shapes
- 100% path coverage for validators
- Mutation testing (e.g., stryker) to verify test quality

**Validation Gate 1a (Unit): ≥85% code coverage, 0 uncovered critical paths**

---

#### **Layer 2: Integration Tests (Target Coverage: 70% of endpoints)**

**Scope**: API endpoint behavior, database interactions, external service calls

- **Pagination Integration**
  - GET `/api/v2/users?page=1&limit=10` returns correct subset
  - Database query optimized (no N+1, uses indexed columns)
  - Metadata mirrors actual database counts
  - Filter + pagination: `?role=admin&page=2&limit=5` works
  - Sorting + pagination: `?sort=created_at&order=desc&page=1`

- **Rate Limiting Integration**
  - Rapid requests trigger 429 on v2 endpoints
  - v1 endpoints NOT rate-limited (backward compat)
  - Redis/in-memory store tracks state correctly
  - Rate limit resets after window expires
  - Concurrent requests correctly increment counter

- **Error Response Integration**
  - POST `/api/v2/users` with `email: "invalid"` returns 400 with error code
  - POST `/api/v2/auth/login` with wrong password returns 401 (not 400)
  - POST `/api/v2/users` with duplicate email returns 409 (conflict)
  - Server errors (500) include request ID for tracing, no stack traces

- **Backward Compatibility Integration**
  - GET `/api/v1/users` (no pagination params) returns full list (unchanged)
  - GET `/api/v1/auth/login` accepts old request format
  - v1 error responses unchanged (old 4xx/5xx format)
  - v1 endpoints do NOT send rate-limit headers

- **Authentication**
  - v2 endpoints enforce bearer token validation
  - v1 endpoints accept existing token format
  - Token refresh works end-to-end
  - Expired tokens return 401

- **Database Consistency**
  - Create user in v2 API, read via v1 API—data matches
  - Update user via v1 API, list via v2 API with pagination—consistent state
  - Concurrent updates don't corrupt state (optimistic locks)

**Test Technology**:
- Integration test containers (testcontainers) for Redis, PostgreSQL
- Seeded database fixtures (known state before each test)
- Test users pre-created with known UUIDs
- Assertion libraries: jest-extended, chai

**Validation Gate 1b (Integration): All integration tests pass, ≥95% database consistency checks pass**

---

#### **Layer 3: Backward Compatibility Tests (Critical Path)**

**Scope**: Explicit validation that v1 clients remain unaffected

- **Legacy Client Simulation**
  - Automated test client mimicking v1 request patterns
  - Old request headers (no `Accept-Version`, no `User-Agent` hints)
  - Old response parsing: expects non-paginated lists
  - Verify no deprecation warnings break legacy clients

- **Data Contract Tests**
  - v1 response schema remains unchanged (no new required fields)
  - v1 response content matches pre-migration baseline
  - v2 responses backward-compatible (old fields present)
  - Field type consistency: string/number not switched

- **Endpoint Availability**
  - All v1 endpoints remain accessible
  - No v1 route shadowing or conflicts with v2
  - Health check endpoint includes both v1 and v2 status

- **Migration Window Testing**
  - Month 1: Both stacks operational, full data sync
  - Month 2: v2 in production, v1 in parallel (shadow reads)
  - Month 3: Sunset v1, monitor for client errors

**Test Technology**:
- OpenAPI/Swagger contract tests (Dredd, Schemathesis)
- Consumer-driven contracts (PACT)
- Baseline comparison tests (golden files)

**Validation Gate 1c (Backward Compat): 100% of v1 tests pass, 0 contract violations, <0.01% error rate in parallel testing**

---

#### **Layer 4: Performance & Load Tests**

**Scope**: Pagination and rate limiting at scale

- **Pagination Performance**
  - List 1M users, fetch page 1–query time <500ms
  - Database index on pagination columns verified
  - Memory usage for metadata generation constant (not O(n))
  - Metadata returned even if no users (empty page)

- **Rate Limiting Performance**
  - 1000 concurrent requests distribute correctly
  - Rate limit check adds <5ms latency per request
  - Token bucket algorithm doesn't degrade under load
  - Redis operations sub-millisecond (if used)

- **Stress Test Scenarios**
  - Burst traffic: 100 requests in 1 second to same endpoint
  - Sustained load: 50 req/sec for 5 minutes
  - Mixed v1/v2 traffic: both stacks remain responsive
  - Graceful degradation: if rate limiter fails, fail-open or fail-closed (decision point)

**Test Technology**:
- k6 or Apache JMeter load test scripts
- Production-like dataset (1M+ users)
- Automated performance regression detection (baseline vs. current)

**Validation Gate 1d (Performance): Pagination <500ms on large datasets, rate limiting <5ms overhead, p99 latency increase <10% from v1 baseline**

---

#### **Layer 5: Security & Compliance Tests**

**Scope**: Auth, injection, rate limiting abuse

- **Authentication & Authorization**
  - Unauthenticated requests to protected endpoints return 401
  - Rate limiting applies to unauthenticated users
  - Bearer token parsing handles edge cases (missing scheme, malformed)
  - Token expiration enforced (no clock skew exploits)

- **Input Validation**
  - SQL injection payloads in search/filter params safely escaped
  - XSS payloads in names, bios, emails stripped or sanitized
  - Pagination params coerced to integers (no string-as-number bugs)
  - Rate limit window param can't be negative

- **Data Exposure**
  - Error responses never leak internal IDs, database names, stack traces
  - Rate limit headers don't expose other users' limits
  - Pagination metadata accurate (can't enumerate all users from metadata alone)
  - Timestamps in responses don't leak internal timing info

- **Rate Limit Abuse**
  - Can't bypass rate limiting via header spoofing (X-Forwarded-For)
  - Can't reset rate limit by changing IP/user-agent
  - Rate limit applies per-IP correctly behind proxies (X-Real-IP trusted)

**Test Technology**:
- OWASP ZAP automated scans
- Manual penetration testing scenarios
- Secrets scanning (no API keys in responses)
- TLS/HTTPS enforcement tests

**Validation Gate 1e (Security): OWASP ZAP report 0 high/critical findings, authentication tests 100% pass, no secrets in responses**

---

### 4.2 Test Coverage Matrix

| Component        | Unit | Integration | Backward Compat | Performance | Security | Gate Target |
|------------------|------|-------------|-----------------|-------------|----------|------------|
| Pagination       | 90%  | 95%         | 100%            | Yes         | Yes      | ≥85% code + integration |
| Rate Limiting    | 90%  | 95%         | 100%            | Yes         | Yes      | ≥85% code + integration |
| Error Formatting | 95%  | 90%         | 100%            | —           | Yes      | ≥95% code |
| Auth/Tokens      | 85%  | 95%         | 100%            | —           | Yes      | ≥95% integration |
| v1 Endpoints     | —    | 100%        | 100%            | Yes         | Yes      | 100% pass rate |
| v2 Endpoints     | 80%  | 90%         | —               | Yes         | Yes      | ≥85% code + integration |

---

### 4.3 Validation Gates (Gating Strategy)

**Gate Structure**: Sequential gates, each must PASS before proceeding. If any gate fails, rollback and investigate.

#### **Gate A: Pre-Development (Week 1)**
- [ ] Unit test infrastructure in place (test runner, mocks, fixtures)
- [ ] Integration test environment ready (Docker Compose with services)
- [ ] v1 baseline established: performance metrics, error rates, coverage
- [ ] v2 API spec finalized and frozen
- **Owner**: Tech Lead
- **Decision**: Proceed to development or defer features

#### **Gate B: Feature Complete (Week 4)**
- [ ] v2 code complete (pagination, rate limiting, error handling)
- [ ] Unit tests written (≥85% coverage)
- [ ] All unit tests PASS
- [ ] Code review: 2 approvals, no critical findings
- [ ] No new security warnings (static analysis)
- **Owner**: Development Team
- **Decision**: Proceed to integration testing

#### **Gate C: Integration Testing (Week 6)**
- [ ] Integration tests written and passing (≥70% endpoint coverage)
- [ ] Database consistency verified
- [ ] Rate limiting works end-to-end
- [ ] Error responses conform to spec
- [ ] Performance benchmarks within limits
- **Owner**: QA Lead
- **Decision**: Proceed to backward compatibility phase

#### **Gate D: Backward Compatibility (Week 7)**
- [ ] v1 contract tests PASS (0 violations)
- [ ] v1 endpoints still accessible and return same data
- [ ] v1 error format unchanged
- [ ] No deprecation warnings in v1 responses
- [ ] Parallel testing with v1 & v2 simultaneously—error rates match
- **Owner**: Integration Team
- **Decision**: Safe to deploy to staging

#### **Gate E: Staging Validation (Week 8)**
- [ ] Deploy to staging: both v1 and v2 active
- [ ] Smoke tests pass
- [ ] 24-hour parallel run with production-like traffic
- [ ] v1 and v2 data remain consistent
- [ ] Rate limiting observed in practice (no false positives/negatives)
- [ ] Error responses match logs and monitoring
- [ ] Security scan clean (0 high findings)
- **Owner**: DevOps + Security
- **Decision**: Safe to deploy to production

#### **Gate F: Production Canary (Week 9–10, Days 1–14)**
- [ ] Deploy v2 to 5% of traffic
- [ ] Monitor error rates: v1 baseline ±2%
- [ ] Rate limit false positives: <0.1%
- [ ] Response time: p99 latency increase <10%
- [ ] No customer complaints (monitored)
- [ ] Logs and tracing show expected behavior
- **Owner**: SRE + Product
- **Decision**: Increase traffic or rollback

#### **Gate G: Production Ramp (Week 11–12, Days 15–30)**
- [ ] Increase to 50% of traffic
- [ ] Metrics stable over 7 days
- [ ] v1 traffic still healthy
- [ ] v2 performance sustained
- [ ] Rate limit effectiveness confirmed
- **Owner**: SRE + Product
- **Decision**: Go to 100% or pause

#### **Gate H: Full Production (Week 13+, Days 31+)**
- [ ] 100% traffic on v2
- [ ] v1 endpoints in parallel (no requests routed, ready for sunset)
- [ ] 30-day stabilization period
- [ ] Metrics healthy, no regressions
- **Owner**: Product + SRE
- **Decision**: Sunset v1 (Month 2 transition) or extend

#### **Gate I: v1 Sunset Preparation (Month 2)**
- [ ] Deprecation header added to v1 responses
- [ ] Migration guide published
- [ ] Outreach to known v1 consumers
- [ ] v2 feature parity confirmed
- [ ] Runbooks updated for v1 removal
- **Owner**: Product + DevOps
- **Decision**: Schedule sunset date

#### **Gate J: v1 Sunset (Month 3, Day 60+)**
- [ ] Monitor for incoming v1 requests
- [ ] If <1% traffic, proceed
- [ ] Remove v1 routes from load balancer
- [ ] Keep v1 code in repo for 1 month rollback window
- [ ] Post-mortem on migration
- **Owner**: DevOps
- **Decision**: Success or rollback

---

### 4.4 Automated Regression Testing

**Continuous Testing**: Every commit triggers test suite.

```yaml
Test Workflow:
  On: [push to develop, pull request]

  Stage 1: Lint & Build (5 min)
    - ESLint, Prettier
    - TypeScript compilation
    - Docker build validation

  Stage 2: Unit Tests (10 min)
    - Jest/Vitest
    - Coverage gate: must be ≥85% and >= current coverage
    - Mutation testing (fail if mutations kill <80% of tests)

  Stage 3: Integration Tests (15 min)
    - Testcontainers spin up PostgreSQL, Redis
    - Run integration suite
    - Database consistency checks

  Stage 4: Backward Compat Tests (10 min)
    - PACT tests (contract validation)
    - Baseline comparison (golden files)
    - v1 endpoint accessibility

  Stage 5: Security Scan (10 min)
    - OWASP ZAP baseline scan
    - Secrets scanning (git-secrets)
    - Dependency vulnerability scan (npm audit)

  Stage 6: Performance Regression (20 min)
    - k6 load test (limited dataset)
    - Pagination latency: <100ms for <1000 items
    - Rate limiting overhead: <5ms
    - Compare to baseline

  Total: ~70 minutes

  Merge Blocking:
    - Any stage fails → PR blocked
    - Coverage drops → PR blocked
    - Security findings → PR blocked (unless approved exception)
```

---

### 4.5 Test Data & Fixtures

**Fixture Strategy**: Repeatability and isolation.

```
test/fixtures/
  ├── users/
  │   ├── valid-user.json          # 50-field valid user
  │   ├── invalid-emails.json      # 100 bad email formats
  │   ├── sql-injection-payloads.json
  │   └── xss-payloads.json
  ├── db/
  │   ├── seed-1k-users.sql        # 1000 users for list tests
  │   ├── seed-1m-users.sql        # 1M users for perf tests
  │   └── seed-stress.sql          # Edge case users
  └── baseline/
      ├── v1-response-schemas.json
      └── performance-baseline.json  # Latency, throughput numbers
```

**Fixture Loading**:
- Unit tests: JSON fixtures loaded in memory
- Integration tests: Database seeded before each test, rolled back after
- Performance tests: Separate database snapshot, reused across runs
- Baseline: Committed to repo, versioned with code

---

## 5. Implementation Phases

### Phase 1: Core v2 API (Weeks 1–4)
- **Deliverables**:
  - v2 route handlers (paginated list endpoints)
  - Pagination middleware
  - Rate limiting middleware (in-memory or Redis)
  - Error formatter
  - Unit tests (≥85% coverage)
  - Integration test suite (≥70% coverage)

- **Validation**: Gate B passes (feature complete + tests)

### Phase 2: Backward Compatibility Layer (Weeks 5–7)
- **Deliverables**:
  - v1 routes remain unchanged (code reuse or duplication decision)
  - v1 contract tests (PACT)
  - Parallel routing (both v1 and v2 accessible)
  - Migration guide for consumers

- **Validation**: Gate D passes (backward compat verified)

### Phase 3: Staging & Hardening (Week 8)
- **Deliverables**:
  - Deploy to staging (both stacks)
  - Monitoring dashboards (v1 vs. v2 metrics side-by-side)
  - Runbooks for operations
  - Security audit results

- **Validation**: Gate E passes (staging stable for 24 hours)

### Phase 4: Production Rollout (Weeks 9–12)
- **Deliverables**:
  - Canary deployment (5% traffic)
  - Automated traffic ramp (5% → 50% → 100%)
  - Customer communication
  - Monitoring & alerting tuned

- **Validation**: Gates F, G, H pass (production stable)

### Phase 5: v1 Transition & Sunset (Month 2–3)
- **Deliverables**:
  - Deprecation headers on v1
  - Outreach campaign
  - v1 migration support (escalation path)
  - Sunset date announced

- **Validation**: Gates I, J pass (sunset clean)

---

## 6. Rollout Strategy

### 6.1 Traffic Distribution

**Week 1 (Canary)**
```
        [Request]
             |
        ┌────┴────┐
        ↓         ↓
      v1         v2
     95%         5%
```

- Monitor 5% of traffic on v2
- Immediate rollback available

**Week 2–3 (Ramp)**
```
        v1: 50%
        v2: 50%
```

- Equal traffic, validate parity
- Identify long-tail edge cases

**Week 4+ (Sunset)**
```
        v1: In parallel
        v2: 100% of active traffic
```

- v1 remains but receives no new requests
- Monitor for straggler clients
- Decommission after 30 days

### 6.2 Metrics & Monitoring

**Live Dashboards** (both v1 and v2 stacked):
- Error rate (4xx, 5xx per second)
- Response latency (p50, p95, p99)
- Rate limit triggers (count per minute)
- Pagination usage (% of requests with `?page`)
- DB query time (slow queries flagged)

**Alerting Rules**:
- Error rate increase >5% → page SRE
- p99 latency >1s → investigate
- Rate limit false positives >0.1% → escalate
- Data inconsistency between v1/v2 → emergency rollback

---

## 7. Risk Mitigation

| Risk | Probability | Impact | Mitigation |
|------|-------------|--------|-----------|
| Rate limiting too aggressive (false positives) | Medium | High | Start with lenient limits (1000 req/min), monitor, tighten based on data. Gate E validates. |
| v1/v2 data inconsistency | Medium | Critical | Atomic writes (single DB transaction for both), hourly consistency checks, automated alerts. Gate C validates. |
| Performance regression from pagination overhead | Medium | Medium | Benchmark before/after, database indices pre-created, Gate D validates <10% latency increase. |
| Backward compatibility breakage | Low | Critical | Contract tests (PACT), golden file comparisons, parallel testing, Gate D validates 100%. |
| Unauthenticated rate limiting bypass | Low | High | IP spoofing tests, X-Forwarded-For validation, unit tests for edge cases, Gate E validates. |
| Incomplete migration (v1 clients left behind) | Medium | Medium | Customer outreach, deprecation headers, v2 feature parity checklist, support escalation path. |
| Staging/production environment mismatch | Low | High | Staging = Production (same OS, DB version, Redis version), IaC, automated diff verification. |
| Clock skew in rate limiting (TTL bugs) | Low | Medium | Use server time, not client time. Unit tests with mocked time. Monitoring of TTL edge cases. |

---

## 8. Success Metrics

### During Migration (Weeks 1–12)

✓ **Functional**: 100% of v2 endpoints functional, ≥95% test pass rate
✓ **Reliability**: Error rates v1 = v2 ±2%, no data loss
✓ **Performance**: v2 latency within 10% of v1, pagination <500ms
✓ **Security**: 0 high/critical vulnerabilities, auth working
✓ **Adoption**: <10 support escalations related to v2 during ramp

### Post-Migration (Month 3+)

✓ **Completeness**: v1 sunset complete, zero v1 traffic for 7 days
✓ **Data Quality**: v1 and v2 history audit passes (all data migrated correctly)
✓ **Customer Feedback**: Positive NPS on v2 adoption, <5 migration-related issues
✓ **Operational**: No production incidents attributed to migration

---

## 9. Test Execution Checklist

- [ ] Unit tests run in <15 min, coverage ≥85%
- [ ] Integration tests run in <20 min with clean DB
- [ ] Backward compat tests run in <10 min
- [ ] Performance baseline established (latency, throughput)
- [ ] Security scans pass (OWASP ZAP, secrets, dependencies)
- [ ] Staging deploys both stacks, parallel traffic for 24 hours
- [ ] Production canary at 5%, monitor for 72 hours
- [ ] Production ramp to 50%, monitor for 7 days
- [ ] Production 100%, v1 retired after 30 days
- [ ] Post-migration audit: data consistency, customer feedback, incident review

---

## 10. Appendix: Example Test Cases

### Unit Test Example: Pagination
```javascript
describe('Pagination', () => {
  it('calculates offset correctly', () => {
    expect(getOffset({ page: 1, limit: 10 })).toBe(0);
    expect(getOffset({ page: 2, limit: 10 })).toBe(10);
    expect(getOffset({ page: 3, limit: 20 })).toBe(40);
  });

  it('clamps limit to max', () => {
    const result = clampLimit(1000);
    expect(result).toBe(100); // max limit
  });

  it('rejects invalid page', () => {
    expect(() => validatePagination({ page: 0, limit: 10 })).toThrow('page must be ≥1');
    expect(() => validatePagination({ page: -1, limit: 10 })).toThrow('page must be ≥1');
  });
});
```

### Integration Test Example: Rate Limiting
```javascript
describe('Rate Limiting (Integration)', () => {
  beforeEach(async () => {
    await redis.flushdb();
  });

  it('allows requests up to limit', async () => {
    for (let i = 0; i < 10; i++) {
      const res = await request(app).get('/api/v2/users').set('Authorization', `Bearer ${token}`);
      expect(res.status).not.toBe(429);
    }
  });

  it('rejects requests over limit with 429', async () => {
    for (let i = 0; i < 101; i++) {
      await request(app).get('/api/v2/users').set('Authorization', `Bearer ${token}`);
    }
    const res = await request(app).get('/api/v2/users').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(429);
  });

  it('resets limit after window expires', async () => {
    // Fill limit
    for (let i = 0; i < 100; i++) {
      await request(app).get('/api/v2/users').set('Authorization', `Bearer ${token}`);
    }
    // Next request should be blocked
    expect((await request(app).get('/api/v2/users')).status).toBe(429);

    // Mock time advance
    jest.useFakeTimers();
    jest.advanceTimersByTime(61000); // 61 seconds
    jest.useRealTimers();

    // Should now work
    expect((await request(app).get('/api/v2/users')).status).not.toBe(429);
  });
});
```

### Backward Compat Test Example: Contract
```javascript
describe('v1 API Contract', () => {
  it('GET /api/v1/users returns full list (no pagination)', async () => {
    // Insert 100 users
    await insertUsers(100);

    const res = await request(app).get('/api/v1/users');

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(100); // full response, not paginated
    expect(res.body[0]).toHaveProperty('id');
    expect(res.body[0]).toHaveProperty('email');
    // No pagination fields
    expect(res.body).not.toHaveProperty('page');
    expect(res.body).not.toHaveProperty('total');
  });

  it('GET /api/v1/users does not include RateLimit headers', async () => {
    const res = await request(app).get('/api/v1/users');
    expect(res.get('RateLimit-Limit')).toBeUndefined();
    expect(res.get('RateLimit-Remaining')).toBeUndefined();
  });

  it('v1 error format unchanged', async () => {
    const res = await request(app).post('/api/v1/users').send({ email: 'invalid' });
    expect(res.status).toBe(400);
    // v1 error format (legacy)
    expect(res.body).toHaveProperty('message'); // not 'error.message'
  });
});
```

---

## 11. Timeline Summary

| Milestone | Week | Gate | Status |
|-----------|------|------|--------|
| Pre-development | 1 | A | Planning complete |
| Core v2 development | 1–4 | B | Implement v2 API + unit tests |
| Backward compat | 5–7 | D | Verify v1 unaffected, contract tests |
| Staging | 8 | E | Deploy both, validate 24 hours |
| Production canary | 9–10 | F | 5% traffic, 72-hour monitor |
| Production ramp | 11–12 | G | 50% traffic, 7-day stabilization |
| Production full | 13 | H | 100% traffic, v1 in parallel |
| v1 deprecation | Month 2 | I | Announce sunset, support migration |
| v1 removal | Month 3 | J | Remove routes, retire infrastructure |

---

## 12. Decision Points & Escalation

**If any gate fails**:
1. Root cause analysis (RCA) document required
2. Stakeholder review (dev lead, QA, SRE)
3. Options: Fix & retry, defer features, rollback previous phase
4. Gate reopens only after remediation + re-test

**If canary (Gate F) shows >5% error increase**:
- Immediate rollback (automated trigger)
- Incident post-mortem required
- Revert to previous production state
- Re-enable v1 as primary

**If backward compat (Gate D) fails**:
- Do not proceed to staging
- Contract violation analysis
- Fix v2 design to match v1 behavior exactly
- Re-run all backward compat tests before retry

---

## 13. Documentation & Knowledge Transfer

**Produced Artifacts**:
- API migration guide (for internal + external stakeholders)
- v2 API documentation (OpenAPI spec)
- Runbooks: deployment, rollback, troubleshooting, monitoring
- Test strategy document (this plan)
- Post-migration audit report
- Customer communication timeline

**Training**:
- Dev team: v2 API, testing strategy (1 session)
- QA team: test infrastructure, gates, regression testing (2 sessions)
- SRE team: deployment, monitoring, incident response (1 session)
- Support team: v2 features, customer migration path (1 session)

---

## 14. Conclusion

This plan establishes a **testing-first, gate-driven approach** to API migration that prioritizes **safety and backward compatibility**. Every phase is validated by automated regression tests and manual sign-offs. The 3-month window provides ample time for v1 customers to migrate, with clear deprecation signals and support pathways. Success is measured through quantitative metrics (coverage, error rates, latency) and qualitative feedback (customer adoption, support load).

**Key Principles Embodied**:
1. **Measure First, Change Second**: Baselines established before migration, regressions detected immediately
2. **Multiple Validation Layers**: Unit → Integration → Backward Compat → Performance → Security gates
3. **Backward Compatibility Sacred**: v1 never breaks, parallel operation for 3 months, clear sunset path
4. **Automated Regression Detection**: Every commit tested, no manual gate-keeping
5. **Production Safety**: Canary deployments, automated rollback, 24+ hour stabilization periods
