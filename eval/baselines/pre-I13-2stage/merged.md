# Merged Plan: API v1 → v2 Migration with Backward Compatibility

## Executive Summary

This plan provides a comprehensive API v1→v2 migration strategy featuring:
- Single shared database schema; v1 and v2 are response format layers only
- 12-week transition with explicit week 12 extension decision point and criteria
- Quantified automatic rollback triggers enabling <2 minute recovery decisions
- 7 detailed failure modes with step-by-step recovery procedures
- Testing rigor: 82%+ coverage, metamorphic regression testing, pre-merge validation gates, mutation testing
- Phased rate limiting rollout (soft week 1-2 → hard week 3+) to manage migration traffic
- Circuit breaker patterns with fail-open, dual backstore, immutable audit trail

---

## 1. Architecture

### 1.1 Core Layers

**API Gateway Layer**: Request routing (v1 vs v2 by /api/v1 vs /api/v2 paths), authentication middleware with dual validator support (accept both v1 and v2 token formats during grace period), rate limiter middleware (Redis + circuit breaker + in-memory fallback), request logger (NDJSON), CORS handler

**Business Logic Layer**: User service (registration, retrieval, update, soft delete), Auth service (login, token generation, session management with refresh tokens and rotation tracking), Profile service, Pagination helper (offset for v1, keyset-based cursor for v2), Rate limiting service (per-endpoint limits with phased soft→hard rollout), Validation service

**Data Access Layer**: User/Session/Profile repositories (with soft delete support), connection pool with circuit breaker, transaction manager, immutable event stream (audit trail for writes, enables rollback reconciliation)

**Supporting Services**: Redis client with circuit breaker and fail-open fallback, structured NDJSON logging, error mapping (supports both v1 and v2 response formats), metrics collector (for monitoring and automatic rollback triggers)

### 1.2 Data Model (Single Shared Schema)

**User Table**: id, email, username, password_hash, created_at, updated_at, deleted_at (soft delete field), mfa_enabled, mfa_method, password_changed_at, login_attempts, locked_until

**Session Table**: id, user_id, access_token_hash, refresh_token_hash, device_info (JSONB: user_agent, ip_address, device_name), created_at, updated_at, expires_at, revoked_at, last_rotation_at

**Profile Table**: id, user_id, first_name, last_name, avatar_url, created_at, updated_at

**Audit Events Table** (immutable event stream): id, event_type, user_id, data (JSONB), created_at

Security Enhancements: device_info enables device-based revocation, refresh_token_hash tracks rotation, revoked_at for explicit session invalidation with grace period handling, immutable event stream enables audit trail and post-rollback reconciliation

### 1.3 API Versioning

- v1 endpoints (/api/v1/*): frozen, no changes
- v2 endpoints (/api/v2/*): new enhanced endpoints
- Default route (/api/*): routes to v1 for weeks 1-8, switches to v2 after week 8 decision point

### 1.4 Response Serializers (Separate for v1 and v2)

**v1 Serializer**: Legacy format, offset-based pagination, original error format
**v2 Serializer**: Enhanced format (additional metadata fields), cursor-based pagination, standardized error codes with details array

Both use shared domain models; serializers format output per version. Example: v1 user list response vs v2 with pagination cursor and metadata

### 1.5 Error Handling

**v2 Standardized Error Format**:
```json
{
  "error": {
    "code": "VALIDATION_ERROR|AUTHENTICATION_ERROR|AUTHORIZATION_ERROR|NOT_FOUND|CONFLICT|RATE_LIMIT_EXCEEDED|INTERNAL_ERROR|UNAVAILABLE",
    "message": "User-facing message",
    "type": "validation_error|auth_error|...",
    "details": [{"field": "email", "constraint": "required", "message": "Email required"}],
    "request_id": "req-12345"
  }
}
```

**Transition Support**: Both v1 (legacy) and v2 (standardized) formats supported during 12-week period via dual error mapping service. Testing validates semantic equivalence (same underlying error, different format). Migration deadline announced week 8, fully deprecated week 20.

### 1.6 Rate Limiting Architecture

**Design**: Redis primary backend, in-memory fallback (resets on pod restart, acceptable for brief outages). Token bucket algorithm per endpoint per client (by IP for unauthenticated, by user_id for authenticated). Metrics tracked per endpoint for alerting and graceful degradation.

**Circuit Breaker Pattern**: Redis available → normal operation. Redis timeout → circuit breaker opens (<100ms), switch to in-memory fallback, allow requests (fail-open), log incident. In-memory fallback enforces limits. Heartbeat check every 60s; half-open on success; close circuit after 60s sustained success.

**Phased Rollout Strategy**:
- Week 1-2: Soft limits (warn via header, do not block) to establish baseline traffic patterns
- Week 2 metrics collection: measure actual peak per endpoint
- Week 3+: Hard limits (block with 429) at measured peak + 10% headroom
- Auto-escalation: if >10% of clients hit limits sustained >5 min, increase limit by 50% automatically
- Ops override: per-app whitelist for temporary exemptions during migration

**Rate Limit Thresholds (v2)**:
- Auth endpoints (/login, /register, /refresh): 5 req/min per IP (soft week 1-2, hard week 3+)
- List endpoints (/users): 100 req/min per user (soft week 1-2, hard week 3+)
- Write endpoints (/users POST, PUT): 50 req/min per user
- Default: 1000 req/min per user

**Distributed Revocation Cache**: Redis primary + in-memory secondary. Revoked tokens tracked in both stores. Prevents stale token acceptance after 30-second grace period expires.

### 1.7 Pagination Strategy

**v2 Cursor-Based Pagination** (keyset pagination, efficient at scale):
- Cursor format: Base64-encoded JSON {id, sort_field, snapshot_id}
- Snapshot ID tracks concurrent update state; prevents duplicate/skipped records
- Parameters: cursor (opaque), limit (max 100, default 20)
- Response includes: has_more, total_count, next cursor
- Rationale: O(1) lookup regardless of dataset size; offset pagination becomes O(n) with large offsets

**v1 Offset-Based Pagination** (unchanged):
- Parameters: offset (default 0), limit (default 20, max 100)
- Response includes: total count
- Fully backward compatible

### 1.8 Feature Flags

Configuration controls rollout without code deployment:
- API_V2_ENABLED: global v2 enable/disable
- V2_TRAFFIC_PERCENTAGE: % of traffic routed to v2 (canary phase)
- SOFT_RATE_LIMITS: enable soft limits (warn, don't block)
- HARD_RATE_LIMITS: enable hard limits (block with 429)
- PAGINATION_CURSOR_ENABLED: enable cursor-based pagination
- ERROR_CODE_V2_FORMAT: enable v2 standardized error codes
- DUAL_VALIDATOR_ENABLED: accept v1 tokens on v2 endpoints
- GRACE_PERIOD_WINDOW: seconds to accept old token after rotation (default 30)

---

## 2. Risk Management

### 2.1 Risk Assessment Matrix

| Risk | Probability | Impact | Category | Mitigation |
|------|-------------|--------|----------|----------|
| Rate limiting too strict | Medium (40%) | High | Technical | Phased soft→hard; auto-escalation; per-app whitelist |
| Pagination performance at scale | Low (15%) | High | Technical | Cursor-based keyset pagination; load testing; index optimization |
| Redis connection failures | Low (20%) | Medium | Technical | Circuit breaker fail-open; in-memory fallback; distributed cache |
| Breaking changes in v2 | Medium (35%) | High | Technical | Metamorphic testing; regression gates; golden baselines |
| Database migration failures | Low (10%) | High | Technical | Immutable schema (no destructive changes); dry-run; rollback |
| Data inconsistency during rollback | Low (10%) | High | Technical | Immutable event stream; transaction-based updates; reconciliation |
| Increased latency | Low (20%) | Medium | Technical | Performance testing; query optimization; load testing |
| Delayed customer migration | High (70%) | Medium | Operational | Extended 12-week period; explicit extension plan; dev support |
| Support burden | High (60%) | Medium | Operational | Early adopter program; comprehensive documentation; hotline |
| Connection pool exhaustion | Low (15%) | High | Technical | Circuit breaker; scale down v2; optimize queries; increase pool |

### 2.2 Failure Modes and Recovery Procedures

#### Failure Mode 1: Rate Limiter Thundering Herd (Migration Traffic Spike at Week 3)
- **Trigger**: Sudden influx of migration traffic hitting week 3 hard limits
- **Probability**: Medium (45%)
- **Impact**: High — 429 error spike; client apps fail with rate limit errors; support ticket surge
- **Detection**: 429 response rate >10% for 5 minutes; customer complaints
- **Recovery Procedure**:
  1. Week 1-2: Deploy soft limits (warn header, don't block) to establish baseline patterns
  2. Week 2 metrics: measure actual peak per endpoint
  3. Week 3: Deploy hard limits at week 2 peak + 10% headroom
  4. Monitor 429 rate continuously; if >5% sustained, activate auto-escalation
  5. Auto-escalation: increase per-app limit by 50% for clients hitting limits
  6. Decision point (if >10% sustained >20 min): temporarily reduce hard limits 20%, revert to soft limits for auth endpoints
  7. Announce delay; set new hard limit deadline (week 4 instead of week 3)

#### Failure Mode 2: Redis Connection Failure
- **Trigger**: Redis instance unavailable (network, pod crash, maintenance)
- **Probability**: Low (20%)
- **Impact**: Medium — rate limiting unavailable; fail-open allows requests
- **Detection**: Connection timeout (<100ms); circuit breaker opens
- **Recovery Procedure**:
  1. Circuit breaker opens immediately (<100ms); switch to in-memory fallback
  2. Requests continue with in-memory limit enforcement
  3. Log all incidents; alert ops team (severity: warning)
  4. In-memory fallback: token bucket state in process-local memory; resets on pod restart
  5. Distributed revocation cache: maintain revoked tokens in both Redis and in-memory
  6. Heartbeat check every 60s; on Redis recovery, half-open circuit; close after 60s sustained success
  7. Expected resolution: <1 minute (automatic) or <5 minutes (manual failover)

#### Failure Mode 3: Pagination Cursor Deserialization Error
- **Trigger**: Invalid cursor (corrupted, mismatched schema, incomplete Base64)
- **Probability**: Low (5%)
- **Impact**: Medium — pagination breaks for affected users
- **Detection**: JSON deserialization error; 400 Bad Request responses
- **Recovery Procedure**:
  1. Return 400 Bad Request with clear message: "Invalid cursor; retry without cursor to start from beginning"
  2. Log cursor value for investigation
  3. If widespread (>1% of pagination requests for 5+ min):
     - Feature flag: disable cursor pagination
     - Revert to offset pagination (fallback)
     - Announce: "Pagination temporarily using offset; cursor will resume within 4 hours"
  4. Investigation: check cursor encoding logic; verify snapshot ID handling
  5. Fix: address codec bug or add schema versioning to cursor format
  6. Deploy fix; re-enable cursor pagination via feature flag

#### Failure Mode 4: Database Connection Pool Exhaustion
- **Trigger**: Spike in concurrent connections (leak, overload, v2 underestimation)
- **Probability**: Low (15%)
- **Impact**: High — queries timeout; new requests fail; service degraded
- **Detection**: Pool utilization >95% for 3 minutes; query timeouts >10/min
- **Recovery Procedure**:
  1. Alert ops immediately; escalate to database engineer
  2. Gracefully scale down v2 handlers by 50%; redirect traffic to v1
  3. Monitor pool utilization; confirm drop <80%
  4. Investigation (concurrent): check logs for connection leaks; review slow query log
  5. Mitigation: optimize slow queries; add indexes; increase pool size if capacity allows
  6. Add connection timeout (60s idle) to prevent hoarding
  7. Verify: pool <85%, query latency meets targets

#### Failure Mode 5: Refresh Token Rotation Edge Case (Mobile App Race Condition)
- **Trigger**: Race condition where old token used after rotation (typical async mobile handling)
- **Probability**: Low (10%)
- **Impact**: Medium — unexpected 401 Unauthorized; customer re-authentication required
- **Detection**: Spike in 401 responses; mobile app crash reports; auth failure rate >1% for 5 min
- **Recovery Procedure**:
  1. Grace period window (primary mitigation): keep last-rotation token valid for 30 seconds
  2. Dual validator: accept both current and previous token during grace period
  3. Distributed revocation cache: token automatically revoked after 30 seconds (checked at request time)
  4. If 401 spike detected (>1% sustained):
     - Extend grace period to 60 seconds (via feature flag)
     - Announce in-app message: "API upgrade in progress; please restart app"
     - Prepare rollback: ready to disable v2 token handling if 401 >2%
  5. Client SDK guidance: cache new token immediately; use backoff retry (exponential, max 3 retries)
  6. Monitoring: track 401 rate; segment by client app version; recommend update if affected

#### Failure Mode 6: Breaking Change Introduced in v2
- **Trigger**: API contract violation escapes pre-merge testing and reaches production
- **Probability**: Medium (35%)
- **Impact**: High — client apps fail; customers unable to use v2
- **Detection**: Regression test failure (golden baseline diff); parity violations; customer error reports
- **Recovery Procedure** (Automatic Rollback):
  1. Feature flag disable: Set API_V2_ENABLED=false (<30 seconds) — FASTEST OPTION
  2. If insufficient: Traffic reroute via load balancer /api/v2→/api/v1 (10-30 seconds)
  3. If needed: Pod rollback to previous image (30-60 seconds)
  4. Post-rollback: Monitor metric recovery (<1 minute); verify v1 baseline restored
  5. Investigation: What breaking change? Why did tests not catch?
  6. Root cause: Fix code OR add API versioning (/api/v2.1 for evolution)
  7. Redeploy: Canary 1% → (monitor 5 min) → 5% → (monitor 10 min) → wider rollout

#### Failure Mode 7: Data Inconsistency During Rollback
- **Trigger**: Rollback executed while writes in-flight or after data model change
- **Probability**: Low (10%)
- **Impact**: High — data loss; integrity violation; customer impact
- **Detection**: Reconciliation check shows discrepancies between audit log and user table
- **Recovery Procedure**:
  1. Rollback coordination: drain in-flight requests (30 second wait max); revert feature flags
  2. Immutable event stream (primary mitigation): all writes logged to audit_events table
  3. Post-rollback reconciliation:
     - Compare audit_events vs user table for events during rollback window
     - Identify discrepancies: event created but not in table
  4. Manual re-sync: for discrepancies, replay events from audit log; re-apply to user table
  5. Verification: run golden baseline tests; confirm v1/v2 parity; check constraints
  6. Customer communication: rollback executed, data integrity verified, timeline <10 min total

### 2.3 Automatic Rollback Triggers (Quantified)

If ANY metric exceeds threshold for >2 minutes, automatic rollback executes:

| Metric | v1 Baseline | Trigger | Immediate Action |
|--------|-------------|---------|------------------|
| Error Rate (5xx) | <0.1% | >2% for 2min | Disable API_V2_ENABLED feature flag |
| p99 Latency | 200ms | >1000ms for 2min | Throttle v2 to 10% traffic (load balancer) |
| Auth Failure Rate (401) | <0.05% | >1% for 2min | Rollback auth changes; keep v1 auth only |
| Rate Limit 429 Rate | <1% | >10% for 2min | Revert to soft rate limits |
| DB Pool Utilization | 80% | >95% for 3min | Scale down v2 handlers by 50% |
| Parity Violations | 0 | >5 in 1 hour | Investigate; if confirmed, rollback |
| Redis Success Rate | >99.9% | <95% for 2min | Circuit breaker to in-memory (automatic) |

**Decision Process** (<2 min total):
1. Alert triggered; on-call engineer reviews dashboard
2. Confirms condition: metric >threshold AND correlates with v2 changes
3. Decision: Is this v2-caused or external factor?
   - If v2-caused (error spike right after v2 traffic increase): EXECUTE ROLLBACK immediately
   - If unclear: THROTTLE v2 to 10%; monitor 2 more minutes
4. Execute rollback (fastest applicable option):
   - Feature flag disable (<30s) — PREFERRED
   - Traffic reroute (10-30s) — if flag insufficient
   - Pod rollback (30-60s) — if needed to revert code
5. Verify recovery (<1 minute post-execution)
6. Post-incident: root cause analysis; fix; redeploy with canary

### 2.4 Extension Plan (Explicit If Adoption Lags)

**Decision Point: Week 12** (end of initial transition period)

**Extension Criteria** (evaluate ALL):
- >10 customers unable to migrate (technical blockers)
- No critical data integrity issues detected
- v2 has run stably (error rate <0.5%, no breaking changes) for 4+ consecutive weeks

**Decision Options**:

**Option A: Proceed to v1 Deprecation** (if ≥85% adopted, stable)
```
Week 12: Decision to deprecate
Week 12: Public announcement (v1 sunset date = week 20)
Week 16: v1 support transitions to "best-effort only"
Week 20: v1 endpoints return 410 Gone; docs archived; support ended
```

**Option B: Extend Transition Period** (if adoption <85%, blockers exist)
```
Week 12: Decision to extend
Week 12: Announcement (new sunset date = week 16)
Week 12-15: Intensive dev support (dedicated engineer, resolve top 3 blockers)
Week 15: Final go/no-go decision
Week 16: Re-evaluate (if blocked, may extend another 4 weeks max)
Week 20: Final deprecation (must complete by this date)
```

---

## 3. Testing Strategy

### 3.1 Test Pyramid Architecture

```
                    /\
                   /  \
                  / E2E \         5 critical paths (100% coverage)
                 /--------\
                /          \
               / Integration \ 35-40 integration tests (70% coverage)
              /----------------\
             /                  \
            /   Unit Tests       \ 150-200 unit tests (90% coverage)
           /________________________\
```

**Coverage Targets** (Pre-merge validation gates):
- Unit tests: 90% line coverage
- Integration tests: 70% API endpoint coverage
- E2E tests: 100% of critical user paths
- Overall: 82%+ combined coverage (fail merge if <82%)

### 3.2 Unit Tests (150-200 tests, 90% coverage)

**Pagination** (12 tests): cursor encoding/decoding, keyset pagination logic, snapshot ID handling, edge cases (empty, single page, large limit), invalid cursor

**Rate Limiting** (15 tests): token bucket algorithm, per-endpoint limits, per-client limits (IP and user_id), Redis fallback, circuit breaker state transitions, soft vs hard limit behavior

**Error Handling** (18 tests): v1 error format, v2 error format, error code mapping, error details enrichment, custom error types

**Authentication** (20 tests): JWT validation (v1, v2, expired, invalid), token generation, session creation/revocation, refresh token handling, grace period window, dual validator (accept both formats)

**Database** (25 tests): User CRUD (create, read, update, soft delete), session management, profile operations, transaction consistency, connection pool behavior, soft delete semantics

**Validation** (20 tests): email validation, password strength, username uniqueness, input sanitization, error message mapping

**Other** (50 tests): feature flag evaluation, logging/audit trail, request routing, response serialization

### 3.3 Integration Tests (35-40 tests, 70% coverage)

**Registration** (4): v1 success, v2 success, validation errors, duplicate email

**Authentication** (5): v1 login, v2 login, token refresh, session revocation, concurrent login/refresh race

**Rate Limiting** (6): enforcement, fallback behavior, circuit breaker, in-memory fallback, auto-escalation, recovery

**Pagination** (5): cursor-based (v2), offset-based (v1), boundaries, concurrent updates, invalid cursor

**Error Handling** (4): v1 format, v2 format, code mapping, details enrichment

**Backward Compatibility** (8): v1 tokens work on v2 (grace period), error format compat, pagination offset during transition, default routing

**Database Integrity** (3): soft delete, transactions, device info tracking

### 3.4 E2E Tests (5 Critical Paths, 100%)

1. **Onboarding**: Register → Verify Email → Create Profile → View Profile → List Users
2. **Authentication**: Login → Get Session → Refresh Token → Logout
3. **Profile Management**: Update Profile → Verify Changes in List → Soft Delete → Verify Removed
4. **Pagination**: List 100+ Users → Cursor-Based Pagination → Verify No Duplicates → Compare v1/v2 Equivalence
5. **Error Scenarios**: Invalid Input → Validation Error → Rate Limit Hit → Retry Succeeds

**Success Criteria**: All 5 paths must PASS before traffic increase gate (week 8+)

### 3.5 Regression Tests

**Metamorphic Testing** (v1 ↔ v2 functional equivalence):
1. Pagination equivalence: v1 offset fetch == v2 cursor fetch (same users, possibly different order)
2. Authentication equivalence: v1 login token == v2 login token via dual validator (both validated, both authenticate)
3. Error equivalence: v1 validation error == v2 validation error (same semantic, different format)
4. Data consistency: user created v1 + read v2 == user created v2 + read v1 (shared schema)

**Golden Baseline Comparisons**:
- Week 1: Capture v1 response baseline (YAML fixtures)
- Week 2+: Compare v2 responses against baseline; automated diff reporting
- Parity violations: >5 in test run = RED FLAG (potential breaking change)

### 3.6 Pre-Merge Validation Gates (4 Mandatory Gates)

All 4 must **PASS** before PR merge:

1. **Coverage Gate**: Fail if overall coverage <82%
   - Unit 90% + Integration 70% + E2E 100% = 82%+ minimum
   - Rationale: Minimum quality bar

2. **Regression Gate**: Fail if breaking changes detected
   - Zero parity violations in test run (golden baseline comparison)
   - Fail if >5 violations
   - Rationale: Prevent breaking changes

3. **Performance Gate**: Fail if latency degraded
   - All operations within target + 10%
   - p95 registration <200ms, p95 pagination <100ms
   - Fail if any op exceeds target by >10%
   - Rationale: Ensure v2 doesn't regress performance

4. **Mutation Testing Gate**: Fail if test quality low
   - Stryker mutation score ≥75% (tests must kill ≥75% of injected mutations)
   - Fail if <75%
   - Rationale: Ensure tests catch actual bugs, not just coverage

### 3.7 Performance Testing (Week 2)

**Scenario 1: Mixed Traffic Ramp**
- Ramp to 1000 concurrent users over 10 minutes
- Mix: 40% list, 30% registration, 20% auth, 10% pagination
- Targets: p95 <200ms, error <1%, pool util <85%

**Scenario 2: Rate Limit Edge Cases**
- Auth endpoint (5/min): send 10/min for 5 min → expect 5 429s
- List endpoint (100/min): send 120/min → expect 20 429s
- Measure: 429 accuracy, rejection timing, recovery

**Scenario 3: Pagination Stress**
- List 100,000 users; paginate through all pages
- Targets: p99 <200ms per page, no memory leaks, no duplicates/skips

### 3.8 Mutation Testing (Stryker)

**Goal**: Verify tests catch bugs, not just code coverage
**Target**: ≥75% mutation score (tests kill ≥75% of mutations)
**Mutations**: Boundary conditions, logic inversions, return values, loop conditions
**Pre-merge**: Fail if <75%

### 3.9 Chaos Testing (Week 2)

Inject failures; verify recovery <1 minute:
- Redis timeout → circuit breaker opens, in-memory fallback, recovery on Redis up
- Database slowness (>5s) → requests timeout, error rate spikes, recovery when DB normalizes
- Auth validator crash → fallback to v1, requests continue, <2% error rate during crash
- Network partition (50% timeout) → error spike, health check detects, traffic rerouted, recovery <2 min

### 3.10 Canary Metrics (Week 8+ Traffic Increase Gates)

**Proceed to Next Traffic Level If**:
- v2 error rate ≤1.2x v1 baseline
- v2 p95 latency ≤1.5x v1
- Parity violations <5 in 1 hour
- Rate limit accuracy ≥99.5%
- Pagination accuracy ≥99.9%

**Rollback If** (Red Flags):
- v2 error rate >2% for 2 minutes
- v2 p95 latency >1.5x v1 for 2 minutes
- >5 parity violations in 1 hour
- Rate limiter false positives >1%

---

## 4. Implementation Timeline

- **Week 1**: Infrastructure, soft rate limits, baseline metrics, 160 unit tests, early adopter onboarding
- **Week 2**: Core features (cursor pagination, error mapping, token rotation, device tracking), integration tests, E2E tests, load testing, chaos testing
- **Week 3**: Hard rate limits, regression tests, golden baseline, mutation testing, canary 1% deployment
- **Weeks 4-6**: Canary phases (1%→5%→10%), bug fixes, documentation, customer support
- **Weeks 7-8**: Decision point, evaluate metrics, switch default route to v2, announce v1 sunset (week 20)
- **Weeks 9-12**: Coexistence, v1 support (best-effort), customer migration support, adoption tracking
- **Week 12**: Extension decision (adopt or extend 4 weeks)
- **Week 16 (if extended)**: Re-evaluation, final migration push
- **Week 20**: v1 deprecation complete (410 Gone)

---

## 5. Conclusion

This merged plan synthesizes three dimensions into a cohesive strategy:

1. **Architecture** (foundation): Detailed component layers, clear data model, feature flags for gradual rollout
2. **Risk Management** (safety): 7 failure modes with operational recovery procedures, quantified rollback triggers, explicit extension plan
3. **Testing** (validation): Comprehensive test pyramid, pre-merge gates, metamorphic regression, mutation testing

**Success Criteria**:
- v1 and v2 coexist with zero customer impact (error <0.5%, latency <10% degradation)
- 85%+ adoption by week 12 (triggers extension decision)
- Zero breaking changes escape to production (regression gates prevent)
- Rollback executes in <2 minutes if critical issue detected
- Zero data inconsistencies (reconciliation checks pass)

**Trade-Offs Explicitly Acknowledged**:
1. Schema extensibility vs. migration simplicity: Extended schema + dual validators balances both
2. Fail-open vs. security: Service availability wins; mitigated by fallback enforcement
3. Cursor vs. offset pagination: Efficiency wins; mitigated by documentation and SDK support
4. Comprehensive testing vs. velocity: Quality wins for critical APIs; mitigated by parallel testing
5. Quantified triggers vs. flexibility: Automation wins; mitigated by baseline calibration (week 1-2)

This plan is operationally ready with explicit procedures for every identified failure mode, enabling <2 minute recovery decisions and zero unplanned downtime.