# Plan: REST API Migration v1 → v2 (User Management Service)

## Executive Summary

**Objective**: Migrate user management REST API from v1 to v2 with pagination, rate limiting, and improved error handling while maintaining backward compatibility for 3 months.

**Timeline**: 3-month transition period (Week 1-12)
**Risk Level**: High (production service, user-facing)
**Go/No-Go Criteria**: Zero data loss, <0.1% error rate increase, successful canary validation

---

## 1. Architecture & Versioning Strategy

### 1.1 URL Versioning Approach
```
Legacy:     GET /api/users
New:        GET /api/v2/users
Dual-stack: Both endpoints live simultaneously for 12 weeks
```

### 1.2 API Endpoint Mapping

| Feature | v1 Endpoint | v2 Endpoint | Changes |
|---------|-------------|-------------|---------|
| List Users | `GET /api/users` | `GET /api/v2/users` | +`limit`, `offset`, `cursor` params; +`meta` response |
| Get User | `GET /api/users/{id}` | `GET /api/v2/users/{id}` | Same (unchanged) |
| Create User | `POST /api/users` | `POST /api/v2/users` | Same (unchanged) |
| Update User | `PUT /api/users/{id}` | `PUT /api/v2/users/{id}` | Same (unchanged) |
| Delete User | `DELETE /api/users/{id}` | `DELETE /api/v2/users/{id}` | Same (unchanged) |
| Auth Login | `POST /api/auth/login` | `POST /api/v2/auth/login` | +`expires_in`, improved errors |
| Auth Refresh | `POST /api/auth/refresh` | `POST /api/v2/auth/refresh` | Same |

### 1.3 v2 Response Structure

**List Endpoint (NEW)**:
```json
{
  "data": [
    {"id": "user-123", "name": "Alice", "email": "alice@example.com"}
  ],
  "meta": {
    "total_count": 500,
    "limit": 20,
    "offset": 0,
    "has_more": true,
    "next_cursor": "eyJpZCI6ICJ1c2VyLTEyMyJ9"
  }
}
```

**Single Resource (UNCHANGED)**:
```json
{
  "data": {
    "id": "user-123",
    "name": "Alice",
    "email": "alice@example.com"
  }
}
```

**Error Response (IMPROVED)**:
```json
{
  "error": {
    "code": "RATE_LIMIT_EXCEEDED",
    "message": "Too many requests",
    "status": 429,
    "retry_after": 60,
    "request_id": "req-abc123xyz",
    "details": {
      "limit_per_minute": 100,
      "current_count": 101
    }
  }
}
```

### 1.4 Rate Limiting Strategy

| Tier | Requests/Min | Requests/Hour | Implementation |
|------|-------------|---------------|-----------------|
| Unauthenticated | 10 | 100 | IP-based (Redis) |
| Authenticated | 100 | 1000 | User ID-based (Redis) |
| Premium | 500 | 5000 | Custom header check |

---

## 2. Risk Assessment

### 2.1 Critical Risks (Mitigations Required)

#### Risk: Backward Compatibility Break
**Severity**: CRITICAL | **Probability**: Medium | **Impact**: Service unavailability

**Failure Modes**:
- Old clients fail to parse v2 response structure
- Legacy code expects certain v1 fields that change format
- Client SDKs built against v1 spec throw errors on v2 responses

**Mitigation**:
- Feature flag (kill switch) on v2 endpoints: disable at application.yaml level
- Maintain v1 endpoints unchanged for full 12 weeks (no deprecation warnings week 1-8)
- Publish v2 OpenAPI spec 2 weeks before GA launch
- Test against all known client SDK versions in CI

**Detection**:
- Monitor v1 error rates in parallel
- Track client SDK versions in User-Agent headers
- Alert on unexpected 4xx errors on v2 endpoints (>1% of traffic)

---

#### Risk: Data Consistency During Dual-Stack Phase
**Severity**: CRITICAL | **Probability**: Low | **Impact**: Data corruption, divergent state

**Failure Modes**:
- v1 client updates user; v2 read cache is stale
- Pagination state changes mid-request (user list updated between offset calls)
- Concurrent modifications via v1 and v2 endpoints write conflicting data

**Mitigation**:
- Single source of truth database (no separate v2 cache)
- Implement optimistic locking with version/etag field on all mutable resources
- Use database transactions for multi-step operations
- Invalidate all cache layers on write (Redis, CDN)

**Detection**:
- Schema validation: test reads from both endpoints return identical data
- Metamorphic testing: compare v1 + v2 results for same query
- Checksums: log hash of returned data, alert on divergence

---

#### Risk: Rate Limiter Misconfiguration Causes Outage
**Severity**: CRITICAL | **Probability**: Medium | **Impact**: Legitimate traffic blocked

**Failure Modes**:
- Redis rate limiter crashes; requests fall through (thundering herd)
- Burst traffic (marketing campaign) triggers aggressive limits
- Bot traffic exhausts limits, blocks legitimate users by IP
- Rate limiter reset causes all counters to zero (false negatives)

**Mitigation**:
- Deploy Redis rate limiter with cluster mode + 3-node replication
- Implement soft limits (warn at 80%) before hard limits (block at 100%)
- Graceful degradation: if Redis unavailable, log warning + allow request (tradeoff)
- Test burst scenarios: 10x normal traffic for 5 min (chaos experiment)
- Stage rate limits: week 1-4 (logs only), week 5-8 (soft block), week 9+ (hard block)

**Detection**:
- Track % requests hitting rate limit by endpoint
- Monitor Redis connection pool exhaustion
- Alert on sustained >50% of requests hitting limits
- Histogram of request latency increase (rate limiter check overhead)

---

#### Risk: Pagination Cursor Invalidation
**Severity**: HIGH | **Probability**: Low | **Impact**: Client pagination breaks, missing/duplicate records

**Failure Modes**:
- User list changes between cursor requests (inserts/deletes)
- Cursor encoding includes timestamp; cursors expire
- Database migration changes row order; cursors invalid
- Client bookmarks cursor and reuses days later

**Mitigation**:
- Use stable keyset pagination (not offset)
- Cursor = base64({ last_id, last_created_at })
- Encode data version in cursor; reject stale cursors
- Document cursor lifespan (valid for 24h max)
- Provide fallback: if cursor invalid, return to offset=0 with error code

**Detection**:
- Test pagination with concurrent mutations (users added/deleted during iteration)
- Log cursor validation failures; alert on >0.1% reject rate
- Verify no duplicate results in paginated response sequences

---

### 2.2 High Risks (Rollback Plan Required)

#### Risk: Authentication Token Format Change
**Severity**: HIGH | **Probability**: Low | **Impact**: Users locked out

**Failure Modes**:
- v2 auth endpoint issues new JWT format incompatible with v1 validation
- Clients cache tokens; old token format no longer accepted
- Token refresh via v1 endpoint, validation via v2 endpoint mismatch

**Mitigation**:
- DO NOT change token format; new format only if wrapped in backward-compatible layer
- Validate both old and new token formats for 12 weeks
- Test token issued by v1 endpoint accepted by v2 validation
- Test token issued by v2 endpoint accepted by v1 validation

**Detection**:
- Alert on auth failure rate increase (>1% above baseline)
- Log token format/version on each validation attempt
- Track token age distribution (detect if clients reuse old tokens)

---

#### Risk: Performance Degradation from Pagination Queries
**Severity**: HIGH | **Probability**: Medium | **Impact**: Latency increase, database load spike

**Failure Modes**:
- Pagination queries (with cursor + sorting) cause table scans
- Database index missing on pagination fields
- Cursor decoding/validation adds 50-100ms per request
- Large pagination requests (limit=1000) consume memory/CPU

**Mitigation**:
- Add composite index: (created_at, id) for stable pagination
- Load test pagination with realistic data volume (>1M users)
- Implement cursor pagination (vs. offset) to avoid count(*) queries
- Limit max page size: `limit` capped at 100
- Query plan analysis: capture explain() for all pagination queries

**Detection**:
- P95 latency on list endpoint; alert if >300ms
- Database slow query log; alert on pagination queries >200ms
- Database CPU % increase during v2 rollout

---

### 2.3 Medium Risks (Monitoring & Alerting)

#### Risk: Client SDK Incompatibility
**Probability**: Medium | **Impact**: Client crashes, business interruption

**Mitigation**:
- Publish compatibility matrix: SDK version → v1/v2 support
- Maintain legacy SDK (v1 only) in parallel with new SDK (v1+v2 support)
- Test client SDK against both v1 and v2 in CI/CD pipeline

**Detection**:
- Track SDK version distribution from User-Agent headers
- Alert on unsupported SDK versions connecting to v2 endpoints
- Monitor crash rate by SDK version

---

#### Risk: Monitoring & Observability Gaps
**Probability**: Medium | **Impact**: Blind spot during rollout, slow incident response

**Mitigation** (see Section 4: Monitoring)

---

## 3. Failure Mode Analysis (FMEA)

| Failure Mode | Cause | Impact | Detection | Recovery |
|--------------|-------|--------|-----------|----------|
| v2 endpoint 500 error | Unhandled pagination logic bug | Users can't list resources | Alert on error rate >1% | Rollback /api/v2/users; switch traffic to v1 |
| Rate limiter false positive | Redis connection timeout | Legitimate users blocked | Check Redis health; drop traffic below soft limit | Disable rate limiter; redeploy Redis cluster |
| Data divergence (v1 vs v2) | Stale cache in v2 layer | Corrupted/inconsistent reads | Metamorphic test (compare v1+v2 results) | Flush cache; restore from DB backup |
| Token validation failure | Format mismatch v1/v2 | Users locked out mid-session | Alert on login error >5% | Revert token validation logic; force re-auth |
| Pagination cursor expiry | Cursor timestamp validation too strict | Client loses pagination state | Log cursor rejections; alert >0.1% | Extend TTL; allow re-pagination from offset=0 |
| Database index missing | New pagination query pattern not indexed | Latency spike / OOM | Explain plan analysis; P95 latency alert | Add index; re-run query plan analysis |
| Rate limiter timeout | Redis operations take >1s | Cascading latency | Monitor rate limiter p99 latency | Circuit breaker: allow if check times out |
| Concurrent write conflict | Two clients update same user via v1+v2 | Last write wins (data loss) | Version/etag mismatch errors in logs | Rollback to last consistent state; replay WAL |

---

## 4. Rollback Strategy

### 4.1 Rollback Scenarios & Procedures

#### Scenario A: Critical Issue Discovered (Day 1-7)
**Trigger**: Error rate >5%, data corruption, or auth failure >3%

**Immediate Rollback (0-5 min)**:
1. Feature flag: disable v2 endpoints via feature store (not code deploy)
   ```yaml
   # feature-flags.yaml
   features:
     api_v2_enabled: false  # false = return 410 Gone on /api/v2/*
   ```
2. Monitor v1 error rates drop to baseline
3. Notify all connected API consumers (Slack #api-incidents)

**Root Cause Analysis (30 min)**:
- Pull logs, metrics, traces from last 2 hours
- Identify git commit that introduced issue
- Test fix in isolated environment

**Redeployment (1-2 hours)**:
- Fix code; merge to main branch
- Deploy v2 endpoints with fix
- Canary release: enable for 5% of traffic
- Monitor P50/P95 latency, error rate, resource usage for 15 min
- If stable, enable for 100% of traffic

#### Scenario B: Regression During Transition (Week 4-12)
**Trigger**: Sustained issue (>1 hour), data loss risk

**Rollback Procedure**:
1. Disable v2 endpoints (feature flag)
2. Database rollback (if data corruption suspected):
   - Stop writes to affected tables
   - Restore from point-in-time backup (within 30 min)
   - Validate data consistency (row counts, checksums)
   - Replay transaction log for writes after backup
3. Redeploy v1 code (if code bug triggered corruption)
4. Re-enable v2 endpoints after validation

**Time Estimate**: 30-60 min recovery time

#### Scenario C: Incomplete Migration (Client Adoption Stalls)
**Trigger**: <80% client adoption after 12 weeks

**Options**:
- Extend transition period another 6 weeks
- Begin v1 deprecation warnings (but don't shut down)
- Provide client upgrade support (engineering hours)
- Issue breaking change notice + firm cutoff date (e.g., week 18)

### 4.2 Data Rollback Procedure

**Pre-Migration Backup**:
- Full database backup every 6 hours
- Transaction log (WAL) captured continuously
- Backup stored in separate AWS region (RDS automated backups)

**Rollback Steps**:
1. **Checkpoint**: Note time of incident (e.g., 14:32 UTC)
2. **Restore**: Restore database to 10 min before incident (14:22 UTC)
3. **Validate**:
   - Check row counts match expected values
   - Run data integrity checks (foreign keys, constraints)
   - Compare checksums with v1 baseline
4. **Replay**: Apply transaction log from 14:22 to 14:25 (exclude problematic transactions)
5. **Verify**: Query random samples; confirm data matches v1 source
6. **Resume**: Enable writes; monitor replication lag

**Time Estimate**: 15-30 min depending on backup size and replay scope

### 4.3 Code Rollback Procedure

**If v2 deployment introduced bug**:
1. Revert git commit(s) that introduced the issue
2. Rebuild container image from reverted code
3. Disable v2 endpoints (feature flag)
4. Deploy previous version to production
5. Monitor metrics for 30 min

**Time Estimate**: 5-10 min

### 4.4 Client Fallback Strategy

**For client SDKs**:
- SDK attempts v2 endpoint
- If 410 Gone (endpoint disabled), fall back to v1
- If 429 (rate limit), backoff + exponential retry
- If 5xx (server error), circuit breaker after 5 failures, fall back to v1

**Implementation**:
```javascript
// Client SDK fallback logic
async function listUsers(options) {
  try {
    return await fetch('/api/v2/users', options);
  } catch (error) {
    if (error.status === 410 || error.status === 503) {
      console.warn('v2 unavailable, falling back to v1');
      return await fetch('/api/users', options);
    }
    throw error;
  }
}
```

---

## 5. Monitoring & Observability

### 5.1 Key Metrics to Track

| Metric | Threshold | Alert | Purpose |
|--------|-----------|-------|---------|
| Error rate (v2) | >1% | Page on-call | Catch bugs early |
| Error rate (v1) | >0.1% increase from baseline | Page on-call | Detect regression |
| Latency P95 (v2 list) | >300ms | Warn in Slack | Performance regression |
| Latency P95 (v1 list) | >200ms (baseline) | Inform in Slack | Regression detection |
| Rate limit hit rate | >50% of traffic | Warn | Limits too aggressive |
| Rate limiter errors | >0% | Page on-call | Rate limiter broken |
| Pagination cursor reject rate | >0.1% | Warn | Cursor logic issue |
| Auth failure rate | >1% increase | Page on-call | Token issue or bot attack |
| Redis latency P99 | >100ms | Warn | Cache degradation |
| Database slow query count | >10 per minute (v2 list) | Warn | Query optimization needed |
| Concurrent users v2 | Track by day | Inform | Migration progress |
| SDK version distribution | Track top 10 versions | Inform | Compatibility check |
| Data divergence (v1 vs v2) | 0 mismatches | Page on-call | Critical consistency issue |

### 5.2 Logging Strategy

**Structured Logging (JSON)**:
```json
{
  "timestamp": "2026-03-18T14:32:45.123Z",
  "level": "error",
  "service": "user-api",
  "endpoint": "/api/v2/users",
  "method": "GET",
  "status": 429,
  "duration_ms": 45,
  "request_id": "req-abc123xyz",
  "client_ip": "203.0.113.45",
  "user_id": "user-456",
  "sdk_version": "@user-api/sdk@2.1.0",
  "error_code": "RATE_LIMIT_EXCEEDED",
  "message": "Rate limit exceeded",
  "retry_after": 60
}
```

**Log Levels**:
- **ERROR**: API errors (4xx, 5xx), data inconsistency, failures
- **WARN**: Rate limiting, slow queries (>200ms), deprecated feature usage
- **INFO**: Request/response summary, version migration stats
- **DEBUG**: Query plans, cursor decoding, token validation steps

**Retention**:
- Errors: 30 days
- Warnings: 14 days
- Info: 7 days
- Debug: 1 day

### 5.3 Alerting Rules

**PagerDuty Alerts** (page on-call immediately):
```
- v2 error rate > 1% for 5 min
- v1 error rate > 0.1% increase for 10 min
- Rate limiter unavailable (Redis down)
- Auth failure rate > 3% for 5 min
- Data divergence detected (v1 vs v2 checksums)
```

**Slack Alerts** (notify #api-incidents):
```
- v2 latency P95 > 300ms for 10 min
- Pagination cursor reject rate > 0.1% for 15 min
- Database slow query (>200ms) on v2 endpoints
- SDK version warnings (unsupported versions connecting)
```

### 5.4 Health Checks & Dashboards

**Health Check Endpoint**:
```bash
GET /health/v2
Response: {
  "status": "healthy",
  "checks": {
    "database": "ok",
    "redis": "ok",
    "auth_service": "ok",
    "v2_endpoints": "ok"
  }
}
```

**Grafana Dashboards**:
1. **API v2 Overview**: Error rate, latency (P50/P95/P99), request volume, by endpoint
2. **Rate Limiting**: Hit rate, limit violations, Redis cluster health
3. **Pagination**: Cursor success/reject rate, query latency, data consistency
4. **Database**: Slow queries, index usage, replication lag, backup status
5. **Client Migration**: v1 vs v2 traffic split, SDK version distribution, adoption curve
6. **Errors by Type**: RATE_LIMIT_EXCEEDED, invalid_cursor, auth failures (top 10)

### 5.5 Testing & Validation

**Pre-Release Testing**:
- Unit tests: 95%+ coverage for pagination, rate limiting, error handling
- Integration tests: v1 + v2 side-by-side, data consistency checks
- Load test: 10x peak traffic for 5 min, monitor latency/errors
- Chaos test: kill Redis, kill database connection, corrupt data
- Backward compatibility test: old SDK against new endpoints

**Production Validation** (Post-Canary):
- Metamorphic testing: compare v1 + v2 results for same query (daily)
- Smoke test: hourly synthetic checks for core endpoints
- Checksum validation: hash returned data, alert on divergence

---

## 6. Phase-by-Phase Rollout Plan

### Phase 1: Development & Testing (Weeks 1-2)
- Implement v2 endpoints (pagination, rate limiting, error handling)
- Build client SDKs for v1 + v2 support
- Load test: validate pagination performance with 1M+ users
- Chaos test: rate limiter failures, database issues
- Publish OpenAPI spec, migration guide, FAQ

**Go/No-Go Criteria**:
- All unit + integration tests pass
- Load test P95 latency < 300ms
- Error rate in load test < 0.1%
- Backward compatibility matrix signed off

### Phase 2: Canary Deployment (Weeks 3-4)
- Deploy v2 code to production (feature flag: disabled)
- Enable v2 endpoints for 5% of traffic (internal team + beta customers)
- Monitor error rate, latency, rate limiter behavior
- Gather feedback; iterate on UX issues

**Go/No-Go Criteria**:
- Error rate < 0.1% (v2)
- P95 latency < 300ms (v2)
- No data divergence (v1 vs v2)
- Rate limiter working as designed (logs only, not blocking)

### Phase 3: Limited Rollout (Weeks 5-8)
- Increase v2 traffic: 5% → 25% (by week 6), then 25% → 50% (by week 8)
- Soft rate limiting: warn clients, don't block
- Publish SDK v2 with v1 + v2 support
- Begin client migration guidance (email, docs, support)

**Monitoring**:
- v1 + v2 error rates within 0.1% of each other
- v2 latency consistent with v1
- Rate limiter at 80%+ of target (no blocks yet)

### Phase 4: General Availability (Weeks 9-12)
- v2 endpoints enabled for 100% of new clients
- v1 endpoints still available (no deprecation yet)
- Hard rate limiting: block clients exceeding limits
- Publish v1 deprecation roadmap (6-month notice, e.g., shutdown at week 30)

**Monitoring**:
- v1 + v2 traffic split stabilizes (target: 30% v1, 70% v2 by week 12)
- Rate limiting blocks <2% of legitimate traffic
- Zero data loss/corruption incidents

### Phase 5: Transition Completion (Weeks 13+)
- v1 endpoints still available (no shutdown date yet)
- Deprecation warnings in v1 responses (HTTP 299 + header)
- Gather adoption metrics; decide on v1 sunset date

---

## 7. Success Criteria & Exit Conditions

**Phase 2 Success**:
- ✅ v2 error rate < 0.1%
- ✅ v2 latency P95 < 300ms
- ✅ Zero data divergence between v1 + v2
- ✅ Rate limiter operational (logs only)

**Phase 3 Success**:
- ✅ v1 + v2 error rates parity (within 0.1%)
- ✅ 30%+ client migration to v2
- ✅ Zero critical incidents
- ✅ No rollback events

**Phase 4 Success**:
- ✅ 70%+ client migration to v2
- ✅ <2% of legitimate traffic rate-limited
- ✅ Zero data loss events
- ✅ Rate limiter effective against bot traffic (measured by decreased abuse)

**Overall Success**:
- ✅ Complete migration: all clients on v1 or v2 (no unknown versions)
- ✅ v1 + v2 running stably in parallel for 12 weeks
- ✅ Zero unplanned rollbacks
- ✅ <0.1% error rate increase across entire API
- ✅ Rate limiting, pagination, error handling working as designed

---

## 8. Communication Plan

### 8.1 Stakeholder Updates

| Stakeholder | Frequency | Format | Content |
|--------------|-----------|--------|---------|
| Engineering team | Daily (during deployment) | Slack #api-dev | Status, blockers, alerts |
| Product team | Weekly | Email + meeting | Adoption metrics, client feedback |
| Customers (all) | Weekly | Email digest | Migration guide, SDK releases, FAQ updates |
| High-risk customers | Bi-weekly | 1:1 call | Custom migration plan, support |
| Support team | Daily | Wiki + Slack | FAQ, troubleshooting scripts, escalation paths |

### 8.2 Client Communication Timeline

| Week | Message | Channel |
|------|---------|---------|
| Week 1 | "v2 API coming; here's what's new" | Blog post, email |
| Week 2 | SDK v2 released; guide to upgrade | Email, docs |
| Week 4-5 | v2 available (canary); early adopters welcome | Email, Slack API channel |
| Week 8 | 70%+ adoption target; encouragement to migrate | Email |
| Week 12 | Migration period ending; v1 deprecation roadmap | Email, blog post |

---

## 9. Incident Response Playbook

### 9.1 On-Call Escalation

**Level 1** (Ops/DevOps on-call):
- Incident: Error rate >1% or latency >300ms
- Actions: Check metrics dashboard, check logs, notify #api-incidents Slack channel
- Decision: Is it v2-specific or affecting both v1 + v2?

**Level 2** (API Engineer on-call):
- If v2-specific: diagnose root cause (code bug, database, rate limiter)
- If both: likely infrastructure issue (database, network)
- Actions: Apply emergency fix or trigger rollback procedure

**Level 3** (Escalation):
- If unresolved after 15 min: page on-call manager
- If potential data loss: page database team, backup team

### 9.2 Decision Tree

```
Alert: Error rate >1%
  ├─ Check: Is v2 error rate > v1 error rate?
  │  ├─ YES (v2-specific issue)
  │  │  ├─ Check: Are logs showing pattern?
  │  │  │  ├─ Rate limiter errors → Redis issue (escalate to infra)
  │  │  │  ├─ Pagination errors → query/data issue (rollback, restore backup)
  │  │  │  └─ Auth errors → token validation issue (revert validation code)
  │  │  └─ Action: Disable v2 (feature flag) if unresolved >5 min
  │  └─ NO (both v1 + v2 affected)
  │     ├─ Check: Database latency, replication lag, connection pool
  │     └─ Action: Restart connection pool, increase capacity, or escalate to DBA
  └─ If disabled v2: notify stakeholders, create postmortem

Alert: Data divergence detected
  └─ CRITICAL: Immediate action required
     ├─ Stop all writes
     ├─ Assess scope of corruption
     ├─ Rollback to last known good backup
     └─ Investigate root cause + deploy fix
```

---

## 10. Contingency Plans

### 10.1 Rate Limiter Complete Failure
**Scenario**: Redis cluster unavailable for >5 min

**Response**:
1. Feature flag: disable rate limiting (set `rate_limit_enabled: false`)
2. Log all requests (for manual review of abuse later)
3. Implement in-memory rate limiter (simple counter, less accurate)
4. Page on-call ops + database teams (high abuse risk)

**Recovery**:
- Restore Redis cluster from backup
- Re-enable rate limiting
- Analyze logs for abuse; throttle offending IPs

### 10.2 Database Corruption Detected
**Scenario**: Checksums v1 ≠ v2 for same query

**Response**:
1. Stop all writes to affected tables (feature flag)
2. Page on-call database team + manager
3. Assess scope: single row, table, or entire database?
4. Decision: restore from backup vs. selective fix
5. If restore: follow data rollback procedure (Section 4.2)

### 10.3 Client SDK Incompatibility at Scale
**Scenario**: >10% of traffic from unsupported SDK versions

**Response**:
1. Publish urgent security patch (even if not security issue) to force upgrade
2. Monitor adoption; if <50% upgrade within 48h:
   - Disable v2 endpoints for that SDK version (version check in code)
   - Require explicit header (`X-Force-v2: true`) to use v2
3. Proactive outreach: email customers, call high-value clients

---

## 11. Success Metrics & KPIs

**Migration Progress**:
- % of API traffic on v2 (target: 70% by week 12)
- % of unique client IDs using v2 (target: 80% by week 12)
- % of SDK versions supporting v2 (target: 100% by week 12)

**Stability**:
- Error rate: v1 + v2 within 0.1% of pre-migration baseline
- Latency: v2 P95 < 300ms (within 20% of v1)
- Data consistency: 0 divergence incidents (v1 vs v2)
- Unplanned rollbacks: 0

**Rate Limiting Effectiveness**:
- % of requests rate-limited (target: <2% legitimate, >80% bot/abuse)
- False positive rate (legitimate clients blocked): <0.1%
- Abuse reduction: measure decrease in suspicious traffic patterns

**Customer Satisfaction**:
- Support tickets related to v2: <5 per week
- Client feedback score (survey): >4/5 on migration experience
- High-risk client retention: 100% (no churn due to migration)

---

## 12. Appendices

### A. Rollback Decision Checklist

Use this checklist to decide whether to rollback:

```
[ ] Error rate (v2) > 1% for > 5 min?
    ├─ YES: Check next item
    └─ NO: Continue monitoring

[ ] Error rate consistent across all endpoints?
    ├─ YES: Likely infrastructure issue (keep v2, investigate infra)
    └─ NO: v2-specific issue; consider rollback

[ ] Data divergence confirmed (v1 ≠ v2)?
    ├─ YES: ROLLBACK IMMEDIATELY (critical data issue)
    └─ NO: Continue diagnosis

[ ] Can issue be fixed via feature flag in < 10 min?
    ├─ YES: Apply fix; monitor for 15 min
    └─ NO: Proceed to rollback

[ ] Have quick tests passed for fixed code?
    ├─ YES: Deploy fix; monitor
    └─ NO: ROLLBACK (untested code risky)

Decision: ☐ Monitor | ☐ Deploy Fix | ☐ Rollback v2
```

### B. Client Upgrade Checklist

For clients migrating from v1 to v2:

```
SDK Version Check
[ ] Is SDK version >= 2.0.0 (v2 support)?
[ ] Have dependencies been updated (zod, etc.)?

Pagination Implementation
[ ] Are you using limit + offset params?
    ├─ YES: Check response.meta.has_more for pagination logic
    └─ NO: Not yet; optional but recommended
[ ] If using limit > 100, have you updated to limit <= 100?

Rate Limiting Handling
[ ] Are you catching 429 status code?
[ ] Are you respecting Retry-After header?
[ ] Have you implemented exponential backoff (1s, 2s, 4s, 8s)?

Error Handling
[ ] Are you checking error.code (not just status)?
[ ] Are you using request_id for debugging?
[ ] Have you updated error messages in UI?

Testing
[ ] Load test: can you handle 100 concurrent users?
[ ] Chaos test: v2 endpoint unavailable (410 Gone)?
[ ] Does fallback to v1 work correctly?
```

### C. Monitoring Checklist (Daily During Rollout)

```
Morning Check (Start of business day)
[ ] v2 error rate < 1%?
[ ] v2 latency P95 < 300ms?
[ ] Rate limiter Redis healthy?
[ ] No data divergence alerts?
[ ] Backup completed successfully?

Mid-Day Check (During business hours)
[ ] Client adoption on track (% of traffic)?
[ ] Support ticket queue < 5 items?
[ ] Database replication lag < 1s?
[ ] Slow query log review (any new patterns)?

End-of-Day Check (Before handing off)
[ ] Summarize day's metrics (error rate, adoption %)
[ ] Review alerts; create incident tickets if needed
[ ] Update stakeholder status dashboard
[ ] Preview next day's expected load
```

---

## 13. Approval & Sign-off

| Role | Name | Date | Signature |
|------|------|------|-----------|
| API Lead | [Name] | 2026-03-18 | ☐ |
| Infrastructure Lead | [Name] | 2026-03-18 | ☐ |
| Product Manager | [Name] | 2026-03-18 | ☐ |
| SRE Lead | [Name] | 2026-03-18 | ☐ |

---

**Document Version**: 1.0
**Last Updated**: 2026-03-18
**Next Review**: 2026-04-01 (2 weeks into Phase 2)
