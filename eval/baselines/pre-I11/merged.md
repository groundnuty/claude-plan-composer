# Merged Plan: REST API v1→v2 Migration for User Management Service

**Timeline**: 3 months (13 weeks) | **Risk Level**: Medium | **Key Success Factor**: Zero-downtime transition with comprehensive validation gates at each phase

---

## Executive Summary

This plan outlines a systematic, low-risk migration of a user management service from REST API v1 to v2 over a 3-month transition period. The v2 API introduces pagination, rate limiting, and improved error handling while maintaining **100% backward compatibility** through a dual-version API gateway pattern.

**Critical Success Factors:**
1. Comprehensive testing with 94%+ coverage and 7 validation gates tied to phases
2. Detailed failure mode analysis with specific monitoring-driven rollback triggers
3. Clear component responsibilities and data flows for implementation
4. Parallel operation of v1 and v2 for full 13 weeks
5. Proactive customer communication and migration support

**Budget**: 3 engineers × 3 months + 1 DevOps full-time + 0.5 PM
**Expected Outcome**: Zero-downtime migration with 99.9% success rate and <1 critical incident

---

## 1. Architecture & Design

### 1.1 Dual-Version API Gateway Pattern

The API server runs both v1 and v2 handlers simultaneously, with a router detecting the requested version and dispatching accordingly.

**Version Detection Hierarchy** (in priority order):
1. Query parameter: `?api-version=v2`
2. Accept header: `Accept: application/vnd.api+json;version=2`
3. Custom header: `X-API-Version: v2`
4. URL path: `/api/v2/` prefix (observable fallback)
5. Client profile metadata: stored version preference
6. **Default**: v1 (backward compatibility guarantee)

**Rationale**: Header detection provides flexibility for clients without version info; URL path serves as observable backup and monitoring key. Accept header matches REST standards; query parameter simplifies testing.

### 1.2 System Architecture - Component Model

```
┌─────────────────────────────────────────────────────────────┐
│                      CLIENT APPLICATIONS                     │
│  (Web, Mobile, Third-party integrations)                     │
└──────────────────────┬──────────────────────────────────────┘
                       │
        ┌──────────────┴──────────────┐
        │                             │
┌───────▼──────────────┐  ┌──────────▼────────────┐
│  API GATEWAY/ROUTER  │  │ DEPRECATION MIDDLEWARE│
│  (Version Detection) │  │ (v1 → v2 warnings)    │
└───────┬──────────────┘  └──────────┬────────────┘
        │                            │
   ┌────┴────────────────────────────┘
   │
   ├────────────────────┬─────────────────────┐
   │                    │                     │
┌──▼────────────┐  ┌───▼────────────┐  ┌────▼──────────┐
│  V1 ADAPTER   │  │  V2 HANDLER    │  │  SHARED LAYER │
│  (Legacy API) │  │  (New Features)│  │  (Core Logic) │
└──┬────────────┘  └───┬────────────┘  └────┬──────────┘
   │                   │                    │
   ├───────────────────┼────────────────────┤
   │
   ├─────────────────────┬──────────────────────┐
   │                     │                      │
┌──▼──────────────┐ ┌───▼───────────────┐ ┌──▼──────────────┐
│ PAGINATION MGR  │ │ RATE LIMIT CACHE  │ │  ERROR FORMAT   │
│ (Cursor/Offset) │ │ (Redis Token      │ │  TRANSFORMER    │
│                 │ │  Bucket)          │ │                 │
└──┬──────────────┘ └───┬───────────────┘ └──┬──────────────┘
   │                    │                     │
   ├────────────────────┼─────────────────────┤
   │
┌──▼────────────────────┐     ┌───────────────▼──┐
│  AUTHENTICATION LAYER │     │  AUDIT LOGGING   │
│  (JWT + Session Mgr)  │     │  (Structured)    │
└──┬────────────────────┘     └───┬──────────────┘
   │                              │
   ├──────────────┬───────────────┤
   │              │               │
┌──▼──┐    ┌──────▼──────┐   ┌───▼──────────────┐
│ DB  │    │ Cache/Redis │   │ External Services│
│(PG) │    │             │   │ (Email, Events)  │
└─────┘    └─────────────┘   └──────────────────┘
```

### 1.3 Component Responsibilities

| Component | Responsibility | Key Functions |
|-----------|---|---|
| **API Gateway** | Route requests to v1 or v2 handlers | Version detection, request logging, request ID generation |
| **V1 Adapter** | Legacy compatibility layer | Accept v1 format, transform to shared logic, return v1 format, add deprecation headers |
| **V2 Handler** | Modern API implementation | Enforce v2 schemas, apply pagination, rate limiting, structured errors |
| **Shared Core Logic** | Business logic independent of version | User service, auth service, authorization rules, data transformation |
| **Pagination Manager** | Implement pagination strategies | Cursor encoding/decoding, offset calculation, hasNextPage detection |
| **Rate Limiting Cache** | Track and enforce rate limits | Token bucket in Redis, per-client tracking, header generation |
| **Error Transformer** | Convert exceptions to structured responses | HTTP status mapping, error codes, field-level details, no stack trace exposure |
| **Authentication Layer** | JWT and session management | Token validation, refresh, session store, multi-factor auth hooks |
| **Audit Logging** | Structured event logging | User actions, API access, rate limit events, compliance trail |

### 1.4 Dual-Write Pattern (Months 1-2)

**All write operations during transition validate against both v1 and v2 schemas** to ensure compatibility:

```typescript
async updateUserProfile(userId, updates) {
  // Validate against both schemas
  const v1Result = await v1Schema.validate(updates)
  const v2Result = await v2Schema.validate(updates)

  // Verify compatibility before write
  if (!isBackwardCompatible(v1Result, v2Result)) {
    throw new CompatibilityError('v2 updates not compatible with v1')
  }

  // Single write to database (both versions read same data)
  const dbResult = await db.users.update(userId, updates)

  // Log divergence for analysis
  if (!equals(v1Result.transformed, v2Result.transformed)) {
    logger.warn('dual-write-divergence', {
      userId,
      v1: v1Result,
      v2: v2Result
    })
  }

  // Return v1 format during transition (v1 still primary)
  return formatResponse(dbResult, 'v1')
}
```

**Key insight**: Only one database write. Both schemas validated beforehand. Single source of truth prevents data corruption.

### 1.5 Error Response Format

**V1 Error** (unchanged):
```json
{
  "error": "Invalid email format",
  "status": 400
}
```

**V2 Error** (new structured format):
```json
{
  "error": {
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
}
```

**Standard Error Codes**:
- `VALIDATION_ERROR` (400) — schema violations with field details
- `AUTHENTICATION_FAILED` (401) — invalid token or credentials
- `FORBIDDEN` (403) — insufficient permissions
- `NOT_FOUND` (404) — resource missing
- `CONFLICT` (409) — duplicate email, etc.
- `RATE_LIMITED` (429) — quota exceeded with Retry-After header
- `INTERNAL_ERROR` (500) — server error with unique request ID

### 1.6 Rate Limiting Design

**Algorithm**: Token bucket (distributed via Redis, atomically safe)

**Limits** (per endpoint):

| Endpoint | Public Limit | Authenticated Limit | Window |
|----------|---|---|---|
| `POST /register` | 5/hour/IP | N/A | per IP |
| `POST /login` | 10/15min/IP | N/A | per IP |
| `GET /users` | N/A | 100/min/key | per API key |
| `PUT /users/{id}` | N/A | 100/min/key | per API key |
| `DELETE /users/{id}` | N/A | 50/min/key | per API key |

**Shared bucket across v1 and v2**: User quota is keyed by client ID (not version), preventing abuse via version switching.

**Response Headers**:
```
X-RateLimit-Limit: 100
X-RateLimit-Remaining: 87
X-RateLimit-Reset: 1679392800
Retry-After: 45 (only on 429)
```

### 1.7 High-Availability Deployment

```
┌─────────────────────────────────────────────────────┐
│      Load Balancer (ALB)                            │
│  (Route by Host/Path, health check per version)     │
└────┬───────────────────────────────────┬────────────┘
     │                                   │
┌────▼───────────────┐    ┌─────────────▼──────────────┐
│   API Service      │    │   API Service              │
│   Instance 1       │    │   Instance 2               │
│                    │    │                            │
│ ┌────────────────┐ │    │ ┌──────────────────┐      │
│ │ API Gateway    │ │    │ │ API Gateway      │      │
│ │ (v1 or v2)     │ │    │ │ (v1 or v2)       │      │
│ └────┬───────────┘ │    │ └────┬─────────────┘      │
│      │             │    │      │                    │
│ ┌────▼───────────┐ │    │ ┌────▼──────────────┐     │
│ │ Shared Logic   │ │    │ │ Shared Logic      │     │
│ │ (Core Service) │ │    │ │ (Core Service)    │     │
│ └────┬───────────┘ │    │ └────┬──────────────┘     │
│      │             │    │      │                    │
│ ┌────▼───────────┐ │    │ ┌────▼──────────────┐     │
│ │ DB Conn Pool   │ │    │ │ DB Conn Pool      │     │
│ └────────────────┘ │    │ └────────────────────┘     │
└─────────┬──────────┘    └─────────┬──────────────────┘
          │                         │
          └───────────┬─────────────┘
                      │
         ┌────────────▼──────────────┐
         │ PostgreSQL Primary         │
         │ (multi-AZ replication)     │
         └────────────────────────────┘

Shared Infrastructure:
  - Redis Cluster (rate limiting, sessions, cache)
  - CloudWatch / ELK (logging and aggregation)
  - APM (DataDog/New Relic for distributed tracing)
```

### 1.8 Data Flows

#### Flow 1: User Registration (v2 with all features)

```
CLIENT REQUEST (POST /api/v2/users/register)
  ↓
API GATEWAY (detects v2 from Accept header)
  ↓
V2 HANDLER
  ├─ RATE LIMIT CHECK
  │  ├─ Lookup: redis.get('ip:{ip}:requests')
  │  └─ If exceeded: return 429 with Retry-After
  │
  ├─ REQUEST VALIDATION
  │  ├─ Email format, password strength, required fields
  │  └─ If invalid: return 400 with field errors
  │
  ├─ SHARED CORE LOGIC: User Registration Service
  │  ├─ Check email uniqueness (database query)
  │  ├─ Hash password (bcrypt)
  │  ├─ Create user record (single db.write)
  │  ├─ Generate JWT token
  │  └─ Issue session
  │
  ├─ AUDIT LOGGING
  │  ├─ Event: USER_REGISTERED
  │  ├─ Metadata: email, ip, timestamp, requestId
  │  └─ Destination: structured log (ELK/CloudWatch)
  │
  └─ V2 RESPONSE FORMATTER
     ├─ Add response headers (api-version, request-id, rate-limit-*)
     └─ Return: { data: { userId, email, createdAt }, meta: { requestId, timestamp, apiVersion } }
```

#### Flow 2: List Users with Pagination (v2)

```
CLIENT REQUEST (GET /api/v2/users?page=2&pageSize=20&sort=createdAt:desc)
  ↓
API GATEWAY (Route to V2 HANDLER)
  ↓
AUTHENTICATION MIDDLEWARE
  ├─ Validate JWT token signature, expiration, claims
  └─ If invalid: return 401
  ↓
RATE LIMIT CHECK
  ├─ redis.get('user:{userId}:requests')
  └─ If exceeded: return 429
  ↓
PAGINATION MANAGER
  ├─ Parse query: page=2, pageSize=20, sort=createdAt:desc
  ├─ Calculate OFFSET: (2-1) * 20 = 20
  ├─ Build SQL: SELECT * FROM users ORDER BY createdAt DESC LIMIT 21 OFFSET 20
  └─ Execute (fetch 21 to detect hasNextPage)
  ↓
DATABASE QUERY
  └─ Return 21 records (remove extra before responding)
  ↓
PAGINATION RESPONSE BUILD
  ├─ Remove extra record (if 21 returned, hasNextPage=true)
  ├─ Generate cursor for next page
  └─ Return metadata: { page, pageSize, totalCount, hasNextPage, nextCursor, data }
  ↓
AUDIT LOGGING
  └─ Event: API_LIST_USERS with filters, page, requestId (no user data logged)
  ↓
V2 RESPONSE FORMATTER
  ├─ Add rate limit headers
  ├─ Add X-Request-ID and API-Version headers
  └─ Return structured response
```

#### Flow 3: Legacy v1 Client Request (backward compatibility)

```
CLIENT REQUEST (GET /api/users) [old v1 client, no version specified]
  ↓
API GATEWAY
  ├─ Detects v1 (no version specified, defaults to v1)
  └─ Routes to V1 ADAPTER
  ↓
V1 ADAPTER
  ├─ Accepts v1 request format
  ├─ Transforms to shared logic internal format
  └─ Calls shared core logic (same code as v2)
  ↓
DEPRECATION MIDDLEWARE
  ├─ Log: "v1 API used by client"
  ├─ Add headers: Deprecation: true
  ├─ Add header: Sunset: 2026-12-31T00:00:00Z
  └─ Add body warning in response
  ↓
RATE LIMIT CHECK
  └─ Uses same Redis bucket (shared quota)
  ↓
SHARED CORE LOGIC (User listing service, no pagination logic)
  ↓
V1 RESPONSE FORMATTER
  ├─ Do NOT include pagination fields
  ├─ Return simple array: { users: [...] }
  ├─ Include deprecation headers
  └─ Compatibility: responses look identical to v1
```

---

## 2. Risk Management & Failure Modes

### 2.1 Critical Failure Modes

| FM # | Failure Mode | Scenario | Impact | Probability | Mitigation | Cost |
|------|---|---|---|---|---|---|
| **FM1** | Schema Incompatibility | v2 validation rejects valid v1 data (e.g., email spaces) | Critical | 40% | Pre-migration audit all users vs v2 schema; implement backward-compatible validators | 2-3d |
| **FM2** | Rate Limiter Bypass | Attacker/load test hammers v1 to bypass v2 limits | High | 15% | Shared rate limiter token bucket across both versions, keyed by client ID not endpoint | 2d |
| **FM3** | Pagination Cursor Tampering | Attacker crafts invalid cursors; decoder crashes | Medium | 10% | Encrypt cursors with AES-GCM + HMAC verification; strict validation; 7-day expiry | 3d |
| **FM4** | Token Format Mismatch | v2 issues new JWT; v1 code rejects tokens | Critical | 5% | **Do not change token format.** Maintain JWT structure across both versions. Coordinate with mobile/web teams on future changes (3-week lead) | 0d |
| **FM5** | Dual-Write Race Condition | Write passes v2 but fails v1 validation; data corrupted | Critical | 5% | Pre-validate both schemas before database write; single db.write; transaction rollback; post-write integrity check | 2d |
| **FM6** | Cache Staleness | JWT cache holds v1 format; v2 reads stale data | High | 35% | Maintain same JWT claim structure; cache invalidation on login (always fresh); TTL 1h; monitor hit/miss ratio | 1d |
| **FM7** | Deployment Ordering | v2 code deployed before database migrations | Critical | 10% | **Ship database changes 2 weeks before code.** Verify rollback works. Feature flag tied to database state check. | 1d |
| **FM8** | Client SDK Breaking Change | v2 SDK has bug; all clients fail simultaneously | Critical | 20% | SDK versioning independent from API version. SDK v2.0 supports both API v1 and v2. Beta period 2-4 weeks before GA. | 3d |

**Total Mitigation Cost**: ~22 engineering days (primary engineering effort)

### 2.2 Risk Mitigation Strategies

**FM1: Schema Incompatibility**
- Week 1: Automated data quality audit (extract all existing users, validate against v2 schema)
- Week 2: Design lenient v2 validators that accept both strict + legacy formats
- Pre-deployment: Run validation against production snapshot

**FM2: Rate Limiter Bypass**
- Implementation: Redis key = `ratelimit:{client_id}` (not endpoint version)
- Grace period: Day 1-7, set limits to 10x production average (slow ramp)
- Monitoring: Alert on per-endpoint traffic deviation (v1 spike = early warning)

**FM3: Pagination Cursor Tampering**
- Cursor structure: Encrypt(JSON.stringify({offset, userId, timestamp})) + HMAC
- Validation: Decrypt, verify HMAC, check timestamp (reject if >7 days), verify userId matches request
- Fuzz testing: Month 0-1, test with garbage/binary inputs

**FM4: Token Format Mismatch**
- **Action**: No change to JWT structure. Both v1 and v2 use identical tokens.
- If future token change needed: Implement parallel token validators until deprecation period ends
- Coordinate: Email to mobile/web teams 3 weeks before any token change

**FM5: Dual-Write Race Condition**
- Pre-validate v1Schema and v2Schema before ANY database operation
- Use database transactions: if any validation fails, entire write rolls back
- Post-write integrity: Fetch record, re-validate against both schemas
- Test: Concurrent write tests with transaction rollback scenarios

**FM6: Cache Staleness**
- **Key insight**: Don't add new claims to v2 JWT. Maintain same structure.
- Cache invalidation: Always issue fresh token on login (don't rely on stale cache)
- Cache TTL: 1 hour (forces refresh before stale data impacts long-term sessions)
- Monitoring: Track cache hit/miss ratio per version; alert if deviation

**FM7: Deployment Ordering**
- **Mandatory procedure**:
  1. Run database migration on staging, verify rollback works
  2. Deployment window: off-peak (2 AM UTC, Tuesday/Thursday)
  3. Canary: 5% of servers with v2 code ONLY AFTER database is stable
  4. Smoke tests: Hit both /api/v1 and /api/v2 before opening to clients
- Feature flag gated by database state: `const v2Enabled = await db.schema.hasColumn('users', 'api_version')`

**FM8: SDK Breaking Change**
- Release plan: SDK v1.5 and SDK v2.0 coexist
- Both support both API v1 and v2
- Beta period: 2-4 weeks SDK v2 beta → production (decoupled from API rollout)
- Backward compatibility: Old code can use v1.5 while new code uses v2.0 simultaneously

### 2.3 Rollback Strategy

#### Immediate Rollback (< 1 minute)

**Automatic Rollback Triggers**:
1. v2 error rate > 1% for 2+ consecutive minutes
2. v2 authentication latency p99 > 500ms for 3+ minutes
3. v2 database query failure rate > 0.5%
4. Manual override: Ops dashboard "Kill v2" button

**Step-by-Step Rollback Procedure**:

```bash
# Step 1: Disable v2 feature flag (immediate effect)
redis-cli HSET api:features:v2 enabled 0

# Step 2: Load balancer health check routes in-flight v2 requests to v1
# (/api/v2/health endpoint returns 503 if flag=0)
# Clients get immediate 503 on new requests; in-flight requests finish

# Step 3: Wait for graceful shutdown (30 sec timeout)
kill -TERM <v2_server_pid>

# Step 4: Verify rollback
curl -s http://localhost:8080/api/v2/health  # expect 503

# Step 5: Alert team
alert_team('V2 rollback triggered', severity='P1', auto_incident=true)

# Step 6: Post-incident analysis (within 24 hours)
# Decision: bug fix + redeploy vs. extend transition vs. permanent rollback
```

**Recovery Procedure** (after root cause identified):
1. **Bug in v2 code**: Fix, deploy to staging, run full integration tests, redeploy v2
2. **Data incompatibility**: Run data cleanup migration, wait 1 hour for consistency, re-enable
3. **Load issue**: Increase v2 capacity, adjust rate limiting, restart v2
4. **Third-party dependency**: Wait for external fix or extend rollback period

#### Rollback Testing

**Monthly rollback drills** (in staging):
```bash
1. Deploy v2 code
2. Route 50% traffic to v2
3. Trigger automatic rollback conditions
4. Measure: time to rollback, v1 recovery, data consistency
5. Repeat with different scenarios
```

**Expected rollback time**: < 60 seconds (target SLA: 30 seconds)

### 2.4 Rollback Decision Tree

```
┌─ Production Metric Alert
│
├─ Error Rate > 1% for 2 min?
│  ├─ YES → IMMEDIATE ROLLBACK (Step 1-6 above)
│  └─ NO → continue
│
├─ Auth Latency p99 > 500ms for 3 min?
│  ├─ YES → IMMEDIATE ROLLBACK
│  └─ NO → continue
│
├─ DB Connection Pool > 80%?
│  ├─ YES → CHECK: is load test running?
│  │  ├─ YES (load test) → increase pool, don't rollback
│  │  └─ NO → IMMEDIATE ROLLBACK
│  └─ NO → continue
│
├─ Customer complaints (> 5 in 30 min)?
│  ├─ YES → PAGE ON-CALL, assess situation (manual decision)
│  └─ NO → continue
│
└─ All metrics green → Continue monitoring, no rollback needed
```

---

## 3. Testing Strategy

### 3.1 Test Pyramid & Coverage

```
     /\
    /  \  E2E Tests (10%) — 50 tests, critical user journeys
   /----\
  /      \  Integration Tests (25%) — 125 tests, database/external services
 /--------\
/          \ Unit Tests (65%) — 325 tests, handlers/validators/pagination/auth
```

**Total Target**: 500+ tests
**Coverage Target**: 94%+ overall (92-98% by module)
**Definition**: Statements, branches, functions, lines

### 3.2 Coverage Targets by Module

| Module | Unit | Integration | E2E | Total | Gate |
|--------|------|-------------|-----|-------|------|
| Handlers | 95% | 100% | 80% | 95%+ | ✓ Must pass |
| Validators | 98% | - | - | 98% | ✓ Must pass |
| Rate Limiting | 93% | 95% | 90% | 93%+ | ✓ Must pass |
| Pagination | 95% | 95% | 100% | 95%+ | ✓ Must pass |
| Auth/JWT | 92% | 95% | 80% | 92%+ | ✓ Must pass |
| Database | 90% | 98% | 100% | 95%+ | ✓ Must pass |
| Error Handling | 96% | 98% | 90% | 96%+ | ✓ Must pass |
| **TOTAL** | **94%** | **96%** | **89%** | **94%+** | **✓ CI Gate** |

### 3.3 Unit Tests (325 tests, 95%+ coverage)

**Endpoint Handler Tests**
```typescript
describe('POST /api/v2/users/register', () => {
  describe('Valid Input', () => {
    test('should register user and return 201')
    test('should hash password before storing')
    test('should send verification email')
    test('should assign unique user_id')
  })

  describe('Input Validation', () => {
    test('should reject missing email')
    test('should reject invalid email format')
    test('should reject weak passwords')
    test('should reject duplicate emails')
    test('should reject whitespace-only fields')
  })

  describe('Rate Limiting', () => {
    test('should allow 5 reqs/hour per IP')
    test('should return 429 on 6th request')
    test('should reset limit after window expires')
  })

  describe('Error Handling', () => {
    test('should return 400 with validation error details')
    test('should return 409 when email exists')
    test('should return 500 with request_id on server error')
    test('should not expose internal error messages')
  })

  describe('Edge Cases', () => {
    test('should handle concurrent registrations (same email)')
    test('should handle database connection timeout')
    test('should handle email service failure')
  })
})
```

**Pagination Tests**
```typescript
describe('Cursor-Based Pagination', () => {
  test('should encode cursor correctly')
  test('should decode cursor without tampering')
  test('should generate next_cursor only if more results exist')
  test('should handle empty result sets')
  test('should maintain consistent sort order')
  test('should handle max limit boundary (100)')
  test('should apply default limit (20)')
  test('should reject invalid cursor (malformed)')
  test('should reject invalid cursor (from different query)')
})
```

**Rate Limiter Tests**
```typescript
describe('Token Bucket Rate Limiter', () => {
  test('should initialize with full bucket')
  test('should consume tokens correctly')
  test('should return remaining and reset time')
  test('should handle multiple clients independently')
  test('should refill tokens at correct rate')
  test('should handle Redis connection failure gracefully')
  test('should perform distributed operation atomically')
  test('should handle clock skew (system time changes)')
})
```

### 3.4 Integration Tests (125 tests)

**End-to-End Flow Tests**
```typescript
describe('User Registration + Auth Flow', () => {
  test('register → email verification → login → access profile')
  test('should fail login before email verification')
  test('should update profile after login')
  test('should enforce rate limits across calls')
  test('should maintain session state correctly')
})

describe('Rate Limiting Across Endpoints', () => {
  test('register rate limit separate from login rate limit')
  test('rate limit per IP for unauthenticated calls')
  test('rate limit per API key for authenticated calls')
})

describe('Pagination with Database', () => {
  test('should retrieve page 1 with 20 items')
  test('should maintain order across pages')
  test('should handle deleted users (soft delete)')
  test('should handle concurrent pagination requests')
})

describe('Database Integrity', () => {
  test('should store hashed password (never plaintext)')
  test('should enforce unique email constraint')
  test('should create audit trail entry')
  test('should rollback all changes on error')
  test('should not leave partial data on failure')
})
```

### 3.5 Backward Compatibility Tests (Critical)

```typescript
describe('V1 API Backward Compatibility', () => {
  describe('POST /api/v1/users (register)', () => {
    test('should still work exactly as before')
    test('should return v1 error format (no code field)')
    test('should not apply v2-only features')
  })

  describe('POST /api/v1/auth/login', () => {
    test('should work with v1 response format')
    test('should not include v2 pagination metadata')
  })

  describe('GET /api/v1/users/{id}/profile', () => {
    test('should return v1 format (no pagination)')
  })

  describe('Mixed v1 + v2 Usage', () => {
    test('user registered via v1 can login via v2')
    test('user password changed via v1 works in v2')
    test('v1 and v2 share same database')
    test('rate limit applies regardless of version used')
  })

  describe('Data Consistency', () => {
    test('fetch same user via v1 and v2 → identical fields')
    test('update via v1, read via v2 → changes reflected')
    test('pagination cursor from v2 works in subsequent v2 call')
  })
})
```

### 3.6 E2E Tests (50 tests, staging environment)

```typescript
describe('E2E: New User Registration', () => {
  test('complete registration → email verification → first login → profile view')
  // Uses real database + services
  // Validates complete request → response cycle
  // Checks side effects (database, email, logs)
})

describe('E2E: Existing User Login + Pagination', () => {
  test('login → view users list (pagination) → update profile')
  // Tests cursor pagination with real data
  // Validates response headers (X-Total-Count, etc.)
})

describe('E2E: Rate Limiting Enforcement', () => {
  test('hit rate limit → get 429 → wait → retry succeeds')
  // Real rate limiter state
  // Validates Redis interaction
})

describe('E2E: Cross-Version Transactions', () => {
  test('register via v1 API, update via v2 API, verify both see same data')
  test('authenticate v1, access v2 protected endpoint, verify access')
})
```

### 3.7 Load Testing (k6)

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
  // 70% reads, 30% writes
  const rand = Math.random()

  if (rand < 0.7) {
    const res = http.get('http://staging-api/api/v2/users/123')
    check(res, {
      'status is 200': (r) => r.status === 200,
      'latency < 500ms': (r) => r.timings.duration < 500,
    })
  } else {
    const res = http.put('http://staging-api/api/v2/users/123', {
      name: `User-${Date.now()}`,
    })
    check(res, {
      'status is 200': (r) => r.status === 200,
    })
  }

  sleep(1)
}
```

**Success Criteria**:
- P99 latency < 500ms at 50 VUS
- P99.9 latency < 1000ms
- Error rate < 0.1%
- Memory stable (< 50MB growth)

### 3.8 Synthetic Monitoring (Post-Deploy)

**Hourly synthetic tests from 3 geographic regions:**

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
      - GET /api/v2/users?limit=10&cursor=null
      - DELETE /api/v2/users/{id}
    expect: "all_200_or_404"

  - name: "v1_v2_consistency"
    steps:
      - Create user via v1
      - Fetch via v2
      - Verify {id, email, created_at} match
    expect: "identical_fields"
```

**Alert on**: Synthetic test failure for 2+ consecutive runs → page on-call

---

## 4. Validation Gates

### 4.1 Gate 1: Unit Test Coverage (Pre-PR)

**Trigger**: Every commit to feature branch

**Requirements**:
```
✓ Unit test coverage ≥ 94% (measured by nyc/Istanbul)
✓ No untested error paths
✓ All new functions have tests
```

**Command**:
```bash
npm run test:unit && npm run coverage:check
```

**Failure blocks**: PR from merging until coverage threshold met

### 4.2 Gate 2: Backward Compatibility (Pre-Merge)

**Trigger**: PR to main branch with v2 changes

**Requirements**:
```
✓ All v1 endpoints work identically to before
✓ v1 error format unchanged
✓ v1 latency baseline maintained (< 10% regression)
✓ Mixed v1+v2 requests don't conflict
✓ Data consistency: v1 writes visible in v2 reads
```

**Command**:
```bash
npm run test:compatibility
```

**Report**: Must pass; results in PR comment before merge allowed

### 4.3 Gate 3: Integration Tests (Pre-Merge)

**Trigger**: PR to main; requires staging environment

**Requirements**:
```
✓ All 125+ integration tests pass
✓ Database transactions work correctly
✓ Rate limiter state consistent
✓ Email service queuing works
```

**Command**:
```bash
ENVIRONMENT=staging npm run test:integration
```

**Failure handling**: Automatic PR block; auto-rerun on code push

### 4.4 Gate 4: Smoke Tests (Pre-Staging-Deploy)

**Trigger**: Before deploying to staging environment

**Requirements**:
```
✓ All endpoints respond with 200/201
✓ Rate limiter initialized
✓ Database connection pool ready
✓ External service clients ready
✓ Health checks pass
```

**Command**:
```bash
npm run test:smoke -- --environment=staging --wait 30000
```

**Execution**: ~2 minutes

### 4.5 Gate 5: Load Testing (Pre-Production-Canary)

**Trigger**: Before rolling out to production (before 5% canary)

**Requirements**:
```
✓ P99 latency < 200ms at 1000 RPS (sustained 5 min)
✓ P99.9 latency < 500ms
✓ Error rate < 0.1% at normal load (500 RPS)
✓ Rate limiter sustains load without degradation
✓ Memory usage stable (no leaks)
✓ Database query time stable
```

**Command**:
```bash
k6 run tests/load/baseline.js --vus 100 --duration 5m
```

**Pass Criteria**:
- P99: < 200ms
- Error rate: < 0.1%
- Memory growth: < 50MB

### 4.6 Gate 6: Canary Metrics (Post-Deploy, Day 1)

**Trigger**: 10% traffic to v2 endpoint; monitor for 24 hours

**Requirements**:
```
✓ Error rate: < 0.5% (vs baseline <0.1%)
✓ P99 latency: < 250ms
✓ No new exceptions in logs
✓ Database query time stable
✓ Rate limiter working correctly
✓ Zero data corruption detected
```

**Monitoring Tools**:
- DataDog/New Relic dashboards
- Log aggregation (CloudWatch/ELK)
- APM traces (if error rate spikes)

**Failure Path**: Automatic rollback to v1 via feature flag

### 4.7 Gate 7: Production Readiness (Pre-Full-Deployment)

**Trigger**: After canary succeeds; before rolling to 100%

**Requirements**:
```
✓ Zero critical bugs in canary phase
✓ No unexpected user complaints
✓ Runbooks reviewed + on-call trained
✓ Rollback tested in production-like environment
✓ Data consistency verified (v1 vs v2 records match)
✓ All team sign-offs obtained
```

**Manual Review**: On-call engineer + product manager

---

## 5. Implementation Timeline

### Month 1: Foundation & Infrastructure (Weeks 1-4)

#### Week 1-2: Architecture Setup
- [ ] API gateway with version detection (header, URL path, default)
- [ ] V1 Adapter and V2 Handler skeleton
- [ ] Shared core logic layer structure
- [ ] Rate limiting Redis cluster setup
- [ ] **Deliverables**: Routing logic, handler registration, rate limit data structures
- [ ] **Testing**: Unit tests for routing (Gate 1 starts)

#### Week 3-4: Core v2 Features
- [ ] Pagination manager (cursor + offset encoding)
- [ ] Rate limiting enforcement (token bucket)
- [ ] Structured error formatter (all error codes)
- [ ] Audit logging system
- [ ] **Deliverables**: Pagination working, rate limit headers in responses, proper 400/401/429 errors
- [ ] **Testing**: Integration tests with mock database (Gate 3 starts)
- [ ] **Gate Checkpoint**: Gate 1 (Unit coverage ≥ 94%) must pass before Week 4 ends

#### **Milestone**: Core infrastructure passes Gate 1; deployed to staging

---

### Month 2: V2 Implementation & Canary Rollout (Weeks 5-8)

#### Week 5-6: Endpoint Implementation
- [ ] Migrate all endpoints to v2:
  - `POST /api/v2/users/register`
  - `POST /api/v2/auth/login`
  - `GET /api/v2/users/{id}`
  - `PUT /api/v2/users/{id}`
  - `DELETE /api/v2/users/{id}`
  - `GET /api/v2/users` (with pagination)
- [ ] Each endpoint includes: validation, rate limiting, audit trail, structured errors
- [ ] **Testing**: 325+ unit tests, integration tests, load test baseline
- [ ] **Gate Checkpoint**: Gate 4 (Smoke tests) must pass before Week 6 ends

#### Week 7-8: V1 Adapter & Testing
- [ ] V1 Adapter implementation (request/response transformation)
- [ ] Deprecation headers added to v1 responses
- [ ] **Testing**:
  - Gate 2 (Backward compatibility) must pass
  - Gate 3 (Integration tests) must pass
  - Gate 5 (Load testing) must pass before Week 8 ends
- [ ] **Deliverables**: v2 fully functional, v1 fully backward compatible

#### **Milestone**: All gates pass; ready for production canary

---

### Month 3: Production Rollout & Completion (Weeks 9-13)

#### Week 9: Staging Validation & Load Testing
- [ ] Deploy dual-version API to staging
- [ ] Run full integration test suite (Gate 3)
- [ ] Performance testing, P99 latency validation (Gate 5)
- [ ] Security audit (OWASP Top 10)
- [ ] **Deliverables**: Staging environment stable, monitoring live

#### Week 10: Production Canary (10% traffic)
- [ ] Deploy to production with feature flag `ENABLE_V2_API=false` (initial state)
- [ ] Enable for 10% traffic (5% internal team + 5% early adopters)
- [ ] **Monitoring**: Gate 6 metrics (error rate, latency, data consistency)
- [ ] **Duration**: 24 hours minimum
- [ ] **Failure Path**: Automatic rollback via feature flag if metrics exceed thresholds
- [ ] **Communication**: Send v1 deprecation notice to all customers

#### Week 11: Canary Increase (50% traffic)
- [ ] Increase to 50% traffic if Gate 6 metrics pass
- [ ] Symmetric load between v1 and v2
- [ ] Monitor for 24 hours minimum
- [ ] **Deliverables**: 50/50 balanced, all major bugs resolved

#### Week 12: Full Rollout (100% traffic)
- [ ] Increase to 100% traffic
- [ ] Monitor for 48 hours
- [ ] Gather metrics on client version mix
- [ ] **Communication**: Active customer migration support (Slack channel, office hours, examples)

#### Week 13: Stabilization & v1 Sunset Planning
- [ ] Address final migration stragglers
- [ ] Analyze usage patterns
- [ ] Document lessons learned
- [ ] Plan v1 sunset (post-transition, Month 4)
- [ ] **Deliverables**: Migration report, Phase 2 (v1 deprecation) plan

#### **Milestone**: Successful dual-version operation established; 90%+ migrated

---

## 6. Monitoring & Observability

### 6.1 Key Metrics (Real-time, 10-second intervals)

| Metric | v1 Baseline | v2 Alert Threshold | Detection |
|--------|---|---|---|
| Error Rate | 0.1% | > 0.5% (5 min) | Bugs, outages, bad data |
| Latency p99 | 150ms | > 300ms (5 min) | Performance regression |
| Throughput (RPS) | 500 | < 400 RPS (5 min) | Traffic drop, circuit breaker |
| Auth Failure Rate | 0.1% | > 0.3% (5 min) | Token validation, schema mismatch |
| Rate Limit Hits | < 2/min | > 10/min (continuous) | Attacker, misconfigured client |
| Cache Hit Ratio | 85% | < 75% (5 min) | Cache eviction, invalidation |
| DB Connection Pool | 20/100 | > 80/100 (continuous) | Connection leak, slow queries |

### 6.2 Alerts (Prometheus/DataDog)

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
          action: "Check logs, page on-call, consider rollback"

      - alert: V2LatencyHigh
        expr: histogram_quantile(0.99, api_latency_seconds{version="v2"}) > 0.5
        for: 5m
        annotations:
          summary: "v2 p99 latency > 500ms"
          action: "Profile slow queries, increase capacity"

      - alert: V2RateLimitViolations
        expr: rate(api_ratelimit_exceeded{version="v2"}[1m]) > 0.01
        for: 2m
        annotations:
          summary: "v2 rate limit violations > 1%"
          action: "Check for abuse, adjust limits if legitimate"
```

### 6.3 Dashboards

1. **V2 Deployment**: Real-time v1 vs v2 metrics (requests, errors, latency)
2. **Rate Limiter**: Token bucket state, rejections per endpoint
3. **Pagination**: Cursor generation frequency, query times
4. **Error**: Error codes, request IDs, stack traces
5. **Canary Progress**: Traffic percentage, error rate trend, latency trend

---

## 7. Client Communication Plan

### Internal (Engineering Team)

**Week 1**: Kickoff meeting (2h) — all teams aligned on timeline, risks, testing requirements
**Weekly**: Monday standup (30 min) — blockers, progress, metrics review
**Monthly**: Retrospective (1h) — wins, adjustments, lessons learned

### Customer-Facing

**Week 1 (Mar 17)**: Blog post
> "Excited to announce API v2 with pagination, rate limiting, and improved error handling. Over 3 months, we'll migrate all clients from v1 to v2 with full backward compatibility."

**Week 10 (May 5)**: Deprecation notice (email)
> "API v1 will be retired on December 31, 2026. Here's your migration guide + timeline."

**Weekly (Weeks 10-13)**: Office hours (2x/week) for customer migration support

**Month 4 (July 1)**: V1 sunset — v1 endpoints return 410 GONE

---

## 8. Testing Checklist

### Before PR Submission
- [ ] All unit tests passing (`npm run test:unit`)
- [ ] Coverage report ≥ 94% (`npm run coverage:check`)
- [ ] No linting errors (`npm run lint`)
- [ ] Backward compatibility tests passing
- [ ] Manual API testing in Postman/curl

### Before Merge to Main
- [ ] PR approved by 2+ reviewers
- [ ] Gate 1 (Unit coverage) passing in CI
- [ ] Gate 2 (Backward compatibility) passing
- [ ] Gate 3 (Integration tests) passing in staging
- [ ] Load test comparison against baseline completed
- [ ] API documentation updated

### Before Staging Deployment
- [ ] Gate 4 (Smoke tests) passing
- [ ] Runbook reviewed by ops team
- [ ] On-call team briefed on v2
- [ ] Rollback plan tested (dry-run)

### Before Production Canary
- [ ] Gate 5 (Load testing) success criteria met
- [ ] All staging tests passing
- [ ] Manual security review completed
- [ ] Monitoring dashboards live and calibrated
- [ ] Alert thresholds tuned (no false positives)

### Before Full Rollout (100%)
- [ ] Gate 6 (Canary metrics) healthy for 24+ hours
- [ ] Zero critical bugs in canary
- [ ] Gate 7 (Production readiness) sign-off obtained
- [ ] Customer communication sent (migration guide, support contact)
- [ ] Deployment runbook walkthrough with team

---

## 9. Coverage Exclusions (Pre-Approved)

```typescript
// istanbul ignore next
// Reason: Graceful degradation fallback, rarely tested in CI
if (cacheConnectionFailed) {
  return queryDatabaseDirectly()
}

// istanbul ignore next
// Reason: Environment-specific dev logging
if (process.env.DEBUG_API) {
  console.log('Request:', req.body)
}
```

---

## 10. Conclusion

This migration strategy integrates:
- **Plan 1's architectural clarity** — 9 explicit components with clear responsibilities
- **Plan 2's risk rigor** — 8 detailed failure modes with specific mitigations and rollback procedures
- **Plan 3's testing discipline** — 500+ tests, 94%+ coverage, 7 validation gates tied to phases

**Success depends on**:
1. Passing all validation gates before advancing phases
2. Monitoring-driven rollback triggers (automated decision tree)
3. Comprehensive testing at every stage (not just functionality but failure scenarios)
4. Clear component boundaries preventing tight coupling
5. Transparent customer communication throughout

**Expected Outcome**: Zero-downtime migration with 99.9% success rate and ≤1 critical incident, with 90%+ client adoption by Week 13.

**Primary Risks Addressed**:
- Schema incompatibility (pre-migration audit + lenient validators)
- Rate limiter bypass (shared token bucket)
- Data corruption (dual-write validation + transaction rollback)
- Deployment failures (database changes 2 weeks early)
- SDK breaking changes (independent versioning + beta period)

**Effort Allocation**:
- Engineering: ~22 days (FM mitigations)
- Testing: ~40 days (500+ tests, gates, load testing)
- DevOps: ~10 days (infrastructure, monitoring, rollback)
- PM/Customer Success: ~20 days (communication, support)
- **Total**: ~3 months (3 engineers FTE + 1 DevOps FTE + 0.5 PM)
