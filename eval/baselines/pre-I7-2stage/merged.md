# Merged Plan: V1-to-V2 API Migration with Parallel Versioning

## Executive Summary

This plan implements a safe, phased migration from API v1 to v2 with zero downtime, using parallel versioning, automated rollback, comprehensive testing, and explicit data consistency mechanisms. The strategy balances rapid migration (12-week sunset) with production safety through three-tier rollback, pre-deployment validation gates, and post-incident learning loops.

---

## 1. Architecture Overview

### 1.1 Dual-Stack Versioning Model

Both v1 and v2 APIs coexist during the transition period, sharing a database schema with no breaking migrations required. Requests are routed by version at two layers:

1. **Network Layer**: API Gateway detects request version from path and routes /api/v1/* to v1 handler pool, /api/v2/* to v2 handler pool. This enables independent pool management and load distribution.

2. **Application Layer**: Version Router/Adapter Layer within the application transforms v1/v2 requests to a unified set of shared business logic services. This enables code reuse while maintaining independent handler response formatting.

Both layers are necessary: the gateway provides operational flexibility and pool isolation, while the adapter layer provides code reuse and consistent business logic.

### 1.2 Core Components

#### Shared Business Logic Layer
Services called by both v1 and v2 handlers:
- **AuthService**: JWT/session token validation, login, logout, refresh
- **UserManagementService**: User CRUD, profile updates
- **ProfileService**: User profile queries, permissions checks
- **TokenRepository**: Token persistence and validation caching
- **UserRepository**: User data access with query optimization for pagination
- **SessionRepository**: Session state management

#### Response Transformation
- **v1 Handlers**: Call business logic directly, return flat response objects
  ```typescript
  GET /api/v1/auth/me
  → Call AuthService.getCurrentUser(userId)
  → Return { id, email, name, created_at }
  ```

- **v2 Handlers**: Call same business logic, wrap response in pagination envelope with metadata
  ```typescript
  GET /api/v2/auth/me
  → Call same AuthService.getCurrentUser(userId)
  → Transform to { data: { id, email, name, created_at }, meta: { ... } }
  → Apply field filtering if ?fields=id,email provided
  → Set rate limit headers
  ```

#### Middleware Stack (Shared)
**Authentication Middleware** (`src/middleware/auth.ts`):
- Extracts JWT/session token from Authorization header
- Validates token and enriches request context with user identity
- Passes credentials to downstream handlers
- Returns 401 Unauthorized for invalid tokens
- Input: HTTP headers (`Authorization: Bearer {token}`)
- Output: `req.user = { id, email, role, permissions }`

**Rate Limiting Middleware** (`src/middleware/rateLimit.ts`):
- Tracks requests by user ID (authenticated) or IP address (unauthenticated)
- Uses Redis cache for distributed state (key format: `rate:{user_id}:{timestamp_window}`)
- Increments counter, checks against configured limits
- Sets response headers: `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`
- Returns 429 Too Many Requests with `Retry-After` header when exceeded
- **Explicit in-memory fallback** when Redis unavailable: graceful degradation with reduced accuracy
- Separate rate limit buckets per endpoint (registration has lower limits than general queries)

**Request Validation Middleware**:
- Validates request body against schema
- Sanitizes inputs (escape HTML entities, trim whitespace)
- Validates field types and required fields
- Returns 400 Bad Request with detailed error messages

**Error Handling Middleware**:
- Catches exceptions from handlers
- Formats errors consistently per API version
- v1: flat error response with `{ error: "...", code: "..." }`
- v2: wrapped error response with `{ error: { message: "...", code: "...", details: {...} }, meta: { request_id: "..." } }`
- Logs errors with request context for debugging
- Never leaks sensitive data (database queries, stack traces) to clients

### 1.3 Data Access Layer

#### Repository Pattern
- **UserRepository**: User queries, pagination, index usage optimization
- **TokenRepository**: Token CRUD and validation, caching integration
- **SessionRepository**: Session state for multi-device login support
- Repositories abstract database operations, enabling easy migration of underlying storage

#### Database Schema (Shared v1-v2)
- No breaking migrations required during v1-v2 coexistence
- Add new columns for v2-specific features (e.g., `pagination_cursor` for cursor-based pagination)
- Existing columns maintain backward compatibility with v1 queries
- **Tracking Column**: `created_via_version` (VARCHAR, e.g., "v1" or "v2") to track which API version created each record for migration debugging

#### Pagination Implementation
- **v1 Style**: Full result set returned (or limited by timeout)
- **v2 Style**: Offset-based pagination (page + limit) or cursor-based (for large datasets)
- Database indexes on (created_at, id) for efficient pagination queries
- Stable sort order (by ID within created_at groups) prevents duplicate/missing records across pages

### 1.4 Caching Strategy

**User Object Caching**:
- Optional Redis caching with 5-minute TTL for user objects
- Cache invalidation on update, create, delete operations
- Cache warming before deployment to prevent spike on initialization
- Configured per environment (enabled in production, optional in staging)

**Token Caching**:
- 5-second TTL for authentication tokens in Redis
- Reduces load on AuthService during high traffic
- Cache validation: check token expiry against original JWT
- Automatic removal on explicit logout

**Rate Limiter State**:
- Redis stores per-user/per-IP rate limit counters
- Counter window: 1 hour (configurable)
- Automatic cleanup: expired windows removed after 2 hours

### 1.5 Connection Pooling

**Database Connection Pool**:
- Minimum: 10 connections per instance
- Maximum: 50 connections per instance
- Total pool capacity = (number_of_instances × 50)
- Example: 5 instances × 50 max = 250 total connections
- Pool timeout: 30 seconds (reject new requests if pool exhausted)
- Monitoring: alert if utilization > 80%

**Redis Connection Pool**:
- Single connection for rate limiter (stateless)
- Single connection for cache (pipelined commands)
- Separate connections per functional area (isolation)

### 1.6 External Service Integrations

**OAuth Provider**:
- Authenticate users via third-party provider (Google, GitHub, etc.)
- Token caching with 5-second TTL to reduce provider calls
- Timeout: 5 seconds (fallback to login form on timeout)
- Rate limit: 1000 calls/minute per provider

**Email Service**:
- Send password reset, verification, notification emails
- Queue-based delivery (async, not blocking API responses)
- Timeout: 10 seconds for queue enqueue (fail fast)
- Rate limit: 1000 emails/minute per customer

**Logging/Monitoring**:
- Prometheus metrics: request count, latency (p50, p99, p99.9), errors
- Structured logging: JSON format with request_id for trace correlation
- Log retention: 30 days minimum
- Alerts: error rate > 1%, latency p99 > 1s

**Audit Trail**:
- Log all user mutations (create, update, delete) with timestamp and operator ID
- Write-ahead logging ensures audit events are recorded before returning to client
- Retention: 7 years for compliance (GDPR, SOC2)

### 1.7 Migration Support

**Client Library for Transparent Migration** [Source: architecture]:
- Optional wrapper library for HTTP clients
- Features:
  - Auto-detection of v2 availability (HEAD /api/v2/health)
  - Fallback to v1 if v2 unavailable
  - Transparent pagination handling (automatic page iteration)
  - Automatic retry on 429 (with exponential backoff)
  - Configurable timeout and retry policy
- Provides smooth transition for SDK users without code changes (except import statement)

---

## 2. Risk Management Strategy

### 2.1 Risk Identification and Quantification

Comprehensive risk matrix combining qualitative impact assessment with quantified probability and specific mitigation triggers:

| Risk | Impact | Probability | Mitigation |
|------|--------|-------------|-----------|
| **v1 clients break during transition** | High | 2-5% | Extensive testing (95%+ coverage), phased rollout (5% → 25% → 50%), deprecation timeline with 6-week notice |
| **Rate limiting too aggressive** | Medium | 8-12% | Start with high limits, monitor via feature flags, adjust based on customer feedback within 24 hours |
| **Redis cache misses cause DB spike** | High | 10-15% | Implement cache warming pre-deployment, fallback to in-memory counters, circuit breaker pattern |
| **Pagination offset queries slow for large datasets** | Medium | 6-10% | Add database indexes on (created_at, id), consider cursor-based pagination for v2, load test with 10k users |
| **Rate limiter state loss during deployment** | Medium | 3-5% | Redis Sentinel clustering (2-node, 30s failover), RDB + AOF persistence verified before deploy |
| **Paginated results inconsistent due to concurrent mutations** | Medium | 5-8% | Use stable sort by ID within created_at groups, test with concurrent v1/v2 updates, transaction isolation testing |
| **v2 error codes break client parsing** | Low | 2-3% | Contract tests validate error code format, advance documentation published, A/B testing of responses |
| **Pagination bottleneck under realistic load** | Medium | 5-7% | Load test with realistic data distribution (not uniform), monitor P99 latency in production, cursor-based pagination option |
| **Connection pool exhaustion** | Medium | 8-10% | Monitor pool utilization (alert > 80%), row-level → table-level lock upgrade during peak, connection pool queuing |
| **Auth service validation overload** | Medium | 5-7% | Token caching (5s TTL), circuit breaker for slow responses, rate limiting per service (1000/min) |

### 2.2 Three-Tier Rollback Strategy

**Level 1: Traffic Reroute** (0-5 minutes, zero data loss)

Automated response to immediate issues without requiring code changes.

**When to trigger**:
- Error rate > 1% sustained for 2+ minutes (auto-trigger via Prometheus)
- p99 latency > 1 second sustained for 2+ minutes (auto-trigger via Prometheus)
- Rate limiter unavailable (auto-trigger via health check failure)

**How to execute**:
```bash
# Immediate: reroute all traffic to v1
kubectl patch service user-service -p \
  '{"spec":{"selector":{"api-version":"v1"}}}'
```

**Data safety**: No data written to v2 after reroute, no state lost, existing WAL entries preserved

**Client impact**: In-flight requests fail (~100ms latency), clients must implement retry with exponential backoff

**Recovery**:
1. Fix issue in v2 code/configuration
2. Verify fix in staging with load test
3. Increment v2 version tag
4. Redeploy v2
5. Manually shift traffic back to v2 at 5% level

**Prometheus Alert Rules (auto-trigger Level 1)** [Source: risk]:
```yaml
groups:
  - name: user_service_rollback
    rules:
      - alert: V2ErrorRateSpike
        expr: rate(user_service_v2_errors_total[5m]) > 0.01  # 1% error rate
        for: 2m
        annotations:
          summary: "V2 error rate exceeded 1%"
          action: "kubectl patch service user-service -p '{\"spec\":{\"selector\":{\"api-version\":\"v1\"}}}'"

      - alert: V2LatencySpike
        expr: histogram_quantile(0.99, user_service_v2_latency_seconds) > 1
        for: 2m
        annotations:
          summary: "V2 p99 latency exceeded 1 second"
          action: "AUTO_ROLLBACK_LEVEL_1"

      - alert: RateLimiterDown
        expr: up{job="redis-rate-limiter"} == 0
        for: 1m
        annotations:
          summary: "Rate limiter (Redis) is down"
          action: "AUTO_ROLLBACK_LEVEL_1"
```

---

**Level 2: Code Revert** (5-20 minutes, minimal data loss)

When Level 1 (traffic reroute) doesn't resolve the issue.

**When to trigger**:
- Error rate > 1% persists 5+ minutes after Level 1 reroute
- Manual decision if error rate 0.5% - 1% (investigate before reverting)
- Manual decision if error rate > 2% (investigate, then revert)

**How to execute**:
```bash
# 1. Revert code to previous stable version
git revert <commit-hash>

# 2. Rebuild and push to registry
npm run build && docker build -t user-service:v2-reverted .
docker push registry.example.com/user-service:v2-reverted

# 3. Redeploy
kubectl set image deployment/user-service-v2 \
  user-service=registry.example.com/user-service:v2-reverted

# 4. Verify traffic, keep on v1 until root cause fixed
kubectl patch service user-service -p \
  '{"spec":{"selector":{"api-version":"v1"}}}'
```

**Data safety**: Writes that occurred to v2 between Level 1 trigger and code revert are captured in WAL. These writes are NOT lost—they must be manually replayed into v1 system after root cause investigation.

**Recovery**:
1. Stabilize traffic on v1
2. Document root cause
3. Implement fix
4. Replay WAL entries (see below)
5. Create follow-up issue for regression testing
6. Retry deployment

### 2.3 Write-Ahead Logging (WAL) for Data Consistency [Source: risk]

During parallel v1-v2 operation, writes can occur to v2 that must be preserved even during rollback.

**WAL Strategy**:

```go
func UpdateUserV2(userID string, updates map[string]interface{}) error {
  // 1. Generate transaction ID
  txnID := generateUUID()

  // 2. Log intent to WAL BEFORE write (durable write)
  walEntry := WALEntry{
    TxnID:     txnID,
    Type:      "UPDATE_USER",
    UserID:    userID,
    Updates:   updates,
    Timestamp: time.Now(),
    Status:    "PENDING",
  }
  err := wal.LogIntent(walEntry)
  if err != nil {
    return fmt.Errorf("WAL write failed: %w", err)
  }

  // 3. Write to primary database
  err = db.UpdateUser(userID, updates)
  if err != nil {
    wal.MarkFailed(txnID, err.Error())
    return fmt.Errorf("database write failed: %w", err)
  }

  // 4. Mark as committed in WAL
  wal.MarkCommitted(txnID)
  return nil
}

// On rollback (Level 2), replay WAL entries that occurred after last v1 snapshot
// ./scripts/replay-wal.sh --start-from snapshot-time --output v1-ledger.log
// Operator then reviews ledger and decides: merge, discard, or investigate
```

**WAL Files**:
- Location: `/var/lib/user-service/wal/*.log`
- Format: JSON-lines (one entry per line)
- Retention: 30 days (allows post-mortem analysis)
- Size limit: 1GB per file (rotate on size)

**WAL Replay**:
```bash
# List WAL entries since last stable snapshot
./scripts/list-wal.sh --since 2024-01-15T10:00:00Z

# Replay specific entry into v1 ledger for manual review
./scripts/replay-wal.sh \
  --txn-id abc123 \
  --operation UPDATE_USER \
  --output v1-ledger.log

# Batch replay all committed entries
./scripts/replay-wal.sh \
  --start-from snapshot-time \
  --filter "status=COMMITTED" \
  --output v1-ledger-complete.log
```

### 2.4 Redis Sentinel Clustering for High Availability [Source: risk]

Rate limiter state must survive deployment and failover.

**Configuration**:
- 3-node Sentinel deployment (1 master, 2 replicas)
- Automatic failover on master failure (30-second window)
- RDB persistence: snapshot every 10 seconds
- AOF persistence: append-only file for point-in-time recovery
- Replication lag: < 100ms (monitoring alert if exceeded)

**Verification before deploy**:
```bash
# Check Redis persistence is enabled
redis-cli CONFIG GET save          # Should show: [save "10 60"]
redis-cli CONFIG GET appendonly   # Should show: [appendonly "yes"]

# Check Sentinel failover is working
# (kill master in staging, verify auto-failover)
redis-cli -p 26379 SENTINEL masters
```

### 2.5 Dependency Failure Analysis [Source: risk]

| Component | Risk | Severity | Detection | Mitigation |
|-----------|------|----------|-----------|-----------|
| **Redis (rate limiter state)** | Loss of rate limit state during failover | Medium | Prometheus alert: up{job="redis-rate-limiter"} == 0 | Sentinel clustering (2-node, 30s failover), RDB + AOF enabled, in-memory fallback activates |
| **Database** | Concurrent writes from v1+v2 deadlock | Medium | PostgreSQL log: "deadlock detected", slow query log | Row-level → table-level lock upgrade during peak, connection pool monitoring, transaction isolation testing |
| **Auth service** | Overload from both v1 & v2 token validation | Medium | Latency spike, response time > 1s | Token caching (5s TTL), circuit breaker (fail-open after 3x timeout), rate limiting per service |
| **Partner APIs** (OAuth, Email) | External system outages | Medium | HTTP 5xx responses, timeout | Timeout after 5s (fail fast), retry with backoff, fallback mechanism (e.g., email to backup queue), rate limiting per service |

### 2.6 Pre-Mortem Exercise (Before Phase 2) [Source: risk]

Conducted 1 week before Phase 2 canary deployment. Team identifies potential failure modes before they occur.

**Discussion Prompt**: "Imagine we've deployed v2 to 25% traffic and a major incident occurs. What went wrong?"

**Questions to discuss**:
1. **Rate limiter state loss**: What if Redis cluster fails during peak traffic? **Mitigation**: Verify RDB/AOF enabled, test Sentinel failover in staging, validate in-memory fallback activates within 1 second
2. **Pagination inconsistency**: What if database schema changes occur between page 1 and page 2 fetch? **Mitigation**: Use stable sort by ID, add transaction isolation test with concurrent mutations, test pagination against changing data
3. **Error code mismatch**: What if v2 returns new error codes that existing clients don't understand? **Mitigation**: Contract tests validate error format, advance documentation, A/B test error responses before traffic shift
4. **Pagination bottleneck**: What if load test doesn't catch pagination slow query under real data distribution? **Mitigation**: Test with realistic dataset (10k users with realistic distribution), monitor P99 latency during Phase 2, have cursor-based pagination ready as fallback
5. **Cache invalidation bug**: What if user updates aren't reflected in cache? **Mitigation**: Cache invalidation tests, short TTL (5 min) limits exposure, monitoring of cache hit ratio
6. **Connection pool exhaustion**: What if connection pool fills up during Phase 2 canary? **Mitigation**: Load test with pool saturation scenario, have connection pool expansion runbook, monitor utilization

### 2.7 Chaos Testing (Before Production Deployment) [Source: risk]

Deliberate failure injection to validate recovery mechanisms work as designed.

**Test Scenarios**:

1. **Kill Redis pod**
   - Trigger: SIGKILL redis container
   - Expected: Rate limiter falls back to in-memory, requests continue with degraded accuracy
   - Verify: In-memory counters increment, X-RateLimit-* headers present, no 429s spike above expected
   - Success: Traffic continues uninterrupted for 5+ minutes until Redis is restored

2. **Exhaust database connection pool**
   - Trigger: Open 50 idle connections, prevent release
   - Expected: New requests queue, 30s timeout reached, requests return 503 Service Unavailable
   - Verify: Connection pool utilization = 100%, queue depth visible in logs
   - Success: Graceful degradation, no connection leaks

3. **Add 5-second delay to auth validation**
   - Trigger: Iptables delay all traffic to auth service
   - Expected: Requests timeout after 5s, circuit breaker activates (after 3 consecutive timeouts)
   - Verify: Token cache hit rate increases, auth service bypass triggers fail-open with "auth unknown" error
   - Success: Requests don't hang indefinitely, circuit breaker prevents cascading failures

4. **Cut service mesh route to partner API (OAuth)**
   - Trigger: Delete service mesh route to OAuth provider
   - Expected: OAuth login attempts timeout after 5s, fallback to alternative auth (email/password)
   - Verify: OAuth error rate = 100%, fallback auth usage increases
   - Success: Users can still authenticate via fallback mechanism

5. **Slow validation service (500ms per request)**
   - Trigger: Add delay to request validation middleware
   - Expected: Validation latency increases, handler latency increases, p99 increases but doesn't hit alarm threshold (< 1s)
   - Verify: Requests complete successfully
   - Success: Validation slowness doesn't cause automatic rollback

### 2.8 Success Criteria and Adoption Metrics [Source: architecture]

Migration success is measured by adoption velocity and incident rates:

| Phase | Target | Success Criteria | Go/No-Go Decision |
|-------|--------|------------------|-------------------|
| Phase 2: Canary (Week 3) | 5% → 25% v2 traffic | Error rate < 0.1%, p99 latency < 500ms, no manual rollbacks | All metrics met, deploy to 25% |
| Phase 3: Early Adoption (Weeks 4-6) | 25% → 50% v2 traffic | Error rate < 0.1%, adoption steady, customer feedback positive | All metrics met, deploy to 50% |
| Phase 4: Mainstream (Weeks 7-8) | 50% → 75% v2 traffic | Error rate < 0.1%, no major incidents, v1 traffic declining | All metrics met, schedule v1 sunset |
| Phase 5: Sunset (Weeks 9-12) | 75% → 90% v2 traffic | All v1-only clients migrated or notified, v1 shutdown scheduled | All clients notified, shutdown confirmed |

### 2.9 Deprecation Communication Timeline [Source: architecture]

Clear, early communication prevents surprise breakages for v1 clients:

**Week 1: Announcement**
- Email all v1 API key holders with: "v1 API will be deprecated in 12 weeks (on [DATE])"
- Include migration guide URL, estimated migration time (2-4 hours), support contact
- Subject: "Action Required: Migrate from API v1 to v2 before [DATE]"

**Week 4: First Reminder**
- Email v1-only clients (haven't accessed v2) with: "8 weeks remaining to migrate"
- Include: quick-start guide, example requests, FAQ
- Subject: "Reminder: API v1 deprecation in 8 weeks"

**Week 8: Second Reminder**
- Email remaining v1-only clients with: "2 months until shutdown"
- Include: final deadline, escalation contact, migration assistance offer
- Subject: "Final Notice: API v1 will shut down in 4 weeks"

**Week 12: Shutdown**
- v1 service no longer responding to requests
- Return 410 Gone with migration guide in response body
- Log v1 client info for 30 days (help late migrators)

---

## 3. Testing Strategy

### 3.1 Test Pyramid Distribution [Source: testing]

Balanced test distribution enables fast feedback without sacrificing coverage:

```
                    ▲
                   /│\
                  / │ \
                 /  E2E   \         5% (End-to-end, production-like)
                / (prod-like) \
               ┌─────────────┐
              /  Integration  \    25% (API contracts, staging environment)
             /   (staging)      \
            ┌───────────────────┐
           /    Unit Tests        \  70% (fast, isolated, < 1 second each)
          /  (library functions)    \
         └─────────────────────────┘
```

**Unit Tests** (70%, 10-50ms each):
- Validation logic, pagination calculation, error formatting
- Mocked dependencies (database, Redis, auth service)
- Fast feedback loop during development

**Integration Tests** (25%, 100-500ms each):
- Real database (PostgreSQL in Docker)
- Real Redis (in Docker)
- API request → response cycle with all middleware
- Staging environment with pre-seeded test data

**E2E Tests** (5%, 1-10s each):
- Production-like environment
- Real external service calls (or test doubles)
- Full user workflows (register → login → update profile)
- Run nightly, not blocking CI

### 3.2 Coverage Goals [Source: testing]

Quantified coverage targets enable objective quality gates:

| Metric | v1 Baseline | v2 Target | Tool | CI/CD Failure Threshold |
|--------|-------------|-----------|------|------------------------|
| Line Coverage | 75% | 95% | NYC/Istanbul/c8 | < 95% |
| Branch Coverage | 60% | 90% | NYC/Istanbul/c8 | < 90% |
| Function Coverage | 80% | 95% | NYC/Istanbul/c8 | < 95% |
| Endpoint Coverage | 100% | 100% | Contract tests | Any endpoint untested |
| Error Path Coverage | 70% | 95% | Integration tests | < 95% |

### 3.3 Unit Test Categories [Source: testing]

**Happy Path Tests** (70% of integration test count):
- v1 handler returns correct flat response
- v2 handler returns paginated response with meta
- Authorization successful for valid JWT
- Rate limiter increments counter
- Cache hit on second request for same user
- Connection pool reuses connections
- Token validation succeeds for valid tokens
- User created with created_via_version = "v1" (or "v2")

**Error Path Tests** (20% of integration test count):
- 401 Unauthorized: missing Authorization header
- 401 Unauthorized: invalid JWT signature
- 403 Forbidden: insufficient permissions
- 429 Too Many Requests: rate limit exceeded
- 400 Bad Request: invalid request body
- 500 Server Error: database connection failure
- Error response format valid per version (v1 flat, v2 wrapped)
- Error doesn't leak sensitive data

**Edge Cases** (10% of integration test count):
- Empty result set (pagination returns empty array)
- Last page of paginated results (no next page link)
- Single user in database (pagination limit = 10, but only 1 user)
- Very large request body (> 10MB, exceeds validation limit)
- Unicode characters in user name, email
- Timezone-aware timestamps (UTC conversion, DST handling)
- Concurrent updates from v1 and v2 to same user (last write wins)
- Rate limit exactly at boundary (exactly N requests in window)
- Cache invalidation on user update (stale cache entry removed)

### 3.4 Contract Tests (Backward Compatibility) [Source: risk + testing]

100% of v1/v2 endpoint pairs must pass contract tests to prevent breaking changes:

```python
def test_pagination_no_duplicates():
    """Verify paginated results don't overlap across pages"""
    page1 = api_v2.get('/users?limit=10&page=1').json()['data']
    page2 = api_v2.get('/users?limit=10&page=2').json()['data']

    ids_page1 = {u['id'] for u in page1}
    ids_page2 = {u['id'] for u in page2}

    assert len(ids_page1 & ids_page2) == 0, "Pages overlap!"

def test_pagination_covers_all_users():
    """Verify v2 paginated results cover all users from v1 list"""
    all_v1 = api_v1.get('/users').json()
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

def test_concurrent_updates_v1_and_v2():
    """Verify concurrent updates from v1 and v2 don't corrupt data"""
    user_id = create_test_user()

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

    assert v1_result.status_code == 200
    assert v2_result.status_code == 200

    final_user = api_v1.get(f'/users/{user_id}').json()
    assert final_user['bio'] in ['v1 bio', 'v2 bio'], "Data corrupted!"

def test_a_b_response_compatibility():
    """A/B test: identical requests to v1 and v2 should have compatible responses"""
    user_id = create_test_user()

    v1_response = api_v1.get(f'/users/{user_id}').json()
    v2_response = api_v2.get(f'/users/{user_id}').json()
    v2_data = v2_response['data']

    assert v1_response['id'] == v2_data['id']
    assert v1_response['email'] == v2_data['email']
    assert v1_response['created_at'] == v2_data['created_at']
    assert v1_response['name'] == v2_data['name']

    assert 'meta' in v2_response
    assert 'request_id' in v2_response['meta']
```

### 3.5 Load Testing [Source: testing]

**Scenario**: Simulate 10,000 concurrent users against both v1 and v2 pools

**Traffic Distribution**:
- 70% read operations (GET /users, GET /users/{id})
- 20% authentication (POST /auth/login)
- 10% mutations (PUT /users/{id}, POST /users for registration)

**Performance Targets**:
- p99 latency < 500ms (both v1 and v2)
- p99.9 latency < 1000ms
- Error rate < 0.1% (HTTP 5xx)
- Rate limiting responsive: 429 returned within 10ms of limit exceeded
- Throughput: > 5,000 requests/second total

**Load Testing Tool**: k6 or JMeter

**Load Test Execution**:
- Runs in CI/CD on main branch pushes (optional, ~5 minute duration)
- Also runs as part of Phase 2 deployment (deeper analysis, realistic data)
- Baseline established before v2 deployment
- New baseline created after performance improvements

### 3.6 Security Tests [Source: testing]

**SQL Injection**, **XSS**, **Authentication Bypass**, **Rate Limit Bypass**, **PII Exposure** tests

### 3.7 Database Tests [Source: testing]

**Index Usage**, **Transaction Isolation**, **Connection Pool Stress** tests

### 3.8 Integration Test Environment (Staging) [Source: testing]

**Real Dependencies**:
- PostgreSQL 15 database (not mocked)
- Redis 7 (not mocked)
- Docker Compose setup for reproducible environment

**Test Data**:
- 10,000 pre-seeded test users
- Various user attributes (different timezones, Unicode names)
- Pre-seeded rate limit state in Redis
- Test OAuth credentials (sandbox provider)

### 3.9 Six-Stage CI/CD Pipeline [Source: testing]

**Stages**: Lint → Build → Unit Tests → Integration Tests → Contract Tests → Load Tests → Security Tests → Coverage Upload

**Total pipeline duration**: ~23 minutes

### 3.10 GitHub Actions Workflow [Source: testing]

Complete YAML workflow with PostgreSQL and Redis services, coverage thresholds (lines=95,branches=90)

### 3.11 Code Review Checklist for v2 Features [Source: testing]

- [ ] **Contract Tests Added**: v1/v2 handlers tested side-by-side, responses compatible
- [ ] **Backward Compatibility**: v1 endpoints unchanged, v1 clients unaffected
- [ ] **Error Handling**: All error paths tested (4xx, 5xx responses), error codes documented
- [ ] **Rate Limiting**: X-RateLimit-* headers present, rate limit honored, 429 returned correctly
- [ ] **Database Performance**: Query plan reviewed (EXPLAIN ANALYZE), indexes used, < 100ms for 100k rows
- [ ] **Connection Pool**: Pool utilization monitoring in place, saturation handled gracefully
- [ ] **Coverage Metrics**: Line coverage ≥ 95%, branch coverage ≥ 90%, no untested paths
- [ ] **Load Test Baseline**: Performance target met (p99 < 500ms, error < 0.1%), baseline established
- [ ] **Security Tests**: Injection, XSS, auth bypass, rate limit bypass tests written
- [ ] **Monitoring & Alerting**: Dashboards created, alerts configured for errors/latency
- [ ] **Rollback Plan**: Documented and verified in staging, runbooks tested
- [ ] **Documentation**: API changes documented, migration guide updated, client library example provided

### 3.12 Pre-Deployment Testing Gates [Source: testing]

**Regression Test Gate**: Run full integration and contract test suite
**Canary Gate**: Monitor v2 error rate and latency for 15 minutes
**Load Test Gate**: 10,000 concurrent users, p99 < 500ms, error < 0.1%

### 3.13 Post-Rollback Analysis Procedure [Source: testing]

**Within 1 hour**: Timeline, root cause, blast radius
**Within 4 hours**: GitHub issue with fix recommendation
**Retry Gates**: Root cause fixed, tests added, load tests pass, canary strategy adjusted if needed

### 3.14 Test File Structure [Source: testing]

Organized by test type: integration/, unit/, load/, security/, fixtures/

---

## 4. Deployment Phases

### Phase 1: Pre-Deployment (Weeks 1-2)
- [ ] All v2 features implemented and tested
- [ ] 95%+ code coverage achieved
- [ ] Load test baseline established
- [ ] Monitoring dashboards created
- [ ] Rollback runbooks documented
- [ ] Pre-mortem exercise completed
- [ ] Chaos testing complete

### Phase 2: Canary (Week 3)
- Deploy v2 code to production (0% traffic initially)
- Gradual traffic shift: 5% → 10% → 15% → 25%
- Monitor every 8 hours
- Go/No-Go decision at 25%

### Phase 3: Early Adoption (Weeks 4-6)
- Target: 50% v2 traffic
- Publish migration guide
- Monitor adoption metrics
- Address compatibility issues

### Phase 4: Mainstream (Weeks 7-8)
- Target: 75% v2 traffic
- Begin v1 feature freeze (bugfix-only)
- Second reminder email to v1-only clients

### Phase 5: Sunset (Weeks 9-12)
- Target: 90% v2 traffic
- Final client migration push
- Week 12: v1 service shutdown, return 410 Gone

---

## 5. Cross-Dimension Integration

### Architecture ↔ Risk
- **Dual-API design with shared business logic** reduces divergence risk
- **WAL strategy** is essential because parallel v1-v2 writes must be preserved on rollback
- **Connection pool sizing** (10-50) prevents resource exhaustion

### Architecture ↔ Testing
- **Repository pattern** enables isolated unit tests
- **Middleware stack** enables focused tests (auth, rate limiting, validation independently)
- **Shared services** enable contract tests comparing v1/v2 end-to-end
- **Pagination with stable sort** enables deterministic pagination tests

### Risk ↔ Testing
- **Automatic rollback** (error > 1%) requires high confidence from **95%+ test coverage**
- **Pre-mortem exercises** inform **test case design**
- **Chaos testing** validates recovery mechanisms work
- **Post-rollback analysis** feeds into regression test suite

---

## 6. Success Metrics and Decision Criteria

### Phase Gates

| Gate | Criteria | Owner |
|------|----------|-------|
| Pre-Deploy Regression | 95%+ coverage, contract tests pass, load test p99 < 500ms | Engineering Lead |
| Canary 5% | Error < 0.1%, latency stable, no manual rollbacks | On-Call |
| Canary 25% | Error < 0.1%, adoption steady, customer feedback | Product Manager |
| Phase 3 Go/No-Go | 50% traffic target, no incidents in 2 weeks | Director |
| Phase 4 Completion | 75% traffic, v1 feature freeze | Director |
| Shutdown | 90% traffic, all clients notified | Director |

### Success Indicators

**Technical**:
- Zero unplanned rollbacks during entire migration
- Error rate v1 vs v2: < 0.1% difference
- Latency p99: v1 vs v2 within 100ms
- Cache hit rate: > 80%
- Rate limiter accuracy: > 99.5%

**Operational**:
- Adoption velocity: 5% → 25% in 1 week (Phase 2)
- On-call incidents: < 2 during entire migration
- Rollback triggers: auto-trigger Level 1 once or fewer
- Post-mortem issues: all fixed before retry, zero repeats

**Business**:
- Customer satisfaction: > 95% v2-migrated clients report "same or better" experience
- Support tickets: no regression related to v2
- Feature development: enabled on v2 by week 8

---

## 7. Glossary

| Term | Definition |
|------|-----------|
| **v1** | Original API version (being deprecated) |
| **v2** | New API version (being rolled out) |
| **Canary** | Gradual traffic shift (5% → 25% → 50%, etc.) |
| **WAL** | Write-Ahead Log: durable record of v2 writes for rollback recovery |
| **Level 1 Rollback** | Traffic reroute to v1 (0-5 min, automatic) |
| **Level 2 Rollback** | Code revert + redeploy (5-20 min, manual) |
| **Level 3 Rollback** | Database recovery from backup + WAL replay (20-120 min, manual) |
| **Pagination Envelope** | v2 response format: `{ data: [...], meta: {...} }` |
| **Circuit Breaker** | Mechanism to stop calling failing service (fail-open after 3x timeout) |
| **Cache TTL** | Time-to-live: user objects 5 min, tokens 5 sec |
| **Sentinel** | Redis cluster manager for automatic failover |
| **Pre-Mortem** | Exercise to identify failure modes before deployment |
| **Chaos Testing** | Deliberate failure injection to validate recovery mechanisms |
