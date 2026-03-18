# Merged Plan

## Executive Summary

This document presents a consolidated v1→v2 API transition plan synthesized from three detailed variant plans (architecture, risk, testing). The strategy employs a dual-stack architecture with shared infrastructure, operating both API versions in parallel for a 12-week transition period. Success depends on rigorous validation gates at every phase: pre-deployment (blocking gates), staged rollout (canary 5%→regional 25%→full 100%), and production monitoring.

**Critical commitments:**
- Zero data loss during transition (optimistic locking + transactional consistency)
- Sub-5-minute rollback capability via feature flags
- 90% code coverage overall, 95% on new code, 100% on critical paths
- Hard rollback triggers: error rate >5% (canary), >3% (regional), >2% (full)
- Formal FMEA analysis with documented recovery procedures for 8 failure modes

---

## 1. Architecture

### 1.1 System Architecture Overview

A dual-stack architecture maintains both v1 and v2 endpoints running in parallel, with an API Gateway routing requests based on URL path (/api/v1 vs /api/v2). This approach eliminates data migration risk and allows gradual client transition.

**Core principle:** Single source of truth database (no separate v2 cache) ensures consistency across versions. All shared logic (Auth, Rate Limiting, Pagination, Validation, Error Handling) operates on unified data.

### 1.2 Component Diagram

```
┌─────────────────────────────────────────────────┐
│                    Client Layer                  │
│  (Web, Mobile, Third-party Integrations)        │
└────────────┬────────────────────────────────────┘
             │
     ┌───────▼────────┐
     │ API Gateway    │
     │ (Versioning)   │
     │ Path-based     │
     │ (/api/v1,v2)   │
     └───┬────────┬───┘
         │        │
    ┌────▼──┐ ┌──▼────┐
    │ v1    │ │ v2    │
    │ Stack │ │ Stack │
    └─┬──┬──┘ └──┬──┬─┘
      │  │       │  │
      │  └───────┼──┼─────────┐
      │          │  │         │
   ┌──▼─┬────┬───▼──▼────┬────▼───┐
   │ A  │ M  │ R         │ Log &  │
   │ U  │ I  │ L         │ Metrics│
   │ T  │ D  │ I         │        │
   │ H  │    │           │        │
   └────┴────┴───────────┴────────┘
      ↓
   ┌──────────────────────────────┐
   │    Shared Services Layer     │
   │ • Auth (JWT validation)      │
   │ • Rate Limiting (Redis)      │
   │ • Pagination (Cursor/Offset) │
   │ • Validation & Error Handling│
   │ • Request/Response Envelope  │
   └──────────────────────────────┘
      ↓
   ┌──────────────────────────────┐
   │    Data Access Layer         │
   │ • Repository Pattern         │
   │ • Database Transactions      │
   │ • Optimistic Locking         │
   └──────────────────────────────┘
      ↓
   ┌──────────────────────────────┐
   │         Persistence          │
   │ • PostgreSQL (Single DB)     │
   │ • WAL for recovery           │
   │ • Point-in-time restore cap. │
   └──────────────────────────────┘
```

**Infrastructure:** Redis cluster (3-node replication) for rate limiting and token cache; Kafka for async event messaging; structured logging with request IDs.

### 1.3 API Versioning and Request/Response Flow

**v1 endpoints** remain unchanged: `/api/v1/users`, `/api/v1/users/{id}`, etc.

**v2 endpoints** add new features and structured responses: `/api/v2/users` with pagination metadata.

#### v2 Response Structure

Single-resource endpoint:
```json
{
  "data": {
    "id": "user-123",
    "name": "Alice",
    "email": "alice@example.com"
  },
  "meta": {
    "version": "2.0",
    "requestId": "req-abc-123"
  }
}
```

List endpoint with pagination:
```json
{
  "data": [
    {"id": "user-123", "name": "Alice", "email": "alice@example.com"},
    {"id": "user-124", "name": "Bob", "email": "bob@example.com"}
  ],
  "meta": {
    "version": "2.0",
    "requestId": "req-abc-123",
    "total_count": 500,
    "limit": 20,
    "offset": 0,
    "has_more": true,
    "next_cursor": "eyJpZCI6ICJ1c2VyLTEyMyJ9"
  }
}
```

### 1.4 Shared Services Layer

#### Authentication
- **Mechanism:** JWT-based, shared token format between v1 and v2
- **Token validation:** Checked on every request; cached in Redis (TTL: 5 min)
- **Scope:** Both versions validate against same user credential store
- **Token format:** Bearer token in Authorization header (no version-specific changes)

#### Rate Limiting Architecture

**Primary mechanism:** Redis cluster (3-node) with token bucket algorithm.

**Failure handling** (complementary union of strategies):
1. **Graceful degradation** (risk variant): If Redis unavailable, log warning and allow request to proceed (availability > strict rate limiting)
2. **In-memory fallback** (testing variant): Circuit breaker pattern — maintain local rate limit state as backup
3. **Contingency plan** (risk variant): Feature flag to disable rate limiting entirely; implement in-memory fallback for continued operation; log all requests for abuse review in post-incident analysis

**Implementation:**
- Soft limit: Return 429 after N requests; hard limit: block request after 1.5× N
- Per-user and per-IP limits configured independently
- Redis key: `rate_limit:{user_id}:{endpoint}` with INCR+EXPIRE atomicity
- Fallback counter: In-memory map with timestamp-based cleanup (triggers if Redis unavailable >30 sec)

#### Pagination Strategy

**Trade-off Analysis:**

| Aspect | Offset-based | Cursor-based |
|--------|-------------|-------------|
| **Simplicity** | Simple: LIMIT/OFFSET queries | Requires keyset encode/decode |
| **Stability** | Breaks if rows inserted/deleted (cursors invalidate) | Stable, resistant to position shifts |
| **Performance** | O(n) scan cost for large offsets | O(log n) index lookup |
| **Use case** | Simple, small datasets | Large, frequently-updated datasets |

**Recommendation:** Use **cursor-based pagination as default** for v2 (keyset: stable sort columns like `id, created_at`). Provide offset-based as optional fallback for simple queries where clients explicitly request it.

**Implementation:**
- Cursor format: Base64-encoded JSON `{"id": "user-123", "created_at": "2025-01-15T10:00:00Z"}`
- Query: `WHERE (created_at, id) > (cursor.created_at, cursor.id) ORDER BY created_at, id LIMIT limit+1`
- `has_more`: Include (limit+1)th row in fetch; if present, set to true
- Offset mode: Accept `offset` parameter for backward compatibility; convert to cursor-based internally if possible

### 1.5 Data Consistency Mechanisms for Concurrent Modifications

Two complementary mechanisms work together:

**1. Optimistic Locking (risk variant):**
- Add `version` or `etag` field to all updatable entities
- Client includes current `version` in PATCH/PUT request
- Database check: `UPDATE ... WHERE id = ? AND version = ?`
- On conflict: Return 409 Conflict with current version; client retries with new version
- Handles race conditions without locks

**2. Database Transactions (architecture variant):**
- All write operations (Create, Update, Delete) wrapped in ACID transactions
- Isolation level: READ_COMMITTED or SERIALIZABLE (configurable per operation)
- Cache invalidation on transaction commit: Tag records with version; invalidate on write
- Rollback support: Auto-rollback on validation failure or constraint violation

**Testing validates both:** Concurrent mutation tests confirm transaction isolation; version mismatch tests confirm optimistic lock detection.

### 1.6 Caching Strategy for v2

**Principle:** Single source of truth in database; cache only metadata and read-heavy data.

**Trade-off Analysis:**

| Aspect | Full entity caching | Metadata-only caching |
|--------|-------------------|----------------------|
| **Data divergence risk** | High (stale entity data diverges from DB) | Low (metadata can be recomputed) |
| **Performance gain** | High (avoids DB query) | Moderate (reduces pagination compute) |
| **Consistency burden** | High (must invalidate on every write) | Low (metadata refreshes automatically) |

**Recommendation:** Cache only pagination metadata (total_count, has_more) and computed aggregates, NOT entity data. Entity reads always hit database (via repository pattern); responses can still be fast via database query optimization (indexes on sort columns).

**Implementation:**
- Metadata cache key: `pagination_meta:{endpoint}:{filter_hash}` (TTL: 5 min)
- Invalidation: On any write to affected entity type, delete matching metadata cache keys
- Total count computation: SELECT COUNT(*) with same filter; cache result

### 1.7 Feature Flags for v2 Operational Control

**Kill switch for v2 endpoints:** Feature flag stored in configuration store (application.yaml or feature service).

**Flag states:**
- `v2_enabled: false` → All v2 requests return 410 Gone (endpoint deprecated); traffic routes to v1
- `v2_enabled: true` → Normal operation
- `v2_canary: true` → Only canary users (identified by feature flag service) see v2; others get v1
- `v2_regional: US_WEST` → Only specified regions route to v2

**Rollback capability:** Change flag in <5 minutes; no code deployment or restarts required.

---

## 2. Risk Management

### 2.1 Formal Risk Assessment Framework

**Severity levels:**
- **CRITICAL:** Data loss, authentication failure, service unavailability (>1 hour), data corruption
- **HIGH:** Performance degradation >20%, consistency violations, partial service outage (<1 hour)
- **MEDIUM:** User confusion, edge case bugs, operational overhead

**Assessment format:** For each identified risk, document:
1. Severity (CRITICAL/HIGH/MEDIUM)
2. Probability (Very Low, Low, Medium, High, Very High)
3. Impact (in terms of business metrics: customer churn, support cost, SLA breach)
4. Failure modes (specific ways the risk manifests)
5. Detection mechanism (how we detect it in production)
6. Mitigation (preventive measures)
7. Recovery procedure (steps to recover if it occurs)

### 2.2 Critical Risks (FMEA Analysis)

#### Risk 1: Backward Compatibility Break
**Severity:** CRITICAL | **Probability:** Medium | **Impact:** Service unavailability

**Failure modes:**
- Old clients fail to parse v2 response structure (unknown `meta` field causes JSON parsing errors)
- Legacy code expects certain v1 fields that change format (e.g., `user.created_at` is string in v1, timestamp in v2)
- Client SDKs built against v1 spec throw errors on v2 responses (schema validation fails)

**Detection mechanism:**
- Backward compatibility regression tests (all 50 v1 tests must pass)
- Client SDK version compatibility matrix testing
- Production error rate monitoring: track "unknown_field" or "schema_mismatch" errors

**Mitigation:**
- Feature flag (kill switch) on v2 endpoints: disable at application.yaml level
- Maintain v1 endpoints unchanged for full 12 weeks (no deprecation warnings week 1-8)
- Test against all known client SDK versions in CI (6 clients: cURL, Node.js axios, Python requests, Java HttpClient, iOS URLSession, Android OkHttp)
- Ship v2 SDK updates before v2 API launch (coordinate with partner teams)

**Recovery procedure:**
- Set `v2_enabled: false` in application.yaml
- Restart API service (or trigger hot reload of configuration)
- Monitor error rate drop; should return to baseline within 2 minutes
- Estimated duration: <5 minutes

---

#### Risk 2: Rate Limiting Misconfiguration (Too Aggressive or Not Working)
**Severity:** HIGH | **Probability:** Medium | **Impact:** Lost transactions, user frustration, churn

**Failure modes:**
- Rate limit threshold set too low: legitimate traffic triggers 429 errors
- Rate limit threshold set too high: abuse goes undetected
- Redis cluster failure: rate limiting stops working entirely
- Token bucket algorithm bug: requests leak through unpredictably

**Detection mechanism:**
- Monitor 429 response rate per endpoint; alert if >1% of traffic
- Monitor legitimate vs. abusive traffic patterns: sudden spike in requests from single user/IP
- Redis cluster health checks (replication lag, node availability)
- Load test results: run before each release; compare against baseline

**Mitigation:**
- Staged enforcement: week 1-4 soft limits (warn, count), week 5-8 hard limits, week 9+ enforce
- Cursor-based pagination to reduce dataset size (rate limit hit less often on list endpoints)
- Graceful degradation strategy: If Redis unavailable, allow request + log for review
- In-memory fallback: Local rate limiter if Redis down >30 sec

**Recovery procedure:**
1. Identify problematic limit (via error logs and user complaints)
2. Update rate_limit config in application.yaml
3. Reload config (hot reload or restart, depending on architecture)
4. Monitor 429 rate drop; target <0.1% of traffic
5. Estimated duration: <15 minutes

---

#### Risk 3: Performance Regression in v2
**Severity:** HIGH | **Probability:** Low | **Impact:** Slow API, user frustration, churn

**Failure modes:**
- New middleware (validation, logging) adds latency: p95 latency increases >50%
- Cursor pagination encoding/decoding slower than expected (Base64 overhead)
- Database query complexity: joins on new v2-specific fields are slow
- Memory leak in v2 stack: heap usage grows unbounded over time

**Detection mechanism:**
- Performance baseline from load testing: p95 <300ms, p99 <1s, error rate <0.2%
- Production monitoring: track p95/p99 latency per endpoint; alert if increase >20%
- Memory monitoring: heap usage trend; alert if growth >5% per day
- APM traces: identify slow queries or middleware bottlenecks

**Mitigation:**
- Load testing before release: 10x normal traffic, measure latency distribution
- Profile v2 middleware in staging environment
- Database index optimization: ensure new v2 queries use appropriate indexes
- Implement request timeouts: cancel slow requests after 5s

**Recovery procedure:**
1. Identify slow operation (via APM traces and slow query logs)
2. Disable problematic feature via feature flag (e.g., `v2_pagination_type: offset` to skip cursor encoding)
3. Roll back v2 deployment if fix requires code change
4. Estimated duration: <30 minutes for flag change, <2 hours for code rollback

---

#### Risk 4: Data Corruption During Transition
**Severity:** CRITICAL | **Probability:** Very Low | **Impact:** Lost customer data, regulatory breach, business failure

**Failure modes:**
- Optimistic locking version field corrupted: concurrent updates lose data
- Transaction isolation level too low: dirty reads or lost updates
- Cache invalidation bug: stale data served, then overwritten with incorrect new data
- Database constraint violation during migration: cascading deletes remove user data

**Detection mechanism:**
- Integration test data consistency checks: after concurrent mutations, verify final state matches expected
- Audit log monitoring: track all data modifications; alert on unexpected deletes
- Checksums: hash user data periodically and compare across versions
- Transaction rollback testing: simulate failures and verify rollback behavior

**Mitigation:**
- Use optimistic locking with version field; fail explicitly on conflict (don't override)
- Database transactions with SERIALIZABLE isolation for critical updates
- Backup before any migration or bulk operation
- Test all rollback scenarios in staging first

**Recovery procedure:**
1. Stop all writes immediately (kill v2 endpoints via feature flag)
2. Identify corruption scope (via audit logs and checksums)
3. Restore from backup: `SELECT * FROM users WHERE id IN (...) AS OF TIMESTAMP (backup_time)`
4. Verify restored data matches integrity checks
5. Replay audit log from backup point: `EXECUTE audit_log REPLAY FROM (backup_time) TO NOW()`
6. Validate row counts and checksums
7. Estimated duration: 15-30 minutes

---

#### Risk 5: Redis Cluster Failure (Rate Limiting)
**Severity:** HIGH | **Probability:** Low | **Impact:** Requests may not be rate-limited; abuse possible

**Failure modes:**
- Single Redis node fails: cluster loses one replica, replication lag increases
- Network partition: multiple Redis nodes isolated from each other
- All 3 Redis nodes fail: complete loss of rate limit state
- Thundering herd: requests all pass through, overwhelm downstream service

**Detection mechanism:**
- Redis cluster health checks: replication lag monitoring, node availability checks
- Request surge detection: if 429 rate drops to <0.01%, suspect Redis failure
- Application logs: explicit "Redis unavailable" messages
- Metrics: Redis command latency spikes

**Mitigation:**
- Redis cluster mode with 3-node replication (quorum-based consistency)
- Graceful degradation: If Redis unavailable >30 sec, allow request + log for review
- In-memory fallback counter: maintain local rate limit state using local Map
- Soft/hard limit strategy: soft limit allows request but warns; hard limit (1.5× soft) blocks

**Recovery procedure:**
1. Detect Redis failure (automatic alert on replication lag >10s or node down)
2. Identify failed node via Redis cluster info command
3. Restart Redis node OR failover to standby (if architecture has standby)
4. Verify replication lag returns to <1s
5. Monitor application logs: confirm "Redis unavailable" messages stop
6. Estimated duration: <10 minutes for restart, <5 minutes for failover

---

#### Risk 6: Pagination Cursor Invalidation
**Severity:** MEDIUM | **Probability:** Medium | **Impact:** Client receives 400 Bad Request on next page, UX degradation

**Failure modes:**
- User receives cursor: `{"id": "user-123", "created_at": "2025-01-15T10:00:00Z"}`
- Rows are inserted before cursor position: new rows shift the dataset
- User fetches next page with original cursor: query returns different rows OR 400 "invalid cursor"
- Client sees duplicate rows or gaps in pagination

**Detection mechanism:**
- Pagination test with concurrent inserts: verify no duplicates or gaps
- Cursor format validation: if cursor references deleted row, handle gracefully
- Monitor 400 errors with "invalid cursor" message; alert if >0.1%

**Mitigation:**
- Use stable keyset pagination: sort by immutable columns (id, created_at), not by name or status
- Document that cursors are valid for ~5 minutes; refresh if > 1 hour
- Accept offset as fallback: provide both modes to clients

**Recovery procedure:**
1. Document cursor invalidation event (expected behavior)
2. Provide guidance to client: refresh cursor by re-fetching first page
3. Consider reducing cursor TTL if invalidation frequent
4. Estimated duration: <10 minutes (automatic refresh)

---

#### Risk 7: v2 SDK Incompatibility with Latest Client Versions
**Severity:** HIGH | **Probability:** Medium | **Impact:** Client migration blocked, extended transition period

**Failure modes:**
- Client SDK v1.5 built against v1 API spec fails when parsing v2 response (unknown `meta` field)
- Client SDK throws error "cannot parse version 2 response" due to schema validation
- TypeScript type definitions don't match v2 response structure

**Detection mechanism:**
- SDK version compatibility matrix test: 6 SDK versions × 3 endpoint types
- Integration test in real SDK: build real client application using official SDK
- Partner team feedback during beta phase

**Mitigation:**
- Publish v2 SDK updates BEFORE v2 API launches (coordinate release)
- Ship v2 SDK as optional update (v1 SDK still works with v1 endpoints)
- Provide migration guide in SDK documentation
- Support both SDK versions during transition (no forced upgrades)

**Recovery procedure:**
1. If old SDK fails: revert API response structure to match v1 (remove `meta` wrapper)
2. Provide SDK hotfix: ship v1.5.1 that understands v2 responses
3. Communicate timeline to partners: "SDK update available at [date]; v2 API launches [date]"
4. Estimated duration: <1 week for SDK update + deployment

---

#### Risk 8: Optimistic Locking Causes Customer-Facing Conflicts
**Severity:** MEDIUM | **Probability:** High | **Impact:** Customer frustration, confusion about concurrent edits

**Failure modes:**
- Customer A updates user profile; Customer B simultaneously updates same profile
- Both see different versions; B's request fails with 409 Conflict + current version
- Customer gets error "Your changes conflict with recent updates; refresh and retry"
- Poor UX if conflict happens frequently

**Detection mechanism:**
- Monitor 409 Conflict rate per endpoint; alert if >0.5%
- User feedback: track support tickets mentioning "conflict" or "concurrent edit"
- Concurrent mutation test: measure conflict rate under realistic load

**Mitigation:**
- Document conflict handling in API docs (include example 409 response)
- Provide 409 response with current data: `{"error": "conflict", "current_version": 3, "data": {...}}`
- Client-side UI: show "This was modified by someone else. [Refresh] [Overwrite]" dialog
- Consider weak-lock approach for write-heavy operations (pessimistic lock on update)

**Recovery procedure:**
1. No immediate recovery needed (client explicitly handles 409)
2. If conflict rate too high (>5%): consider adding pessimistic locking for critical sections
3. Estimated duration: N/A (handled by client)

---

### 2.3 Rollback Procedures and Triggers

**Rollback trigger strategy** (trade-off resolution—both hard and soft triggers):

**Hard triggers** (automatic, require action):
- Error rate (production): >5% (canary), >3% (regional), >2% (full)
- Data corruption detected: checksum mismatch or audit log anomaly
- Critical service unavailable: database down, Redis cluster down
- Authentication failures: >3% of requests over 5-minute window

**Soft triggers** (manual, conditional):
- Performance regression: p95 latency >50% above baseline
- User confusion signals: surge in support tickets about v2 behavior
- Partial rollback: Feature flag disable specific endpoints (e.g., pagination) while keeping others

**Rollback Scenarios:**

**Scenario A: Immediate Rollback (0-5 minutes)**
- Trigger: Error rate >5%, authentication failure, or hard crash
- Procedure:
  1. Set `v2_enabled: false` in application.yaml
  2. Reload configuration (hot reload if supported; otherwise restart API service)
  3. Monitor error rate drop to baseline (<0.2%); should take <2 min
  4. Verify v1 endpoints handling traffic
  5. Post-incident: investigate error logs, identify root cause
- Estimated duration: 3-5 minutes

**Scenario B: Graceful Rollback (30-60 minutes)**
- Trigger: Performance regression (p95 >50%), data consistency issues (version field corrupted), rate limiting misconfiguration
- Procedure:
  1. Disable problematic feature via feature flag (e.g., `v2_pagination_type: offset` or `v2_optimistic_locking: false`)
  2. Monitor error rate; if issue persists, proceed to full rollback (Scenario A)
  3. If issue resolves: continue monitoring for 1 hour to confirm stability
  4. If stable: update deployment to fix code bug, then re-enable feature
  5. If not stable: full rollback to Scenario A
- Estimated duration: 30-60 minutes

**Scenario C: Code Rollback (2-4 hours)**
- Trigger: Data corruption, transaction isolation bug, or architectural defect requiring code fix
- Procedure:
  1. Set `v2_enabled: false` to stop new traffic
  2. Identify last known good commit: `git log --oneline | head -5`
  3. Revert to previous release: `git revert -n HEAD~1` (do not commit)
  4. Run regression tests: verify v1 endpoints + core business logic pass
  5. Build and deploy previous version
  6. Verify production monitoring: error rate <0.2%, latency baseline
  7. Post-incident investigation: determine root cause, plan fix, test fix in staging
  8. Re-deploy fixed version (new release cycle)
- Estimated duration: 2-4 hours

**Post-Rollback Actions (All Scenarios):**
- Document incident in post-mortem
- Review root cause: code, configuration, external service, or operational error?
- Plan corrective action: code fix, test addition, monitoring improvement
- Communicate to customers if incident affected users >1%

### 2.4 Data Recovery Procedures

**Overview:** Single source of truth database + Write-Ahead Log (WAL) enables point-in-time recovery.

**Backup strategy:**
- Full backup: Daily at 2 AM UTC (off-peak)
- Incremental backup: Every 1 hour
- WAL retention: 7 days

**Recovery procedure** (risk variant detail + architecture overview):

**Step 1: Identify corruption scope**
- Review audit logs for anomalies: `SELECT * FROM audit_log WHERE timestamp > (corruption_detected_time - 2 hours) ORDER BY timestamp DESC`
- Run checksum validation: `SELECT id, SHA256(data) FROM users HAVING count(*) > 1` (identify duplicates)
- Estimated corruption window: typically within 1-2 hours

**Step 2: Create recovery checkpoint**
- Do NOT kill v2 immediately (data still being written)
- Set `v2_enabled: false` to stop new requests
- Wait 30 seconds for in-flight requests to complete
- Create database checkpoint: `CHECKPOINT;`

**Step 3: Restore from backup**
- Identify best backup point: `SELECT * FROM backup_manifest ORDER BY timestamp DESC LIMIT 5`
- Restore to known good state: `RESTORE DATABASE FROM '/backups/2025-01-15T02:00:00Z.backup'`
- Verify restore completed: check database size, row counts match expected

**Step 4: Replay WAL selectively**
- Extract WAL entries after backup point: `wal-extractor --from 2025-01-15T02:00:00Z --to (corruption_detected_time - 2 hours)`
- Review extracted WAL; remove entries that caused corruption (e.g., DELETE statement that was erroneous)
- Replay clean WAL: `wal-replay --input /tmp/clean-wal.log`

**Step 5: Validate recovered data**
- Row count check: `SELECT COUNT(*) FROM users;` should match pre-corruption count
- Checksum validation: `SELECT id, SHA256(data) FROM users;` should have no duplicates
- Integrity check: `ANALYZE TABLE users;` followed by constraint validation

**Step 6: Bring v2 back online**
- Re-enable v2 endpoints: set `v2_enabled: true`
- Monitor error rate and data consistency checks for 30 minutes

**Estimated duration:** 15-30 minutes (including validation time)

---

### 2.5 Business Impact Linkage

Risks are monitored against business metrics:

| Risk | Business Metric | Target |
|------|-----------------|--------|
| Backward compatibility, data corruption | Customer churn | <0.5% new churn above baseline |
| Performance regression, rate limiting issues | User satisfaction | NPS ≥40, error rate <0.2% |
| v2 SDK incompatibility, support overhead | Support cost | <20% increase in support volume |
| Any unplanned downtime | SLA compliance | 99.95% uptime maintained |

---

## 3. Testing Strategy

### 3.1 Testing Pyramid Architecture

```
        ┌─────────────────────┐
        │   E2E Tests (10%)   │  ~100 tests
        │  (Smoke, critical)  │
        ├─────────────────────┤
        │ Integration (30%)   │  ~300 tests
        │ (Contracts, APIs)   │
        ├─────────────────────┤
        │ Unit Tests (60%)    │  ~600 tests
        │ (Business logic)    │
        └─────────────────────┘

Total: ~1000 tests
```

### 3.2 Unit Tests (600 tests)

**Module breakdown:**

| Module | Test Count | Focus |
|--------|-----------|-------|
| Authentication | 15 | JWT validation, token expiry, password hashing, MFA |
| Rate Limiting | 10 | Token bucket algorithm, limit enforcement, fallback behavior |
| Pagination | 8 | Cursor encoding/decoding, offset calculation, edge cases |
| Error Handling | 12 | Error code mapping, message formatting, stack traces |
| Validation | 12 | Input validation, schema compliance, injection prevention |
| Backward Compatibility | 15 | v1 field presence, response structure, type matching |
| Endpoint Logic | 13 | Business rules, state transitions, permission checks |
| Optimistic Locking | 10 | Version field updates, conflict detection, retry logic |
| Cursor Pagination | 8 | Keyset validation, cursor invalidation, concurrent mutations |
| Utilities & Helpers | 97 | UUID generation, date handling, hashing, transformations |
| **Total** | **600** | |

**Example test structure (TypeScript):**

```typescript
describe('Authentication', () => {
  describe('validateCredentials()', () => {
    it('should return user ID on valid email/password', () => {
      const result = validateCredentials('alice@example.com', 'correct_password');
      expect(result).toBe('user-123');
    })

    it('should throw InvalidCredentialsError on wrong password', () => {
      expect(() => validateCredentials('alice@example.com', 'wrong_password'))
        .toThrow(InvalidCredentialsError)
    })

    it('should throw UserNotFoundError on nonexistent user', () => {
      expect(() => validateCredentials('unknown@example.com', 'password'))
        .toThrow(UserNotFoundError)
    })

    it('should handle case-insensitive email lookup', () => {
      const result1 = validateCredentials('ALICE@EXAMPLE.COM', 'password');
      const result2 = validateCredentials('alice@example.com', 'password');
      expect(result1).toBe(result2);
    })

    it('should rate-limit failed attempts to 5 per 15 minutes', () => {
      for (let i = 0; i < 5; i++) {
        expect(() => validateCredentials('alice@example.com', 'wrong'))
          .toThrow(InvalidCredentialsError);
      }
      expect(() => validateCredentials('alice@example.com', 'correct_password'))
        .toThrow(RateLimitedError);
    })

    it('should clear rate limit after 15 minutes', (done) => {
      // Trigger 5 failures
      for (let i = 0; i < 5; i++) {
        try { validateCredentials('alice@example.com', 'wrong'); } catch (e) {}
      }
      // Fast-forward time by 15 min + 1 sec
      jest.advanceTimersByTime(15 * 60 * 1000 + 1000);
      // Should succeed now
      expect(() => validateCredentials('alice@example.com', 'correct_password'))
        .not.toThrow();
      done();
    })
  })

  describe('JWT token lifecycle', () => {
    it('should generate JWT with 24-hour expiry', () => {
      const token = generateJWT('user-123');
      const decoded = jwt.decode(token);
      const expiresIn = decoded.exp - decoded.iat;
      expect(expiresIn).toBe(24 * 3600); // 86400 seconds
    })

    it('should reject expired tokens', () => {
      const expiredToken = generateExpiredJWT();
      expect(() => validateJWT(expiredToken))
        .toThrow(TokenExpiredError);
    })

    it('should reject tampered tokens', () => {
      const token = generateJWT('user-123');
      const tampered = token.slice(0, -10) + 'corrupted!';
      expect(() => validateJWT(tampered))
        .toThrow(InvalidTokenError);
    })
  })
})

describe('Rate Limiting', () => {
  it('should increment counter and allow request under limit', () => {
    const allow = checkRateLimit('user-123', 10); // limit: 10/min
    expect(allow).toBe(true);
    expect(getRateLimitCounter('user-123')).toBe(1);
  })

  it('should block request when limit exceeded', () => {
    for (let i = 0; i < 10; i++) checkRateLimit('user-123', 10);
    expect(checkRateLimit('user-123', 10)).toBe(false);
    expect(getRateLimitCounter('user-123')).toBe(10);
  })

  it('should fallback to in-memory counter if Redis unavailable', () => {
    mockRedisDown();
    const allow = checkRateLimit('user-456', 5);
    expect(allow).toBe(true); // Allow despite Redis down
    expect(getInMemoryCounter('user-456')).toBe(1); // In-memory tracking active
  })

  it('should expire counter after TTL', (done) => {
    checkRateLimit('user-789', 5);
    jest.advanceTimersByTime(60 * 1000 + 1000); // 61 seconds
    expect(getRateLimitCounter('user-789')).toBe(0); // Reset
    done();
  })
})

describe('Pagination', () => {
  it('should encode/decode cursor correctly', () => {
    const cursor = encodeCursor({ id: 'user-123', created_at: '2025-01-15T10:00:00Z' });
    const decoded = decodeCursor(cursor);
    expect(decoded.id).toBe('user-123');
    expect(decoded.created_at).toBe('2025-01-15T10:00:00Z');
  })

  it('should calculate has_more flag correctly', () => {
    const rows = Array.from({length: 21}, (_, i) => ({ id: `user-${i}` }));
    const result = paginate(rows, { limit: 20, cursor: null });
    expect(result.data.length).toBe(20);
    expect(result.meta.has_more).toBe(true);
  })

  it('should reject invalid cursor format', () => {
    expect(() => decodeCursor('invalid!!!'))
      .toThrow(InvalidCursorError);
  })

  it('should handle edge case: page 0, negative limit', () => {
    expect(() => paginate([], { limit: 0, cursor: null }))
      .toThrow(ValidationError);
    expect(() => paginate([], { limit: -5, cursor: null }))
      .toThrow(ValidationError);
  })

  it('should handle boundary conditions: cursor at end of list', () => {
    const rows = [{id: '1'}, {id: '2'}, {id: '3'}];
    const cursor = encodeCursor({ id: '3' });
    const result = paginate(rows, { limit: 20, cursor });
    expect(result.data).toEqual([]);
    expect(result.meta.has_more).toBe(false);
  })
})
```

### 3.3 Integration Tests (300 tests)

**Scope:** API contracts, database interactions, rate limiter behavior, cross-service flows.

**Test categories:**

| Category | Count | Examples |
|----------|-------|----------|
| API Contract Tests | 50 | v1 endpoints return correct schema, v2 meta wrapper present |
| Authentication Flows | 30 | Login→token→access, token refresh, logout |
| Rate Limiting Integration | 25 | Redis interaction, fallback behavior, header enforcement |
| Pagination Integration | 20 | List endpoints with cursor, offset, sorting |
| Database Consistency | 40 | Transaction isolation, concurrent updates, rollback |
| Error Scenarios | 35 | 400, 401, 403, 404, 409, 429, 500 responses |
| v1↔v2 Compatibility | 50 | Same data, different response formats |
| Performance Baselines | 25 | Latency measured, memory profiling |
| Backward Compatibility | 26 | 6 SDK versions × 3 endpoint types + 2 special cases |

**Example integration test:**

```typescript
describe('Pagination Integration', () => {
  it('should fetch users with cursor and return has_more flag', async () => {
    // Setup: Create 50 users in database
    const users = await Promise.all(
      Array.from({length: 50}, (_, i) =>
        db.users.create({ name: `user-${i}`, email: `user${i}@example.com` })
      )
    );

    // Action: Fetch first 20 users
    const response = await api.get('/api/v2/users?limit=20');

    // Assertions
    expect(response.status).toBe(200);
    expect(response.body.data).toHaveLength(20);
    expect(response.body.meta.has_more).toBe(true);
    expect(response.body.meta.total_count).toBe(50);
    expect(response.body.meta.next_cursor).toBeDefined();

    // Action: Fetch second page with cursor
    const cursor = response.body.meta.next_cursor;
    const response2 = await api.get(`/api/v2/users?limit=20&cursor=${cursor}`);

    // Assertions
    expect(response2.status).toBe(200);
    expect(response2.body.data).toHaveLength(20);
    expect(response2.body.data[0].id).not.toBe(response.body.data[0].id);
    expect(response2.body.meta.has_more).toBe(true);
  })

  it('should handle concurrent mutations during pagination', async () => {
    // Setup: Create 10 users
    const users = await Promise.all(
      Array.from({length: 10}, (_, i) =>
        db.users.create({ name: `user-${i}`, email: `user${i}@example.com` })
      )
    );

    // Action: Fetch first page
    const page1 = await api.get('/api/v2/users?limit=5');
    const cursor = page1.body.meta.next_cursor;

    // Concurrent action: Insert new users
    await db.users.create({ name: 'new-user-1', email: 'new1@example.com' });
    await db.users.create({ name: 'new-user-2', email: 'new2@example.com' });

    // Action: Fetch second page
    const page2 = await api.get(`/api/v2/users?limit=5&cursor=${cursor}`);

    // Assertions: No duplicates, no gaps, has_more still accurate
    const allIds = [...page1.body.data.map(u => u.id), ...page2.body.data.map(u => u.id)];
    expect(new Set(allIds).size).toBe(allIds.length); // No duplicates
    expect(page2.body.meta.total_count).toBe(12); // Updated count
  })

  it('should reject invalid cursor with 400', async () => {
    const response = await api.get('/api/v2/users?cursor=invalid!!!');
    expect(response.status).toBe(400);
    expect(response.body.error).toBe('invalid_cursor');
  })
})

describe('Rate Limiting Integration', () => {
  it('should enforce rate limit via Redis', async () => {
    const limit = 5; // 5 requests per minute
    for (let i = 0; i < limit; i++) {
      const response = await api.get('/api/v2/users', { userId: 'user-123' });
      expect(response.status).toBe(200);
    }

    // 6th request should be blocked
    const response = await api.get('/api/v2/users', { userId: 'user-123' });
    expect(response.status).toBe(429);
    expect(response.body.error).toBe('rate_limited');
    expect(response.headers['retry-after']).toBeDefined();
  })

  it('should fallback to in-memory limiter if Redis down', async () => {
    mockRedisDown();

    // Requests should still go through with in-memory fallback
    const response = await api.get('/api/v2/users', { userId: 'user-456' });
    expect(response.status).toBe(200);

    // Verify in-memory counter incremented
    expect(getInMemoryRateLimitCounter('user-456')).toBe(1);

    // Verify server logs contain warning
    expect(logs).toContainEqual(expect.stringContaining('Redis unavailable'));
  })
})

describe('Backward Compatibility Integration', () => {
  it('should return v1 response format on /api/v1/users', async () => {
    const response = await api.get('/api/v1/users');
    expect(response.status).toBe(200);

    // v1: array response, no meta wrapper
    expect(Array.isArray(response.body)).toBe(true);
    expect(response.body[0]).toHaveProperty('id');
    expect(response.body[0]).not.toHaveProperty('meta');
  })

  it('should return v2 response format on /api/v2/users', async () => {
    const response = await api.get('/api/v2/users');
    expect(response.status).toBe(200);

    // v2: object with data and meta
    expect(response.body).toHaveProperty('data');
    expect(response.body).toHaveProperty('meta');
    expect(Array.isArray(response.body.data)).toBe(true);
    expect(response.body.meta.version).toBe('2.0');
  })

  it('should handle same data differently across versions', async () => {
    const user = await db.users.create({
      name: 'Alice',
      email: 'alice@example.com',
      created_at: new Date('2025-01-15T10:00:00Z')
    });

    const v1Response = await api.get(`/api/v1/users/${user.id}`);
    const v2Response = await api.get(`/api/v2/users/${user.id}`);

    // Same data
    expect(v1Response.body.id).toBe(v2Response.body.data.id);
    expect(v1Response.body.email).toBe(v2Response.body.data.email);

    // Different response structure
    expect(v1Response.body).not.toHaveProperty('meta');
    expect(v2Response.body).toHaveProperty('meta');
    expect(v2Response.body.meta.requestId).toBeDefined();
  })
})
```

### 3.4 End-to-End (E2E) Tests (100 tests)

**Scope:** Critical user journeys, full request-response cycle, external integrations.

**Critical paths tested:**
1. **User onboarding:** Register → Verify email → Login → Access dashboard
2. **Data access:** List users → Filter → Sort → Paginate
3. **Concurrent operations:** Two users editing same resource simultaneously (optimistic locking)
4. **Error recovery:** Network timeout → Retry → Success
5. **Backward compatibility:** v1 client accessing v2 endpoints (should fail gracefully or auto-upgrade)
6. **Rate limit recovery:** Hit limit → Wait → Retry → Success
7. **Feature flag toggle:** v2 disabled → v1 fallback → v2 re-enabled
8. **Permission boundaries:** User A tries to access User B's data (should be blocked)

**Example E2E test:**

```typescript
describe('E2E: User Onboarding Journey (v1→v2)', () => {
  it('should complete registration, email verification, login, and dashboard access', async () => {
    // Step 1: Register
    const registerResponse = await client.post('/api/v1/auth/register', {
      email: 'newuser@example.com',
      password: 'SecurePassword123'
    });
    expect(registerResponse.status).toBe(201);
    const userId = registerResponse.body.id;

    // Verify email was sent (mock email service)
    expect(emailService.send).toHaveBeenCalledWith({
      to: 'newuser@example.com',
      subject: expect.stringContaining('verify'),
      link: expect.stringContaining(userId)
    });

    // Step 2: Verify email (extract token from mock)
    const verifyToken = emailService.send.mock.calls[0][0].link.split('token=')[1];
    const verifyResponse = await client.post('/api/v1/auth/verify-email', {
      token: verifyToken
    });
    expect(verifyResponse.status).toBe(200);

    // Step 3: Login
    const loginResponse = await client.post('/api/v1/auth/login', {
      email: 'newuser@example.com',
      password: 'SecurePassword123'
    });
    expect(loginResponse.status).toBe(200);
    const jwtToken = loginResponse.body.token;

    // Step 4: Access v1 dashboard
    const dashboardV1 = await client.get('/api/v1/dashboard', {
      headers: { Authorization: `Bearer ${jwtToken}` }
    });
    expect(dashboardV1.status).toBe(200);
    expect(dashboardV1.body).toHaveProperty('userId', userId);

    // Step 5: Try v2 dashboard (same token should work)
    const dashboardV2 = await client.get('/api/v2/dashboard', {
      headers: { Authorization: `Bearer ${jwtToken}` }
    });
    expect(dashboardV2.status).toBe(200);
    expect(dashboardV2.body.data).toHaveProperty('userId', userId);
    expect(dashboardV2.body).toHaveProperty('meta.version', '2.0');
  });

  it('should handle concurrent user edits with optimistic locking', async () => {
    // Setup: Create user and fetch current version
    const user = await db.users.create({ name: 'Alice', email: 'alice@example.com' });
    const fetchResponse = await client.get(`/api/v2/users/${user.id}`);
    const currentVersion = fetchResponse.body.data.version;

    // Concurrent edit 1: User A updates name
    const updateA = await client.patch(`/api/v2/users/${user.id}`, {
      name: 'Alice Smith',
      version: currentVersion
    });
    expect(updateA.status).toBe(200);
    const newVersion = updateA.body.data.version;
    expect(newVersion).toBe(currentVersion + 1);

    // Concurrent edit 2: User B tries to update with old version
    const updateB = await client.patch(`/api/v2/users/${user.id}`, {
      email: 'alice.smith@example.com',
      version: currentVersion // User B still has old version!
    });
    expect(updateB.status).toBe(409); // Conflict
    expect(updateB.body.error).toBe('conflict');
    expect(updateB.body.current_version).toBe(newVersion);
    expect(updateB.body.data).toEqual(updateA.body.data); // Provide current state

    // User B retries with new version
    const updateBRetry = await client.patch(`/api/v2/users/${user.id}`, {
      email: 'alice.smith@example.com',
      version: newVersion
    });
    expect(updateBRetry.status).toBe(200);
  })
})

describe('E2E: Rate Limiting and Recovery', () => {
  it('should rate-limit requests and allow retry after TTL', async () => {
    const limit = 3; // Set low for testing
    const userId = 'test-user-123';

    // Hit the limit
    for (let i = 0; i < limit; i++) {
      const response = await client.get('/api/v2/users', {
        userId,
        headers: { Authorization: `Bearer ${token}` }
      });
      expect(response.status).toBe(200);
    }

    // Next request blocked
    const blockedResponse = await client.get('/api/v2/users', {
      userId,
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(blockedResponse.status).toBe(429);
    expect(blockedResponse.headers['retry-after']).toBe('60');

    // Wait for TTL (simulated)
    await delay(61 * 1000);

    // Retry should succeed
    const retryResponse = await client.get('/api/v2/users', {
      userId,
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(retryResponse.status).toBe(200);
  })
})
```

### 3.5 Chaos and Resilience Testing

**Purpose:** Validate failure recovery mechanisms beyond normal load testing.

**Chaos scenarios:**

| Scenario | Trigger | Expected Behavior | Recovery Time |
|----------|---------|-------------------|----------------|
| Kill Redis node | Stop 1 of 3 Redis nodes | Rate limiting still works (fallback), latency +10-20%, no data loss | <30 sec |
| Kill database | Disconnect PostgreSQL | v2 requests fail with 503; v1 cached requests may succeed | <5 sec detection + recovery |
| Corrupt data | Inject invalid version field | Validation catches error; 400 response; no data persisted | Immediate |
| Network partition | Block Redis communication | Requests allowed with in-memory counter; logged for audit | <1 min |
| Memory leak | Allocate memory without release | Heap usage increases; alert triggers; service restarts | <10 min |
| Slow database | Inject 5s query latency | Requests timeout (5s configured); return 503; client retries | <10 sec recovery |

**Testing implementation:**

```typescript
describe('Chaos: Redis Node Failure', () => {
  it('should gracefully degrade when 1 Redis node fails', async () => {
    const redisClient = new RedisCluster(['node1', 'node2', 'node3']);

    // Kill node 1
    stopRedisNode('node1');

    // Rate limiting should still work (with 2-node quorum)
    const checkResult = checkRateLimit('user-123', 10);
    expect(checkResult).toBe(true);

    // Latency may increase
    const latencyBefore = measureLatency(() => checkRateLimit('user-123', 10));
    expect(latencyBefore).toBeLessThan(100); // <100ms

    // Restart node 1
    startRedisNode('node1');

    // Cluster should resync quickly
    await delay(5000); // Wait for replication
    const info = await redisClient.cluster('info');
    expect(info.state).toBe('ok'); // All nodes synced
  })

  it('should use in-memory fallback if all Redis nodes down', async () => {
    // Kill all Redis nodes
    stopRedisNode('node1');
    stopRedisNode('node2');
    stopRedisNode('node3');

    // Requests should still work with in-memory fallback
    const response = await api.get('/api/v2/users', { userId: 'user-456' });
    expect(response.status).toBe(200);

    // Verify in-memory counter working
    expect(getInMemoryRateLimitCounter('user-456')).toBe(1);

    // Verify warning logged
    const logs = getCapturedLogs();
    expect(logs).toContainEqual(expect.stringContaining('Redis unavailable'));

    // Restart Redis nodes
    startRedisNode('node1');
    startRedisNode('node2');
    startRedisNode('node3');
  })
})

describe('Chaos: Database Failure', () => {
  it('should return 503 when database unavailable', async () => {
    // Disconnect database
    await db.disconnect();

    // v2 requests should fail with 503
    const response = await api.get('/api/v2/users');
    expect(response.status).toBe(503);
    expect(response.body.error).toBe('service_unavailable');

    // v1 requests with cache may still work (if implemented)
    // Otherwise also return 503
    const v1Response = await api.get('/api/v1/users');
    expect(v1Response.status).toBe(503);

    // Reconnect database
    await db.connect();

    // Requests should recover
    const recoveryResponse = await api.get('/api/v2/users');
    expect(recoveryResponse.status).toBe(200);
  })
})

describe('Chaos: Data Corruption', () => {
  it('should detect corrupted version field and reject update', async () => {
    const user = await db.users.create({ name: 'Bob', email: 'bob@example.com' });

    // Manually corrupt version field in database
    await db.raw(`UPDATE users SET version = -1 WHERE id = '${user.id}'`);

    // Try to update user
    const updateResponse = await api.patch(`/api/v2/users/${user.id}`, {
      name: 'Bob Smith',
      version: 1 // Client has old version
    });

    // Should fail with validation error (version can't be negative)
    expect(updateResponse.status).toBe(400);
    expect(updateResponse.body.error).toBe('validation_error');
  })
})
```

### 3.6 Code Coverage Requirements

**Coverage targets:**
- **Overall:** 90% (lines, branches, statements, functions)
- **New code:** 95% (enforced on every PR)
- **Critical paths:** 100% (auth, data consistency, error handling)

**Enforcement mechanism:** Pre-deployment blocking gate.

```bash
# Coverage check (must pass before merge)
npm run coverage

# Output example:
# ================== Coverage Summary ==================
# Statements  : 94.1% ( 750/796 )
# Branches    : 91.7% ( 220/240 )
# Functions   : 93.0% ( 102/110 )
# Lines       : 94.0% ( 750/798 )
# ============================================================
# RESULT: PASS (all > 90%)
```

**Coverage dashboard** (example):
| Component | Lines | Branches | Status |
|-----------|-------|----------|--------|
| Authentication | 97.7% | 95.0% | ✅ PASS |
| Rate Limiting | 97.6% | 94.2% | ✅ PASS |
| Pagination | 90.3% | 87.1% | ⚠️ BELOW 95% (new) |
| Error Handling | 95.2% | 92.8% | ✅ PASS |
| Database | 88.5% | 84.0% | ❌ BELOW 90% |

---

## 4. Validation Gates (Layered Risk Mitigation)

Validation gates operate at three levels: pre-deployment (blocking), staged rollout (progressive), and production (runtime).

### 4.1 Pre-Deployment Gates (Blocking — Must Pass)

**Gate 1: Code Coverage**
```
Condition: coverage >= 90% AND new_code_coverage >= 95%
Failure action: Block PR merge; require code additions
Metrics: Lines, Branches, Statements, Functions
Scope: All code changes
```

**Gate 2: Unit + Integration Test Pass**
```
Condition: all 900 tests pass (600 unit + 300 integration)
Failure action: Block deployment; investigate and fix
Scope: Must pass in CI/CD pipeline before promotion to staging
```

**Gate 3: Backward Compatibility Check**
```
Condition: all 50 v1 API tests pass
Failure action: Block deployment; investigate regression
Scope: Ensure v1 endpoints unaffected by v2 changes
```

**Gate 4: Security Scan**
```
Condition: no critical vulnerabilities detected
Failure action: Block deployment; remediate or exception request
Scope: Dependency scanning, code static analysis
Tools: npm audit, OWASP dependency check
```

**Gate 5: Performance Regression Test**
```
Condition: p95 latency < 300ms, p99 < 1s, error rate < 0.2%
Failure action: Block deployment; profile and optimize
Scope: Load test 500 concurrent users, baseline comparison
```

### 4.2 Staged Rollout Gates

**Canary Phase (5% traffic, 24 hours)**
```
Entry criteria:
  ✅ All pre-deployment gates passed
  ✅ Staged rollout approved by tech lead

Deployment: Route 5% of traffic to v2 via feature flag

Success criteria (must hold for 24h):
  - Error rate < 0.5% (v2 has <0.5% error vs v1 baseline)
  - p95 latency < 400ms (acceptable for canary)
  - 0 data corruption incidents
  - 0 authentication failures attributed to v2
  - User feedback: no critical bugs reported

Failure action: Rollback immediately (set v2_enabled: false)
```

**Regional Phase (25% traffic, 48 hours)**
```
Entry criteria:
  ✅ Canary passed for 24h
  ✅ Regional tech lead approval

Deployment: Route 25% of traffic (or all traffic in specific regions)

Success criteria (must hold for 48h):
  - Error rate < 0.3% (v2 error rate <0.3% vs baseline)
  - p95 latency < 350ms
  - Data consistency checks pass every 1h
  - Rate limiter working correctly (no surge in 429s)
  - Support ticket volume unchanged

Failure action: Rollback to canary (5% traffic)
```

**Full Rollout (100% traffic, monitor continuously)**
```
Entry criteria:
  ✅ Regional phase passed for 48h
  ✅ Full rollout approval from leadership

Deployment: Route all traffic to v2 (v1 endpoints still available)

Success criteria (ongoing):
  - Error rate < 0.2% (v2 matches or beats v1)
  - p95 latency < 300ms, p99 < 1s
  - Data consistency checks pass every 15 min
  - SLA maintained (99.95% uptime)
  - Support tickets: no spike vs baseline

Failure action: Rollback via feature flag (immediate, <5 min)
```

### 4.3 Regression Testing Gates

**Backward compatibility tests run with every change:**
```
Test matrix: 6 client SDK versions × 3 endpoint types = 18 combinations
Requirement: All 50 tests pass
Purpose: Detect API changes that break client expectations
```

**Integration test regression:**
```
Before merge: Run integration tests against main branch (baseline)
After merge: Run same tests against feature branch
Compare: Error rates, latencies, data consistency
Requirement: No regression (same metrics, within 5% variance)
```

---

## 5. Staged Rollout Timeline

```
Week 1-2:   Pre-deployment validation (gates 1-5)
Week 3:     Canary deployment (5% traffic, 24h)
  Day 1:    Monitor, analyze logs, confirm 0 data issues
  Day 2:    Approve regional phase or rollback

Week 4:     Regional deployment (25% traffic, 48h)
  Day 1:    Monitor regional error rate, latency
  Day 2:    Expand to more regions or hold
  Day 3:    Approve full rollout or rollback

Week 5-7:   Full rollout (100% traffic, continuous monitoring)
  Week 5:   Confirm all traffic on v2, stability holds
  Week 6-7: Monitor SLA, user experience, support metrics

Week 8-12:  v1 deprecation (maintenance only, announce EOL)
  Week 8:   Announce v1 EOL on day 60
  Week 12:  Shut down v1 endpoints (coordinated with largest clients)
```

---

## 6. Success Metrics and Monitoring

### 6.1 Performance Metrics

**Latency distribution:**
- p50: <100ms
- p95: <300ms
- p99: <1s
- p99.9: <5s

**Error rate:**
- v2 error rate < 0.2% (target: match or beat v1)
- 404 errors: <0.1% (correct endpoint existence)
- 429 rate-limit errors: <0.5% (rate limits reasonable)
- 5xx errors: <0.05% (server issues rare)

**Data consistency metrics:**
- Checksum validation: 100% of reads match database source of truth
- Optimistic lock conflicts (409): <0.5% of updates (normal for concurrent workloads)
- Transaction rollbacks: <0.1% (constraint violations rare)

**Pagination metrics:**
- Cursor invalidation: <0.1% of requests (rare)
- has_more accuracy: 100% (tested in integration tests)
- Duplicate rows in pagination: 0% (critical bug)

### 6.2 Monitoring Dashboards

**Real-time dashboard (updated every 1 min):**
```
┌────────────────────────────────────────────────────────────┐
│ v2 API Rollout Status                    2025-01-15 10:00 │
├────────────────────────────────────────────────────────────┤
│ Traffic: v2 5% | v1 95%                  [Canary Phase]    │
│                                                              │
│ Error Rate:    0.23% (target: <0.5%)     ✅ PASS           │
│ p95 Latency:   280ms (target: <400ms)    ✅ PASS           │
│ p99 Latency:   850ms (target: <1s)       ✅ PASS           │
│                                                              │
│ Data Consistency:                                            │
│ │ Checksum OK:    500k reads            ✅ PASS           │
│ │ 409 Conflicts:  12 updates (0.04%)    ✅ NORMAL          │
│ │ Rollbacks:      0 transactions        ✅ PASS           │
│                                                              │
│ Rate Limiting:                                               │
│ │ 429 Errors:    0.1% of traffic        ✅ REASONABLE      │
│ │ Redis Health:  3/3 nodes up           ✅ PASS           │
│ │ Fallback Used: 0 times                ✅ GOOD            │
│                                                              │
│ Last 24h Events: ✅ No incidents         ✅ Ready for Phase 2 │
└────────────────────────────────────────────────────────────┘
```

**Alerts (auto-escalate if triggered):**
- Error rate >1% for 5 min consecutive
- p95 latency >500ms for 10 min
- Data checksum mismatch (immediate alert)
- 409 conflict rate >5% (abnormal concurrency)
- Redis unavailable (check fallback status)

---

## 7. Rollback Procedures (Summary)

*See Section 2.3 for detailed procedures.*

**Quick reference:**

| Scenario | Trigger | Action | Duration |
|----------|---------|--------|----------|
| Immediate (0-5 min) | Error rate >5%, auth failure, crash | Set `v2_enabled: false` | 3-5 min |
| Graceful (30-60 min) | Performance issue, rate limit bug | Disable problematic feature flag | 30-60 min |
| Full rollback (2-4 hr) | Data corruption, transaction bug | Code rollback + redeploy | 2-4 hours |

---

## Appendix A: Configuration Examples

### Feature Flags (application.yaml)

```yaml
v2_enabled: true
v2_pagination_type: cursor      # or: offset
v2_optimistic_locking: true
v2_canary_users:
  - user-123                     # Beta testers
  - user-456
v2_regional_traffic:
  - US_WEST                      # Regional rollout
  - US_EAST

rate_limiting:
  enabled: true
  soft_limit: 100                # Warn after 100 req/min
  hard_limit: 150                # Block after 150 req/min
  fallback_enabled: true         # In-memory backup
  redis_timeout_ms: 500          # Fallback if Redis slow

pagination:
  default_type: cursor           # cursor or offset
  max_limit: 100
  cursor_ttl_seconds: 300        # Cursor valid for 5 min

database:
  isolation_level: READ_COMMITTED
  transaction_timeout_ms: 5000
```

### Monitoring Alert Rules

```yaml
alerts:
  - name: high_error_rate
    condition: error_rate > 0.05 AND duration > 5m
    severity: critical
    action: page_oncall

  - name: data_corruption
    condition: checksum_mismatch OR invalid_version_field
    severity: critical
    action: immediate_rollback

  - name: rate_limit_misconfigured
    condition: 429_error_rate > 0.01 AND duration > 10m
    severity: high
    action: page_oncall

  - name: latency_regression
    condition: p95_latency > 400ms AND duration > 10m
    severity: high
    action: notify_team
```

---

## Appendix B: Test Checklist by Phase

### Pre-Canary Checklist
- [ ] All 600 unit tests passing
- [ ] All 300 integration tests passing
- [ ] 50 E2E tests covering critical paths
- [ ] Code coverage: 90% overall, 95% new code
- [ ] Backward compatibility: 50 v1 tests pass
- [ ] Load test: 500 concurrent, p95 <300ms
- [ ] Security scan: no critical vulnerabilities
- [ ] Chaos test: Redis failure, in-memory fallback works
- [ ] Data migration: 0 data loss (if applicable)
- [ ] Stakeholder sign-off: tech lead, product, security

### Canary Results (24h)
- [ ] Error rate: <0.5% (v2 vs v1 baseline)
- [ ] Latency: p95 <400ms (acceptable for canary)
- [ ] Data consistency: 0 corruption incidents
- [ ] User feedback: no critical bugs
- [ ] Support ticket spike: none
- [ ] Rate limiting: 429 rate <0.5% of traffic

### Regional Phase Results (48h)
- [ ] Error rate: <0.3% (improving towards baseline)
- [ ] Latency: p95 <350ms (approaching target)
- [ ] Data consistency checks: pass every 1h
- [ ] Support volume: stable, no spike

### Full Rollout Results (ongoing)
- [ ] Error rate: <0.2% (matches or beats v1)
- [ ] Latency: p95 <300ms, p99 <1s
- [ ] SLA: 99.95% uptime maintained
- [ ] User adoption: monitoring v1 vs v2 traffic ratio

---

## Appendix C: Unique Insights Included

1. **From architecture:** Component diagram with middleware stack ordering (CORS → logging → security → rate limit), Redis cluster topology with 3-node replication, message queue (Kafka) for async events

2. **From risk:** Structured FMEA with explicit failure modes (e.g., "Redis cluster crashes; requests fall through (thundering herd)"), feature flag as operational control mechanism for sub-5-minute rollback without code deployment, cursor invalidation risk specific to pagination

3. **From testing:** Coverage dashboard mockup showing component-level breakdown by module, validation gates as risk controls blocking progression (code coverage gate prevents untested code), chaos engineering approach (corrupt data, kill Redis/DB) validating failure recovery beyond normal load testing

---

## Version History

| Date | Section | Change |
|------|---------|--------|
| 2025-01-15 | All | Initial merged plan synthesis from architecture, risk, testing variants |

