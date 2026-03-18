# Plan: User Management Service REST API v1→v2 Migration

## Executive Summary

This plan outlines a phased migration of the User Management Service from REST API v1 to v2 over a 3-month period with zero-downtime deployment and full backward compatibility. The migration introduces pagination, rate limiting, and enhanced error handling while maintaining dual-stack operation to minimize customer impact and enable rapid rollback if critical issues emerge.

**Risk Level**: Medium-High | **Blast Radius**: All API consumers | **Recovery Priority**: Critical

---

## Current State (v1 Analysis)

### Existing API Surface
- **User Registration**: `POST /api/v1/users`
- **Authentication**: `POST /api/v1/auth/login`, `POST /api/v1/auth/logout`
- **Profile Management**: `GET /api/v1/users/{id}`, `PUT /api/v1/users/{id}`, `DELETE /api/v1/users/{id}`
- **User List**: `GET /api/v1/users` (no pagination)

### Known Constraints
- No pagination: all list endpoints return complete results (unbounded response sizes)
- No rate limiting: susceptible to abuse and DDoS
- Error responses: inconsistent format, limited context (HTTP status only)
- No versioning strategy: clients tightly coupled to implementation details
- Database queries: N+1 patterns on list endpoints
- No API deprecation path: breaking changes force immediate client updates

---

## Target State (v2 Features)

### New Capabilities
1. **Pagination**: cursor-based and offset-based options
   - Default page size: 50, max 500
   - Cursor format: base64-encoded opaque tokens
   - Prev/next/first/last links in response

2. **Rate Limiting**:
   - Per-client (API key or IP): 1000 requests/hour (burst: 100/minute)
   - Per-endpoint: tailored limits (auth: 10/minute, list: 100/minute)
   - Response headers: `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`

3. **Enhanced Error Responses**:
   - Structured JSON: `{ error: { code, message, details, timestamp, request_id } }`
   - Correlation IDs: all responses include request tracking
   - Field-level validation errors with hints
   - Documentation links in error responses

### Backward Compatibility Guarantee
- v1 endpoints remain operational throughout 3-month transition
- No silent behavior changes in v1 (no v2 features auto-applied)
- Deprecation warnings in v1 response headers
- Grace period: 3 months before v1 shutdown

---

## Migration Strategy

### Dual-Stack Architecture

```
┌─────────────────────────────────────────────────┐
│           API Gateway / Load Balancer           │
├─────────────────────────────────────────────────┤
│  Router: /api/v1/* → Legacy Service (Blue)    │
│  Router: /api/v2/* → New Service (Green)      │
│  Router: /api/health, /metrics → Both         │
└─────────────────────────────────────────────────┘
     ↓                                    ↓
 ┌───────────────────────────┐   ┌──────────────────────┐
 │ v1 Service (Legacy Stack) │   │ v2 Service (New TS)  │
 │ - Existing DB schema      │   │ - Migration pending  │
 │ - No versioning logic     │   │ - Feature flags      │
 │ - Fast rollback target    │   │ - Shadow mode        │
 └───────────────────────────┘   └──────────────────────┘
     ↓                                    ↓
 ┌─────────────────────────────────────────────────┐
 │         Shared Database (Coordinated)          │
 │   - Version-agnostic schema v3 (union schema)  │
 │   - Compatibility layer for both services      │
 └─────────────────────────────────────────────────┘
```

---

## Phase 1: Foundation & Preparation (Week 1-3)

### 1.1 Database Schema Evolution (Non-Breaking)

**Database Versioning**:
```sql
-- Add columns without breaking v1
ALTER TABLE users ADD COLUMN api_version_first_seen VARCHAR(10) DEFAULT 'v1';
ALTER TABLE users ADD COLUMN pagination_last_cursor BIGINT NULL;
ALTER TABLE users ADD COLUMN rate_limit_key VARCHAR(255) UNIQUE NULL;
ALTER TABLE audit_log ADD COLUMN request_id UUID NOT NULL;

-- Create indexes for new queries
CREATE INDEX idx_users_created_at ON users(created_at DESC);
CREATE INDEX idx_audit_log_request_id ON audit_log(request_id);
```

**Backward Compatibility**:
- v1 service queries existing columns only (no awareness of new fields)
- New columns nullable, with sensible defaults
- No schema locks during deployment
- Rollback: DROP new columns (backward compatible)

### 1.2 Infrastructure Setup

**v2 Service Environment**:
- Separate compute cluster (blue-green ready)
- Dedicated logging/tracing namespace
- Isolated Redis instance for rate limiting (hot standby)
- Read-only replica of v1 database for shadow traffic

**Monitoring Foundation**:
```
Metrics (Prometheus):
- request_duration_seconds{service, endpoint, version}
- api_errors_total{service, endpoint, version, code}
- rate_limit_violations_total{client_id, endpoint}
- database_query_duration_seconds{version, query_type}

Logs (ELK/CloudWatch):
- Structured JSON: timestamp, service, version, request_id, trace_id
- All requests logged with decision points (v1 vs v2)

Traces (Jaeger/Datadog):
- End-to-end: API gateway → service → database
- Cross-service correlation
```

### 1.3 Feature Flag System

**Implement Flag Abstraction**:
```typescript
// Flag control: per-client, per-endpoint, canary rollout
type FeatureFlags = {
  v2_enabled: {
    percentage: number,           // 0-100 canary
    include_clients: string[],    // whitelist
    exclude_clients: string[],    // blacklist
  },
  pagination_v2: { enabled: true, default_page_size: 50 },
  rate_limiting_v2: { enabled: true, backend: 'redis' },
  error_format_v2: { enabled: true, include_request_id: true }
};

// Evaluation: client ID + context → decision
function isEnabledFor(client: string, feature: string): boolean {
  const flag = flags[feature];
  // Check blacklist, whitelist, percentage
}
```

**Configuration Source**:
- Launch Darkly / feature flag SaaS for zero-downtime changes
- Fallback: configuration file + service restart
- No hardcoded conditionals in critical paths

---

## Phase 2: v2 Implementation & Shadow Mode (Week 4-6)

### 2.1 v2 API Implementation

**Endpoint Catalog**:

```
POST /api/v2/users
├─ Request: name, email, password, (optional: metadata)
├─ Response: { id, email, created_at, ... } + request_id header
└─ Rate Limit: 10/minute per IP

GET /api/v2/users
├─ Query: ?page=1&page_size=20&sort=created_at&order=desc
├─ Response: { data: [...], pagination: { total, page, has_next, cursor } }
└─ Rate Limit: 100/minute per API key

POST /api/v2/auth/login
├─ Request: email, password
├─ Response: { token, expires_at, ... }
└─ Rate Limit: 10/minute per IP (stricter)

GET /api/v2/users/{id}
├─ Response: structured error on 404 with help link
└─ Rate Limit: 1000/hour per API key

PUT /api/v2/users/{id}
├─ Request: { name?, email?, metadata? } (partial update)
├─ Response: { updated_fields: [...], ... }
└─ Rate Limit: 100/hour per API key

DELETE /api/v2/users/{id}
├─ Response: { deleted: true, deferred_until: timestamp }
└─ Rate Limit: 10/hour per API key (protect against accidental bulk deletes)
```

**Error Response Format (v2)**:
```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Invalid email format",
    "request_id": "req_7a3b8c2f",
    "timestamp": "2026-03-17T22:40:23Z",
    "details": {
      "field": "email",
      "issue": "format",
      "hint": "Expected valid email, got: 'user@'"
    },
    "documentation": "https://docs.service.io/errors#VALIDATION_ERROR"
  }
}
```

**Rate Limiting Implementation**:
```typescript
// Redis-backed, token bucket algorithm
class RateLimiter {
  async checkLimit(clientId: string, endpoint: string): Promise<{
    allowed: boolean,
    limit: number,
    remaining: number,
    reset_at: number
  }> {
    // Key: "{endpoint}:{clientId}"
    // Increment counter, set TTL
    // Return decision + headers for response
  }
}
```

### 2.2 Shadow Mode Operation

**Traffic Shadowing** (Week 4-5):
- All v1 requests analyzed offline against v2 logic
- v2 service receives shadow traffic (no client-facing impact)
- Comparison: v1 response vs. v2 response
- Errors logged but not exposed to client

```
Timeline:
t=0s    Client sends request → v1 Service → Response to client
        Async: Request cloned → v2 Service (shadow)
t=1s    v2 processes in parallel
t=2s    Results compared, diffs logged
        (No impact if v2 fails or differs)
```

**Shadow Mode Metrics**:
```
- Latency comparison: v1 vs v2 (% slower acceptable: <10%)
- Error rate in v2 (target: 0 errors on same requests that v1 succeeds)
- Response diff rate (structure, data, ordering)
- Database load: v2 replica reads vs original
```

**Go/No-Go Criteria**:
- v2 latency: ≤120% of v1 (acceptable overhead for new features)
- v2 error rate on valid v1 requests: <0.1%
- No cascading failures (v2 errors don't impact v1)
- Database replica stability: 99.99% uptime sustained

---

## Phase 3: Canary Deployment (Week 7-8)

### 3.1 Controlled v2 Rollout

**Week 7: Canary (5% → 25%)**
- 5% of requests routed to v2 (feature flag)
- Clients: early adopters, internal test accounts
- Monitoring: error rate, latency, db performance
- Alert thresholds:
  - Error rate spike >1% → immediate rollback
  - Latency >150% v1 → scale v2 or investigate
  - Database connection pool >80% → investigate slow queries

**Week 8: Canary Expansion (25% → 50%)**
- Extend to broader set of customers (by API key)
- Production traffic validation
- Database load balancing test
- Cache effectiveness review (pagination cursor hits)

### 3.2 Parallel Testing Protocol

**Smoke Tests (Automated)**:
```
- Endpoint: each v2 endpoint variant
- Method: GET, POST, PUT, DELETE
- Expected: HTTP 2xx for valid requests, structured errors for invalid
- Database: verify data consistency post-operation
- Frequency: continuous during canary
```

**Load Testing**:
```
- Scenario 1: 100 RPS on v1, 100 RPS on v2 simultaneously
  → Verify no interference, database remains stable
- Scenario 2: Burst 5x normal load on v2
  → Rate limiting activates, clients see graceful 429
- Scenario 3: v2 service degraded (latency +500ms)
  → Clients fallback to v1, error rate <0.1%
```

**User Acceptance Testing (UAT)**:
- Dedicated test pool of customers (10-20 accounts)
- Explicit opt-in via feature flag
- Feedback collection: API documentation, error clarity, performance
- Known issues log + mitigation plan

---

## Phase 4: General Availability & Transition Period (Week 9-12)

### 4.1 General Availability (Week 9)

**Default Routing Change**:
- Feature flag: `v2_enabled.percentage` → 100%
- v1 requests still routed to v1 service (no change for existing clients)
- New clients default to v2
- Migration window: 2 months from GA

**Deprecation Announcement**:
```
- Email: all API consumers
- Portal: deprecation banner + migration guide
- Docs: v1 endpoints marked "deprecated as of 2026-03-XX"
- Header on v1 responses: Deprecation: true, Sunset: 2026-06-17
- Support: dedicated Slack channel for migration questions
```

### 4.2 Customer Migration (Week 9-12)

**Migration Support**:
1. **Guided Migration Path**:
   - Assessment: identify v1 dependencies via API audit
   - Priority: critical endpoints first (auth, profile)
   - Timeline: staggered by dependency complexity

2. **Client Library Updates**:
   - Published v2 SDK (TypeScript, Python, Go, Java)
   - Changelog: new features, breaking changes (none in payload, only v1 removal after sunset)
   - Examples: pagination usage, error handling

3. **Documentation**:
   - v2 API reference (OpenAPI/Swagger spec)
   - Migration guide: step-by-step for each endpoint
   - Video tutorials: rate limiting strategy, pagination patterns
   - FAQ: common migration questions

4. **Support Tiers**:
   - **Premium**: dedicated migration engineer (white-glove)
   - **Standard**: migration guide + support tickets
   - **Self-service**: docs + code samples + community Slack

---

## Risk Analysis & Mitigation

### Critical Risks

#### Risk 1: Database Performance Degradation

**Failure Mode**:
- v2 pagination queries (with cursors) introduce unexpected slowdown
- v2 audit logging (every request) increases write load by 3-5x
- Database connection pool exhaustion under dual-stack load
- v1 customers experience latency spike (99th percentile latency >2s)

**Probability**: Medium (70%) | **Impact**: Critical | **Score**: High

**Mitigation Strategy**:
1. **Pre-Shadow Load Testing** (Week 3):
   - Simulate v2 query patterns on replica
   - Measure: cursor query latency, index effectiveness
   - Add indexes if necessary before shadow mode

2. **Connection Pool Isolation**:
   - v1 service: dedicated pool (50 connections)
   - v2 service: dedicated pool (50 connections)
   - Prevent cross-service resource starvation

3. **Async Audit Logging**:
   - Audit writes to queue (Kafka/SQS), not critical path
   - 30s eventual consistency acceptable
   - Fallback: drop audit logs if queue exceeds 10k messages

4. **Monitoring & Alerting**:
   ```
   Alert triggers:
   - DB query latency >500ms (p99) → page DBA
   - Connection pool utilization >80% → scale replicas
   - Replication lag >5s → halt v2 canary expansion
   - Audit queue depth >5k → investigate blocker
   ```

5. **Rollback if Threshold Breached**:
   - If v1 latency increases >25% during canary → immediate rollback (automated)
   - Keep v2 service live for debugging, but stop routing traffic

---

#### Risk 2: Rate Limiting Abuse / Redis Failure

**Failure Mode**:
- Rate limiting Redis cluster fails (network partition, all nodes down)
- v2 service cannot determine request allowance
- Option A: Block all requests (false positives, breaks v2)
- Option B: Allow all requests (defeats rate limiting, enables abuse)
- DDoS attack capitalizes on degraded state, overwhelms API

**Probability**: Low-Medium (40%) | **Impact**: High | **Score**: High

**Mitigation Strategy**:
1. **Redis Redundancy**:
   - 3-node cluster with quorum voting
   - Geographically distributed (3 AZs)
   - Synchronous replication to 2+ replicas

2. **Local Fallback Cache**:
   - v2 service maintains local rate limit state (in-memory)
   - Syncs to Redis every 5s (eventual consistency)
   - If Redis unavailable: use local cache (stricter limits to be safe)
   ```typescript
   // Pessimistic: local cache assumes worst-case
   const remaining = Math.min(
     localCache.getRemaining(clientId),  // Conservative
     redisRemaining || localCache.getRemaining(clientId)
   );
   ```

3. **Circuit Breaker Pattern**:
   - Redis call timeout: 100ms
   - On timeout: use local cache (with margin of safety)
   - Track Redis health; if >5% failures → alert on-call

4. **Graceful Degradation**:
   - If rate limit unavailable: apply strict upper bound (1 req/sec per client)
   - Log all such requests for audit
   - Notify operators immediately

5. **Testing**:
   - Chaos test: kill Redis nodes during canary
   - Verify: v2 service remains operational, local cache prevents abuse

---

#### Risk 3: Pagination Cursor Tampering / Security Regression

**Failure Mode**:
- Cursor tokens are base64-encoded, not cryptographically signed
- Attacker decodes cursor, modifies offset, leaks other users' data
- v2 doesn't validate cursor signature; accepts tampered input
- Data breach: PII exposed to unauthorized client
- Regulatory impact: GDPR/SOX violation

**Probability**: Medium (50%) | **Impact**: Critical | **Score**: Critical

**Mitigation Strategy**:
1. **Secure Cursor Implementation**:
   - Cursor = HMAC-SHA256(base_offset || timestamp, secret_key)
   - v2 validates HMAC before using cursor
   - Timestamps prevent replay attacks (cursor valid only for 24h)

   ```typescript
   function createCursor(offset: number): string {
     const payload = `${offset}:${Date.now()}`;
     const hmac = crypto.createHmac('sha256', CURSOR_SECRET).update(payload).digest('base64');
     return Buffer.from(`${payload}:${hmac}`).toString('base64');
   }

   function validateCursor(cursor: string): number | null {
     const decoded = Buffer.from(cursor, 'base64').toString();
     const [payload, hmac] = decoded.rsplit(':', 1);
     const [offset, timestamp] = payload.split(':');

     // Verify signature
     const expectedHmac = crypto.createHmac('sha256', CURSOR_SECRET).update(payload).digest('base64');
     if (hmac !== expectedHmac) return null;

     // Verify freshness (< 24h)
     if (Date.now() - parseInt(timestamp) > 86400000) return null;

     return parseInt(offset);
   }
   ```

2. **Row-Level Security Checks**:
   - Even if cursor valid, confirm client can access returned users
   - Query: `SELECT * FROM users WHERE id IN (...) AND (owner_id = ? OR admin)`

3. **Audit Trail**:
   - Log all pagination requests: cursor used, user accessed, client IP
   - Alert if same client requests many users' data in short window

4. **Security Code Review**:
   - Dedicate 1 security engineer to v2 auth path
   - Review: cursor generation, validation, database query construction
   - Threat modeling workshop before week 4

---

#### Risk 4: Versioning Header Confusion

**Failure Mode**:
- Client sends both `Accept: application/vnd.api.v2+json` and `X-API-Version: v1`
- Gateway misinterprets request, routes to wrong service
- v1 client inadvertently receives v2 response (different schema)
- Client parser fails on unexpected fields
- Cascading errors in client application

**Probability**: Medium (45%) | **Impact**: Medium | **Score**: Medium

**Mitigation Strategy**:
1. **URL-Based Routing (Primary)**:
   - Definitive version source: URL path (`/api/v1/` vs `/api/v2/`)
   - Gateway ignores all other version headers
   - Documented: "URL path is source of truth"

2. **Validation at Gateway**:
   - If header conflicts with URL: log warning, use URL version
   - Header `X-API-Version` treated as hint (for analytics), not routing decision

3. **Response Content-Type**:
   - v1: `Content-Type: application/json`
   - v2: `Content-Type: application/json; version=v2`
   - Client can detect version mismatch

4. **Client-Side Validation**:
   - Published SDK validates response version before parsing
   - Raises error if version mismatch (client misconfiguration)

5. **Testing**:
   - Integration test: malformed version headers → correct routing
   - Test matrix: all combinations of URL/header versions

---

#### Risk 5: Feature Flag Evaluation Latency

**Failure Mode**:
- Feature flag service (Launch Darkly) API slow (>500ms latency)
- Every API request waits for flag evaluation
- v2 canary expansion stalls, timeout errors spike
- Cascading: flag evaluation failure → all requests fail → black page for users

**Probability**: Low (25%) | **Impact**: High | **Score**: Medium

**Mitigation Strategy**:
1. **Local Flag Cache**:
   - v2 service caches flag values in memory (TTL: 60s)
   - Evaluates locally without network call
   - Async sync to flag service

2. **Fallback Defaults**:
   - If flag service unavailable: use safe default (e.g., 0% v2 traffic)
   - Never block API on flag evaluation

3. **Flag Evaluation Timeout**:
   - Max 100ms for flag evaluation
   - If timeout: use cached value or default

4. **Flag Deployment Acceleration**:
   - Backup: git-based flag config (fallback if SaaS down)
   - Reload: signal handling (SIGHUP) to reload flags without restart

---

#### Risk 6: Cascade Failure: v2 Database Replica Lag

**Failure Mode**:
- v2 service reads from database replica (read-only)
- Replica falls 30+ seconds behind primary
- v2 returns stale user data (e.g., user deleted, but v2 still returns profile)
- Inconsistency: v1 shows deleted user as gone, v2 shows active
- Client confusion, data integrity questions, audit concerns

**Probability**: Low-Medium (35%) | **Impact**: Medium | **Score**: Medium

**Mitigation Strategy**:
1. **Replica Lag Monitoring**:
   ```
   Alert: replica lag > 10s → page DBA
   Alert: replica lag > 30s → automatic v2 canary halt
   Metric: seconds_behind_master (MySQL native)
   ```

2. **Strong Read Consistency (Critical Paths)**:
   - User profile GET: read from primary (1% latency cost)
   - Login: read from primary (authentication = critical)
   - List operations: acceptable from replica (read-only, eventual consistency OK)

3. **Replica Failover Automation**:
   - Automatic promotion of replica if primary fails
   - v2 service reconfigures connection string
   - Max RTO: 30s

4. **Replica Testing**:
   - Weekly: promote replica, run smoke tests, demote
   - Verify: failover automation works in practice

---

### High-Risk Operational Scenarios

#### Scenario A: v2 Latency Spike During Canary (Week 8)

**Symptoms**:
- v2 response time: 500ms → 2s (4x increase)
- Error rate: 0.1% → 5%
- Database connections increasing
- Redis evicting cursor cache entries

**Root Cause Hypothesis**: Pagination query N+1 problem or slow cursor validation HMAC

**Automated Rollback Trigger**:
```
If p99_latency(v2) > 1.5s AND error_rate(v2) > 1% for >2 minutes:
  1. Set feature_flag.v2_enabled.percentage = 0
  2. Stop routing new v2 requests
  3. Page on-call engineer
  4. Start post-mortem
```

**Manual Rollback (Operator)**:
```
kubectl patch configmap feature-flags \
  -p '{"data":{"v2_enabled":"{\"percentage\":0}"}}'
# Takes effect within 30s (polling interval)
```

**Investigation & Recovery**:
1. Isolate issue: enable v2 on canary subset (1%)
2. Profile database queries: identify slow ones
3. Fix query (add index, denormalize, etc.) on v2 service
4. Re-enable canary with fixed code (blue-green deploy)
5. Validation: 5min shadow traffic before resuming

---

#### Scenario B: v1 Service Exhausts Connection Pool (Week 7)

**Symptoms**:
- v1 requests timeout (connection pool full)
- v1 error rate spikes
- v2 canary continues normally (isolated pool)

**Root Cause**: v1 code change, unclosed connections, or DDoS attack

**Isolation & Recovery**:
1. Stop routing v2 traffic (circuit breaker)
2. Scale v1 service: increase connection pool OR restart instance
3. Monitor: error rate recovery
4. Investigate root cause in v1 code
5. Fix + deploy v1 patch
6. Resume v2 canary once v1 stable for 10min

**Lesson**: Dual-stack protects both directions (v2 issues don't break v1, v1 issues don't break v2)

---

#### Scenario C: Feature Flag Service Unavailable (Week 10)

**Symptoms**:
- Flag evaluation timeouts (>100ms)
- v2 requests blocked (unclear if enabled)
- User experience: some requests fail

**Fallback Chain**:
1. **Local Cache** (in-memory): use cached flag state (TTL: 60s)
   - Cost: 60s of stale flag state (acceptable for operational stability)
2. **Backup Config** (git): reload from version-controlled fallback
   - Cost: requires service restart or SIGHUP handler
3. **Safe Default**: if all else fails, disable v2 (0% traffic)
   - Cost: v2 features unavailable temporarily, but core API stable

**Prevention**:
- Feature flag SaaS redundancy: multi-region, n+1 nodes
- Dedicated support: 24/7 oncall for flag service

---

## Failure Mode Catalog

| Failure Mode | Trigger | Detection (Time) | Rollback (Time) | Data Loss | Customers Affected |
|---|---|---|---|---|---|
| v2 service crash | Code panic, OOM | <1s (alerts) | 10s (restart) | No | 5-25% |
| v2 database query timeout | Slow index | <30s (latency alert) | 2min (feature flag off) | No | 5-25% |
| v2 Redis unavailable | Network, node failure | <5s (connection error) | 30s (local fallback) | No | 5-25% |
| v1 connection pool exhaustion | v1 code leak, DDoS | <30s (queue buildup) | 5min (restart v1) | No | 50-100% |
| Database replica lag | Primary under heavy load | <10s (monitoring) | 10min (switch to primary reads) | No | 5-25% (v2 only) |
| Pagination cursor tampering | Attacker exploit | <1h (audit log review) | N/A (data already leaked) | Yes (privacy) | 1-5% |
| Feature flag misconfiguration | Human error in flag SaaS | <1min (if noticed) | 5min (manual change) | No | Varies |
| v2 API documentation outdated | Docs not synced with code | >1h (customer report) | 24h (docs update) | No | 5-10% (frustrated customers) |

---

## Rollback Strategy

### Rollback Decision Tree

```
┌─ Is customer-facing error rate >1%? (v1 or v2)
│  ├─ YES: Initiate rollback (below)
│  └─ NO: Investigate, monitor, assess
│
├─ Can issue be fixed in v2 code WITHOUT rollback?
│  ├─ YES (canary early): Fix + re-deploy v2
│  └─ NO: Proceed to rollback
│
└─ Rollback Execution:
   ├─ Set feature flag: v2_enabled.percentage = 0
   ├─ Monitor v1 for 5min: ensure error rate recovers
   ├─ Page on-call: investigate root cause
   ├─ Option A: Re-deploy v2 fix + resume canary
   │  (if issue reproducible, root cause identified)
   └─ Option B: Restart shadow phase (if uncertain)
      (resume at 1% canary after thorough testing)
```

### Phase-Specific Rollback Procedures

**Phase 2 (Shadow Mode)**: Trivial
- Stop sending shadow traffic to v2
- v2 service can be deleted (no customers affected)
- Root cause analysis: compare shadow results to identify issue
- Cleanup: 1 day

**Phase 3 (Canary 5-50%)**: Simple
- Feature flag off: 30s
- v2 traffic stops, v1 continues
- Investigate in parallel (v2 service remains running)
- Re-enable if issue fixed
- Cleanup: none (keep v2 service for re-test)

**Phase 4 (GA 100%)**: More complex
- Customer migration may have already begun
- Rollback affects: new API integrations, SDK deployments
- Procedure:
  1. Halt v2 feature flag (stop accepting new v2 requests)
  2. Communicate: "v2 temporarily unavailable, please use v1"
  3. Existing v2 clients: gradual migration back to v1 (over 24h)
  4. Investigate root cause
  5. Fix + retest thoroughly before re-enabling

### Rollback Communication Plan

**During Rollback**:
- Status page: "v2 API temporarily unavailable due to [issue]. Using v1 as fallback. ETA: [time]"
- Slack: #api-incidents channel (all customers, all engineers)
- Email: "API service advisory" (if >5min outage)
- Broadcast: developer portal notifications

**Post-Rollback**:
- Root cause analysis published within 24h
- Public postmortem (if security, 48h under embargo first)
- Process improvements documented
- Deployment safeguards added

---

## Monitoring & Observability

### Metrics Dashboard (Real-Time)

**Service Health**:
```
Pane 1: Request Volume
- v1 requests/sec (target: 1000)
- v2 requests/sec (canary: 0-50, GA: >500)
- Error rate (v1: <0.1%, v2: <0.1%)

Pane 2: Latency (p50, p95, p99)
- v1: p99 target <300ms
- v2: p99 target <400ms (10% overhead acceptable)

Pane 3: Rate Limiting
- v2 429 responses/sec
- Unique clients rate-limited (should be low, <5)
- Redis availability % (target: 99.99%)

Pane 4: Database
- Query latency by endpoint (histogram)
- Connection pool utilization (v1, v2)
- Replication lag (primary → replica, milliseconds)
- Slow queries (>100ms) identified and logged
```

**Alerting Rules**:
```
CRITICAL:
  - Error rate >1% for any service → page on-call immediately
  - API latency p99 >1s → page on-call
  - Database replication lag >30s (v2 only) → auto-rollback + page

HIGH:
  - Error rate >0.5% → pagerduty (non-critical)
  - Rate limiting abuse (>100 clients limited in 1min) → investigate
  - Redis unavailable for >5s → page DBA

MEDIUM:
  - v1 latency increase >25% → investigate resource contention
  - v2 canary error rate >0.3% → pause expansion, investigate
```

### Distributed Tracing

**Request Tracing**:
```
1. API Gateway assigns request_id (UUID)
2. All downstream services inherit request_id
3. Jaeger spans: gateway → auth → db → response
4. Trace: {request_id, client_id, endpoint, version, duration, errors}

Example:
GET /api/v2/users/123
├─ auth_check: 10ms (JWT validation)
├─ db_query: 45ms (SELECT user WHERE id=123)
├─ permission_check: 2ms (verify client access)
└─ response: 5ms (serialize JSON)
= 62ms total

Trace visible in Jaeger UI for debugging latency issues
```

### Logging Strategy

**Structured Logging** (JSON):
```
{
  "timestamp": "2026-03-17T22:40:23Z",
  "service": "user-mgmt-api",
  "level": "INFO",
  "request_id": "req_7a3b8c2f",
  "client_id": "client_abc123",
  "endpoint": "/api/v2/users",
  "method": "GET",
  "api_version": "v2",
  "query_params": {"page": "1", "page_size": "50"},
  "status_code": 200,
  "duration_ms": 62,
  "database_queries": 1,
  "cache_hits": 0,
  "error": null,
  "feature_flags_evaluated": {"v2_enabled": true}
}
```

**Log Destinations**:
- Real-time: CloudWatch/ELK (indexing, search)
- Archive: S3 (7-day retention for compliance)
- Alerting: anomaly detection (sudden error spike)

### Customer-Facing Monitoring

**Public Status Page**:
```
API Status Dashboard
├─ v1 API: Operational (green)
├─ v2 API: Limited Availability (yellow, 5% canary)
└─ Database: Operational (green)

Incident History:
- 2026-03-12: v2 latency spike (resolved in 15min)
- 2026-03-05: brief v1 timeout (root cause: connection leak)

Maintenance Windows:
- None scheduled (zero-downtime deployment)
```

---

## Testing Strategy

### Test Coverage by Phase

**Phase 1 (Foundation)**:
- Unit tests: database schema backward compatibility
- Integration tests: v1 service on new schema (should work unchanged)
- Load tests: baseline v1 performance

**Phase 2 (Shadow)**:
- Unit tests: v2 logic (pagination, rate limiting, errors)
- Integration tests: v2 + database + redis
- Chaos tests: redis failures, slow queries
- Shadow traffic tests: v1 vs v2 response diffs (log and investigate)

**Phase 3 (Canary)**:
- Smoke tests: automated continuous testing of v2 (every 1min)
- Load tests: v1 + v2 under realistic production load
- UAT: customer acceptance tests (10-20 test accounts)
- Chaos tests: service failures, network issues

**Phase 4 (GA)**:
- Regression tests: customer migration (existing v1 integrations still work)
- Performance benchmarks: v2 under full GA load
- Customer acceptance: v2 feature adoption metrics

### Test Scenarios

**Critical Path Tests**:
1. User Registration (v1 + v2): create user, verify in database
2. Authentication (v1 + v2): login with valid/invalid credentials, verify token
3. Profile GET (v1 + v2): retrieve user, verify all fields
4. Pagination (v2 only): fetch 50 users, next page, verify ordering
5. Rate Limiting (v2 only): exceed limit, verify 429 response

**Error Path Tests**:
1. Invalid input (v2): missing required field → structured error response
2. Not found (v2): GET non-existent user → 404 with error details
3. Unauthorized (v2): missing auth token → 401 with error guide
4. Rate limited (v2): too many requests → 429 with reset time
5. Server error (v2): database down → 500 with request_id for triage

**Integration Tests**:
1. v1 + v2 coexistence: both services reading/writing same database
2. Feature flag evaluation: same request, different versions routed correctly
3. Database replica consistency: pagination cursor valid on replica
4. Error correlation: request_id links logs across services

---

## Success Criteria & Metrics

### Go/No-Go Criteria per Phase

**Phase 1 Complete**:
- ✅ New database columns added, v1 service still works
- ✅ v2 service code complete, builds, passes unit tests
- ✅ Feature flag system deployed, feature_flag API works
- ✅ Redis cluster healthy, 99.99% uptime sustained
- ✅ Monitoring dashboards live, alerting rules active

**Phase 2 Complete**:
- ✅ v2 shadow traffic running, 0 errors on 100k requests
- ✅ v2 latency <400ms p99 (vs v1 300ms p99)
- ✅ Database replica lag <5s sustained
- ✅ Rate limiting working: correct 429s, correct headers
- ✅ Security review passed: cursor signing, HMAC verified

**Phase 3 Complete**:
- ✅ Canary 5% + 25% run without incident (error rate <0.2%)
- ✅ No v1 latency degradation (p99 <300ms maintained)
- ✅ Customer UAT feedback: "v2 API good to proceed to GA"
- ✅ Load test: 1000 RPS on v2, <1% error rate, <500ms p99

**Phase 4 Complete**:
- ✅ GA enabled: 100% new requests to v2 by default
- ✅ 75% of existing customers migrated (active v2 API keys)
- ✅ v1 error rate <0.1%, v2 error rate <0.1%
- ✅ Sunset v1 in 60 days (3-month window ends)

### Key Metrics (Tracked Throughout)

| Metric | v1 Baseline | v2 Target | Acceptance Threshold |
|---|---|---|---|
| Error Rate | 0.05% | 0.05% | v2 ≤ v1 + 0.05% |
| Latency p99 | 300ms | 400ms | v2 ≤ 500ms |
| Database Latency p99 | 50ms | 60ms | v2 ≤ 100ms |
| Rate Limit Accuracy | N/A | 99.9% | ≥99.5% (no false negatives) |
| Pagination Correctness | N/A | 100% | 100% (exact ordering, no dups) |
| Uptime | 99.95% | 99.95% | ≥99.9% |
| Mean Time to Recovery | 15min | 15min | ≤20min |

---

## Rollback Decision Log

**Sample Entries** (placeholder for actual incidents):

```
[2026-03-18 08:15] Phase 3, Canary 5%
  Severity: LOW
  Issue: v2 returns user.created_at in ISO-8601, v1 returns Unix timestamp
  Root Cause: Pagination schema didn't document timestamp format
  Decision: NOT a rollback event (customer SDK handles both formats)
  Action: Update v2 API docs with timestamp format specification

[2026-03-20 14:30] Phase 3, Canary 5%
  Severity: CRITICAL
  Issue: Rate limiting Redis cluster failed (network partition)
  Root Cause: Azure NSG misconfigured, traffic dropped between nodes
  Decision: ROLLBACK
  Timeline:
    14:32 - Circuit breaker triggered, local fallback cache activated
    14:35 - v2 canary disabled (feature flag 5% → 0%)
    14:38 - Traffic reverted to v1 entirely
    14:45 - Azure support resolved NSG, Redis recovered
    15:00 - Thorough testing of Redis failover
    15:30 - Resume canary at 1% (conservative)
  Postmortem: Add Redis cluster health check to deployment validation
```

---

## Migration Sunset & v1 Deprecation

### Deprecation Timeline

**Week 1-8 (Shadow + Canary)**:
- v1 fully operational
- v2 development complete
- No changes to v1

**Week 9-12 (GA + Migration)**:
- v1 and v2 both operational (dual-stack)
- v1 responses include header: `Deprecation: true`
- v1 responses include header: `Sunset: Wed, 17 Jun 2026 23:59:59 GMT`
- Documentation: "v1 deprecated, migrate by 2026-06-17"

**Week 13-16 (Post-Migration)**:
- Monitor: remaining v1 traffic
- Support: help customers still on v1
- Plan: v1 shutdown (post-migration)

**After Week 16 (v1 Shutdown)**:
- v1 service: decommissioned
- v1 code: archived in git tag `v1-final`
- v1 endpoints: respond with 410 Gone
- Customers: must be on v2 or unsupported

### Soft Shutdown Procedure

**Step 1: Block New Integrations** (Post-week 12)
- v1 registration endpoint: return 410 Gone
- Message: "Please use v2 API for new integrations"

**Step 2: Read-Only Mode** (Post-week 14, if customers remain)
- v1 POST/PUT/DELETE: return 410 Gone
- v1 GET: continue working (read-only)
- Duration: 2 weeks (grace period for critical reads)

**Step 3: Full Shutdown** (Post-week 16)
- All v1 endpoints: return 410 Gone
- v1 service: decommissioned
- Support: escalate v1 requests to "please migrate to v2"

---

## Team Responsibilities

### Roles & On-Call

| Role | Responsibility | On-Call |
|---|---|---|
| **Tech Lead** | Canary decisions, rollback authority | Primary (week 7-12) |
| **DBA** | Database schema, performance, replication | Primary (week 1-12) |
| **SRE** | Infrastructure, monitoring, incident response | Primary (week 2-12) |
| **Security Engineer** | Cursor signing, authentication review | Review (week 2-4) |
| **Backend Engineer** | v2 implementation, shadow analysis | Backfill (week 4-9) |
| **Customer Success** | Deprecation communication, migration support | Escalation (week 9-16) |

### Escalation Path

```
Level 1: On-call engineer (automated alerts, rollback decision)
Level 2: Tech lead + DBA (complex incidents, root cause)
Level 3: Director of Engineering (go/no-go decisions, customer impact)
Level 4: VP Product (business decision: extend deadline, halt migration)
```

---

## Communication Plan

### Audience & Channels

**Developers (API Consumers)**:
- Email: "API Migration: v1 → v2 Overview" (week 8, pre-GA)
- Docs: OpenAPI spec + migration guide (live week 9)
- Slack: #api-migration channel for Q&A (week 9-16)
- Office hours: weekly developer sync (week 9-12)

**Operations & Support**:
- Wiki: runbooks for v1/v2 troubleshooting (week 2)
- Status page: real-time API status (live week 1)
- Slack: #api-incidents (private, on-call only)

**Executives**:
- Weekly: v2 progress report (week 1-12)
- Bi-weekly: risk assessment, rollback readiness (week 3-12)
- Post-mortem: incident reports (if issues arise)

### Key Messages

**Week 8 (Pre-GA)**:
> "User Management Service API v2 is coming! New features include pagination, rate limiting, and improved error messages. v1 remains supported through June 2026. Migration is easy—we've provided SDKs and guides."

**Week 9 (GA)**:
> "v2 API is now available. New integrations should use v2. Existing v1 integrations continue to work. Migration window: 3 months."

**Week 16 (Deprecation)**:
> "v1 API is being retired on June 17, 2026. Please migrate to v2 immediately. We're here to help—contact support@service.io."

---

## Appendix: Runbooks

### Runbook 1: Quick Rollback (Operator)

**Situation**: v2 canary error rate >2%

```bash
# 1. Disable v2 traffic immediately
kubectl patch configmap feature-flags --type merge \
  -p '{"data":{"v2_enabled":"{\"percentage\":0}"}}'

# 2. Verify v1 recovering
kubectl logs -l service=user-mgmt-api-v1 --tail=100 | grep error_rate

# 3. Alert team
slack-notify "#api-incidents" "🚨 v2 canary disabled, error rate spike. Investigating."

# 4. Capture data for debugging
kubectl exec -it <v2-pod> -- sh -c "curl localhost:8080/debug/metrics" > /tmp/v2-metrics.json

# 5. Contact on-call engineer if error rate doesn't improve in 2min
```

### Runbook 2: Investigate High Latency

**Situation**: v2 p99 latency jumps to 1.2s

```bash
# 1. Check database replica lag
mysql -h replica.internal -e "SHOW SLAVE STATUS\G" | grep Seconds_Behind_Master

# 2. Check Redis latency
redis-cli --latency

# 3. Check slow query log
mysql -e "SELECT * FROM mysql.slow_log ORDER BY query_time DESC LIMIT 5\G"

# 4. Profile v2 service
curl localhost:8080/debug/pprof/profile?seconds=10 > /tmp/v2-profile.pb.gz
pprof /tmp/v2-profile.pb.gz

# 5. If issue is database, page DBA
# If issue is v2 code, page backend engineer
```

### Runbook 3: Rate Limiting False Positives

**Situation**: Legitimate customer reports 429 Too Many Requests

```bash
# 1. Verify customer's API key is not blacklisted
curl https://api.internal/v2/admin/rate-limit-status?api_key=key_xyz

# 2. Check Redis for client's rate limit state
redis-cli GET "rate_limit:endpoint_post_users:key_xyz"

# 3. Check if customer's request volume actually exceeds limit
logs -filter "api_key=key_xyz" -since "1h ago" | count

# 4. If false positive:
   a. Reset rate limit counter
   b. Increase limit for this customer (if legitimate high volume)
   c. Notify customer: "Temporary rate limit, now resolved"

# 5. If not false positive:
   a. Share rate limiting documentation
   b. Offer higher tier plan (if SaaS model)
```

---

## Executive Summary Table

| Phase | Duration | Key Deliverable | Risk | Go/No-Go |
|---|---|---|---|---|
| 1: Foundation | Week 1-3 | Database schema v3, v2 service code, feature flags | Low | DB schema tested ✅ |
| 2: Shadow | Week 4-6 | v2 live, shadow traffic analyzed, v1 unaffected | Low | <0.1% error on shadow ✅ |
| 3: Canary | Week 7-8 | 5% → 25% traffic, customer UAT, load test | Med-High | P99 <500ms ✅ |
| 4: GA + Migration | Week 9-12 | 100% v2 for new clients, 75% customer migration | Med | Error rate <0.2% ✅ |
| 5: Sunset | Post-week 16 | v1 decommissioned, 100% on v2 | Low | All customers on v2 ✅ |

---

## Conclusion

This migration plan prioritizes customer stability and rapid rollback capability. The dual-stack architecture ensures that issues in v2 don't affect v1 service, and feature flags enable fine-grained control over traffic distribution. Comprehensive monitoring and a documented runbook system empower operators to respond to incidents in minutes, not hours.

**Critical Success Factors**:
1. **Database schema compatibility**: v1 unaware of v2 columns (non-blocking)
2. **Isolated resource pools**: v1 and v2 connection pools, Redis clusters, compute
3. **Feature flag discipline**: single source of truth for version routing
4. **Comprehensive testing**: shadow mode proves v2 correctness before production traffic
5. **Clear escalation**: defined decision tree for rollback authority

**Go/No-Go Decision Point**: Week 3 end
- If database schema validated and v2 code production-ready → proceed to shadow
- If issues in foundation → extend Phase 1 (no impact on schedule since shadow delayed)

**Estimated Timeline Variance**: ±1 week (testing delays, unforeseen issues)
**Contingency**: If critical issue found in Phase 3, revert to Phase 2 (3-week extension possible)