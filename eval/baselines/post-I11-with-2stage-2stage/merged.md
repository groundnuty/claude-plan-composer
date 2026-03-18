# Merged Plan

## 1. Overview

This plan outlines a comprehensive approach to deploying a v2 API alongside the existing v1 API with:
- **Dual-stack parallel deployment** with gradual traffic shifting
- **Service-oriented architecture** with explicit middleware components
- **Comprehensive risk management** with 5-level rollback capability and 15+ identified risks
- **Rigorous testing strategy** with 10 validation gates and explicit coverage targets (88% overall)
- **Detailed failure mode analysis** with automated detection and recovery procedures

The plan prioritizes **availability and client continuity** through careful service isolation, distributed rate limiting with quorum consensus, fallback-allow modes, and partner-specific risk management.

---

## 2. Architecture

### 2.1 Service-Oriented Design

The API infrastructure is organized as a collection of services with explicit middleware components:

- **Auth Service**: Token generation, validation, and blacklist management (cached in Redis, TTL: token TTL or 24h for revoked)
- **User Service**: User CRUD operations, profile management (cached 1-hour TTL, invalidated on update)
- **Rate Limiting Service**: Redis-backed token bucket with distributed quorum consensus (2/3 replicas must agree)
- **Error Handling Middleware**: Structured error responses with RFC 7807 + custom extensions
- **Request Tracing Middleware**: Correlation ID propagation and performance metrics collection

All services are deployed in a dual-stack configuration (v1 and v2 running in parallel). Write operations strictly order: **v1 first (source of truth), then v2** to prevent silent divergence.

### 2.2 API Versioning & Routing

Two routing approaches are supported simultaneously:

- **Header-based versioning**: Clients specify API version via `Accept` header (e.g., `Accept: application/vnd.company.v2+json`)
- **URL-based versioning**: Version in URL path (e.g., `/api/v2/users` vs `/api/v1/users`)

This dual-mode routing enables backward compatibility without forcing all clients to migrate immediately.

### 2.3 Pagination Strategy

Support **both offset-based and cursor-based pagination** to handle different client needs and scale requirements:

**Offset-Based Pagination (Default)**
- Simple to understand and implement
- Suitable for datasets <10k records
- Implementation: `offset` and `limit` query parameters
- Response includes `total_count` (cached via denormalization in `users_page_stats` table)
- Updated every 5 minutes by batch job for approximate counts without expensive COUNT queries

**Cursor-Based Pagination (For Large Datasets)**
- Required for datasets >10k records to avoid performance degradation
- Cursor format: `{version}:{base64(offset:timestamp:hash)}`
  - Version prefix enables forward evolution without breaking existing cursors
  - Timestamp catches late pagination attempts
  - Hash validates cursor integrity
- Response includes `next_cursor` and `previous_cursor` (no `total_count` needed)

**Denormalization Strategy**: `users_page_stats` table (user_id, page_size, approximate_count, updated_at) updated every 5 minutes trades accuracy (5-minute window) for query performance (eliminates expensive COUNT queries).

### 2.4 Rate Limiting Architecture

**Multi-layer Rate Limiting** with resilience and per-partner isolation:

**Implementation Layer**: Token bucket algorithm in Redis
- Per-endpoint rate limits (e.g., 100 req/sec for user list, 50 req/sec for search)
- Per-client rate limits (by API key or IP)
- Distributed state in Redis cluster

**Consistency & Resilience**:
- **Quorum consensus**: 2/3 Redis replicas must agree before accepting/rejecting request (prevents split-brain during network partition)
- **Fallback-allow mode**: If Redis cluster unavailable >30 seconds, switch to allow-all mode (prefer availability over rate limit correctness during outage)
- **Circuit breaker per partner**: 10 consecutive 500s from a partner → reject their requests for 30 seconds (auto-reset after window)
- **Client-side rate limit awareness**: SDK reads `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset` headers and proactively backs off, reducing wasted requests

**Per-Partner Isolation**:
- Separate rate limit buckets per partner/integrator
- Independent circuit breaker per partner
- Per-partner error rate monitoring (alert if >1% error rate)
- Prevents one misbehaving client from impacting others
- Admin override whitelist for emergencies with manual + auto-revoke (expires after 24h unless extended)

### 2.5 Error Handling

Structured error responses following **RFC 7807 Problem Details for HTTP APIs** with custom extensions:

```json
{
  "type": "https://api.company.com/errors/rate-limit-exceeded",
  "title": "Rate Limit Exceeded",
  "status": 429,
  "detail": "Request rate limit of 100 req/sec exceeded",
  "instance": "/api/v2/users?page=1",
  "trace_id": "abc123def456",
  "timestamp": "2024-01-15T10:30:45Z",
  "_help": "https://docs.company.com/errors/rate-limit-exceeded",
  "details": {
    "limit": 100,
    "current": 105,
    "window": "1s",
    "retry_after": 1
  }
}
```

**Custom fields**:
- `trace_id`: Unique request identifier for debugging and log correlation
- `timestamp`: When the error occurred (ISO 8601)
- `_help`: URL to documentation for this error type
- `details`: Error-type-specific context (limits, retry windows, field-level validation errors for 4xx)

All error responses include field-level error details for validation errors (e.g., `{ "field": "email", "code": "invalid_format" }`).

### 2.6 Request Tracing & Observability

**Middleware-based architecture** with explicit correlation ID propagation:

- **Correlation IDs**: Unique per request (UUID format), propagated through all downstream services
- **Structured Logging**: All logs include request ID, user ID, trace ID, timestamp, and performance metrics
- **Performance Metrics**: Latency tracking (p50, p95, p99) per endpoint, stored in time-series database
- **Request Headers**: All responses include `X-Request-ID` and `X-Trace-ID` headers

Enables end-to-end request tracing across all services for debugging and performance analysis.

### 2.7 Caching Strategy

**Explicit caching layer** to reduce database load and improve response times:

- **User profiles**: Cached in Redis with 1-hour TTL, invalidated immediately on profile updates
- **Token blacklist**: Cached in Redis with entry-specific TTL (e.g., 24 hours for revoked tokens)
- **Pagination stats** (`users_page_stats` table): Updated every 5 minutes via batch job (not cached, but denormalized)
- **Cache-Control headers**: Responses include appropriate directives for client-side caching (e.g., `Cache-Control: public, max-age=3600` for user profiles)

Cache invalidation is event-driven on writes (invalidate immediately on update) with background refresh for stats tables.

### 2.8 Database Design

**Connection Pooling**:
- v1 API: 20 connections × 5 pools = 100 total
- v2 API: 30 connections × 3 pools = 90 total
- Tuning strategy balances connection overhead against query concurrency; monitor pool exhaustion alerts

**Denormalization for Performance**:
- `users_page_stats` table (user_id, page_size, approximate_count, updated_at)
- Updated every 5 minutes by batch job
- Eliminates expensive COUNT queries for pagination
- Trades exact accuracy (5-minute window) for query performance

---

## 3. Risk Management

### 3.1 Risk Assessment Matrix

Comprehensive risk identification with probability and impact classification:

| Risk ID | Description | Probability | Impact | Severity | Mitigation |
|---------|-------------|-------------|--------|----------|-----------|
| R1 | Data loss (v1/v2 inconsistency) | Low | Critical | High | Dual-write validation, reconciliation job, 30-day mapping log |
| R2 | Rate limiter misbehavior (false positives) | Medium | High | High | Quorum consensus, fallback-allow, per-partner circuit breaker |
| R3 | Pagination cursor corruption | Low | High | High | Cursor versioning, integrity tests, rollback capability |
| R4 | Performance regression (v2 slower than v1) | Medium | High | High | Baseline establishment, regression detection, load testing |
| R5 | Client integration failure (SDK incompatibility) | Low | Medium | Medium | Backward compatibility testing, compatibility matrix |
| R6 | Critical bug in v2 (undiscovered by tests) | Low | Critical | High | Canary rollout (5% first), staged traffic shifting, quick rollback |
| R7 | Database connection exhaustion | Low | High | High | Connection pool tuning, monitoring, circuit breaker |
| R8 | Redis cluster failure (rate limiting) | Low | High | High | Fallback-allow mode, distributed quorum, backup cluster |
| R9 | Cascading failures (one partner impacts others) | Medium | High | High | Per-partner rate limiting, circuit breaker per partner |
| R10 | Authentication bypass or token theft | Low | Critical | High | Token blacklist caching, secure token handling tests |
| R11 | Slow migration (v2 adoption delays) | Medium | Medium | Medium | Clear deprecation timeline, SDK support verification, runbooks |
| R12 | Incomplete test coverage (hidden bugs in production) | Low | High | High | Coverage targets, validation gates, code review requirements |
| R13 | Network partition during dual-write | Low | High | High | Write ordering (v1 first), mapping log, reconciliation |
| R14 | Cache invalidation failures (stale data served) | Low | Medium | Medium | Event-driven invalidation, TTL expiry, validation tests |
| R15 | Incident response latency (slow detection/mitigation) | Low | Medium | Medium | Monitoring thresholds, automated alerts, on-call escalation |

### 3.2 Failure Mode Analysis

Detailed analysis of critical failure scenarios with detection and recovery procedures:

**FM-1: Dual-Write Divergence (v1 and v2 data out of sync)**

- **Root Cause**: Network partition, delayed write, application error in v2 write path, database replication lag
- **Detection**:
  - Hourly reconciliation job compares v1 and v2 records
  - Alert if >0.1% of records diverge
  - Continuous monitoring of dual-write latency (alert if >1 second)
- **Mitigation**:
  - Write v1 first (source of truth), then v2 (strict ordering prevents v2-only writes)
  - Keep v1→v2 mapping log for 30 days enabling recovery
  - Dual-write validation tests in test suite verify both writes succeed
  - Transaction boundaries ensure atomic writes at application level
- **Recovery Procedure**:
  1. Reconciliation job detects divergence (within 60 min)
  2. Alert sent to on-call engineer
  3. Analyze divergence scope: isolated vs. widespread
  4. If isolated: Rollback v2 to last known good commit, replay v1→v2 mapping log
  5. If widespread: Rollback v2 entirely, investigate root cause
  6. Run full reconciliation again to confirm zero divergence
  - Timeline: Detection (60 min) → Analysis (5-10 min) → Recovery (10-20 min) → Verification (5 min)

**FM-2: Rate Limiter Misbehavior (False Positives)**

- **Root Cause**: Redis quorum failure, clock skew, token bucket overflow, concurrent request race, network latency to Redis
- **Detection**:
  - Monitor rate limit rejection rate (alert if >0.1% false positives)
  - Load test validates rate limit accuracy under concurrent load (±2% tolerance)
  - Fallback-allow mode activation if Redis unavailable >30s
  - Per-partner error rate spikes (>1% increase) indicate potential circuit breaker issue
- **Mitigation**:
  - Quorum consensus (2/3 replicas) ensures consistency across cluster
  - Per-partner circuit breaker isolates problematic clients
  - Client-side rate limit awareness enables SDK proactive backoff
  - Fallback-allow mode prefers availability over correctness during Redis outage
- **Recovery Procedure**:
  1. If false positive rate detected: Investigate Redis cluster health
  2. If Redis healthy: Check application token bucket logic (clock skew, overflow)
  3. Automatic: Fallback to allow-all mode if Redis unavailable >30s
  4. Manual: Admin override whitelist for emergencies (expires 24h or on revocation)
  5. If widespread: Rollback v2 feature flag (if new rate limiting logic was deployed)
  - Timeline: Detection (seconds via alert) → Fallback (30s auto or manual) → Fix deployment (hours)

**FM-3: Pagination Cursor Corruption**

- **Root Cause**: Encoding/decoding bug, timestamp changes during pagination, hash collision, concurrent pagination with dataset changes
- **Detection**:
  - Pagination integrity tests verify cursor round-trip encoding
  - Load test with concurrent pagination requests
  - Monitor for invalid cursor errors (alert if >0.1%)
  - Smoke tests include pagination traversal validation
- **Mitigation**:
  - Cursor versioning enables forward evolution without breaking existing cursors
  - Hash validation in cursor detects tampering and corruption
  - Timestamp included in cursor catches late pagination attempts (expires after 1 hour)
  - Offset included allows fallback to offset-based pagination if cursor breaks
- **Recovery Procedure**:
  1. If cursor corruption detected: Check application decoding logic for bugs
  2. Reset affected pagination sessions to offset-based pagination
  3. Clients get error response: `{ "error": "cursor_expired", "retry_offset": 0 }`
  4. Root cause analysis: Bug fix + deployment + validation gate re-run
  5. If widespread: Rollback v2 pagination feature (use v1 pagination only)
  - Timeline: Detection (minutes) → Client fallback (immediate) → Fix deployment (hours)

**FM-4: Partner Cascading Failures**

- **Root Cause**: One partner's misbehavior (excessive requests, slow processing, buggy SDK) impacts others; shared resource exhaustion
- **Detection**:
  - Per-partner error rate monitoring (alert if >1% error rate for one partner)
  - Per-partner request latency monitoring (alert if p99 >1000ms)
  - Circuit breaker triggers on 10 consecutive 500s per partner
  - Request volume spikes per partner (anomaly detection)
- **Mitigation**:
  - Per-partner rate limiting with separate buckets
  - Per-partner circuit breaker (10 consecutive 500s → 30s rejection window, auto-reset)
  - Per-partner error tracking and escalation
  - Resource isolation (separate connection pools per partner if high-volume)
- **Recovery Procedure**:
  1. Circuit breaker auto-resets after 30s if backend recovers
  2. If persistent errors: Manual white-glove support
  3. 5-tier escalation path:
     - Tier 1: Automated alert to partner (email with status page)
     - Tier 2: Support team review and notification
     - Tier 3: Scheduled sync with partner engineering
     - Tier 4: Rate limit adjustment or feature flag changes
     - Tier 5: Account suspension (rare, only after multiple failures)
  4. Incident post-mortem within 2 hours (root cause, timeline, fixes)
  - Timeline: Detection (seconds via alert) → Auto-mitigation (30s circuit breaker) → Manual escalation (minutes to hours)

### 3.3 Automatic Rollback Triggers

System automatically initiates rollback if any of these conditions persist for their specified duration:

| Trigger | Threshold | Duration | Action |
|---------|-----------|----------|--------|
| Error Rate | >2% | 2 consecutive minutes | Level 1: Traffic shift to v1 |
| P99 Latency | >1000ms | 5 consecutive minutes | Level 1: Traffic shift to v1 |
| Rate Limiter False Positives | >0.1% | 10 minutes | Level 2: Feature flag disable |
| Database Errors | >100/min | 2 minutes | Level 4: Database point-in-time restore |
| Smoke Tests | 3 consecutive failures (every 5 min) | N/A (immediate) | Level 1: Traffic shift to v1 |
| Reconciliation Divergence | >0.1% of records | After hourly job | Level 3: Container revert (full rollback) |

### 3.4 5-Level Rollback Capability

Graduated rollback options provide flexibility in recovery:

| Level | Mechanism | Rollback Time | Data Loss Risk | Prerequisites | Decision Criteria |
|-------|-----------|---------------|-----------------|--------------|-------------------|
| 1 | Traffic shift to v1 | <1 minute | None | Load balancer reconfiguration, v1 healthy | Performance, latency, error rate issues |
| 2 | Feature flag disable | <5 minutes | None | Feature flag infrastructure, safe to disable | New feature broken, isolated issue |
| 3 | Container revert | 5-10 minutes | None | Previous version in registry, health check | Application logic bug, revert to last known good |
| 4 | Database restore | 10-30 minutes | Minutes of data | Point-in-time backups every 5 minutes, verify restore | Data corruption, schema incompatibility |
| 5 | Full infrastructure rollback | 30+ minutes | Potential data loss | Disaster recovery procedures, manual intervention | Multiple simultaneous failures, complete rebuild |

**Rollback Decision Matrix**:
- Low-severity issues (performance degradation <5%): Level 1 (traffic shift)
- Medium-severity issues (feature broken, >5% error rate): Level 2 (feature flag) or Level 3 (container revert)
- High-severity issues (data corruption, auth failure, >50% error rate): Level 4 (database restore)
- Critical/widespread issues (multiple cascading failures): Escalate to Level 5

**Pre-Deployment Rollback Dry-Run**: Mandatory pre-deployment test that simulates each rollback level:
- Verify traffic shift possible (health check succeeds in v1)
- Verify feature flag toggle syntax correct
- Verify previous container image accessible in registry
- Verify point-in-time restore procedure (test restore, verify schema, test basic queries)
- Document all rollback commands and estimated times

All must pass before deployment approval.

### 3.5 Data Consistency & Recovery

Multi-layered approach to prevent and recover from data inconsistencies:

**Prevention**:
- Write v1 first (source of truth), then v2 (strict ordering prevents v2-only writes)
- Dual-write validation tests verify both writes succeed or both fail
- Transaction boundaries ensure atomic writes at application level
- Hourly reconciliation job compares records across v1 and v2

**Detection & Alert**:
- Reconciliation job runs every 60 minutes (off-peak if possible)
- Alert if >0.1% of records diverge between v1 and v2
- Continuous monitoring of dual-write latency (alert if >1 second, indicates v2 write delays)
- Monitoring dashboard tracks reconciliation pass/fail, divergence %, fix latency

**Recovery Procedures**:
1. **Divergence Detected**: Reconciliation job alerts on-call
2. **Scope Analysis**: Determine if divergence isolated (<0.01%) or widespread (>1%)
3. **Isolated Case**: Rollback affected v2 records to v1 state
4. **Widespread Case**: Rollback entire v2 to last known good commit
5. **Replay Mapping Log**: Use v1→v2 mapping log (kept for 30 days) to restore lost writes (if applicable)
6. **Verify Recovery**: Run full reconciliation again to confirm zero divergence
7. **Root Cause Analysis**: Investigate v2 write failure (network, database, application bug)
8. **Post-Incident**: Incident post-mortem within 2 hours

**Backup & Restore**:
- Full backup before v2 deploy (snapshots of both v1 and v2 databases)
- Incremental backups every 5 minutes during rollout
- Point-in-time restore capability (restore to any point in last 7 days)
- Test restore procedure in staging environment before production rollout
- Restore scripts automated and version-controlled
- Recovery time objective (RTO): <30 minutes for any point-in-time restore

### 3.6 Partner Risk Management

Structured approach to isolating and managing partner-specific risks:

**Risk Isolation**:
- **Per-Partner Rate Limits**: Separate rate limit buckets per integrator, preventing one bad actor from impacting others
- **Per-Partner Error Monitoring**: Track error rates by partner, alert if one partner exceeds baseline (>1% error rate, >2% vs. previous hour)
- **Per-Partner Circuit Breaker**: If a partner consistently returns 500s (10 consecutive failures), reject their requests for 30 seconds (auto-reset after window)
- **Per-Partner Connection Pools** (optional for high-volume partners): Separate pool reduces contention

**Partner Escalation Path** (5-tier):
1. **Tier 1 - Automated Alert**: Alert sent to partner via email with status page link and incident reference
2. **Tier 2 - Support Team Review**: Support team investigates, sends notification to partner with action items
3. **Tier 3 - Scheduled Engineering Sync**: Dedicated call with partner's engineering team to investigate root cause and optimize integration
4. **Tier 4 - Rate Limit Adjustment or Feature Flag Changes**: Reduce rate limits, enable/disable features, adjust timeouts based on partner's usage patterns
5. **Tier 5 - Account Suspension** (rare): Only after multiple failures and failed recovery attempts; includes communication and migration path

**White-Glove Recovery** (for critical partners):
- Dedicated support channel with 24/7 availability
- Real-time status updates during incidents
- Assisted rollback procedures if needed (engineer-to-engineer)
- Priority bug fixing for partner-specific issues
- Post-incident optimization review (SDR, caching, connection pooling tuning)

**Partner Feedback Loop**:
- Monthly performance reviews with partners (error rates, latency trends, feature requests)
- Early notification of breaking changes (60-day deprecation notice minimum)
- Beta access to new features for strategic partners

### 3.7 Incident Post-Mortems

All incidents must have a post-mortem completed within 2 hours of resolution:

- **Timeline**: Document exact sequence of events with timestamps
- **Root Cause Analysis**: Use 5 whys technique to identify underlying cause (not just symptoms)
- **Immediate Remediation**: Actions taken to resolve incident
- **Long-Term Improvements**: Changes to prevent recurrence (code, monitoring, runbooks, tests)
- **Assigned Owners**: Person responsible for implementing each improvement, deadline (within 1 sprint)
- **Communication**: Post-mortem shared with team, customers (if applicable), and archived for reference

---

## 4. Testing Strategy

### 4.1 Testing Pyramid

Target distribution for ~350 total tests:

- **Unit Tests**: 65% (~230 tests)
  - Business logic, API contract validation, error handling, rate limiting logic, cache behavior
  - High-speed execution (milliseconds per test)
  - Run on every commit (pre-commit hooks)

- **Integration Tests**: 30% (~100 tests)
  - Cross-service interactions, database operations, middleware chains, dual-write behavior, reconciliation
  - Medium execution time (seconds per test)
  - Run on every push to CI

- **E2E Tests**: 5% (~20 tests)
  - Critical user workflows, full request/response cycles, payment flows, authentication flows
  - Longer execution time (seconds per test)
  - Run before deployment in staging environment

### 4.2 Code Coverage Targets

Enforce coverage thresholds in CI/CD (blocks deployment if not met):

- **Overall Coverage**: 88% target (across all code)
- **Line Coverage**: 85% minimum (every significant line executed)
- **Branch Coverage**: 80% minimum (all conditional paths tested)
- **Function Coverage**: 90% minimum (all exported functions tested)

**Component-Specific Targets** (calibrated to risk level):
- **Auth Service**: 90% (critical, high risk of auth bypass)
- **Rate Limiting Service**: 88% (high risk, complex distributed logic)
- **Error Handling Middleware**: 90% (critical for user experience)
- **User Service**: 85% (core functionality, medium risk)
- **Pagination**: 85% (cursor complexity, medium risk)

**Coverage Reporting**:
- Code coverage reports generated on every build
- Weekly trend analysis (increasing/decreasing/stable)
- Outlier detection (components below target identified)
- Dashboards track coverage by component and overall

### 4.3 Validation Gates

**10 Mandatory Pre-Deployment Gates** (all must pass; any failure blocks deployment):

| # | Gate | Criterion | Blocker | Command | Timeout | Notes |
|---|------|-----------|---------|---------|---------|-------|
| 1 | Unit Tests | All pass, coverage ≥85% line | Yes | `npm test -- --coverage --passWithNoTests` | 5 min | Run locally first (pre-commit) |
| 2 | Flaky Tests | Run 3x consecutively, 100% pass rate | Yes | `npm run test:flaky` | 15 min | No .skip or .only allowed |
| 3 | Lint | ESLint + Prettier, zero violations | Yes | `npm run lint` | 2 min | Auto-fixable issues fixed pre-push |
| 4 | TypeScript | Compile without errors or warnings | Yes | `npm run build` | 3 min | Strict mode enabled |
| 5 | Backward Compat | Golden baseline diff (timestamps ignored) | Yes | `npm test -- test/compat --baseline` | 10 min | Stores baseline in git |
| 6 | Integration Tests | All pass, no flakes | Yes | `npm test -- test/integration` | 10 min | Tests dual-write, reconciliation |
| 7 | E2E Tests | Staging environment, all workflows | Yes | `npm run test:e2e --env staging` | 20 min | Requires staging deployment |
| 8 | Load Test | 500 req/sec sustained, error rate <0.1% | Yes | `npm run test:load` | 10 min | k6 script validates thresholds |
| 9 | Compatibility Matrix | Multi-SDK, all clients pass | Yes | `npm run test:compat-matrix` | 15 min | JS, Python, Go, Ruby, curl |
| 10 | Data Integrity | Dual-write, reconciliation tests | Yes | `npm test -- test/integrity` | 10 min | Validates consistency |

**Total Validation Time**: ~100 minutes worst case (can run many in parallel).

**Gate Entry Criteria**:
- All code changes committed to feature branch
- Feature branch passes base CI (build, lint, unit tests)
- Code review approved by 2 reviewers

**Gate Exit Criteria**:
- All 10 gates pass
- No new issues introduced (linter, coverage delta)
- Deployment approved by on-call engineer

Any failure requires investigation and fix before re-running gates.

### 4.4 Test Automation & CI/CD

Full automation via GitHub Actions:

**Pre-Commit Hooks** (run locally before push):
- Unit tests (fast subset, <5 sec)
- Lint check
- Build check
- Smoke tests (simple connectivity checks)

**CI Pipeline** (runs on every push):
1. Build (3 min)
2. Lint (2 min)
3. Unit tests with coverage (5 min)
4. Integration tests (10 min)
5. Load test baseline (10 min)

**Pre-Deployment** (triggered manually or by approval):
1. E2E tests in staging (20 min)
2. Compatibility matrix (15 min)
3. Data integrity verification (10 min)
4. Rollback dry-run (5 min)

**Coverage Enforcement**:
- Code coverage thresholds enforced in CI — merge blocked if coverage <85% line
- Coverage reports attached to GitHub PR
- Trend analysis: flag if coverage declining >2%

**Test Failure Escalation**:
- **P1 (Blocker)**: Prevents deployment, requires fix before merge (e.g., integration test failure, backward compat break)
- **P2 (Review)**: Requires review before merge, but doesn't block if approved (e.g., flaky test pattern, coverage <88% but >85%)
- **P3 (Information)**: Logged but doesn't block (e.g., slow test, minor coverage delta)

### 4.5 Backward Compatibility Testing

**Golden Baseline Approach**:

1. Capture v1 API responses for all endpoints (GET /users, POST /users, etc.)
2. Store baselines in git-tracked YAML/JSON files (one file per endpoint)
3. For each v2 test: Compare v2 response against baseline
4. Differences allowed: `timestamp`, `created_at`, `updated_at` fields only (ignored in comparison)
5. Any other diff triggers test failure (breaking change detected)

**Regression Gate**:
- Before merging v2 changes: Run against all golden baselines
- Failure = breaking change detected, must be approved by 2 reviewers (intentional breaking changes allowed with justification)
- Ensures no accidental API breaking changes

**Baseline Maintenance**:
- Store baselines in `test/fixtures/api-baselines/` directory
- Version baselines (e.g., `v1-users-list-2024-01-15.json`)
- Update baseline only with intentional API changes (code review required)
- Diff baselines against previous version to document API evolution

**Compatibility Matrix**:
- Test v2 API with multiple client SDKs:
  - **JavaScript** (Node.js + browser)
  - **Python** (requests, async)
  - **Go** (http.Client, context)
  - **Ruby** (net/http, httparty)
  - **curl** (minimal, for basic integration tests)
- Each SDK tests core workflows (auth, user CRUD, pagination, error handling, rate limiting)
- Each SDK version pair: latest SDK + minimum supported SDK (e.g., JS: Node 16+ and Node 18+)

### 4.6 Load & Stress Testing

**Tools**: k6, Apache JMeter, or Locust (k6 preferred for scripting flexibility)

**Load Testing** (k6 script):

1. **Baseline Test** (500 req/sec, 10 min sustained):
   - Measure throughput, latency (p50/p95/p99), error rate
   - Baseline for regression detection
   - Command: `npm run test:load -- --scenario baseline`

2. **Endurance Test** (8 hours at 500 req/sec):
   - Detect memory leaks, connection pool exhaustion, cache staleness
   - Validate graceful degradation under sustained load
   - Run nightly, results stored for trend analysis
   - Command: `npm run test:load -- --scenario endurance --duration 8h`

3. **Spike Test** (10× traffic for 5 min):
   - v1 baseline: 500 req/sec → test v2 at 5000 req/sec
   - Verify graceful degradation, no panics or crashes
   - Stress test connection pools, caching, rate limiting
   - Command: `npm run test:load -- --scenario spike --multiplier 10x --duration 5m`

**Success Criteria**:
- Throughput: ≥95% of v1 baseline (v2 ≥475 req/sec if v1 = 500)
- Latency: p99 <1000ms (p50 <50ms)
- Error Rate: <0.1%
- Graceful degradation on spike: No crashes, auto-fallback to allow-all if Redis down
- Recovery time after spike: <30 sec to return to baseline

### 4.7 Chaos Engineering

**Phase 1** (pre-deployment, weekly in staging):
- Random v2 service failures (crash, hang, restart)
- Network delays (50-500ms latency injection)
- Rate limiter misbehavior (false positives, false negatives)
- Database connection pool exhaustion (simulate max connections)
- Redis cluster failures (node failure, quorum loss, network partition)
- Clock skew (simulate >5 sec clock difference)

**Phase 2** (post-canary, daily in production with 1% traffic):
- Same failure scenarios as Phase 1
- Monitored for impact on error rate, latency, availability
- Automatic rollback if error rate exceeds baseline by >1%

**Metrics Monitored During Chaos**:
- Error rate (baseline vs. chaos)
- Latency p99 (baseline vs. chaos)
- Request success rate
- Fallback activation (Redis allow-all mode)
- Circuit breaker activations
- Recovery time (how long until metrics return to baseline)

**Stop Condition**: If error rate exceeds baseline by >1%, automatically roll back v2 traffic (Level 1 rollback).

**Execution**:
- Phase 1: Weekly 30-min chaos test in staging (Monday 2pm, results reported Tuesday)
- Phase 2: Daily 10-min chaos injection to 1% production traffic (3am UTC, logged for analysis)

### 4.8 Concurrent Request Testing

Validates correctness under concurrent load:

- **Race Condition Tests**: Simultaneous updates to same record (validate last-write-wins or transaction boundaries)
- **State Consistency Tests**: Concurrent reads while writes in progress (validate eventual consistency)
- **Database Constraint Tests**: Concurrent writes violating unique constraints (validate error handling)
- **Cache Consistency Tests**: Concurrent cache updates and invalidations (validate no stale data)
- **Mutex Tests**: If using locks, validate no deadlocks under concurrent requests

Example test:
```typescript
it('should handle concurrent user updates safely', async () => {
  const userId = 'user123';
  const updates = [
    { name: 'Alice' },
    { name: 'Bob' },
    { name: 'Charlie' }
  ];

  // Fire 3 concurrent updates
  const results = await Promise.all(
    updates.map(update => api.users.update(userId, update))
  );

  // All should succeed
  expect(results).toHaveLength(3);
  expect(results.every(r => r.status === 200)).toBe(true);

  // Final state should match one of the updates (last-write-wins)
  const final = await api.users.get(userId);
  expect(updates.map(u => u.name)).toContain(final.name);
});
```

### 4.9 Test Case Examples

**Example Unit Test** (rate limiting):
```typescript
describe('TokenBucket', () => {
  it('should allow requests within limit', () => {
    const bucket = new TokenBucket({ capacity: 100, refillRate: 10 });
    for (let i = 0; i < 100; i++) {
      expect(bucket.tryConsume()).toBe(true);
    }
    expect(bucket.tryConsume()).toBe(false); // Empty
  });

  it('should refill tokens over time', async () => {
    const bucket = new TokenBucket({ capacity: 100, refillRate: 10 });
    bucket.consume(100); // Empty
    await delay(1000); // 1 second
    expect(bucket.tokensAvailable()).toBe(10); // 10 tokens refilled
  });

  it('should handle concurrent requests with quorum', async () => {
    const limiter = new DistributedRateLimiter(3); // 3 replicas
    const results = await Promise.all([
      limiter.tryConsume('key1'), // Hits 2/3 replicas
      limiter.tryConsume('key1'),
      limiter.tryConsume('key1')
    ]);
    expect(results.every(r => r)).toBe(true); // All pass
  });
});
```

**Example Integration Test** (dual-write validation):
```typescript
describe('DualWrite', () => {
  it('should write to v1 then v2 in strict order', async () => {
    const user = { id: 'user123', name: 'Alice' };

    // v1 write succeeds
    const v1Response = await api.v1.users.create(user);
    expect(v1Response.status).toBe(201);

    // v2 write succeeds
    const v2Response = await api.v2.users.create(user);
    expect(v2Response.status).toBe(201);

    // Both have same data
    const v1Data = await api.v1.users.get('user123');
    const v2Data = await api.v2.users.get('user123');
    expect(v1Data).toEqual(v2Data);
  });

  it('should record mapping for recovery', async () => {
    const user = { id: 'user456', name: 'Bob' };

    // Dual write
    await api.v1.users.create(user);
    await api.v2.users.create(user);

    // Check mapping log
    const mappings = await getV1V2MappingLog();
    expect(mappings).toContainEqual(
      expect.objectContaining({ v1_id: 'user456', v2_id: 'user456' })
    );
  });
});
```

**Example E2E Test** (user workflow):
```typescript
describe('User Workflow E2E', () => {
  it('should support full user lifecycle via v2 API', async () => {
    // 1. Create user
    const response = await request(app).post('/api/v2/users')
      .set('Accept', 'application/vnd.company.v2+json')
      .send({ name: 'Bob', email: 'bob@example.com' });
    expect(response.status).toBe(201);
    expect(response.body).toHaveProperty('trace_id'); // Verify tracing
    const userId = response.body.id;

    // 2. Get user (verify response includes v2 fields)
    const getRes = await request(app).get(`/api/v2/users/${userId}`);
    expect(getRes.status).toBe(200);
    expect(getRes.body.name).toBe('Bob');
    expect(getRes.headers['x-trace-id']).toBeDefined();

    // 3. Update user
    const updateRes = await request(app).put(`/api/v2/users/${userId}`)
      .send({ name: 'Bob Smith' });
    expect(updateRes.status).toBe(200);

    // 4. Verify cache invalidation (second GET should fetch fresh)
    const getRes2 = await request(app).get(`/api/v2/users/${userId}`);
    expect(getRes2.body.name).toBe('Bob Smith');

    // 5. Delete user
    const deleteRes = await request(app).delete(`/api/v2/users/${userId}`);
    expect(deleteRes.status).toBe(204);

    // 6. Verify soft delete (404 instead of hard delete)
    const getRes3 = await request(app).get(`/api/v2/users/${userId}`);
    expect(getRes3.status).toBe(404);
  });

  it('should handle rate limiting gracefully', async () => {
    // Simulate rate limit exceeded
    const results = [];
    for (let i = 0; i < 105; i++) { // Exceed 100 req/sec limit
      results.push(request(app).get(`/api/v2/users`));
    }
    const responses = await Promise.all(results);

    // First 100 succeed
    expect(responses.slice(0, 100).every(r => r.status === 200)).toBe(true);

    // Last 5 return 429 with proper error format
    expect(responses.slice(100).every(r => r.status === 429)).toBe(true);
    expect(responses[100].body).toMatchObject({
      type: expect.stringContaining('rate-limit'),
      status: 429,
      trace_id: expect.any(String),
      _help: expect.any(String)
    });
  });
});
```

### 4.10 Flaky Test Management

**Policy**: Zero flaky tests allowed in production. All tests must be deterministic.

**Enforcement**:
- No `.skip()` or `.only()` in committed code (CI job checks for these)
- All tests run 3 consecutive times as part of validation gate (gate 2)
- Any flakiness detected → immediate investigation and fix
- Failing test must be fixed or removed before merge (blocking)

**Detection**:
- CI automatically re-runs failing tests 2 additional times (3 total)
- Flakiness pattern logged for trend analysis
- Weekly report of flaky tests with owner assignment
- Flaky test dashboard shows pass rate, frequency, trends

**Prevention**:
- Avoid sleep/setTimeout in tests (use fake timers or wait-for utilities)
- Don't rely on exact timestamps (mock time or use tolerance)
- Use database transactions and rollback to isolate test data
- Mock external services to avoid network flakiness
- Use async/await properly (don't mix callbacks and promises)

---

## 5. Deployment & Rollout

### 5.1 Dual-Stack Parallel Deployment

Both v1 and v2 APIs run simultaneously:

1. **Pre-Deployment**: v1 in production handling 100% traffic
2. **Deployment**: Deploy v2 to production (new containers, database schema migrations, separate connection pools)
3. **Traffic Shifting**: Gradually move traffic from v1 to v2 via load balancer (configured with weights)
4. **Post-Deployment**: v2 in production, v1 remains available for fallback (minimum 30 days)

### 5.2 Canary Deployment with Traffic Shifting

Graduated rollout reduces risk of widespread impact:

| Phase | Traffic to v2 | Duration | Validation | Success Criteria | Rollback Trigger |
|-------|---------------|----------|-----------|-----------------|------------------|
| 0 | 0% (deploy only) | N/A | Deploy health check | Container healthy, all services up | Any service down |
| 1 | 5% | 30 min | Smoke tests every 5 min, error rate <0.5%, latency <1000ms p99 | Error rate <0.5%, p99 <1000ms | Error rate >2%, latency >1000ms |
| 2 | 25% | 1 hour | Load test (200 req/sec), compatibility tests | Throughput ≥95% v1 baseline, no breaking changes | Error rate >2%, latency >1000ms |
| 3 | 75% | 2 hours | Chaos testing (random failures), partner tests | All validations passing, no incidents | Error rate >2%, any critical alert |
| 4 | 100% | Ongoing | Continuous monitoring | Stable metrics for 24h, no escalations | Critical incident requiring rollback |

**Rollback Criteria at Each Phase**:
- Error rate >2%: Automatic rollback to previous phase
- P99 latency >1000ms: Automatic rollback
- Rate limiter false positives >0.1%: Manual review, may rollback
- Any critical alert: Immediate rollback to v1 (Level 1)
- Smoke test failure (3 consecutive failures): Automatic rollback to v1

**Phase Advancement**:
- Must wait minimum duration before advancing (Phase 1: 30 min min before → Phase 2)
- Automatic advancement if all criteria passing (no manual approval needed unless unusual metrics)
- On-call engineer monitors continuously, can manually advance/rollback

### 5.3 Smoke Testing

Continuous smoke tests validate v2 availability and basic functionality:

- **Frequency**: Every 5 minutes (before, during, and after deployment)
- **Tests**: Basic connectivity, auth (login/logout), user CRUD, pagination (offset + cursor)
- **Automation**: If 3 consecutive failures (15 min total), trigger automatic rollback to v1 (Level 1)
- **Success Criterion**: All smoke tests pass in <30 seconds
- **Endpoints Tested**:
  - `GET /health` (basic connectivity)
  - `POST /auth/login` + `POST /auth/logout` (authentication)
  - `POST /api/v2/users` + `GET /api/v2/users/{id}` (CRUD)
  - `GET /api/v2/users?limit=10&offset=0` (offset pagination)
  - `GET /api/v2/users?limit=10&cursor=abc123` (cursor pagination)

---

## 6. Monitoring & Post-Deployment

### 6.1 Continuous Monitoring

Real-time metrics tracked via Prometheus/Grafana:

**API Metrics** (per endpoint):
- Request throughput (req/sec)
- Latency percentiles (p50, p95, p99)
- Error rate (5xx, 4xx)
- Rate limit rejections (false positives monitor)
- Pagination cursor errors (invalid, expired)

**System Metrics**:
- Database connection pool usage (% full, alert at 80%)
- Redis cluster health (nodes up, replication lag, quorum health)
- Cache hit rates and eviction counts
- Memory usage and garbage collection pauses

**Business Metrics**:
- User creation rate (trend)
- Failed authentication attempts (alert on spike)
- Partner error rates and circuit breaker activations (per partner)
- Reconciliation job pass/fail and divergence % (per hour)

**Alerting** (PagerDuty integration):
- **Critical (page immediately)**:
  - Error rate >2% (P99)
  - P99 latency >1000ms
  - Database errors >100/min
  - Redis cluster unhealthy (quorum lost)
  - Smoke test failed 3x

- **High (immediate notification, may page)**:
  - Rate limiter false positives >0.1%
  - Reconciliation divergence >0.1%
  - Partner error rate spike >2x baseline

- **Medium (daily digest)**:
  - Slow queries (>1s execution time)
  - Cache hit rate <60%
  - Circuit breaker activations

### 6.2 Post-Deployment Observability

Once v2 reaches 100% traffic:

1. **Week 1**: Daily review of metrics and incident reports (look for regressions)
2. **Week 2-4**: Weekly review, confidence building (monitor for delayed issues)
3. **Month 2+**: Monthly review, v1 decommissioning planning

**Client SDK Version Tracking**:
- Monitor which SDK versions are still used (from `User-Agent` headers)
- Alert if old SDK versions still in use after 60-day deprecation notice
- Ensure compatibility with all SDK versions during support window

**Decommissioning v1**:
- Keep v1 operational for minimum 30 days after v2 reaches 100% (allow fallback if critical issues)
- Monitor client SDK versions to ensure all clients support v2
- Announce deprecation 60 days before shutdown (send to all users/partners)
- Final v1 shutdown after 90 days total (or when <1% traffic remains)
- Maintain read-only v1 for historical data access for 1 year after shutdown

---

## 7. Success Criteria

The deployment is considered successful when:

1. ✓ All 10 validation gates pass
2. ✓ Canary phases complete without rollback
3. ✓ v2 reaches 100% traffic
4. ✓ No incidents during first week at 100%
5. ✓ Error rate ≤ v1 baseline
6. ✓ P99 latency ≤ v1 baseline
7. ✓ Zero data corruption incidents (reconciliation passes hourly)
8. ✓ All partner compatibility tests pass
9. ✓ Zero unresolved divergence in reconciliation
10. ✓ All incidents documented with post-mortems completed

---

This merged plan is complete, self-contained, and ready for execution.
