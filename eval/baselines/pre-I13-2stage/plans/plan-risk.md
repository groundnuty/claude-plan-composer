# Plan
## REST API v1 → v2 Migration: User Management Service

**Project Duration**: 3 months
**Transition Window**: 3-month parallel operation with backward compatibility
**Risk Level**: Medium-High (breaking schema changes, auth flow compatibility)
**Stakeholders**: Backend team, DevOps, Frontend/Mobile clients, QA

---

## Executive Summary

This plan outlines a controlled migration of the user management REST API from v1 to v2, introducing pagination, rate limiting, and improved error responses while maintaining backward compatibility. The strategy prioritizes operational safety through staged rollout, comprehensive monitoring, and immediate rollback capabilities.

**Critical Success Factors**:
- Zero downtime migration
- 100% rollback readiness at any phase
- Client migration completion before v1 sunset (month 4)
- Real-time observability of API health during transition

---

## 1. Current State Assessment (v1 API)

### Existing Endpoints
```
POST   /api/v1/users/register          → {id, email, created_at}
POST   /api/v1/auth/login              → {access_token, refresh_token}
POST   /api/v1/auth/refresh            → {access_token}
GET    /api/v1/users/:id               → {id, email, name, profile}
PUT    /api/v1/users/:id               → {id, email, name, profile}
GET    /api/v1/users                   → [{user}] (no pagination)
DELETE /api/v1/users/:id               → {success}
```

### Known Limitations
- **No pagination**: list endpoint returns all users (scalability issue)
- **No rate limiting**: vulnerable to abuse, no client quota enforcement
- **Generic errors**: HTTP 400/500 with minimal context
- **No versioning headers**: clients unaware of API version
- **Single token strategy**: refresh tokens lack granular control
- **Monolithic responses**: no field filtering or sparse fieldsets

### Current Client Base (Estimated)
- 3-5 public frontend applications
- 8-12 mobile apps (iOS/Android)
- 15-20 third-party integrations (webhooks, SDKs)

---

## 2. Target State (v2 API)

### New Features & Changes

#### 2.1 Pagination (BREAKING CHANGE)
```
GET /api/v2/users?page=1&limit=50&sort=-created_at
Response: {
  data: [{user}, ...],
  pagination: {
    page: 1,
    limit: 50,
    total: 1240,
    pages: 25,
    has_next: true,
    has_prev: false
  }
}
```
- Default limit: 20, max limit: 100
- Cursor-based pagination as fallback (for consistency in concurrent updates)
- All list endpoints follow same pattern

#### 2.2 Rate Limiting
```
Response Headers:
  X-RateLimit-Limit: 100
  X-RateLimit-Remaining: 87
  X-RateLimit-Reset: 1647382800
  X-RateLimit-RetryAfter: 45
```
- Per-user: 100 requests/minute (authenticated)
- Per-IP: 30 requests/minute (unauthenticated)
- Sliding window counter (Redis-backed)
- 429 response on limit exceeded

#### 2.3 Improved Error Responses
```
v1: {
  "error": "Invalid request"
}

v2: {
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Invalid email format",
    "status": 400,
    "details": [
      {
        "field": "email",
        "message": "Must be valid email",
        "code": "INVALID_EMAIL"
      }
    ],
    "request_id": "req_1a2b3c4d",
    "timestamp": "2026-03-18T10:15:30Z"
  }
}
```
- Standardized error codes (VALIDATION_ERROR, AUTH_ERROR, RATE_LIMIT_ERROR, etc.)
- Detailed field-level errors
- Request tracing ID for support
- Consistent structure across all endpoints

#### 2.4 Enhanced Authentication
```
POST /api/v2/auth/login → {
  access_token: "...",
  refresh_token: "...",
  token_type: "Bearer",
  expires_in: 3600,
  scope: "user:read user:write"
}

POST /api/v2/auth/revoke → {success: true}
GET  /api/v2/auth/sessions → [{token_id, created_at, last_used}]
```
- Token revocation endpoint
- Session management visibility
- Explicit scope/permission model

#### 2.5 Response Envelope & Headers
```
All v2 responses:
{
  success: true|false,
  data: {...},
  error: null|{...},
  meta: {
    api_version: "v2.0",
    request_id: "req_xxx",
    timestamp: "...",
    processing_time_ms: 45
  }
}

Headers:
  API-Version: 2.0
  X-Request-ID: req_xxx
  X-RateLimit-*: (see above)
```

---

## 3. Risk Assessment & Failure Modes

### HIGH RISK: Breaking Schema Changes

**Failure Mode 1: Pagination Contract Violation**
- **Trigger**: v1 clients query `/api/v2/users` expecting flat array
- **Impact**: JSON parsing failures in client apps, cascading errors in production
- **Probability**: High (50%+ of clients may not update immediately)
- **Detection**: Error logs spike, client-side exceptions reported
- **Mitigation**:
  - Detect User-Agent header to route to v1 compatibility layer
  - Provide `?legacy=true` query param that returns v1 format wrapped in v2 envelope
  - Dual-write: serve v2 response but include `X-API-Compat: v1` header if downgrade detected
  - Force explicit API version header in v2 (clients must opt-in)

**Failure Mode 2: Error Response Parser Breakage**
- **Trigger**: v1 clients parsing new `error.code` structure instead of `error` string
- **Impact**: Error handling in clients returns null/undefined, suppresses exceptions
- **Probability**: Medium (40% of integrations)
- **Detection**: Silent failures; monitoring must catch missing error traces
- **Mitigation**:
  - Provide JSON Schema mapping for both formats
  - Include `?error_format=v1` query param during transition
  - Return `error` string AND `error.code` in v2 responses for backward compat
  - Issue pre-migration SDK updates with dual parser

**Failure Mode 3: Rate Limit Thundering Herd**
- **Trigger**: Sudden influx of v2 migrations hitting stricter rate limits
- **Impact**: Legitimate traffic rejected, cascading client retries, 429 storm
- **Probability**: Medium (30%)
- **Detection**: 429 response rate > 5%, client retry storm
- **Mitigation**:
  - Soft rate limits (warnings) week 1; hard limits week 3
  - Gradual client onboarding with per-app whitelist
  - Provide rate limit increase API with justification workflow
  - Monitor client retry patterns; auto-escalate rate limit if legitimate

### MEDIUM RISK: Token & Auth Issues

**Failure Mode 4: Session Token Incompatibility**
- **Trigger**: v2 token validation logic differs from v1; v1 tokens rejected on v2 endpoint
- **Impact**: Sudden user logouts, re-authentication storms, broken refresh flows
- **Probability**: Medium (35%)
- **Detection**: Auth failures spike; refresh token endpoint 401 rate increases
- **Mitigation**:
  - Maintain dual token validators during transition
  - Tokens valid on both v1 and v2 endpoints (same JWT format, overlapping validation)
  - Refresh endpoint supports both token formats
  - Automatic token migration on next refresh (mark v1 token for v2 upgrade)

**Failure Mode 5: Refresh Token Rotation Edge Case**
- **Trigger**: Race condition where client uses old token after rotation, hits v2 validation
- **Impact**: Unexpected 401, client must re-authenticate
- **Probability**: Low (10%) but critical for mobile apps
- **Detection**: Auth failure patterns, mobile app crash reports
- **Mitigation**:
  - Keep last-rotation token valid for 30 seconds
  - Provide grace period window (accept both old + new token briefly)
  - Implement distributed cache for revoked token tracking (prevent stale acceptance)

### MEDIUM RISK: Data Consistency

**Failure Mode 6: Pagination Cursor Integrity**
- **Trigger**: User data modified (sorting field changes) while paginating; cursor becomes invalid
- **Impact**: Duplicate/skipped records in paginated results
- **Probability**: Low (5%) but painful for data sync
- **Detection**: Client-side dedup detection, audit logs
- **Mitigation**:
  - Use keyset-based pagination (id + sort_field as cursor)
  - Provide snapshot ID in pagination response (query must include snapshot ID)
  - Document consistency guarantees clearly
  - Recommend cursor pagination for critical data loads

**Failure Mode 7: Partial Migration Inconsistency**
- **Trigger**: Some services call v1, others call v2; data representation differs
- **Impact**: Inconsistent state in downstream systems, audit trail gaps
- **Probability**: Medium (40%)
- **Detection**: Audit log mismatches, field missing errors
- **Mitigation**:
  - Maintain identical database schema; v1/v2 are response format layers only
  - Automatic dual-logging: log event to both v1 and v2 schemas
  - Use event sourcing for audit trail (immutable append-only)

### LOW RISK: Performance Issues

**Failure Mode 8: Rate Limiting Backend Failure**
- **Trigger**: Redis cluster degradation; rate limit check times out or returns no data
- **Impact**: All requests 503, API completely unavailable
- **Probability**: Low (10%)
- **Detection**: Request timeout spikes, Redis latency alerts
- **Mitigation**:
  - Circuit breaker: if Redis unavailable, fail open (allow request, log incident)
  - Fallback: per-connection rate limiting (kernel-level, stateless)
  - Dual backstore: Redis primary, in-memory secondary (sync lag acceptable)
  - Alert threshold: Redis latency > 100ms triggers failover

---

## 4. Backward Compatibility Strategy

### Phase 1: Dual API (Weeks 1-4)

**Objective**: Run v1 and v2 in parallel with full parity

```
Request Routing:
  GET /api/v1/users        → v1 handler
  GET /api/v2/users        → v2 handler (new)
  GET /api/users (implicit) → detect client version → route
```

**Implementation Details**:
1. Deploy v2 code as new route handler (no changes to v1)
2. Shared database layer (same tables)
3. Shared authentication validator
4. Separate response serializers (v1 vs v2 format)
5. Feature flag: `ENABLE_V2=true` in config

**Backward Compat Shims**:
- `/api/v2/users?legacy=true` → returns array instead of paginated object
- `X-API-Version: 1` header → routes to v1 (even if URL is /v2)
- SDKs auto-detect based on Server header: `X-API-Version: 2.0`

### Phase 2: Encourage Migration (Weeks 5-8)

**Client Migration Checklist**:
```
Required changes:
  [ ] Update endpoint from /v1 to /v2
  [ ] Handle new pagination response { data, pagination }
  [ ] Parse new error.code structure
  [ ] Add User-Agent header identification
  [ ] Test with rate limiting (add jitter to retries)

Optional optimizations:
  [ ] Use sparse fieldsets (GET /v2/users/123?fields=email,name)
  [ ] Implement exponential backoff for 429s
  [ ] Use cursor pagination for large result sets
  [ ] Cache rate limit headers for dashboard display
```

**Communications**:
- Week 1: Blog post announcing v2 launch, 3-month deprecation timeline
- Week 2: Email to all registered API key holders with migration guide
- Week 3-4: Office hours webinar (record for async)
- Week 5-8: Weekly migration dashboard (% of traffic on v2)

### Phase 3: Sunsetting v1 (Weeks 9-12)

**Week 9-10: Warning Mode**
- v1 requests return warning header: `X-API-Deprecated: v1 will be disabled 2026-06-18`
- Log v1 usage with client identifier (plan follow-up outreach)
- Provide auto-upgrade URL in response body

**Week 11: Read-Only Mode**
- v1 POST/PUT/DELETE return 410 Gone with message: "v1 write operations disabled. Migrate to v2."
- v1 GET requests still work with deprecation warning
- Emergency escape hatch: `X-Force-V1: true` header (requires ops approval)

**Week 12: Final Shutdown**
- v1 endpoint returns 410 Gone with link to v2 migration guide
- Keep v1 code in repository (disabled feature flag) for 3 months post-sundown
- Maintain v1 database snapshot for 6 months for historical queries

---

## 5. Rollback Strategy

### Instant Rollback Triggers

Automatic rollback if ANY metric exceeds threshold for > 2 minutes:

| Metric | v1 Baseline | v2 Threshold | Action |
|--------|-------------|--------------|--------|
| Error Rate (5xx) | <0.1% | >1% | Kill v2 traffic |
| p99 Latency | 200ms | >500ms | Throttle v2 to 10% |
| Auth Failure Rate | <0.05% | >0.5% | Rollback auth changes |
| Rate Limit 429 Rate | <1% | >5% (sustained) | Revert to soft limits |
| Database Connection Pool | 80% util | >95% util | Scale down v2 handlers |

### Manual Rollback Procedure

```bash
## Option 1: Feature Flag (safest, <5s recovery)
kubectl set env deployment/user-api API_V2_ENABLED=false

## Option 2: Traffic Redirect (10-15s recovery)
# Update load balancer routing
# /api/v2/* → 410 Gone
# /api/v1/* → unaffected
kubectl patch svc user-api -p '{"spec":{"selector":{"version":"v1"}}}'

## Option 3: Full Revert (30-60s recovery, high impact)
# Revert to previous git tag
git checkout tags/api-v1-stable
make deploy-user-api
# Verify health checks pass
kubectl rollout status deployment/user-api
```

### Rollback Coordination

**Pre-Rollback Checklist** (if triggered manually):
1. Confirm via Slack #incident channel (2 ops approval)
2. Notify #api-users channel: "Temporarily routing to v1 while investigating issue"
3. Capture logs: `kubectl logs -l version=v2 --tail=1000 > /tmp/v2-rollback.log`
4. Document in incident tracking

**Post-Rollback Recovery** (after root cause identified):
1. Fix issue on feature branch
2. Run full test suite + load test
3. Get code review approval
4. Re-deploy with monitoring alert (lower thresholds initially)
5. Manual approval before re-enabling v2 at 100%

### Data Integrity During Rollback

**Scenario**: Data written to v2 during outage; rollback to v1

**Risk**: Lost writes if v2 database writes were successful but v2 code fails
- v2 creates user → v2 crashes → rollback to v1 → user appears missing

**Mitigation**:
1. Use same database schema for v1 and v2 (no separate tables)
2. Log all writes to immutable event stream (separate from rollback)
3. On rollback, run reconciliation: compare event log vs user table
4. Trigger manual re-sync if discrepancies detected
5. Client-side: retry last failed request with v1 (idempotent)

---

## 6. Phased Rollout Timeline

### Week 1-2: Canary Deployment
```
Monday Week 1:
  - Deploy v2 code (feature flag disabled)
  - Run internal smoke tests
  - Validate schema migrations complete

Tuesday-Friday Week 1:
  - Enable v2 for internal IPs only (0.1% of traffic)
  - Monitor: error rate, latency, database load
  - Fix bugs found in internal testing

Monday Week 2:
  - Enable v2 for 1% of traffic (public, random)
  - Alert thresholds active
  - Monitor customer support channels

Wednesday Week 2:
  - If stable: increase to 5% (customer opt-in beta)
  - Publish blog post + migration guide
```

### Week 3-4: Wider Rollout
```
Monday Week 3:
  - Increase v2 to 10% (no opt-in, random)
  - Issue deprecation warnings on v1 requests
  - Begin customer outreach emails

Friday Week 4:
  - Increase v2 to 50% (half traffic)
  - Monitor for 48h
  - If any issues: triggers rollback, extend week 5-6
```

### Week 5-8: Coexistence
```
Weeks 5-8:
  - v1 and v2 both at 50%+
  - Encourage migration via dashboard/emails
  - Offer rate limit increases to early adopters
  - Weekly migration metrics review
```

### Week 9-12: Deprecation
```
Week 9-10:
  - v1 requests show deprecation warning
  - Increase v2 to 99% (v1 only for migration failures)

Week 11:
  - v1 write operations disabled (410 Gone)
  - v1 read operations still work

Week 12:
  - v1 fully disabled (410 Gone)
  - Monitor support tickets for late migrations
```

---

## 7. Monitoring & Observability

### Key Metrics Dashboard

#### API Health
```
Metrics (collected every 30s):
  - Request rate (by version: v1 vs v2)
  - Error rate by status code (4xx, 5xx)
  - Latency percentiles (p50, p95, p99)
  - Rate limit hits (429 responses)
  - Token validation failures
```

#### Business Metrics
```
  - Registration success rate (v1 vs v2)
  - Login success rate (v1 vs v2)
  - User profile update success rate
  - Average response time per endpoint
  - Pagination cursor validity (% valid pages returned)
```

#### Resource Usage
```
  - Database connection pool utilization
  - Redis memory usage (rate limit cache)
  - CPU/memory per API pod
  - Disk space for rate limit logs
```

### Alert Rules

```yaml
# Tier-1 (Page on-call)
- name: APIv2ErrorRateHigh
  condition: error_rate_v2 > 2% for 2min
  action: PagerDuty alert + Slack #incident

- name: APIv2LatencyUnacceptable
  condition: p99_latency_v2 > 1000ms for 5min
  action: PagerDuty alert + trigger rollback

- name: AuthFailureStorm
  condition: auth_failure_rate > 1% for 2min
  action: PagerDuty alert + check token validator logs

# Tier-2 (Team notification)
- name: RateLimitStorm
  condition: 429_rate > 10% for 5min
  action: Slack #api-ops + optionally auto-increase limits

- name: DeprecationV1StillUsed
  condition: v1_traffic > 30% in week 8
  action: Slack #api-ops + trigger customer outreach

- name: PaginationCursorInvalid
  condition: cursor_error_rate > 0.5%
  action: Slack #api-ops + inspect latest pagination changes
```

### Dashboards (Real-time)

**Main Status Page** (public):
- API health status (🟢 all good / 🟡 degraded / 🔴 down)
- Percentage traffic on v1 vs v2
- Average response times
- Current rate limits in effect

**Engineering Dashboard** (private):
- Error rate by endpoint (both versions)
- Latency distribution (percentiles)
- Database query times
- Redis hit rates
- Recent deployments + feature flags

**Migration Dashboard** (private):
- % traffic on v2 (target: 10% week 2, 50% week 4, 99% week 12)
- Top client apps still using v1 (by traffic volume)
- Error comparison (v1 vs v2 rates)
- Rate limit distribution (% of users hitting limits)

### Logging Strategy

```json
// Every request logs to JSON
{
  "timestamp": "2026-03-18T10:15:30.123Z",
  "request_id": "req_1a2b3c4d",
  "method": "GET",
  "path": "/api/v2/users",
  "api_version": "v2",
  "status": 200,
  "latency_ms": 45,
  "user_id": "user_123",
  "client_app": "mobile-ios-v3.2",
  "client_version": "v2-compatible",
  "error": null,
  "rate_limit_remaining": 87,
  "ratelimit_hit": false
}

// Centralized log aggregation
- Stackdriver (GCP) / CloudWatch (AWS)
- Retention: 30 days (searchable), 6 months (archive)
- Indexing: request_id, user_id, error.code, api_version
- Alerts on: error.code=RATE_LIMIT_ERROR with spike detection
```

### Health Checks

```
GET /health/live
  Returns 200 if process running
  Used by load balancer for pod liveness

GET /health/ready
  Returns 200 if:
    - Database reachable
    - Redis rate limiter responding
    - v2 feature flag readable
  Used by load balancer for traffic routing

GET /health/detailed (admin only)
  Returns full status:
    - Auth validator: {status, latency_ms}
    - Database: {status, pool_utilization, query_latency_p95}
    - Redis: {status, latency_ms, memory_pct}
    - v2 feature: {enabled, version}
    - Recent error rate (last 5min, 1min, 30s)
```

---

## 8. Testing Strategy

### Unit Tests
- All rate limiting logic (sliding window, quota calculation)
- Pagination cursor encoding/decoding
- Error code mapping (business logic → standardized codes)
- Token validation (v1 + v2 compatible validators)

**Target**: 90%+ coverage on v2-specific code

### Integration Tests
```
Scenarios:
  ✓ Register + login on v2 (full flow)
  ✓ Paginate users with 1000+ records
  ✓ Hit rate limit, retry with backoff
  ✓ Invalid token rejected with proper error.code
  ✓ Refresh token upgrades v1 token to v2
  ✓ Rollback: write via v2, read via v1 (same data)
  ✓ Pagination stability: same cursor on repeated queries
```

### Load Testing (Week 1-2)
```
Tool: k6 or Apache JMeter

Scenario 1: Mixed Traffic
  - 40% read (GET /users)
  - 30% read single (GET /users/:id)
  - 20% login
  - 10% register
  - Ramp up: 100 → 1000 concurrent users over 5min
  - Duration: 15min

Scenario 2: Rate Limit Edge Cases
  - 100 users hitting same endpoint rapidly
  - Verify: 429 responses, correct reset times
  - Verify: rate limit headers accurate

Scenario 3: Pagination Stress
  - Concurrent pagination (page 1, 2, 3, ... 100)
  - Data changes during pagination
  - Verify: no duplicates, no skips

Acceptance Criteria:
  - p99 latency < 500ms
  - error rate < 0.5%
  - Rate limiter stops top 10% of abusers
```

### Chaos Testing (Week 2)
```
Inject Failures:
  1. Redis timeout: rate limiter should fail open
  2. Database slowness: queries > 5s
  3. Auth validator crash: should fall back to v1 validator
  4. Partial network partition: 50% requests timeout

Verify Recovery:
  - Requests eventually succeed
  - Error rates return to baseline within 1min
  - No data corruption
```

### Canary Metrics (Automated Go/No-Go)

```
Before increasing traffic %, check:
  - Error rate v2 ≤ 1.2x error rate v1
  - p99 latency v2 ≤ 1.5x p99 latency v1
  - 429 rate < 5%
  - No data corruption detected (audit check)
  - No new alert patterns
```

---

## 9. Deployment Checklist

### Pre-Deployment (48h before)

```markdown
- [ ] All tests passing (unit, integration, load)
- [ ] v2 code reviewed and approved
- [ ] Database migrations prepared and tested on staging
- [ ] Runbooks written for on-call team
- [ ] Alerts configured and tested (fire + resolve alerts)
- [ ] Monitoring dashboards deployed
- [ ] Rollback tested in staging (can execute < 5min)
- [ ] Communication drafted (blog, emails, status page)
- [ ] Feature flag logic reviewed (can toggle v2 on/off)
- [ ] Rate limiter config validated (test limits work)
- [ ] Backward compat shims tested (v1 clients still work)
- [ ] Customer support briefed on v2 features
```

### Deployment Day

```markdown
## Hour 0: Pre-flight
- [ ] On-call engineer confirmed and standing by
- [ ] Backup on-call notified of window
- [ ] Status page set to "Maintenance"
- [ ] Slack #incident channel open
- [ ] Monitoring dashboard open on multiple screens

## Hour 0-0.5: Deploy to Staging
- [ ] Deploy v2 code (feature flag: OFF)
- [ ] Run smoke tests (register, login, profile)
- [ ] Verify database schema consistent
- [ ] Check monitoring data flowing

## Hour 0.5-1: Deploy to Production (0.1% traffic)
- [ ] Deploy via rolling update (1 pod at a time)
- [ ] Enable v2 feature flag for internal IPs only
- [ ] Monitor for 10 minutes
  - Check error rates
  - Check latency
  - Check no auth failures
- [ ] If any alerts: ROLLBACK immediately

## Hour 1-4: Monitor Canary (0.1% for 3h)
- [ ] Error rate stable
- [ ] No database issues
- [ ] No rate limiter issues
- [ ] Logs look healthy

## Hour 4: Scale to 1% (customer opt-in beta)
- [ ] Enable v2 for beta API key holders
- [ ] Announce on API docs (v2 now available in beta)
- [ ] Set expectations: "Beta, may change"

## Hour 4-24: Monitor Wider Beta
- [ ] Support team monitoring for issues
- [ ] Daily standup on metrics
- [ ] Prepare for week 2 traffic increase
```

### Post-Deployment Validation

```
Within 1 hour:
  ✓ v2 requests returning 200s
  ✓ Error rate < 0.5%
  ✓ No database connection issues
  ✓ Rate limiting working (hit test, get 429)
  ✓ Auth tokens valid on both v1 and v2

Within 24 hours:
  ✓ ~100 requests to v2 API (beta usage)
  ✓ No customer-reported issues
  ✓ All dashboards updating correctly
  ✓ Rollback procedure tested and working

Within 1 week:
  ✓ Traffic on v2: 0.5-1%
  ✓ Error rate v2 ≤ v1
  ✓ Latency p99 v2 ≤ v1 + 100ms
```

---

## 10. Failure Scenarios & Recovery

### Scenario 1: v2 Error Rate Spikes to 5% (1h after deployment)

**Timeline**:
- 10:30 AM: Alert fires "APIv2ErrorRateHigh"
- 10:31 AM: On-call engineer starts investigating

**Investigation** (2-5 min):
1. Check error logs: `kubectl logs -l version=v2 --tail=200`
2. Look for pattern: same endpoint? same error code? same client app?
3. Check recent changes: `git log --oneline -10` (should only see v2 code)

**Root Causes & Recovery**:

| Symptom | Root Cause | Recovery |
|---------|-----------|----------|
| Auth failures (401) | JWT validator bug | Revert auth validator, rollback v2 |
| 500 errors | NullPointerException in new code | Deploy hotfix, or rollback |
| Database errors | Connection pool exhausted | Increase pool size, scale more pods |
| Pagination logic error | Invalid cursor encoding | Disable pagination, return v1 format |

**Decision Tree**:
```
IF errors < 2 minutes ago:
  → Run rollback procedure (< 5 min recovery)

ELSE IF errors still happening:
  → Feature flag: API_V2_ENABLED=false
  → Route v2 requests to v1 handler
  → Recovery time: < 1 minute
  → Investigate offline; re-deploy when fixed

ELSE (rare, maybe transient):
  → Continue monitoring (set alert threshold lower)
  → Prepare rollback-ready operator
```

**Post-Incident**:
1. Root cause analysis: why did this pass tests?
2. Add test case to prevent regression
3. Update runbook
4. Incident retro in daily standup

---

### Scenario 2: Rate Limiter Fails; 100% 429s for 5 min

**Impact**: All new requests rejected, cascading failures in mobile apps

**Recovery**:

```bash
# Immediate (< 1 min): Circuit breaker
# Assuming rate limit check has circuit breaker enabled
kubectl logs -f deployment/user-api | grep -i redis
# If Redis timeout detected, the app should automatically fail-open

# If not automatic:
kubectl set env deployment/user-api RATE_LIMIT_CIRCUIT_BREAKER=true
# This allows requests without rate limit check

# Medium-term (< 5 min): Restart rate limiter
kubectl rollout restart statefulset/redis
# Assumes Redis cluster has replication; brief leader election

# Verify:
curl -i https://api.example.com/v2/users
# Should return 200 (temporarily no rate limit enforced)

# Monitor:
# Rate limits re-engaged as soon as Redis recovers
# No manual intervention needed once recovered
```

**Lessons Learned**:
- Circuit breaker is mandatory for rate limiter
- Test "Redis down" scenario regularly (chaos test)
- Provide manual toggle to disable rate limits (emergency access)

---

### Scenario 3: Database Connection Pool Exhausted; v2 Requests Timeout

**Symptoms**:
- p99 latency v2 jumps to 30+ seconds
- Alert: "DatabaseConnectionPoolUtilization > 95%"
- Requests eventually timeout (60s)

**Root Cause Possibilities**:
1. v2 code opens more connections than v1 (leaked connections)
2. Popular endpoint suddenly gets 10x traffic
3. Database queries became slower (new index missing)

**Recovery**:

```bash
# Option 1: Scale more pods (fixes #2)
kubectl scale deployment/user-api --replicas=10
# Each pod: 10 DB connections
# Total: 100 connections available
# If still insufficient, proceed to option 2

# Option 2: Disable v2 temporarily (fixes #1, #3)
kubectl set env deployment/user-api API_V2_ENABLED=false
# Investigation offline
# Check code for connection leaks
# Check for slow queries

# Option 3: Increase connection pool size (temporary)
kubectl set env deployment/user-api DB_POOL_MAX=50
# But don't do this long-term (database will reject)

# Verify:
# Connection pool utilization should drop within 2 min
watch kubectl top pod -l version=v2
```

**Prevention**:
- Connection pool test in load tests (ensure no leaks)
- Database query profiling in CI (flag if p95 > baseline)
- Automated scaling: scale up if pool util > 70%

---

### Scenario 4: Customer Integration Broken After v2 Migration

**Scenario**: Third-party app integrating with API stopped working

**Symptoms**:
- Customer reports: "Login endpoint returns error I don't recognize"
- They're parsing old error format; new `error.code` is unexpected

**Timeline**:
- 11:00 AM: Support ticket opens
- 11:05 AM: Triage: confirm issue is error format
- 11:15 AM: Solution deployed

**Quick Fix** (without reverting entire API):
```bash
# Provide compatibility endpoint
# /api/v1/auth/login (legacy route still works)
# OR provide query param
# /api/v2/auth/login?response_format=v1

# For customer immediately:
# Use /api/v1/auth/login (it still works)
# Update to /api/v2/auth/login once error parser fixed

# Provide in response:
{
  "success": false,
  "error": {
    // v2 format (new)
    "code": "INVALID_EMAIL",
    "message": "Invalid email address",
    "details": [...]
  },
  "error_legacy": "Invalid email address"  // v1 compat
}
```

**Long-term Fix**:
- SDK update: include new error parser
- Documentation: show both v1 and v2 error formats
- Deprecation notice: "v1 format support ending in 3 months"

---

## 11. Rollback Runbook

### When to Rollback (Automatic)

```
Execute immediately if:
  1. Error rate > 2% for > 2 minutes
  2. p99 latency > 1 second for > 5 minutes
  3. Auth failure rate > 1%
  4. Rate limiter down (circuit breaker tripped)
  5. Database connection pool > 95% for > 3 minutes
  6. Data corruption detected in audit
```

### Manual Rollback Steps

**Step 1: Assess Situation** (1 min)
```bash
# Check what's happening
kubectl get pods -l version=v2
# Check logs
kubectl logs -l version=v2 --tail=100 | grep -i error
# Check metrics
# Use monitoring dashboard to see error rate
```

**Step 2: Notify Team** (30 sec)
```
Slack #incident:
  "Rolling back v2 due to [specific reason]. ETA recovery: 5 min"

Update status.example.com:
  "Investigating API issue; briefly routing to previous version"
```

**Step 3: Execute Rollback** (< 5 min, pick one)

```bash
# Option A: Feature Flag Disable (FASTEST, < 30s)
kubectl set env deployment/user-api API_V2_ENABLED=false
# v2 requests immediately downgrade to v1 handler
# Data layer unchanged (same database)

# Verify:
curl -i https://api.example.com/v2/users
# Should return 200 with v1 format response

# Option B: Traffic Reroute (if feature flag not working)
# Update load balancer config to send /api/v2/* to legacy handler
# Can do via kubectl service update or load balancer API
# Takes ~10-30 seconds for DNS propagation

# Option C: Pod Rollback (if above don't work)
# Roll back deployment to previous version
kubectl rollout undo deployment/user-api
# This kills current v2 pods and restarts previous version
# Takes 30-60 seconds depending on pod startup time

# Verify health:
kubectl rollout status deployment/user-api
```

**Step 4: Verify Recovery** (2-3 min)
```bash
# Error rate should drop
# Monitoring dashboard should show stable metrics
# Run smoke test
curl -X POST https://api.example.com/v1/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email": "test@example.com", "password": "test"}'
# Should return token

# Check database consistency
# Query: select count(*) from users
# Count should match event log
```

**Step 5: Post-Rollback** (ongoing)

```bash
# Capture incident logs
kubectl logs -l version=v2 --tail=1000 > /tmp/v2-rollback-logs.txt
kubectl top pod -l version=v2 > /tmp/v2-resource-usage.txt

# Store for RCA
# Update incident ticket with:
#   - Timeline
#   - Logs captured
#   - Recovery method used
#   - Time to recovery

# Communicate to customers
Slack #api-users:
  "Issue was brief; API now stable on v1.
   We'll investigate and retry v2 tomorrow.
   Apologies for any inconvenience."

Status page:
  "Issue resolved; investigating root cause"
```

**Step 6: Root Cause Analysis** (async, next day)

```markdown
### RCA Template

**Timeline**
  - 10:30 AM: v2 deployed to 0.1% traffic
  - 10:35 AM: Error alert fires
  - 10:37 AM: Rollback executed
  - 10:38 AM: API stable

**Root Cause**
  - [specific code bug, config issue, external dependency failure]

**Why Tests Missed This**
  - [gap in test coverage, staging not representative]

**Immediate Fix**
  - [code change to resolve issue]

**Prevention**
  - [new test case, config validation, chaos test]

**Action Items**
  - [ ] Fix merged and deployed
  - [ ] Test added
  - [ ] Runbook updated
  - [ ] Team retro scheduled
```

---

## 12. Success Criteria & Metrics

### Technical Success

**Phase 1 (End of Week 2)**:
- [ ] v2 API deployed and stable (error rate < 0.5%)
- [ ] v1 and v2 parity confirmed (same business logic)
- [ ] Rate limiter working correctly
- [ ] Pagination cursor working (no duplicates)
- [ ] Error codes standardized across endpoints
- [ ] Monitoring alerts working (can trigger + resolve)

**Phase 2 (End of Week 8)**:
- [ ] 50%+ traffic on v2
- [ ] v2 error rate ≤ v1 error rate
- [ ] v2 p99 latency ≤ v1 + 50ms
- [ ] Zero data corruption incidents
- [ ] Zero auth regressions (login success rate same)

**Phase 3 (End of Week 12)**:
- [ ] 99%+ traffic on v2
- [ ] v1 fully deprecated (410 responses)
- [ ] < 5 customer migrations pending (out of 20+ integrations)
- [ ] All critical issues resolved
- [ ] Zero emergency rollbacks in last 2 weeks

### Business Success

**Adoption**:
- [ ] 80%+ API consumers migrated by end of month 2
- [ ] 95%+ migrated by end of month 3
- [ ] < 5 customer support tickets related to v2 incompatibility

**Performance Improvement**:
- [ ] Rate limiting prevents 90%+ of abuse traffic
- [ ] Pagination reduces avg response time by 20% for large result sets
- [ ] Error responses reduce debug time for developers (detailed codes)

**Stability**:
- [ ] Zero unplanned downtime due to v2
- [ ] Zero data losses
- [ ] Customer-reported incidents: < 3

---

## 13. Communication Plan

### Pre-Launch (Week 0)

**Audience**: Product team, support, partnerships

```markdown
Subject: User Management API v2 Launch in 2 Weeks
- What's new: pagination, rate limiting, better errors
- Timeline: 3-month coexistence, then v1 deprecation
- Impact: minimal (backward compatible)
- Action: support team should read v2 migration guide
```

### Week 1: Launch

**Blog Post** (published on company blog, API docs)
```markdown
# Introducing User Management API v2

Exciting improvements:
- Pagination support for large result sets
- Fair rate limiting to protect infrastructure
- Standardized, detailed error responses
- Improved performance

What's changing:
- Response format (new pagination object)
- Error format (now structured)
- Rate limit headers (new)

What's NOT changing:
- Authentication method (same)
- Database schema (same)
- Data (same)

Migration timeline:
- Weeks 1-4: v1 and v2 coexist
- Weeks 5-8: encourage v2 migration
- Weeks 9-12: v1 deprecated
- Week 13+: v1 removed

[Link to migration guide]
```

**Email to API Users** (to all registered API key holders)
```
Subject: User Management API v2 Now Available (3-month migration window)

Hi [Name],

We're excited to announce v2 of our user management API!

The new version includes:
✓ Pagination for lists (GET /v2/users?page=1&limit=50)
✓ Rate limiting headers (X-RateLimit-*)
✓ Structured error responses

Your existing v1 integrations will continue to work for 3 months.
We recommend migrating to v2 at your convenience.

**Getting started:**
1. Read the migration guide: [link]
2. Update your SDK or HTTP client
3. Test in your staging environment
4. Deploy to production (no rush, you have 3 months)

**Timeline:**
- Now - Week 4: Both v1 and v2 available
- Week 5 - Week 12: v2 recommended; v1 still working
- Week 13+: v1 disabled

Questions? Visit our docs or reply to this email.

Best regards,
API Team
```

### Week 3: Mid-Launch Check-in

**Internal Standup**: Report on adoption rate, issues found

```markdown
v2 Adoption Update:
- Traffic on v2: 5%
- Key issues found and fixed: [list]
- Next steps: increase to 20% next week
```

**Customer Office Hours** (optional webinar):
```
Topic: Migrating to User Management API v2
- 30 min: overview of v2 features
- 20 min: live migration demo (register + login)
- 20 min: Q&A

Recording will be available for async viewing
```

### Week 5-8: Ongoing Updates

**Weekly Email**: Migration progress dashboard

```
v2 Adoption Dashboard - Week 6

Overall traffic on v2: 35%

Top 10 apps still on v1:
  [app name] - [% of traffic]
  ...

Issues resolved this week:
  [issue] - [solution]

Next week: plan to reach 60% v2 adoption

Have questions? Reply to this email
```

**Support Documentation**: Troubleshooting guide

```markdown
# v2 Migration Troubleshooting

Q: My app shows 400 error after upgrading to v2
A: [explanation + fix]

Q: Rate limit is rejecting my requests
A: [explanation + request increase form]

Q: Pagination gives different results than v1
A: [explanation + cursor stability docs]
```

### Week 9-12: Deprecation Notices

**Warning Emails** (sent progressively):
```
Week 9:
  Subject: User Management API v1 Deprecation Notice
  Body: v1 will stop accepting requests in 4 weeks
        Please migrate to v2 before [date]

Week 11:
  Subject: URGENT: Only 2 weeks left to migrate from v1

Week 12:
  Subject: Last week to migrate before v1 shutdown
```

**Status Page Update**:
```
v1 API: Deprecated, will be disabled [date]
Please migrate to v2: [migration guide]
```

### Week 13: Sunset

**Announcement**: v1 now disabled

```
v1 API is now disabled. All requests return 410 Gone.

If you need help migrating, please contact support.
Rollback emergency procedures available (24h response).
```

---

## 14. Contingency Plan

### If v2 Migration Takes Longer Than 12 Weeks

**Decision Point** (End of Week 12):
- [ ] Extend v1 by 4 more weeks (total 16 weeks)
- [ ] OR force migration (send email + disable v1)

**Criteria for Extension**:
- [ ] > 10 customers still unable to migrate
- [ ] Technical blockers in customer integrations
- [ ] No data integrity issues with extended period

**How to Extend**:
1. Announce 4-week extension
2. Set firm deadline (week 16)
3. Offer dev support for migrations
4. Monitor v2 adoption closely (target: 100% by week 16)

---

### If Critical Bug Found in v2 (Post-Deployment)

**If Found in Week 1-2**:
- Execute rollback (< 5 min)
- Pause v2 rollout
- Fix bug and re-test thoroughly
- Restart rollout (adjusted timeline)

**If Found in Week 3-12**:
- Assess scope (% of customers affected)
- If < 5% affected: fix forward (deploy hotfix, don't rollback)
- If > 5% affected: rollback, fix, redeploy

---

### If Customer Refuses to Migrate (End of Month 3)

**Escalation Path**:
1. Support team identifies holdout (week 9)
2. Assign account manager to help
3. Schedule migration help session
4. Offer extended timeline if justified
5. If still unable by week 13: provide manual workaround or escalate to VP product

**Emergency v1 Keep-Alive**:
- Provide read-only access to v1 for 2 more weeks
- Customer must commit to migration date
- Support priority for their team

---

## 15. Appendix: Technical Details

### Database Schema (Unchanged Between v1 and v2)

```sql
-- users table (same for v1 and v2)
CREATE TABLE users (
  id UUID PRIMARY KEY,
  email VARCHAR(255) UNIQUE NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  name VARCHAR(255),
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW(),
  deleted_at TIMESTAMP NULL
);

-- No changes to v2; response format only
-- v1 GET /users → [{user}]
-- v2 GET /users → {data: [{user}], pagination: {...}}
```

### Rate Limiting Implementation

```
Sliding Window Algorithm (Redis):
  Key: ratelimit:user:{user_id}
  Value: list of [timestamp, count]

  On request:
    1. Get current window (now - 60s)
    2. Remove old entries
    3. Sum counts in window
    4. If sum < limit: increment, allow request
    5. If sum >= limit: reject with 429

  Persistence:
    - Redis cluster with replication
    - 24h TTL on keys (auto-cleanup)
```

### JWT Token Format (v1 & v2 compatible)

```json
{
  "alg": "RS256",
  "typ": "JWT"
}
{
  "sub": "user_123",
  "iss": "user-api",
  "aud": "user-api",
  "iat": 1645012800,
  "exp": 1645016400,
  "email": "user@example.com",
  "scopes": ["user:read", "user:write"]
}
```

Token validator accepts both v1 (minimal scopes) and v2 (explicit scopes).

---

## 16. Success Metrics Template

After migration completion, measure:

```yaml
Availability:
  v1_uptime: "99.99%"
  v2_uptime: "99.99%"
  downtime_incidents: 0

Performance:
  v1_p99_latency_ms: 200
  v2_p99_latency_ms: 180  # improved
  registration_success_rate: "99.8%"

Adoption:
  v2_traffic_percent: "99%"
  v1_traffic_percent: "1%"
  customer_migration_time_avg_days: 14

Reliability:
  data_corruption_incidents: 0
  rollback_triggers: 0
  support_tickets_v2_related: < 5

Cost:
  additional_infrastructure_cost: "$XXX/month"
  rate_limiting_bandwidth_saved: "20%"
```

---

## 17. Key Decision Points & Approvals

| Decision | Owner | Timeline | Approval |
|----------|-------|----------|----------|
| Feature freeze for v2 | Tech lead | End of week -1 | CEO (if scope expanded) |
| Green light to deploy | Ops lead | Week 1 Monday | VP Eng |
| Increase traffic from 1% to 10% | Ops lead | Week 2 Friday | On-call engineer |
| Disable v1 write operations | Product lead | Week 11 | VP Eng + VP Product |
| Hard deadline for v1 removal | Product lead | Week 12 | CEO (if delayed) |

---

**Document Version**: 1.0
**Last Updated**: 2026-03-18
**Owner**: Platform Engineering Team
**Next Review**: After Phase 1 completion (Week 2)
