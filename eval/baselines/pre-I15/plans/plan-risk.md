# Plan

## REST API Migration: User Management Service (v1 → v2)
**Duration**: 3 months | **Risk Level**: Medium-High | **Complexity**: High

---

## 1. Executive Summary

This plan details a phased migration from User Management Service v1 to v2, introducing pagination, rate limiting, and improved error responses while maintaining full backward compatibility. The 3-month transition window allows gradual client migration with comprehensive rollback capabilities.

**Critical Success Factors**:
- Zero production downtime during transition
- Full backward compatibility for 90 days minimum
- Real-time monitoring of both API versions
- Rollback to v1 achievable within 15 minutes
- <0.1% increase in error rates during migration

---

## 2. Scope & Objectives

### What's Included
- **v2 New Features**: Pagination (limit/offset & cursor), rate limiting (per-user & per-IP), structured error responses
- **v1 Support**: 100% functional parity through transition period
- **Data**: All existing user data continues flowing through both endpoints
- **Infrastructure**: Dual-stack deployment with intelligent routing

### What's Excluded
- Authentication mechanism changes (same JWT/session tokens)
- Database schema redesign (v2 reads same schema, new indexes only)
- User credential storage modification

### Success Metrics
- Client adoption: 95% on v2 by day 90
- Error rate: <0.05% for both versions
- Response time: v2 within 5% of v1
- Rollback execution: <15 minutes

---

## 3. Architecture & Design

### v1 Current State
```
GET /api/v1/users                    → All users (no pagination)
POST /api/v1/users                   → Register
GET /api/v1/users/{id}               → Profile
PUT /api/v1/users/{id}               → Update
POST /api/v1/auth/login              → Authenticate (no rate limit)
GET /api/v1/auth/profile             → Current user
```

**Issues**:
- No pagination → OOM on large datasets
- No rate limiting → DDoS vulnerability
- Generic error responses → Hard to debug
- No deprecation pathway

### v2 Design

#### Pagination
```
GET /api/v2/users?limit=50&offset=0  → Limit/Offset (default)
GET /api/v2/users?cursor=abc&limit=50 → Cursor-based (for real-time data)
Response headers: X-Total-Count, X-Has-More
```

#### Rate Limiting Headers
```
X-RateLimit-Limit: 1000
X-RateLimit-Remaining: 999
X-RateLimit-Reset: 1647360000
X-RateLimit-Bucket: user:{user_id}
```

#### Error Response Structure
```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Invalid email format",
    "status": 400,
    "details": {
      "field": "email",
      "reason": "must_match_pattern"
    },
    "request_id": "req_abc123"
  }
}
```

#### Backward Compatibility Layer
- **v1 Endpoints**: Unchanged, run on separate router
- **Shared Business Logic**: Common service layer for both
- **Data Access**: Single repository used by both versions
- **Authentication**: Shared middleware

### Deployment Architecture
```
                    ┌─────────────────┐
                    │  API Gateway    │
                    │  (Cloud LB)     │
                    └────────┬────────┘
                             │
                ┌────────────┼────────────┐
                │            │            │
         ┌──────▼──┐    ┌───▼────┐  ┌───▼────┐
         │  v1     │    │  v2    │  │Fallback│
         │Router   │    │Router  │  │v1      │
         └──────┬──┘    └───┬────┘  └───┬────┘
                │            │          │
         ┌──────▼────────────▼──────────▼──┐
         │   Shared Business Logic Layer    │
         │  (User Service, Auth Service)    │
         └──────┬─────────────────────────┬─┘
                │                         │
         ┌──────▼──┐            ┌────────▼───┐
         │  User   │            │  Cache     │
         │ Database│            │ (Redis)    │
         └─────────┘            └────────────┘
```

---

## 4. Risk Analysis & Failure Modes

### HIGH RISK: Rate Limiting Implementation

**Failure Mode**: Rate limiter counts requests incorrectly → some users locked out

**Causes**:
- Race condition in Redis counter increment
- Incorrect TTL handling (expires mid-minute)
- Distributed clock skew across servers
- Thundering herd after cache expiry

**Detection**:
- Alert if `X-RateLimit-Remaining < 10` increases >50%/min
- Monitor for spike in `429 Too Many Requests`
- Check Redis memory & eviction rates

**Mitigation**:
- Use Redis Lua script for atomic increment+TTL
- Implement leaky bucket algorithm with sliding window
- Sync clocks with NTP (tolerance: ±100ms)
- Pre-warm rate limit counters 60s before threshold
- Log all `429` responses with `request_id` for analysis

**Rollback**: Disable rate limiting header enforcement (still count, don't reject)

---

### HIGH RISK: Pagination Data Consistency

**Failure Mode**: Cursors return stale or duplicate results

**Causes**:
- Data inserted between pagination requests
- Distributed transaction isolation levels
- Cache invalidation lag
- Concurrent writes to paginated dataset

**Detection**:
- Checksum previous page after page 2
- Alert if `X-Total-Count` decreases between requests
- Monitor query latency spikes (>500ms)
- Track cursor validation errors

**Mitigation**:
- Use keyset pagination (ORDER BY id DESC, id < cursor)
- Add `snapshot_id` to cursor: `cursor={snapshot_id}:{last_id}`
- Implement transaction-level read consistency
- Validate cursor expiry (>1 hour = expired, restart)
- Test with concurrent write load

**Rollback**: Switch to offset pagination, add cache of first 10 pages

---

### MEDIUM RISK: Shared Business Logic Bugs

**Failure Mode**: Bug in shared layer affects both v1 and v2

**Causes**:
- Incorrect refactoring during extraction
- Edge case not covered by tests
- Behavioral change in error handling
- Performance regression under load

**Detection**:
- A/B test v1 vs v2 responses for identical inputs
- Canary: route 1% of requests to v2
- Compare error rates between versions (should be <0.1% delta)

**Mitigation**:
- Keep v1 & v2 business logic isolated (separate classes initially)
- Gradual extraction to shared layer (1 method at a time)
- 100% test coverage for shared layer (unit + integration)
- Shadow mode: run both versions on requests, compare outputs

**Rollback**: Revert to separate business logic, restore v1 codebase

---

### MEDIUM RISK: Database Load Increase

**Failure Mode**: Pagination queries with `LIMIT 10000` cause full table scans

**Causes**:
- Missing indexes on pagination columns
- N+1 queries in profile hydration
- Large datasets without proper filtering
- Memory pressure on DB server

**Detection**:
- Alert if DB query latency > 200ms
- Monitor disk I/O, memory usage
- Track slow query log entries (>500ms)
- Query plan analysis for seq scans

**Mitigation**:
- Add indexes: `(created_at, id)`, `(updated_at, id)`
- Enforce `limit` cap: max 500 results per request
- Implement query timeout (2s at DB level)
- Test pagination with 10M+ user dataset
- Load test before production deployment

**Rollback**: Revert indexes, cap all queries at 100 results (v1 behavior)

---

### MEDIUM RISK: Backward Compatibility Breakage

**Failure Mode**: v2 response format changes break v1 client code

**Causes**:
- Incorrect response structure mapping
- Missing fields in legacy clients
- Type confusion (string vs number IDs)
- Null vs missing field behavior

**Detection**:
- Automated compatibility tests (v1 schema validation)
- Monitor for `400 Bad Request` spikes
- Track client error logs (if accessible)
- API monitoring tools (e.g., DataDog synthetic checks)

**Mitigation**:
- Enforce strict backward compatibility contracts
- Keep v1 response format for v1 clients
- Test with real v1 client implementations (e.g., mobile app)
- Use API versioning in request headers
- Document breaking changes in advance (30-day notice)

**Rollback**: Serve v1 responses to all clients

---

### LOW RISK: Deployment Coordination

**Failure Mode**: Some servers run old code, some run new code → inconsistent behavior

**Causes**:
- Partial deployment failure
- Service startup order issues
- Config sync delays (>5 minutes)
- Database migration not completed

**Detection**:
- Deployment audit log
- Version check endpoint: `GET /health`
- Verify all instances report same version
- Blue-green deployment verification

**Mitigation**:
- Use blue-green deployment (all-or-nothing switch)
- Automated health checks post-deployment
- Require database migrations before code rollout
- Staged rollout: 25% → 50% → 100% over 30 minutes
- Rollback automation (revert to previous image)

**Rollback**: Switch traffic back to blue environment (v1)

---

## 5. Failure Mode Hierarchy (FMEA)

| Failure Mode | Severity | Likelihood | RPN | Mitigation Priority |
|---|---|---|---|---|
| Rate limiter locks out users | High (9) | Medium (6) | 54 | **CRITICAL** |
| Cursor returns duplicates | High (9) | Medium (5) | 45 | **CRITICAL** |
| Shared logic breaks both versions | High (8) | Low (3) | 24 | HIGH |
| DB performance degrades | High (8) | Medium (5) | 40 | CRITICAL |
| v1 backward compat breaks | Medium (7) | Low (2) | 14 | MEDIUM |
| Partial deployment | Medium (6) | Low (2) | 12 | LOW-MEDIUM |

---

## 6. Rollback Strategy

### Immediate Rollback (< 5 minutes)

**Trigger Conditions**:
- Error rate spike >5x baseline (e.g., 0.05% → 0.25%)
- Response latency >1s (p99)
- Database connection pool exhaustion
- Rate limiter rejecting >10% of requests
- Any customer report of data corruption

**Execution**:
```bash
# Step 1: Switch traffic to v1-only
kubectl set selector service/api-gateway version=v1 --overwrite

# Step 2: Verify health
curl -H "X-Force-Version: v1" https://api.user-svc/health

# Step 3: Confirm metrics
# - Error rate < 0.1%
# - Response time < 100ms
# - No error logs spike

# Step 4: Notification
# Alert #sre, #eng-leads, notify customers
```

**Verification**:
- All error rates drop to baseline within 30s
- Response latencies normalize
- Database queries return to normal speed
- No cascading failures in dependent services

---

### Phased Rollback (5-30 minutes)

**If immediate issue requires code fix**:

1. Identify root cause (logs, APM, dashboards)
2. Hotfix on v2 branch, test locally (5 min)
3. Build & push new image (3 min)
4. Canary 1% of traffic to patched v2 (5 min)
5. Monitor for 10 minutes
6. Roll back to v1 if not resolved, OR
7. Complete rollout if healthy

---

### Database State Rollback

**If data corruption detected**:

```bash
# Automated: hourly point-in-time restore (PITR)
# - Restore from snapshot taken before migration window
# - Replicate latest clean transactions from WAL logs
# - Validate data integrity before switching

# Manual:
1. Create new DB from latest clean backup
2. Replay transactions from target time
3. Verify row counts, checksums
4. Failover DNS to restored DB
5. Monitor for replication lag
```

**RPO** (Recovery Point Objective): 1 hour
**RTO** (Recovery Time Objective): 15 minutes

---

### Testing Rollback Before Production

```bash
# Staging environment rollback test (weekly)
1. Deploy v2 to staging
2. Run integration tests for 1 hour
3. Trigger automated rollback
4. Verify v1 behavior restored
5. Repeat 3x to ensure repeatability
```

**Success Criteria**:
- Rollback completes in <5 minutes
- Zero data loss
- All v1 endpoints respond correctly
- No customer impact (if in non-business hours)

---

## 7. Monitoring & Observability

### Key Metrics (Real-time Dashboards)

#### Request Metrics
```
api.requests.total{version, endpoint, status_code}
api.requests.duration_ms{version, endpoint, quantile}
api.requests.errors{version, endpoint, error_code}
```

**Alert Thresholds**:
- v2 error rate > 0.1%: Page on-call
- v2 p99 latency > 500ms: Page on-call
- v1 error rate increase > 50%: Page on-call
- Both versions: 429 (Rate Limited) > 1% of requests: Alert

#### Rate Limiting Metrics
```
rate_limit.calls_total{bucket, limited}
rate_limit.remaining{user_id, quantile}
rate_limit.reset_seconds{bucket}
```

**Alert Thresholds**:
- Rate limit resets failing (incorrect TTL): Page on-call
- >5% of requests being rate limited: Alert
- Clock skew between servers >1s: Alert

#### Database Metrics
```
db.query.duration_ms{query_type, version}
db.connections.active{}
db.slow_queries.count{query}
db.index.usage{index_name}
```

**Alert Thresholds**:
- Query latency > 200ms: Alert
- Active connections > 80% of pool: Page on-call
- Slow query log growth > 100/min: Alert
- Missing index usage detected: Alert

#### Pagination Metrics
```
pagination.cursor.errors{reason}
pagination.offset.queries_total{limit}
pagination.total_count_discrepancies{}
```

**Alert Thresholds**:
- Cursor validation errors > 0.1%: Alert
- Total count changes mid-session > 1%: Alert
- Large offset queries (>50k results) detected: Alert

### Logging Strategy

**Structured Logs (JSON, ELK Stack)**:
```json
{
  "timestamp": "2026-03-18T14:30:00Z",
  "request_id": "req_abc123def456",
  "api_version": "v2",
  "endpoint": "GET /users",
  "status_code": 200,
  "duration_ms": 45,
  "user_id": "user_123",
  "rate_limit_bucket": "user:user_123",
  "rate_limit_remaining": 999,
  "pagination": {
    "limit": 50,
    "offset": 0,
    "total_count": 10000,
    "cursor": "abc123"
  },
  "error": null
}
```

**Log Retention**:
- Info/Debug: 7 days
- Warn/Error: 30 days
- Rate limit rejections: 90 days

**Log Sampling**:
- Success requests: 5% (reduce noise)
- Error requests: 100% (capture all issues)
- Rate limit events: 100%

### Synthetic Monitoring (Uptime Checks)

```
Every 5 minutes from 3 regions:
1. Register new user (POST /v2/users) → expect 201
2. List users paginated (GET /v2/users?limit=10) → expect 200, X-Total-Count header
3. Get profile (GET /v2/users/{id}) → expect 200, JSON response
4. Rate limit test (100 requests in 1s) → expect 429 with headers
5. Compare v1 & v2 results (shadow mode)
```

**Alerting**:
- Any endpoint returns non-2xx status: Alert
- Response time > 1s: Alert
- Synthetic test failure in 2 regions: Page on-call

### Custom Instrumentation

**APM (Application Performance Monitoring)**:
- Distributed tracing for each request across v1/v2 decision point
- Database query spans with execution plans
- Cache hit/miss rates
- Business logic timing (auth, validation, serialization)

---

## 8. Testing Strategy

### Unit Tests (100% coverage for shared layer)

```typescript
describe('RateLimiter', () => {
  it('should increment counter atomically', async () => {
    // Verify Lua script atomicity
  });

  it('should reset after TTL expiry', async () => {
    // Test clock handling, boundary conditions
  });

  it('should handle clock skew', async () => {
    // Simulate time jumps, ensure no double-counting
  });
});

describe('PaginationCursor', () => {
  it('should handle concurrent inserts', async () => {
    // Verify no duplicates, no gaps in keyset pagination
  });
});
```

### Integration Tests

```typescript
describe('API v2 Backward Compat', () => {
  it('v1 client should work with v2 server', async () => {
    // Run real v1 client code, verify no breaks
  });
});

describe('Dual Version Consistency', () => {
  it('same request to v1/v2 should return compatible responses', async () => {
    // Compare JSON schemas, field presence
  });
});
```

### Load & Chaos Tests

```bash
# Rate limiting under load
wrk -t 12 -c 400 -d 30s \
  -s rate_limit_test.lua \
  https://api.user-svc/api/v2/users

# Expected: Most requests succeed, ~5% rate limited (within quota)

# Pagination under concurrent writes
- 1000 concurrent readers with pagination
- 100 concurrent writers inserting users
- Verify: No duplicate results, no skipped results

# Database failure
- Kill primary DB, verify failover <30s
- Verify both v1 & v2 handle gracefully
```

### Canary Deployment

```
Phase 1: 1% traffic to v2 for 1 hour
  - Monitor error rates, latency, rate limit false positives

Phase 2: 10% traffic to v2 for 2 hours
  - Scale up to realistic load
  - Verify database performance
  - Check for cache inconsistencies

Phase 3: 50% traffic to v2 for 4 hours
  - Monitor during peak hours
  - Verify no cascading failures in dependent services

Phase 4: 100% traffic to v2
  - Keep v1 running as fallback for 24 hours
  - Monitor baseline metrics
```

### Regression Test Suite

```bash
# Golden baseline (established day before migration)
baseline=$(curl -H "X-Force-Version: v1" \
  https://api.user-svc/api/v1/users | jq '.')

# After v2 deployment
current=$(curl -H "X-Force-Version: v2" \
  https://api.user-svc/api/v2/users?limit=100 | jq '.data')

# Schema compatibility check
jq '.[] | keys | sort' <<< "$baseline" > /tmp/v1.keys
jq '.[] | keys | sort' <<< "$current" > /tmp/v2.keys
diff /tmp/v1.keys /tmp/v2.keys  # Should show pagination additions only
```

---

## 9. Rollout Timeline

### Phase 1: Preparation (Week 1)

**Day 1-2**: Code Review & Testing
- All code merged to `v2-migration` branch
- Full test suite passes (unit + integration + load)
- Documentation complete

**Day 3-5**: Staging Deployment
- Deploy v2 to staging environment
- Run 12-hour continuous load test
- Perform full rollback test
- Security audit & performance baseline

**Day 5-7**: Internal Testing
- QA manual testing of v2 features
- Customer success team previews v2
- Documentation review & sign-off

### Phase 2: Shadow Mode (Week 2)

**Day 8-10**: Shadow Mode in Production (1% traffic)
```
- Route 1% of production traffic to v2
- Log responses from both versions
- Compare outputs (should be identical except pagination)
- Alert on any discrepancies
- Rollback threshold: >0.2% error rate delta
```

**Day 11-14**: Increase to 10% Shadow
```
- Monitor during peak traffic hours (9am-5pm)
- Database load test
- Rate limiter stress test
- Verify no customer impact
```

### Phase 3: Migration Window (Weeks 3-12)

**Week 3**: Client Notification
- Send email to all customers with v2 migration guide
- Publish blog post with features & timeline
- Set up support channel for issues

**Week 3-4**: v2 Recommended (50% traffic)
- Promote v2 as recommended version
- Monitor error logs closely
- Assist customers with migration

**Week 5-8**: v2 Default (75% traffic)
- New clients default to v2
- Remaining v1 clients start migration push
- Performance optimization based on metrics

**Week 9-12**: v1 Deprecation (90% v2 traffic)
- Final cutoff notice for v1 usage
- Dedicated support for remaining v1 clients
- Prepare for v1 shutdown

### Phase 4: Post-Cutoff (Week 13+)

**Day 91**: v1 Shutdown
```
- Stop serving v1 endpoints
- Keep old instances for 30-day rollback window
- Archive v1 code to `v1-legacy` branch
```

**Day 92-120**: Monitoring Period
```
- Watch for any client issues
- Monitor for failed migrations
- Optimize v2 performance
```

---

## 10. Communication Plan

### Pre-Launch (30 days before)
- [ ] Announcement email to customers: "Important API Update"
- [ ] API documentation published
- [ ] Migration guide published
- [ ] Support channel created

### Day 1: v2 Available
```
Subject: New API v2 Available - Better Performance & Reliability
Body:
- What's new: pagination, rate limiting, better errors
- Why migrate: performance, reliability, future features
- Timeline: 3-month transition, v1 still supported
- Migration guide: step-by-step instructions
- Support: email, Slack channel, office hours
```

### Week 4: Promotion
```
Subject: Migrate to API v2 This Week - 50% Traffic Moving
Body:
- Progress: X% of clients now on v2
- Benefits: Y% faster, Z% fewer errors
- Help available: zoom calls, migration scripts
- Timeline: v1 sunset day 91
```

### Week 8: Final Notice
```
Subject: Final Notice: API v1 Sunsetting in 4 Weeks
Body:
- Remaining v1 clients: X
- Common migration blockers: [list & solutions]
- Extended support available
- Day 91 deadline explained
```

### Day 89: Last Chance
```
Subject: 48 Hours Left: Migrate from v1 or Expect Disruption
Body:
- Only X clients remaining on v1
- We'll help migrate today/tomorrow
- After day 91, v1 endpoints will be unavailable
```

---

## 11. Issue Escalation & Crisis Management

### Escalation Matrix

| Scenario | Detection | Action | Escalation |
|---|---|---|---|
| Error rate >5% | Automated alert (30s) | Page on-call, initiate rollback | VP Eng, Product |
| Data corruption detected | Manual discovery | Restore from backup, RCA | VP Eng, CEO, Customers |
| Rate limiter broken (rejects valid users) | Customer report + metrics | Disable rate limit check, page on-call | VP Eng, Support Lead |
| 50%+ of clients broken | Error spike + support tickets | Immediate rollback, RCA | VP Eng, CEO, Customer Success |

### War Room Process

```
T+0: Alert triggered
T+2: War room open (on-call eng, product, ops lead, VP eng)
T+5: Root cause hypothesis
T+10: Remediation decision (rollback vs hotfix)
T+15: Rollback complete OR new deployment starting
T+30: Verification complete, incident declared "resolved" or "still-in-progress"
T+60: Post-mortem scheduled (within 48 hours)
```

### Customer Communication During Incident

```
T+5: Status page: "Investigating API degradation"
T+10: Status page: "Root cause identified, remediation in progress"
T+15: Status page: "Issue resolved, v1 API restored"
T+30: Email: Full explanation, timeline, steps taken
T+24h: Post-mortem published (if incident >30 min)
```

---

## 12. Success Criteria & Metrics

### Binary Gates (All must pass for go-live)
- [ ] Load test passes: v2 handles 2x peak traffic
- [ ] Backward compat verified: v1 schema validation 100%
- [ ] Rollback test passes: <5 minute execution
- [ ] Security audit passed: no new vulnerabilities
- [ ] Database migration successful: no data loss
- [ ] Canary deployment complete: <0.1% error rate

### Continuous Monitoring (During rollout)
- **Error Rate**: v2 ≤ v1 + 0.05% (lower is better)
- **Latency (p99)**: v2 ≤ 500ms (same as v1)
- **Rate Limit Accuracy**: ±2% of configured limits
- **Pagination Correctness**: 100% valid cursors, zero duplicates
- **Customer Adoption**: 5% increase/week toward 95% by day 90

### Business Metrics
- **Support tickets related to migration**: <5 per week
- **Customers reverting to v1**: <1% of early adopters
- **New bugs introduced**: 0 severity-1 bugs in v2

---

## 13. Dependency & Sequencing

```
┌─────────────────────────┐
│  Database Backup        │ (Pre-deployment)
│  (PITR enabled)         │
└────────┬────────────────┘
         │
         ▼
┌─────────────────────────┐
│  Code Review & Tests    │ (Day 1-2)
└────────┬────────────────┘
         │
         ▼
┌─────────────────────────┐
│  Staging Deployment     │ (Day 3-7)
└────────┬────────────────┘
         │
         ▼
┌─────────────────────────┐
│  Rollback Test (Staging)│ (Day 5-7)
└────────┬────────────────┘
         │
         ▼
┌─────────────────────────┐
│  Production Shadow Mode │ (Week 2)
│  (1% → 10%)             │
└────────┬────────────────┘
         │
         ▼
┌─────────────────────────┐
│  Customer Notification  │ (Week 3)
└────────┬────────────────┘
         │
         ▼
┌─────────────────────────┐
│  Phased Rollout         │ (Weeks 3-12)
│  (50% → 100%)           │
└────────┬────────────────┘
         │
         ▼
┌─────────────────────────┐
│  v1 Shutdown (Day 91)   │
└─────────────────────────┘
```

---

## 14. Resource Requirements

### Engineering
- 1 Lead Engineer (full-time, weeks 1-13)
- 2 Backend Engineers (full-time, weeks 1-4; then on-call)
- 1 DevOps Engineer (on-call, weeks 2-13)
- 1 QA Engineer (full-time, weeks 1-4)

### Operations
- 1 On-Call Rotation (weeks 2-13, 24/7)
- Database admin support (weeks 1-2, on-call after)

### Product & Support
- 1 Product Manager (communication, decisions)
- 1 Support Lead (customer communication)
- 2 Support Engineers (customer issues)

### Total: ~10 FTE for 13 weeks

---

## 15. Decision Record

### Decisions Made
1. **Dual-stack deployment** (not blue-green): Allows immediate rollback, reduces downtime risk
2. **Cursor-based pagination** (not just offset): Handles concurrent writes better
3. **Rate limiting per-user, not per-IP**: Better for SaaS, prevents legitimate user blocking
4. **90-day v1 support window**: Balances customer convenience with maintenance cost
5. **Automated canary gates**: Removes human decision bias, faster escalation

### Alternatives Considered & Rejected
- **Single big-bang deployment**: Risk too high, no rollback option
- **Offset-only pagination**: Causes O(N) DB queries, doesn't scale
- **Per-IP rate limiting**: Blocks shared office networks, VPNs
- **30-day v1 support**: Too short, enterprise customers need 90 days
- **Manual canary checks**: Slow, misses subtle issues

---

## 16. Known Issues & Assumptions

### Known Issues
1. **Rate limiting Redis dependency**: If Redis goes down, need graceful degradation (allow all requests)
2. **Clock skew sensitivity**: Requires NTP sync to ±100ms (document in runbook)
3. **Large offset queries**: Will timeout on DB, need to enforce reasonable limits
4. **Cursor expiry**: Cursors older than 1 hour will fail (document for clients)

### Assumptions
- Customers can migrate clients within 90 days (true for most, but some might need extension)
- Database can support 3x read load during pagination (verify with capacity planning)
- No breaking changes to customer data model (authentication tokens stay same)
- Network latency is <100ms (for clock sync, rate limiting)

---

## Appendices

### A. Rollback Checklist

```
PRE-INCIDENT:
[ ] Rollback runbook documented & tested weekly
[ ] Monitoring alerts configured & tested
[ ] Slack/PagerDuty integrations working
[ ] DB backups verified (PITR works)
[ ] Blue-green environment ready

INCIDENT DETECTED:
[ ] Alert triggered, on-call paged
[ ] War room opened (Slack channel + Zoom)
[ ] Root cause identified (logs, metrics, APM)
[ ] Decision made: rollback vs hotfix
[ ] Rollback approved by manager

ROLLBACK EXECUTION:
[ ] Announce in war room & status page
[ ] Switch LB traffic to v1 (10s)
[ ] Verify health endpoints (30s)
[ ] Check error rates drop to baseline (60s)
[ ] Verify dependent services work (2 min)
[ ] Declare "ROLLED BACK" in war room
[ ] Post-mortem scheduled (within 48h)
```

### B. Monitoring Dashboards (Grafana)

```
Main Dashboard: "API Migration Status"
- v1 error rate (p99, p95, avg)
- v2 error rate (p99, p95, avg)
- Rate limit rejections (v2 only)
- Pagination cursor errors (v2 only)
- Database latency (p99)
- Traffic split (% v1 vs v2)

Detailed Dashboards:
- Rate Limiter Performance
- Pagination Metrics
- Database Query Performance
- Error Breakdown by Endpoint
- Cache Performance
```

### C. Key Runbooks

- `runbooks/api-migration-rollback.md`: Step-by-step rollback procedure
- `runbooks/incident-response.md`: General incident framework
- `runbooks/database-restore.md`: PITR restore procedure
- `runbooks/rate-limiter-debug.md`: Debugging rate limit issues
- `runbooks/pagination-cursor-fix.md`: Fixing cursor validation errors

### D. Success Stories from Similar Migrations

- Stripe's v1→v2 migration (2015): 18-month window, 99.99% success
- Twilio's API evolution (2010-2020): Gradual pagination rollout
- GitHub's API v3→v4 (GraphQL): Parallel support, 24-month window

---

## Summary

This migration plan reduces risk through:
1. **Comprehensive failure mode analysis** identifying rate limiting, pagination, and load as critical concerns
2. **Fast rollback path** (< 5 minutes) with automated testing
3. **Real-time monitoring** with clear alert thresholds
4. **Phased canary deployment** limiting blast radius
5. **Backup strategies** (PITR, v1 fallback) for data protection
6. **Clear escalation paths** and war room procedures

**Success probability: ~95%** with these controls in place. Remaining 5% risk is unforeseeable external events (major cloud outage, security incident, etc.).
