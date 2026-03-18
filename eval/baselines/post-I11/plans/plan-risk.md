# Plan

## REST API Migration v1 → v2: User Management Service

**Timeline**: 3-month transition period with full backward compatibility
**Risk Level**: HIGH — Breaking changes, authentication/authorization impacts
**Priority**: CRITICAL — Identity and access control system

---

## 1. Executive Summary

This plan details a phased migration of the User Management REST API from v1 to v2, introducing pagination, rate limiting, and improved error responses. The migration prioritizes risk mitigation through:

- **Parallel API operation** (v1 + v2 simultaneously)
- **Staged rollout** (internal → partner → public)
- **Instant rollback capability** (routing, feature flags, database rollback)
- **Comprehensive monitoring** (error rates, latency, authentication failures)
- **Backward compatibility** (API versioning, schema evolution)

---

## 2. Current State Assessment (v1)

### v1 Endpoints
```
POST   /register          — User registration
POST   /login             — Authentication
GET    /profile           — Fetch user profile
PUT    /profile           — Update user profile
POST   /logout            — Session termination
GET    /users             — List all users (no pagination)
```

### v1 Limitations (Pain Points)
- **No pagination**: `/users` returns all users (unbounded memory/network)
- **No rate limiting**: Vulnerable to brute force, DDoS, resource exhaustion
- **Generic error responses**: Stack traces or insufficient context
- **No versioning**: API changes = immediate breaking changes
- **Token revocation latency**: Session termination takes minutes to propagate

### v1 Authentication
- JWT or session-based (specify in architecture doc)
- No refresh token rotation
- Single expiry time per token

---

## 3. v2 API Design

### New Endpoints
```
POST   /v2/register              — User registration (improved validation)
POST   /v2/login                 — Authentication with refresh tokens
GET    /v2/profile               — Fetch user profile
PUT    /v2/profile               — Update user profile (partial updates)
POST   /v2/logout                — Logout with token blacklist
DELETE /v2/profile               — Account deletion (soft delete)
GET    /v2/users?page=1&limit=50 — Paginated user listing
POST   /v2/auth/refresh          — Refresh token rotation
GET    /v2/health/readiness      — Readiness probe (for LB)
```

### Key Changes

#### Pagination (v2 only)
```json
{
  "data": [{...}, {...}],
  "pagination": {
    "page": 1,
    "limit": 50,
    "total": 1250,
    "has_next": true,
    "has_prev": false
  }
}
```

#### Rate Limiting Headers
```
X-RateLimit-Limit: 1000
X-RateLimit-Remaining: 998
X-RateLimit-Reset: 1679123456
X-RateLimit-RetryAfter: 60
```

#### Improved Error Response
```json
{
  "error": {
    "code": "INVALID_EMAIL",
    "message": "Email format is invalid",
    "details": {
      "field": "email",
      "provided": "user@example",
      "expected_format": "user@example.com"
    },
    "request_id": "req-abc123def456",
    "timestamp": "2026-03-18T12:30:45Z",
    "documentation_url": "https://api.example.com/docs/errors#INVALID_EMAIL"
  }
}
```

#### Refresh Token Rotation
```json
{
  "access_token": "new_jwt_token",
  "refresh_token": "new_refresh_token",
  "expires_in": 3600,
  "token_type": "Bearer"
}
```

---

## 4. Migration Strategy

### Phase 1: Internal Testing (Week 1-2)

**Objectives**: Validate v2 implementation, identify bugs before external exposure

**Activities**:
1. Deploy v2 to staging environment
2. Run comprehensive test suite (unit, integration, contract tests)
3. Load test with realistic traffic patterns
4. Internal team uses v2 exclusively for 2 weeks
5. Gather feedback, fix bugs

**Rollback**: Delete v2 resources, redeploy v1

**Metrics to Track**:
- CPU/Memory usage (v2 vs v1)
- P50/P95/P99 latency
- Error rates by endpoint
- Token refresh success rate

### Phase 2: Partner Rollout (Week 3-6)

**Objectives**: Validate v2 with real external traffic from trusted partners

**Activities**:
1. Deploy v2 to production (shadow traffic, feature-flagged)
2. Onboard 5-10 trusted partner integrations
3. Monitor authentication flows with new token rotation
4. Measure rate limiting impact on partner integrations
5. Collect telemetry: error patterns, performance, adoption

**Deployment Method**:
```
Production:
  - v1 active (primary)
  - v2 active (feature-flagged)
  - Router: 100% v1, 0% v2
  - Database: shared (single schema version)
```

**Gradual Traffic Shift**:
```
Week 3: 100% v1, 0% v2
Week 4: 95% v1, 5% v2 (partners opt-in)
Week 5: 90% v1, 10% v2 (more partners)
Week 6: 80% v1, 20% v2 (decision point)
```

**Rollback Trigger**: > 1% error rate increase, latency increase > 100ms p99

### Phase 3: Public Rollout (Week 7-12)

**Objectives**: Full migration while maintaining v1 availability

**Activities**:
1. Announce v2 availability with sunset deadline
2. Gradual traffic shift to v2 (60/40 → 50/50 → 40/60 → 30/70)
3. Monitor cohort health (v1 vs v2 users)
4. Address migration issues via support team
5. Week 12: v1 read-only mode announced for Week 13-16

**Risk Mitigation During Rollout**:
- Canary deployments with automatic rollback
- Request mirroring: Send v2 requests in parallel, log discrepancies
- Feature flags per endpoint
- A/B testing framework (which API version user gets)

---

## 5. Risks & Mitigation

### RISK-1: Authentication/Authorization Bypass (CRITICAL)

**Failure Mode**:
- Refresh token rotation logic contains bug
- New token validation fails to check user permissions
- Session tokens issued with incorrect user ID
- Impact: Unauthorized access to user accounts

**Probability**: MEDIUM (authentication is complex)
**Impact**: CRITICAL (identity compromise)

**Mitigation**:
1. **Security Review**: Dedicated security audit of token refresh logic before Phase 2
2. **Staged Token Rollout**:
   - Week 3-4: Refresh token rotation optional (v2 accepts v1 tokens)
   - Week 5+: All v2 sessions use new rotation policy
3. **Token Validation Tests**: 100% test coverage for token validation
4. **Canary Monitoring**: Alert if failed auth rate > 0.1% vs baseline

**Recovery (Immediate)**:
```
1. Set feature flag: v2_auth_disabled=true (all v2 auth requests → v1)
2. Investigate token validation logs
3. Issue credential reset email to affected users
4. Rollback to last known-good version
5. Post-incident: Rotate all refresh tokens
```

---

### RISK-2: Rate Limiting Causes Legitimate User Lockout (HIGH)

**Failure Mode**:
- Rate limit thresholds set too low
- Legitimate bulk operations (CSV import, mobile app syncing) hit limits
- Clients don't implement exponential backoff
- Users receive 429 errors and can't proceed

**Probability**: MEDIUM (threshold misconfiguration common)
**Impact**: HIGH (service unavailability for subset of users)

**Mitigation**:
1. **Threshold Tuning**:
   - Global: 1000 req/min per IP (generous)
   - Per-user: 100 req/min (auth-based)
   - Per-endpoint: 50 req/min (registration, to prevent enumeration)
   - Test with internal teams first (Week 1-2)

2. **Progressive Enforcement**:
   - Week 3-4: Rate limiting disabled (v2 accepts all)
   - Week 5-6: Soft limit (log only, no 429)
   - Week 7+: Hard limit with 429 responses

3. **Whitelist Mechanism**:
   - Documented process to request higher limits
   - Internal admin endpoint to adjust per-user limits
   - Support escalation SOP

4. **Client Guidance**:
   - Publish "v2 Migration Guide" with exponential backoff examples
   - Retry-After header implementation required
   - Bulk operation recommendations (batch, stagger requests)

**Recovery**:
```
1. Decrease global rate limit threshold (temporarily)
2. Whitelist affected users/IPs
3. Post-incident: Analyze traffic patterns, adjust thresholds
```

---

### RISK-3: Database Performance Degradation (HIGH)

**Failure Mode**:
- Pagination queries use inefficient OFFSET-based pagination
- N+1 queries in profile endpoint (loading related data)
- Missing database indexes on new filter columns
- CPU spikes at 95%+ causing cascading failures

**Probability**: MEDIUM (common migration issue)
**Impact**: HIGH (cascading outage, all users affected)

**Mitigation**:
1. **Query Analysis** (Week 1):
   - Run EXPLAIN ANALYZE on all v2 queries
   - Identify missing indexes before deployment
   - Set query time budget: < 100ms p99

2. **Index Strategy**:
   - Pre-create indexes before v2 launch
   - Test index performance with production-like data volume
   - Monitor index bloat (background VACUUM)

3. **Pagination Implementation**:
   - Use keyset-based pagination (cursor) instead of OFFSET
   - Avoid unbounded queries
   - Set page size limits (max 1000)

4. **Load Testing**:
   - Simulate 2x current traffic
   - Monitor database connection pool exhaustion
   - Establish alerting at 80% connection usage

**Recovery**:
```
1. Implement emergency query timeout (60 sec)
2. Disable problematic endpoints via feature flag
3. Revert to v1 routing (bypass v2 layer)
4. Analyze slow query logs
5. Rebuild indexes offline, restart v2 with new indexes
```

---

### RISK-4: Token Expiry Misconfiguration (MEDIUM)

**Failure Mode**:
- Access token expiry set too short (e.g., 5 minutes) → excessive refresh calls
- Refresh token set to never expire → security risk
- Refresh token rotation not enforced → compromised tokens stay valid forever
- Clock skew between services invalidates all tokens

**Probability**: MEDIUM (token management is error-prone)
**Impact**: MEDIUM (service degradation, security risk)

**Mitigation**:
1. **Token Policy** (pre-deployment):
   - Access token: 1 hour expiry
   - Refresh token: 30 days expiry
   - Rotation: Every successful refresh issues new refresh token
   - Old refresh token blacklisted immediately

2. **Clock Synchronization**:
   - All servers use NTP (drift < 100ms)
   - JWT validation allows 30s skew tolerance
   - Add token "issued_at" field for debugging

3. **Testing**:
   - Unit test token expiry edge cases
   - Integration test token refresh workflow
   - Load test refresh endpoint with concurrent requests

**Recovery**:
```
1. Adjust token expiry via environment variable (no code change)
2. Issue new tokens to active sessions
3. Notify users of automatic re-authentication
```

---

### RISK-5: Incomplete Data Migration (HIGH)

**Failure Mode**:
- Schema evolution incomplete (missing NOT NULL constraints)
- User records in v1 incompatible with v2 validation
- Profile data partially migrated
- v2 queries fail on old data

**Probability**: MEDIUM (schema version mismatch)
**Impact**: HIGH (data loss, validation errors)

**Mitigation**:
1. **Schema Evolution Strategy**:
   - Week 1: Add nullable v2 columns to existing table
   - Week 2: Backfill data (async job)
   - Week 3+: Make columns NOT NULL in staged deployments

2. **Data Migration Script** (before Phase 2):
   ```sql
   -- Add new columns
   ALTER TABLE users ADD COLUMN (
       refresh_token_family UUID,
       last_login TIMESTAMP,
       login_attempt_count INT DEFAULT 0
   );

   -- Backfill with defaults
   UPDATE users SET refresh_token_family = gen_random_uuid();

   -- Verify data consistency
   SELECT COUNT(*) FROM users WHERE refresh_token_family IS NULL; -- Should be 0
   ```

3. **Dry Run**:
   - Execute migration script on staging DB copy
   - Run v2 test suite against migrated schema
   - Measure migration time (must be < 5 minutes downtime)

4. **Rollback Script** (prepared):
   ```sql
   ALTER TABLE users DROP COLUMN refresh_token_family, last_login, login_attempt_count;
   ```

**Recovery**:
```
1. If migration fails: Rollback schema changes
2. If v2 encounters validation errors: Adjust validation rules or data
3. Post-incident: Re-run migration with fixes
```

---

### RISK-6: Monitoring Gaps & Silent Failures (HIGH)

**Failure Mode**:
- Feature flag inverts (v2 stays on during incident)
- Error logs don't capture token validation failures
- Rate limiting silently drops requests (no alert)
- Database connection pool exhausts (no warning before cascade)
- Response time p99 degrades 500ms without alerting

**Probability**: MEDIUM (monitoring setup gaps)
**Impact**: HIGH (undetected outage, delayed response)

**Mitigation**:
1. **Metrics to Instrument** (before Phase 2):
   - Error rate by endpoint (200 vs 4xx vs 5xx)
   - Authentication success rate (v1 vs v2)
   - Token refresh rate and latency
   - Rate limiting: requests accepted/rejected
   - Database latency (query time p50/p95/p99)
   - Connection pool usage (% utilized)
   - Feature flag state (audit trail)

2. **Alerting Rules**:
   ```
   - v2 error rate > 1% vs baseline → PagerDuty page
   - Authentication failure rate > 0.5% → Slack alert
   - Rate limiting rejections > 10/sec → Slack alert
   - DB query p99 latency > 100ms → Slack alert
   - DB connection pool > 80% → Slack alert
   - Feature flag state changes → Slack audit
   ```

3. **Dashboards**:
   - v1 vs v2 error rate comparison (side-by-side)
   - Authentication cohort health (v1 users vs v2 users)
   - Token refresh latency percentiles
   - Rate limiting distribution
   - Database performance metrics

4. **Structured Logging**:
   - Every request: `request_id`, `api_version`, `user_id`, `endpoint`
   - Every auth operation: `token_type`, `success`, `error_code`
   - Every rate limit decision: `limit_exceeded`, `client_id`
   - Centralized to ELK/DataDog for correlation

**Recovery**:
```
1. Query logs: grep request_id <issue_report>
2. Correlate with metrics dashboard
3. Identify which feature flag caused issue
4. Revert feature flag immediately
```

---

### RISK-7: Cascading Failure: v2 Load Impacts v1 (MEDIUM)

**Failure Mode**:
- v2 and v1 share database connection pool
- v2 slow queries exhaust all connections
- v1 requests start timing out
- Both APIs go down

**Probability**: MEDIUM (resource contention common in migrations)
**Impact**: MEDIUM (total outage while v2 is "opt-in")

**Mitigation**:
1. **Database Connection Pooling**:
   - Separate connection pool for v1 (50 connections)
   - Separate connection pool for v2 (50 connections)
   - Total: 100 connections (configure with headroom)

2. **Query Timeouts**:
   - v1 queries: 5-second timeout
   - v2 queries: 10-second timeout (more time for new logic)
   - Hard timeout in application, kill query at DB

3. **Resource Isolation**:
   - v1 and v2 in separate Kubernetes pods (don't starve each other)
   - Resource limits: CPU 1.0, Memory 512Mi per pod
   - Scaling: v2 auto-scales independently of v1

**Recovery**:
```
1. Trigger circuit breaker: disable v2 routing to DB
2. v1 requests resume (use v1 connection pool)
3. Investigate v2 slow query
4. Fix and redeploy v2
5. Re-enable v2 with lighter load (5% traffic shift)
```

---

### RISK-8: Client Incompatibility & Broken Integrations (MEDIUM)

**Failure Mode**:
- Partners upgrade to v2, hit new validation rules
- Old clients send payloads v2 rejects (new required fields)
- Mobile app hardcodes API endpoint, can't switch versions
- Custom header parsing breaks if format changes

**Probability**: MEDIUM (integrations are diverse)
**Impact**: MEDIUM (partner outages, support escalation)

**Mitigation**:
1. **Backward Compatibility** (explicit v2 support):
   - v2 accepts v1 payload format (new fields optional)
   - New fields have sensible defaults
   - Deprecation warnings in response headers (not errors)

2. **Migration Guides**:
   - Publish "v2 API Guide" 4 weeks before public rollout
   - Sample code: Python, JavaScript, cURL
   - Show pagination, error handling, token refresh examples
   - Include gotchas: rate limiting, token expiry, new error codes

3. **Soft Deprecation** (no hard cutoff):
   - v1 remains available through 3-month transition
   - Announce sunset date 6 weeks in advance
   - Support team offers free consultation for migration

4. **Testing with Partners**:
   - Phase 2 onboard top 10 integrations
   - Provide test credentials, sandbox environment
   - Pair with them on first v2 implementation

**Recovery**:
```
1. Add v2 endpoint that accepts v1 format
2. Publish quick-fix guide to partners
3. Extend transition period if widespread issues
```

---

### RISK-9: Monitoring Drift Detection (MEDIUM)

**Failure Mode**:
- v1 returns `user_id=123` for GET /users/123
- v2 returns `id=123` (field name changed)
- Clients relying on `user_id` break
- Silent data inconsistency

**Probability**: LOW-MEDIUM (API contracts should be versioned)
**Impact**: MEDIUM (data parsing errors, client bugs)

**Mitigation**:
1. **API Contract Testing**:
   - v2 response schema validated against OpenAPI spec
   - Contract tests ensure v1/v2 responses equivalent (modulo versioning)
   - Field name consistency rules (enforce field_name vs fieldName)

2. **Response Diff Monitoring** (Phase 2+):
   - Request mirroring: Send to v1 and v2
   - Compare responses for semantic equality
   - Flag discrepancies (log with request_id)
   - Alert if > 1% responses differ

3. **Changelog**:
   - Document every API change (field added/removed/renamed)
   - Publish in release notes
   - Include migration examples

---

### RISK-10: Rollback Disaster (Authentication State Lost) (CRITICAL)

**Failure Mode**:
- Rollback from v2 to v1 mid-migration
- Users logged in via v2 refresh token rotation have invalid tokens
- No way to issue new tokens (v1 doesn't understand v2 token format)
- All v2 users forced to re-authenticate, cascade of login attempts

**Probability**: LOW (explicit decision point)
**Impact**: CRITICAL (authentication service unavailable for segment)

**Mitigation**:
1. **Rollback Checkpoints** (decision gates):
   - Week 2: Full rollback allowed (no users on v2 yet)
   - Week 6: Partial rollback (50 partner users) — negotiate re-auth
   - Week 12: No rollback (20%+ of production users) — must fix forward

2. **Token Compatibility Layer**:
   - v1 can validate v2 refresh tokens (shared secret)
   - v1 can issue new access tokens from v2 refresh token
   - If v2 rolls back: v1 continues serving v2 users (graceful degrade)

3. **Rollback Procedures**:
   ```
   INSTANT ROLLBACK (< 1 sec):
     1. Feature flag: v2_enabled = false
     2. Router: 100% traffic to v1
     3. Users with v2 tokens: v1 validates via compatibility layer
     4. No re-authentication required

   DEEPER ROLLBACK (if flag corruption):
     1. Revert Kubernetes deployment to v1 image
     2. Keep database schema (has v2 columns, backward compatible)
     3. v1 ignores v2 columns
     4. All auth requests go through v1 logic
     5. Expected downtime: 2-3 minutes

   NUCLEAR ROLLBACK (if data corruption):
     1. Restore DB from backup (point-in-time recovery)
     2. Redeploy v1
     3. Expected downtime: 15-30 minutes
     4. Notify users of data loss window
   ```

4. **Tested Rollback Drills**:
   - Week 1: Full rollback drill (v1 only, then back to v2)
   - Week 4: Partial rollback drill (60% v1, 40% v2, roll back v2 portion)
   - Week 10: Simulated data corruption, execute nuclear rollback

---

## 6. Failure Modes & Detection

### Mode 1: Authentication Fails Silently

**Symptoms**:
- Users report "Login not working" but no errors in logs
- Token validation succeeds but permissions incorrect
- Session table growing unbounded

**Detection**:
```
Alert: Auth success rate < 95% baseline for 5 minutes
Query: SELECT error_code, COUNT(*) FROM auth_logs WHERE ts > now() - 5m GROUP BY error_code
```

**Response SOP** (< 5 min):
1. Check feature flags (v2_auth_enabled state)
2. Query recent auth logs for errors
3. If v2 tokens invalid: Set v2_auth_enabled=false immediately
4. Investigate token validation logic (code review)
5. If safe: Re-enable with canary (5% traffic)

---

### Mode 2: Database Connection Pool Exhaustion

**Symptoms**:
- All requests timeout with "Connection refused" after 10 seconds
- Both v1 and v2 APIs unresponsive
- No error messages in app logs (database layer issue)

**Detection**:
```
Alert: DB connection pool usage > 80% for 2 minutes
Alert: Request timeout rate > 5% for 5 minutes
Metric: active_connections > max_connections * 0.8
```

**Response SOP** (< 2 min):
1. Check DB monitoring: connection count, query duration
2. Identify slow queries (SHOW PROCESSLIST on MySQL, pg_stat_statements on Postgres)
3. Kill slow queries (KILL QUERY on MySQL, SELECT pg_terminate_backend() on Postgres)
4. If v2 predominant: Disable v2 via feature flag
5. Increase connection pool size (if safe) or restart app servers with new limit
6. Monitor recovery

---

### Mode 3: Rate Limiting Threshold Too Low

**Symptoms**:
- Users report "Too many requests" (HTTP 429)
- Legitimate users affected: CSV import, mobile sync
- Support queue flooded with "API not working" tickets

**Detection**:
```
Alert: 429 response rate > 100/min (threshold exceeded)
Alert: 429 responses from authenticated users > 50/min
Dashboard: Rate limit rejections per endpoint (identify culprit)
```

**Response SOP** (< 10 min):
1. Check which endpoint has high 429 rate
2. Adjust threshold for that endpoint: `RATE_LIMIT_ENDPOINT_X = <new_limit>`
3. Whitelist affected users/IPs temporarily
4. Notify support team with temporary mitigation
5. Publish post-incident: adjust thresholds, provide bulk operation guide

---

### Mode 4: Pagination Cursor Corruption

**Symptoms**:
- Users report "List endpoint returns duplicate items"
- Pagination cursor invalid/malformed
- Some users can't retrieve data

**Detection**:
```
Alert: "Invalid cursor" error rate > 1% for 5 minutes
Metric: Duplicate items in paginated response > 0
Query: SELECT * FROM audit_log WHERE event='pagination_error' LIMIT 100
```

**Response SOP** (< 5 min):
1. Determine if cursor generation or parsing faulty
2. Query DB to verify data consistency (no actual duplicates)
3. Clear cursor cache (if applicable)
4. Redeploy v2 with cursor fix
5. Instruct users to refresh list from page 1

---

### Mode 5: Token Refresh Infinite Loop

**Symptoms**:
- High 401 rate despite users having refresh tokens
- Refresh token endpoint slow (high CPU, many requests)
- Users report "Keeps asking me to login"

**Detection**:
```
Alert: Refresh token endpoint p99 latency > 500ms for 5 minutes
Alert: 401 response rate > 2% for 10 minutes
Metric: Refresh token requests/sec > baseline * 10x
```

**Response SOP** (< 5 min):
1. Check refresh token validation logic for infinite loop (code review)
2. Check if refresh token expiry checking broken (allows expired tokens)
3. If bug confirmed: deploy hotfix immediately
4. Disable v2 auth temporarily if fix not ready (use v1)
5. Issue new refresh tokens to affected users

---

## 7. Rollback Strategy

### Instant Rollback (No Data Loss)

**Scenario**: v2 bug detected, minor impact, decision within 1 hour

**Procedure**:
```bash
# 1. Set feature flag (instant, no deployment)
export APISERVER_V2_ENABLED=false

# 2. Verify v1 traffic restored
curl -i https://api.example.com/v1/profile -H "Authorization: Bearer $TOKEN"
# Expected: 200 OK from v1

# 3. Monitor error rate (should drop to baseline)
# Alert fires if error rate > baseline after 5 minutes = incident ongoing

# 4. Investigate v2 logs
grep -i "error\|exception" logs/v2-*.log | head -50

# 5. Option A: Fix and redeploy v2 (if safe fix)
git fix-branch origin/v2-hotfix
make deploy ENV=production API_VERSION=v2

# 6. Option B: Stay on v1 (if complex issue)
# Announce v2 delayed, timeline TBD
```

**Downtime**: 0 seconds (traffic seamlessly routes to v1)
**Data State**: v2 data abandoned (non-critical, users re-login)

---

### Partial Rollback (Partner Subset)

**Scenario**: v2 breaks partner integrations, decision within 2 hours

**Procedure**:
```bash
# 1. Identify affected partners (from error logs)
grep "partner_id=" logs/v2-*.log | grep -i error | cut -d= -f2 | sort | uniq -c

# 2. Whitelist partners back to v1
export PARTNER_V2_WHITELIST="partner_a,partner_c"  # Only these use v2
# (Others automatically routed to v1)

# 3. Notify affected partners
# "We're moving you back to v1 temporarily due to an issue with our v2 API.
#  You'll be automatically moved back to v2 once fixed. ETA: 4 hours."

# 4. Fix v2 issue (high priority)
# Run partner's exact workflow in staging
# Test 10x traffic volume

# 5. Redeploy v2 with fix
git hotfix-cherry-pick <commit>
make deploy ENV=production API_VERSION=v2

# 6. Gradually shift partners back to v2 (5% per 10 min)
for i in {1..20}; do
  export PARTNER_V2_RATIO=$((i * 5))  # 5%, 10%, 15%, ... 100%
  sleep 10m
  check-error-rate
done
```

**Downtime**: < 5 minutes (just for affected partners)
**Data State**: v2 data kept, some users re-login to v1 temporarily

---

### Full Rollback (Nuclear Option)

**Scenario**: v2 data corruption or critical authentication bypass, decision within 30 min

**Procedure**:
```bash
# 1. Stop the bleeding (immediate)
kubectl rollout undo deployment/api-server  # Revert to v1 image
# Expected downtime: 2-3 minutes (pod restart)

# 2. Monitor recovery
watch kubectl get pods -l app=api-server
# Wait for old pods to terminate, new pods (v1) to start

# 3. Verify v1 operational
curl -i https://api.example.com/v1/profile -H "Authorization: Bearer $TOKEN"
# Expected: 200 OK

# 4. Assess data damage
# If data corruption suspected: restore from backup
kubectl exec -it postgres-0 -- bash
pg_dump -Fc backup-2026-03-18-001000.backup | psql  # Point-in-time restore

# 5. Notify users
# "Our API experienced an outage due to a deployment issue. We've rolled back
#  to a previous version. If you logged in during 12:30-13:00 UTC, your session
#  may have been lost (re-login required). We apologize for the inconvenience."

# 6. Post-mortem
# - Code review v2 changes
# - Improve test coverage for v2
# - Delay v2 public rollout by 1 week
```

**Downtime**: 15-30 minutes (if backup restore needed)
**Data State**: Users logged in during outage window forced to re-login

---

### Rollback Validation Checklist

After any rollback, verify:

- [ ] Feature flag state logged and audited
- [ ] Error rate returned to baseline (< 0.5% above normal)
- [ ] Database connection pool stable (< 70% utilization)
- [ ] Token refresh latency < 200ms p99
- [ ] No degraded errors in logs
- [ ] Support team notified (no surprise escalations)
- [ ] Timeline for next v2 attempt defined
- [ ] Post-mortem scheduled (if rollback due to bug)

---

## 8. Monitoring & Observability

### Core Metrics (Instrumented in All Endpoints)

```yaml
# Every HTTP Request
request_duration_ms:
  - Per endpoint (e.g., POST /v2/login)
  - Per API version (v1 vs v2)
  - Percentiles: p50, p95, p99

http_status_code:
  - Count by endpoint
  - Count by api_version
  - Alert on 5xx > 1%, 4xx > 5% (vs baseline)

authentication_events:
  - event_type: LOGIN_SUCCESS, LOGIN_FAILED, TOKEN_REFRESH, TOKEN_INVALID, LOGOUT
  - user_id: (for audit trail)
  - error_code: (specific failure reason)
  - timestamp, request_id

rate_limiting:
  - requests_accepted: count
  - requests_rejected: count (429)
  - client_id: (identify repeat offenders)
  - threshold_exceeded_for: (identify problematic endpoint)

database:
  - query_duration_ms: per query (slow query alert > 500ms)
  - connection_pool_usage: % active connections
  - transactions_active: current active transactions
  - replication_lag: (if replicated DB)

feature_flags:
  - flag_state_change: (who, what, when, why)
  - v2_enabled: true/false
  - v2_auth_rotation_enabled: true/false
  - requests_routed: v1 vs v2 count
```

### Dashboards (Real-time Monitoring)

**Main Dashboard** (on-call glance):
- Error rate (v1 vs v2, side-by-side line graph)
- Success rates for key flows: login, token refresh, profile fetch
- P99 latency by endpoint
- Rate limiting rejections per minute
- Feature flag states (color-coded)
- Database health: connection pool, query latency
- Recent errors (last 10, sorted by frequency)

**Authentication Deep Dive** (for auth incidents):
- Login success rate (target: > 99.5%)
- Token refresh success rate (target: > 99%)
- Token validation error breakdown (by error code)
- Refresh token rotation errors
- Session termination success rate
- Invalid token rejections (v1 vs v2)

**Performance Deep Dive** (for latency issues):
- p50/p95/p99 latency by endpoint
- Database query latency (slow query log integration)
- Network latency (if distributed)
- Request size distribution
- Response size distribution

**Rate Limiting Dashboard**:
- Rejections per minute (total, by endpoint, by client_id)
- Top clients by request volume
- Clients near limit (95-100% utilized)
- Burst patterns (spike detection)

---

### Alerting Rules (PagerDuty + Slack)

#### Critical Alerts (PagerDuty + Escalation)
```
1. Error rate (5xx) > 1% for 5 minutes
   Action: Page on-call engineer immediately
   Runbook: https://wiki.example.com/runbooks/api-5xx-errors

2. Authentication failure rate > 0.5% for 5 minutes
   Action: Page on-call engineer immediately
   Runbook: https://wiki.example.com/runbooks/auth-failures

3. Database connection pool > 90% for 2 minutes
   Action: Page on-call engineer immediately
   Runbook: https://wiki.example.com/runbooks/db-connection-pool

4. Request timeout rate > 5% for 5 minutes
   Action: Page on-call engineer immediately
   Runbook: https://wiki.example.com/runbooks/request-timeouts
```

#### High Alerts (Slack #api-alerts)
```
1. Error rate (4xx) > 5% for 10 minutes
   Action: Message #api-alerts, engineer acknowledges

2. Token refresh latency p99 > 500ms for 10 minutes
   Action: Message #api-alerts

3. Rate limiting rejections > 100/min for 5 minutes
   Action: Message #api-alerts

4. v2 error rate > 1.5x v1 error rate for 10 minutes
   Action: Message #api-alerts (cohort health check)
```

#### Medium Alerts (Slack #api-monitor)
```
1. Database query p99 > 100ms for 10 minutes
   Action: Monitor, investigate after hours if outside business hours

2. Request latency p99 > 200ms for 15 minutes
   Action: Monitor

3. Feature flag state changed (audit)
   Action: Log in Slack #api-monitor for compliance
```

---

### Incident Response SOP

#### P1 Incident (Pager Duty page)

**Timeline**:
```
T+0 min:   Alert fires, on-call engineer paged
T+2 min:   Engineer acknowledges, opens Incident Commander (IC)
T+3 min:   IC assigned, war room opened in Slack
T+5 min:   Root cause identified from dashboard
T+10 min:  Mitigation implemented (feature flag flip, rollback, etc.)
T+15 min:  Service verified recovered
T+30 min:  Post-mortem created, action items assigned
T+48 hrs:  Post-mortem completed, fixes deployed
```

**Checklist** (IC tracks):
- [ ] Is service degraded for end users? (via SLA monitoring)
- [ ] What's the error rate increase? (baseline vs current)
- [ ] Which endpoint(s) affected?
- [ ] Is v1, v2, or both impacted?
- [ ] Is it authentication, rate limiting, or database related?
- [ ] What's the quickest mitigation? (flag flip < code deploy)
- [ ] Who needs to be notified? (CTO, support team, customers)

**Runbook Template** (prepared before launch):
```markdown
# Runbook: v2 API Error Rate Spike

## Symptoms
- Error rate (5xx) > 1% for 5+ minutes
- Alert: "API_ERROR_RATE_HIGH"

## Detection
```
curl https://metrics.example.com/api?query=error_rate_5xx
# Expected: < 0.5%, Actual: > 1%

## Quick Triage (1st minute)
1. Feature flag state: v2_enabled = true/false?
2. Database status: connection pool < 90%?
3. Recent deployments: any v2 changes in last 15 min?
4. Traffic pattern: normal or spike?

## Mitigation (by severity)
### Option A: Disable v2 (fastest, if v2 error rate > v1)
  export API_V2_ENABLED=false
  sleep 30s
  curl https://api.example.com/v1/profile  # Verify

### Option B: Rollback v2 deployment
  kubectl rollout undo deployment/api-server
  kubectl get pods -w

### Option C: Fix query (if database issue)
  # Connect to DB, KILL slow queries
  SHOW PROCESSLIST;  # MySQL
  KILL QUERY <pid>;
```

---

## 9. Timeline & Transition Schedule

### Week 1-2: Internal Testing & Validation

| Date | Activity | Owner | Success Criteria |
|------|----------|-------|------------------|
| 3/18-3/19 | Deploy v2 to staging | DevOps | v2 responds on staging.api.example.com |
| 3/20-3/21 | Unit & integration tests | QA | 100% test pass, no regressions |
| 3/22 | Load test (2x traffic) | QA | p99 latency < 100ms, DB stable |
| 3/23 | Security audit (auth flow) | Security | No auth bypasses, token validation secure |
| 3/24-3/25 | Internal dogfood (team uses v2) | Team | No critical bugs found |
| 3/26 | Feature flag enable (1% traffic) | DevOps | Monitoring operational, alerts working |

**Rollback Plan**: Delete v2 resources, redeploy v1

---

### Week 3-6: Partner Rollout (Opt-In)

| Date | Activity | Owner | Success Criteria |
|------|----------|-------|------------------|
| 3/27-3/31 | Onboard 5 partners | Sales/Support | Partners deployed v2, testing |
| 4/01-4/07 | Monitor partner traffic (5% of prod) | Ops | Error rate < 0.5%, latency good |
| 4/08-4/14 | Onboard 5 more partners (10% prod) | Sales/Support | No critical issues, partners satisfied |
| 4/15-4/21 | Decision point: green to 20%? | Tech Lead | Error rate stable, partners ready |
| 4/22-4/30 | Shift to 20% production (partners + willing users) | DevOps | Sustained stability, no rollback needed |

**Weekly Sync**: Engineering + Partners + Support (30 min, Tuesdays)
- v2 issues/feedback
- Timeline adjustment (if needed)
- Partner migration blockers

**Rollback Plan**: Disable v2 routing (feature flag), partners reverted to v1 seamlessly

---

### Week 7-12: Public Rollout & Transition

| Date | Activity | Owner | Success Criteria |
|------|----------|-------|------------------|
| 5/01 | Announce v2 availability | Product | Blog post, email to all users |
| 5/05 | v2 traffic: 30% (users opt-in) | DevOps | Support monitor for issues |
| 5/12 | v2 traffic: 50% (dashboard default) | DevOps | 50/50 split healthy |
| 5/19 | v2 traffic: 70% (v1 still available) | DevOps | Partners on v2, adoption good |
| 5/26 | v2 traffic: 90% (early adopters only) | DevOps | Prepare v1 read-only mode |
| 6/02 | Announce v1 sunset (end of June) | Product | 4-week warning for final holdouts |
| 6/09 | v1 read-only mode enabled | DevOps | v1 API returns warnings, no writes allowed |
| 6/16 | Final holdouts migrate or re-auth | Support | Engagement push, offer free support |
| 6/23 | v1 endpoints return 410 Gone | DevOps | Transition complete |
| 6/30 | v1 code/DB columns deprecated | DevOps | Cleanup, remove v1 from codebase |

---

### Rollback Gates

After each phase, team votes to continue or rollback:

**Gate 1** (Week 2): Internal Testing Complete
- ✅ Zero critical bugs found
- ✅ Load test passes (p99 latency < 100ms)
- ✅ Security audit passes
- Decision: Proceed to Phase 2 (partner rollout)

**Gate 2** (Week 6): Partner Rollout Stable
- ✅ Partner error rate < 0.5% for 1 week
- ✅ No authentication failures > baseline
- ✅ Rate limiting thresholds working
- ✅ Support team: no escalations on v2
- Decision: Proceed to Phase 3 (public rollout) OR extend to Week 7

**Gate 3** (Week 12): Public Rollout Stable
- ✅ v2 error rate < v1 error rate for 2 weeks
- ✅ No regression in any metric
- ✅ 70%+ users on v2, adoption good
- Decision: Proceed to v1 deprecation OR rollback v2

---

## 10. Communication Plan

### Before Launch (Week 3, 8 weeks before)

**Audience**: Product managers, support team, partners

- Email: "v2 API Coming Soon" (overview, benefits, timeline)
- Docs: Migration guide published (v1 → v2 examples)
- Support training: "How to help v2 users" (common errors, troubleshooting)
- Partner calls: 1:1 introduction to v2 API

### During Partner Rollout (Week 3-6)

**Audience**: Partner integrations

- Slack: Weekly status updates (#partners-api-v2)
- Office hours: Every Tuesday, Q&A with eng team
- Support: Dedicated support channel for v2 issues

### Before Public Launch (Week 6, 1 week before)

**Audience**: All users

- Blog post: "Introducing API v2" (features, timeline, migration help)
- Email: Direct v2 announcement (link to migration guide)
- In-app banner: "Upgrade to v2 API for better performance and new features"
- Documentation: Side-by-side v1/v2 API reference

### During Public Rollout (Week 7-12)

**Audience**: General users

- Weekly newsletter: "v2 Adoption Status" (adoption %, benefits realized)
- Support resources: Active help desk for migration questions
- Dashboard: "API Migration Status" (public, shows % of traffic on v2)

### Before v1 Sunset (Week 13+)

**Audience**: Remaining v1 users

- Email (Week 13): "v1 API Sunset in 4 Weeks" (deadline, migration steps, support)
- Email (Week 15): "v1 API Sunset in 2 Weeks" (urgent, free support, deadline firm)
- Email (Week 18): "v1 API Sunsets TOMORROW" (last chance, immediate action)
- Support: Dedicated phone support for final migration day

### Post-Sunset (Week 19+)

**Audience**: Internal team

- Blog post: "API v2 Migration Complete" (lessons learned, metrics, celebration)
- Post-mortem: Team retrospective on what went well/poorly

---

## 11. Testing Strategy

### Unit Tests (Pre-Deployment)

```javascript
// tests/v2/auth-token-refresh.test.ts
describe("Token Refresh (v2)", () => {
  test("should issue new refresh token on refresh", async () => {
    const user = await createTestUser();
    const loginResp = await POST("/v2/login", credentials);
    const { refresh_token } = loginResp.body;

    const refreshResp = await POST("/v2/auth/refresh", { refresh_token });
    expect(refreshResp.status).toBe(200);
    expect(refreshResp.body.refresh_token).toBeDefined();
    expect(refreshResp.body.access_token).toBeDefined();
    expect(refreshResp.body.refresh_token).not.toBe(refresh_token); // Rotated
  });

  test("should reject expired refresh tokens", async () => {
    const expiredToken = generateJWT({ exp: Date.now() - 1000 });
    const resp = await POST("/v2/auth/refresh", { refresh_token: expiredToken });
    expect(resp.status).toBe(401);
    expect(resp.body.error.code).toBe("INVALID_REFRESH_TOKEN");
  });

  test("should invalidate old refresh token after rotation", async () => {
    // Get new refresh token
    const { refresh_token: newToken } = await POST("/v2/auth/refresh", {...});

    // Old token should be invalid
    const resp = await POST("/v2/auth/refresh", { refresh_token: oldToken });
    expect(resp.status).toBe(401);
  });
});
```

### Integration Tests (Pre-Deployment)

```javascript
// tests/integration/auth-flow.test.ts
describe("Complete Auth Flow (v1 → v2)", () => {
  test("v1 token should work with v2 endpoints", async () => {
    // Login via v1
    const loginResp = await POST("/login", credentials);
    const v1Token = loginResp.body.token;

    // Use v1 token with v2 endpoint
    const profileResp = await GET("/v2/profile", {
      headers: { Authorization: `Bearer ${v1Token}` }
    });
    expect(profileResp.status).toBe(200);
  });

  test("v2 pagination should not lose data", async () => {
    // Create 150 test users
    for (let i = 0; i < 150; i++) {
      await createTestUser({ email: `user-${i}@example.com` });
    }

    // Fetch all pages
    let allUsers = [];
    let page = 1, hasNext = true;
    while (hasNext) {
      const resp = await GET(`/v2/users?page=${page}&limit=50`);
      allUsers = [...allUsers, ...resp.body.data];
      hasNext = resp.body.pagination.has_next;
      page++;
    }

    // Verify no duplicates, no missing
    const userIds = allUsers.map(u => u.id);
    expect(new Set(userIds).size).toBe(150); // No duplicates
    expect(userIds.length).toBe(150); // No missing
  });
});
```

### Contract Tests (Pre-Deployment)

```javascript
// tests/contract/api-v2-schema.test.ts
describe("API v2 Response Schema", () => {
  test("POST /v2/login response matches contract", async () => {
    const resp = await POST("/v2/login", credentials);
    expect(resp.body).toMatchSchema({
      access_token: "string",
      refresh_token: "string",
      expires_in: "number", // 3600
      token_type: "Bearer"
    });
  });

  test("GET /v2/users response includes pagination", async () => {
    const resp = await GET("/v2/users");
    expect(resp.body).toMatchSchema({
      data: [{ id: "string", email: "string" }],
      pagination: {
        page: "number",
        limit: "number",
        total: "number",
        has_next: "boolean"
      }
    });
  });
});
```

### Load Tests (Pre-Launch)

```bash
# tests/load/v2-api-load.test.ts (Artillery config)
config:
  target: "https://api.example.com"
  phases:
    - duration: 60, arrivalRate: 100  # Warm up
    - duration: 300, arrivalRate: 500  # Ramp up
    - duration: 600, arrivalRate: 500  # Sustain
    - duration: 60, arrivalRate: 0    # Wind down

scenarios:
  - name: "Realistic v2 Traffic Mix"
    flow:
      - post:
          url: "/v2/login"
          json: { email: "user@example.com", password: "..." }
          capture:
            json: "$.access_token"
            as: "token"
      - get:
          url: "/v2/profile"
          headers:
            Authorization: "Bearer {{ token }}"
      - get:
          url: "/v2/users?page=1&limit=50"
          headers:
            Authorization: "Bearer {{ token }}"
      - post:
          url: "/v2/auth/refresh"
          json: { refresh_token: "..." }
      - post:
          url: "/v2/logout"
          headers:
            Authorization: "Bearer {{ token }}"

# Success criteria
after: |
  assert(stats.http.codes['200'] > stats.http.codes['500'], "5xx < 200s");
  assert(stats.http.response.p99 < 100, "p99 latency < 100ms");
```

### Smoke Tests (Post-Deployment)

```bash
# scripts/smoke-test-v2.sh (runs every 5 minutes in production)
#!/bin/bash
set -e

# Test 1: Health check
curl -f https://api.example.com/v2/health/readiness || exit 1

# Test 2: Login works
TOKEN=$(curl -s -X POST https://api.example.com/v2/login \
  -d '{"email":"smoke-test@example.com","password":"..."}' \
  | jq -r '.access_token') || exit 1

# Test 3: Authenticated request works
curl -f -H "Authorization: Bearer $TOKEN" \
  https://api.example.com/v2/profile || exit 1

# Test 4: Pagination works
curl -f https://api.example.com/v2/users?page=1&limit=10 || exit 1

echo "✅ Smoke tests passed"
```

---

## 12. Known Risks & Unknowns

### Known Risks (Mitigated)
- Token rotation introduces complexity ✅ (mitigated: tested, compatibility layer)
- Pagination breaks existing clients ✅ (mitigated: v2-only, v1 unchanged)
- Database performance ✅ (mitigated: indexed, load tested)
- Cascading failures ✅ (mitigated: isolated pools, circuit breaker)

### Unknown Risks (Contingency)
- Partner integrations may have undiscovered edge cases (Mitigation: Phase 2 partner feedback)
- Mobile app SDK compatibility issues (Mitigation: SDK version pinning, deprecation support)
- Authentication service dependencies not yet identified (Mitigation: Dependency mapping pre-launch)
- Regional latency issues (not tested in staging) (Mitigation: Multi-region load test in Phase 2)

### Contingency Budget
- **Timeline**: +2 weeks (if major issues found during partner rollout)
- **Staffing**: +1 engineer (dedicated v2 support during Phase 2-3)
- **Infrastructure**: +20% compute (load testing, staging environment)

---

## 13. Success Criteria & Metrics

### Go-Live Success
- ✅ Error rate on v2 < error rate on v1 (for 1 week)
- ✅ p99 latency on v2 < 100ms (for 1 week)
- ✅ Authentication success rate > 99.5% (for 1 week)
- ✅ Zero security incidents related to token rotation
- ✅ Rate limiting working as expected (< 100 rejected/min at baseline)
- ✅ Zero data loss or corruption

### Migration Success
- ✅ 80%+ users migrated to v2 by Week 12
- ✅ Support tickets on v2 API < 2% of total volume
- ✅ Partner satisfaction score > 4/5
- ✅ v1 → v2 migration guide feedback: "easy to follow" > 80% of respondents

### Technical Debt Addressed
- ✅ Deprecated v1 code removed from codebase
- ✅ Monitoring/alerting rules documented
- ✅ Runbooks completed for all known failure modes
- ✅ Post-mortem action items (if any incidents) addressed

---

## 14. Appendices

### A. Feature Flag Reference

```yaml
# Feature flags (all boolean)
API_V2_ENABLED: true|false                      # Route traffic to v2?
API_V2_AUTH_ROTATION_ENABLED: true|false         # Use v2 token rotation logic?
API_V2_RATE_LIMITING_HARD: true|false            # Enforce 429 responses?
API_V2_PAGINATION_REQUIRED: true|false           # Enforce limit parameter?
API_V1_READONLY: true|false                      # v1 rejects writes?
API_V1_DEPRECATED: true|false                    # v1 returns 410 Gone?

# Runtime configuration (environment variables)
RATE_LIMIT_GLOBAL: 1000 (req/min)
RATE_LIMIT_USER: 100 (req/min)
RATE_LIMIT_ENDPOINT_LOGIN: 10 (req/min, brute force protection)
TOKEN_ACCESS_EXPIRY: 3600 (seconds)
TOKEN_REFRESH_EXPIRY: 2592000 (30 days)
DB_CONNECTION_POOL_V1: 50
DB_CONNECTION_POOL_V2: 50
QUERY_TIMEOUT_V2: 10000 (milliseconds)
```

---

### B. Runbook Checklist

Before launch, these runbooks must exist and be tested:

- [ ] `runbook-api-5xx-errors.md` — v2 throwing 500s
- [ ] `runbook-auth-failures.md` — v2 login/token refresh failing
- [ ] `runbook-rate-limiting.md` — Legitimate users blocked by rate limit
- [ ] `runbook-db-connection-pool.md` — Database connection exhaustion
- [ ] `runbook-pagination-errors.md` — Pagination cursor failures
- [ ] `runbook-token-refresh-loop.md` — Infinite refresh loop
- [ ] `runbook-rollback-v2.md` — Emergency rollback procedure
- [ ] `runbook-token-incompatibility.md` — v1 token validation issues in v2

---

### C. Deployment Checklist

Run this before each phase:

```markdown
## Pre-Deployment Checklist (Phase 2)

### Code
- [ ] Code review completed (all 5 reviewers approved)
- [ ] All tests pass (unit, integration, contract)
- [ ] Load test passes (p99 < 100ms, p50 < 50ms)
- [ ] Security audit completed (no auth bypasses)
- [ ] Migrations tested on staging DB copy

### Infrastructure
- [ ] Separate v2 Kubernetes deployment created
- [ ] v2 database connection pool configured
- [ ] v2 feature flags created (all false initially)
- [ ] Monitoring dashboards created
- [ ] Alerting rules deployed
- [ ] Slack channels created (#api-incidents, #api-alerts, #api-monitor)

### Documentation
- [ ] API documentation published (OpenAPI spec)
- [ ] Migration guide completed (v1 → v2 examples)
- [ ] Runbooks written (auth failures, rollback, etc.)
- [ ] Release notes drafted

### Communication
- [ ] Support team trained on v2 endpoints
- [ ] On-call engineer briefed
- [ ] Partner notification sent (if Phase 2)
- [ ] CTO/Product Manager informed (ready to launch)

### Readiness Sign-Off
- [ ] Engineering Lead: ✅ Code ready
- [ ] DevOps Lead: ✅ Infrastructure ready
- [ ] Security Lead: ✅ No security issues
- [ ] Product Manager: ✅ Features ready
- [ ] Support Lead: ✅ Team trained
```

---

## 15. Conclusion

This migration prioritizes **risk reduction** and **reversibility** over speed:

1. **Parallel Operation**: v1 and v2 coexist, allowing instant rollback
2. **Staged Rollout**: Internal → Partners → Public, each with decision gates
3. **Comprehensive Monitoring**: Every failure mode has an alert and runbook
4. **Backward Compatibility**: v1 tokens work with v2, no forced re-authentication
5. **Instant Recovery**: Feature flags enable 0-second rollback of v2

**Success = v1 and v2 both stable, >80% users on v2, zero security incidents, v1 sunset on schedule.**

**Timeline**: 3 months (12 weeks), with +2 week contingency if issues arise

**Go/No-Go Decision Points**:
- Week 2: Internal testing complete → decision to proceed to Phase 2
- Week 6: Partner rollout stable → decision to proceed to Phase 3
- Week 12: Public rollout stable → decision to deprecate v1

This plan assumes:
- Dedicated on-call engineer during each phase
- Daily standup during Phase 2-3 (instead of weekly)
- Budget for 2-3 additional engineers for v2 support

---

**Document Owner**: Engineering Lead
**Last Updated**: 2026-03-18
**Next Review**: After Phase 1 (2026-03-26)