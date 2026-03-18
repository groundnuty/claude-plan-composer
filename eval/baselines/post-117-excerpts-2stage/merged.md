# Merged Plan: V1/V2 API Versioning Architecture with Backward Compatibility

## Executive Summary

This plan details a 3-month, zero-breaking-change migration from API v1 to v2, with both versions running simultaneously behind a load balancer. The architecture emphasizes:
- **Single shared database** with additive-only schema evolution
- **Adapter pattern** bridging v1 and v2 request/response formats
- **LB-level routing** for traffic management with independent scaling
- **Comprehensive testing** (70/25/5 pyramid: 280 unit, 100 integration, 20 E2E tests)
- **5-level rollback strategy** with explicit RTO targets and automated triggers
- **Validation gates** at 5 phase transitions blocking progression on test failures

---

## 1. Deployment Topology & Routing Strategy

### 1.1 Deployment Architecture

```
┌─────────────────────────────────────────┐
│        Load Balancer (Layer 7)          │
│    Path-based routing (/api/v1 vs /api/v2)
└────────┬──────────────────────────────┬──┘
         │                              │
    ┌────v────────────┐        ┌────v──────────┐
    │ V1 Pool         │        │ V2 Pool       │
    │ (3 nodes)       │        │ (3 nodes)     │
    │ Legacy format   │        │ Modern format │
    │ Custom errors   │        │ RFC 7807      │
    │ Offset paginate │        │ Cursor paginate
    └────┬───────────┘        └────┬──────────┘
         │                         │
         └──────────┬──────────────┘
                    │
              ┌─────v────────────┐
              │   Database       │
              │   (shared)       │
              │   Schema v2+     │
              └──────────────────┘
```

**Request Flow:**
1. LB inspects request path (/api/v1 → v1 pool; /api/v2 → v2 pool)
2. Both pools access same database with version-aware adapters
3. Responses decorated with version headers and deprecation markers
4. v1 errors transformed via adapter to custom format; v2 uses native RFC 7807

### 1.2 Routing Strategy: Trade-off Analysis

**Option A: LB-level routing (RECOMMENDED)**
- **Pros:** Simplest traffic management, clear physical separation, operational clarity, independent scaling decisions per version, zero application-level routing logic
- **Cons:** Requires LB reconfiguration for rollout, harder to run canary at 5% without app-level control
- **RTO for traffic rollback:** <2 minutes (LB config reload)
- **Cross-dimension impact:** Improves Risk Management operational simplicity but requires more careful LB configuration validation in testing

**Option B: Internal framework routing**
- **Pros:** Application-level control, canary at arbitrary percentages, dynamic version selection
- **Cons:** Adds application routing logic, shared pool complexity, harder to isolate version-specific issues
- **RTO for traffic rollback:** <5 minutes (restart services)
- **Cross-dimension impact:** Increases Testing complexity (must test routing logic) but allows finer-grained canary control

**Decision:** Use Option A (LB-level routing). The operational clarity and independent scaling justify the LB reconfiguration cost. For canary testing, use initial 5% traffic split at LB level, then progress to 25% → 50% → 100%.

---

## 2. Architecture: Components & Responsibilities

### 2.1 Component Breakdown

| Component | Responsibility | V1 Implementation | V2 Implementation |
|-----------|-----------------|-------------------|-------------------|
| **V1 Router** | Route v1 endpoints, apply deprecation headers | Express/Fastify router | — |
| **V2 Router** | Route v2 endpoints with new features | — | Express/Fastify router |
| **Middleware Stack** | Unified request processing (auth, rate limiting, validation) | Applied (mock/log mode) | Applied (enforce mode) |
| **UserService** | Shared business logic for user operations | ✓ (single instance) | ✓ (single instance) |
| **V1 Adapter** | Transform request/response between v1 format ↔ service | Outbound only | — |
| **V2 Adapter** | Transform request/response between v2 format ↔ service | — | Bidirectional for compat |
| **Repository** | Database query building with version awareness | ✓ (query adapters per version) | ✓ (query adapters per version) |
| **Cache Layer** | Redis cache with version-aware keys | ✓ (explicit invalidation) | ✓ (explicit invalidation) |
| **Database** | Shared PostgreSQL with additive schema evolution | ✓ | ✓ |

### 2.2 Unified Middleware Stack

| Middleware | Purpose | V1 Mode | V2 Mode |
|-----------|---------|---------|---------|
| Request Logging | Distributed tracing, audit trail | ✓ | ✓ |
| Authentication | JWT/OAuth2 validation (Bearer token) | ✓ | ✓ |
| Rate Limiting | Token bucket enforcing quotas per user/IP | Mock/log | Enforce |
| Request Validation | Zod schema validation | Basic | Strict |
| Content Negotiation | Accept header version selection | Parse | Required |
| Security Headers | CORS, CSP, X-Frame-Options | ✓ | ✓ |
| Error Handler | Standardize errors (adapter applied for v1) | Adapter → custom format | Native RFC 7807 |

### 2.3 Service Layer Organization

**Single shared UserService** accessed by both versions:
- `register(email, password)` → User
- `listUsers(pagination, filters)` → { users, nextCursor, total }
- `getUser(userId)` → User
- `updateProfile(userId, changes)` → User

Service layer is **version-agnostic**. Request/response transformation happens at adapter boundaries (middleware layer).

### 2.4 Error Response Format & Adaptation

**V2 (native RFC 7807):**
```json
{
  "type": "https://api.example.com/errors/rate-limit-exceeded",
  "title": "Rate Limit Exceeded",
  "status": 429,
  "detail": "10 requests per minute exceeded",
  "instance": "/api/v2/users",
  "requestId": "req-12345",
  "retryAfter": 45
}
```

**V1 (custom format via adapter):**
```json
{
  "code": "RATE_LIMIT_EXCEEDED",
  "message": "10 requests per minute exceeded",
  "status": 429,
  "requestId": "req-12345"
}
```

**Adapter transformation (V1 ← V2):**
- RFC 7807 `type` → v1 `code` (extract suffix)
- RFC 7807 `detail` → v1 `message`
- RFC 7807 `status` → v1 `status`
- Add v1 `requestId` from middleware context

### 2.5 Pagination Strategy

**V2 (cursor-based, RECOMMENDED):**
```json
{
  "users": [...],
  "nextCursor": "eyJvZmZzZXQiOjEwLCJzb3J0X2tleSI6ImNyZWF0ZWRfYXQiLCJzb3J0X29yZGVyIjoiREVTQyIsImZpbHRlcnMiOnsiYWN0aXZlIjp0cnVlfX0=",
  "pageSize": 10,
  "hasMore": true
}
```

**Cursor structure (base64-encoded JSON):**
```json
{
  "offset": 10,
  "sort_key": "created_at",
  "sort_order": "DESC",
  "filters": { "active": true }
}
```

**V1 (offset-based for compatibility):**
```json
{
  "users": [...],
  "offset": 10,
  "limit": 10,
  "total": 2847,
  "hasMore": true
}
```

**Rationale:** Cursor-based pagination handles concurrent updates better (insensitive to insertions/deletions); v1 continues with offset for client compatibility.

### 2.6 Authentication & Token Format

**Bearer token format (shared between v1 and v2):**
```
Authorization: Bearer <JWT>
```

**V1 token claims (legacy):**
- `sub` (user ID)
- `iat` (issued at)
- `exp` (expiration)

**V2 token claims (backward compatible, new fields added):**
- `sub` (user ID) — same as v1
- `iat`, `exp` — same as v1
- `aud` (audience) — new, e.g., "api.example.com"
- `scope` (permissions) — new, e.g., ["users:read", "users:write"]

**Backward compatibility:** v1 tokens valid in v2 (missing `aud`/`scope` treated as unrestricted).

### 2.7 Cache Invalidation Strategy

**Cache-aside pattern with explicit invalidation:**
- Key format: `v{version}:{entity}:{id}` (e.g., `v2:user:123`)
- On write (update, delete): Invalidate by pattern `v*:user:123`
- TTL: 5 minutes for user objects, 1 minute for list endpoints
- Fallback: TTL expiration if invalidation fails

---

## 3. Schema Evolution: Additive Only

### 3.1 Schema Transformation Rules

**Principle:** Never drop, rename, or change column types. Only add new columns.

**Transformation table:**
| Phase | Action | New Columns | Backwards Compat | Adapter Logic |
|-------|--------|-------------|------------------|---|
| Phase 0 | Deploy v2 code (v1 schema) | — | ✓ | Ignore new columns |
| Phase 1 | Add v2 columns to schema | `phone`, `bio`, `verified_at` | ✓ | v1 sees NULL for new cols |
| Phase 2 | Populate v2 columns (backfill) | — | ✓ | v1 continues to work |
| Phase 3 | Migrate clients from v1 → v2 | — | ✓ (v1 still available) | Both versions active |
| Phase 4 | Deprecate v1 endpoints | Mark with headers | Partial | Warn clients |
| Phase 5 | Shutdown v1 pool | — | ✗ | All traffic on v2 |

**Example migration:**
```sql
-- Phase 1: Add columns
ALTER TABLE users ADD COLUMN phone VARCHAR(20);
ALTER TABLE users ADD COLUMN bio TEXT;
ALTER TABLE users ADD COLUMN verified_at TIMESTAMP;

-- Phase 2: Backfill (parallel without locking)
UPDATE users SET verified_at = created_at WHERE verified_at IS NULL;

-- Phase 3: Both versions access same schema
-- v1 reads: SELECT id, email, created_at FROM users (ignores new cols)
-- v2 reads: SELECT id, email, created_at, phone, bio, verified_at FROM users

-- Phase 5+: No schema changes, just routing changes
```

---

## 4. Risk Management

### 4.1 Risk Identification Matrix

**Critical Risks (5):**

| Risk | Scenario | Failure Mode | Mitigation | Rollback RTO |
|------|----------|--------------|-----------|------------|
| **Data Consistency** | Concurrent v1/v2 writes to shared DB | Adapter corrupts data during transformation | Atomic transactions; adapter unit tests; backup before migration | <15 min (schema rollback) |
| **Rate Limiter Race Condition (TOCTOU)** | Multiple requests pass rate limit check simultaneously | TOCTOU race condition where check and update are not atomic | Atomic Redis operations (Lua script); per-user/IP tests; concurrent request tests | <2 min (traffic rollback) |
| **Cache Corruption** | Invalid schema version in cache | v1 reads v2-formatted cached data or vice versa | Version-prefixed cache keys; explicit invalidation; TTL fallback | <5 min (cache flush) |
| **Migration Deadline Pressure** | Clients refuse to migrate after 3 months | Traffic stuck on v1, v2 capacity sits idle | Early warning (month 1 status report); extend deadline if needed | No RTO; process issue |
| **Database Backup Failure** | Restore during schema migration corrupts data | Lost data or inconsistent state | Monthly restore testing; point-in-time recovery backup; pre-migration backup | <30 min (full rollback) |

**Major Risks (3):**

| Risk | Scenario | Failure Mode | Mitigation |
|------|----------|--------------|-----------|
| **Pagination Cursor Deserialization** | Malformed cursor in request | Base64 decode fails; SQL injection via filters | Cursor validation tests; strict Zod schema for filters; base64 error handling |
| **Load Balancer Misconfiguration** | Path regex matches wrong routes | /api/v2/users routes to v1 pool | LB unit tests; canary to 5% traffic before 25%; monitor error rate delta |
| **Performance Regression** | v2 queries slower than v1 | Timeouts, cascading failures | Load test baseline (weeks 1-2); profile hot paths; index strategy in Phase 1 |

**Minor Risks (2):**

| Risk | Scenario | Failure Mode | Mitigation |
|------|----------|--------------|-----------|
| **DDoS During Rate Limiter Migration** | Attacker exploits rate limit downtime | Service unavailable | Canary phase with 5% traffic; quick rollback; rate limit logic on both versions before migration |
| **Client Timeout Behavior** | Old clients timeout on v2 latency | Silent failures | Accept header validation; timeout SLA in API contract; client warnings in headers |

### 4.2 Rollback Strategy: 5 Levels with RTO Targets

| Level | Trigger | Action | RTO | Automated? | Decision |
|-------|---------|--------|-----|-----------|----------|
| **1: Traffic** | Error rate v2 > v1 + 1% OR latency >50ms | Reduce v2 traffic 50% → 25% → 0% | <2 min | ✓ (Datadog alert) | Automatic on metric threshold |
| **2: Code** | Persistent errors after traffic rollback | Restart v2 service with previous build | <5 min | ✓ (health check) | Automatic if Level 1 fails |
| **3: Schema** | Data corruption detected | Restore DB from pre-migration backup | <15 min | ⚠️ (manual approval) | Manual after investigation |
| **4: Infrastructure** | v2 pool failure (multiple nodes down) | Shut down v2 pools; route all to v1 | <10 min | ✓ (LB health check) | Automatic on node count threshold |
| **5: Full** | Unrecoverable (multiple systems fail) | Switch to read-only mode; isolate v2; page oncall | <30 min | ⚠️ (manual) | Manual incident response |

### 4.3 Automated Rollback Triggers

**Operational metrics (monitored continuously):**
- Error rate: IF v2_error_rate > v1_error_rate + 1% THEN trigger Level 1
- Latency: IF p99_latency_v2 > 50ms AND stable for 2 min THEN trigger Level 1
- Connections: IF connection_pool_exhausted THEN trigger Level 4
- Cache hit rate: IF redis_available = false THEN trigger Level 2 (restart)

**Quality metrics (from CI/CD pipeline, gate enforcement):**
- Test coverage: IF coverage < 80% THEN block Phase N transition
- Contract test failures: IF Pact interaction fails THEN block Phase N + trigger rollback on deployed version
- Mutation testing: IF mutation_score < 75% THEN extend Phase duration
- Cyclomatic complexity: IF any_function_cc > 10 THEN require refactor PR before merge

### 4.4 Incident Runbooks

**Incident: V2 Error Rate Spike (>v1 + 1%)**

**Investigation (5 min):**
```bash
# 1. Confirm v2 error rate elevation
GET /admin/metrics?metric=error_rate&version=v2&window=5m
# Expected: v2_error_rate > v1_error_rate + 1%

# 2. Classify errors by type
SELECT error_code, COUNT(*) FROM logs
WHERE version='v2' AND status >= 500
AND timestamp > NOW() - '5 min'::INTERVAL
GROUP BY error_code
ORDER BY count DESC;

# 3. Check recent deployments
git log --oneline --since="10 minutes ago"

# 4. Rate limiter status (most common culprit)
GET /admin/redis/status
redis-cli INFO stats

# 5. Database connection pool
SELECT count(*) FROM pg_stat_activity WHERE application_name LIKE '%v2%';
SELECT max_conn, used, available FROM pg_pool_status;

# 6. Cache hit rate
GET /admin/metrics?metric=cache_hit_rate&version=v2
```

**Automatic Rollback (if not resolved in 2 min):**
```bash
# LB traffic shift (automated via Datadog alert)
# Reduce v2 traffic 100% → 50% → 0% over 2 minutes
# Trigger: Level 1 rollback

# Rollback steps in v2 pool:
docker pull api:v2:previous-build
docker stop api-v2-0 api-v2-1 api-v2-2
docker run -d --name api-v2-0 api:v2:previous-build
# (repeat for v2-1, v2-2)
```

**Incident: Rate Limiter False Positives (TOCTOU Race)**

**Symptoms:** Legitimate users report 429 errors; error rate spike in v2; pattern: users get blocked then unblocked randomly.

**Investigation (5 min):**
```bash
# 1. Get sample of 429 errors showing TOCTOU pattern
SELECT user_id, ip, count, limit, reset_window, timestamp FROM rate_limit_errors
WHERE timestamp > NOW() - '5 min'::INTERVAL
ORDER BY timestamp
LIMIT 20;

# 2. Verify token bucket algorithm Lua atomicity
redis-cli SCRIPT LOAD "$(cat rate_limiter.lua)"
redis-cli SCRIPT EXISTS <sha>
# Check if previous version had synchronous updates (not atomic)

# 3. Check concurrent requests for same user (TOCTOU indicator)
SELECT user_id, COUNT(*), MAX(timestamp) - MIN(timestamp) as time_spread,
       COUNT(DISTINCT ip) as ips
FROM request_logs
WHERE user_id = '...' AND timestamp > NOW() - '1 min'::INTERVAL
AND timestamp > NOW() - '5 min'::INTERVAL
GROUP BY user_id
HAVING COUNT(*) > 5;

# 4. Verify rate limit config loaded correctly
GET /admin/config/rate_limiting
```

**Manual Resolution:**
- If Lua script lost or previous version deployed: Reload from backup configuration
- If config stale: Force config reload in v2 services
- If algorithm faulty: Trigger Level 2 code rollback

**Incident: Database Backup Failure During Schema Migration**

**Prevention (before Phase 1):**
```bash
# Monthly restore testing (automated)
1. Take backup: pg_dump api_prod > api_prod_$(date +%s).sql
2. Restore to staging: psql api_staging < api_prod_*.sql
3. Verify: SELECT count(*) FROM users; (should match prod)
4. Test migration: ALTER TABLE users ADD COLUMN phone VARCHAR(20);
5. Confirm success in logs
```

**Incident Response (if restore fails):**
```bash
# 1. Determine failure type
#    - Data corruption: byte-level compare with source backup
#    - Partial restore: check transaction log boundaries
#    - Lock timeout: increase statement_timeout and retry

# 2. Point-in-time recovery
psql api_prod -c "SELECT pg_start_backup('manual_backup', true);"
# [copy data files]
psql api_prod -c "SELECT pg_stop_backup();"

# 3. Restore to point-in-time
pg_basebackup -D /backup/recovery_point
echo "recovery_target_timeline = 'latest'" >> postgresql.conf
echo "recovery_target_xid = <xid_before_corruption>" >> postgresql.conf
```

### 4.5 Data Consistency Procedures

**Before any schema change (Phase 1 start):**
1. Full backup to offsite location: `pg_dump api_prod | gzip > /backup/pre_phase1_$(date +%Y%m%d).sql.gz`
2. Backup to S3: `aws s3 cp /backup/pre_phase1_*.sql.gz s3://backups/api/`
3. Restore test: Deploy backup to staging, verify data integrity
4. Confirm success: Log restoration to audit trail

**During Phase 1 (add columns):**
- Wrap migration in transaction (atomic)
- Monitor replication lag: `SELECT max(replay_lsn - write_lsn) FROM pg_stat_replication`
- If replication lag > 10s: Pause migration, investigate
- Run migration during low-traffic window (2-4 AM)

**During Phase 2 (backfill):**
- Use `UPDATE ... LIMIT 1000` in loop to avoid table lock
- Monitor for long-running queries: `SELECT * FROM pg_stat_statements WHERE mean_exec_time > 1000`
- Pause if production latency increases >10%

**Validation after each phase:**
- Row count: `SELECT count(*) FROM users` (should equal pre-migration)
- Checksum: `SELECT md5(string_agg(id::text, ',' ORDER BY id))` (should equal pre-migration for non-new columns)
- Replication lag: `SELECT max(pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn)) FROM pg_stat_replication` (should be <100MB)

### 4.6 Contingency Plans

**If Phase 2 validation fails:**
- Restore from Phase 1 backup (pre-schema-change)
- Investigate root cause in staging
- Re-run migration with locks/timing adjusted
- Add more extensive validation tests before retry

**If v2 performance regresses >10% in canary:**
- Trigger Level 2 code rollback immediately
- Profile with pprof/flamegraph: `go tool pprof -http=:8080 http://localhost:6060/debug/pprof/profile`
- Identify hot paths (most likely: N+1 queries, missing indexes)
- Add missing indexes or query optimization
- Re-test in canary with lower traffic percentage (2.5% instead of 5%)

**If security issue found in canary testing:**
- Immediately halt rollout (set LB traffic to 0%)
- Isolate v2 pool from production (network segmentation)
- Assign incident commander to investigate
- No timeline for restart until security clearance from team

---

## 5. Testing Strategy

### 5.1 Test Pyramid Architecture

```
                  /\
                 /  \        E2E Tests (5% - 20 tests)
                /____\       Real API clients, full scenarios
               /      \
              /        \     Integration Tests (25% - 100 tests)
             /          \    API + Database + Auth
            /____________\
           /              \  Unit Tests (70% - 280 tests)
          /                \ Individual functions, mocks
         /________________/
```

**Total test count: 400 tests across all categories.**

### 5.2 Unit Tests (70% of suite, 280 tests)

**Scope:** Individual handlers, services, middleware — isolated with mocks.

**Coverage Areas:**

| Component | Test Count | Key Scenarios |
|-----------|------------|---------------|
| **Authentication Middleware** | 12 | Valid token parsing, invalid/expired rejection, refresh logic, API key validation |
| **Rate Limiter Middleware** | 16 | Per-user limiting, per-IP limiting, header generation, reset window calculation, Redis interactions, TOCTOU race condition prevention |
| **Request Validation (Zod)** | 14 | Valid payloads, type coercion, nested validation, error messages |
| **UserService** | 40 | register(), listUsers(), getUser(), updateProfile() with all success/error paths |
| **Repository** | 35 | Query building, WHERE clause construction, pagination offset/cursor, error handling |
| **V1 Adapter** | 20 | Request transformation (legacy format → service), response transformation (service → RFC 7807) |
| **V2 Adapter** | 20 | Cursor pagination conversion, new field handling, backward compat with v1 tokens |
| **Cache Layer** | 18 | Key generation, TTL enforcement, invalidation patterns, fallback on miss |
| **Error Handler** | 18 | RFC 7807 formatting, v1 custom format, status code mapping, error type classification |
| **Pagination (Cursor)** | 14 | Base64 encoding/decoding, filter serialization, malformed cursor rejection |
| **Pagination (Offset)** | 10 | Limit validation, offset bounds checking, total count calculation |
| **Database Query Building** | 15 | SQL injection prevention, index hint generation, join construction |
| **Security Headers** | 8 | CORS headers, CSP policies, X-Frame-Options enforcement |
| **Rate Limit Reset Calculation** | 5 | Window alignment, UTC timezone handling, daylight saving time edge cases |

**Coverage requirements:** 85%+ line coverage per file; handlers 90%+; middleware 95%+.

### 5.3 Integration Tests (25% of suite, 100 tests)

**Scope:** Multiple components interacting; database present but transactions rolled back after each test.

**Test Scenarios:**

| Area | Test Count | Scenarios |
|------|-----------|-----------|
| **User Registration Flow** | 8 | Valid email/password, duplicate email rejection, database insert success, async email notification |
| **Authentication & Authorization** | 8 | Token validation with DB lookup, expired token rejection, missing auth header, invalid signature |
| **User Profile Management** | 12 | Get profile, update name/email/bio, validation on update, cache invalidation after update |
| **Pagination (Offset)** | 8 | Fetch page 1, page 2, last page, total > limit, empty result set, limit bounds |
| **Pagination (Cursor)** | 8 | Valid cursor decoding, cursor with filters, malformed cursor rejection, concurrent inserts |
| **Rate Limiting** | 12 | Per-user 10 req/min, per-IP 100 req/min, limit headers in response, reset timing accuracy |
| **Error Handling End-to-End** | 10 | Invalid request → RFC 7807 response (v2), invalid request → custom format (v1), 500 error recovery |
| **Cache Invalidation Workflows** | 12 | Update user → invalidate user cache, update user → invalidate list cache, TTL expiration fallback |
| **V1 ↔ V2 Backward Compat** | 10 | v1 client register, v2 client list, v1 token valid in v2, v2 token accepted in v1 (fails gracefully) |
| **Database Transactions** | 8 | Rollback on error, ACID properties on concurrent writes, schema version consistency |
| **Admin Endpoints** | 4 | Metrics retrieval, health check, config reload |

### 5.4 Contract Tests (10% of suite, 30 interactions)

**Framework:** Pact (consumer-driven contract testing).

**Consumer-Provider Definitions:**

**Consumer (V1 Client) → Provider (API v1):**
```javascript
// v1-client.test.js
const { Consumer, Provider } = require('@pact-foundation/pact');

describe('V1 Client <-> API v1', () => {
  it('should register a user', () => {
    return provider.addInteraction({
      state: 'user does not exist',
      uponReceiving: 'a request to register',
      withRequest: {
        method: 'POST',
        path: '/api/v1/register',
        body: { email: 'user@example.com', password: 'secret' }
      },
      willRespondWith: {
        status: 201,
        body: {
          code: 'USER_CREATED',
          message: 'User registered successfully',
          data: { id: 123, email: 'user@example.com' }
        }
      }
    });
  });
});
```

**Consumer (V2 Client) → Provider (API v2):**
```javascript
// v2-client.test.js
describe('V2 Client <-> API v2', () => {
  it('should list users with cursor pagination', () => {
    return provider.addInteraction({
      state: 'users exist',
      uponReceiving: 'a request to list users',
      withRequest: {
        method: 'GET',
        path: '/api/v2/users',
        query: { limit: '10' }
      },
      willRespondWith: {
        status: 200,
        body: {
          users: [{ id: 1, email: 'user1@example.com' }, ...],
          nextCursor: Matchers.string(),
          pageSize: 10,
          hasMore: true
        }
      }
    });
  });
});
```

**Interaction coverage:**
- Register (v1, v2): 4 interactions (valid, duplicate, validation error, success)
- List users (v1 offset, v2 cursor): 6 interactions (first page, middle page, last page, empty, invalid pagination)
- Get user (v1, v2): 4 interactions (found, not found, unauthorized, success)
- Update profile (v1, v2): 6 interactions (valid update, invalid email, permission denied, success)
- Error responses (v1 custom, v2 RFC 7807): 4 interactions (rate limit, validation, auth, server error)
- Rate limit headers (v1, v2): 4 interactions (within limit, at limit, exceeded, header format)
- Token compatibility (v1 token in v2, v2 token in v1): 2 interactions

**Pact verification:** CI/CD runs consumer tests, publishes pacts, then provider verifies against published pacts. Contract failures block PR merge.

### 5.5 Performance & Load Tests

**15 load scenarios** executed post-release against staging environment.

| Scenario | Target Metric | Pass Criteria | Tools |
|----------|---------------|---------------|-------|
| **Baseline (single client)** | Latency | p99 < 100ms | Apache JMeter |
| **Rate limit enforcement (10 req/sec)** | Accuracy | 0 false positives, 0 false negatives | Custom script |
| **Rate limit enforcement (100 req/sec)** | Accuracy | Same as above | Custom script |
| **Cursor pagination with 100k rows** | Memory | <100MB heap, p99 latency <200ms | Custom Java client |
| **List endpoint (offset) with 1M rows** | Latency | p99 < 250ms (with index) | JMeter |
| **Concurrent user registration** | Throughput | 1000 reg/sec | Locust |
| **Cache hit rate (user profile reads)** | Hit rate | >80% after warmup | Prometheus metrics |
| **Cache invalidation latency** | Speed | <100ms to cascade invalidate | Custom script |
| **DB connection pool exhaustion** | Recovery | Graceful degrade <5min | Load simulator |
| **Redis unavailable (fallback)** | Latency | p99 < 500ms (without cache) | Toxiproxy (fail Redis) |
| **Replication lag under load** | Lag | <1s with 1000 req/sec | pg_stat_replication |
| **Adapter transformation overhead** | CPU | <5% additional vs bare service | Flamegraph |
| **Backward compat (v1 client) under load** | Throughput | Same as v2 baseline | JMeter |
| **v2 scale-out from 3 → 6 nodes** | Throughput | Linear scaling (2x nodes ≈ 2x throughput) | Datadog |
| **v1 teardown impact (all traffic → v2)** | Errors | 0 cascade failures, <0.1% error rate | Chaos test |

### 5.6 Security Tests (30 cases)

| Category | Test Count | Examples |
|----------|-----------|----------|
| **Authentication (Auth)** | 5 | Missing token, invalid signature, expired token, token tampering, API key validation |
| **Authorization (Authz)** | 5 | User reading another user's profile, update another user, delete another user, permission on list endpoint, scope validation (v2 only) |
| **Input Validation** | 6 | SQL injection in search filters, XSS in bio field, oversized payload (>10MB), malformed JSON, special characters in email |
| **HTTPS & TLS** | 3 | HTTP downgrade attempt, man-in-the-middle token capture, cert validation, cipher suite enforcement |
| **Dependency Vulnerabilities** | 5 | npm audit scan (block on critical), check known CVE databases, transitive dependencies, license compliance |
| **Rate Limiting** | 3 | Bypass via X-Forwarded-For spoofing, distributed attack coordination, slowdown attack (small payloads) |
| **Error Disclosure** | 2 | Stack traces in error responses (should not expose), debug info in headers |
| **Cache Security** | 1 | Sensitive data in Redis (should not cache passwords, tokens) |

### 5.7 Compatibility Tests (24 cases)

| Compatibility Area | Test Count | Examples |
|-------------------|-----------|----------|
| **Legacy client support** | 6 | Old mobile app (API v1), old web browser, curl, custom HTTP library |
| **Token backward compat** | 4 | v1 token in v2 API, v2 token in v1 API, token refresh, JWT alg change |
| **Migration pathway** | 6 | Register in v1, list in v2, register in v2, list in v1, mixed flow |
| **Response format compat** | 4 | v1 error format still works, v2 RFC 7807 format, header differences, pagination differences |
| **Database schema compat** | 4 | v1 reads new columns (NULL handling), v2 writes new columns, both versions write same old columns |

### 5.8 Acceptance & E2E Tests (20 tests)

**Scope:** Real API calls (not mocked); full client scenarios; test data cleaned up after.

| Scenario | Steps | Expected Outcome |
|----------|-------|------------------|
| **Complete user journey (v1)** | 1. Register 2. Login 3. Fetch profile 4. Update bio 5. List users | All succeed, correct data returned |
| **Complete user journey (v2)** | Same as above | Same as above (RFC 7807 errors) |
| **Concurrent registration race** | 2 clients register same email simultaneously | 1 succeeds, 1 gets 409 conflict |
| **Pagination across updates** | List page 1 (10 users), insert 5 users, list page 2 | New users on page 2 (offset) or in next cursor (cursor) |
| **Rate limit under sustained load** | 100 clients @ 10 req/sec for 60s | All within limit, no false positives/negatives |
| **Token expiration** | Get token, wait for expiry, try to use | 401 unauthorized |
| **Migration scenario** | Client starts on v1, migrates to v2 mid-session | Data consistency, no lost requests |
| Plus 12 more covering error scenarios, edge cases, timeout handling |

### 5.9 Validation Gates (Phase Transitions)

**5 gates block progression if criteria not met:**

| Gate | Phase | Criteria | Blocker? | Automation |
|------|-------|----------|----------|-----------|
| **Gate 1: Unit Tests** | 0 → 1 | 80%+ line coverage, 0 flaking tests | ✓ | Codecov + CI |
| **Gate 2: Integration Tests** | 1 → 2 | 100 integration tests pass, <1% flaky | ✓ | CI + GitHub checks |
| **Gate 3: Contract Tests** | 2 → 3 | All Pact interactions verified, no breaking changes | ✓ | Pact broker + CI |
| **Gate 4: Performance Baseline** | 3 → 4 | Load tests show no regression, p99 latency <50ms overhead | ✓ | Post-deploy monitoring |
| **Gate 5: Security Clearance** | 4 → 5 | All 30 security tests pass, no critical vulns, dependency audit clean | ✓ | OWASP ZAP + CI |

**Enforcement:** Automatic check in CI/CD; PR cannot merge without passing gate. Manual override requires team lead approval + documented exception.

### 5.10 CI/CD Pipeline

**Execution schedule:**

| Trigger | Stage | Tests Run | Duration | Requirement |
|---------|-------|-----------|----------|------------|
| **On commit** | Fast | Unit tests (280 tests) | ~2 min | Must pass |
| **On PR** | Comprehensive | Unit + integration (380 tests) | ~8 min | Must pass |
| **Nightly (2 AM UTC)** | Full Suite | All 400 tests + contract + security | ~20 min | Reported to Slack |
| **Per-release** | Canary | Full + load tests (15 scenarios) | ~30 min | Manual approval before traffic shift |
| **Weekly** | Quarterly Drill | Rollback procedure practiced; RTO measured | ~60 min | Documented in incident log |

**Pipeline stages:**
```
PR opened
  ↓
[Build + Lint] (1 min)
  ├─→ [Unit Tests] (2 min) → Gate 1 check
  ├─→ [Integration Tests] (4 min) → Gate 2 check
  ├─→ [Security Scan] (2 min) → dependency audit
  └─→ If any fail: Reject PR, report to author
  ↓ (all pass)
[Contract Tests] (3 min) → Gate 3 check
  ↓
Merge to main (auto-merged by bot)
  ↓
[Deploy to staging]
  ├─→ [Smoke Tests] (2 min)
  ├─→ [Load Tests] (20 min) → Gate 4 check
  ├─→ [Chaos Tests] (10 min)
  └─→ Generate performance report
  ↓
[Manual approval for prod canary]
  ├─→ Canary 5% traffic (measure errors, latency)
  ├─→ If good: 25% → 50% → 100% (automatic progression)
  ├─→ If bad: Automatic Level 1 rollback
  └─→ Monitor for 30 min after reaching 100%
```

### 5.11 Test Data Management

**Fixtures:** Pre-generated test data in `test/fixtures/`:
```yaml
# fixtures/users.yaml
valid_user:
  email: "user@example.com"
  password: "SecurePassword123!"

invalid_emails:
  - "notanemail"
  - "@example.com"
  - "user@"

bulk_users:  # 100 users for pagination tests
  - email: "user0@example.com"
  - email: "user1@example.com"
  # ...
```

**Ephemeral database:** Each test gets isolated database (no cross-test pollution):
```javascript
beforeEach(async () => {
  await db.migrate();  // Fresh schema
  await db.seed(fixtures.users);  // Load fixtures
});

afterEach(async () => {
  await db.rollback();  // Drop tables
});
```

**Mock data builders:** Factories for realistic test data:
```javascript
const userBuilder = new UserBuilder()
  .withEmail('user@example.com')
  .withVerified()
  .build();  // → { id: UUID, email, created_at, verified_at, ... }
```

**Cleanup:** Automatic cleanup after each test; no manual teardown needed.

### 5.12 Code Quality Metrics

| Metric | Target | Tool | Enforcement |
|--------|--------|------|-------------|
| **Line Coverage** | 80%+ | Codecov | Gate 1 blocker |
| **Handler Coverage** | 90%+ | Codecov | Gate 1 blocker |
| **Middleware Coverage** | 95%+ | Codecov | Gate 1 blocker |
| **Cyclomatic Complexity** | ≤10 per function | SonarQube | PR comment |
| **Test-to-Code Ratio** | 1:1 minimum | Custom script | PR check |
| **Mutation Testing** | ≥75% survival rate | Stryker | Weekly report |
| **Duplication** | <5% | SonarQube | PR comment |

### 5.13 Canary Testing Protocol (Weeks 10-11)

**Traffic progression:**
- **Week 10, Day 1:** 5% traffic to v2
  - Monitor: error rate (should be <v1 + 1%), latency (p99 <v1 + 50ms), cache hit rate (>80%)
  - Duration: 24 hours
  - Rollback trigger: Any metric outside bounds
  - Decision: Proceed to 25% or rollback

- **Week 10, Day 2:** 25% traffic to v2
  - Same monitoring
  - Duration: 48 hours (more data for decision)
  - Decision: Proceed to 50% or rollback

- **Week 10, Day 4:** 50% traffic to v2
  - Same monitoring
  - Duration: 72 hours
  - Decision: Proceed to 100% or rollback

- **Week 11, Day 1:** 100% traffic to v2
  - Monitor for 7 days
  - Gradual shutdown of v1 pool (no traffic means safe to decommission)
  - Decision: Decommission v1 or emergency rollback

**Health criteria for progression:**
- Error rate: v2_errors ≤ v1_errors + 1%
- Latency: p99(v2) ≤ p99(v1) + 50ms
- Cache hit rate: >80% (after 1hr warmup)
- Zero critical incidents (as defined in incident runbooks)

---

## 6. Deployment & Transition Timeline

### 6.1 3-Month Transition Phases

**Phase 0: Preparation (Week 0-1)**
- Set up v2 infrastructure (3 nodes, staging database)
- Deploy v2 code with 0% traffic
- Run full test suite in CI/CD
- Gate 1 (unit tests) passes

**Phase 1: Schema Evolution (Week 2-3)**
- Add v2 columns to production database (ALTER TABLE)
- Backfill NULL values with default/computed values
- Verify replication lag <100MB, zero errors
- Test rollback procedures (restore from backup)
- Gate 2 (integration tests) passes

**Phase 2: Integration Testing (Week 4-6)**
- Both v1 and v2 code reading/writing same database
- Run full integration test suite against production-like data
- Contract testing validates backward compatibility
- Security tests pass
- Gate 3 (contract tests) passes

**Phase 3: Canary Deployment (Week 7-11)**
- Traffic to v2: 5% → 25% → 50% → 100% (automated progression per health criteria)
- Real clients on both v1 and v2
- Monitor for 7 days at 100% before proceeding
- Gate 4 (performance baseline) passes

**Phase 4: Deprecation (Week 12)**
- Mark v1 endpoints with `Deprecation` header
- Set `Sunset` header to 2 weeks from now
- Send email to remaining v1 clients
- v1 still available, 0% new traffic

**Phase 5: Shutdown (Week 13+)**
- Decommission v1 pool (shut down 3 nodes)
- All traffic on v2
- Database cleanup (optional: remove old columns after 30 days if desired)
- Document lessons learned

### 6.2 Client Migration Driver

**Timeline:** Clients own migration timing (3-month window).

**Auto-detection:** Requests to v2 endpoints return v2 response format (RFC 7807 errors). Clients detect via error type and switch conditionally.

**Manual migration:** Clients update API endpoint URL:
- Old: `https://api.example.com/api/v1/users`
- New: `https://api.example.com/api/v2/users`

**Backward compatibility guarantee:** v1 endpoints remain available for 3 months. After month 3, endpoint returns 410 Gone with message pointing to migration guide.

---

## 7. Success Criteria

### 7.1 Quantitative Criteria

| Criterion | Target | Measurement |
|-----------|--------|-------------|
| **Zero breaking changes to v1** | 0 errors in v1 clients during migration | Alert on v1 error rate spike |
| **v2 latency parity with v1** | p99(v2) ≤ p99(v1) + 50ms | Datadog dashboard |
| **v2 error rate lower than v1** | v2_error_rate < v1_error_rate | Datadog alert if violated |
| **Test coverage maintained** | 80%+ line coverage | CI/CD gate |
| **All 5 validation gates pass** | 100% gate passage rate | CI/CD reports |
| **Zero data consistency issues** | Database integrity checks pass post-migration | Automated validation queries |
| **Rollback RTO targets met** | Level 1 <2 min, Level 5 <30 min | Quarterly drills measure actual time |
| **Security audit clean** | 0 critical/high vulnerabilities | OWASP ZAP + dependency audit |

### 7.2 Qualitative Criteria

- Architecture documentation matches implementation
- Incident runbooks proven effective in drills
- Client migration experience smooth (no escalations)
- Team confident in v2 stability by week 12
- Zero unplanned rollbacks during canary phase

---

## 8. Appendix: Reference Implementation

### 8.1 Rate Limiter Pseudocode (Token Bucket with Lua Atomicity)

```lua
-- Redis Lua script for atomic token bucket
-- KEYS[1] = user_id or IP
-- ARGV[1] = current_unix_timestamp
-- ARGV[2] = refill_rate (tokens per minute)
-- ARGV[3] = bucket_capacity

local key = KEYS[1]
local now = tonumber(ARGV[1])
local rate = tonumber(ARGV[2])
local capacity = tonumber(ARGV[3])
local window = 60  -- 1 minute window

local current = redis.call('HGET', key, 'tokens')
local last_refill = redis.call('HGET', key, 'last_refill')

if not current then
  current = capacity
  last_refill = now
else
  current = tonumber(current)
  last_refill = tonumber(last_refill)

  -- Calculate elapsed time and refill tokens
  local elapsed = math.max(0, now - last_refill)
  local refill = math.floor((elapsed / window) * rate)
  current = math.min(capacity, current + refill)
  last_refill = now
end

-- Check if request allowed
if current > 0 then
  current = current - 1
  redis.call('HSET', key, 'tokens', current)
  redis.call('HSET', key, 'last_refill', last_refill)
  redis.call('EXPIRE', key, 3600)  -- 1 hour TTL
  return {1, current, capacity - current}  -- allowed, tokens_left, reset_in
else
  return {0, 0, capacity - current}  -- denied, tokens_left, reset_in
end
```

### 8.2 Adapter Transformation Example

```javascript
// V1 → Service → V2 transformation
class UserAdapter {
  // Inbound: V1 format → Service format
  static parseV1Request(req) {
    return {
      email: req.body.email,
      password: req.body.password,
      // V1 doesn't have these; v2 adapter adds defaults
      phone: null,
      bio: null
    };
  }

  // Outbound: Service → V1 format
  static formatV1Response(user) {
    return {
      code: 'USER_CREATED',
      message: 'User registered successfully',
      data: {
        id: user.id,
        email: user.email,
        createdAt: user.created_at
        // Omit phone, bio (not in v1 schema)
      }
    };
  }

  // Outbound: Service → V2 format (RFC 7807)
  static formatV2Response(user) {
    return {
      id: user.id,
      email: user.email,
      phone: user.phone,
      bio: user.bio,
      createdAt: user.created_at,
      verifiedAt: user.verified_at
    };
  }

  // Error: Service exception → V1 format
  static formatV1Error(error) {
    const codeMap = {
      'DuplicateEmailError': 'DUPLICATE_EMAIL',
      'ValidationError': 'VALIDATION_ERROR',
      'NotFoundError': 'USER_NOT_FOUND'
    };

    return {
      code: codeMap[error.constructor.name] || 'INTERNAL_ERROR',
      message: error.message,
      status: error.status || 500
    };
  }

  // Error: Service exception → V2 format (RFC 7807)
  static formatV2Error(error) {
    const typeMap = {
      'DuplicateEmailError': 'https://api.example.com/errors/duplicate-email',
      'ValidationError': 'https://api.example.com/errors/validation-error',
      'NotFoundError': 'https://api.example.com/errors/not-found'
    };

    return {
      type: typeMap[error.constructor.name] || 'https://api.example.com/errors/internal-error',
      title: error.name,
      status: error.status || 500,
      detail: error.message,
      instance: error.instance || '/',
      requestId: error.requestId
    };
  }
}
```

### 8.3 Cache Invalidation Cascade

```javascript
// When user profile updated
class UserService {
  async updateProfile(userId, changes) {
    const user = await this.db.updateUser(userId, changes);

    // Invalidate all affected caches
    await this.cache.invalidate([
      `v1:user:${userId}`,        // v1 user object
      `v2:user:${userId}`,        // v2 user object
      `v1:users:*`,               // v1 user lists
      `v2:users:*`                // v2 user lists
    ]);

    return user;
  }
}
```

---

## 9. Version Control & Documentation

- **Source repository:** `groundnuty/claude-plan-composer` (GitHub)
- **API spec:** OpenAPI 3.1 (source of truth for v1 and v2 endpoints)
- **Database migrations:** Versioned SQL scripts in `migrations/` directory
- **Runbooks:** Incident response procedures in `docs/runbooks/`
- **Deployment playbooks:** Ansible/Terraform IaC in `infrastructure/` directory
