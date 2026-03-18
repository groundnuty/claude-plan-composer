# Plan: User Management REST API v1 → v2 Migration with Risk Mitigation

**Project**: REST API Migration (v1 → v2)
**Service**: User Management (registration, authentication, profile)
**Timeline**: 3-month transition with backward compatibility
**Focus**: Risk mitigation, failure modes, rollback strategy, observability
**Date**: 2026-03-18

---

## Executive Summary

This plan details a phased migration from User Management API v1 to v2, introducing pagination, rate limiting, and improved error responses while maintaining full backward compatibility. The approach prioritizes operational safety through canary deployments, comprehensive monitoring, and documented rollback procedures for each risk scenario.

**Key Constraints**: 3-month window, zero-downtime, backward compatible, production stability

---

## 1. Goals & Success Criteria

### Primary Goals
- Deploy v2 API alongside v1 with full backward compatibility
- Enable pagination for list endpoints (fix N+1 queries, improve performance)
- Implement rate limiting (prevent abuse, improve SLA predictability)
- Standardize error responses (reduce client integration issues)
- Complete migration with zero service outages

### Success Metrics
- v1 & v2 serving traffic simultaneously for 12+ weeks
- ≥95% client migration to v2 by week 12
- Error response standardization reduces support tickets by ≥30%
- Rate limiting prevents ≥99% of abuse traffic without impacting legitimate clients
- All rollback procedures tested and documented
- RTO ≤ 15 minutes for any critical failure mode

### Non-Goals
- Breaking changes to v1 (must maintain backward compatibility)
- Schema redesign (only add fields, wrap responses)
- Database migration (use existing schema)
- Authentication protocol overhaul (extend existing, don't replace)

---

## 2. Architecture & Design

### 2.1 API Design Changes

#### v1 Endpoints (Maintained)
```
POST   /api/v1/auth/register          → 200 {user}
POST   /api/v1/auth/login             → 200 {token, user}
GET    /api/v1/users/:id              → 200 {user}
GET    /api/v1/users                  → 200 [users] (unbounded)
PUT    /api/v1/users/:id              → 200 {user}
DELETE /api/v1/users/:id              → 204
```

#### v2 Endpoints (New)
```
POST   /api/v2/auth/register          → 201 {data: {user}}
POST   /api/v2/auth/login             → 200 {data: {token, user}}
GET    /api/v2/users/:id              → 200 {data: {user}}
GET    /api/v2/users                  → 200 {data: [users], pagination: {...}}
PUT    /api/v2/users/:id              → 200 {data: {user}}
DELETE /api/v2/users/:id              → 204
```

#### v2 Pagination Response
```json
{
  "data": [...items...],
  "pagination": {
    "total": 1000,
    "page": 1,
    "pageSize": 20,
    "hasMore": true,
    "nextPageToken": "cursor_xyz"
  }
}
```

#### v2 Standardized Error Response
```json
{
  "error": {
    "code": "RATE_LIMIT_EXCEEDED",
    "message": "Too many requests",
    "status": 429,
    "details": {
      "resetAt": "2026-03-18T12:05:00Z",
      "limit": 100,
      "window": "1m"
    },
    "requestId": "req_abc123"
  }
}
```

### 2.2 Rate Limiting Strategy

**Implementation Approach**: Redis-backed token bucket (sliding window)

| Tier | Requests/Min | Requests/Hour | Burst |
|------|-------------|---------------|-------|
| Anonymous | 10 | 100 | 2 |
| Authenticated | 100 | 5000 | 20 |
| Premium | 1000 | 50000 | 100 |

**Headers**:
```
X-RateLimit-Limit: 100
X-RateLimit-Remaining: 87
X-RateLimit-Reset: 1647595200
Retry-After: 30 (on 429)
```

**Exemptions**: Internal services (IP whitelist), admin endpoints

### 2.3 Pagination Implementation

**Cursor-Based** (preferred over offset):
- Immune to insertion/deletion during pagination
- Fixed memory consumption regardless of dataset size
- No row-number scanning

**Query Parameters**:
```
GET /api/v2/users?pageSize=20&pageToken=abc123&sortBy=created_at&order=asc
```

**Database Index Requirements**:
```sql
CREATE INDEX idx_users_created_at ON users(created_at, id);
CREATE INDEX idx_users_email ON users(email);
```

### 2.4 Backward Compatibility Layer

**Router Logic**:
```
GET /api/users → Route to /api/v1/users (legacy default)
GET /api/v1/users → Native v1 handler
GET /api/v2/users → Native v2 handler (rate limiting applied)
```

**No Code Duplication**:
- Core business logic in `UserService` (shared)
- Response transformation in route handlers (`v1ResponseFormatter`, `v2ResponseFormatter`)
- Rate limiting middleware only on v2 routes

---

## 3. Implementation Plan

### Phase 1: Preparation & Testing (Weeks 1-3)

#### 1.1 Development
- [ ] Create v2 route handlers (controllers) in feature branch
- [ ] Implement Redis rate limiting module with tests
- [ ] Implement cursor-based pagination with tests
- [ ] Add response wrapper/formatter for v2
- [ ] Create comprehensive OpenAPI/Swagger specs for v2
- [ ] Add correlation ID (`X-Request-ID`) to all responses

#### 1.2 Testing
- [ ] Unit tests: rate limiter (edge cases, concurrency, clock skew)
- [ ] Unit tests: pagination cursor encoding/decoding
- [ ] Contract tests: v1 & v2 responses against schema
- [ ] Load testing: rate limiter under sustained 10k RPS
- [ ] Load testing: pagination with 100M+ records
- [ ] Chaos testing: Redis failure, clock skew, network partition

#### 1.3 Documentation
- [ ] Migration guide for clients (with curl/SDK examples)
- [ ] v2 API documentation (OpenAPI spec)
- [ ] Runbooks for oncall (failure modes, diagnostics)
- [ ] Rollback decision tree (when to trigger, who decides)

**Success Criteria**: All tests pass (100% coverage for rate limiter, pagination), load test passes 10k RPS for 30min, runbooks reviewed by ops

---

### Phase 2: Canary Deployment (Weeks 4-6)

#### 2.1 Infrastructure Preparation
- [ ] Deploy Redis cluster (rate limiting backend) with 99.99% uptime SLA
  - 3-node cluster, cross-AZ, automated failover
  - Monitoring: connection pool, latency (p50/p95/p99), eviction rate
- [ ] Configure log aggregation to capture v2 traffic separately
- [ ] Deploy metrics/tracing for v2 endpoints
- [ ] Set up dashboards: error rate, latency, rate limit hits, pagination performance

#### 2.2 Canary (5% of Internal Traffic)
**Week 4: Internal Canary**
- [ ] Deploy v2 code to production (feature flag gated)
- [ ] Route 5% of staging/internal traffic to v2 endpoints
- [ ] Monitor error rate (target: <0.1%), latency p99 (<500ms)
- [ ] Verify rate limiter doesn't false-positive on internal services
- [ ] Monitor Redis for memory leaks, connection issues

**Metrics to Track**:
- Error rate (v1 vs v2)
- Latency distributions (p50, p95, p99)
- Rate limit rejections (by IP, by user)
- Pagination cursor validity (decode errors)
- Database query performance (new indexes effective?)

**Rollback Trigger**: Error rate >2% on v2 vs v1, p99 latency >2x, Redis unavailable >1min

#### 2.3 Production Canary (5% of External Traffic)
**Week 5: 5% Production Traffic**
- [ ] Flip feature flag: 5% of authenticated users → v2
- [ ] Monitor for 48 hours (capture 2 full business cycles)
- [ ] Alert on: error rate spike, latency spike, rate limit false positives
- [ ] Collect client feedback (SDK support, error handling)

**Week 6: Increase to 25%**
- [ ] If metrics healthy, increase to 25% traffic
- [ ] Repeat monitoring for 24+ hours

**Success Criteria**: <0.1% error rate, no false-positive rate limits, <5% increase in p99 latency, zero customer complaints

---

### Phase 3: Gradual Rollout (Weeks 7-10)

#### 3.1 Progressive Ramp (Linear Increase)
```
Week 7:  25% (continue monitoring)
Week 8:  50% (target early adopters, monitor abuse patterns)
Week 9:  75% (most traffic)
Week 10: 90% (prepare for v1 deprecation)
```

**Customer Communication** (each week):
- Published status page updates
- Email to large customers (direct notification)
- Deprecation notice: "v1 support ends on June 18, 2026"

#### 3.2 Monitoring & Alerting
- [ ] Alert rules for v2-specific issues:
  - Error rate >1% (vs baseline v1)
  - Rate limit rejections >5% of requests
  - Redis latency >100ms
  - Pagination cursor errors >0.01%
- [ ] Daily incident report (error categories, customer impact)
- [ ] Weekly metrics review (performance trends, optimization opportunities)

#### 3.3 Optimization (Continuous)
- [ ] Monitor slow queries (identify pagination bottlenecks)
- [ ] Adjust rate limit tiers based on customer feedback
- [ ] Optimize Redis eviction policy (LRU vs LFU)
- [ ] Add caching layer for frequently-requested users (Redis SET, 5min TTL)

---

### Phase 4: Stabilization & v1 Deprecation (Weeks 11-12)

#### 4.1 Final Push to v2
- [ ] Target 95%+ traffic on v2 by week 12
- [ ] Identify remaining v1 clients, reach out directly
- [ ] Provide extended deprecation support for slow-moving clients

#### 4.2 v1 Deprecation Timeline
```
Week 12 (June 4):    v1 deprecated (support window starts)
Week 20 (July 30):   v1 read-only (writes disabled)
Week 24 (Aug 27):    v1 shutdown (if <1% traffic)
```

**Fallback**: If >5% traffic remains on v1 at week 20, extend support 4 more weeks

#### 4.3 Documentation Updates
- [ ] Archive v1 docs (permalink to docs.example.com/api/v1)
- [ ] Publish v2 as "current" API
- [ ] Publish migration blog post (lessons learned)
- [ ] Update SDK documentation across all languages

---

## 4. Backward Compatibility Guarantees

### 4.1 v1 Endpoints (No Changes)

**Promise**: v1 endpoints respond identically throughout 3-month window
- Same status codes (200, 201, 204, 400, 401, 403, 404, 500)
- Same response body format (no wrapped `data` field)
- Same authentication/authorization behavior
- Same rate limiting (if any)

**Implementation**: Frozen v1 handlers (no feature code), all new logic in v2

### 4.2 Client Compatibility Matrix

| Client | v1 Support | v2 Ready | Migration Notes |
|--------|-----------|----------|-----------------|
| Web (JS SDK) | ✓ Throughout | Ready (week 6) | Use pagination for lists |
| Mobile (iOS) | ✓ Throughout | Ready (week 8) | Backoff for 429 responses |
| Mobile (Android) | ✓ Throughout | Ready (week 8) | Backoff for 429 responses |
| Legacy CLI | ✓ Throughout | N/A | Manual curl migration |
| Internal Services | ✓ Throughout | Ready (week 4) | Canary → 100% |

### 4.3 Breaking Changes Prevention Checklist

- [ ] No v1 field removals or renames
- [ ] No v1 status code changes (200 stays 200, 201 stays 201)
- [ ] No v1 authentication mechanism changes
- [ ] No required new headers (existing headers sufficient)
- [ ] v1 response parsing doesn't break with v2 coexistence
- [ ] v1 error responses unchanged (no structured error object)

---

## 5. Risk Analysis & Failure Modes

### 5.1 Critical Failure Modes

#### F1: Redis Unavailability (Rate Limiting Backend)
**Probability**: Medium (0.1% per month SLA breach)
**Impact**: ALL v2 requests fail with 500 (rate limiting unavailable)
**Duration**: Until Redis recovers or failover completes
**Affected Users**: 100% of v2 traffic (growing percentage over time)

**Mitigation**:
- **Prevention**: 3-node Redis cluster with cross-AZ failover (99.99% uptime)
- **Detection**: p50 Redis latency >50ms alerts, unavailability alerts
- **Response**:
  1. Automatic failover to replica (30 sec)
  2. If not resolved in 2 min, disable rate limiting (allow all v2 requests)
  3. v1 traffic unaffected (no rate limiting dependency)
- **Rollback**: Flip feature flag: 100% → v1 (30 sec rollback)

**Runbook**:
```
1. Check Redis cluster status: `redis-cli cluster info`
2. If one node down: wait 30s for failover
3. If cluster down:
   - Set RATE_LIMIT_ENABLED=false (feature flag)
   - Page oncall
   - Estimate recovery time
   - If >5 min, trigger rollback
4. Re-enable rate limiting only after Redis healthy ≥5 min
```

---

#### F2: Pagination Cursor Decoding Failure
**Probability**: Low (0.01% of paginated requests)
**Impact**: Client receives 400 Bad Request; pagination broken for user
**Duration**: Single request (or until user manually removes `pageToken`)
**Root Causes**:
- Cursor corruption in transit (HTTP proxy, client caching)
- v2 deployment with changed cursor encoding scheme (backward incompatibility)
- Client clock skew (if cursor includes timestamp)

**Mitigation**:
- **Prevention**:
  - Cursor format: `base64(json({offset, checksum}))` with CRC32 validation
  - Cursor TTL: 30 min (expiring cursors alert user, not fail hard)
  - Immutable cursor structure (version in encoding)
- **Detection**: Error logs group by `cursor_decode_error` metric
- **Response**:
  1. Return 400 with clear error: `"Invalid page token. Please restart pagination."`
  2. Alert if error rate >0.1%
  3. Decode error category: checksum mismatch → cursor corruption
- **Rollback**: No rollback needed (v1 unaffected, single-request failure)

**Investigation**:
```
1. Check cursor decode errors: SELECT * FROM logs WHERE error = 'cursor_invalid'
2. Sample corrupted cursors (find pattern)
3. Check if v2 deployment changed encoding (review git diff)
4. Verify client caching headers (Cache-Control: no-cache for /users endpoint)
```

---

#### F3: Rate Limiter False Positives (Legitimate Clients Blocked)
**Probability**: Medium (0.5% chance per customer by week 8)
**Impact**: Legitimate users receive 429; business impact (SLA breach)
**Duration**: 1-60 min (depends on limit window, customer patience)
**Root Causes**:
- Rate limit tier too aggressive for customer's use case
- Shared IP (NAT, VPN): multiple users counted as one
- Burst traffic from batch jobs (legal, but exceeds burst limit)
- Clock skew between servers (token bucket desynchronizes)

**Mitigation**:
- **Prevention**:
  - Tier-based limits: allow customers to upgrade tier
  - IP exemption list for known batch jobs
  - Burst limit ≥2x mean request rate (empirically validated)
  - NTP sync on all servers (clock skew <1 sec)
  - Per-user rate limiting (not IP), if authenticated
- **Detection**:
  - 429 response rate by customer
  - Customer complaint ticket (P1 if customer ≥10% revenue)
  - Alert if 429 rate >2% of traffic
- **Response** (if customer complaint):
  1. Whitelist customer IP or increase tier (immediate, 2 min)
  2. Investigate root cause (batch job? shared IP?)
  3. Adjust limits based on customer profile
- **Rollback**: Disable rate limiting for problematic customer (feature flag per-customer)

**Runbook**:
```
1. Customer reports 429 errors
2. Look up their rate limit tier: SELECT tier FROM customers WHERE id = X
3. Check their 24h request count: SELECT COUNT(*) FROM requests WHERE customer_id = X AND timestamp > NOW() - 1d
4. If exceeds tier limit:
   - Option A: Upgrade tier (SLA violation, offer free upgrade)
   - Option B: Add to IP whitelist (temporary, max 7 days)
   - Option C: Reduce burst limit (engineering review required)
5. Email customer with explanation + new limit
```

---

#### F4: v1 Route Collision (Feature Flag Misconfiguration)
**Probability**: Very Low (0.01%, caught in testing)
**Impact**: v1 clients receive v2-wrapped responses or rate limiting applied
**Duration**: Until feature flag reset (minutes)
**Root Cause**: Feature flag logic inverted (100% → v2 instead of 5%)

**Mitigation**:
- **Prevention**:
  - Feature flag validation: `assert(trafficPercentage >= 0 && trafficPercentage <= 100)`
  - Gradual rollout (5%, 25%, 50%, 75%, 90%) prevents catastrophic mistakes
  - Feature flag changes logged and audited
- **Detection**: Immediate alert on v1 error rate spike (>2%)
- **Response**:
  1. Revert feature flag (set v2 traffic to 0%)
  2. Rollback production deployment if code bug (revert v2 code)
  3. Manual testing of v1 endpoints
  4. Increase v2 traffic gradually after debugging
- **Rollback**: 30 sec (feature flag revert)

---

#### F5: Database Connection Pool Exhaustion
**Probability**: Low (0.1% under load)
**Impact**: New requests timeout; cascading failures
**Duration**: 2-5 min (until circuit breaker kicks in)
**Root Causes**:
- Pagination + lack of prepared statements → N+1 queries
- Slow network latency to DB → connections held longer
- v2 pagination queries not optimized (missing indexes)

**Mitigation**:
- **Prevention**:
  - Connection pool size: max 100 (configurable)
  - Query timeout: 5 sec (abort long queries)
  - Prepared statements for all queries (prevent N+1)
  - Database indexes on pagination columns (created in phase 1)
  - Load testing validates connection pool efficiency
- **Detection**: Connection pool utilization >80%, query latency >1 sec
- **Response**:
  1. Check slow query log: identify offending query
  2. Scale horizontally (add API instances) if under load
  3. Disable v2 for specific users if query is per-user-scoped bug
  4. Full rollback if widespread bug
- **Rollback**: Set v2 traffic to 0%, wait 30 sec for connections to drain

**Diagnostics**:
```
1. Check connection pool: SELECT count(*) FROM pg_stat_activity WHERE state = 'active'
2. Identify slow queries: SELECT * FROM pg_stat_statements WHERE mean_time > 5000
3. Check indexes: EXPLAIN ANALYZE SELECT * FROM users LIMIT 1 OFFSET 1000000
4. Monitor query count: SELECT schemaname, COUNT(*) FROM pg_stat_statements GROUP BY 1
```

---

#### F6: Pagination Offset Too Large (Memory DoS)
**Probability**: Medium (0.5%, if cursor-based not enforced)
**Impact**: Single request consumes GB of memory; OOM kills process
**Duration**: 1-2 min (process restart)
**Root Cause**: Client sends `OFFSET 1000000000` (if using offset pagination instead of cursor)

**Mitigation**:
- **Prevention**: Use cursor-based pagination (no offset scanning)
- **Detection**: Query memory consumption anomaly
- **Response**:
  1. Return 400 Bad Request: `"Pagination limit exceeded. Use page tokens."`
  2. Rate limit user if repeated (potential DoS)
  3. No rollback needed (single request failure)

---

#### F7: Authentication Token Expiration Handling
**Probability**: Low (0.1%)
**Impact**: Authenticated endpoints return 401 (or 403 if stale token cached)
**Duration**: User re-authenticates (1-5 min)
**Root Cause**: Token format or validation logic changed in v2

**Mitigation**:
- **Prevention**:
  - Use same token validation in v1 and v2 (shared `validateToken()`)
  - No changes to token format (extend only, don't break)
- **Detection**: 401/403 rate by endpoint, alert if spike on v2
- **Response**: No rollback needed (user-specific issue, not systemic)

---

### 5.2 Medium Severity Failures

#### F8: Monitoring/Observability Gap
**Symptom**: Latency degradation on v2 not detected for 30+ min
**Impact**: Silent SLA breach
**Mitigation**:
- Deploy comprehensive dashboards before phase 2
- Set alert thresholds: p99 latency >500ms, error rate >1%
- Daily metrics review + weekly incident retrospectives

---

#### F9: Client SDK Incompatibility
**Symptom**: Popular client library doesn't handle v2 response format
**Impact**: Downstream services fail
**Mitigation**:
- Contract tests in phase 1 (validate response schema)
- SDK release notes published before v2 canary (week 4)
- Backward compatibility wrapper (if simple)

---

### 5.3 Failure Mode Summary Table

| Failure | Probability | Impact | Detection | RTO | Mitigation Priority |
|---------|-------------|--------|-----------|-----|-------------------|
| F1: Redis Down | Medium | Severe (100% v2 fail) | <1 min | 15 min | **CRITICAL** |
| F2: Cursor Decode | Low | Low (single user) | <1 min | Immediate | High |
| F3: Rate Limit False Pos | Medium | Medium (customer SLA) | <5 min | 2 min | **CRITICAL** |
| F4: Feature Flag Bug | Very Low | Severe (v1 impacted) | <1 min | 1 min | **CRITICAL** |
| F5: DB Pool Exhaustion | Low | Severe (cascade) | <1 min | 5 min | **CRITICAL** |
| F6: Pagination DoS | Medium | High (process OOM) | <1 min | 2 min | High |
| F7: Auth Token Issue | Low | Low (user re-auth) | <5 min | Immediate | Medium |
| F8: Monitoring Gap | Low | Medium (silent breach) | Detected later | 30+ min | High |
| F9: Client SDK Break | Medium | High (cascading) | <5 min | 10 min | High |

---

## 6. Rollback Strategy

### 6.1 Rollback Decision Tree

```
INCIDENT TRIGGERED
  ↓
Has error rate / latency spike across v2 endpoints?
  ├─ YES → Is Redis the root cause?
  │   ├─ YES → Wait for Redis failover (2 min), then disable rate limiting
  │   └─ NO → Is it a code bug (not infrastructure)?
  │       ├─ YES → Rollback v2 deployment (revert git commit)
  │       └─ NO → Investigate further (don't rollback yet)
  └─ NO → Is it a single-endpoint issue?
      ├─ YES → Feature flag disable that endpoint only (v2 users → v1)
      └─ NO → Investigate (likely not rollback candidate)

ROLLBACK DECISION MADE (oncall + SRE lead approval required)
  ↓
EXECUTE ROLLBACK
  ├─ Option A: Feature flag revert (safest, <1 min)
  ├─ Option B: Code deployment revert (2-5 min)
  └─ Option C: Full infrastructure rollback (10-15 min)
```

### 6.2 Rollback Procedures

#### Procedure A: Feature Flag Revert (Fastest)
**Use Case**: Rate limiting bug, data formatting issue, cursor bug
**Time**: 30 seconds
**Steps**:
```bash
# 1. Set v2 traffic to 0%
curl -X PATCH https://config-api.internal/feature-flags/v2-users-migration \
  -d '{"trafficPercentage": 0}'

# 2. Monitor v1 traffic returning to baseline
watch 'curl https://metrics.internal/v1-traffic-rate | jq .requests_per_sec'

# 3. Verify no cascading errors
curl https://metrics.internal/v1-errors | jq '.rate'  # should be <0.1%

# 4. Notify team + on-call
echo "ROLLBACK: v2 → v1" | slack #incidents
```

**Success Criteria**: v1 traffic 95%+, error rate <0.1%, customer impact <5 min

---

#### Procedure B: Code Deployment Revert
**Use Case**: Buggy v2 code (not resolvable by feature flag)
**Time**: 2-5 minutes
**Steps**:
```bash
# 0. Alert oncall + SRE lead
slack "CRITICAL: Initiating code rollback for v2. ETA 5 min"

# 1. Set v2 traffic to 0% (feature flag, immediate)
curl -X PATCH https://config-api.internal/feature-flags/v2-users-migration \
  -d '{"trafficPercentage": 0}'

# 2. Revert git commit
git revert -n <commit-hash>  # stage revert
git commit -m "ROLLBACK: v2 migration - critical bug"
git push origin main

# 3. Wait for CI to pass (30 sec)
# 4. Trigger production deployment
make -f deploy.mk deploy-api ENV=prod

# 5. Monitor deployment
kubectl rollout status deployment/user-api -n prod --timeout=5m

# 6. Verify v1 operational
curl -X GET https://api.example.com/api/v1/users/me \
  -H "Authorization: Bearer $TOKEN"  # should 200

# 7. Post-incident: review code, run load tests, re-deploy v2 (fixed)
```

**Conditions**:
- Only if feature flag can't disable the issue
- Only if revert is < 15 min to restore service
- Requires SRE + engineer approval

---

#### Procedure C: Full Infrastructure Rollback
**Use Case**: Cascading failures, database corruption, Redis cluster down
**Time**: 10-15 minutes
**Steps**:
```bash
# This is nuclear option; used only if A + B insufficient

# 1. Page incident commander + SRE lead
echo "CRITICAL: Full infrastructure rollback initiated" | slack #incidents

# 2. Roll back entire API deployment (revert to last known good tag)
git checkout tags/v2-stable-backup-20260318
make -f deploy.mk deploy-api ENV=prod

# 3. Verify v1 fully operational
kubectl rollout status deployment/user-api -n prod

# 4. Drain v2 request queues (graceful shutdown)
kubectl scale deployment user-api-v2 --replicas=0

# 5. Manual database verification (if data corruption suspected)
SELECT COUNT(*) FROM users WHERE updated_at > NOW() - 10minutes
  → Verify row counts match expectations

# 6. Restore from backup if data corruption confirmed
  → Follow disaster recovery runbook (separate document)

# 7. Post-incident: root cause analysis, fix, re-deploy
```

**Preconditions**:
- Database consistency verified (automated checks every 5 min)
- Backup confirmed recent (< 1 hour) and tested
- Incident commander approval (VP Eng + CTO for data restoration)

---

### 6.3 Rollback Decision Authority

| Scenario | Time to Decide | Who Decides | Approval Required |
|----------|---|---|---|
| Feature flag disable | <2 min | On-call engineer | None (execute immediately) |
| Code revert | <5 min | On-call eng + SRE lead | SRE lead approval |
| Infrastructure rollback | <10 min | SRE lead | VP Eng + oncall |
| Data restoration | <30 min | Incident commander | CTO + VP Eng + data lead |

---

### 6.4 Testing Rollback Procedures

**Quarterly Rollback Drills** (mandatory):
- [ ] Feature flag revert drill (every 2 weeks in staging)
- [ ] Code revert drill (every month in staging + prod staging env)
- [ ] Infrastructure rollback drill (every quarter, prod-like environment)

**Runbook Validation**:
- [ ] Procedures tested and timed (must complete in estimated RTO)
- [ ] Runbooks reviewed by SRE + oncall rotation
- [ ] Runbooks updated if procedures change

---

## 7. Monitoring & Observability

### 7.1 Key Metrics (by endpoint)

#### Registration Endpoint
```
POST /api/v{1,2}/auth/register

Metrics:
  - requests_total (gauge, by version)
  - requests_by_status (200, 400, 500)
  - registration_latency_ms (p50, p95, p99)
  - registration_failures_by_reason (email_duplicate, invalid_password, db_error)
  - user_creation_time_ms (how long DB insert takes)

Alerts:
  - Error rate >2%
  - Latency p99 >500ms
  - Status 500 errors >0.1%
```

#### Authentication Endpoint
```
POST /api/v{1,2}/auth/login

Metrics:
  - login_attempts_total
  - login_success_rate (by version)
  - login_latency_ms (p50, p95, p99)
  - invalid_credentials_count (brute force detection)
  - token_generation_time_ms

Alerts:
  - Success rate <95%
  - Failed logins from single IP >100/min (brute force)
```

#### Profile Endpoints
```
GET /api/v{1,2}/users/:id
GET /api/v{1,2}/users
PUT /api/v{1,2}/users/:id
DELETE /api/v{1,2}/users/:id

Metrics (v2-specific):
  - pagination_requests_count
  - cursor_decode_errors
  - rate_limit_hits_by_tier (anonymous, authenticated, premium)
  - rate_limit_false_positives (429 response to good users)
  - query_result_count_distribution (detect N+1)
  - database_query_time_ms (by query type)

Alerts:
  - Cursor decode errors >0.01%
  - Rate limit hits >5% (investigate configuration)
  - Query time >500ms (missing index?)
```

### 7.2 Dashboard Configuration

**Dashboard 1: v1 vs v2 Health**
```
Panels:
  - Request volume (stacked area: v1 blue, v2 green)
  - Error rate comparison (v1 vs v2 line chart)
  - Latency p99 comparison (v1 vs v2)
  - Status code distribution (v1 vs v2 pie chart)
  - Traffic percentage (v1 vs v2 gauge)

Refresh: 10 sec
Retention: 7 days
```

**Dashboard 2: v2 Detailed Health**
```
Panels:
  - Request volume by endpoint (/users, /users/:id, /auth/register, etc.)
  - Rate limit metrics (hits/min by tier, false positives)
  - Pagination metrics (cursor errors, result set sizes)
  - Database performance (query time by type, index hit rates)
  - Redis performance (latency, connection count, eviction rate)
  - Error breakdown by type (500, 400, 429 reasons)

Refresh: 10 sec
Retention: 30 days
```

**Dashboard 3: Dependency Health (Oncall View)**
```
Panels:
  - Redis cluster status (nodes up, latency, memory)
  - Database health (connection pool, active queries, replication lag)
  - Feature flag status (v2 traffic %, last change)
  - Deployment status (rolling updates, recent deployments)
  - Recent alerts (firing, resolved, silenced)

Refresh: 5 sec
Retention: 7 days
Alerts: PagerDuty integration
```

### 7.3 Alerting Rules

```yaml
# Critical alerts (page oncall immediately)
- name: v2_error_rate_spike
  condition: rate(v2_errors_total[5m]) / rate(v2_requests_total[5m]) > 0.02
  duration: 1m
  severity: critical

- name: redis_unavailable
  condition: redis_up == 0
  duration: 30s
  severity: critical

- name: database_connection_pool_exhausted
  condition: pg_connections_active / pg_connections_max > 0.9
  duration: 2m
  severity: critical

# High priority alerts (page oncall within 5 min)
- name: v2_rate_limit_false_positives
  condition: rate(v2_rate_limit_429[5m]) > 0.05 * rate(v2_requests_total[5m])
  duration: 5m
  severity: high

- name: cursor_decode_failures
  condition: rate(v2_cursor_decode_errors[5m]) > 0.0001 * rate(v2_requests_total[5m])
  duration: 5m
  severity: high

- name: pagination_latency_high
  condition: histogram_quantile(0.99, v2_pagination_latency_ms) > 1000
  duration: 5m
  severity: high

# Medium priority alerts (email oncall, no page)
- name: slow_queries_detected
  condition: rate(slow_queries[5m]) > 1
  duration: 10m
  severity: medium

- name: v1_error_rate_abnormal
  condition: rate(v1_errors_total[5m]) / rate(v1_requests_total[5m]) > 0.001
  duration: 5m
  severity: medium
```

### 7.4 Logging & Tracing

**Structured Logging** (JSON, all v2 requests):
```json
{
  "timestamp": "2026-03-18T12:00:00.000Z",
  "request_id": "req_abc123xyz",
  "version": "v2",
  "method": "GET",
  "path": "/api/v2/users",
  "query_params": {"pageSize": 20, "pageToken": "..."},
  "user_id": "user_123",
  "ip_address": "192.168.1.1",
  "user_tier": "authenticated",
  "rate_limit_remaining": 87,
  "status_code": 200,
  "latency_ms": 123,
  "db_query_time_ms": 45,
  "cursor_generated": "...",
  "error": null,
  "request_id": "req_abc123xyz"
}
```

**Log Aggregation**:
- Forward all v2 logs to Datadog/Splunk
- Separate index for v2 (`logs.api.v2`)
- Retention: 30 days (v2-specific), 7 days (sample of v1 for comparison)
- Searchable fields: request_id, user_id, endpoint, status_code, latency_ms

**Distributed Tracing** (OpenTelemetry):
- Trace every v2 request end-to-end
- Capture: auth validation, business logic, database queries, rate limit check
- Export to Jaeger/DataDog
- Sample rate: 10% in canary, 1% in production (post-week 8)
- Trace retention: 7 days

---

## 8. Testing Strategy

### 8.1 Unit Testing

**Rate Limiter Tests** (100% coverage):
```
- Token bucket increment/decrement
- Rate limit tier enforcement
- Concurrent request handling (thread-safety)
- Clock skew tolerance (±10 sec)
- Whitelist bypass
- Reset time correctness
```

**Pagination Tests** (100% coverage):
```
- Cursor encoding/decoding
- Cursor checksum validation
- Cursor expiration (30 min)
- Boundary conditions (first page, last page, empty results)
- Sort order (asc/desc)
- Large result sets (10M+ records)
```

**Error Response Tests**:
```
- Error code consistency (RATE_LIMIT_EXCEEDED, INVALID_TOKEN, etc.)
- Error message clarity
- requestId present + unique
- Status code correctness
```

### 8.2 Integration Testing

**Contract Tests** (v1 vs v2 responses):
```
- /auth/register: response shape, status code, token format
- /auth/login: same as above
- /users/:id: response shape, fields present
- /users: v1 returns array, v2 returns {data, pagination}
- Error responses: v1 format vs v2 format
```

**Database Tests**:
```
- Pagination doesn't skip rows (insert during pagination)
- Cursor validity after database updates
- Index effectiveness (query plan uses index)
- Connection pool doesn't leak
```

### 8.3 Load Testing

**Scenario 1: Sustained Load** (10k RPS, 30 min)
```
- 7k RPS v1 (unchanged), 3k RPS v2
- Assert: error rate <0.1%, p99 latency <500ms, no crashes
- Monitor: CPU 60-80%, memory stable, connections <100
```

**Scenario 2: Rate Limiting Under Load** (100k RPS burst, 1 min)
```
- Flood with 100k simultaneous requests
- Assert: 95% return 429 (rate limited), 5% pass through
- Verify: legitimate traffic (whitelist) not affected
- Verify: Redis doesn't crash, recovery <30 sec
```

**Scenario 3: Pagination Heavy** (10k RPS, 100% pagination requests, 100M record dataset)
```
- Cursor generation latency <10ms, decoding <5ms
- Assert: no N+1 queries, no connection pool exhaustion
- Verify: indexes effective (query plan shows index scan)
```

**Scenario 4: Chaos Testing**
```
- Redis connection loss (mid-request) → graceful 500, auto-recover
- Database connection timeout → 503 Service Unavailable
- Clock skew (±1 hour) → rate limiting still works
- Network latency to Redis (100ms → 1s) → circuit breaker kicks in
```

### 8.4 Staging Validation (Pre-Canary)

**Checklist** (must pass 100% before week 4 canary):
- [ ] All unit tests passing (100% coverage for critical modules)
- [ ] All integration tests passing
- [ ] Load test: 10k RPS sustained, <0.1% error rate
- [ ] Load test: pagination with 100M records, p99 <500ms
- [ ] Chaos test: Redis down, system recovers <2 min
- [ ] Rate limiting false positive rate <0.1%
- [ ] v1 endpoints unchanged (contract test passing)
- [ ] Documentation complete + reviewed
- [ ] Rollback procedures tested + timed (<5 min)
- [ ] Monitoring + alerting configured + tested
- [ ] Runbooks reviewed by SRE + oncall rotation

---

## 9. Communication Plan

### 9.1 Internal Communication (Team)

**Weekly Updates** (Monday 10am):
- Progress toward migration milestones
- Metrics snapshot (traffic %, error rate)
- Blockers + decisions needed
- Next week's focus

**Incident Communication**:
- Slack #incidents channel for real-time updates
- P1 incident = page all oncall + SRE lead
- Post-incident writeup within 24 hours

### 9.2 External Communication (Customers)

**Pre-Announcement** (Week 1):
- Blog post: "Introducing User Management API v2"
- Highlight features: pagination, rate limiting, better errors
- FAQ: "Will v1 stop working?" → "No, full backward compatibility for 3 months"

**Weekly Status** (Every Tuesday):
- Status page: "v2 rollout 5% → 25% → 50%..."
- No alert fatigue (only update major milestones)

**Deprecation Notice** (Week 12):
- Email all active v1 users: "v1 supported until June 18, 2026"
- Link to migration guide
- Direct support for large customers

**Migration Milestone** (Week 20):
- v1 read-only announcement (writes disabled)
- Email: "v1 shutdown in 4 weeks, migrate now"

**Final Shutdown** (Week 24):
- v1 endpoint returns 410 Gone (with redirect to v2)
- Blog post: "Sunsetting API v1"
- Archive v1 docs

### 9.3 Customer Tier Communication

| Tier | Announcement | Escalation | Special Handling |
|------|---|---|---|
| Large (>1M req/day) | Direct email | Account manager | Early access to v2 (week 3) |
| Medium (100k-1M) | Email + in-app | Support team | Dedicated migration support |
| Small (<100k) | Status page + email | None | Self-service migration guide |
| Inactive (no req) | Email only | None | No follow-up needed |

---

## 10. Success Criteria & Acceptance

### 10.1 Phase Gates

**Phase 1 Complete** (Week 3):
- ✅ v2 code complete + all tests passing
- ✅ Load tests pass (10k RPS, <0.1% error, <500ms p99)
- ✅ Rollback procedures tested + documented
- ✅ Documentation complete + reviewed

**Phase 2 Complete** (Week 6):
- ✅ Internal canary: 5% traffic, 48+ hours, <0.1% error rate
- ✅ Production canary: 5% traffic, 48+ hours, zero customer complaints
- ✅ Monitoring + alerting validated (no false positives/negatives)
- ✅ Ready to expand to 25% traffic

**Phase 3 Complete** (Week 10):
- ✅ 90% traffic on v2
- ✅ <0.1% error rate maintained across all ramp phases
- ✅ Rate limiting tier effectiveness validated
- ✅ Pagination performance meets SLA (p99 <500ms, cursor decoding <10ms)

**Phase 4 Complete** (Week 12):
- ✅ 95%+ traffic on v2
- ✅ v1 on track for graceful deprecation
- ✅ Post-migration runbook published
- ✅ Retrospective completed + lessons learned documented

### 10.2 Migration Success Metrics

**Quantitative**:
- ✅ Error rate: v2 ≤ v1 + 0.1% (not worse than v1)
- ✅ Latency: v2 p99 ≤ v1 + 50ms (pagination overhead acceptable)
- ✅ Uptime: 99.95%+ (SLA maintained)
- ✅ Rate limit accuracy: <0.1% false positive rate
- ✅ Pagination performance: cursor decoding <10ms, generation <10ms
- ✅ RTO for critical failures: ≤15 min
- ✅ Rollback execution: <5 min for code revert, <1 min for feature flag

**Qualitative**:
- ✅ Customer feedback: migration guide helpful, v2 API intuitive
- ✅ Support tickets: ≤5% increase (not regression)
- ✅ Team confidence: oncall team comfortable with v2 runbooks
- ✅ Documentation: complete + current (no stale info)

### 10.3 Acceptance Sign-Off

**Roles + Approvals**:
- Engineering Lead: Code quality, testing coverage, design
- SRE Lead: Rollback procedures, monitoring, runbooks
- VP Engineering: Timeline, resource allocation, business impact
- Product Manager: Customer communication, feature impact

**Sign-Off Timing**:
- Each phase gate requires approval before proceeding
- Phase 4 sign-off = migration complete + go-live decision

---

## 11. Contingency Plans

### 11.1 If Canary Fails (Week 4-6)

**Scenario**: v2 canary error rate >2%

**Decision**:
1. Set v2 traffic to 0% (feature flag)
2. Debug root cause (2-3 days)
3. Fix + re-test
4. Restart canary (week 7)

**Alternative**: If unfixable in 1 week, postpone migration to next quarter

---

### 11.2 If Customer Adoption Slow (Week 8-10)

**Scenario**: Only 30% traffic on v2 by week 10 (not 75%)

**Options**:
1. Extend timeline (additional 4 weeks, end week 16)
2. Mandatory migration (v1 read-only on week 12 as planned)
3. Incentivize migration (direct support, early access to future v3 features)

**Default**: Extend timeline + increase support resource

---

### 11.3 If Major Customer Reports Critical Issue (Week 5+)

**Scenario**: Fortune 500 customer reports data corruption in v2

**Immediate Actions**:
1. Set v2 traffic to 0% (feature flag, 1 min)
2. Investigate + capture evidence (don't delete logs)
3. Estimate impact (rows affected, customers impacted)
4. Communicate: "v2 temporarily disabled, investigating issue"
5. If data corruption confirmed, restore from backup (1-2 hours)

**Post-Incident**:
- Root cause analysis (48 hours)
- Compensation if SLA breached (discuss with legal/finance)
- Restart migration only after fix + retry passes

---

## 12. Appendices

### 12.1 Glossary

- **v1**: Current API, no pagination or rate limiting
- **v2**: New API with pagination, rate limiting, standardized errors
- **Canary**: Gradual rollout to subset of traffic (5%, 25%, 50%, etc.)
- **Feature Flag**: Runtime toggle to enable/disable v2 (without code deployment)
- **RTO**: Recovery Time Objective (max time to restore service)
- **Cursor**: Opaque token used for pagination (base64-encoded, checksummed)
- **Rate Limiting**: Token bucket algorithm (limit = X requests per window)
- **Rollback**: Reverting to previous state (code or configuration)

### 12.2 Related Documents

- OpenAPI Specification: `/docs/api-v2.yaml`
- Rate Limiting Design: `/docs/rate-limiting-design.md`
- Runbook Template: `/docs/runbook-template.md`
- Monitoring Setup: `/docs/monitoring-setup.md`
- Client Migration Guide: `/docs/v2-migration-guide.md`

### 12.3 Key Contacts

| Role | Name | On-Call | Contact |
|------|------|---------|---------|
| SRE Lead | Alice | Yes | alice@example.com / Slack @alice |
| Engineering Lead | Bob | Yes | bob@example.com / Slack @bob |
| Product Manager | Carol | No | carol@example.com / Slack @carol |
| VP Engineering | Dave | Emergency | dave@example.com / Slack @dave |

### 12.4 Escalation Policy

```
Level 1: Issue created, on-call engineer investigates
Level 2 (P1): Escalate to SRE lead after 15 min (unresolved)
Level 3 (P1): Escalate to VP Engineering after 30 min (SLA at risk)
Level 4 (Critical): CEO notification after 1 hour (data loss/customer impact)
```

---

## 13. Summary

This plan provides a **systematic, low-risk migration path** for rolling out User Management API v2 while maintaining full backward compatibility with v1. Key risk mitigations include:

1. **Phased Canary Approach**: 5% → 25% → 50% → 75% → 90% (minimize blast radius)
2. **Comprehensive Rollback Procedures**: Feature flag (<1 min), code revert (2-5 min), infrastructure (10-15 min)
3. **Extensive Monitoring**: Real-time dashboards, automated alerting, distributed tracing
4. **Failure Mode Analysis**: 9 identified failure modes with detection + response procedures
5. **Testing Strategy**: Unit, integration, load, chaos testing before production
6. **Clear Communication**: Internal + external communication timeline for all stakeholders
7. **Contingency Plans**: Fallback options if canary fails, adoption slow, or customer impact

**The plan enables confident rollout with strong operational guardrails to protect production stability.**

---

**Approval & Signatures**:
- [ ] Engineering Lead: _____ Date: _____
- [ ] SRE Lead: _____ Date: _____
- [ ] VP Engineering: _____ Date: _____

**Document Version**: 1.0
**Last Updated**: 2026-03-18
**Next Review**: 2026-03-25 (Weekly during migration)