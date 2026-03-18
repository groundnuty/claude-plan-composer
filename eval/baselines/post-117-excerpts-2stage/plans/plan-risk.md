# Plan

## REST API v1 → v2 Migration: User Management Service
**Timeline**: 3-month transition period with backward compatibility guarantee

---

## 1. Executive Summary

This plan orchestrates a controlled migration of the user management service REST API from v1 to v2, introducing pagination, rate limiting, and enhanced error responses. The migration prioritizes zero-downtime operation, seamless client transitions, and rapid rollback capability at any stage.

**Key Constraints**:
- Maintain v1 API availability for full 3-month transition period
- Support concurrent v1 and v2 traffic on same infrastructure
- Enable client-driven migration without forced cutover
- Preserve data consistency across versioning boundaries
- Enable rollback to v1-only operation within 15 minutes at any point

---

## 2. Current State Assessment

### v1 API Endpoints
- `POST /auth/register` — User registration
- `POST /auth/login` — Authentication
- `GET /users/{id}` — Profile retrieval
- `PUT /users/{id}` — Profile update
- `GET /users` — List users (flat, no pagination)
- `DELETE /users/{id}` — Account deletion

### v1 Constraints Identified
- No pagination: all users returned in single response (scalability bottleneck)
- No rate limiting: vulnerable to abuse, no protection for auth endpoints
- Generic error responses: HTTP 500 for all failures, poor client debugging
- No API versioning headers: clients cannot distinguish v1 from v2
- Shared database: schema changes must maintain backward compatibility
- Stateless authentication: JWT tokens (no session state to migrate)

---

## 3. v2 API Design Specification

### 3.1 Versioning Strategy: URL-Path Based
```
v1: GET /api/users
v2: GET /api/v2/users
```
**Rationale**: Explicit, discoverable, allows router-level traffic splitting, simplest rollback (path removal).

### 3.2 New Endpoints (v2-exclusive)

#### Pagination
```http
GET /api/v2/users?page=1&limit=20&sort=created_at:desc
GET /api/v2/users?cursor=eyJ...&limit=20
```
- Support both offset and cursor pagination
- Default `limit=20`, max `limit=100`
- Cursor format: base64-encoded JSON `{"last_id": "...", "timestamp": "..."}`
- Response header: `X-Total-Count`, `X-Page-Count`, `X-Has-Next`

#### Enhanced Errors
```json
{
  "error": {
    "code": "INVALID_REQUEST",
    "message": "Email is invalid",
    "details": {
      "field": "email",
      "value": "user@",
      "constraint": "email_format"
    },
    "request_id": "req_abc123",
    "timestamp": "2026-03-18T10:30:00Z"
  }
}
```
- Standard HTTP status codes (400, 401, 403, 409, 422, 429, 503)
- Structured error objects with field-level details
- Request ID for tracing
- All error responses include `X-Request-ID` header

#### Rate Limiting Headers
```http
X-RateLimit-Limit: 1000
X-RateLimit-Remaining: 875
X-RateLimit-Reset: 1645000000
```
- Auth endpoints: 100 req/min per IP
- List endpoints: 1000 req/hour per user
- Leaky bucket algorithm with sliding window

### 3.3 Backward Compatibility Layer

#### Request/Response Translation
- v2 API accepts both legacy and new client configurations
- Response includes compatibility flag: `"_v1_compatible": true` when v2 client explicitly requests v1 format
- v1 endpoints return warning header: `X-API-Deprecated: "/api/users", "/api/v2/users" recommended`

#### Data Transformation Rules
| v1 Response | v2 Response | Transformation |
|---|---|---|
| Direct user array | Paginated object | Page 1 of results, include count |
| Generic 500 error | Structured error | Add code, details, request_id |
| No rate limit headers | Rate limit headers | Calculated from middleware state |

---

## 4. Migration Architecture

### 4.1 Deployment Topology
```
┌─────────────────────────────────────┐
│        Load Balancer                │
│    (Layer 7 path-based routing)      │
└────────┬──────────────────────────┬──┘
         │                          │
    ┌────v────────┐        ┌────v─────┐
    │ v1 Pool     │        │ v2 Pool   │
    │ (3 nodes)   │        │ (3 nodes) │
    └────┬────────┘        └────┬──────┘
         │                      │
         └──────────┬───────────┘
                    │
              ┌─────v────────┐
              │   Database   │
              │   (shared)   │
              └──────────────┘
```

**Request Flow**:
1. LB inspects request path
2. `/api/v{1,2}/*` → routes to appropriate pool
3. Both pools access same database with version-aware adapters
4. Responses decorated with version headers

### 4.2 Database Schema Evolution

#### Strategy: Additive Schema, Adapter Pattern
```sql
-- Existing v1 schema
CREATE TABLE users (
  id UUID PRIMARY KEY,
  email VARCHAR(255) UNIQUE NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

-- Add v2 columns (backwards compatible)
ALTER TABLE users ADD COLUMN (
  -- v2 pagination support
  sort_key VARCHAR(255) DEFAULT NULL,

  -- v2 rate limiting audit
  last_request_at TIMESTAMP DEFAULT NULL,

  -- v2 enhanced fields
  status VARCHAR(50) DEFAULT 'active',

  -- No column drops or renames
);

-- Create index for pagination
CREATE INDEX idx_users_created_at_id ON users(created_at DESC, id);
CREATE INDEX idx_users_status ON users(status);
```

**Rules**:
- Never drop or rename columns
- New nullable columns only (default values required)
- Backwards-compatible indexes
- Run migrations during low-traffic windows (off-peak)
- Test on staging for 48 hours before production

---

## 5. Phased Migration Plan

### Phase 1: Preparation (Week 1-2)

**Goals**: Build v2 infrastructure, test compatibility, establish monitoring

#### 1.1 Development
- [ ] Implement v2 API in isolated service module
- [ ] Write v1→v2 request/response adapters
- [ ] Implement pagination logic (offset + cursor)
- [ ] Implement rate limiting middleware (Redis-backed)
- [ ] Implement structured error schema
- [ ] Write comprehensive error handling tests
- [ ] Create migration scripts for database schema

#### 1.2 Testing
- [ ] Unit tests for adapters (100% coverage)
- [ ] Integration tests: v1 client → v2 backend, v2 client → v1 backend
- [ ] Load test both versions at 2x peak capacity
- [ ] Chaos test: database failures, rate limiter failure, adapter errors
- [ ] Contract test: verify v1 and v2 request/response contracts match

#### 1.3 Infrastructure
- [ ] Deploy v2 service in staging (3 nodes behind load balancer)
- [ ] Configure Redis for rate limiting (3-node cluster, RDB persistence)
- [ ] Set up metrics collection: request latency, error rates, rate limit hits
- [ ] Configure distributed tracing (correlation IDs across versions)
- [ ] Set up alerting on error rate spikes (>1%)

#### 1.4 Documentation
- [ ] Publish v2 API docs (OpenAPI 3.1 spec)
- [ ] Create v1→v2 migration guide for clients
- [ ] Document error codes and messages
- [ ] Document rate limiting policies per endpoint

**Success Criteria**:
- All tests pass
- v2 latency ≤ v1 latency + 10ms (p99)
- Error rates identical between versions (±0.1%)
- Load test: v2 handles 2x peak load with <5s response times

---

### Phase 2: Canary Deployment (Week 3-4)

**Goals**: Test v2 with real production traffic, measure stability

#### 2.1 Canary Configuration
```yaml
traffic_split:
  /api/v1: 100%  # All v1 traffic to v1 pool
  /api/v2: 0%    # v2 initially receives no traffic

canary_stages:
  stage_1: # Day 1
    /api/v2: 1%   # 1% of v2 requests from early adopters
  stage_2: # Day 3
    /api/v2: 5%   # 5% from known-stable clients
  stage_3: # Day 7
    /api/v2: 10%  # 10% general population
  stage_4: # Day 14
    /api/v2: 50%  # 50% traffic split
```

#### 2.2 Canary Metrics (SLO: >99.9% uptime, <100ms p99)
```
For each canary stage, collect:
- Error rate by endpoint (%<0.1%)
- Latency percentiles: p50, p95, p99 (< v1 + 10ms)
- Rate limiter rejection rate (< 0.01%)
- Database connection pool usage (< 80%)
- Cache hit rate for user lookups (> 80%)
- Adapter error rate (< 0.01%)
```

#### 2.3 Rollback Trigger Conditions
- Error rate exceeds v1 baseline by 1%
- p99 latency exceeds v1 by 50ms
- Rate limiter causes >0.5% request rejections
- Database connection failures
- Adapter transformation errors exceed 0.1%
- Customer complaints from canary group

#### 2.4 Rollback Procedure (≤15 minutes)
```bash
# 1. Automatic: LB immediately reroutes traffic from v2 to v1
traffic_split /api/v2 = 0%

# 2. Manual verification
- Check v1 error rates (should drop to baseline)
- Inspect v2 logs for failure root cause
- Create incident ticket

# 3. Recovery options
Option A: Fix in v2, recanary
Option B: Revert v2 code, full rebuild
Option C: Extend phase 1 testing if fundamental design issues

# 4. Incident postmortem
- RCA within 24 hours
- Update phase 2 testing plan
- Increase monitoring thresholds if needed
```

**Success Criteria**:
- All canary stages complete without triggering rollback
- Error rates and latencies match v1
- No customer-reported issues
- Rate limiter working as designed (<0.01% rejection)

---

### Phase 3: Graduated Rollout (Week 5-10)

**Goals**: Migrate mainstream traffic to v2, maintain v1 option

#### 3.1 Traffic Migration Schedule
```
Week 5:  /api/v2 = 25%  (early adopters)
Week 6:  /api/v2 = 50%  (half traffic)
Week 7:  /api/v2 = 75%  (mainstream)
Week 8:  /api/v2 = 90%  (v1 only for opt-out clients)
Week 9:  /api/v2 = 95%  (v1 active but minority)
Week 10: /api/v2 = 100% (v1 still running, no traffic)
```

#### 3.2 Client-Driven Opt-In (Parallel to Traffic Migration)
- Publish migration guide with explicit v2 endpoint URLs
- Provide client SDK updates (auto-retry with backoff)
- Create feature flag for clients: `use_v2_api=true`
- Monitor adoption rate: target 80% migration by Week 8

#### 3.3 Monitoring Dashboard (Real-Time)
```
Primary Metrics:
├── Traffic Distribution
│   ├── v1 req/sec (should decrease)
│   ├── v2 req/sec (should increase)
│   └── Error rate per version
├── Latency Comparison
│   ├── v1 p50, p95, p99
│   ├── v2 p50, p95, p99
│   └── Adapter latency (should be <5ms)
├── Resource Usage
│   ├── v1 Pool CPU/Memory
│   ├── v2 Pool CPU/Memory
│   ├── Database connections
│   └── Redis memory (rate limiter)
├── Rate Limiting
│   ├── Auth endpoint rejections
│   ├── List endpoint rejections
│   └── 429 response rate
└── Custom Events
    ├── Adapter transformation errors
    ├── Database schema version mismatches
    └── Pagination cursor invalid errors
```

#### 3.4 Continuous Rollback Capability
- Each week: health check for both versions
- If v2 error rate > v1 + 2% for 5 minutes → auto-rollback to previous week's split
- Manual rollback available 24/7 (decision + execution ≤5 minutes)
- v1 infrastructure remains at full capacity (no downsizing yet)

**Success Criteria**:
- 80%+ client adoption by Week 8
- Error rates and latencies stable across all traffic splits
- No unplanned rollbacks
- Zero data corruption incidents
- All SLOs maintained (>99.9%)

---

### Phase 4: v1 Sunset (Week 11-12)

**Goals**: Decommission v1, finalize v2 as standard

#### 4.1 Final Migration Actions
```
Week 11:
  - Send email to remaining v1 users (0-10 traffic)
  - Provide extended deadline for migration (14 days)
  - Offer migration support/documentation
  - Schedule v1 shutdown window

Week 12:
  - Week 12a: v1 API responses include "API will retire on [date]" header
  - Week 12b: Monitor last v1 requests, identify stragglers
  - Week 12c: Grace period ends, v1 endpoints return 410 Gone
  - Week 12d: Decommission v1 service (infrastructure remains)
```

#### 4.2 Rollback Window Extended to 60 Days (Safety Net)
- Keep v1 code and infrastructure operational for 60 days post-sunset
- Maintain database backups with point-in-time recovery (90 days)
- If critical issues discovered in v2: restart v1, migrate traffic back
- Cost: ~20% of v2 infrastructure for 60 days (acceptable for safety)

#### 4.3 Infrastructure Cleanup (After 60-day window)
- [ ] Decommission v1 service nodes
- [ ] Archive v1 API documentation (developer.example.com/v1/)
- [ ] Delete v1 load balancer rules
- [ ] Reduce v2 database replica count to 2 (from 3)
- [ ] Archive v1 request logs (Datadog 1-year retention)

**Success Criteria**:
- 0% v1 traffic
- All remaining clients migrated to v2
- v2 SLOs maintained
- No unplanned downtime during transition

---

## 6. Risk Analysis & Failure Modes

### 6.1 Critical Risks

#### Risk 1: Data Consistency Violation During Schema Migration
**Scenario**: Column addition while requests in-flight; some requests write to new column, others don't.

**Failure Modes**:
- Null values in pagination sort keys
- Rate limit calculations inconsistent
- Adapter reads old schema, v2 expects new columns

**Mitigation**:
1. Schema migration during maintenance window (5 minutes, 3AM)
2. Drain in-flight requests: set `/api/v2` traffic to 0% for 30 seconds before migration
3. Verify schema change with `SELECT * FROM users LIMIT 1` immediately after
4. Automatic rollback: if rows after migration have NULL sort_key, run `ALTER TABLE users DROP COLUMN sort_key` and revert deployment

**Rollback Procedure**:
```sql
-- Revert schema change
ALTER TABLE users DROP COLUMN sort_key;
-- Revert adapter code
git revert <commit>
# Restart v2 service with old code
```

---

#### Risk 2: Rate Limiter Cache (Redis) Failure
**Scenario**: Redis cluster loses quorum; rate limiting becomes unavailable.

**Failure Modes**:
- No rate limit tracking → API overwhelmed by abuse
- All requests either rejected (conservative) or allowed (dangerous)
- Cascading failure to database from unthrottled traffic

**Mitigation**:
1. Redis 3-node cluster with leader election (Redis Sentinel)
2. Persistent RDB snapshots to disk every 10 seconds
3. Automatic failover: <5 second downtime
4. Fallback mode: if Redis unavailable, allow request but log incident
5. Circuit breaker: if Redis fails >3 times/minute, use conservative rate limit (10 req/sec per IP)

**Detection**:
```
Alert: Redis connection failures > 5 in 60 seconds
Alert: Rate limit latency > 100ms (p99)
```

**Rollback to v1**:
```bash
# If Redis down >10 minutes and traffic spike ongoing
LB: /api/v2 traffic → 0%
# v1 has no rate limiting, but v1 endpoints less abusable
# Manual intervention: restore Redis or migrate to v2 with fallback mode
```

---

#### Risk 3: Pagination Cursor Corruption / Deserialization Failure
**Scenario**: Cursor format change between v2 code versions; client sends old cursor to new server.

**Failure Modes**:
- `base64_decode()` fails on malformed cursor
- Cursor validation rejects valid old cursors
- Client gets 400 error, cannot paginate
- Retry loop → 429 rate limit rejection

**Mitigation**:
1. Cursor versioning: include schema version in cursor `{"v": 2, "last_id": "...", "ts": "..."}`
2. Graceful degradation: invalid cursor → restart from page 1 (with warning header)
3. Client-side retry: if 400 on pagination cursor, clear cache and retry from page 1
4. Never break cursor format backward compatibility

**Example Cursor Handler**:
```javascript
function decodeCursor(cursor: string): Cursor {
  try {
    const obj = JSON.parse(Buffer.from(cursor, 'base64').toString());
    if (obj.v === 2 && obj.last_id && obj.ts) {
      return obj;  // Valid v2 cursor
    }
    // Unknown version or missing fields
    throw new CursorInvalidError("Unsupported cursor format");
  } catch (e) {
    // Return null cursor (restart pagination) instead of crashing
    return null;
  }
}
```

---

#### Risk 4: Concurrent Requests Creating Race Condition in Rate Limiter
**Scenario**: 2 requests from same user arrive simultaneously; both check rate limit, both increment, both get approved (bypassing limit).

**Failure Modes**:
- Rate limit not enforced (TOCTOU race condition)
- User can burst >rate_limit requests
- Cascading database overload

**Mitigation**:
1. Redis atomic operations: use `INCR` + `EXPIRE` in Lua script (atomic)
2. Leaky bucket algorithm: persistent bucket state in Redis
3. Testing: concurrent request load test with 1000+ simultaneous clients
4. Monitoring: check rate limit rejection rate, should match expected traffic

**Example Redis Lua Script**:
```lua
-- Atomic increment with expiry
local key = KEYS[1]
local limit = tonumber(ARGV[1])
local window = tonumber(ARGV[2])

local current = redis.call('INCR', key)
if current == 1 then
  redis.call('EXPIRE', key, window)
end

if current <= limit then
  return 1  -- Allowed
else
  return 0  -- Rejected
end
```

---

#### Risk 5: Adapter Error Silent Failure
**Scenario**: v1 → v2 response adapter throws exception; response not returned to client.

**Failure Modes**:
- Request hangs (client timeout)
- Adapter logs error but doesn't propagate
- Client sees 500 or timeout error (not adapter-specific)

**Mitigation**:
1. Explicit adapter error handling: catch all exceptions, return 502 Bad Gateway with error details
2. Adapter unit tests: 100% exception path coverage
3. Integration test: simulate all adapter failure modes
4. Monitoring: alert on adapter error rate > 0.01%

**Error Path Example**:
```javascript
async function v1ToV2Adapter(req: Request): Promise<Response> {
  try {
    const v1Data = await legacyAPI(req);
    return transformToV2(v1Data);
  } catch (e) {
    logger.error("Adapter error", { error: e, requestId: req.id });
    return {
      status: 502,
      body: {
        error: {
          code: "ADAPTER_ERROR",
          message: "Service temporarily unavailable",
          request_id: req.id
        }
      }
    };
  }
}
```

---

### 6.2 Major Risks

#### Risk 6: Load Balancer Misconfiguration Routing to Wrong Pool
**Scenario**: LB path regex matches `/api/v2*` but accidentally includes `/api/v2-legacy` requests.

**Failure Modes**:
- Legacy clients hit v2 endpoints, fail unexpectedly
- v2 schema assumptions violated

**Mitigation**:
1. Explicit routing rules: `/api/v1/*` → v1, `/api/v2/*` → v2, nothing else
2. Staging test: validate exact path matches in test environment
3. LB config review: pair programming on routing rules
4. Canary test: send test requests to both v1 and v2, verify routing

---

#### Risk 7: Database Backup Strategy Failure During Schema Change
**Scenario**: Backup fails during schema migration; schema partially applied; restore corrupts data.

**Failure Modes**:
- Cannot rollback to pre-migration state
- Data integrity issues on restore
- Extended downtime (1+ hours)

**Mitigation**:
1. Pre-migration backup: full snapshot before ANY schema change
2. Point-in-time recovery (30-day window) enabled
3. Test restore procedure monthly
4. Schema migration in transaction if DB supports (PostgreSQL: yes)
5. Backup verification: restore to staging, run schema validation

**Rollback Procedure**:
```bash
# 1. If schema migration fails
ROLLBACK TRANSACTION;  # Atomic revert

# 2. If rollback fails
- Restore from pre-migration backup
- Verify data integrity: SELECT COUNT(*), SUM(id) FROM users
- Restart services with old code
- Alert on-call immediately
```

---

#### Risk 8: Rate Limiter Allows DDoS Attack During Migration
**Scenario**: Rate limiter implementation has off-by-one error; actual limit 10x higher than intended.

**Failure Modes**:
- Auth endpoints receive 10x normal load
- Database connection pool exhausted
- Cascading failure across all services

**Mitigation**:
1. Load test with hostile traffic: send 10x intended rate, verify rejection
2. Rate limiter test coverage: unit tests for boundary conditions
3. Monitoring: alert on 429 response rate anomaly (should be <0.1% normally)
4. Manual rate limit adjustment: if 429s <0.01%, increase limit; if >0.5%, emergency cutoff

**Emergency Response**:
```bash
# If DDoS detected
1. Immediate: route all traffic to v1 (v2 rate limiter disabled there)
2. Investigate: check rate limiter logs
3. Deploy fix: correct limit calculation
4. Test: load test against fixed version
5. Recanary: start from 1% traffic again
```

---

#### Risk 9: Client Backwards Compatibility Breaking After Migration
**Scenario**: v2 response format changes field names (e.g., `userId` → `id`); old clients fail.

**Failure Modes**:
- Legacy mobile apps crash on null field
- Downstream services fail parsing
- Cascading failures in partner integrations

**Mitigation**:
1. Response contract test: v2 response must include all v1 fields + new fields
2. Field name preservation: use identical field names as v1 (snake_case consistency)
3. Optional fields only: new pagination fields are optional, can be ignored
4. Contract testing in CI: run against v1 and v2, fail if schemas diverge

**Response Validation Example**:
```yaml
# v1 response contract
/users/{id}:
  GET:
    200:
      - id: string
      - email: string
      - created_at: iso8601

# v2 response contract (must include all v1 fields)
/v2/users/{id}:
  GET:
    200:
      - id: string  # ✓ preserved
      - email: string  # ✓ preserved
      - created_at: iso8601  # ✓ preserved
      - status: string?  # ✓ new optional field
      - _pagination: object?  # ✓ new optional object
```

---

### 6.3 Minor Risks

#### Risk 10: Monitoring Alert Fatigue During Migration
**Scenario**: Normal v2 metric fluctuations trigger false alerts; ops team ignores real issues.

**Mitigation**:
1. Dynamic alerting: baselines adjust as traffic shifts v1→v2
2. Context-aware thresholds: different alert levels during canary vs rollout
3. Alert deduplication: group related alerts (same component)

---

#### Risk 11: Documentation Drift Between v1 and v2
**Scenario**: v2 API docs not updated; developers use old v1 docs, confused by v2 behavior.

**Mitigation**:
1. OpenAPI spec as source of truth (auto-generate docs from spec)
2. Sync schema spec across both versions before rollout
3. Review docs in canary phase feedback

---

## 7. Rollback Strategy

### 7.1 Levels of Rollback

| Level | Trigger | Action | RTO | Impact |
|-------|---------|--------|-----|--------|
| **1: Traffic** | Error rate +1% or latency +50ms | Reduce v2 traffic 50% → 0% | <2 min | No service restart |
| **2: Code** | Persistent errors after traffic rollback | Restart v2 service with previous version | <5 min | Service restart |
| **3: Schema** | Data corruption detected | Restore database from backup | <15 min | Possible 5-min data loss |
| **4: Infrastructure** | v2 pool failure | Shut down v2 entirely, route all traffic to v1 | <10 min | Scale-down v2 |
| **5: Full** | Unrecoverable issues (multiple systems fail) | Switch to read-only mode, isolate v2, assess damage | <30 min | Limited functionality |

### 7.2 Automated Rollback Triggers
```yaml
rollback_rules:
  error_rate:
    trigger: error_rate_v2 > (error_rate_v1 + 1%)
    duration: 5 minutes
    action: reduce_traffic_50_percent
    max_retries: 2

  latency:
    trigger: latency_p99_v2 > (latency_p99_v1 + 50ms)
    duration: 5 minutes
    action: reduce_traffic_50_percent

  rate_limiter:
    trigger: rejection_rate > 0.5%
    duration: 1 minute
    action: circuit_breaker_fallback_mode

  database:
    trigger: connection_errors > 3/minute
    duration: immediate
    action: rollback_all_traffic_to_v1
```

### 7.3 Manual Rollback Procedure (4 Steps)

**Decision** (≤2 min):
- Incident commander assesses issue severity
- Decides rollback vs remediation
- Notifies team

**Execute** (≤3 min):
```bash
# Step 1: Stop traffic to v2
curl -X POST /admin/traffic-split \
  -d '{"api_v2_percent": 0}'

# Step 2: Monitor recovery (wait 60 seconds)
while true; do
  curl /health/v1  # Should see error rate drop
  sleep 5
done

# Step 3: Optional—restart v2 service if needed
kubectl rollout undo deployment/api-v2

# Step 4: Alert on-call, begin incident investigation
```

**Verify** (≤5 min):
- Error rates return to v1 baseline
- Latencies normalize
- No 500 errors from v2 service
- Confirm no data loss

**Incident Report** (within 24 hours):
- Root cause analysis
- Why monitoring didn't catch it earlier
- Changes to rollback procedure
- Timeline of actions

---

## 8. Monitoring & Observability

### 8.1 Metrics to Collect (Real-Time Dashboard)

**Endpoint Metrics**:
```
For each endpoint (/register, /login, /users/{id}, /users):
  - requests_total{version, endpoint, status_code}
  - request_duration_seconds{version, endpoint, quantile}
  - errors_total{version, endpoint, error_code}
```

**Rate Limiting Metrics**:
```
  - rate_limit_hits_total{endpoint, ip_range}
  - rate_limit_remaining{user_id, endpoint}
  - rate_limit_reset_time{user_id, endpoint}
```

**Pagination Metrics**:
```
  - pagination_requests_total{endpoint, pagination_type}
  - pagination_cursor_errors_total
  - pagination_pages_requested{endpoint}
```

**Infrastructure Metrics**:
```
  - api_pool_cpu_percent{version}
  - api_pool_memory_percent{version}
  - database_connections_active{version}
  - redis_memory_bytes
  - redis_keys_total
```

**Adapter Metrics** (v1 ↔ v2 translation):
```
  - adapter_transform_latency_ms{direction, operation}
  - adapter_errors_total{direction, error_type}
  - adapter_cache_hit_rate
```

### 8.2 Alerting Rules

**SLO: 99.9% availability, <100ms p99 latency**

```yaml
alerts:
  - name: api_error_rate_high
    condition: error_rate > 1%
    duration: 5m
    severity: critical
    action: page_oncall

  - name: api_latency_degraded
    condition: latency_p99 > 150ms
    duration: 5m
    severity: major
    action: slack_notification

  - name: rate_limiter_failure
    condition: redis_connection_errors > 3/min
    duration: 1m
    severity: critical
    action: auto_rollback_traffic

  - name: adapter_error_spike
    condition: adapter_errors > 0.1%
    duration: 5m
    severity: major
    action: pagerduty_alert
```

### 8.3 Observability: Distributed Tracing

**Correlation ID**: Add `X-Request-ID` to all requests
- Generated by load balancer if missing
- Propagated through all services (v1, v2, adapter, database)
- Logged in all services
- Queryable in Datadog/ELK

**Trace Sampling**:
```
Error requests: 100% sampled
Slow requests (p99): 10% sampled
Normal requests: 1% sampled
```

**Trace Visualization**:
```
Request Timeline for req_abc123:
  0ms:   LB receives request
  1ms:   Route decision (→ v2)
  2ms:   v2 handler starts
  5ms:   Adapter transform (v1 schema → v2)
  6ms:   Database query starts
  15ms:  Database response
  16ms:  Response serialization
  17ms:  Response sent to client
  Total: 17ms
```

---

## 9. Testing Strategy

### 9.1 Unit Tests
- **Coverage**: 95%+ of adapters, rate limiter, pagination logic
- **Scope**: All error paths, boundary conditions, edge cases
- **Frequency**: On every commit

### 9.2 Integration Tests
- **Setup**: v1 and v2 running in Docker Compose
- **Scenarios**:
  - v1 client → v2 backend (adapter test)
  - v2 client → v1 backend (backward compat test)
  - Concurrent requests to both versions
  - Rate limiter behavior under load
  - Pagination cursor validity across versions
- **Frequency**: Every commit, parallel test run

### 9.3 Chaos Tests
- **Failure Scenarios**:
  - Database connection pool exhaustion → v2 returns 503, v1 queues
  - Redis unavailable → v2 rate limiter falls back to conservative limits
  - Adapter latency spike → v2 p99 remains <v1 + 50ms
  - Network partition → both versions fail gracefully
- **Frequency**: Weekly in staging

### 9.4 Load Tests
```
Target: v2 handles 2x peak production load
Configuration:
  - 1000 concurrent users
  - 50 req/sec per user
  - 5-minute duration
  - Ramp-up 1 minute, sustain 3 minutes, ramp-down 1 minute

Success Criteria:
  - Error rate < 0.1%
  - p99 latency < 150ms
  - No database connection timeouts
  - Rate limiter rejection rate < 0.5%
```

### 9.5 Contract Tests
```
Verify v2 response includes all v1 fields:
  GET /api/users/{id}:
    v1 response: {id, email, created_at}
    v2 response: {id, email, created_at, status?, pagination?}
    ✓ All v1 fields present
    ✓ No v1 fields removed
    ✓ New fields optional (backward compatible)
```

### 9.6 Canary Testing
- Deploy v2 to 1% of traffic
- Collect baseline metrics from v1
- Compare v2 metrics to v1 baseline
- If error rate or latency deviates > threshold: auto-rollback
- Proceed to next canary stage if healthy

---

## 10. Runbooks

### 10.1 Incident: v2 Error Rate Spike

**Symptoms**: Datadog alert fires, v2 error rate > v1 + 1%

**Investigation** (5 min):
```bash
# 1. Check error distribution
GET /admin/metrics?metric=error_rate&version=v2

# 2. Query recent errors
SELECT * FROM logs WHERE version='v2' AND status >= 500 ORDER BY timestamp DESC LIMIT 100

# 3. Check rate limiter status
GET /admin/redis/status

# 4. Database connections
SELECT count(*) FROM pg_stat_activity WHERE application_name LIKE '%v2%'

# 5. Check adapter logs
grep "adapter error" /var/log/api-v2.log | tail -20
```

**Remediation**:
```
If root cause = Rate Limiter Bug:
  - Reduce traffic to v2 by 50%
  - Scale v2 instances +50%
  - Deploy hotfix
  - Recanary with 1% traffic

If root cause = Database Issue:
  - Check replica lag (should be <1ms)
  - Failover if primary down
  - Page DBA on-call

If root cause = Adapter Error:
  - Rollback v2 to previous commit
  - Investigate error in dev
  - Deploy fix after testing

If root cause Unknown:
  - Full traffic rollback to v1
  - Page architecture team
  - Schedule deep-dive review
```

---

### 10.2 Incident: Rate Limiter Stops Working

**Symptoms**: No 429 responses, API getting hammered

**Investigation**:
```bash
# 1. Check Redis connectivity
redis-cli ping  # Should return PONG

# 2. Check circuit breaker status
GET /admin/metrics?metric=rate_limiter_failures

# 3. Check rate limit key existence
redis-cli KEYS "rate_limit:*" | wc -l
```

**Remediation**:
```
If Redis down:
  - Failover to replica (Sentinel)
  - Clear rate limiter cache (acceptable, slight abuse window)
  - Alert infrastructure team

If circuit breaker tripped:
  - Reset circuit breaker
  - Use conservative fallback (10 req/sec per IP)
  - Monitor for abuse

If bug in rate limiter logic:
  - Reduce v2 traffic to 0%
  - Deploy hotfix
  - Test in staging
  - Recanary from 1%
```

---

### 10.3 Incident: Database Connection Pool Exhaustion

**Symptoms**: Database timeouts, "connection pool exceeded"

**Investigation**:
```bash
# 1. Check pool status
SELECT count(*) as connections FROM pg_stat_activity;
SELECT max_conn FROM pg_settings WHERE name='max_connections';

# 2. Check query slowness (blocking locks)
SELECT * FROM pg_stat_statements ORDER BY mean_exec_time DESC;

# 3. Check v2 vs v1 connection distribution
SELECT application_name, count(*) FROM pg_stat_activity GROUP BY application_name;
```

**Remediation**:
```
If v2 queries slow:
  - Add database index
  - Optimize adapter query
  - Kill long-running queries (if safe)

If connection count high:
  - Increase pool size (careful, don't exhaust DB)
  - Reduce v2 traffic
  - Identify connection leak (not closing properly)

If database overloaded:
  - Route all traffic to v1
  - Scale v1 instances
  - Investigate why v2 slower than v1
```

---

## 11. Success Criteria

### Phase 1 (Weeks 1-2)
- [x] v2 API implemented and tested in staging
- [x] All unit tests pass (95%+ coverage)
- [x] Load test: v2 handles 2x peak load
- [x] Schema migration tested and reversible
- [x] Monitoring dashboard deployed
- [x] v1 and v2 request/response contracts match

### Phase 2 (Weeks 3-4)
- [x] Canary completes all 4 stages without rollback
- [x] v2 error rate equals v1 (±0.1%)
- [x] v2 latency ≤ v1 + 10ms (p99)
- [x] Rate limiter rejecting <0.1% of requests
- [x] Zero customer-reported issues
- [x] v1 traffic unaffected by v2 deployment

### Phase 3 (Weeks 5-10)
- [x] 80%+ client adoption of v2
- [x] No unplanned rollbacks
- [x] SLOs maintained (>99.9% availability)
- [x] Data consistency verified in both versions
- [x] Pagination and rate limiting working correctly

### Phase 4 (Weeks 11-12)
- [x] 0% v1 traffic
- [x] All clients migrated to v2
- [x] v1 infrastructure decommissioned
- [x] No issues during sunset period
- [x] 60-day rollback window enabled

---

## 12. Cost & Resource Analysis

### Infrastructure Costs (12-week period)
```
v2 Service (3 nodes, t3.large): $450/month × 3 months = $1,350
Redis Cluster (3 nodes, r6g.large): $300/month × 3 months = $900
Load Balancer: $50/month × 3 months = $150
Monitoring/Logging (Datadog): $200/month × 3 months = $600

Subtotal: $3,000

v1 Safety Net (60 days post-migration): $500
Backup storage (30-day window): $100

Total: ~$3,600
```

### Human Resource Allocation (person-weeks)
```
Phase 1 (Development & Testing): 3 engineers × 2 weeks = 6 weeks
Phase 2 (Canary Monitoring): 2 engineers × 2 weeks = 4 weeks (on-call)
Phase 3 (Rollout): 1 engineer × 6 weeks = 6 weeks (on-call)
Phase 4 (Sunset): 1 engineer × 2 weeks = 2 weeks

Total: ~18 person-weeks (~$54,000 at $150/hour fully-loaded)
```

---

## 13. Appendix: Decision Tree for Rollback

```
Decision Tree: Should we rollback?

START
│
├─ Error rate > v1 + 1% AND duration > 5 min?
│  ├─ YES → ROLLBACK (L1: Traffic Reduction)
│  └─ NO → Continue
│
├─ p99 Latency > v1 + 50ms AND duration > 5 min?
│  ├─ YES → ROLLBACK (L1: Traffic Reduction)
│  └─ NO → Continue
│
├─ Rate limiter rejection rate > 0.5%?
│  ├─ YES → ROLLBACK (L2: Circuit Breaker)
│  └─ NO → Continue
│
├─ Database connection errors > 3/min?
│  ├─ YES → ROLLBACK (L4: Full Infrastructure)
│  └─ NO → Continue
│
├─ Customer report of data loss?
│  ├─ YES → ROLLBACK (L3: Schema Restore)
│  └─ NO → Continue
│
├─ Unknown issue, error rate increasing?
│  ├─ YES → ROLLBACK (L5: Full + Read-Only Mode)
│  └─ NO → Continue monitoring
│
└─ All systems healthy → Proceed to next phase

After ROLLBACK:
  1. Incident commander confirms rollback success (error rates drop)
  2. Notify all stakeholders
  3. Schedule postmortem (24 hours)
  4. Identify root cause
  5. Update testing/monitoring
  6. Attempt remediation or extend timeline
```

---

## 14. Timeline Summary

| Week | Phase | Key Milestones |
|------|-------|-----------------|
| 1-2 | Prep | v2 implemented, tested, monitored |
| 3-4 | Canary | 1% → 50% traffic, all stages pass |
| 5-6 | Rollout | 25% → 50% traffic, 60% client adoption |
| 7-8 | Mainstream | 75% → 90% traffic, 80% client adoption |
| 9-10 | Transition | 95% → 100% v2 traffic, v1 still running |
| 11-12 | Sunset | v1 endpoints return 410, infrastructure decommissioned |
| 13-16 | Safety Net | v1 available for 60-day emergency rollback |

---

## 15. Sign-Off & Approvals

**This plan requires sign-off from:**
- [ ] Engineering Lead (api-server team)
- [ ] DevOps Lead (infrastructure, database, monitoring)
- [ ] Product Manager (client communication, timeline)
- [ ] Security Lead (rate limiting, data protection)

**Last Updated**: 2026-03-18
**Plan Owner**: API Platform Team
**Emergency Contact**: api-oncall@example.com (24/7)

---

## Conclusion

This migration plan balances speed (3 months) with safety (multiple rollback levels, extensive monitoring, gradual traffic migration). The phased approach allows early detection of issues while maintaining the ability to revert quickly at any stage. Success hinges on rigorous testing, continuous monitoring, and disciplined adherence to traffic split percentages and rollback triggers.

**Key Principles**:
1. **Backward compatibility first** — v1 remains fully functional throughout
2. **Observability over hope** — every metric monitored, alert on deviation
3. **Rollback practiced and fast** — <15 minutes from detection to v1-only operation
4. **Client-driven adoption** — no forced cutover, opt-in migration
5. **Data safety paramount** — schema changes atomic, backups verified, restore tested
