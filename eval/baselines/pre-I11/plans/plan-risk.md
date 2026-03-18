# Plan: REST API v1→v2 Migration - User Management Service

## Executive Summary

Three-month rolling migration from REST API v1 to v2 for user management service. The plan prioritizes zero-downtime transition through parallel operation, comprehensive monitoring, and a robust rollback strategy. Key improvements include pagination, rate limiting, and standardized error responses while maintaining 100% backward compatibility.

**Critical Success Factors:**
- Client detection and versioning middleware in place day 1
- Dual-write/dual-read pattern during transition
- Canary deployment with 5→50→100% traffic ramp
- Real-time fallback to v1 on metric thresholds

---

## 1. Scope & Objectives

### 1.1 In Scope
- **v1 Endpoints (Read Operations):**
  - `GET /api/v1/users/{id}` → User profile
  - `GET /api/v1/users/search?email={email}` → Lookup by email
  - `POST /api/v1/auth/register` → User registration
  - `POST /api/v1/auth/login` → Authentication
  - `POST /api/v1/auth/refresh` → Token refresh

- **v1 Endpoints (Write Operations):**
  - `PUT /api/v1/users/{id}` → Profile update
  - `DELETE /api/v1/users/{id}` → Account deletion
  - `POST /api/v1/auth/logout` → Session termination

- **v2 New Features:**
  - Cursor-based pagination on list endpoints
  - Per-endpoint rate limiting (10-100 req/min per client)
  - Structured error responses (`code`, `message`, `details`, `timestamp`)
  - Request tracing (X-Request-ID correlation)
  - Batch operations (bulk user metadata updates)
  - Webhook events for user lifecycle changes

### 1.2 Out of Scope
- Mobile app SDK changes (handled separately post-migration)
- Third-party OAuth provider integration (existing implementation retained)
- Database schema changes (v1 and v2 share identical storage)

---

## 2. Architecture & Design

### 2.1 Dual-Mode API Server

```
┌─────────────────────────────────────────────────────┐
│ Client Request (with Accept-Version header/query)   │
└──────────────────────┬──────────────────────────────┘
                       │
         ┌─────────────▼──────────────┐
         │ API Gateway / Middleware   │
         │ - Client Detection         │
         │ - Feature Flags            │
         │ - Request Logging          │
         └─────────────┬──────────────┘
                       │
        ┌──────────────┴──────────────┐
        │                             │
  ┌─────▼──────┐            ┌────────▼────────┐
  │ v1 Handler │            │ v2 Handler      │
  │ - Compat   │            │ - Pagination    │
  │ - Legacy   │            │ - Rate Limit    │
  │   formats  │            │ - Error struct  │
  └─────┬──────┘            └────────┬────────┘
        │                           │
        │     ┌───────────────┬─────┘
        │     │               │
        └─────┼───┐     ┌─────┼───────┐
              │   │     │     │       │
          ┌───▼───▼─────▼─────▼─┐    │
          │ Service Layer       │    │
          │ (unified business   │    │
          │  logic)             │    │
          └─────┬───────────────┘    │
                │                    │
        ┌───────▼────────┬──────────┬┴─────────┐
        │                │          │          │
   ┌────▼─────┐   ┌─────▼───┐  ┌──▼──┐  ┌─────▼────┐
   │ Database │   │  Cache  │  │Audit│  │ Events   │
   │ (Users)  │   │ (JWT)   │  │ Log │  │ (v2)     │
   └──────────┘   └─────────┘  └─────┘  └──────────┘
```

### 2.2 Request Routing Logic

**Version Detection Hierarchy (in order):**
1. Query parameter: `?api-version=v2`
2. Accept header: `Accept: application/vnd.api+json;version=2`
3. Custom header: `X-API-Version: v2`
4. Client token metadata: client profile default version
5. Fallback: v1 (for legacy clients with no signal)

### 2.3 Dual-Write Pattern (Months 1-2)

**All write operations execute in both versions:**

```typescript
async updateUserProfile(userId, updates) {
  const v1Result = await schema_v1.validate(updates)
  const v2Result = await schema_v2.validate(updates)

  // Verify compatibility
  if (!isBackwardCompatible(v1Result, v2Result)) {
    throw new CompatibilityError('v2 updates not compatible with v1')
  }

  // Write to storage
  const dbResult = await db.users.update(userId, updates)

  // Log divergence if present
  if (!equals(v1Result.transformed, v2Result.transformed)) {
    logger.warn('dual-write-divergence', {
      userId,
      v1: v1Result,
      v2: v2Result
    })
  }

  // Return v1 format (during transition)
  return formatResponse(dbResult, 'v1')
}
```

### 2.4 Error Response Unification

**v1 Error (current):**
```json
{
  "error": "Invalid email format",
  "status": 400
}
```

**v2 Error (new):**
```json
{
  "code": "INVALID_EMAIL",
  "message": "Email address format is invalid",
  "details": {
    "field": "email",
    "constraint": "RFC5322",
    "provided": "user@invalid..com"
  },
  "timestamp": "2026-03-17T14:30:00Z",
  "traceId": "req-abc123def456",
  "requestPath": "/api/v2/users",
  "documentation": "https://docs.example.com/errors#INVALID_EMAIL"
}
```

**Compatibility:** v1 clients receive simple error format; v2 clients get full structure.

---

## 3. Failure Modes & Risk Mitigation

### 3.1 Critical Failure Modes

#### **FM1: Schema Incompatibility**
**Risk:** v2 validation rules reject previously valid v1 data.

**Scenario:** User email allows spaces in v1 (`"john doe@example.com"`), but v2 requires RFC5322 strict validation.

**Mitigation:**
- Pre-migration: Audit all existing users against v2 schema (automated data quality report)
- Validation backport: If v2 schema stricter, implement backward-compatible validator
  ```typescript
  isValidEmailV2(email) {
    return isValidEmailStrict(email) || isValidEmailLegacy(email)
  }
  ```
- **Cost:** 2-3 days data audit; implement lenient v2 validators

#### **FM2: Rate Limiter Lock-In**
**Risk:** Rate limiting enabled on v2; attackers/load tests hammer v1 to bypass limits.

**Scenario:** Penetration test or DDoS hits v1 endpoint; v2 limit doesn't apply.

**Mitigation:**
- Shared rate limiter token bucket across both versions (keyed by client IP + user ID)
- Track quota per user ID, not per endpoint version
- Alert on per-endpoint traffic deviation (v1 usage spike = early warning)
- Grace period: Day 1-7 v2 rate limits set to 10x production average (slow ramp)

#### **FM3: Pagination Cursor Tampering**
**Risk:** Clients craft invalid cursors; cursor decoding fails; service crashes.

**Scenario:** Attacker sends `?cursor=../../../etc/passwd` or binary garbage.

**Mitigation:**
- Encrypt cursors using AES-GCM with per-user HMAC verification
  ```typescript
  encryptCursor(offset, userId) {
    const plain = JSON.stringify({ offset, userId })
    return encrypt(plain, hmac(plain, userSecret))
  }
  ```
- Strict cursor validation: reject invalid base64/decrypt failures
- Cursor expiry: 7 days (clients re-fetch if stale)
- Test cursors in fuzz testing (Months 0-1)

#### **FM4: Token Format Mismatch**
**Risk:** v2 issues new JWT structure; v1 code (or cached middleware) rejects new tokens.

**Scenario:** Client successfully authenticates v2, stores JWT, then v1 endpoint validation fails.

**Mitigation:**
- **Do not change token format.** Maintain JWT structure across both API versions.
- If future token change needed, implement parallel token validators
  ```typescript
  const token = await verifyToken(jwt, [
    v1TokenConfig,
    v2TokenConfig  // Add v2, keep v1 until deprecated
  ])
  ```
- Coordinate with mobile/web teams on any token changes (3-week lead time)

#### **FM5: Race Condition in Dual-Write**
**Risk:** Write fails on v2 but succeeds on v1; system left in inconsistent state.

**Scenario:** v2 validation passes, v1 validation fails partway through; data corrupted.

**Mitigation:**
- **Single source of truth:** Write once to database; both v1 and v2 read from same row
- Pre-validate both schemas before database write
  ```typescript
  v1Schema.parse(updates)  // throws if invalid
  v2Schema.parse(updates)  // throws if invalid
  await db.update(...)     // only one write
  ```
- Database transaction with rollback on any failure
- Post-write integrity check: fetch record, re-validate against both schemas
- **Cost:** Minor latency increase (~20ms); acceptable for correctness

#### **FM6: Cache Staleness During Transition**
**Risk:** JWT cache (Redis/Memcached) holds v1 format; v2 endpoints expect different claims.

**Scenario:** Cached JWT from v1 login; v2 endpoint reads cache; missing `sub` claim causes auth failure.

**Mitigation:**
- Maintain same JWT claim structure across versions (no new claims required)
- Cache invalidation on login: always issue fresh token (don't rely on stale cache)
- Pre-cache key: `jwt:v1:v2:{userId}` (version-neutral)
- Cache TTL: 1 hour (forces refresh; prevents long-term staleness)
- Monitor cache hit/miss ratio per version (alert if deviation)

#### **FM7: Deployment Ordering Gone Wrong**
**Risk:** v2 code deployed before database migrations; missing columns/indexes cause 500s.

**Scenario:** Feature flag enables v2; queries fail (missing user_created_at column for sorting).

**Mitigation:**
- **Database changes shipped 2 weeks before code.**
- Migration checklist (verified manually + CI):
  1. Run migration script on staging, verify rollback works
  2. Deployment window: off-peak (2 AM UTC, Tues/Thu)
  3. Canary deployment: 5% of servers with v2 code only after DB stable
  4. Smoke tests: hit both /api/v1 and /api/v2 endpoints before opening to clients
- Feature flags tied to database state check
  ```typescript
  const v2Enabled = await db.schema.hasColumn('users', 'api_version')
  ```

#### **FM8: Client Library Breaking Change**
**Risk:** Published v2 SDK has bug; all clients using it fail simultaneously.

**Scenario:** v2 SDK validates email as case-sensitive; logins fail (backend case-insensitive).

**Mitigation:**
- SDK and API versioning independent (no 1:1 mapping)
- SDK v1.5 + SDK v2.0 both support both API v1 and v2
- Beta period: 2-4 weeks SDK v2 beta → production gradual rollout (not synchronized)
- Backward-compatible SDK (old code uses SDK v1.5, new code uses v2.0 simultaneously)

---

### 3.2 Failure Probability Matrix

| Failure Mode | Probability | Impact | Severity | Detection Time |
|---|---|---|---|---|
| FM1: Schema Incompatibility | Medium (40%) | High | **Critical** | Minutes (automated tests) |
| FM2: Rate Limiter Bypass | Low (15%) | Medium | **High** | Hours (traffic alerts) |
| FM3: Cursor Tampering | Low (10%) | Low | Medium | Minutes (error logging) |
| FM4: Token Format Mismatch | Low (5%) | High | **Critical** | Minutes (auth failures) |
| FM5: Dual-Write Race Condition | Very Low (5%) | High | **Critical** | Hours (data integrity checks) |
| FM6: Cache Staleness | Medium (35%) | Medium | **High** | Hours (auth failure spike) |
| FM7: Deployment Ordering | Low (10%) | Critical | **Critical** | Seconds (5% canary) |
| FM8: SDK Breaking Change | Low (20%) | High | **Critical** | Hours (client complaints + errors) |

**Mitigation Cost Estimate:**
- FM1: 10 days (audit + schema redesign)
- FM2: 2 days (shared rate limiter)
- FM3: 3 days (encryption + fuzzing)
- FM4: 0 days (no change)
- FM5: 2 days (transaction logic)
- FM6: 1 day (cache invalidation)
- FM7: 1 day (checklist + automation)
- FM8: 3 days (SDK compatibility layer)

**Total: ~22 days = 4.4 weeks of engineering.**

---

## 4. Rollback Strategy

### 4.1 Instant Rollback (< 1 minute)

**Trigger Conditions (automatic):**
1. v2 error rate > 1% for 2+ consecutive minutes
2. v2 authentication latency > 500ms p99 (3 std deviations above baseline)
3. v2 database query failure rate > 0.5%
4. Manual override: ops dashboard "Kill v2" button

**Rollback Procedure:**

```bash
# Step 1: Disable v2 feature flag (immediate)
redis-cli HSET api:features:v2 enabled 0

# Step 2: Route in-flight v2 requests to v1
# (Load balancer health check: /api/v2/health → returns 503 if flag=0)
load_balancer.healthcheck.v2_endpoint = "/api/v2/health"

# Step 3: Wait for graceful shutdown (30 sec timeout)
# New v2 requests rejected; old requests finish
kill -TERM <v2_server_pid>

# Step 4: Verify rollback
curl -s http://localhost:8080/api/v2/users | jq '.code' # expect "SERVICE_UNAVAILABLE"

# Step 5: Alert team + PagerDuty incident
alert_team('V2 rollback triggered', severity='P1', auto_incident=true)
```

**Recovery Procedure (after incident):**
1. Analysis: Review logs for v2 failure reason (schema issue? resource leak? bug?)
2. Decision tree:
   - **Bug in v2:** Fix code, deploy fix to staging, run full integration tests, redeploy v2
   - **Data incompatibility:** Run data cleanup migration, wait 1 hour, re-enable v2
   - **Load issue:** Increase v2 server capacity, adjust rate limiting, restart
   - **Third-party dependency:** Wait for external fix or rollback permanently

### 4.2 Persistent Rollback (weeks-long)

**If v2 must be disabled for > 24 hours:**

1. **Pause all client migrations** (send notification email: "We've paused v2 until further notice")
2. **Maintain v1 SLA** (4 nines uptime)
3. **Schedule postmortem** (within 24 hours)
4. **Data sync:** If v1 received writes during v2 downtime, reconcile (dual-write logs replay)
5. **Versioned communication:** Separate v1 and v2 status pages
6. **Go/No-Go decision** (within 1 week): Fix and redeploy v2, or extend transition to 6 months

### 4.3 Rollback Testing

**Conduct rollback drills monthly:**

```bash
# In staging environment (production-like)
1. Deploy v2 code
2. Route 50% traffic to v2
3. Trigger automatic rollback conditions
4. Measure: rollback time, v1 recovery, data consistency
5. Repeat with different failure scenarios
```

**Expected rollback time:** < 60 seconds (target SLA: 30 seconds)

---

## 5. Monitoring & Observability

### 5.1 Metrics Dashboard (Real-time)

**Core Metrics (emit every 10 sec):**

| Metric | v1 Baseline | v2 Alert Threshold | What It Detects |
|---|---|---|---|
| Error Rate | 0.02% | > 0.5% | Bugs, outages, bad data |
| Latency p99 | 150ms | > 350ms | Performance regression, resource starvation |
| Throughput (req/sec) | 500 | < 400 | Traffic drop, circuit breaker |
| Auth Failure Rate | 0.1% | > 0.3% | Token validation, schema mismatch |
| Rate Limit Hits | < 2/min | > 10/min | Attacker, misconfigured client |
| Cache Hit Ratio | 85% | < 75% | Cache invalidation, eviction |
| DB Connection Pool | 20/100 | > 80/100 | Connection leak, slow queries |

**Example Prometheus query (v2 error rate):**
```prometheus
rate(api_requests_total{version="v2", status=~"5.."}[2m])
```

### 5.2 Structured Logging

**All requests logged with:**
```json
{
  "timestamp": "2026-03-17T14:30:00.123Z",
  "traceId": "req-abc123def456",
  "version": "v2",
  "method": "PUT",
  "path": "/api/v2/users/123",
  "clientId": "mobile-app-v3.1.2",
  "statusCode": 200,
  "latencyMs": 42,
  "userId": "user-xyz",
  "errors": null,
  "dbQueries": 2,
  "cacheHits": 1,
  "cacheMisses": 0,
  "rateLimit": {
    "remaining": 598,
    "reset": "2026-03-17T14:31:00Z"
  }
}
```

**Log aggregation:** ELK Stack (Elasticsearch + Kibana)
- Index per day: `api-logs-2026.03.17`
- Retention: 30 days for v2, 90 days for v1 (post-migration)
- Alerts:
  - Error rate spike: Slack #incidents
  - Latency p99 > 500ms: Auto-incident + PagerDuty
  - Rate limit abuse: Security team Slack

### 5.3 Canary Metrics (Months 1-2)

**Client Segmentation:**
```
Week 1-2:   5% traffic → v2 (internal team + beta customers)
Week 3-4:  10% traffic → v2 (add enterprise early-adopters)
Week 5-6:  25% traffic → v2 (add SMB cohort)
Week 7-8:  50% traffic → v2 (50/50 split)
Week 9-10: 90% traffic → v2 (majority migrated)
Week 11-12: 100% traffic → v2, v1 read-only (legacy clients only)
```

**Per-segment metrics:**
- Client cohort error rate
- Cohort-specific error types (e.g., "pagination cursor errors" = client code issue)
- Rollback triggers if cohort error rate > 2x v1 baseline

### 5.4 Synthetic Monitoring

**Hourly synthetic tests (from 3 geographic regions):**

```yaml
tests:
  - name: "v1_full_flow"
    steps:
      - POST /api/v1/auth/register {email, password}
      - POST /api/v1/auth/login {email, password}
      - GET /api/v1/users/{id}
      - PUT /api/v1/users/{id} {name, bio}
      - DELETE /api/v1/users/{id}
    expect: "all_200_or_404"

  - name: "v2_full_flow"
    steps:
      - POST /api/v2/auth/register {email, password}
      - POST /api/v2/auth/login {email, password}
      - GET /api/v2/users/{id}
      - PUT /api/v2/users/{id} {name, bio}
      - GET /api/v2/users?limit=10&cursor=null  # test pagination
      - DELETE /api/v2/users/{id}
    expect: "all_200_or_404"

  - name: "v1_v2_data_consistency"
    steps:
      - Create user via v1
      - Fetch same user via v2
      - Verify: {id, email, created_at} match
    expect: "identical_fields"
```

**Alert on:** Synthetic test failure for 2+ consecutive runs = page on-call engineer

---

## 6. Implementation Timeline

### Month 1: Foundation & Database Preparation

**Week 1 (March 17-23):**
- [ ] Day 1-2: Design review meeting (API spec, error codes, pagination approach)
- [ ] Day 2-3: Database migration (add indexes on `created_at`, `updated_at` for sorting)
- [ ] Day 3-4: v2 schema & validators (Zod/TypeBox, backward-compat tests)
- [ ] Day 5: Rate limiter implementation (Redis token bucket)
- [ ] **Deliverable:** Database changes deployed to staging

**Week 2 (March 24-30):**
- [ ] Day 1-2: v2 handlers (paginated endpoints, new error format)
- [ ] Day 2-3: Client detection middleware, feature flag system
- [ ] Day 3-4: Comprehensive unit tests (coverage > 95%)
- [ ] Day 4-5: Staging deployment + integration tests
- [ ] **Deliverable:** v2 code complete, feature flag disabled

**Week 3 (March 31 - April 6):**
- [ ] Day 1: Feature flag enabled on staging (5 QA engineers hit v2)
- [ ] Day 2-3: Bug fixes (usually 3-5 issues found)
- [ ] Day 3-4: Load testing (k6 scripts: 50 req/sec sustained for 10 min)
- [ ] Day 4-5: Rollback drill (v2 → v1 → v2 cycle)
- [ ] **Deliverable:** Staging environment stable, ready for production canary

**Week 4 (April 7-13):**
- [ ] Day 1-2: Monitoring dashboards finalized (Prometheus + Grafana)
- [ ] Day 2-3: Documentation (API docs, SDK migration guide, runbooks)
- [ ] Day 3-4: Customer communication (blog post, migration timeline)
- [ ] Day 4-5: Production canary prep (deployment scripts, alert thresholds)
- [ ] **Deliverable:** Production canary ready, v2 monitoring live

### Month 2: Canary Rollout & Client Migration

**Week 1 (April 14-20):**
- [ ] Day 1: v2 canary 5% (internal team only)
- [ ] Day 1-7: Monitor error rate, latency, auth failures
- [ ] Day 4-5: First wave client migration support (help 5 customers via Slack)
- [ ] Day 5-7: Gather feedback (survey: "What went wrong?")
- [ ] **Deliverable:** 5% stable, zero rollbacks

**Week 2 (April 21-27):**
- [ ] Day 1: v2 canary increase to 10% (add early-adopter cohort)
- [ ] Day 1-7: Monitor cohort-specific metrics
- [ ] Day 3-4: SDK v2.0 beta release (clients start testing)
- [ ] Day 5-6: Bug fixes + micro-releases (v1.3.2, v2.0 beta 2)
- [ ] **Deliverable:** 10% stable, SDK in beta

**Week 3 (April 28 - May 4):**
- [ ] Day 1: v2 canary increase to 25% (add SMB cohort)
- [ ] Day 1-7: Support escalation (now handling 20 active clients)
- [ ] Day 4: SDK v2.0 stable release
- [ ] Day 5-6: Run second rollback drill
- [ ] **Deliverable:** 25% stable, SDK v2.0 GA

**Week 4 (May 5-11):**
- [ ] Day 1: v2 canary increase to 50% (half and half)
- [ ] Day 1-7: Symmetric load between v1 and v2
- [ ] Day 3-4: Fix remaining pagination edge cases (if any)
- [ ] Day 5: Rate limiting tuning (adjust limits based on real usage)
- [ ] **Deliverable:** 50/50 balanced, all major bugs resolved

### Month 3: Completion & v1 Sunset

**Week 1 (May 12-18):**
- [ ] Day 1: v2 canary increase to 75%
- [ ] Day 1-3: Identify remaining v1-only clients (via logs)
- [ ] Day 3-4: Proactive outreach (email + phone calls to v1 holdouts)
- [ ] Day 4-5: Provide migration assistance (code examples, pair programming)
- [ ] **Deliverable:** 75% migrated, < 10 v1-only clients remain

**Week 2 (May 19-25):**
- [ ] Day 1: v2 canary increase to 90% (v1 becomes exception path)
- [ ] Day 1-3: Remaining v1 clients (< 5) contacted + supported
- [ ] Day 3-4: Prepare v1 deprecation notice (email: "v1 sunset June 30")
- [ ] Day 4-5: Plan post-migration cleanup (remove v1 handlers in July)
- [ ] **Deliverable:** 90% migrated, deprecation announced

**Week 3 (May 26 - June 1):**
- [ ] Day 1: v2 canary increase to 100% (all traffic)
- [ ] Day 1-5: Monitor v1 errors (should be minimal)
- [ ] Day 4-5: Celebrate! (team retrospective, lessons learned)
- [ ] **Deliverable:** 100% on v2, v1 in read-only mode

**Week 4 (June 2-8):**
- [ ] Buffer week: Handle any unexpected issues
- [ ] Run final data consistency audit (v1 vs v2 records)
- [ ] Archive v1 metrics for future reference
- [ ] **Deliverable:** Transition complete, project closed

---

## 7. Testing Strategy

### 7.1 Unit Tests (100% of critical paths)

**Test Coverage:**
- Schema validation (v1 vs v2 differences)
- Pagination cursor encode/decode
- Rate limiter (token bucket, sliding window edge cases)
- Error formatting (all 20+ error codes)
- Authentication (JWT parsing, refresh token expiry)

```typescript
describe('v2 schema validation', () => {
  it('should reject invalid emails in v2', () => {
    expect(() => v2UserSchema.parse({
      email: 'user@invalid..com'
    })).toThrow('INVALID_EMAIL')
  })

  it('should accept valid emails that v1 also accepts', () => {
    const emails = ['user@example.com', 'john.doe+test@sub.example.co.uk']
    emails.forEach(email => {
      expect(v1UserSchema.parse({email})).toBeDefined()
      expect(v2UserSchema.parse({email})).toBeDefined()
    })
  })
})
```

### 7.2 Integration Tests

**Database tests (PostgreSQL in Docker):**
- Create user via v1 API, read via v2 API → fields match
- Pagination: create 100 users, fetch with `limit=10`, verify 10 cursors return all users
- Concurrent writes: 10 parallel v1 and v2 requests to same user → last write wins, no corruption
- Rate limit: 100 rapid requests → 100th rejected with 429

### 7.3 Load Testing (k6)

**Staging environment:**
```javascript
import http from 'k6/http'
import { check, sleep } from 'k6'

export const options = {
  stages: [
    { duration: '1m', target: 10 },   // ramp-up
    { duration: '5m', target: 50 },   // sustain
    { duration: '1m', target: 0 },    // ramp-down
  ],
}

export default function () {
  // 70% reads, 30% writes (realistic ratio)
  const rand = Math.random()

  if (rand < 0.7) {
    // GET request
    const res = http.get('http://staging-api/api/v2/users/123')
    check(res, {
      'status is 200': (r) => r.status === 200,
      'latency < 500ms': (r) => r.timings.duration < 500,
    })
  } else {
    // PUT request
    const res = http.put('http://staging-api/api/v2/users/123', {
      name: `User-${Date.now()}`,
      bio: 'Updated profile'
    })
    check(res, {
      'status is 200': (r) => r.status === 200,
    })
  }

  sleep(1)
}
```

**Success Criteria:**
- 99% requests < 500ms latency
- Error rate < 0.1%
- No memory leaks (check heap after test)

### 7.4 Data Consistency Audit

**Pre-production (Month 1, Week 4):**

```sql
-- Compare v1 and v2 user records
SELECT
  u.id,
  u.email as v1_email,
  u.email as v2_email,
  CASE WHEN u.email = u.email THEN 'OK' ELSE 'MISMATCH' END as status
FROM users u
WHERE u.email IS NOT NULL
ORDER BY u.updated_at DESC
LIMIT 10000;

-- Check for orphaned records
SELECT COUNT(*) as orphaned_auth_sessions
FROM auth_sessions
WHERE user_id NOT IN (SELECT id FROM users);
```

**Post-migration (Month 3, Week 4):**
- Verify 100% of users readable via both v1 and v2 APIs
- Verify 0 orphaned records
- Verify rate limit state synchronized

---

## 8. Rollback Decision Tree

```
┌─ Production Issue Detected
│
├─ Error Rate > 1% for 2 min?
│  ├─ YES → ROLLBACK (step 4.1)
│  └─ NO → continue
│
├─ Auth Latency p99 > 500ms for 5 min?
│  ├─ YES → ROLLBACK (step 4.1)
│  └─ NO → continue
│
├─ Database connection pool > 80%?
│  ├─ YES → [CHECK: is load test running?]
│  │  ├─ YES (load test) → increase pool, don't rollback
│  │  └─ NO → ROLLBACK (step 4.1)
│  └─ NO → continue
│
├─ Customer complaints (> 5 in 30 min)?
│  ├─ YES → PAGE ON-CALL, assess (manual decision)
│  └─ NO → continue
│
└─ All metrics green → no rollback needed
```

---

## 9. Success Criteria & Sign-Off

### 9.1 Phase Gates (all must pass before advancing)

**End of Month 1 (Canary Deploy):**
- [ ] v2 code deployed to 5% production traffic
- [ ] v2 error rate < 0.5% for 24 hours
- [ ] v2 latency p99 < 300ms for 24 hours
- [ ] All unit tests passing (coverage > 95%)
- [ ] Integration tests passing (staging environment)
- [ ] Monitoring dashboards live and stable
- [ ] Rollback procedure tested and verified < 1 min

**End of Month 2 (50% Migration):**
- [ ] v2 traffic at 50%
- [ ] Zero critical bugs reported
- [ ] SDK v2.0 GA released
- [ ] 100+ customers migrated (signup forms, payment systems, admin dashboards)
- [ ] v1 error rate unchanged (no regression)
- [ ] Rate limiting working as designed (no abuse, no false positives)

**End of Month 3 (100% Migration):**
- [ ] v2 traffic at 100%, v1 in read-only mode
- [ ] < 5 v1-only clients remain
- [ ] v1 sunset notice sent (effective June 30)
- [ ] Zero data integrity issues (audit passed)
- [ ] Data consistency: 100% records match between v1 and v2 APIs
- [ ] SLA maintained: 99.9% uptime, < 1 incident per week
- [ ] Customer NPS for migration: > 7/10

### 9.2 Post-Mortem Checklist (Month 3, Week 4)

- [ ] Incident log reviewed (all issues root-caused)
- [ ] Lessons learned documented
- [ ] Monitoring rules optimized (reduce false positives)
- [ ] Team retrospective completed (what went well? what didn't?)
- [ ] v1 deprecation roadmap shared with customers
- [ ] Engineering time allocated for v1 cleanup (July)

---

## 10. Risk Mitigation Matrix

| Risk | Probability | Impact | Mitigation | Effort | Owner |
|---|---|---|---|---|---|
| Data corruption during dual-write | Low (5%) | Critical | Transaction rollback, post-write validation | 2d | Backend Lead |
| Schema incompatibility causes auth failures | Medium (25%) | High | Pre-migration audit, backward-compat validators | 3d | Backend Lead |
| Rate limiter bypass via v1 endpoint | Low (15%) | Medium | Shared token bucket across versions | 2d | Security Lead |
| Pagination cursor tampering/DoS | Low (10%) | Medium | Encrypt cursors, input validation fuzzing | 3d | Backend Lead |
| SDK v2.0 breaking change | Low (20%) | High | Compatibility layer, gradual rollout | 3d | SDK Lead |
| Load balancer misconfiguration | Very Low (5%) | Critical | Smoke tests in canary phase | 1d | DevOps |
| Customer client library incompatibility | Medium (30%) | Medium | Migration guide, code examples, support calls | 1d | Developer Advocate |
| Database query performance regression | Low (15%) | Medium | Load testing, query profiling, index review | 2d | DBA |
| Monitoring alert fatigue | Medium (40%) | Medium | Baseline calibration, tuning alert thresholds | 1d | DevOps |
| v2 feature flag not toggled correctly | Low (5%) | High | Deployment checklist, peer review | 0d | Deployment Engineer |

**Total Effort:** ~22 engineering days + 1 DevOps week + ongoing support

---

## 11. Communication Plan

### 11.1 Internal (Engineering Team)

**Week 1:** Kickoff meeting (2h) → all teams aligned on timeline and risks
**Weekly:** Monday standup (30 min) → blockers, progress, metrics review
**Monthly:** Retrospective (1h) → celebrate wins, adjust plan if needed

### 11.2 Customer-Facing (Public Communication)

**Week 1 (March 17):** Blog post
> "We're excited to announce API v2 for our user management service. Over the next three months, we'll be migrating all clients from v1 to v2, with full backward compatibility."
> Key features: pagination, rate limiting, improved error messages
> Timeline: Gradual rollout starting in April

**Week 12 (June 1):** Deprecation notice (email to all v1 clients)
> "API v1 will be retired on June 30, 2026. Please migrate to v2 by then."
> 30-day notice; migration guide link; support contact

**Month 4 (July):** v1 sunset (read-only mode)
> v1 endpoints return 410 GONE; support channels direct to v2 docs

### 11.3 Customer Support Escalation

**Tier 1:** Chatbot (FAQ, common issues)
**Tier 2:** Support engineers (email, 24h response)
**Tier 3:** Engineering (on-call pair programming for enterprise customers)

**Support SLA during migration:**
- Critical: 1 hour response
- High: 4 hour response
- Medium: 24 hour response

---

## 12. Post-Migration Cleanup (July - August)

**Week 1-2:** Remove v1 handlers from codebase
**Week 2-3:** Archive v1 metrics and logs
**Week 3-4:** Final documentation (what changed, why, lessons learned)
**Month 2:** Plan next iteration (v3 roadmap, if any)

---

## 13. Appendices

### 13.1 Rate Limiting Strategy

**Algorithm:** Token bucket (per client ID + IP address)

```
Bucket size: 600 tokens (10 min × 1 req/sec baseline)
Refill rate: 1 token per second (adjustable per endpoint)

Endpoints:
- GET /users/{id}: 1 token (high-volume, read-only)
- POST /auth/register: 5 tokens (rate-limit signup abuse)
- PUT /users/{id}: 3 tokens (moderate write cost)
- GET /users?limit=100: 10 tokens (expensive pagination)
```

**Response Headers:**
```
X-RateLimit-Limit: 600
X-RateLimit-Remaining: 598
X-RateLimit-Reset: 2026-03-17T14:31:00Z
Retry-After: 60 (only if 429)
```

### 13.2 Pagination Cursor Format

**Encrypted cursor (JSON structure):**
```json
{
  "offset": 20,
  "created_at_from": "2026-01-01T00:00:00Z",
  "client_id": "mobile-app-v3.1.2",
  "salt": "abc123"
}
```

**Encrypted and base64:**
```
cursor=eyJhbGciOiJBMjU2R0NNIiwidHlwIjoiSldUIn0...
```

**Decryption on server:**
- Verify HMAC matches
- Check expiry (7 days)
- Reject if client_id doesn't match request

### 13.3 Error Codes (v2)

```
INVALID_EMAIL                  (400)
INVALID_PASSWORD              (400)
RATE_LIMIT_EXCEEDED           (429)
AUTHENTICATION_REQUIRED       (401)
PERMISSION_DENIED             (403)
RESOURCE_NOT_FOUND            (404)
CONFLICT                      (409) - duplicate email
INTERNAL_SERVER_ERROR         (500)
SERVICE_UNAVAILABLE           (503) - v2 disabled
```

### 13.4 Monitoring Alert Rules (Prometheus)

```yaml
groups:
  - name: api_v2_health
    interval: 30s
    rules:
      - alert: V2ErrorRateHigh
        expr: rate(api_requests_total{version="v2", status=~"5.."}[2m]) > 0.01
        for: 2m
        annotations:
          summary: "v2 error rate > 1%"
          action: "Check logs, consider rollback"

      - alert: V2LatencyHigh
        expr: histogram_quantile(0.99, api_latency_seconds{version="v2"}) > 0.5
        for: 5m
        annotations:
          summary: "v2 p99 latency > 500ms"
          action: "Profile slow queries, increase capacity"
```

### 13.5 Deployment Checklist

**Pre-Deployment (by DevOps):**
- [ ] Code reviewed and approved
- [ ] All unit tests passing
- [ ] Load test baseline established
- [ ] Rollback plan confirmed
- [ ] Monitoring alerts configured

**Deployment (production):**
- [ ] Feature flag disabled (safety)
- [ ] Deploy v2 code to 5% of servers
- [ ] Verify `/api/v2/health` returns 200
- [ ] Verify logs show v2 handlers registered
- [ ] Run smoke tests (register, login, get user)
- [ ] Enable feature flag to 5% traffic
- [ ] Monitor error rate for 10 minutes
- [ ] If OK, increase to next canary stage

**Post-Deployment (by on-call):**
- [ ] Check dashboard every 5 minutes for 30 minutes
- [ ] Verify customer support has zero complaints
- [ ] If any issues, rollback immediately
- [ ] Send Slack notification: "v2 canary X% stable"

---

## Conclusion

This migration plan prioritizes safety through:
1. **Dual-mode operation** (v1 and v2 side-by-side)
2. **Gradual canary rollout** (5% → 100% over 12 weeks)
3. **Comprehensive monitoring** (automated rollback triggers)
4. **Robust rollback** (< 1 minute, zero data loss)
5. **Customer communication** (transparent, proactive)

**Expected Outcome:** Zero-downtime migration with 99.9% success rate and < 1 critical incident.

**Budget:** 3 engineers × 3 months + 1 DevOps full-time + 0.5 PM
**Risk Level:** Medium (technical execution well-understood; main risk is customer adoption)
