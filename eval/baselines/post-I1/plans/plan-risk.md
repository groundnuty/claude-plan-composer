# Plan: REST API Migration from v1 to v2 - User Management Service

## 1. Executive Summary

This plan outlines a **3-month staged migration** from User Management API v1 to v2, introducing pagination, rate limiting, and enhanced error responses while maintaining full backward compatibility. The migration uses a **dual-API strategy** (v1 and v2 coexisting) with progressive traffic shifting, comprehensive monitoring, and rollback-ready deployment architecture.

**Migration window**: 12 weeks
**Risk level**: Medium (high data sensitivity, high availability requirements)
**Success metric**: 95% traffic on v2 with zero authentication/registration failures

---

## 2. Architecture & Design

### 2.1 API Versioning Strategy

```
Current State (v1):
  POST /users/register          → {user_id, token}
  POST /users/authenticate      → {user_id, token}
  GET  /users/{id}/profile      → {user_id, email, name, ...}
  PUT  /users/{id}/profile      → {user_id, email, name, ...}
  GET  /users                   → [{user_id, email, ...}] (no pagination)

v2 Additions:
  POST /v2/users/register       → {data: {user_id, token}, meta: {created_at}}
  POST /v2/users/authenticate   → {data: {user_id, token}, meta: {expires_in}}
  GET  /v2/users/{id}/profile   → {data: {...}, meta: {updated_at}}
  PUT  /v2/users/{id}/profile   → {data: {...}, meta: {updated_at}}
  GET  /v2/users                → {data: [...], meta: {page, size, total, next_cursor}}
```

### 2.2 Backward Compatibility Layer

**Coexistence Model**: Both v1 and v2 endpoints live on the same service
- v1 routes proxy to shared business logic
- v2 routes use enhanced business logic with new features
- Unified database (no schema duplication)
- Response shape conversion layer for v1 clients

**Headers for version negotiation**:
```
Accept: application/vnd.api+json;version=2
X-API-Version: 2
```

**Fallback rules**:
- If `Accept` header absent → serve v1 format
- If v2 client sends v1 request → 307 Temporary Redirect to v2 endpoint
- Legacy API keys remain valid for both v1 and v2

### 2.3 Feature Additions

**Pagination (v2)**:
- Cursor-based (not offset) to prevent TOCTOU issues
- Default page size: 20, max: 100
- Response format: `{data: [...], meta: {cursor_next, cursor_prev, total}}`

**Rate Limiting (v2)**:
- Per-user: 100 req/min for authentication endpoints
- Per-user: 1000 req/min for profile endpoints
- Per-IP: 500 req/min global (DOS protection)
- Headers: `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`

**Enhanced Error Responses (v1 & v2)**:
```json
v1 errors (current, keep unchanged):
  {"error": "Invalid credentials"}

v2 errors (new):
  {
    "error": {
      "code": "INVALID_CREDENTIALS",
      "message": "Email or password is incorrect",
      "details": {
        "field": "email",
        "context": "authentication"
      },
      "request_id": "req_12345abcde",
      "timestamp": "2026-03-17T23:45:00Z"
    }
  }
```

---

## 3. Implementation Phases

### Phase 1: Foundation (Weeks 1-3)
**Objective**: Build v2 endpoints with backward compatibility

**Tasks**:
1. Create v2 route handlers (all 5 endpoints)
2. Implement response shape converter (v1 ↔ v2)
3. Add pagination logic (cursor generation/validation)
4. Add rate limiting middleware (Redis-backed)
5. Enhanced error handler with request IDs
6. Internal routing: v1 calls → shared business logic
7. Database schema: add `created_at`, `updated_at` to users table (nullable for backward compat)

**Testing**:
- Unit tests: response shape conversion
- Unit tests: cursor pagination logic
- Unit tests: rate limiting bucket logic
- Contract tests: v1 endpoints return identical payloads to baseline
- Contract tests: v2 endpoints match OpenAPI schema

**Deliverables**:
- Feature branch: `feature/api-v2-foundation`
- v2 OpenAPI schema document
- Internal API documentation (v1 deprecation timeline)

**Risks mitigated**:
- Response format validation prevents client breakage
- Baseline testing ensures v1 equivalence

---

### Phase 2: Canary Deployment (Weeks 4-6)
**Objective**: Deploy v2 to production with low traffic

**Prerequisites**:
- Phase 1 testing passed with 100% v2 feature coverage
- Monitoring dashboards live
- Rollback runbook reviewed by ops team

**Deployment Strategy**:
```
Week 4:
  - Deploy to staging environment
  - Run 2-week staging smoke tests (all endpoints, load test)
  - Internal team uses v2 endpoints exclusively

Week 5:
  - Blue-green deployment to production
  - v2 traffic allocation: 5% of new requests
  - Monitor error rates, latency, rate limit bucket contention

Week 6:
  - v2 traffic allocation: 25% (if no critical issues)
  - Begin customer communication (opt-in v2 beta)
  - Monitor for edge cases: concurrent requests, rate limit edge cases
```

**Success Criteria**:
- v2 error rate ≤ 0.1% (same as v1)
- v2 p99 latency ≤ v1 latency + 10ms
- No rate limiting false positives (legitimate requests rejected)
- Authentication token validation identical between v1/v2

**Risks mitigated**:
- Low traffic volume limits blast radius
- Full rollback available (traffic shunt to v1)
- Monitoring catches issues before widespread impact

---

### Phase 3: Ramp-Up (Weeks 7-10)
**Objective**: Gradually shift traffic to v2

**Traffic schedule**:
```
Week 7:  50% v2
Week 8:  75% v2
Week 9:  90% v2
Week 10: 99% v2 (v1 as fallback only)
```

**Actions each week**:
1. Review error logs, latency metrics, rate limiting patterns
2. Validate customer feedback (issue tracker, support tickets)
3. Performance tuning if needed (database query optimization, cache tuning)
4. Update runbooks with observed failure modes
5. Approval vote before advancing to next tier

**Customer communication**:
- Week 7: Public announcement of v2 availability
- Week 8: Recommended migration guide for SDK/library maintainers
- Week 9: v1 deprecation notice (6-month sunset date)
- Week 10: Monitor for holdout clients, provide 1:1 support

**Risks mitigated**:
- Gradual ramp prevents cascading failures
- Early customer feedback shapes stability improvements
- Runbooks updated with real-world failure modes

---

### Phase 4: Sunset v1 (Weeks 11-12)
**Objective**: Transition remaining v1 traffic, begin deprecation clock

**Tasks**:
1. Identify holdout clients still using v1 (via API logs)
2. Reach out directly with migration support
3. Implement v1 → v2 transparent redirect (optional, disabled by default)
4. Final compatibility audit: v1 and v2 return identical data for same request
5. Begin cleanup: v1-specific code marked as deprecated
6. Set v1 sunset date to Week 26 (6 months from deployment)

**Fallback v1 support**:
- v1 endpoints remain active for 6 months
- Monthly emails to v1 clients reminding of sunset
- Escalation: SDR outreach if client hasn't migrated

**Risks mitigated**:
- Customers have clear migration path and timeline
- No sudden service disruption
- Gradual cleanup reduces technical debt

---

## 4. Risk Analysis & Mitigation

### 4.1 Critical Risks

| Risk | Likelihood | Impact | Mitigation |
|------|-----------|--------|-----------|
| **Authentication token mismatch** | Medium | Critical (users locked out) | Phase 1 contract tests: 100,000 token validations against baseline. Dual-write auth logs. Week 5-6 canary monitors failed auth rate. Runbook: immediate v2 disable + rollback. |
| **Rate limit false positives** | Medium | High (legitimate traffic rejected) | Canary phase (5%) catches burst patterns. Track rate limit rejection rate as dashboard metric. Adjustment plan: automatic bucket size increase if rejections > 1%. |
| **Database connection pool exhaustion** | Low | Critical (cascade failures) | Load test Phase 2 with 3x peak traffic. Monitor: open connections, wait queue length. Runbook: auto-scale connection pool. Fallback: route 100% to v1. |
| **Pagination cursor invalidation** | Low | Medium (data corruption on resume) | Cursor validation test suite: 10k cursor strings. TTL on cursors: 30 min (prevents stale pagination). Error: return 400 if cursor expired. |
| **Rate limiting Redis failure** | Low | Medium (v2 becomes unrate-limited) | Redis failover to replica (RTO: 10s). Local fallback: in-memory bucket (loses cross-instance coordination). Runbook: disable v2 and shift traffic to v1 if Redis unavailable > 1 min. |
| **Unhandled edge case in v2 logic** | Medium | Medium (specific feature fails) | Feature flag per endpoint. Canary monitoring with feature flags enabled/disabled. Immediate disable of failing feature (v2 still works, just without new feature). |

### 4.2 High-Risk Failure Modes

#### Failure Mode 1: Token Validation Divergence
**Scenario**: v2 validates tokens with stricter rules (e.g., expiration check), causing valid v1 tokens to become invalid.
**Detection**: Error rate spike in Week 5 canary (5% of traffic rejected). Alert threshold: v2 auth error rate > 0.5% (vs. v1 baseline 0.1%).
**Immediate response**:
```
1. PagerDuty alert → on-call engineer
2. Compare v1 and v2 auth code side-by-side
3. If divergence found: disable v2 validation delta
4. Rollback: shift 100% traffic to v1 (< 2 min)
5. Post-incident: add contract test for this specific case
```

**Runbook**: `/docs/runbooks/token-divergence-rollback.md`

---

#### Failure Mode 2: Pagination Cursor Collision
**Scenario**: Hash collision in cursor encoding causes wrong user data to be returned in paginated requests.
**Detection**:
- Data validation checks compare returned user IDs against expected range
- Customer report: "Got wrong user in results"
- Monitoring: cursor_error_rate metric spikes

**Immediate response**:
```
1. Disable v2 pagination endpoint (return 503)
2. Shift GET /v2/users traffic to v1 (returns all results, no pagination)
3. Disable rate limiting on fallback (customers may need large queries)
4. Investigate: cursor hash function (likely seed/entropy issue)
5. Fix: switch to UUIDv7 + timestamp-based cursor
6. Re-enable with feature flag (test with 1% traffic first)
```

**Runbook**: `/docs/runbooks/pagination-collision.md`

---

#### Failure Mode 3: Redis Rate Limiting Service Degradation
**Scenario**: Redis becomes slow (> 500ms latency), causing request timeouts on rate limit check.
**Detection**:
- Redis latency monitoring (p99 latency)
- Request timeout rate on v2 endpoints
- Alert: Redis p99 latency > 250ms

**Immediate response**:
```
1. Switchover to Redis replica (automatic via connection pool)
2. Monitor: if replica also slow, shift v2 traffic back to v1
3. Post-incident: implement local fallback bucket for rate limiting
4. Future: separate Redis instance for rate limiting (not shared cache)
```

**Prevention**:
- Weekly Redis maintenance window (1 AM UTC) to clear expired keys
- Memory monitoring: alert at 75% capacity
- Load test: rate limiter with 10k concurrent users

---

#### Failure Mode 4: Incompatible Schema Migration
**Scenario**: Update `users` table with `created_at`, `updated_at` columns mid-migration. Existing code tries to insert NULL.
**Detection**:
- Database constraint violation errors
- v2 insert failing on profile update

**Immediate response**:
```
1. Rollback database migration (< 1 min)
2. Shift v2 traffic to v1 (100%)
3. Fix: add default values (CURRENT_TIMESTAMP) or nullable columns
4. Re-run migration after hours, validate on staging
5. Blue-green redeploy with corrected schema
```

**Prevention**:
- Staging validation: run new schema against production data dump
- Database backward compatibility test: old code works with new schema
- Deployment order: schema first (nullable), then code

---

### 4.3 Observability & Detection

**Monitoring dashboard** (Phase 2+):

```yaml
Metrics:
  - api.v1.error_rate          (target: < 0.1%)
  - api.v2.error_rate          (target: < 0.1%)
  - api.v2.latency.p99         (target: ≤ v1 + 10ms)
  - auth.token_validation_divergence (target: 0)
  - ratelimit.rejected_requests (target: < 0.01%)
  - ratelimit.redis_latency.p99 (target: < 250ms)
  - db.connection_pool.active   (alert: > 80% of max)
  - pagination.cursor_errors    (target: 0)

Logs:
  - All v2 errors tagged with [V2_ERROR] + request_id
  - All rate limit rejections logged with client_id, reason
  - All pagination cursor validation failures logged

Alerts (PagerDuty):
  - v2_error_rate_spike:       error_rate > 1% for 2 min
  - token_divergence_detected: specific error codes differ between v1/v2
  - redis_unavailable:         connection failures for 30s
  - db_pool_exhausted:         active connections > 90% of max
  - pagination_corruption:     cursor_error_rate > 0.1%
```

**Incident escalation**:
```
Level 1 (0-5 min): On-call engineer analyzes alert
  → Confirm real issue vs. false positive
  → Check: error rate, affected endpoints, blast radius

Level 2 (5-15 min): Decide rollback vs. triage
  → If error_rate > 2% or incidents > 10: ROLLBACK (< 2 min)
  → If < 10 incidents and error_rate < 0.5%: triage in parallel

Level 3 (15+ min): Post-incident review + fix deployment
```

---

## 5. Rollback Strategy

### 5.1 Instant Rollback (< 2 minutes)

**Trigger**: v2 error_rate > 2% OR critical bug confirmed OR Redis failure > 1 min

**Procedure**:
```bash
# 1. Shift traffic immediately (< 30s)
kubectl set env deployment/api-server API_V2_ENABLED=false

# 2. Verify rollback (< 60s)
- Check: traffic metrics show 0% v2
- Check: v1 error rate returns to baseline
- Check: application logs show no errors

# 3. Alert on-call team (< 30s)
- PagerDuty notification
- Slack #incidents channel
- Email incident@company.com

# 4. Begin investigation (in parallel)
- Compare v1 and v2 code diffs
- Check database transaction logs
- Review Redis metrics
```

**Success criteria for rollback**:
- ✅ Traffic shifted to v1 within 30s
- ✅ v1 error rate returns to < 0.2% within 60s
- ✅ No data loss or corruption
- ✅ Customers regain service

**Rollback time target**: 120 seconds (measured from alert to traffic shift completion)

---

### 5.2 Data Rollback

**Risk**: Corrupted or incorrect data written during v2 failures

**Prevention**:
- Phase 2+: Dual-write audit log (every write logged before/after)
- Database snapshots every 6 hours (retained for 7 days)
- Binlog enabled for point-in-time recovery

**Data rollback procedure** (if needed):
```
1. Stop writes to users table (< 1 min)
2. Restore from snapshot taken before v2 deployment (< 10 min)
3. Replay selective transactions from audit log (< 5 min)
4. Verify data integrity (< 5 min)
5. Resume writes
```

**Frequency**: Once per phase (before advancing traffic %)

---

### 5.3 Feature Rollback (Gradual)

**For specific v2 features that fail** (pagination, rate limiting):

```
Feature: GET /v2/users pagination failed (cursor collision)

Rollback:
  - Feature flag: pagination_enabled = false
  - v2 returns full list instead of paginated (no cursor)
  - GET /v2/users returns 200 items (v1 behavior)
  - Customers continue on v2, just without pagination
  - Debug issue separately

Re-enable:
  - Fix cursor hash function
  - Test on staging + 1% canary traffic
  - Re-enable feature flag (gradual rollout)
```

**Feature flags**: Each v2 endpoint has independent toggle
- `auth_v2_enabled`
- `profile_v2_enabled`
- `list_v2_enabled`
- `ratelimit_enabled`
- `pagination_enabled`

---

## 6. Testing Strategy

### 6.1 Contract Testing (Critical)

**Purpose**: Ensure v1 and v2 return equivalent data

**Scope**: 100% endpoint coverage

```python
# Example: Register endpoint contract test
def test_register_v1_v2_equivalence():
    # Register same user via v1 and v2
    user_v1 = post('/users/register', {
        "email": "test@example.com",
        "password": "secure123"
    })
    user_v2 = post('/v2/users/register', {
        "email": "test@example.com",
        "password": "secure123"
    })

    # Extract core data (ignore metadata wrapper)
    data_v1 = user_v1['data'] if 'data' in user_v1 else user_v1
    data_v2 = user_v2['data']

    # Validate: same user_id and token
    assert data_v1['user_id'] == data_v2['user_id']
    assert data_v1['token'] == data_v2['token']

    # Validate: auth works for both
    assert validate_token_v1(data_v1['token'])
    assert validate_token_v2(data_v2['token'])
```

**Test data**: 1000 user profiles (synthetic data set)

---

### 6.2 Load Testing

**Objective**: Ensure v2 handles production traffic without degradation

**Scenarios**:
```
Baseline (v1 current):
  - 1000 RPS sustained
  - 100 RPS burst (authentication endpoints)
  - 95th percentile latency: 150ms
  - Error rate: < 0.1%

v2 target:
  - 1000 RPS sustained (same as v1)
  - 100 RPS burst with rate limiting (5% rejection expected)
  - 95th percentile latency: ≤ 160ms (v1 + 10ms headroom)
  - Error rate: < 0.1%
```

**Tool**: Apache JMeter or Locust (prefer Locust for realism)

**Load test schedule**:
- Phase 1: 500 RPS baseline
- Phase 2: 1000 RPS + rate limiting edge cases (concurrent users hitting limits)
- Phase 3: 2000 RPS (3x peak, stress test)

**Success criteria**:
- ✅ No connection pool exhaustion
- ✅ No OOM errors
- ✅ Latency degradation < 10%
- ✅ Rate limiting accurate (no false positives)

---

### 6.3 Failure Mode Testing

**Objective**: Validate runbook procedures work

**Scenarios**:
```
Scenario 1: Rate limiting Redis failure
  1. Stop Redis
  2. Send v2 request
  3. Expected: 503 Service Unavailable
  4. Check: error logged, metric incremented
  5. Traffic shift to v1: succeeds

Scenario 2: Database connection pool exhaustion
  1. Open 95+ connections to pool (80% capacity)
  2. Send normal v2 request
  3. Expected: 503 Service Unavailable
  4. Check: alert fires, on-call notified
  5. Autoscale connection pool: increases limit

Scenario 3: Token validation divergence
  1. Inject old token format to v2
  2. Expected: 401 Unauthorized
  3. Compare with v1 behavior (should match)
  4. If divergent: feature flag off, investigate
```

---

## 7. Monitoring & Observability

### 7.1 Key Metrics

**Health Metrics** (dashboard refresh: 10s):

| Metric | Type | Alert Threshold | Action |
|--------|------|-----------------|--------|
| v2_error_rate | Gauge | > 1% for 2 min | Page on-call |
| v2_latency_p99 | Histogram | > 160ms for 5 min | Investigate (may not rollback immediately) |
| ratelimit_rejection_rate | Counter | > 0.1% for 1 min | Review rate limit tuning |
| redis_latency_p99 | Gauge | > 250ms for 1 min | Check Redis health, possible failover |
| db_pool_active_conn | Gauge | > 90% of max | Scale pool, page on-call if degraded |
| token_validation_divergence | Counter | > 0 | Immediate investigation, possible rollback |
| pagination_cursor_errors | Counter | > 0.01% | Feature flag off, investigate |

### 7.2 Logging Strategy

**Structured logging** (JSON format):

```json
{
  "timestamp": "2026-03-17T23:45:00Z",
  "service": "user-management-api",
  "version": "v2",
  "request_id": "req_12345abcde",
  "endpoint": "POST /v2/users/register",
  "status_code": 201,
  "latency_ms": 45,
  "user_id": "usr_xyz789",
  "rate_limit_bucket": "email:test@example.com",
  "rate_limit_remaining": 99,
  "error": null
}
```

**Log retention**:
- Error logs: 30 days (CloudWatch/ELK)
- Access logs: 7 days (S3 archive after 7 days)
- Audit logs (auth): 90 days (compliance)

### 7.3 Dashboard

**Real-time monitoring** (Grafana):

```
Row 1: Traffic Distribution
  - v1 traffic %
  - v2 traffic %
  - Traffic shift timeline

Row 2: Error Rates
  - v1 error rate (baseline for comparison)
  - v2 error rate (by endpoint)
  - Error breakdown (auth, profile, list)

Row 3: Latency
  - v1 p50, p95, p99
  - v2 p50, p95, p99
  - Latency delta (v2 - v1)

Row 4: Rate Limiting
  - Rate limit hits/rejections per minute
  - Redis latency (p50, p99)
  - Bucket utilization (top 10 users)

Row 5: Database
  - Connection pool utilization %
  - Active connections over time
  - Query latency (slow query detection)

Row 6: Incidents
  - Rollback history (timestamps)
  - Feature flags state
  - On-call alert count
```

---

## 8. Backward Compatibility Details

### 8.1 Request Handling

**v1 client sends v1 request**:
```
POST /users/register
Content-Type: application/json

{
  "email": "user@example.com",
  "password": "secure123"
}

Response:
{
  "user_id": "usr_abc123",
  "token": "tok_xyz789"
}
```

**v2 client sends v2 request**:
```
POST /v2/users/register
Accept: application/vnd.api+json;version=2

{
  "email": "user@example.com",
  "password": "secure123"
}

Response:
{
  "data": {
    "user_id": "usr_abc123",
    "token": "tok_xyz789"
  },
  "meta": {
    "created_at": "2026-03-17T23:45:00Z"
  }
}
```

**Mixed client** (unclear version):
```
POST /users/register (no /v2 prefix, no version header)

→ Server returns v1 format (default behavior)
→ Client may be any version, but gets compatible response
```

### 8.2 Database Schema Evolution

**Current schema** (v1):
```sql
CREATE TABLE users (
  id VARCHAR(20) PRIMARY KEY,
  email VARCHAR(255) UNIQUE NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  name VARCHAR(255),
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
```

**Schema after migration** (supports v1 and v2):
```sql
ALTER TABLE users
  ADD COLUMN created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    ON UPDATE CURRENT_TIMESTAMP;

-- No breaking changes: existing code works unchanged
-- v2 code accesses new columns
```

**Rollback** (if needed):
```sql
-- Safe to drop if v2 not used
ALTER TABLE users DROP COLUMN created_at;
ALTER TABLE users DROP COLUMN updated_at;
```

---

## 9. Communication Plan

### 9.1 Internal Communication

**Week 1**:
- Team standup: introduce v2 rollout plan
- Share runbooks with on-call team (on-call handbook)
- Schedule monitoring dashboard setup

**Week 4** (pre-canary):
- Ops review: confirm rollback procedures, test runbook
- SDK team: prepare v2 migration guide
- Support team: prepare for customer questions

**Week 5-12** (during migration):
- Daily metrics review (standup)
- Weekly incident review (if any)
- Bi-weekly traffic tier decision (advance or hold)

### 9.2 Customer Communication

**Timeline**:

| Phase | Message | Channel |
|-------|---------|---------|
| Week 4 | "v2 available in beta" | Email + Blog |
| Week 7 | "v2 recommended for new integrations" | Email + Docs |
| Week 9 | "v1 sunset on Week 26" | Email + In-app banner |
| Week 15 | "6 weeks until v1 retirement" | Email |
| Week 20 | "Immediate migration needed" | Support + Email |
| Week 26 | "v1 retired" | Email + Support |

**SDK/Library Considerations**:
- Coordinate with third-party SDK maintainers (early warning)
- Provide v2 implementation examples
- Host migration office hours (2x per week)

---

## 10. Success Criteria & Rollback Triggers

### 10.1 Advancement Criteria

**Before advancing traffic tier**:
- ✅ v2 error rate ≤ v1 error rate for 24 hours
- ✅ v2 latency p99 ≤ v1 + 10ms for 24 hours
- ✅ Zero data corruption or loss
- ✅ Zero authentication divergence
- ✅ Rate limiting accuracy > 99.9%
- ✅ No critical bugs filed
- ✅ Runbook tested and working

**Weekly traffic decision**:
```
Monday 9 AM (PST) meeting:
  - Review weekend/week metrics
  - Check for issues vs. baselines
  - Vote: advance, hold, or rollback
  - (Hold if: any major issue, latency increase, or team concern)
```

### 10.2 Rollback Triggers

**Immediate rollback** (< 2 min):
- v2 error_rate > 2%
- Authentication divergence detected (token mismatch)
- Data corruption observed
- Redis unavailable > 1 min
- Database connection pool exhaustion

**Gradual rollback** (< 10 min):
- v2 latency p99 > v1 + 50ms (performance degradation)
- Pagination cursor corruption (feature flag off)
- Rate limiting causing > 5% false rejections

**Manual rollback** (decision at weekly meeting):
- Customer complaints > 5
- Runbook test failures
- Team consensus concern

---

## 11. Post-Migration Cleanup (Week 13+)

### 11.1 Code Cleanup (Week 13-20)

**Deprecation markers**:
```typescript
/**
 * @deprecated Use POST /v2/users/register instead
 * Scheduled for removal: 2026-09-17
 */
export function registerUserV1(email: string, password: string) {
  // ...
}
```

**Remove v1-specific code**:
- v1 response shape converter (no longer needed)
- v1-only validation rules (if any)
- v1-only error handling
- v1 SDK examples (replace with v2)

### 11.2 Database Cleanup (Post-Week 26)

**Safe cleanup** (after v1 officially retired):
```sql
-- Verify no code still writes to old columns
-- Verify all clients using v2
-- Then: drop backward compatibility layer

ALTER TABLE users DROP COLUMN v1_legacy_field;
```

### 11.3 Documentation Update

- Remove v1 from official API docs (keep in archive)
- Update SDK examples to v2
- Archive v1 deprecation notice (keep 12 months)
- Update CHANGELOG with migration details

---

## 12. Appendix: Runbooks

### Runbook 1: v2 Error Rate Spike

**Trigger**: v2_error_rate > 1% for 2 minutes

**Steps**:
```
1. Check alert details:
   - Which endpoint(s)? (auth, profile, list)
   - Error codes? (401, 500, 503)
   - Affected users? (single user or all)

2. Compare v1 baseline:
   - Is v1 error rate also elevated? (shared issue)
   - Or only v2? (v2-specific bug)

3. Decision:
   - If v1 also high: infrastructure issue (not rollback)
   - If only v2 > 2%: ROLLBACK immediately (step 5)
   - If v2 0.5% - 2%: wait 5 min, if not improving → rollback

4. Triage (if no rollback):
   - Check logs for error patterns
   - Check recent deployments (any code changes?)
   - Check database (connections, slow queries)
   - Check Redis (rate limiting failures)

5. Rollback procedure:
   $ kubectl set env deployment/api-server API_V2_ENABLED=false
   (wait 30s)
   $ kubectl get pods -l app=api (verify traffic routing)
   $ alert PagerDuty: close critical, open incident
```

---

### Runbook 2: Rate Limiting False Positives

**Trigger**: Legitimate customer reports "rate limited" despite low traffic

**Steps**:
```
1. Check dashboard: ratelimit_rejection_rate
   - If > 0.01%: investigate further

2. Identify user:
   - Get customer's user_id
   - Query: SELECT * FROM rate_limit_events
     WHERE user_id = ? ORDER BY timestamp DESC LIMIT 100

3. Analyze pattern:
   - Is user hitting rate limit legitimately? (bots, bulk ops)
   - Or is limit too low for normal usage?
   - Check: per-minute request count

4. Adjust rate limits:
   - If threshold too low: increase by 25%
   - If edge case: whitelist user_id (temporary)
   - If distributed: increase for all users

5. Monitor after adjustment:
   - Rejection rate should drop within 5 min
   - No performance impact expected
```

---

### Runbook 3: Rollback Checklist

**Pre-Rollback**:
- [ ] Confirm incident (not false alarm)
- [ ] Check v1 health (target: run on v1 only)
- [ ] Notify on-call manager + team lead

**Rollback Execution**:
- [ ] kubectl set env API_V2_ENABLED=false (< 30s)
- [ ] Verify traffic shifted (check metrics)
- [ ] Verify v1 error rate normal (< 0.2%)
- [ ] Verify customers report resolution

**Post-Rollback**:
- [ ] Start incident timeline
- [ ] Schedule incident review (within 24 hours)
- [ ] Document root cause hypothesis
- [ ] Plan fix + re-deployment

**Communication**:
- [ ] Slack #incidents: "Rollback completed"
- [ ] PagerDuty incident: "Rolled back to v1"
- [ ] Customer-facing: status page (if applicable)

---

## 13. Appendix: Feature Flags

**Rate limiting enabled/disabled**:
```
ratelimit_enabled: true
ratelimit_per_user_auth_limit: 100
ratelimit_per_user_general_limit: 1000
ratelimit_per_ip_global_limit: 500
ratelimit_redis_failover_timeout: 10s
```

**Pagination enabled/disabled**:
```
pagination_enabled: true
pagination_cursor_ttl_minutes: 30
pagination_default_page_size: 20
pagination_max_page_size: 100
```

**Error response format**:
```
enhanced_errors_v2: true
include_request_id_in_response: true
include_timestamp_in_error: true
```

**Feature availability by traffic tier**:
```
tier_5%:  ratelimit_enabled=true, pagination_enabled=true
tier_25%: ratelimit_enabled=true, pagination_enabled=true
tier_50%: ratelimit_enabled=true, pagination_enabled=true
tier_100%: ratelimit_enabled=true, pagination_enabled=true
```

---

## 14. Success Metrics (Final State)

**After 3-month migration**:
- ✅ 99%+ traffic on v2
- ✅ v2 feature adoption: pagination used in 30%+ of list requests
- ✅ Error handling: v2 enhanced errors reduce support tickets by 20%
- ✅ Rate limiting: 0% false positives, < 5% actual rejections of bot traffic
- ✅ Zero production incidents caused by migration
- ✅ Zero data loss or corruption
- ✅ v1 sunset plan in place (6-month timeline)
- ✅ Team confidence high (runbooks validated, monitoring trusted)

---

## 15. Appendix: Cost Analysis

**Additional Infrastructure**:
- Redis instance for rate limiting: $150/month
- Monitoring & dashboards: already budgeted
- Development time: 200 hours (Phases 1-4)
- Operations time: 80 hours (monitoring, runbooks, incidents)

**Savings post-migration**:
- Reduced support tickets: ~20 hours/month
- Simplified maintenance: v1 + v2 share business logic
- Better rate limiting: reduces abuse/bot traffic

**ROI**: Breakeven by Week 16 (16 weeks to recoup costs through support reduction + abuse prevention)

---

## 16. Decision Log

| Date | Decision | Rationale | Owner |
|------|----------|-----------|-------|
| 2026-03-17 | Dual-API strategy (v1 + v2 coexist) | Minimizes customer disruption, allows gradual migration | API Lead |
| 2026-03-17 | Cursor-based pagination (not offset) | Prevents TOCTOU issues, more scalable | API Lead |
| 2026-03-17 | Redis-backed rate limiting | Distributed, high-performance, industry standard | Infra Lead |
| 2026-03-17 | 3-month migration window (12 weeks) | Balances speed with stability, matches customer SLA | Product Lead |
| TBD | Feature flag strategy | Per-endpoint control, independent disable | API Lead |

---

## 17. Contacts & Escalation

**On-Call Rotation**: api-oncall@company.com
**Incident Manager**: incident-manager@company.com
**Product Lead**: product-lead@company.com
**Infrastructure Lead**: infra-lead@company.com

**PagerDuty Service**: `user-management-api`
**Slack Channel**: `#api-migration-v2`
**Issue Tracker**: GitHub repo `migration/v1-to-v2`
