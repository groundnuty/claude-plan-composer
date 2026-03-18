# Plan: REST API Migration v1 → v2 (User Management Service)

**Project ID**: API-MIGRATION-2026-Q1
**Timeline**: 3 months (90 days)
**Status**: Planning Phase
**Last Updated**: 2026-03-18

---

## Executive Summary

This plan outlines a controlled migration from User Management API v1 to v2, introducing pagination, rate limiting, and improved error responses while maintaining full backward compatibility during a 3-month transition window. The strategy prioritizes **zero downtime**, **client optionality**, and **graceful degradation** through dual-API operation and comprehensive rollback capabilities.

**Key Principles**:
- Dual-API operation (v1 & v2 coexist)
- Client-driven adoption (no forced cutoff)
- Extensive monitoring from day 1
- Automated rollback triggers
- Backward compatibility guaranteed through v1 sunset (day 90)

---

## 1. Current State Analysis (v1)

### 1.1 API Surface

#### Authentication
- `POST /auth/login` - Basic username/password
- `POST /auth/logout` - Session invalidation
- No rate limiting (vulnerable to abuse)
- Session tokens: 24h TTL in memory

#### User Registration
- `POST /users/register` - Email, password, name
- No validation on email domain/format
- Synchronous, no queue

#### Profile Management
- `GET /users/{id}` - Retrieve user profile
- `PUT /users/{id}` - Update profile (email, name, password)
- No pagination for list endpoints
- Returns all users without filtering

#### Known Limitations
- No meaningful HTTP status codes (mostly 200/500)
- Generic error messages ("Error" or empty strings)
- No request/response schema validation
- Session storage in-memory (not distributed)
- No API versioning mechanism
- Single deployment instance or load-balanced without sticky sessions
- No rate limiting (DDoS risk)

### 1.2 Database Schema (PostgreSQL assumed)

```sql
-- users table
CREATE TABLE users (
  id UUID PRIMARY KEY,
  email VARCHAR(255) UNIQUE NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  name VARCHAR(255),
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

-- sessions table (in-memory assumption → potential loss)
CREATE TABLE sessions (
  id UUID PRIMARY KEY,
  user_id UUID REFERENCES users(id),
  token_hash VARCHAR(255) UNIQUE,
  created_at TIMESTAMP DEFAULT NOW(),
  expires_at TIMESTAMP NOT NULL
);
```

### 1.3 Deployment & Load Distribution

- Assumed: Kubernetes cluster (or equivalent), multiple pods
- No sticky sessions → potential session loss on pod restart
- No distributed cache (Redis) for sessions
- Stateless design incomplete due to in-memory sessions

---

## 2. Target State Design (v2)

### 2.1 New API Features

#### A. Pagination
- Query params: `?page=1&limit=20` (default 20, max 100)
- Response envelope includes `metadata`:
  ```json
  {
    "data": [...],
    "metadata": {
      "page": 1,
      "limit": 20,
      "total": 500,
      "pages": 25,
      "has_next": true,
      "has_prev": false
    }
  }
  ```

#### B. Rate Limiting
- Token-bucket algorithm
- User-based limits: 100 requests/minute (authenticated)
- Endpoint-specific limits:
  - `POST /auth/login`: 5 req/minute (per IP)
  - `POST /users/register`: 3 req/minute (per IP)
  - Other endpoints: 100 req/minute (per user)
- Response headers:
  - `X-RateLimit-Limit`
  - `X-RateLimit-Remaining`
  - `X-RateLimit-Reset`
- 429 Too Many Requests on breach

#### C. Improved Error Responses

**v1 Error (bad)**:
```json
{
  "error": "Error"
}
```

**v2 Error (good)**:
```json
{
  "error": {
    "code": "INVALID_EMAIL",
    "message": "Email must be a valid format",
    "status": 400,
    "details": {
      "field": "email",
      "value": "notanemail"
    },
    "request_id": "req-abc123xyz",
    "timestamp": "2026-03-18T09:59:35Z"
  }
}
```

**HTTP Status Codes**:
- 200 OK - Successful GET, successful operation
- 201 Created - User created
- 204 No Content - Successful DELETE
- 400 Bad Request - Validation error
- 401 Unauthorized - Missing/invalid auth
- 403 Forbidden - Insufficient permissions
- 404 Not Found - Resource doesn't exist
- 429 Too Many Requests - Rate limit exceeded
- 500 Internal Server Error - Unhandled server error
- 503 Service Unavailable - Under maintenance

#### D. Authentication Improvements
- Session tokens → JWT (signed, encrypted)
- Token structure: `Authorization: Bearer <JWT>`
- JWT claims: `{ user_id, email, issued_at, expires_at }`
- Token refresh endpoint: `POST /auth/refresh`
- CORS support for v2 endpoints

### 2.2 New Endpoints (v2-specific)

| Method | Endpoint | Purpose | Headers |
|--------|----------|---------|---------|
| GET | `/v2/users` | List users (paginated) | Auth, Rate Limit |
| GET | `/v2/users/{id}` | Get user profile | Auth, Rate Limit |
| POST | `/v2/users` | Create user | Auth, Rate Limit |
| PUT | `/v2/users/{id}` | Update user | Auth, Rate Limit |
| DELETE | `/v2/users/{id}` | Delete user | Auth, Rate Limit |
| POST | `/v2/auth/login` | v2 login (JWT) | Rate Limit |
| POST | `/v2/auth/refresh` | Refresh JWT | Auth |
| POST | `/v2/auth/logout` | Logout (JWT invalidation) | Auth |
| POST | `/v2/users/register` | v2 registration | Rate Limit |
| GET | `/v2/health` | Health check | - |

---

## 3. Migration Strategy

### 3.1 Versioning & Routing Architecture

**URL Structure**:
- v1 endpoints: `/users`, `/auth`
- v2 endpoints: `/v2/users`, `/v2/auth`

**Router Configuration**:
```
Load Balancer
  ├─ /users → v1 handler
  ├─ /auth → v1 handler
  ├─ /v2/users → v2 handler
  └─ /v2/auth → v2 handler
```

**API Version Header** (optional for client detection):
```
Accept-Version: 1.0 (default)
Accept-Version: 2.0
```

### 3.2 Database Migration Strategy

#### Phase 1: Schema Extension (non-breaking)
- Add `jwt_tokens` table (parallel to `sessions`)
- Add `rate_limit_counters` table
- Add `error_logs` table for monitoring
- **No deletions** of v1 schema

```sql
-- New tables for v2
CREATE TABLE jwt_tokens (
  id UUID PRIMARY KEY,
  user_id UUID REFERENCES users(id) ON DELETE CASCADE,
  token_hash VARCHAR(255) UNIQUE NOT NULL,
  issued_at TIMESTAMP DEFAULT NOW(),
  expires_at TIMESTAMP NOT NULL,
  revoked_at TIMESTAMP,
  created_by VARCHAR(50) DEFAULT 'api-v2'
);

CREATE TABLE rate_limit_counters (
  id UUID PRIMARY KEY,
  identifier VARCHAR(255) NOT NULL, -- user_id or IP
  endpoint VARCHAR(255) NOT NULL,
  count INT DEFAULT 0,
  window_start TIMESTAMP DEFAULT NOW(),
  window_end TIMESTAMP,
  created_at TIMESTAMP DEFAULT NOW()
);

CREATE INDEX idx_jwt_user_id ON jwt_tokens(user_id);
CREATE INDEX idx_jwt_expires ON jwt_tokens(expires_at);
CREATE INDEX idx_rate_limit_window ON rate_limit_counters(window_start, window_end);
```

#### Phase 2: Dual-Write (Days 1-30)
- v2 endpoints write to both `sessions` (for v1 compat) and `jwt_tokens`
- v1 endpoints continue writing to `sessions` only
- During Phase 2, v1 sessions not synced to JWT table (acceptable, no forcing upgrades)

#### Phase 3: Deprecation (Days 31-90)
- v1 endpoints continue reading/writing `sessions`
- Clients receive deprecation headers: `Deprecation: true`, `Sunset: Sun, 18 Jun 2026 23:59:59 GMT`
- Data remains in both stores (no cleanup yet)

### 3.3 Dual-Operation Timeline

#### **Phase 1: Preparation & Dual-Write (Days 1-14)**

| Day | Activity | Owner | Deliverable |
|-----|----------|-------|-------------|
| 1-2 | Code review & environment setup | Platform | Dev env ready, v2 code in feature branch |
| 3-5 | Deploy v2 code behind feature flag (disabled) | DevOps | Feature flag configured, no traffic |
| 6-7 | Run dual-write tests (synthetic traffic) | QA | Test report: sync between sessions ↔ jwt_tokens |
| 8-10 | Performance baseline (v1 & v2 under load) | Performance | Latency, CPU, memory, DB load profiles |
| 11-12 | Canary deployment (v2 at 5% traffic) | DevOps | Metrics dashboard live |
| 13-14 | Canary validation & rollback drills | QA | Rollback procedure verified |

**Exit Criteria**: v2 latency ≤ v1 + 5%, error rate < 0.5%, no data loss in dual-write

#### **Phase 2: Controlled Rollout (Days 15-50)**

| Week | v2 Traffic % | Key Milestone | Monitoring Focus |
|------|-------------|---------------|------------------|
| 1 (Days 15-21) | 10% | Internal team testing | Error rates, latency |
| 2 (Days 22-28) | 25% | Early adopters invited | JWT token validity, rate limit accuracy |
| 3 (Days 29-35) | 50% | Public announcement | Cache invalidation, session conflicts |
| 4 (Days 36-42) | 75% | V1 deprecation docs published | Concurrency issues, race conditions |
| 5 (Days 43-50) | 90% | Customer migration support ready | Auth token expiry handling |

**Key Metrics Tracked**:
- v2 endpoint error rate vs. v1
- JWT token generation/validation latency (target: <10ms)
- Rate limit accuracy (false positives/negatives)
- Dual-write consistency (%)
- Customer-reported issues

#### **Phase 3: Stabilization & v1 Sunset (Days 51-90)**

| Period | Activity | Owner | Target |
|--------|----------|-------|--------|
| Days 51-75 | 95% v2, v1 in maintenance mode | Support | <5% v1 traffic |
| Days 76-85 | Final migrations, rollback drills | Ops | 99% v2 traffic |
| Days 86-89 | v1 endpoints return 410 Gone | DevOps | Graceful failures |
| Day 90 | v1 code removed from production | DevOps | v2-only deployment |

---

## 4. Risk Analysis & Mitigation

### 4.1 Critical Risks

#### **Risk R1: Data Inconsistency Between v1 & v2 Sessions**

**Probability**: High (80%) | **Impact**: Critical | **Severity**: 8/10

**Failure Modes**:
1. User logs in via v1 → `sessions` table has session
2. User makes request via v2 → JWT token created, but old v1 session still valid
3. User logs out via v1 → `sessions` deleted, but JWT still valid in Redis cache
4. Sessions get out of sync during dual-write phase

**Mitigation**:
- Implement atomic dual-write with transaction:
  ```sql
  BEGIN TRANSACTION;
    INSERT INTO sessions (...) VALUES (...);
    INSERT INTO jwt_tokens (...) VALUES (...);
  COMMIT;
  ```
- If v2 write fails, roll back v1 write immediately
- Session invalidation: delete from BOTH tables simultaneously
- Hourly reconciliation job: find orphaned v1 sessions without JWT, delete both
- Real-time monitoring: compare session counts between tables

**Rollback Trigger**: If data inconsistency > 1%, kill feature flag, revert to v1-only

---

#### **Risk R2: Rate Limit Bypass / Circumvention**

**Probability**: Medium (60%) | **Impact**: High | **Severity**: 7/10

**Failure Modes**:
1. Attacker spoofs IP headers (X-Forwarded-For) → rate limit per spoofed IP
2. Login endpoint limits per IP, but distributed attack from botnets → still floods API
3. Rate limit counter gets out of sync (clock skew on distributed servers)
4. Grace period after rate limit expires but counter not cleaned up

**Mitigation**:
- Rate limit key combines: `user_id` (auth) or `trusted_client_ip` (registration)
- Trusted IPs from reverse proxy only (validate X-Forwarded-For via proxy headers)
- Use Redis for rate limit counters (distributed, atomic):
  ```python
  # Redis key: f"rate_limit:{user_id or ip}:{endpoint}"
  count = redis.incr(key)
  redis.expire(key, 60)  # 60-second window
  if count > limit:
    return 429
  ```
- Clock sync enforcement: NTP on all servers, alerting if drift > 1 second
- Per-endpoint fine-tuning: login (5 req/min), register (3 req/min), API (100 req/min)

**Rollback Trigger**: If attack detected (rate limit bypass confirmed), disable v2 rate limiting for 10 minutes, revert to v1

---

#### **Risk R3: JWT Token Leakage / Expiry Mismatch**

**Probability**: Medium (50%) | **Impact**: Critical | **Severity**: 8/10

**Failure Modes**:
1. JWT not properly encrypted → token readable in logs
2. Expiry time mismatches between token and database (clock skew)
3. Token invalidation (logout) not propagated to all services
4. Refresh token refresh loop → tokens never actually expire
5. JWT secret rotation causes all tokens to become invalid instantly

**Mitigation**:
- JWT encryption: HS256 (HMAC-SHA256) with 256-bit random key
  - Secret rotation: weekly, new secret issued, old secret valid for 7 days
  - Old tokens remain valid during overlap period
- Token expiry enforcement:
  - Issued at (iat): server time
  - Expires at (exp): iat + 1 hour
  - Server validates `exp` before accepting token
  - Refresh endpoint: `POST /v2/auth/refresh` returns new JWT (same user_id)
- Token revocation on logout:
  - Add token to `jwt_blacklist` table (Redis set)
  - Check blacklist before every authenticated request
  - Cleanup: remove expired tokens from blacklist hourly
- Secrets management: AWS Secrets Manager or HashiCorp Vault
  - Secrets never in code/logs/config files
  - Automatic rotation alerts
- Log sanitization: never log full tokens, only first 8 chars: `jwt: eyJhbGc...`

**Rollback Trigger**: If token validation fails > 5%, disable JWT, fall back to v1 sessions

---

#### **Risk R4: Pagination Causing Data Consistency Issues**

**Probability**: Medium (55%) | **Impact**: Medium | **Severity**: 6/10

**Failure Modes**:
1. User on page 2, data inserted/deleted → user sees duplicates or gaps
2. Concurrent deletes between page fetches → cursor-based pagination misaligned
3. Default limit (20) causes explosion of small requests → performance drop
4. Sorting changes between requests → inconsistent pagination

**Mitigation**:
- Use **cursor-based pagination** (not offset-based) for user listings:
  ```json
  {
    "data": [...],
    "metadata": {
      "cursor": "user_uuid_12345",
      "next_cursor": "user_uuid_67890",
      "has_next": true
    }
  }
  ```
- Sort by stable, indexed field: `id` (UUID) or `created_at`
- Immutable snapshot: fetch timestamp at page 1, reuse for subsequent pages:
  ```sql
  SELECT * FROM users
  WHERE created_at >= $snapshot_time
  ORDER BY id
  LIMIT $limit
  ```
- Max limit: 100 (prevent memory exhaustion)
- Min limit: 1 (prevent pagination loop)
- Monitoring: track pagination skew (duplicate entries per session)

**Rollback Trigger**: If pagination skew > 0.1%, disable pagination, return all users

---

#### **Risk R5: Database Connection Pool Exhaustion**

**Probability**: Low (30%) | **Impact**: Critical | **Severity**: 8/10

**Failure Modes**:
1. v2 opens new connections for each request (no pooling) → pool saturates at 100 concurrent requests
2. Long-running queries hold connections → subsequent requests timeout
3. JWT token validation query per request, no caching → 2x queries per request vs. v1
4. Dual-write increases query volume 2x → connection pool overhead 2x

**Mitigation**:
- Connection pool sizing:
  - v1: 20 connections (baseline)
  - v2: 30 connections (40% headroom)
  - Total pool: 50 connections
  - Monitor: `active_connections / max_connections` ratio
  - Alert if > 80%
- Query timeout: 5 seconds (default)
  - Long queries killed after 5 sec
  - Client gets timeout error (retriable)
- JWT caching: in-process cache (Redis) with 5-minute TTL
  ```python
  cache_key = f"jwt:validate:{token_hash}"
  if cache.get(cache_key):
    return cached_result
  # validate from DB
  cache.set(cache_key, result, 300)  # 5 min
  ```
- Dual-write batching: collect writes, insert in batch (10 per query) instead of 1 per query
- Monitoring:
  - Query latency P99, P95, P50
  - Active connections count
  - Connection wait time
  - Failed connection attempts

**Rollback Trigger**: If active connections > 45 (90% of 50), disable v2, fall back to v1

---

#### **Risk R6: Client Incompatibility / Silent Failures**

**Probability**: High (70%) | **Impact**: High | **Severity**: 7/10

**Failure Modes**:
1. Old clients send request to `/v2/users`, expect v1 response format → parse error
2. Client caches v1 response, doesn't refresh → stale data
3. Pagination parameter missing → client code breaks on `metadata` field
4. Error response format changed → client error handlers fail silently
5. Clients in production haven't been updated → v2 upgrade breaks them

**Mitigation**:
- Explicit API versioning:
  - Url path: `/v2/` prefix for all v2 endpoints
  - Request header: `Accept: application/vnd.api+json; version=2.0`
  - Client must explicitly opt-in to v2 (no automatic upgrades)
- Backward compatibility layer for v1:
  - v1 endpoints continue working exactly as before
  - v2 endpoints are strictly new URLs (no shared handlers)
- Response compatibility testing:
  - Schema validation: JSON Schema for v2 responses
  - Regression tests: v1 request → v2 endpoint should fail with 404 (not v1 response)
  - Compatibility matrix: test all client versions (within last 2 major versions)
- Documentation:
  - Breaking changes clearly marked
  - Migration guide with code examples
  - Deprecation warnings in release notes (30 days before sunset)
- SDK updates:
  - Release v2 SDK alongside API
  - Old SDK continues working with v1
  - Clients must explicitly import new SDK
- Graceful degradation:
  - If v2 endpoint errors, suggest v1 alternative in error message
  - Example: `"message": "Use POST /auth/login instead of /v2/auth/login"`

**Rollback Trigger**: If client errors > 10% (incompatibility detected), issue hotfix API patch

---

### 4.2 Secondary Risks

#### **Risk R7: Rate Limit False Positives**

**Probability**: Medium (45%) | **Impact**: Medium | **Severity**: 5/10

**Mitigation**:
- Whitelist known load testing IPs
- Implement burst allowance (10 extra requests after limit)
- Exponential backoff: clients should wait before retrying
- Metrics: track false positives (legitimate users hitting limits)

---

#### **Risk R8: JWT Secret Rotation Failure**

**Probability**: Low (20%) | **Impact**: Critical | **Severity**: 8/10

**Mitigation**:
- Secret rotation automated via Vault
- Old secret kept valid for 7 days during rotation
- Monitoring: track old vs. new secret usage
- Manual override: admin can extend rotation window

---

#### **Risk R9: Monitoring System Failure**

**Probability**: Medium (40%) | **Impact**: High | **Severity**: 7/10

**Mitigation**:
- Independent monitoring stack (separate from main app)
- Synthetic monitoring: automated health checks every 30 seconds
- Alert routing: SMS for critical errors, email for warnings
- Audit trail: all alerts logged to immutable store

---

## 5. Failure Modes & Recovery Scenarios

### 5.1 Scenario: v2 Panic Response Rate Spikes to 50%

**Symptoms**:
- Monitoring alerts: error rate > 5% on v2 endpoints
- Logs show: `"error": "INVALID_TOKEN"` or `"error": "DATABASE_TIMEOUT"`

**Root Causes**:
1. Database connectivity issue (connection pool exhausted)
2. JWT validation query timeout
3. Rate limit counter Redis down

**Recovery Steps** (in order):

**Immediate (< 2 minutes)**:
```
1. Trigger manual canary rollback:
   - Set feature flag "v2_enabled" = false
   - v2 requests now return 503 with "Service Temporarily Unavailable"
   - v1 endpoints continue operating normally

2. Create incident ticket (P1)
   - Assign on-call DBA + backend engineer
```

**Investigation (2-5 minutes)**:
```
3. Check database health:
   - Query: SELECT * FROM pg_stat_activity;
   - Confirm connection count < 50 (our limit)
   - Check long-running queries: SELECT pid, query, NOW()-query_start FROM pg_stat_activity WHERE query_start < NOW() - INTERVAL '5 sec';

4. Restart connection pool (if needed):
   - Kill idle connections: SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE state = 'idle' AND pid <> pg_backend_pid();

5. Check Redis (JWT cache):
   - redis-cli: PING → should respond "PONG"
   - If Redis down, restart: systemctl restart redis

6. Check logs for patterns:
   - grep "INVALID_TOKEN" app.log | wc -l
   - grep "DATABASE_TIMEOUT" app.log | wc -l
```

**Recovery (5-15 minutes)**:
```
7. If database issue fixed:
   - Re-enable v2 gradually: set feature flag to 5% traffic
   - Monitor error rate for 2 minutes
   - If stable, increase to 25%, 50%, etc. until 100%

8. If issue persists:
   - Scale up database: add read replicas
   - Scale up application servers: spin up 2 more pods
   - Enable aggressive caching: Redis TTL → 1 minute

9. Post-incident:
   - Add circuit breaker: if v2 error rate > 5% for 30 sec, auto-disable
   - Add connection pool monitoring: alert at 80% usage
   - Load test new configuration
```

---

### 5.2 Scenario: JWT Tokens Not Accepted After Secret Rotation

**Symptoms**:
- Client receives 401 Unauthorized
- Logs show: `"error": "INVALID_SIGNATURE"`
- User must re-login

**Root Causes**:
1. Old secret not kept valid during rotation
2. Token validation checks only new secret (missing old secret fallback)
3. Clock skew on validation server (time mismatch)

**Recovery Steps**:

```
Immediate:
1. Verify secret rotation timestamp:
   - OLD_SECRET = "abc123..." (valid until 2026-03-25 00:00 UTC)
   - NEW_SECRET = "xyz789..." (active from 2026-03-18 00:00 UTC)
   - Overlap window: 7 days ✓

2. Check token validation code:
   - jwt.verify(token, NEW_SECRET) — should have fallback to OLD_SECRET
   - If missing: deploy hotfix to accept both secrets

3. Validate server clocks:
   - aws ec2 describe-instances | grep -i time
   - ntpstat on each server → should sync within 1 second
   - If drift > 5 sec: restart ntpd

4. Issue new tokens:
   - Provide refresh endpoint: POST /v2/auth/refresh (works with old token)
   - Existing sessions NOT affected, only new logins

Investigation:
5. Audit token validation logs:
   - Count tokens rejected with old secret: grep "INVALID_SIGNATURE" | wc -l
   - If > 100, issue critical alert

Recovery:
6. If many users affected:
   - Extend old secret validity: +7 days
   - Issue forced refresh request (background job): bulk call /v2/auth/refresh for all users
   - Notify users (email): "Please log back in for security update"

Post-incident:
7. Add validation test:
   - Tokens signed with old secret must still validate during overlap period
   - Regression test added to CI/CD
```

---

### 5.3 Scenario: Rate Limit Allows DDoS Attack to Succeed

**Symptoms**:
- Endpoint response time degraded (5+ seconds)
- Error rate spiking: 50% of requests fail with 503
- Monitoring: traffic spike 10x normal

**Root Causes**:
1. Rate limit not enforced on registration endpoint (critical bug)
2. Attacker uses distributed botnet (many IPs) → bypass per-IP limits
3. Rate limit Redis cache missing → falls back to database (slow)

**Recovery Steps**:

```
Immediate (< 1 minute):
1. Identify attack IP(s):
   - tail -f app.log | grep "429 Too Many Requests"
   - Extract IPs: awk '{print $1}' | sort | uniq -c | sort -rn | head -20
   - Example: 10000 requests from 5.6.7.8 in 30 seconds

2. Emergency rate limit tightening:
   - Reduce login limit: 5 req/min → 1 req/min (per IP)
   - Reduce registration limit: 3 req/min → 0.5 req/min (per IP)
   - Update config: SET_CONFIG rate_limit_multiplier 0.1 (10x stricter)
   - Effective immediately (no redeploy needed)

3. Enable WAF rules (if available):
   - Block IPs hitting rate limit > 100 times
   - AWS WAF: block 5.6.7.8, 5.6.7.9, ... (add to blocklist)

4. Mitigate database load:
   - Enable read-only mode for non-critical endpoints
   - Disable rate limit logging (write-heavy)

Investigation (2-5 minutes):
5. Confirm rate limit enforcement:
   - Query: SELECT COUNT(*) FROM rate_limit_counters WHERE count > limit;
   - Should be 0 (all blocked at limit)
   - If > 100: rate limiting not working

6. Check Redis health:
   - redis-cli: INFO stats → track requests/sec
   - If > 100k req/sec: Redis is saturated
   - If Redis down: fall back to in-memory cache (temporary)

Recovery (5-15 minutes):
7. Once traffic normalized:
   - Analyze attack pattern: is it random IPs or coordinated botnet?
   - If coordinated: work with ISP to block botnet
   - If random: strengthen rate limit (as done above)

8. Restore normal limits:
   - Gradual restore: 0.1x → 0.5x → 1.0x over 10 minutes
   - Monitor error rate during restoration
   - If attack resumes, stay at stricter limits

Post-incident:
9. Prevention measures:
   - Implement IP reputation scoring (Maxmind GeoIP)
   - Block requests from datacenter IPs for registration endpoint
   - Add CAPTCHA on registration endpoint
   - Implement exponential backoff: if client hits rate limit 5 times in 1 hour, require CAPTCHA
```

---

### 5.4 Scenario: Data Loss in Dual-Write Phase

**Symptoms**:
- User reports: "I registered but can't log in"
- Monitoring: `sessions` table has 10,000 rows, `jwt_tokens` has 8,000 rows (mismatch)

**Root Causes**:
1. Dual-write transaction partially fails (v1 succeeds, v2 fails)
2. Reconciliation job not running correctly
3. Database replication lag between primary and read replicas

**Recovery Steps**:

```
Immediate (< 1 minute):
1. Identify affected users:
   - SELECT COUNT(*) FROM sessions s LEFT JOIN jwt_tokens t ON s.user_id = t.user_id WHERE t.id IS NULL;
   - This counts sessions without corresponding JWT tokens
   - If > 100: escalate to P1

2. Pause new registrations:
   - Set feature flag: "registration_enabled" = false
   - Return 503 to new registration attempts
   - Prevent more data loss

3. Verify data integrity:
   - sessions table: SELECT COUNT(*) FROM sessions;
   - jwt_tokens table: SELECT COUNT(*) FROM jwt_tokens;
   - Expected: counts should be close (within 1%)

Investigation (1-5 minutes):
4. Find last successful dual-write:
   - Check logs: grep "DUAL_WRITE_SUCCESS" app.log | tail -100
   - Identify timestamp of last success
   - Query: SELECT * FROM sessions WHERE created_at > $timestamp AND created_at < NOW();

5. Check for partial writes:
   - Query: SELECT * FROM sessions WHERE user_id IN (SELECT DISTINCT user_id FROM sessions s LEFT JOIN jwt_tokens t ON s.user_id = t.user_id WHERE t.id IS NULL);
   - These are affected users
   - Export to CSV for manual reconciliation

6. Analyze root cause:
   - Check application logs: grep "DUAL_WRITE_FAILED" app.log
   - Check database logs: tail -f /var/log/postgresql/postgresql.log | grep error
   - Look for: deadlocks, constraint violations, network timeouts

Recovery (5-15 minutes):
7. If cause was transaction failure:
   - Create recovery transaction:
     ```sql
     INSERT INTO jwt_tokens (user_id, token_hash, issued_at, expires_at, created_by)
     SELECT s.user_id, s.token_hash, s.created_at, s.expires_at, 'recovery-reconciliation'
     FROM sessions s
     LEFT JOIN jwt_tokens t ON s.user_id = t.user_id
     WHERE t.id IS NULL;
     ```
   - Run in background (may take minutes for large datasets)

8. If cause was replication lag:
   - Verify replication status: SELECT slot_name, restart_lsn, confirmed_flush_lsn FROM pg_replication_slots;
   - Restart replication if needed: SELECT pg_wal_lsn_diff(pg_current_wal_lsn(), confirmed_flush_lsn());
   - Monitor until lag < 1 second

9. Re-enable registrations:
   - Once recovery completes, set feature flag: "registration_enabled" = true
   - Resume normal operations

Post-incident:
10. Prevention:
    - Add dual-write test to every deployment
    - Automated reconciliation job: runs every 1 minute (not hourly)
    - Monitoring: alert if session/JWT count mismatch > 0.5%
    - Enforce read consistency: query both tables before returning success to user
```

---

## 6. Rollback Strategy

### 6.1 Immediate Rollback (< 5 minutes)

**Trigger**: Manual or automatic based on error rate threshold

**Steps**:
```bash
# 1. Disable v2 feature flag
kubectl set env deployment/user-api-service V2_ENABLED=false

# 2. Verify v1 is receiving 100% traffic
kubectl logs -f deployment/user-api-service | grep "v2_enabled=false"

# 3. Confirm error rate drops
# Monitor Datadog/Prometheus: error_rate should drop within 1 minute
watch -n 5 'curl -s http://localhost:9090/api/v1/query?query=error_rate | jq .data.result'

# 4. Clear v2 caches
# Sessions and JWT tokens left as-is (not deleted, for later reconciliation)
redis-cli FLUSHDB  # Be careful! Only if Redis holds only v2 caches
```

**Timeline**:
- T+0s: Alert triggered
- T+30s: Feature flag disabled
- T+60s: Traffic normalized
- T+120s: Incident response team notified

---

### 6.2 Data Rollback (if data corruption occurred)

**Scenario**: Dual-write created orphaned sessions

**Steps**:
```bash
# 1. Take database snapshot (if not already available)
pg_dump user_api_prod > /backups/user_api_prod_2026-03-18_T10-05.sql.gz

# 2. Identify corruption window
SELECT created_at FROM sessions ORDER BY created_at DESC LIMIT 1;  # Latest session
# Assume corruption started at 2026-03-18 09:50:00

# 3. Restore sessions table to last good state
# Option A: Point-in-time restore (if WAL archive available)
pg_restore --single-transaction -d user_api_prod /backups/user_api_prod_2026-03-18_T09-30.sql.gz

# Option B: Delete corrupted sessions manually
DELETE FROM sessions WHERE created_at >= '2026-03-18 09:50:00';
DELETE FROM jwt_tokens WHERE created_at >= '2026-03-18 09:50:00';

# 4. Verify data consistency
SELECT COUNT(*) FROM sessions;
SELECT COUNT(*) FROM jwt_tokens;
# Counts should now be balanced

# 5. Resume operations
kubectl set env deployment/user-api-service V2_ENABLED=true (once fixed)
```

---

### 6.3 Code Rollback (if code defect found)

**Trigger**: Critical bug in v2 code (not environment/data issue)

**Steps**:
```bash
# 1. Revert to last known good commit
git revert --no-edit abc1234567  # Commit hash of v2 deployment

# 2. Rebuild and redeploy
docker build -t user-api-service:$(git rev-parse --short HEAD) .
docker push user-api-service:$(git rev-parse --short HEAD)
kubectl set image deployment/user-api-service user-api-service=user-api-service:$(git rev-parse --short HEAD)

# 3. Wait for rollout
kubectl rollout status deployment/user-api-service --timeout=5m

# 4. Verify v1 is fully operational
curl -s http://user-api-service:8080/health | jq .status  # Should be "ok"
```

---

### 6.4 Partial Rollback (feature flag at granular level)

**Trigger**: Specific endpoint failing (e.g., rate limit), others working

**Steps**:
```bash
# Feature flags for individual v2 endpoints
kubectl set env deployment/user-api-service \
  V2_AUTH_ENABLED=false \
  V2_USERS_ENABLED=true \
  V2_RATE_LIMIT_ENABLED=false

# Result: v2 auth/rate limit disabled, v1 auth used
# v2 users endpoint still active
```

---

### 6.5 Automated Rollback Triggers

| Metric | Threshold | Action | Recovery Time |
|--------|-----------|--------|----------------|
| Error Rate | > 5% for 2 min | Disable v2 | Auto-enable when < 1% for 5 min |
| Response Latency P99 | > 2 sec | Reduce v2 traffic to 10% | Gradually restore if < 500ms for 10 min |
| Database Connections | > 45 (90% of 50) | Disable v2 | Auto-enable when < 30 (60%) |
| Rate Limit Bypass | > 10 bypasses/min | Disable rate limiting | Manual re-enable after root cause fix |
| Data Inconsistency | > 1% sessions without JWT | Pause new registrations | Auto-resume after reconciliation |

---

## 7. Monitoring & Observability

### 7.1 Key Metrics (All Endpoints)

#### **API Performance**
```
# Latency (milliseconds)
v2_endpoint_latency_p50: 50-100ms
v2_endpoint_latency_p95: 150-300ms
v2_endpoint_latency_p99: 300-500ms (alert if > 1000ms)

# Throughput
v2_requests_per_second: baseline 50 req/s
v2_requests_per_minute: 3000 req/min

# Error Rate
v2_error_rate: < 0.5% (alert if > 1%)
v2_4xx_errors: validation, auth, rate limit
v2_5xx_errors: server errors (alert immediately if > 0.1%)
```

#### **Authentication & Tokens**
```
# JWT Token Metrics
v2_jwt_issued_per_minute: 100-200
v2_jwt_validation_latency_p99: < 10ms
v2_jwt_validation_failures: < 0.1% (alert if > 1%)
v2_jwt_refresh_rate: 20-50 per minute
v2_token_expiry_errors: 0 (no users locked out)

# Session Comparison
v1_sessions_count: 10,000
v2_jwt_tokens_count: should match v1 ± 1%
v1_v2_session_mismatch: alert if > 1%
```

#### **Rate Limiting**
```
# Rate Limit Accuracy
v2_rate_limit_429_responses: expected rate
v2_rate_limit_false_positives: 0 (alert if any)
v2_rate_limit_bypass_attempts: 0 (alert immediately)
v2_rate_limit_redis_latency_p99: < 5ms
v2_rate_limit_lock_contention: < 1% (tail latency increase)
```

#### **Database Health**
```
# Connection Pool
db_active_connections: 20-30 (out of 50 max)
db_idle_connections: 10-20
db_connection_wait_time_p99: < 100ms

# Query Performance
db_query_latency_p95: 10-50ms
db_query_latency_p99: 50-150ms (alert if > 500ms)
db_slow_queries: count (alert if > 5 per minute)

# Replication
db_replication_lag_bytes: < 1MB (< 1 second)
db_snapshot_reconciliation_duration: < 2 minutes
```

#### **Data Consistency**
```
# Dual-Write Consistency
dual_write_success_rate: 99.9% (alert if < 99%)
sessions_without_jwt_tokens: < 10 (< 0.1%)
jwt_tokens_without_sessions: 0 (orphaned tokens)
last_reconciliation_time: within last 5 minutes
```

### 7.2 Monitoring Dashboard (Real-time)

**Datadog Dashboard**: `api-migration-v2-monitoring`

**Sections**:
1. **Overview** (top-level health)
   - v2 error rate (big number, red if > 1%)
   - v2 latency P99 (big number, yellow if > 500ms)
   - Active requests (gauge, alert if > 1000 concurrent)
   - Database connection pool (gauge)

2. **v2 vs v1 Comparison** (side-by-side)
   - Error rate: v1 vs v2
   - Latency: v1 vs v2 (stacked area chart)
   - Throughput: v1 vs v2 (stacked line chart)
   - Traffic split: % of requests to v2

3. **JWT & Auth**
   - Token generation rate (line chart)
   - Token validation latency (histogram)
   - Token refresh rate (line chart)
   - Validation failures by reason (stacked bar)

4. **Rate Limiting**
   - 429 responses per minute (line chart)
   - Rate limit violations by endpoint (bar chart)
   - Redis latency (histogram)
   - False positives (count)

5. **Database**
   - Connection pool usage (gauge)
   - Query latency P95, P99 (line chart)
   - Slow query count (line chart, alert at > 5/min)
   - Replication lag (gauge)

6. **Data Consistency**
   - Sessions vs JWT tokens (line chart, should track together)
   - Orphaned sessions (count, should be 0)
   - Last reconciliation status (timestamp)

### 7.3 Alerting Rules

```yaml
alerts:
  # Critical: immediate action required
  - name: V2_ERROR_RATE_CRITICAL
    condition: error_rate_v2 > 5% for 2 minutes
    severity: P1
    action: Auto-disable v2, page on-call engineer

  - name: DB_CONNECTION_POOL_EXHAUSTED
    condition: active_connections > 45 for 1 minute
    severity: P1
    action: Auto-scale pods, notify DBA

  - name: DATA_INCONSISTENCY_CRITICAL
    condition: (sessions_count - jwt_tokens_count) / sessions_count > 1%
    severity: P1
    action: Pause registrations, notify data team

  - name: JWT_VALIDATION_FAILING
    condition: jwt_validation_failure_rate > 1% for 2 minutes
    severity: P1
    action: Check secret rotation, notify security team

  - name: RATE_LIMIT_BYPASS_DETECTED
    condition: rate_limit_bypass_attempts > 10 in 1 minute
    severity: P1
    action: Trigger DDoS response, block IPs, page on-call

  # High: requires investigation within 15 minutes
  - name: V2_LATENCY_DEGRADATION
    condition: latency_p99_v2 > 1000ms for 5 minutes
    severity: P2
    action: Notify backend team, begin investigation

  - name: SLOW_QUERIES_DETECTED
    condition: slow_query_count > 5 per minute for 5 minutes
    severity: P2
    action: Notify DBA, consider query optimization

  - name: RATE_LIMIT_FALSE_POSITIVE
    condition: rate_limit_false_positive_count > 0 for 1 minute
    severity: P2
    action: Review rate limit configuration, investigate client

  # Medium: track for trends
  - name: V2_TRAFFIC_IMBALANCE
    condition: v2_traffic_split < 10% of expected (when at 50% target)
    severity: P3
    action: Check feature flag, notify product team
```

### 7.4 Logging Strategy

**Log Format** (JSON for parsing):
```json
{
  "timestamp": "2026-03-18T09:59:35.123Z",
  "service": "user-api",
  "environment": "prod",
  "version": "v2",
  "request_id": "req-abc123xyz",
  "user_id": "user-uuid-123",
  "endpoint": "POST /v2/auth/login",
  "method": "POST",
  "path": "/v2/auth/login",
  "status_code": 200,
  "latency_ms": 45,
  "error": null,
  "rate_limit_key": "ip:192.168.1.100",
  "rate_limit_remaining": 99,
  "message": "User successfully authenticated"
}
```

**Log Retention**:
- Real-time: CloudWatch/Datadog (7 days, searchable)
- Archive: S3 (30 days, queryable via Athena)
- Compliance: Immutable log store (3 years, encrypted)

**Log Sampling** (to prevent log explosion):
- Success logs (200): 1% sample (1 in 100)
- Errors (4xx, 5xx): 100% sample (all logged)
- Rate limit (429): 10% sample (1 in 10)

---

## 8. Backward Compatibility & Versioning

### 8.1 Explicit Version Coexistence

**v1 Behavior** (unchanged):
```
POST /auth/login
Request:
  {
    "email": "user@example.com",
    "password": "password123"
  }

Response (v1):
  {
    "status": "ok",
    "session_id": "session-uuid-123",
    "user": {
      "id": "user-uuid-123",
      "email": "user@example.com",
      "name": "John Doe"
    }
  }

Status: 200 OK
Set-Cookie: session=session-uuid-123; Path=/; HttpOnly
```

**v2 Behavior** (new responses, same input):
```
POST /v2/auth/login
Request:
  {
    "email": "user@example.com",
    "password": "password123"
  }

Response (v2):
  {
    "data": {
      "token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
      "user": {
        "id": "user-uuid-123",
        "email": "user@example.com",
        "name": "John Doe"
      }
    },
    "metadata": {
      "request_id": "req-abc123xyz",
      "timestamp": "2026-03-18T09:59:35Z"
    }
  }

Status: 200 OK
Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...
```

### 8.2 Deprecation Strategy

**Timeline**:
- **Days 1-30**: v1 fully functional, v2 available
- **Days 31-60**: v1 marked deprecated (response header: `Deprecation: true`)
- **Days 61-90**: v1 returns 410 Gone (client gets clear error)
- **Day 91+**: v1 removed from code, v2-only

**Deprecation Headers**:
```http
HTTP/1.1 200 OK
Deprecation: true
Sunset: Sun, 18 Jun 2026 23:59:59 GMT
Link: </v2/auth/login>; rel="successor-version"
```

**Error Message When Deprecated**:
```json
{
  "error": {
    "code": "API_VERSION_DEPRECATED",
    "message": "API v1 is deprecated and will be removed on June 18, 2026. Please migrate to /v2/auth/login.",
    "status": 410,
    "details": {
      "sunset_date": "2026-06-18",
      "upgrade_guide": "https://docs.example.com/api-migration-guide"
    }
  }
}
```

### 8.3 Migration Path Examples

#### **Example 1: Login Migration (v1 → v2)**

**v1 Client Code**:
```javascript
// Old client code
const response = await fetch('/auth/login', {
  method: 'POST',
  body: JSON.stringify({ email, password })
});
const data = await response.json();
const sessionId = data.session_id;  // Extract session
localStorage.setItem('session', sessionId);
```

**v2 Client Code**:
```javascript
// New client code
const response = await fetch('/v2/auth/login', {
  method: 'POST',
  body: JSON.stringify({ email, password })
});
const data = await response.json();
const token = data.data.token;  // Extract token from nested data
localStorage.setItem('jwt', token);  // Store as JWT, not session
```

**Migration Window**:
- Days 1-30: Use v2, but keep v1 as fallback
  ```javascript
  try {
    const response = await fetch('/v2/auth/login', {...});
    const token = response.json().data.token;
  } catch (error) {
    // Fallback to v1
    const response = await fetch('/auth/login', {...});
    const sessionId = response.json().session_id;
  }
  ```
- Days 31-90: v2 primary, v1 fallback warns client
  ```javascript
  if (response.headers.get('Deprecation') === 'true') {
    console.warn('v1 API deprecated, upgrade now');
  }
  ```

#### **Example 2: User List Pagination (v1 → v2)**

**v1 Client** (no pagination):
```javascript
const response = await fetch('/users');
const users = response.json();  // Returns all users, may be 10,000+
```

**v2 Client** (with pagination):
```javascript
const response = await fetch('/v2/users?page=1&limit=20');
const data = response.json();
const users = data.data;  // Returns 20 users
const totalPages = data.metadata.pages;
```

---

## 9. Testing Strategy

### 9.1 Pre-Migration Testing

#### **Unit Tests**
- JWT generation/validation: 50+ test cases
- Rate limiter logic: 30+ test cases
- Pagination cursor logic: 20+ test cases
- Error formatting: 20+ test cases
- Dual-write transactions: 30+ test cases

#### **Integration Tests**
- End-to-end v1 flow: register → login → update profile → logout
- End-to-end v2 flow: register → login → list users (paginated) → update → logout
- Cross-version: v1 user logs in → v2 API accepts their session (if compatible)
- Dual-write consistency: user registration creates entry in both tables

#### **Load Tests** (pre-migration baseline)
- v1 API: 1000 concurrent users for 5 minutes
  - Measure: latency P99, error rate, database load
  - Target: < 200ms P99, < 0.1% errors
- v2 API: same 1000 concurrent users
  - Target: v2 latency ≤ v1 + 10% (< 220ms P99)

#### **Chaos Tests** (failure scenarios)
- Database down: API returns 503 within 5 seconds
- Redis down (rate limit cache): API falls back to in-memory (slower but functional)
- JWT secret rotation: old tokens remain valid for 7-day overlap
- Connection pool exhaustion: queued requests handled, none dropped

### 9.2 Canary Testing

**Phase 1 Canary (Days 6-12)**:
- 5% traffic to v2 (95% to v1)
- Monitor for 72 hours
- Exit criteria:
  - Error rate < 0.5%
  - Latency P99 < v1 + 10%
  - No data corruption
  - No security issues

**Phase 2 Canary (Days 15-21)**:
- 10% traffic to v2
- Internal stakeholders testing
- Exit criteria: same as Phase 1

### 9.3 Client Compatibility Testing

| Client Version | v1 Compat | v2 Compat | Test Status |
|----------------|-----------|-----------|-------------|
| Mobile iOS v1.0 (legacy) | ✓ | ✗ (old SDK) | Must stay on v1 |
| Mobile iOS v2.0 | ✓ | ✓ | Can upgrade to v2 |
| Web Client v1.x | ✓ | ✗ | Must stay on v1 |
| Web Client v2.0 | ✓ | ✓ | Can upgrade to v2 |
| Third-party integrations | ✓ (pinned v1) | ✗ | Stays on v1 until notified |

---

## 10. Success Criteria

| Criterion | Target | Measurement | Owner |
|-----------|--------|-------------|-------|
| **Zero Downtime** | 0 minutes | Incident log | DevOps |
| **Error Rate** | < 0.5% (v2) | Datadog metrics | Backend |
| **Latency** | P99 ≤ v1 + 10% | Datadog histograms | Backend |
| **Client Adoption** | 90% on v2 by day 90 | Feature flag tracking | Product |
| **Data Consistency** | 100% (no orphans) | Hourly reconciliation report | Database |
| **Security** | 0 JWT leaks | Code review + pen test | Security |
| **Documentation** | 100% complete | Migration guide + API docs | Engineering |
| **Support Readiness** | All team trained | Training completion checklist | Operations |

---

## 11. Resource & Skills Requirements

### 11.1 Team Composition

| Role | Count | Responsibilities | Skills |
|------|-------|------------------|--------|
| **Tech Lead** | 1 | Architecture, code review, escalations | System design, API design |
| **Backend Engineer** | 2 | v2 code development, testing | TypeScript/Python, REST APIs |
| **Database Engineer** | 1 | Schema migration, monitoring, optimization | PostgreSQL, replication |
| **DevOps Engineer** | 1 | Deployment, feature flags, monitoring | Kubernetes, CI/CD, Datadog |
| **QA Engineer** | 1 | Test planning, load testing, chaos testing | Performance testing, scripting |
| **Product Manager** | 1 | Client communication, timeline | Customer management |
| **Security Engineer** | 0.5 | JWT review, rate limiting review | Cryptography, API security |

**Total**: 6.5 FTE for 90 days

### 11.2 Tools & Infrastructure

| Category | Tool | Purpose |
|----------|------|---------|
| **Monitoring** | Datadog + CloudWatch | Real-time metrics, alerting |
| **Database** | PostgreSQL + pgAdmin | Primary data store + admin |
| **Caching** | Redis | Rate limit counters, JWT cache |
| **Deployment** | Kubernetes + ArgoCD | Container orchestration |
| **Feature Flags** | LaunchDarkly | Traffic control, gradual rollout |
| **Testing** | k6 + JMeter | Load testing |
| **Secrets** | AWS Secrets Manager | JWT secret rotation |
| **Logging** | ELK Stack + S3 | Log aggregation, archival |

---

## 12. Appendix: Decision Log & References

### 12.1 Design Decisions

**Decision 1**: JWT vs. OAuth2
- **Chosen**: JWT (HS256)
- **Rationale**: Simpler implementation for internal API, no external identity provider needed
- **Trade-off**: Less flexible than OAuth2, but sufficient for v1→v2 migration scope

**Decision 2**: Offset-based vs. Cursor-based Pagination
- **Chosen**: Cursor-based
- **Rationale**: More efficient for large datasets, handles inserts/deletes gracefully
- **Trade-off**: More complex for clients, but better UX (no duplicate/missing items)

**Decision 3**: In-Memory vs. Redis Rate Limiting
- **Chosen**: Redis (primary) + in-memory fallback
- **Rationale**: Distributed, atomic, survives pod restarts
- **Trade-off**: Additional dependency (Redis), but critical for accuracy

**Decision 4**: Dual-Write or Read-Replica?
- **Chosen**: Dual-write (sessions + JWT tokens)
- **Rationale**: Allows graceful fallback to v1, no forced migration
- **Trade-off**: Increased write latency (2x), complexity in transaction handling

**Decision 5**: 3-Month Timeline Feasibility
- **Analysis**: 90 days is tight but achievable with:
  - Phased rollout (10% → 25% → 50% → 90% → 100%)
  - Automated testing & monitoring
  - Clear rollback procedures
  - Dedicated team (6.5 FTE)
- **Risk**: Compressed schedule may miss edge cases; recommend buffer (4-month plan with 1-month contingency)

### 12.2 Rollback Decision Tree

```
┌─ Critical Error Detected
├─ Is error rate > 5% for 2 minutes?
│  ├─ YES → Auto-rollback v2 (disable feature flag)
│  └─ NO → Continue monitoring
├─ Is database connection pool > 90%?
│  ├─ YES → Scale up pods, continue monitoring v2
│  └─ NO → Continue
├─ Is data inconsistency > 1%?
│  ├─ YES → Manual rollback (pause registrations, investigate)
│  └─ NO → Continue
├─ Is JWT validation failure rate > 1%?
│  ├─ YES → Manual rollback (check secret rotation)
│  └─ NO → Continue monitoring
└─ No critical errors → Proceed with next rollout phase
```

### 12.3 References & Resources

- **API Design Guide**: https://restfulapi.net/
- **JWT Best Practices**: https://tools.ietf.org/html/rfc7519
- **Rate Limiting Algorithms**: https://en.wikipedia.org/wiki/Token_bucket
- **PostgreSQL Replication**: https://www.postgresql.org/docs/current/warm-standby.html
- **Kubernetes Rolling Deployment**: https://kubernetes.io/docs/concepts/workloads/controllers/deployment/
- **NIST Cryptography Standards**: https://nvlpubs.nist.gov/nistpubs/SpecialPublications/NIST.SP.800-175B.pdf

---

## 13. Conclusion

This migration plan balances **speed** (90-day timeline) with **safety** (comprehensive rollback, monitoring, testing). The dual-API strategy ensures zero downtime and client optionality, while extensive monitoring and failure mode analysis provide confidence in each rollout phase.

**Next Steps**:
1. **Week 1**: Team kickoff, environment setup, code review
2. **Week 2**: Load testing baseline, canary deployment preparation
3. **Week 3-12**: Phased rollout, daily monitoring sync
4. **Week 13**: v1 sunset, post-mortem, lessons learned

**Success Probability**: 85% (assuming no unforeseen infrastructure failures or major client incompatibilities)

---

**Plan Author**: Cloud Architecture Team
**Date**: 2026-03-18
**Status**: Ready for Review & Approval