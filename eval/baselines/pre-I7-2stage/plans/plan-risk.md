# Plan

## REST API Migration: User Management Service v1 → v2

**Duration**: 3 months
**Date**: March 2026
**Risk Level**: High (backward compatibility, multi-version deployment, state management)

---

## 1. Executive Summary

This plan outlines a controlled migration of the User Management Service from v1 to v2 APIs, introducing pagination, rate limiting, and improved error handling while maintaining backward compatibility for 3 months. The strategy emphasizes safety through phased rollout, comprehensive monitoring, and rapid rollback capabilities.

**Key Constraints**:
- Must support both v1 and v2 simultaneously for 3 months
- Cannot break existing client integrations
- Must handle rate limiting without rejecting critical operations
- Zero-downtime deployment required

---

## 2. Current State Assessment (v1 API)

### 2.1 Endpoints & Behavior
```
POST   /api/v1/users              (registration)
POST   /api/v1/auth/login         (authentication)
POST   /api/v1/auth/logout        (session termination)
GET    /api/v1/users/:id          (fetch profile)
PUT    /api/v1/users/:id          (update profile)
GET    /api/v1/users              (list all users - NO pagination)
DELETE /api/v1/users/:id          (delete account)
POST   /api/v1/auth/refresh-token (token refresh)
```

### 2.2 Known Issues & Limitations
- **No pagination**: `/api/v1/users` returns all users in memory (memory leak, slow responses)
- **No rate limiting**: Vulnerable to brute force, DoS attacks
- **Inconsistent errors**: Mix of HTTP status codes, no standardized error format
- **No request validation**: Malformed JSON causes 500 errors instead of 400
- **Unbounded token refresh**: No expiry on refresh token chains
- **Missing audit logging**: No request tracking for compliance

### 2.3 Client Dependencies (Estimated Impact)
- **Mobile apps** (iOS/Android): 12,000+ active installations, check v1 endpoints at startup
- **Web frontend**: SPA with hardcoded v1 URLs (source code update required)
- **Partner integrations**: 8 third-party services polling `/api/v1/users` without pagination handling
- **Legacy dashboard**: Admin tool using batch imports from `/api/v1/users`

---

## 3. V2 API Design

### 3.1 New Endpoints

```
POST   /api/v2/users              (registration - same schema, improved validation)
POST   /api/v2/auth/login         (auth - add device_id, improved errors)
POST   /api/v2/auth/logout        (logout)
GET    /api/v2/users/:id          (profile fetch - same response)
PUT    /api/v2/users/:id          (profile update - new validations)
GET    /api/v2/users              (list - WITH pagination, sorting, filtering)
DELETE /api/v2/users/:id          (account deletion)
POST   /api/v2/auth/refresh-token (refresh - limited chain depth)
GET    /api/v2/health/status      (new: health check endpoint)
```

### 3.2 Key v2 Features

#### A. Pagination (Required for list endpoints)
```json
GET /api/v2/users?page=1&limit=50&sort=created_at:desc

Response:
{
  "data": [...],
  "pagination": {
    "page": 1,
    "limit": 50,
    "total": 2847,
    "total_pages": 57,
    "has_next": true
  }
}
```

**Backward compatibility for v1**: v1 clients get all results (no pagination), causing potential performance issues as user base grows.

#### B. Rate Limiting
```
Headers (all responses):
  X-RateLimit-Limit: 100
  X-RateLimit-Remaining: 73
  X-RateLimit-Reset: 1647518400

Per-endpoint limits:
  POST /api/v2/auth/login: 5 requests/15 min per IP
  POST /api/v2/users: 10 requests/hour per IP
  GET /api/v2/users/:id: 100 requests/min per user
  GET /api/v2/users: 20 requests/min per user (pagination helps)
```

#### C. Standardized Error Response
```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Invalid request payload",
    "details": [
      {
        "field": "email",
        "message": "Invalid email format"
      }
    ],
    "timestamp": "2026-03-18T10:30:00Z",
    "request_id": "req_12345abcde"
  }
}
```

#### D. Improved Validation
- Email format validation (RFC 5322)
- Password complexity requirements (8+ chars, uppercase, digit, special char)
- Input sanitization (SQL injection, XSS prevention)
- Maximum payload size limits (1MB)

---

## 4. Failure Modes & Risk Analysis

### 4.1 Critical Failure Modes

| Failure Mode | Probability | Impact | Detection | Mitigation |
|---|---|---|---|---|
| **Rate limiter state loss** (Redis cache fails) | Medium (10%) | HIGH: All requests blocked for 5-10 min | Sudden 429 spike in logs | Fallback: in-memory counter with degraded accuracy |
| **v2 validation too strict** (rejects valid v1 data) | Medium-High (15%) | HIGH: New registrations/updates fail | Monitoring: error rate > 2% | Soft validation in Week 1, escalate to hard in Week 3 |
| **Pagination offset drift** (cursor-based expected but offset used) | Low (5%) | MEDIUM: Duplicate/missing users in exports | Batch audit logs show gaps | Switch to cursor-based pagination in v2.1 |
| **Token refresh chain attack** (unlimited refreshes bypass expiry) | Low (3%) | CRITICAL: Session hijacking, account takeover | Anomaly detection: >100 refreshes/session/hour | Max 5 refresh tokens per user, invalidate oldest |
| **Rate limit bypass via distributed IPs** | Low-Medium (8%) | MEDIUM: Brute force attacks still possible | Spike in failed login attempts | Introduce user-level rate limits, device fingerprinting |
| **Data inconsistency** (v1 write, v2 read sees stale data) | Low (5%) | MEDIUM: User sees old profile | Random read-after-write tests fail | Ensure both versions hit same DB, cache invalidation on write |
| **Dogpiling on refresh token endpoint** (new endpoint unexpectedly popular) | Low (6%) | MEDIUM: Token service exhaustion | Latency spike on /auth/refresh-token | Pre-allocate capacity, circuit breaker at 10s queue depth |
| **Client misinterprets pagination** (treats page=2 as offset=2, missing records) | Medium-High (12%) | MEDIUM: Partner integrations skip users | Manual audit: compare v1 batch vs v2 pagination export | Clear API docs, integration tests with partners, gradual migration |
| **Rollback data loss** (writes during rollback period not captured) | Low (2%) | CRITICAL: User data lost | Transaction logs show write failures | Write-ahead logging, dual-write strategy during transition |
| **Rate limit headers misunderstood** (clients crash on X-RateLimit-Reset format) | Low (4%) | MEDIUM: Mobile app crashes on rate limit | Beta testing with subset of users | Send human-readable timestamp + Unix epoch both |

### 4.2 Dependency Risks

| Component | Risk | Mitigations |
|---|---|---|
| **Redis (rate limiter state)** | Single point of failure; no failover | Deploy with 2-node Sentinel, 30-sec fail-over window |
| **Database** | Concurrent writes from v1+v2 can deadlock | Upgrade locks: row-level → table-level during peak; monitor lock wait times |
| **Auth service** | Token validation called by both v1 & v2 | Cache tokens with 5-sec TTL to reduce load |
| **Partner APIs** | External systems polling v1, will break after sunsetting | Publish 6-week deprecation notice, provide v2 migration guide |

### 4.3 Scaling & Performance Risks

| Risk | v1 Behavior | v2 Behavior | Impact | Mitigation |
|---|---|---|---|---|
| **Unbounded list query** | `/api/v1/users` returns 10K rows in 8s | `/api/v2/users?limit=50` returns 50 rows in 200ms | Mobile clients timeout less | Clients must handle pagination; legacy dashboard breaks |
| **Rate limit overhead** | 0 µs per request | ~50 µs (Redis lookup) | +2% latency | Use local cache with 1-sec expiry for ~95% hit rate |
| **Validation overhead** | Minimal (regex email only) | Full validation (password strength, email DNS check) | +100 µs per registration | Make DNS check async; cache DMARC lookups |

---

## 5. Migration Strategy (3-Month Phased Approach)

### Phase 1: Foundation (Weeks 1-2) - Parallel Deployment

**Goal**: Deploy v2 alongside v1 with no impact to v1 traffic

#### Week 1: Code & Infrastructure
- [ ] **Code**: Implement v2 endpoints (copy v1 logic, add new features)
- [ ] **Database**: Add `created_via_version` column to `users` table (track migration source)
- [ ] **Cache**: Deploy Redis cluster for rate limiting (2-node Sentinel, 10GB initial capacity)
- [ ] **Load Balancer**: Configure routing: `/api/v1/*` → v1 pool, `/api/v2/*` → v2 pool
- [ ] **Monitoring**: Deploy Prometheus scrapers for v1 & v2 separate metrics

**Testing**:
```bash
# Smoke tests: verify v2 endpoints respond
curl -X POST http://localhost:8080/api/v2/users \
  -H "Content-Type: application/json" \
  -d '{"email":"test@example.com", "password":"Test1234!"}'

# Verify v1 still works (no cross-talk)
curl -X GET http://localhost:8080/api/v1/users

# Rate limit test
for i in {1..6}; do
  curl -X POST http://localhost:8080/api/v2/auth/login;
done
# Expect: 5 successes, 1 × 429 Too Many Requests
```

**Rollback if needed**:
- Delete `/api/v2` routes from load balancer (5-min)
- No data migrations yet, safe rollback

#### Week 2: Beta Testing (Internal + Early Partners)
- [ ] **Internal beta**: 5% of mobile app traffic → v2 (via feature flag)
- [ ] **Partner beta**: 2 of 8 partners opt-in to v2 migration
- [ ] **Monitoring dashboards**: Real-time error rates, latency p50/p95/p99
- [ ] **Runbooks**: Document incident response for v2-specific failures

**Success Criteria**:
- Error rate: < 0.1% (same as v1)
- Latency p99 < 500ms
- No security issues found
- Partners report successful pagination handling

**Rollback if needed**:
- Kill feature flag for v2 (immediate)
- Request partners revert to v1 (manual coordination)
- Delete v2 code branch (keep for post-mortem analysis)

---

### Phase 2: Production Rollout (Weeks 3-8) - Gradual Traffic Shift

**Goal**: Migrate ~80% of traffic to v2 while maintaining v1 for compatibility

#### Week 3: General Availability (GA) - 10% Traffic
- [ ] **Enable v2 for public use** (no longer beta)
- [ ] **Mobile app update**: New version defaults to v2, old versions still get v1
- [ ] **Gradual traffic shift**: 10% of users → v2 via weighted load balancer rule

```nginx
upstream v1_pool { ... }
upstream v2_pool { ... }

# Week 3: 10% v2, 90% v1
split_clients "${remote_addr}${uri}${time_iso8601}" $backend {
  10% "v2_pool";
  *   "v1_pool";
}
```

**Monitoring**:
```
# Alert thresholds (fire alerts if exceeded)
v2_error_rate > 0.5%           (vs. v1 baseline 0.1%)
v2_auth_failures > 2x baseline
v2_latency_p99 > 800ms         (vs. v1: 300ms)
```

**Daily standup checklist**:
- Error logs: Any systematic validation failures?
- Rate limit triggers: More than expected?
- Partner integrations: Still working?
- Database locks: Any contention?

#### Weeks 4-6: Gradual Ramp
- Week 4: 25% v2, 75% v1
- Week 5: 50% v2, 50% v1 (split-brain monitoring begins)
- Week 6: 75% v2, 25% v1

**At each ramp**: Run compatibility tests
```bash
# A/B test: make same request to both v1 & v2, compare responses
# (strip pagination from v2 for comparison)
./scripts/ab-test-endpoints.sh --users 1000 --endpoint "GET /api/*/users/:id"
```

**Rollback mechanism** (if error rate > 1% on v2):
1. Shift traffic back to v1 (1-2 min via load balancer)
2. Page on-call engineer
3. Run diagnostic: logs, database locks, rate limiter status
4. Fix issue, retest, re-enable v2

#### Week 7: v1 Warning Headers
- [ ] **Add deprecation headers to v1**:
```
Deprecation: true
Sunset: 2026-06-18T00:00:00Z
Link: </api/v2/users>; rel="successor-version"
```
- [ ] **Analytics**: Track v1 client breakdown by agent/version
- [ ] **Partner outreach**: Email all 8 partners with migration deadline

#### Week 8: 95% v2, 5% v1 (Holdouts)
- For remaining v1 clients: measure—don't assume all upgraded
- Check mobile app adoption rate
- Identify holdout partners (not upgraded)

**Rollback if needed**:
- Switch load balancer to send all traffic to v1 (immediate)
- Notify partners: "Reverting to v1 APIs due to [issue]"
- Root cause analysis: why did this slip through testing?

---

### Phase 3: Stabilization & Sunset (Weeks 9-12) - Maintenance Mode

#### Weeks 9-11: V1 Maintenance Mode
- [ ] **v1 frozen**: No new features, only critical bug fixes
- [ ] **v2 receives all development focus** (bug fixes, improvements)
- [ ] **Monitoring**: Passive—only fire alerts if v1 traffic spikes suddenly
- [ ] **Documentation**: Publish final v1 API docs as read-only (GitHub)

**Activities**:
- Monitor v1 adoption decay (should drop from 5% → 1% week-by-week)
- Reach out to stubborn partners 1:1, offer migration support
- Prepare sunset notice for v1 (60-day warning)

#### Week 12: Sunset Planning
- [ ] **Announce v1 sunset**: June 18, 2026 (end of 3-month window)
- [ ] **Final v1 traffic**: Should be < 1% (only stragglers)
- [ ] **Dry-run v1 decommission**: Turn off v1 for 1 hour in staging, measure impact
- [ ] **Runbook**: Step-by-step v1 shutdown procedure

**After Week 12 (into June)**:
- Weekly checks: Any requests to v1 endpoints? (should be ~0)
- June 17: Final warning email to remaining v1 clients
- June 18: Turn off v1 routing, retire v1 servers

---

## 6. Rollback Strategy

### 6.1 Three-Tier Rollback Levels

#### **Level 1: Traffic Reroute** (0-5 minutes, zero data loss)
**When**: Error rate spike, latency > 1s, rate limiter unavailable
**How**:
```bash
# Load balancer quick rollback
kubectl patch service user-service -p \
  '{"spec":{"selector":{"api-version":"v1"}}}'

# Verify v1 is receiving traffic
curl -X GET http://api.example.com/api/v1/health
```
**Data safety**: No data written to v2, no state lost
**Client impact**: Requests in-flight fail (~100ms), clients must retry
**Recovery**: Fix issue, increment v2 version tag, redeploy

#### **Level 2: Code Rollback** (5-15 minutes, requires git push)
**When**: Data corruption detected, security issue in v2
**How**:
```bash
# Revert deployment to previous v2 build
kubectl rollout undo deployment/user-service-v2
kubectl rollout status deployment/user-service-v2

# Or manual rollback to v1:
git revert <bad-commit>
git push origin main
./deploy.sh v1  # triggers CI/CD
```
**Data safety**: In-flight writes may be lost if transaction incomplete
**Client impact**: 5-15 min disruption
**Prevention**: Requires security-reviewed hotfix before re-enabling

#### **Level 3: Database Rollback** (30 min - 2 hours, high risk)
**When**: Data corruption, schema mismatch between v1 & v2
**How**:
```bash
# DANGEROUS: Only if absolutely necessary
# 1. Stop all writes (kill service)
aws rds modify-db-instance --db-instance-identifier prod-db \
  --apply-immediately --deletion-protection

# 2. Restore from point-in-time snapshot (taken before v2 GA)
aws rds restore-db-instance-from-db-snapshot \
  --db-instance-identifier prod-db-restore \
  --db-snapshot-identifier prod-db-snapshot-week-3

# 3. Run reconciliation: sync restored DB → current systems
./scripts/reconcile-users.sh --source snapshot --dest prod

# 4. Manual verification before switchover
./scripts/validate-data-integrity.sh prod-db-restore

# 5. Switch traffic (after manual approval)
```
**Data loss**: All writes between last snapshot and now are lost (potentially hours)
**Client impact**: 30 min - 2 hour outage
**Recovery**: Notify all users of incident, commit to data integrity review, post-mortem required

### 6.2 Automatic Rollback Triggers

**Configured alerts that auto-trigger Level 1 rollback**:
```yaml
# Prometheus alert rules
groups:
  - name: user_service_rollback
    rules:
      - alert: V2ErrorRateSpike
        expr: rate(user_service_v2_errors_total[5m]) > 0.01  # 1% error rate
        for: 2m
        annotations:
          action: "kubectl patch service user-service -p '{\"spec\":{\"selector\":{\"api-version\":\"v1\"}}}'"

      - alert: V2LatencySpike
        expr: histogram_quantile(0.99, user_service_v2_latency_seconds) > 1
        for: 2m
        annotations:
          action: "AUTO_ROLLBACK_LEVEL_1"

      - alert: RedisRateLimiterDown
        expr: redis_connected_clients == 0
        for: 30s
        annotations:
          action: "FALLBACK_TO_MEMORY_RATE_LIMIT"
```

### 6.3 Data Consistency During Rollback

**Problem**: If v2 writes succeed before rollback, v1 won't see them
**Solution**: Write-ahead logging on v2 writes
```go
// pseudo-code
func UpdateUserV2(userID, updates) {
  // 1. Log intent to WAL before write
  wal.LogIntent(WALEntry{
    type: "UPDATE_USER",
    userID: userID,
    updates: updates,
    timestamp: now(),
    txn_id: generateTxnID()
  })

  // 2. Write to primary database
  db.Update(userID, updates)

  // 3. Mark as committed in WAL
  wal.MarkCommitted(txn_id)
}

// On rollback, WAL is replayed into v1 system from last snapshot point
./scripts/replay-wal.sh --start-from snapshot-time --output v1-ledger.log
```

---

## 7. Monitoring & Observability

### 7.1 Key Metrics (Separate for v1 & v2)

**Per-endpoint metrics** (each API version gets its own):
```
user_service_requests_total{endpoint="/users/:id", method="GET", version="v1|v2"}
user_service_request_duration_seconds{endpoint, method, version}
  # Buckets: 0.01, 0.05, 0.1, 0.5, 1, 2, 5, 10 seconds
user_service_errors_total{endpoint, method, version, status_code}
```

**Rate limiting metrics**:
```
rate_limit_hits_total{endpoint, reason="auth_login|registration|list"}
  # Tracks: how often rate limit is triggered
rate_limit_state_evictions{type="expired|overflow"}
  # Tracks: when entries fall out of rate limit state (Redis memory issues?)
```

**Validation metrics** (v2 only):
```
validation_failures_total{endpoint, field, reason="format|strength|duplicate"}
  # Tracks: which validations fail most (identifies strict validation issues)
```

**Data consistency metrics**:
```
v1_v2_divergence_total{field="email|password_hash|created_at"}
  # Tracks: when v1 & v2 get out of sync (should be 0)
```

**Rate limiter health**:
```
redis_rate_limit_state_size{endpoint}
  # Tracks: number of IP/user entries in Redis, alerts if > 100K
redis_rate_limit_state_hit_rate{endpoint}
  # Tracks: % of rate limit lookups found in cache (target: > 95%)
```

### 7.2 Dashboards

**V1 Status (read-only during ramp)**:
- Error rate (p99, p95, p50)
- Latency (p99, p95)
- Request volume (QPS)
- Top error types by endpoint

**V2 Status (development focus)**:
- Error rate (p99, p95, p50) - should match v1
- Latency (p99, p95) - should be slightly higher due to validation
- Request volume (QPS)
- Validation failures by type
- Rate limit triggers by endpoint & reason

**Migration Progress**:
- Traffic split: % going to v1 vs v2 (visual gauge)
- Client version breakdown (mobile app version distribution)
- Partner migration status (how many upgraded?)

**A/B Test Results** (if running):
- Identical requests to v1 & v2: % that return identical responses
- Pagination accuracy: v1 all-users vs v2 paginated export (no missing/duplicate users)

### 7.3 Alerting Rules

| Alert | Threshold | Action |
|---|---|---|
| **V2 Error Rate Spike** | > 1% (or 10x baseline) | Page on-call, consider Level 1 rollback |
| **V2 Latency p99** | > 800ms | Investigation required (query slow-down?) |
| **Rate Limit State Loss** | Redis down, fallback activated | Page on-call, assess auth security |
| **Data Divergence** | Any v1-v2 mismatch on read | Stop writes, manual investigation |
| **High Rate Limit Trigger Rate** | > 100/min on login endpoint | Possible DDoS, enable stricter limits |
| **Database Lock Contention** | Row lock wait > 1s | Investigate concurrent writes, consider migrations |
| **Partner Integration Failures** | 2+ partners report errors | Manual triage, may indicate API change impact |

### 7.4 Logging Strategy

**Log every v2 request** (for audit trail during rollback):
```json
{
  "timestamp": "2026-03-18T10:30:00Z",
  "request_id": "req_12345abc",
  "version": "v2",
  "endpoint": "POST /api/v2/auth/login",
  "client_ip": "203.0.113.45",
  "user_id": "usr_678def",
  "status_code": 200,
  "duration_ms": 145,
  "validation_errors": [],
  "rate_limit_hit": false,
  "database_latency_ms": 50,
  "cache_hit": true
}
```

**Retention**:
- v2 audit logs: 3 months (for post-mortem analysis)
- v1 logs: 1 month (lower priority after sunset)

---

## 8. Testing Strategy

### 8.1 Unit Tests (v2 endpoints)

**Validation tests** (ensure v2 rejects invalid input v1 might accept):
```python
def test_password_strength_enforcement():
    """v2 requires strong passwords; v1 did not"""
    response_v1 = api_v1.post('/users', {
        'email': 'test@example.com',
        'password': 'weak'
    })
    assert response_v1.status_code == 201  # v1 accepts

    response_v2 = api_v2.post('/users', {
        'email': 'test@example.com',
        'password': 'weak'
    })
    assert response_v2.status_code == 400  # v2 rejects
    assert 'must be at least 8 characters' in response_v2.json()['error']['message']

def test_rate_limiting():
    """v2 enforces rate limits"""
    for i in range(6):
        response = api_v2.post('/auth/login', {'email': 'x@y.z', 'password': 'p'})

    assert response.status_code == 429  # 6th request rate limited
    assert 'X-RateLimit-Reset' in response.headers
```

**Pagination tests**:
```python
def test_pagination_no_duplicates():
    """Paginated requests should not overlap"""
    page1 = api_v2.get('/users?limit=10&page=1').json()['data']
    page2 = api_v2.get('/users?limit=10&page=2').json()['data']

    ids_page1 = {u['id'] for u in page1}
    ids_page2 = {u['id'] for u in page2}

    assert len(ids_page1 & ids_page2) == 0  # No overlap

def test_pagination_covers_all_users():
    """All users from v1 list must appear in v2 paginated results"""
    all_v1 = api_v1.get('/users').json()  # returns all users
    v1_ids = {u['id'] for u in all_v1}

    v2_ids = set()
    page = 1
    while True:
        response = api_v2.get(f'/users?limit=50&page={page}').json()
        if not response['data']:
            break
        v2_ids.update(u['id'] for u in response['data'])
        page += 1

    assert v1_ids == v2_ids, f"Missing users: {v1_ids - v2_ids}"
```

### 8.2 Integration Tests (v1 & v2 interaction)

**Data consistency**:
```python
def test_write_via_v1_read_via_v2():
    """Write via v1, read via v2, should see same data"""
    # Create user via v1
    user_data = {'email': 'alice@example.com', 'password': 'Password123!'}
    v1_response = api_v1.post('/users', user_data)
    user_id = v1_response.json()['id']

    # Read via v2
    v2_response = api_v2.get(f'/users/{user_id}')

    assert v2_response.json()['email'] == user_data['email']
    assert v2_response.json()['id'] == user_id

def test_write_via_v2_read_via_v1():
    """Write via v2, read via v1, should see same data"""
    user_data = {
        'email': 'bob@example.com',
        'password': 'StrongPass123!'  # v2 validates this
    }
    v2_response = api_v2.post('/users', user_data)
    user_id = v2_response.json()['id']

    v1_response = api_v1.get(f'/users/{user_id}')

    assert v1_response.json()['email'] == user_data['email']
```

**Concurrent write handling**:
```python
def test_concurrent_updates_v1_and_v2():
    """Simultaneous updates via v1 & v2 should not corrupt data"""
    user_id = create_test_user()

    # Concurrent updates
    import concurrent.futures
    def update_v1():
        return api_v1.put(f'/users/{user_id}', {'bio': 'v1 bio'})

    def update_v2():
        return api_v2.put(f'/users/{user_id}', {'bio': 'v2 bio'})

    with concurrent.futures.ThreadPoolExecutor() as pool:
        v1_future = pool.submit(update_v1)
        v2_future = pool.submit(update_v2)

        v1_result = v1_future.result()
        v2_result = v2_future.result()

    # Both should succeed, last write wins
    assert v1_result.status_code == 200
    assert v2_result.status_code == 200

    # Verify final state is consistent
    final = api_v2.get(f'/users/{user_id}').json()
    assert final['bio'] in ['v1 bio', 'v2 bio']  # One of them
```

### 8.3 Load Tests (Staging Environment)

**Ramp-up simulation** (simulate traffic shift):
```bash
# Week 3: 10% v2
locust -f load_tests/user_service_loadtest.py \
  --host https://staging.example.com \
  --users 1000 \
  --spawn-rate 50 \
  --run-time 1h \
  --split-v1-v2 10  # 10% v2, 90% v1

# Measure:
# - Latency p99 (both v1 & v2)
# - Error rates
# - Database connection pool exhaustion
# - Rate limiter accuracy
```

**Rate limit accuracy**:
```bash
# Verify rate limiter enforces limits correctly
# Make 10 login attempts in 10 seconds from same IP
for i in {1..10}; do
  curl -X POST https://staging.example.com/api/v2/auth/login \
    -d '{"email":"test@example.com", "password":"x"}' \
    -H "X-Forwarded-For: 203.0.113.1"
done

# Expect: 5 successful, 5 × 429 responses
```

### 8.4 Chaos Testing (Disaster Recovery Drills)

**Simulated failures**:
```bash
# 1. Rate limiter (Redis) down
# - Kill Redis pod
# - Verify fallback to in-memory rate limiting
# - Confirm error rate < 0.5%

kubectl delete pod redis-rate-limiter-0

# 2. Database connection pool exhausted
# - Max out connections
# - Verify requests queue instead of failing
# - Measure queue latency

# 3. Validation service slow
# - Add 5s delay to password validation
# - Verify timeouts don't cascade
# - Check circuit breaker

# 4. Partial network partition (v1 ↔ v2 services can't communicate)
# - Cut service mesh route
# - Verify each version operates independently
# - Monitor no cross-version state corruption
```

---

## 9. Risk Mitigation Checklist

### Pre-Rollout (Weeks 1-2)
- [ ] **Code review**: v2 implementation reviewed by 2+ senior engineers
- [ ] **Security scan**: SAST, dependency scan (npm audit), OWASP Top 10 review
- [ ] **Database schema validated**: No migrations that lock tables
- [ ] **Staging tests pass**: All 50+ integration tests passing
- [ ] **Load test results reviewed**: p99 latency < 500ms at 10K QPS
- [ ] **Runbook drafted**: Step-by-step incident response document
- [ ] **On-call rotation updated**: Alert routing configured
- [ ] **Monitoring dashboards live**: v1 & v2 metrics separated

### During Rollout (Weeks 3-8)
- [ ] **Daily standup**: v2 error rate, latency, validation failures reviewed
- [ ] **Weekly migration review**: Traffic split, client adoption, partner status
- [ ] **Incident response drill**: Simulate Level 1-2 rollback (no real traffic impact)
- [ ] **Partner check-ins**: Confirm pagination handling, error responses working
- [ ] **Database monitoring**: Lock contention, query plans, index usage
- [ ] **Security monitoring**: Rate limit bypass attempts, auth anomalies

### Pre-Sunset (Weeks 9-12)
- [ ] **V1 support ticket**: Announce sunset date, provide migration guide
- [ ] **Dry-run shutdown**: Turn off v1 for 1 hour in staging (measure impact)
- [ ] **V1 dependency audit**: Any internal tools still hitting v1? (update them)
- [ ] **Final client survey**: 1:1 outreach to remaining v1 users
- [ ] **Rollback runbook tested**: Start v1 again, verify it works after shutdown

### Post-Sunset (After Week 12)
- [ ] **Decommission v1 code**: Delete branch, remove from CI/CD
- [ ] **Archive v1 API docs**: Store as read-only GitHub release
- [ ] **Database cleanup**: Remove `created_via_version` column (no longer needed)
- [ ] **Incident post-mortem**: Document any issues encountered, lessons learned

---

## 10. Timeline & Milestones

```
Week 1-2:   FOUNDATION
  ├─ Implement v2 endpoints
  ├─ Deploy Redis, configure rate limiting
  ├─ Set up monitoring, load balancer routing
  └─ Internal + partner beta (5% traffic)

Week 3:     GA (General Availability)
  ├─ Launch v2 publicly
  ├─ Shift to 10% v2 traffic
  └─ Begin metrics tracking

Week 4:     25% v2 Traffic
  ├─ A/B compatibility tests
  ├─ Partner progress check-in
  └─ Any rollback? Re-baseline

Week 5:     50% v2 Traffic (Split-Brain)
  ├─ Dual-write audit logging
  ├─ Database performance review
  └─ Load test at 50% split

Week 6:     75% v2 Traffic
  ├─ v1 traffic declining (holdouts)
  ├─ Identify & support stragglers
  └─ Security audit of v2 in production

Week 7:     95% v2 Traffic + V1 Deprecation Headers
  ├─ Announce 6-week sunset notice
  ├─ Partner migration deadline
  └─ v1 enters maintenance mode

Week 8:     ~99% v2 Traffic
  ├─ v1 traffic < 1%
  ├─ Confirm all critical partners migrated
  └─ Plan v1 shutdown

Weeks 9-11: STABILIZATION
  ├─ v1 frozen (no new features)
  ├─ v2 maintenance + optimization
  └─ Prepare decommission runbook

Week 12:    SUNSET PLANNING
  ├─ Announce June 18 v1 shutdown date
  ├─ Dry-run v1 decommission (1-hour outage in staging)
  └─ Final v1 client outreach

Week 13+:   (Into June)
  ├─ June 17: Final v1 warning
  ├─ June 18: Shutdown v1, retire servers
  └─ Post-mortem: Document migration learnings
```

---

## 11. Communication Plan

### 11.1 Client Notifications

**Internal (Week 1)**:
- Email: Engineering team → "v2 API now in beta, opt-in testing needed"
- Slack: #engineering-announces → Weekly status updates

**External (Week 3)**:
- Blog post: "v2 API now available—better pagination, rate limiting, errors"
- Email: All API users → v2 is live, migration guide, docs link

**Critical Notice (Week 7)**:
- Subject: **"Important: v1 API sunset June 18, 2026"**
- Content:
  - v1 stops June 18 (6 weeks notice)
  - v2 is production-ready, all clients should migrate
  - Link to migration guide + examples
  - Support: support@example.com for questions
- Send to: All v1 API keys (track via audit log), 8 known partners

**Final Warning (Week 12)**:
- Subject: **"URGENT: v1 API sunset in 1 day"**
- Content: v1 shuts down tomorrow, if you're still on v1, your integration will break
- Send to: Any remaining v1 traffic sources (should be ~0)

### 11.2 Partner Escalation Contacts

| Partner | Contact | Tech Lead | Timeline |
|---|---|---|---|
| CRM Integration Inc | sales@crm.example | bob@crm.example | Week 4 check-in |
| Analytics Dashboard Co | support@analytics.example | alice@analytics.example | Week 6 check-in |
| HR System | admin@hrsystem.example | devops@hrsystem.example | Week 8 check-in |
| ... | ... | ... | ... |

**Partner migration support**:
- Week 4: "We're rolling out v2, available now—no action needed yet"
- Week 6: "50% of traffic on v2, please test in your staging environment"
- Week 8: "v1 sunset in 10 weeks, migration guide attached, let's schedule a call"
- Week 11: "Final check: are you ready for June 18 shutdown?"
- Week 12: "v1 shutting down tomorrow, please switch to v2 immediately"

---

## 12. Success Criteria

**Migration is successful if**:

✅ **Availability**: 99.9% uptime (both v1 & v2) during entire transition
✅ **Data integrity**: Zero data loss, zero inconsistencies between v1 & v2
✅ **Performance**: v2 latency p99 ≤ 500ms (vs. v1 baseline 300ms), acceptable overhead
✅ **Security**: Zero successful rate limit bypasses, zero auth vulnerabilities
✅ **Client compatibility**: 100% of critical partners migrated by week 8, 99%+ by shutdown
✅ **Incident response**: < 5 min to detect issues, < 15 min to rollback if needed
✅ **Rollback success**: Level 1 rollback tested successfully in staging & production
✅ **Monitoring**: Full observability of v1 & v2 traffic, no blind spots
✅ **Documentation**: Up-to-date API docs, migration guides, incident runbooks
✅ **Stakeholder confidence**: No escalations, zero surprise outages

---

## 13. Appendix: Key Documents

### A. Runbooks (To Be Created)

- `RUNBOOK_LEVEL_1_ROLLBACK.md` — Traffic reroute (5 min)
- `RUNBOOK_LEVEL_2_ROLLBACK.md` — Code rollback (15 min)
- `RUNBOOK_RATE_LIMIT_FAILURE.md` — Rate limiter down, fallback to in-memory
- `RUNBOOK_DATABASE_DIVERGENCE.md` — v1 & v2 data out of sync, recovery steps
- `RUNBOOK_PARTNER_INTEGRATION_BREAK.md` — Partner reports v2 integration failure
- `RUNBOOK_AUTHENTICATION_OUTAGE.md` — Auth service down, affects both v1 & v2

### B. Configuration Examples

**Rate limiting per-endpoint**:
```yaml
rate_limits:
  endpoints:
    - path: "POST /auth/login"
      limit: 5
      window_seconds: 900  # 15 min
    - path: "POST /users"
      limit: 10
      window_seconds: 3600  # 1 hour
    - path: "GET /users/:id"
      limit: 100
      window_seconds: 60   # 1 min
```

**Feature flags** (control v2 rollout):
```yaml
feature_flags:
  v2_api_enabled: true
  v2_rate_limiting_enabled: true
  v2_validation_strict: false  # Soft validate Week 1-3, strict Week 4+
  v2_pagination_required: false  # Warn Week 1-4, enforce Week 5+
  rollback_v2_on_error_rate: true  # Auto-rollback if > 1% errors
```

### C. Database Queries for Monitoring

**Track v1 vs v2 traffic**:
```sql
SELECT
  DATE(timestamp) AS date,
  api_version,
  endpoint,
  COUNT(*) AS request_count,
  SUM(CASE WHEN status_code >= 400 THEN 1 ELSE 0 END) AS error_count,
  PERCENTILE_CONT(0.99) WITHIN GROUP (ORDER BY duration_ms) AS p99_latency_ms
FROM request_logs
WHERE timestamp >= DATE_SUB(NOW(), INTERVAL 7 DAY)
GROUP BY DATE(timestamp), api_version, endpoint
ORDER BY date DESC, api_version;
```

**Track rate limit trigger accuracy**:
```sql
SELECT
  rate_limit_rule,
  COUNT(*) AS times_triggered,
  COUNT(DISTINCT client_ip) AS unique_ips,
  AVG(requests_before_limit) AS avg_requests_before_limit
FROM rate_limit_events
WHERE timestamp >= DATE_SUB(NOW(), INTERVAL 1 DAY)
GROUP BY rate_limit_rule
ORDER BY times_triggered DESC;
```

**Identify pagination issues**:
```sql
-- Find users who exported v2 paginated data, check for gaps
SELECT
  export_id,
  COUNT(*) AS total_users_exported,
  MAX(user_created_at) - MIN(user_created_at) AS date_range,
  COUNT(*) !=
    (SELECT COUNT(*) FROM users u
     WHERE u.created_at BETWEEN min_date AND max_date) AS has_gaps
FROM user_exports
WHERE api_version = 'v2' AND export_date >= '2026-03-18'
GROUP BY export_id
HAVING has_gaps = true;
```

---

## 14. Frequently Asked Questions (FAQ)

**Q: What if v2 validation breaks existing clients?**
A: Week 1-3: soft validation (warnings, no rejection). Week 4+: hard validation. If > 2% rejection rate, roll back validation to soft and investigate.

**Q: How do we handle the 3-month window if critical bugs are found late?**
A:
- Week 1-8: Easy to rollback, push fix, re-enable
- Week 9-12: If bug found, announce extended support window (push v1 sunset to Q3)
- Post-June 18: Only for critical security issues (maintain v1 security patch branch)

**Q: Will partners need to change their code to migrate to v2?**
A: **Minimally**:
- If using `/api/v1/users` (list all): Must change to handle pagination
- If using specific endpoints (auth, profile): No code change, just URL update `/v1/` → `/v2/`
- If handling error responses: v2 errors are more detailed (backward compatible, just more fields)

**Q: What if a partner can't migrate in 3 months?**
A:
- Escalate to sales/support by Week 8
- Negotiate extended timeline (Month 4?)
- If critical partner, consider maintaining v1 API longer (communicate trade-offs)
- Do not let undefined partners block shutdown—set firm deadline

**Q: How do we ensure rate limiting doesn't accidentally block legitimate users?**
A:
- Start with generous limits (10× expected peak)
- Monitor "legitimate" users hitting limits (e.g., bulk exports)
- Create allowlist for known high-volume users
- Provide API key-based rate limits (separate from IP-based)

**Q: Can we do this in less than 3 months?**
A: **Not recommended**. 3 months is conservative to ensure:
- Full test coverage of all client scenarios
- Time to identify and fix edge cases (pagination, validation, rate limiting)
- Partner migration without surprises
- Organizational alignment (marketing, support, sales)
- If on aggressive timeline, reduce partner count or pre-migrate partners manually

**Q: What about database schema migrations?**
A: v1 & v2 share the same database schema (no breaking migrations during transition). Any schema changes (e.g., add `created_via_version` column) must be non-blocking:
```sql
-- Add column with default, no lock
ALTER TABLE users ADD COLUMN created_via_version VARCHAR(2) DEFAULT 'v1';
-- Make nullable to avoid v1 issues with missing data
ALTER TABLE users MODIFY created_via_version VARCHAR(2) NULL;
```

---

## 15. Conclusion

This 3-month migration plan prioritizes **safety over speed**, with multiple rollback mechanisms, comprehensive monitoring, and clear success criteria. Key risk mitigation strategies:

1. **Phased traffic shift**: 10% → 25% → 50% → 75% → 95% (2-week intervals for issue detection)
2. **Three-tier rollback**: Load balancer switch (5 min) → code revert (15 min) → database recovery (2 hours)
3. **Continuous monitoring**: Separate v1/v2 metrics, auto-rollback triggers on error spikes
4. **Partner coordination**: Early opt-in, weekly check-ins, clear sunset communication
5. **Testing rigor**: Unit, integration, load, chaos tests before each ramp phase

**Risk appetite**: HIGH risk tolerance for controlled transition, ZERO risk tolerance for data loss or unplanned downtime.

**Decision points** (stopping criteria):
- Week 1: Any critical bug (security, data loss) → pause GA
- Week 3-8: Error rate > 1% for > 10 min → Level 1 rollback
- Week 9-12: Unable to migrate critical partner → extend v1 support window

**Success metric**: 99.9% uptime, zero data loss, 99%+ client migration by shutdown date.
