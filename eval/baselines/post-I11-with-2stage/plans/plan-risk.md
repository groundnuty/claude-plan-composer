# Plan: REST API v1 → v2 Migration – User Management Service

**Status**: Migration Planning
**Duration**: 3 months (with backward compatibility)
**Owner**: API Platform Team
**Last Updated**: 2026-03-18

---

## 1. Executive Summary

Migrate the User Management Service from v1 to v2 REST API while maintaining backward compatibility for 3 months. The v2 API introduces three critical features:
- **Pagination** (offset/limit and cursor-based)
- **Rate Limiting** (per-user, per-IP, and global)
- **Improved Error Responses** (structured errors, problem+json content-type)

**Key Success Metrics**:
- Zero unplanned downtime during migration
- <1% error rate increase month-over-month
- 95% of clients migrated within 3-month window
- <5 minutes rollback capability for critical bugs
- Full observability into dual-version traffic

---

## 2. Current State Analysis (v1)

### Existing Endpoints
- `POST /api/v1/auth/register` — User registration
- `POST /api/v1/auth/login` — Authentication (returns JWT)
- `GET /api/v1/users/{id}` — Retrieve profile
- `PUT /api/v1/users/{id}` — Update profile
- `DELETE /api/v1/users/{id}` — Delete account
- `GET /api/v1/users` — List all users (no pagination)

### Known Limitations
- List endpoint returns all users (unbounded, memory risk)
- No rate limiting (vulnerability to abuse)
- Unstructured error responses (JSON with arbitrary fields)
- No request ID tracking
- Synchronous processing only
- Basic logging (no structured logs)

### Current Traffic Profile
- ~5,000 requests/minute (baseline)
- ~200 concurrent connections
- 99% latency p99: <200ms
- Data size: ~2GB user records

### Client Distribution
- 30 internal services (owned by us)
- 45 external partners (3rd-party integrations)
- ~200 mobile clients (direct consumer apps)

---

## 3. Target State (v2)

### New Features

#### 3.1 Pagination
```
GET /api/v2/users?limit=20&offset=0
GET /api/v2/users?limit=20&cursor=cD0yMDI2LTAzLTE4

Response headers:
- X-Total-Count: 50000
- X-Page-Size: 20
- X-Next-Cursor: cD0yMDI2LTAzLTE5
```
- **Offset/Limit**: Simple, stateless (default 20, max 100)
- **Cursor-based**: Handles live deletions, scales better for large datasets

#### 3.2 Rate Limiting
```
Response headers:
- X-RateLimit-Limit: 1000
- X-RateLimit-Remaining: 945
- X-RateLimit-Reset: 1710777600

HTTP 429 Too Many Requests (Retry-After header)
```
- **Per-user**: 1,000 req/hour (authenticated)
- **Per-IP**: 500 req/hour (unauthenticated)
- **Global**: 100,000 req/minute (circuit breaker)
- **Burst allowance**: 20% spike tolerance

#### 3.3 Improved Error Responses
```json
{
  "type": "https://api.example.com/errors/validation_failed",
  "title": "Validation Failed",
  "status": 400,
  "detail": "Email field is required",
  "instance": "/api/v2/users",
  "request_id": "req-12345-abcde",
  "timestamp": "2026-03-18T14:30:00Z",
  "errors": [
    {
      "field": "email",
      "message": "Must be valid email format",
      "code": "INVALID_EMAIL"
    }
  ]
}
```
- RFC 7807 (Problem Details) + custom fields
- Request ID for tracing
- Field-level error details

### v2 API Structure
```
POST   /api/v2/auth/register
POST   /api/v2/auth/login
GET    /api/v2/users (with pagination)
GET    /api/v2/users/{id}
PUT    /api/v2/users/{id}
DELETE /api/v2/users/{id}
GET    /api/v2/health/status (new)
GET    /api/v2/health/ready (new)
```

---

## 4. Migration Strategy

### 4.1 Phasing Approach

#### Phase 1: Preparation (Week 1–2)
- [ ] Deploy v2 endpoints alongside v1 (dual-write mode disabled initially)
- [ ] Deploy v2 client SDKs to internal services (optional flag)
- [ ] Enable structured logging for all endpoints
- [ ] Set up canary metrics infrastructure
- [ ] Create migration runbook

**Exit Criteria**:
- v2 endpoints responding normally in staging/prod
- Client SDK compatibility verified
- Baseline metrics established

#### Phase 2: Internal Migration (Week 3–6)
- [ ] Enable dual-write: writes to both v1 & v2 stores (writes-then-reads consistency check)
- [ ] Migrate internal services (30) → v2 in waves
  - Wave 1 (10 services): Non-critical batch jobs, dashboards
  - Wave 2 (12 services): Internal tools, monitoring systems
  - Wave 3 (8 services): Core services (identity, auth, payments)
- [ ] Daily chaos engineering: random v2 failures, network delays
- [ ] Monitor: error rates, latency, consistency violations

**Exit Criteria**:
- 95% of internal traffic on v2
- <0.1% consistency violations
- Error rate same or lower than v1

#### Phase 3: External Partner Migration (Week 7–10)
- [ ] Notify partners: 30-day migration window (60 days total runway)
- [ ] Provide migration guides + SDKs
- [ ] Support channel: dedicated Slack + email for migration questions
- [ ] Offer migration workshops (recorded)
- [ ] Monitor: partner error rates, deprecation warnings

**Exit Criteria**:
- 70%+ of partner traffic on v2
- No major partner escalations

#### Phase 4: Public GA + Deprecation (Week 11–12)
- [ ] Mark v1 as deprecated in all docs
- [ ] Mobile clients auto-update → v2 (enforced in next release)
- [ ] Start v1 sunset notifications (30-day cadence)
- [ ] Run v1 & v2 in parallel (no more dual-write)

**Exit Criteria**:
- v2 GA announced
- v1 deprecation timeline published (end of month 3)

#### Phase 5: Wind-Down (Weeks 12–13 of Month 3)
- [ ] Last week of v1 support: final migration push
- [ ] Disable v1 endpoints
- [ ] Publish v1 shutdown blog post
- [ ] Archive v1 docs

---

### 4.2 Backward Compatibility Strategy

#### Content Negotiation
```
# Old clients (v1)
GET /api/v1/users
Accept: application/json
→ 200 OK (legacy response)

# New clients (v2)
GET /api/v2/users
Accept: application/vnd.api+json
→ 200 OK (with pagination metadata)

# Smart routing (opt-in migration)
GET /api/v1/users
Accept: application/vnd.api+json
X-API-Version: 2
→ 200 OK (v2 response via v1 endpoint)
```

#### V1 API in Maintenance Mode
- No new features on v1
- Security patches only
- Bug fixes only if they affect v2 compatibility
- Read-only mode for last 2 weeks (optional)

#### Deprecation Headers
```
Deprecation: true
Sunset: Sun, 18 Jun 2026 00:00:00 GMT
Link: </api/v2/users>; rel="successor-version"
```

---

## 5. Risk Analysis

### 5.1 Technical Risks

| Risk | Probability | Impact | Mitigation |
|------|-------------|--------|-----------|
| **Data consistency between v1 & v2** | High | Critical | Dual-write validation; hourly reconciliation job; request-level checksums |
| **Rate limiter distributed state sync** | Medium | High | Redis cluster with 3 replicas; fallback to pessimistic limit |
| **Pagination cursor encoding errors** | Medium | High | Extensive cursor fuzzing tests; base64 validation; version prefix in cursor |
| **JWT compatibility** | Low | High | Token format unchanged; exp/iat same; only issuer scoped `v2` claim added |
| **Database performance regression** | Medium | High | Load testing for new pagination queries; index creation pre-migration |
| **Cascading failures from rate limiter** | Medium | High | Circuit breaker with fallback-allow; gradual ramp-up of limits |
| **Client SDK versioning chaos** | Medium | Medium | Semantic versioning; SDK version header; support 2 prior minor versions |

### 5.2 Operational Risks

| Risk | Probability | Impact | Mitigation |
|------|-------------|--------|-----------|
| **Insufficient logging/observability** | Medium | Critical | Structured logging with request IDs; tracing from v1→v2; dashboards pre-built |
| **Runbook not followed in incident** | Medium | High | On-call drills; automated runbook suggestions; post-incident reviews |
| **Partner notification failure** | Low | High | 3-email campaign + in-app notifications + account managers reaching out |
| **Regional deployment skew** | Medium | Medium | Synchronized deployments; region-aware canary thresholds; traffic shifting |
| **Unexpected v1 traffic spike** | Low | Medium | Auto-scaling policies; circuit breaker; fallback to v1-only mode |

### 5.3 Business Risks

| Risk | Probability | Impact | Mitigation |
|------|-------------|--------|-----------|
| **Partners can't migrate in time** | Low | High | 6-month total window (3 months after GA); white-glove support; extension negotiation |
| **Revenue impact from partner churn** | Low | Critical | Early communication; clear benefits story; dedicated support |
| **Public perception of instability** | Medium | Medium | Transparent status page; proactive incident communication; detailed post-mortems |

---

## 6. Failure Modes & Mitigation

### 6.1 Catastrophic Failures

#### FM-1: Dual-Write Divergence (Data Inconsistency)
**Scenario**: Write succeeds on v2 but fails on v1; reader gets stale data from v1.

**Detection**:
- Automated reconciliation job (hourly) compares row counts, checksums
- Alert if `|v1_rows - v2_rows| > 10`
- Client-side read verification (optional checksum in response)

**Mitigation**:
- Write to v1 first (source of truth), then v2
- If v2 write fails: log, alert, retry async (exponential backoff)
- Async reconciliation worker: reads from v1, writes to v2
- Keep v1 → v2 mapping log for 30 days (recovery)

**Rollback**:
- Stop accepting v2 traffic
- Drain in-flight requests (5-second timeout)
- Resume v1-only mode
- Post-mortem: fix divergence before retry

---

#### FM-2: Rate Limiter Misbehavior (False Positives)
**Scenario**: Legitimate users blocked; legitimate requests rejected with 429.

**Detection**:
- Alert if `rate_limit_hit_ratio > 5%` (p99 of users)
- Correlate with client SDK versions
- Monitor Redis replication lag (`>1s` = alert)

**Mitigation**:
- Distributed rate limiter with quorum (2/3 Redis replicas must agree)
- Client-side rate limit awareness: SDK reads headers, backs off proactively
- Admin override: whitelist IP ranges, users for emergency (manual + auto-revoke)
- Fallback: if Redis down >30s, allow all traffic (prefer availability)

**Rollback**:
- Increase global limit by 50%
- Reduce per-user limit to v1 baseline (unlimited)
- Switch to simple IP-based throttling (not Redis)

---

#### FM-3: Pagination Cursor Corruption
**Scenario**: Cursor decoding fails; clients stuck unable to fetch next page.

**Detection**:
- Alert if `cursor_decode_error_ratio > 0.1%`
- Log all cursor decode failures with request context
- Monitor distinct error patterns (e.g., base64 decode, timestamp invalid)

**Mitigation**:
- Cursor format: `{version}:{base64(offset:timestamp:hash)}`
- Validate hash before decoding (detects corruption)
- Fallback cursor: "reset to offset=0 if invalid"
- Client SDK retry logic: reset pagination on decode error

**Rollback**:
- Deprecate cursors; support offset/limit only
- Clients reset pagination on error
- Extended runbook: manual cursor recovery for critical clients

---

#### FM-4: Partner Cascading Failures
**Scenario**: One partner's bad v2 code causes timeout loop; cascades to other clients.

**Detection**:
- Per-partner error rate monitoring
- Alert if single partner causes `>50% of total v2 errors`
- Timeout tracking: flag partners with `p99 latency > 5s`

**Mitigation**:
- Per-partner rate limiting (separate limits)
- Request timeout: 10s strict (half of partner's typical timeout)
- Bulk header: `X-Client-Id` for identifying partners
- Circuit breaker per partner: if 10 consecutive 500s, reject for 30s
- Admin tool to manually disable partner traffic (with override codes)

**Rollback**:
- Disable problematic partner's v2 access
- Route back to v1 transparently
- Incident review before re-enabling

---

### 6.2 Degradation Scenarios

#### FD-1: Elevated Error Rates (Non-Critical)
**Threshold**: If `error_rate > 1%` for >2 minutes

**Response**:
1. Alert on-call engineer
2. Check for obvious issues (deploy, dependency outage)
3. If v2 error-specific: start gradual traffic shift back to v1 (reduce to 90%, then 80%, etc.)
4. If widespread: check infrastructure (DB, Redis, network)

---

#### FD-2: Performance Degradation
**Threshold**: If `p99 latency > 500ms` or `p50 latency > 200ms` for >5 minutes

**Response**:
1. Check for slow queries (pagination query plan)
2. Check Redis latency (if rate limiter is slow)
3. Adjust pagination limits if necessary (reduce max from 100 to 50)
4. Scale up database read replicas
5. If unresolved in 10 minutes: reduce v2 traffic to 50%

---

#### FD-3: Redis Replication Lag
**Threshold**: If replication lag > 5s

**Response**:
1. Check network between Redis nodes
2. Monitor CPU on replication lag leader
3. Temporarily increase `max_sync_bytes_per_sec`
4. If lag > 30s for >2 minutes: fail over to standby node
5. If cascading failures: disable rate limiting (fallback-allow mode)

---

## 7. Rollback Strategy

### 7.1 Rollback Triggers

**IMMEDIATE (0–5 min)**:
- Unplanned 500+ error spike (>10% error rate)
- Data corruption detected (v1 vs v2 mismatch >100 rows)
- Security vulnerability in v2 discovered
- Major partner escalation (>50 clients affected)

**RAPID (5–15 min)**:
- Rate limiter causing >5% of traffic to be rejected
- Performance degradation (p99 >1s sustained >5 min)
- Authentication failures >0.5%
- Data consistency drift (reconciliation job detects >1% mismatch)

**NORMAL (1–24 hours)**:
- Pagination bugs in <1% of requests
- Non-critical error responses (4xx)
- Minor client SDK issues

### 7.2 Rollback Procedures

#### Level 1: Traffic Shift (Traffic-based, 0–5 min)
```bash
# Gradually shift traffic back to v1
# Target: shift 100% of traffic in 5 minutes (20% per minute)

curl -X POST https://api.example.com/admin/rollback \
  -d '{"target_v2_traffic_percent": 80, "duration_seconds": 60}'

# Monitor: v2_traffic_percent gauge → 80%
# If error rate drops: continue shifting
# If error rate stays high: proceed to Level 2
```

**Automation**: Canary system automatically triggers this if auto_rollback_enabled

**Manual Override**: On-call can trigger immediately via Slack bot

---

#### Level 2: Feature Flag Disable (Service-level, 5–15 min)
```bash
# Disable v2 service code entirely
# v2 endpoints return 503 Service Unavailable
# Clients must fall back to v1 (or fail gracefully)

curl -X POST https://api.example.com/admin/feature-flags \
  -d '{"flag": "v2_enabled", "value": false}'

# Propagation: 5–10 seconds (all servers)
# Monitor: v2 request latency → drops to near-zero
```

**Prerequisites**:
- v1 must be handling 100% of traffic (verify in Level 1)
- Circuit breaker on v2 → v1 redirection enabled

---

#### Level 3: Container Revert (Deployment-level, 5–30 min)
```bash
# Revert to previous release
# Git commit, build, deploy

git revert HEAD --no-edit
make deploy ENV=production

# Monitoring:
# - Pod restart time: ~30s
# - Traffic recovery: ~5s (load balancer health checks)
# - Total time: ~2 minutes per pod × 10 pods = ~5 minutes (rolling)
```

**Prerequisites**:
- Previous version must be proven stable (monitor for 5 min)
- Avoid reverting during peak traffic hours

---

#### Level 4: Database Rollback (Data recovery, 15 min–2 hours)
**Scenario**: Dual-write corruption requires reverting v2 datastore

```bash
# 1. Restore v2 database from point-in-time backup (T - 10 min)
# 2. Run data reconciliation: copy from v1 to v2
# 3. Validate checksums
# 4. Resume v2 traffic

aws rds restore-db-instance-to-point-in-time \
  --db-instance-identifier user-mgmt-v2-db \
  --source-db-instance-identifier user-mgmt-v2-db \
  --restore-time 2026-03-18T14:20:00Z

# Estimated time: 15 min (restore) + 10 min (validation) + 5 min (traffic resume)
```

**Prerequisites**:
- Automated backups enabled (hourly)
- PITR window: 35 days
- Restore requires separate RDS cluster (not in-place)

---

### 7.3 Rollback Decision Matrix

| Scenario | Immediate Action | Follow-up | Owner |
|----------|------------------|-----------|-------|
| Error rate >10% | Level 1 (traffic shift) | Investigate root cause | On-call |
| Data mismatch >100 rows | Level 2 (disable flag) | Database reconciliation | DBA |
| Security bug | Level 1 + patch | Level 3 (deploy fix) | Security team |
| Authentication down | Level 3 (revert) | Root cause analysis | Platform team |
| Rate limiter cascading | Level 2 (disable v2) | Fix logic, test, redeploy | API team |
| Partner critical | Level 1 (shift 50%) | White-glove recovery call | Partner mgmt |

---

## 8. Monitoring & Observability

### 8.1 Key Metrics

#### Business Metrics
```
v2_traffic_percentage         # % of total traffic on v2
v2_adoption_by_client_type    # Internal / Partner / Mobile
partner_migration_progress    # % of partners live on v2
error_rate_v1_vs_v2          # Comparison chart
p99_latency_v1_vs_v2         # Latency by version
rollback_frequency            # # of rollbacks/month (target: 0)
```

#### Technical Metrics
```
# Dual-write consistency
data_consistency_drift        # % of rows with v1 ≠ v2
dual_write_failure_rate       # % writes failing on v2 after succeeding on v1
reconciliation_duration       # Time for hourly reconciliation job

# Rate limiting
rate_limit_hit_ratio          # % of requests hitting limits
rate_limit_rejection_rate     # % of requests rejected (429)
rate_limiter_latency_p99      # Redis round-trip time
redis_replication_lag         # Seconds between primary & replica

# Pagination
cursor_decode_error_ratio     # % of invalid cursors
pagination_latency_p99        # Latency for /users with pagination
max_offset_requested          # Largest offset requested (outlier detection)

# Error handling
error_response_format_valid   # % of 4xx/5xx with RFC 7807 format
request_id_coverage           # % of requests with req_id
field_level_error_detail      # % of validation errors with fields array

# Client compatibility
sdk_version_distribution      # Histogram of SDK versions
deprecation_header_compliance # % of clients reading Sunset header
v1_only_clients              # Count of clients refusing v2
```

### 8.2 Dashboard Layout

**Real-time Dashboard (Updated every 10s)**:
```
┌─────────────────────────────────────────────────────────────────┐
│ V1→V2 Migration Status (Live)                                  │
├──────────────────────────┬──────────────────────────────────────┤
│ V2 Traffic: 45%         │ Errors: 0.3% (v1) | 0.2% (v2)      │
│ Target: 50% (on track)  │ Latency: p99 120ms (v1) | 135ms (v2)│
├──────────────────────────┼──────────────────────────────────────┤
│ Data Consistency        │ Rate Limiter Health                 │
│ Drift: 0 rows           │ Redis Replication Lag: 100ms        │
│ Last reconcile: 2m ago  │ Hit Ratio: 0.8% (normal)            │
├──────────────────────────┼──────────────────────────────────────┤
│ Partner Migration       │ Critical Alerts                      │
│ 15/45 live (~33%)       │ ✓ All clear                          │
│ Next: Acme Corp (ETA 3d)│                                      │
└──────────────────────────┴──────────────────────────────────────┘
```

**Incident Dashboard** (Triggered on anomalies):
```
┌──────────────────────────────────────────────────────────────┐
│ INCIDENT: High Error Rate Detected (6:15 PM)               │
├──────────────────────────────────────────────────────────────┤
│ V2 Error Rate: 8.3% (threshold: 1%)                         │
│ Affected Endpoint: POST /api/v2/auth/login (95% of errors) │
│ Affected Clients: Mobile SDK v1.2.0 (68% of errors)        │
│ Likely Cause: SDK timeout loop (p99 latency: 2.5s)         │
│                                                              │
│ Suggested Actions:                                          │
│ 1. Shift 50% traffic back to v1 (1 click)                  │
│ 2. Page API team lead                                       │
│ 3. Check recent deployment (v2 release 5 min ago)          │
│                                                              │
│ [SHIFT TRAFFIC 50%]  [FULL ROLLBACK]  [DISMISS]           │
└──────────────────────────────────────────────────────────────┘
```

### 8.3 Alerting Rules

| Alert | Condition | Severity | Action |
|-------|-----------|----------|--------|
| V2 Error Rate High | error_rate > 1% for 2 min | P1 | Page on-call |
| Data Consistency Drift | drift > 100 rows | P1 | Page DBA |
| Dual-Write Failures | failure_rate > 0.1% | P2 | Monitor, investigate |
| Rate Limiter Lag | redis_latency_p99 > 100ms | P2 | Investigate Redis |
| Cursor Decode Errors | error_ratio > 0.1% | P2 | Investigate client SDK |
| Authentication Down | login_error_rate > 5% | P1 | Page on-call, rollback |
| Pagination Latency | p99_latency > 500ms | P2 | Investigate queries |
| Partner Critical Error | client_error_rate > 10% | P1 | Page partner mgmt |
| Replication Lag | lag > 5s for >2 min | P2 | Investigate network |
| Cascading 500s | 500_error_rate > 5% for 1 min | P1 | Automate rollback |

### 8.4 Tracing & Logging

**Structured Logging** (JSON format):
```json
{
  "timestamp": "2026-03-18T14:30:45.123Z",
  "request_id": "req-abc123-xyz",
  "api_version": "v2",
  "endpoint": "POST /api/v2/auth/login",
  "method": "POST",
  "user_id": "user-456",
  "status_code": 200,
  "latency_ms": 125,
  "trace_id": "trace-789",
  "span_id": "span-101",
  "client_id": "mobile-app-v1.5.0",
  "rate_limit_remaining": 999,
  "error": null
}
```

**Tracing Propagation**:
- v1 → v2 requests include `X-Trace-Id` header
- All downstream services (DB, cache, auth) include trace context
- Full trace available in centralized logging (e.g., Datadog, ELK)

---

## 9. Communication & Training

### 9.1 Internal Communication

**Week 1** (Kickoff):
- Announcement email: migration plan, timeline, FAQs
- Tech talk: 1-hour deep dive on v2 features, migration path
- Slack channel: #api-v2-migration (updates, Q&A)

**Week 3** (Start of internal migration):
- Retrospective on Phase 1 findings
- Service owners briefing: migration checklist, timeline
- Weekly syncs: 30-min status updates

**Week 7** (Start of external notification):
- Partner outreach campaign begins
- Documentation updated on public API docs site
- SDK releases published

### 9.2 External Communication (Partners)

**Email Campaign** (3 emails over 30 days):
```
Email 1 (Week 7): "Introducing v2 API - Pagination & Rate Limiting"
- Subject: New features, benefits, timeline
- CTA: Start testing v2 in staging
- Attachment: Migration guide PDF, SDK docs

Email 2 (Week 9): "v2 API Now in Open Beta - 30 Days to Migrate"
- Subject: Urgency, support availability
- CTA: Migrate to v2 or request extension
- Support: office hours calendar, Slack channel

Email 3 (Week 11): "v1 Deprecation - Final Week"
- Subject: Last chance, hard deadline
- CTA: Finish migration or lose v1 access
- Support: emergency hotline, whiteglove support
```

**In-App Notifications** (for mobile clients):
```
Week 7: Gentle notice (banner, no action required)
"New v2 API available with improved features"

Week 9: Stronger notice (modal, "Learn More" button)
"Migrate to v2 - v1 will be discontinued in 4 weeks"

Week 11: Actionable notice (blocking modal, "Update Now" button)
"Update required: v1 API is deprecated"
```

**Status Page Updates**:
- Ongoing migration: full transparency
- Incident page if rollbacks occur
- Deprecation timeline published

### 9.3 Training Materials

- **Video Series** (5 × 10-min videos):
  - Intro to v2 features
  - Pagination deep dive
  - Rate limiting handling
  - Error response handling
  - Migration step-by-step
- **Migration Runbooks**: For each partner type (backend, mobile, etc.)
- **SDK Examples**: GitHub repo with v1→v2 migration code samples
- **FAQ Document**: Common questions, troubleshooting
- **Office Hours**: Weekly 1-hour zoom for partner questions

---

## 10. Timeline & Milestones

### Detailed Schedule

| Week | Phase | Key Activities | Milestone |
|------|-------|-----------------|-----------|
| W1–2 | Prep | Deploy v2 alongside v1; setup metrics; ready SDKs | v2 endpoints live in prod |
| W3–4 | Internal I | Migrate 10 internal services (Wave 1) | Wave 1 ✓ |
| W5–6 | Internal II | Migrate 22 internal services (Waves 2–3); chaos drills | 95% internal v2 traffic |
| W7 | Partner I | Notify 45 partners; start support; enable testing | All partners aware |
| W8–9 | Partner II | Monitor adoption; provide support; 2nd email campaign | 30%+ partners migrated |
| W10 | Partner III | Final push; escalation for laggards; 3rd email campaign | 70%+ partners migrated |
| W11–12 | Sunset | GA announcement; v1 maintenance mode; mobile forced update | v1 deprecation published |
| W13 | Decom | Disable v1; decommission; publish shutdown post | v1 fully retired |

### Critical Path

```
Preparation (2w)
    ↓
Internal Migration (4w) ← [Runbook testing, chaos drills]
    ↓
External Migration (4w) ← [Support, escalation, white-glove]
    ↓
Deprecation (1w) ← [Final migration push]
    ↓
Decommission (1w) ← [Archive, retrospective]
```

**Total Duration**: 12 weeks (Phase 1–4) + 1 week wind-down = **3 months**

---

## 11. Success Criteria

### Go/No-Go Gates

#### Phase 1 Exit Gate
- [ ] v2 endpoints responding <200ms p99 latency
- [ ] Canary metrics dashboard live
- [ ] All client SDKs updated to support v2 (optional)
- [ ] Runbook tested by on-call team

#### Phase 2 Exit Gate
- [ ] 95% internal traffic on v2
- [ ] Data consistency drift <10 rows (1 hour)
- [ ] Error rate v2 = v1 ±0.1%
- [ ] No rollbacks in past 7 days

#### Phase 3 Exit Gate
- [ ] 70% partner traffic on v2
- [ ] 0 escalations from partners (or <2 minor issues resolved)
- [ ] External documentation fully updated

#### Phase 4 Exit Gate (GA)
- [ ] v2 now primary API
- [ ] v1 deprecation timeline published
- [ ] Mobile clients on v2 version enforced

#### Phase 5 Exit Gate (Decommission)
- [ ] v1 endpoints disabled
- [ ] All clients migrated or opted out
- [ ] Post-mortem completed

### Quantitative Targets

| Metric | Target | Rationale |
|--------|--------|-----------|
| Error rate increase | <1% month-over-month | Acceptable degradation |
| Latency increase | <50ms p99 | User-imperceptible |
| Data consistency | <1% drift | Automated reconciliation will fix |
| Rollback frequency | 0 unplanned | Confidence in v2 |
| Partner adoption | 95% by end of month 3 | Allows reasonable extension period |
| Client SDK compliance | 90% on latest | Backward compat with 2 prior minors |
| Incident resolution time | <15 min to rollback-ready | Rapid response capability |
| Monitoring uptime | 99.9% (2.7 hours/month) | Visibility into health |

---

## 12. Disaster Recovery Procedures

### 12.1 Post-Rollback Recovery

**If rollback is executed**:

1. **Immediate** (0–5 min):
   - Confirm v1 traffic back to normal
   - Standdown alert, notify stakeholders
   - Begin root cause analysis

2. **Short-term** (5 min–1 hour):
   - Collect logs, traces, metrics
   - Run internal incident postmortem (30 min)
   - Determine if v2 needs fixes before retry

3. **Medium-term** (1–24 hours):
   - Deploy v2 hotfix (if applicable)
   - Re-test in staging
   - Run chaos engineering scenarios

4. **Long-term** (1–5 days):
   - Full incident review
   - Process improvements (monitoring, testing, runbooks)
   - Public communication (if customer-facing)
   - Re-run migration Phase (restart or continue)

### 12.2 Data Recovery Scenarios

#### Scenario A: Partial Corruption (10–100 rows affected)
1. Identify corrupted rows (checksums, manual inspection)
2. Restore from v1 backup
3. Sync to v2
4. Continue operation

#### Scenario B: Full Corruption (>1000 rows)
1. Declare data emergency
2. Restore v2 DB from point-in-time backup (last clean state)
3. Run reconciliation: v1 → v2
4. Validate consistency
5. Resume traffic

---

## 13. Appendices

### 13.1 Runbook Template

```markdown
# Runbook: V1→V2 Migration Incident

## Symptom
- Error rate spike to >1%
- Specific error: [error code]
- Affected endpoint: [endpoint]

## Diagnosis (5 min)

1. Check dashboard: `/admin/v2-migration-status`
2. Review latest logs: `kubectl logs deployment/api -f | grep error`
3. Check error distribution:
   - Per-endpoint (which endpoint?)
   - Per-client (which client?)
   - Per-version (v1 or v2?)

## Actions

### Option A: Traffic Shift (if v2-specific)
```bash
curl -X POST /admin/rollback --data '{"v2_traffic_percent": 50, "duration_seconds": 60}'
# Monitor for 2 minutes; if error rate drops, continue to 0%
```

### Option B: Feature Flag Disable (if safe)
```bash
curl -X POST /admin/feature-flags --data '{"flag": "v2_enabled", "value": false}'
# v2 endpoints return 503; clients retry on v1 (must be configured)
```

### Option C: Container Revert (if deploy bug)
```bash
git revert HEAD --no-edit && make deploy ENV=production
# Automatic health checks; ~5 min total time
```

## Prevention

- Automated tests: cursor decode, rate limit rejection, error format
- Chaos engineering: inject faults weekly
- Runbook drills: on-call practice monthly
```

### 13.2 Checklist: Migration Week Readiness

**Monday (Pre-migration)**:
- [ ] On-call team briefed on runbook
- [ ] Dashboards live and monitored
- [ ] Rollback procedure tested (dry-run)
- [ ] Communication template ready
- [ ] Support channel staffed

**Tuesday-Friday (During)**:
- [ ] Daily standup (10 min)
- [ ] Metrics reviewed hourly
- [ ] Rollback threshold checks
- [ ] Partner support tickets monitored
- [ ] Incident logs aggregated

**Friday (Post-week)**:
- [ ] Retrospective: what went well, what improved
- [ ] Update runbook with lessons learned
- [ ] Chaos engineering pass (if all clear)
- [ ] Next week plan confirmed

### 13.3 Client SDK v1 → v2 Migration Code Example

```javascript
// Old (v1)
const response = await fetch('https://api.example.com/api/v1/users');
const users = await response.json();

// New (v2) with pagination
const response = await fetch(
  'https://api.example.com/api/v2/users?limit=20&offset=0'
);
const { data, _links } = await response.json();
const users = data;

// Handle rate limiting
const remaining = response.headers.get('X-RateLimit-Remaining');
if (remaining < 10) {
  console.warn('Approaching rate limit');
}

// Handle errors (RFC 7807)
if (!response.ok) {
  const error = await response.json();
  console.error(error.title, error.detail);
  // Access field-level errors
  if (error.errors) {
    error.errors.forEach(e => console.error(`${e.field}: ${e.message}`));
  }
}
```

### 13.4 Monitoring Queries (Prometheus/Grafana)

```promql
# V2 Error Rate
rate(api_requests_total{api_version="v2",status=~"5.."}[5m]) /
rate(api_requests_total{api_version="v2"}[5m])

# Latency Comparison
histogram_quantile(0.99, api_request_duration_seconds{api_version="v2"})
histogram_quantile(0.99, api_request_duration_seconds{api_version="v1"})

# Data Consistency
abs(v1_user_count - v2_user_count)

# Rate Limiter Rejects
rate(rate_limit_exceeded_total[5m])

# Cursor Decode Errors
rate(pagination_cursor_error_total[5m]) /
rate(pagination_cursor_attempt_total[5m])
```

### 13.5 Partner Support Escalation Path

```
Tier 1: SDK Documentation + FAQ
  ↓ (unresolved in 24h)
Tier 2: Email support (api-support@example.com)
  ↓ (unresolved in 48h)
Tier 3: Slack #api-v2-migration (live chat)
  ↓ (critical issue)
Tier 4: White-glove: Scheduled call + code review (DRI)
  ↓ (business-critical)
Tier 5: Executive escalation (VP of Partnerships)
```

---

## 14. Conclusion

This migration plan prioritizes **safety, observability, and reversibility** over speed. The 3-month timeline provides adequate runway for:
- Detecting and fixing issues early (internal-first phasing)
- Supporting partners with sufficient lead time
- Maintaining zero-downtime operation
- Building confidence through gradual traffic shifting

**Key Risk Mitigations**:
1. Dual-write validation prevents silent data loss
2. Graduated rollout (internal → partner → public) isolates blast radius
3. Five-level rollback capability (traffic shift → disable → revert → DB restore)
4. Comprehensive monitoring and alerting for early detection
5. Runbooks and drills ensure team readiness

**Success depends on**:
- Discipline: following runbooks, not skipping phases
- Communication: keeping partners informed
- Testing: chaos engineering and load testing pre-phase
- Monitoring: actionable alerts with clear playbooks
- Humility: willingness to rollback quickly if needed

**Post-Migration**:
- Archive v1 code and docs
- Publish incident postmortem (if any)
- Update internal standards based on learnings
- Schedule v3 planning retrospective (3 months post-GA)

---

**Document Version**: 1.0
**Last Review**: 2026-03-18
**Next Review**: 2026-04-18 (post-Phase 2)