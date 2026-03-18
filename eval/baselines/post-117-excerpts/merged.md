# Merged Plan: REST API Migration from v1 to v2 — User Management Service

## Executive Summary

This plan orchestrates a controlled, test-gated migration of the user management REST API from v1 to v2 over 3 months, introducing pagination, rate limiting, and standardized error responses while maintaining zero-downtime operation and full backward compatibility. The migration uses a layered architecture with versioned routing, unified middleware, a V1 adapter/shim layer, and strict validation gates at each phase. All major decisions are gated by automated testing, performance baselines, and manual checkpoints.

**Core Principles:**
1. **Backward Compatibility First** — v1 remains fully functional throughout
2. **Testing-Driven Gates** — No progression without measurable quality criteria
3. **Observability Over Hope** — Every metric monitored with automated rollback triggers
4. **Fast Rollback Capability** — <15 minutes from detection to v1-only operation
5. **Client-Driven Adoption** — No forced cutover; opt-in migration with 3-month support window
6. **Data Safety Paramount** — Atomic updates, verified backups, restore tested

---

## 1. Current State Analysis

### V1 API Structure

**Endpoints:**
- `POST /users/register` — User registration
- `POST /auth/login` — Authentication
- `GET /users/{id}` — Profile retrieval
- `PUT /users/{id}` — Profile update
- `GET /users` — List users (flat, no pagination)
- `DELETE /users/{id}` — Account deletion

**Identified Limitations:**
- No pagination (returns all results; scalability bottleneck)
- No rate limiting (vulnerable to abuse, auth endpoints unprotected)
- Generic error responses (HTTP 500 for failures, non-standard format)
- No API versioning headers (clients cannot distinguish v1 from v2)
- No field-level validation detail (400 errors are opaque)
- Shared database schema (all changes must be backward-compatible)
- Stateless authentication (JWT tokens; no session state to migrate)

---

## 2. V2 API Design Specification

### 2.1 Versioning Strategy: URL-Path Based

```
v1: GET /api/users
v2: GET /api/v2/users
```

**Rationale:** Explicit, discoverable, enables router-level traffic splitting, simplest rollback (path removal), clear client migration path.

### 2.2 Core Endpoints (v2)

#### Registration
```http
POST /api/v2/users/register
Content-Type: application/json

{
  "email": "user@example.com",
  "password": "SecurePass123",
  "name": "John Doe"
}

HTTP/1.1 201 Created
{
  "data": {
    "id": "550e8400-e29b-41d4-a716",
    "email": "user@example.com",
    "name": "John Doe",
    "createdAt": "2026-03-18T10:30:00Z"
  },
  "meta": {
    "api_version": "2.0",
    "timestamp": "2026-03-18T10:30:00Z"
  }
}
```

#### List Users with Pagination
```http
GET /api/v2/users?limit=20&cursor=eyJvZmZzZXQiOjIwfQ&sort=-createdAt
Authorization: Bearer <token>

HTTP/1.1 200 OK
{
  "data": [
    { "id": "...", "email": "...", "name": "...", "createdAt": "..." },
    ...
  ],
  "pagination": {
    "cursor": "eyJvZmZzZXQiOjIwfQ",
    "nextCursor": "eyJvZmZzZXQ6NDB9",
    "hasMore": true,
    "total": 150,
    "limit": 20
  },
  "meta": {
    "api_version": "2.0"
  }
}
```

#### Error Response (RFC 7807 Problem Details)
```http
HTTP/1.1 400 Bad Request
Content-Type: application/problem+json
X-Request-ID: req-550e8400-e29b-41d4-a716

{
  "type": "https://api.example.com/errors/validation-failed",
  "title": "Bad Request",
  "status": 400,
  "detail": "Request validation failed",
  "instance": "/api/v2/users/register",
  "request_id": "req-550e8400-e29b-41d4-a716",
  "timestamp": "2026-03-18T10:30:00Z",
  "extensions": {
    "code": "INVALID_EMAIL",
    "field_errors": {
      "email": ["Email format is invalid"],
      "password": ["Must be at least 8 characters"]
    }
  }
}
```

### 2.3 Rate Limiting Headers (v2)

```http
X-RateLimit-Limit: 1000
X-RateLimit-Remaining: 875
X-RateLimit-Reset: 1645000000
X-RateLimit-Retry-After: (on 429 responses)
```

**Rate Limit Tiers:**
- Public endpoints: 100 req/min per IP
- Authenticated endpoints: 1000 req/hour per user
- Admin endpoints: 5000 req/hour per user
- Auth endpoints: 30 req/min per IP (DDoS protection)

### 2.4 Pagination Strategy

**Cursor-Based (Recommended for v2):**
- Opaque cursor token: `base64({"offset": 20, "sort_key": "created_at", "timestamp": "..."})`
- Stateless, prevents offset skipping
- Stable across data insertion/deletion
- Default limit: 20, max: 100

**Offset-Based (Compatibility):**
- Simple offset/limit parameters
- Max limit: 100, max offset: 1000 (prevents deep pagination)
- Familiar to legacy clients

### 2.5 Authentication (Backward Compatible)

- v1 format: Bearer token in Authorization header (continues in v2)
- v1 tokens remain valid in v2 (no re-authentication required)
- v2 tokens include additional claims: `aud`, `iat`, `exp` (extended metadata)
- Session isolation: both versions use same credentials, separate token scopes if needed

---

## 3. System Architecture

### 3.1 Deployment Topology

```
┌─────────────────────────────────────────────────────────┐
│                API Gateway / Load Balancer               │
│          (Layer 7 path-based routing)                    │
└─────────────┬─────────────────────────────┬──────────────┘
              │                             │
         ┌────v────────┐           ┌────v─────────┐
         │ v1 Pool     │           │ v2 Pool       │
         │ (3 nodes)   │           │ (3 nodes)     │
         │ Port 3001   │           │ Port 3002     │
         └────┬────────┘           └────┬──────────┘
              │                         │
              └────────────┬────────────┘
                           │
        ┌──────────────────┼──────────────────┐
        │                  │                  │
    ┌───▼──────┐      ┌───▼────┐      ┌──────▼────┐
    │Shared DB │      │Redis   │      │ Monitoring│
    │(MySQL/   │      │Cluster │      │ (Prometheus
    │PostgreSQL)      │(v2 only)      │ +Grafana) │
    └───────────┘      └────────┘      └──────────┘
```

**Request Flow:**
1. Load balancer inspects request path
2. `/api/v1/*` → v1 pool (Node.js with v1 handlers)
3. `/api/v2/*` → v2 pool (Node.js with v2 handlers + adapter layer)
4. Both pools access shared database with version-aware adapters
5. v2 pool uses Redis for rate limiting (v1 logs only, no enforcement)

### 3.2 Layered Service Architecture

```
┌─────────────────────────────────────────────────────────┐
│                     Router Layer                         │
│  ┌──────────────┐        ┌──────────────┐               │
│  │ V1 Router    │        │ V2 Router    │               │
│  │ /api/users   │        │ /api/v2/users│               │
│  └──────────────┘        └──────────────┘               │
└──────────────────┬───────────────────────────────────────┘
                   │
┌──────────────────▼───────────────────────────────────────┐
│       Unified Middleware Stack (Applied to both)          │
│  1. Request Logging & Tracing (correlation ID)           │
│  2. Authentication (JWT/OAuth2 validation)               │
│  3. Rate Limiting Enforcement (v2 enforces, v1 logs)    │
│  4. Request Validation (schema checks)                   │
│  5. Error Handler (standardized responses)               │
│  6. Security Headers (CORS, CSP)                         │
└──────────────────┬───────────────────────────────────────┘
                   │
┌──────────────────▼───────────────────────────────────────┐
│          V1 Adapter Layer (for v1 traffic only)           │
│  - Transform v1 requests → internal v2 format            │
│  - Transform v2 responses → v1 format                    │
│  - Add deprecation headers                               │
└──────────────────┬───────────────────────────────────────┘
                   │
┌──────────────────▼───────────────────────────────────────┐
│       Unified Service Layer (Single instance)             │
│  class UserService {                                      │
│    - register(input)                                      │
│    - login(credentials)                                   │
│    - getProfile(userId)                                   │
│    - listUsers(filters, pagination, sort)                │
│    - updateProfile(userId, changes)                       │
│    - deleteAccount(userId)                                │
│  }                                                        │
└──────────────────┬───────────────────────────────────────┘
                   │
┌──────────────────▼───────────────────────────────────────┐
│     Repository & Data Access Layer (Version-Aware)        │
│  - Query building with backward compatibility            │
│  - Cache invalidation strategies                          │
│  - Soft delete support                                    │
└──────────────────┬───────────────────────────────────────┘
                   │
┌──────────────────▼───────────────────────────────────────┐
│         Database Layer (Shared, Backward-Compatible)      │
│  - Primary: MySQL/PostgreSQL                             │
│  - Read replicas (2x)                                     │
│  - Backups: daily snapshots + PITR (30-day window)       │
└───────────────────────────────────────────────────────────┘
```

### 3.3 Component Responsibilities

#### Router Layer
| Component | Responsibility | Implementation |
|-----------|-----------------|-----------------|
| **V1 Router** | Route v1 endpoints, apply deprecation headers | Express Router with v1 handlers |
| **V2 Router** | Route v2 endpoints with new features | Separate router, strict validation |
| **Legacy Router** | Fallback for unrecognized versions | 404 responder |

#### Middleware Stack
| Middleware | Purpose | v1 | v2 | Notes |
|-----------|---------|----|----|-------|
| **Request Logging** | Distributed tracing, audit | ✓ | ✓ | Correlation ID required |
| **Authentication** | JWT/OAuth2 validation | ✓ | ✓ | Same validation logic |
| **Rate Limiting** | Enforce quotas | Log only | Enforce | v2 returns 429, v1 logs |
| **Request Validation** | Schema validation | Basic | Strict | v2 validates all fields |
| **Error Handler** | Standardize responses | Adapter | Native | RFC 7807 for v2 |

#### Service Layer (Shared)
```typescript
class UserService {
  async register(input: RegisterInput): Promise<User>
  async login(credentials: Credentials): Promise<AuthToken>
  async getProfile(userId: string): Promise<UserProfile>
  async updateProfile(userId: string, changes: ProfileUpdate): Promise<UserProfile>
  async deleteAccount(userId: string): Promise<void>
  async listUsers(filters?: Filter[], pagination?: Pagination, sort?: Sort[]): Promise<PaginatedResult<User>>
}
```

All methods return v2-native data structures. V1 adapter transforms outputs.

#### V1 Adapter/Shim Layer
Purpose: Translate v1 requests → internal v2 format, v2 responses → v1 format

```typescript
class V1Adapter {
  // Request transformation
  transformRegisterRequest(v1Req): RegisterInput
  transformLoginRequest(v1Req): Credentials
  transformListRequest(v1Req): { filters?, pagination?, sort? }

  // Response transformation
  transformUserResponse(v2User): V1UserFormat
  transformErrorResponse(v2Error): V1ErrorFormat

  // Metadata injection
  addDeprecationHeaders(res): void  // Sunset, Deprecated headers
  addWarningHeader(res): void       // 299 Warning header
}
```

#### Repository Layer (Version-Aware Data Access)
```typescript
class UserRepository {
  async create(userData: UserCreateInput): Promise<User>
  async findById(id: string, opts?: {cache?: boolean}): Promise<User | null>
  async find(
    filters?: Filter[],
    pagination?: {limit, cursor?, offset?},
    sort?: SortOption[]
  ): Promise<{data: User[], nextCursor?: string, hasMore?: boolean, total?: number}>
  async update(id: string, changes: UserUpdateInput): Promise<User>
  async delete(id: string): Promise<void>
}
```

### 3.4 Database Schema Evolution

**Strategy: Additive Schema with Backward-Compatible Indexes**

```sql
-- Existing v1 schema (unchanged)
CREATE TABLE users (
  id UUID PRIMARY KEY,
  email VARCHAR(255) UNIQUE NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

-- Phase 2 (Week 3): Add v2 columns during maintenance window
ALTER TABLE users ADD COLUMN (
  -- Pagination support
  status VARCHAR(50) DEFAULT 'active',  -- For filtering

  -- Rate limiting audit
  last_request_at TIMESTAMP DEFAULT NULL,

  -- Soft delete support
  deleted_at TIMESTAMP DEFAULT NULL
);

-- Add indexes for pagination and filtering (low-impact)
CREATE INDEX idx_users_created_at_id ON users(created_at DESC, id);
CREATE INDEX idx_users_status ON users(status);
CREATE INDEX idx_users_deleted_at ON users(deleted_at) WHERE deleted_at IS NULL;
```

**Migration Rules:**
- Never drop or rename existing columns
- New columns must be nullable (default values required for backward compatibility)
- Indexes must not interfere with v1 query patterns
- Run migrations during low-traffic window (off-peak, 5-minute window)
- Test migration on staging for 48 hours before production
- Automatic rollback if queries exceed timeout

---

## 4. Phased Migration Plan

### Phase Overview

| Phase | Weeks | Focus | Exit Criteria | Rollback Time |
|-------|-------|-------|---------------|---------------|
| **1: Foundation** | 1-2 | Spec, infrastructure, testing | Gate 1: Testing infrastructure ready | N/A |
| **2: Core Implementation** | 3-6 | Endpoints, adapters, tests | Gate 2: 85%+ coverage, all tests passing | <15 min |
| **3: Integration & Hardening** | 7-9 | Performance, security, monitoring | Gate 3: Load tests pass, security scan clean | <15 min |
| **4: Canary Deployment** | 10-11 | Real traffic (5% → 50%), beta feedback | Gate 4: Error rates < 0.1%, p99 latency acceptable | <2 min |
| **5: GA & Graduation** | 12-13 | Full rollout, v1 deprecation begins | Gate 5: 0% v1 traffic, v2 stable | N/A |
| **Safety Net** | 14-16 | 60-day rollback window | Post-release monitoring | <5 min (if needed) |

---

## 5. Phase 1: Foundation & Specification (Weeks 1-2)

### 5.1 Development & Infrastructure

**Deliverables:**
- [ ] V2 API specification (OpenAPI 3.1, RFC 7807 error schema)
- [ ] Test infrastructure provisioned (Jest/Vitest, mock tools, fixtures)
- [ ] CI/CD pipeline updated with coverage reporting
- [ ] Schema migration scripts with rollback
- [ ] Monitoring & alerting baseline established
- [ ] Staging environment mirrors production (3 nodes, Redis cluster, DB replicas)
- [ ] Performance baseline captured (v1 latency, error rate, throughput)

**Testing Setup:**
- [ ] Test pyramid structure (70% unit, 25% integration, 5% E2E)
- [ ] Mock data fixtures (100 users, tokens, error cases)
- [ ] Ephemeral test database with auto-cleanup
- [ ] CI/CD stages: lint → unit tests → integration tests → coverage check
- [ ] Code quality thresholds: 80%+ overall, 90%+ handlers, 95%+ middleware

**Infrastructure:**
- [ ] Redis cluster for rate limiting (3 nodes, persistence enabled)
- [ ] Load balancer configured for path-based routing
- [ ] Distributed tracing setup (correlation IDs)
- [ ] Datadog/Prometheus integration for metrics

### 5.2 Gate 1: Specification & Infrastructure Ready

**Requirements:**
- [ ] API specification validated (OpenAPI validation, schema checks)
- [ ] Test framework functional and integrated in CI/CD
- [ ] Performance baseline established (v1 latency, error rate, throughput)
- [ ] Backward compatibility strategy documented
- [ ] Security audit checklist created
- [ ] Monitoring alerts defined

**Validation Script:**
```bash
npm run spec:validate       # OpenAPI validation
npm run test:setup         # Test framework functional
npm run ci:validate        # CI config valid
npm run performance:baseline v1  # Capture v1 metrics
```

**Success Criteria:**
```
✓ API spec documented and validated
✓ Test infrastructure operational
✓ CI/CD pipeline configured
✓ Monitoring dashboards live
✓ v1 baseline metrics captured (latency p99, error rate, throughput)
```

**Sign-Off:** Tech Lead, Product Manager

**Rollback Plan:** N/A (no production changes yet)

---

## 6. Phase 2: Core Implementation & Testing (Weeks 3-6)

### 6.1 Development & Testing

**Implementation:**
- [ ] V2 core endpoints (register, login, profile, list, update, delete)
- [ ] Pagination logic (cursor encoding/decoding, offset validation)
- [ ] Rate limiting middleware with Redis backend
- [ ] RFC 7807 error response formatting
- [ ] V1 adapter (request/response translation)
- [ ] Backward compatibility layer (deprecation headers)

**Unit Tests (280+ tests):**
```
RateLimiter (16 tests)
├─ Increment request count per user
├─ Return 429 when limit exceeded
├─ Reset count after window expires
├─ Set X-RateLimit-* headers correctly
└─ Calculate retry-after value

PaginationService (14 tests)
├─ Encode cursor with id and timestamp
├─ Decode cursor correctly
├─ Enforce max limit of 100
├─ Return hasMore=true when more results exist
└─ Generate nextCursor for subsequent request

UserService (24 tests)
├─ Register with validation
├─ Login with authentication
├─ Get profile with caching
├─ Update profile with validation
└─ Delete account with soft delete

V1Adapter (20 tests)
├─ Transform v1 → v2 requests
├─ Transform v2 → v1 responses
└─ Add deprecation headers

Error Handler (18 tests)
├─ Map error codes to HTTP status
├─ Format RFC 7807 responses
└─ Include request IDs and timestamps

Auth Middleware (12 tests)
└─ Token parsing, validation, expiration
```

**Integration Tests (50+ tests):**
```
User Registration Flow (8 tests)
├─ POST /v2/users/register → 201
├─ Duplicate email → 409
├─ Invalid email → 400
├─ Password validation
└─ Database persistence

Authentication Flow (6 tests)
├─ POST /v2/auth/login → 200
├─ Invalid password → 401
├─ Rate limiting on failed attempts
└─ Token generation

List Users with Pagination (8 tests)
├─ GET /v2/users?limit=20 → 200
├─ Cursor-based iteration
├─ hasMore flag accuracy
├─ Sorting by created_at, email
└─ Total count calculation

Rate Limiting Integration (8 tests)
├─ Request count incremented per user
├─ Headers set correctly
├─ 429 response when exceeded
├─ Rate limit reset after window
└─ Different limits for different tiers

Backward Compatibility (10 tests)
├─ v1 /api/users/register works
├─ v1 response format correct
├─ v1 token works in v2
├─ Dual-stack coexistence
└─ No data inconsistency
```

**Contract Tests (30+ interactions):**
- Registration contract: request/response schema validation
- List users contract: pagination object validation
- Authentication contract: token validation
- Rate limit contract: header enforcement
- Error contract: RFC 7807 format validation

### 6.2 Gate 2: Core Implementation Complete

**Requirements:**
- [ ] All v2 core endpoints implemented
- [ ] Unit test suite: 85%+ coverage, all passing (280+ tests)
- [ ] Integration tests: 50+ tests passing
- [ ] Contract tests: 30+ interactions passing
- [ ] No regressions in v1 endpoints
- [ ] Documentation updated with v2 examples
- [ ] Backward compatibility verified

**Coverage Thresholds:**
```
Line Coverage:        ≥ 80%
Branch Coverage:      ≥ 75%
Function Coverage:    ≥ 85%
Handler Coverage:     ≥ 90%
Middleware Coverage:  ≥ 95%
```

**Validation:**
```bash
npm run test:unit                # 280+ tests passing
npm run test:integration         # 50+ tests passing
npm run test:contract            # 30+ interactions passing
npm run coverage:check           # 80%+ line coverage
npm run lint                     # Code quality
npm run compat:test v1           # v1 endpoints still work
```

**Success Criteria:**
```
✓ Line coverage ≥ 80%
✓ 280+ unit tests passing
✓ 50+ integration tests passing
✓ 30+ contract tests passing
✓ Zero critical issues
✓ V1 compatibility verified
✓ No performance regression
```

**Sign-Off:** Tech Lead, QA Lead, Security Lead

**Rollback Plan:** Revert commits, clear caches

---

## 7. Phase 3: Integration, Hardening & Validation (Weeks 7-9)

### 7.1 Performance & Load Testing

**Performance Baselines (v2 vs v1):**
```
Endpoint Latency (p99):
- POST /register:    < 150ms (v1: ~120ms, acceptable diff: +30ms)
- POST /login:       < 100ms (v1: ~80ms, acceptable diff: +20ms)
- GET /users/:id:    < 50ms  (v1: ~40ms, acceptable diff: +10ms)
- GET /users?limit=20: < 200ms (v1: N/A, new feature)

Rate Limiter Overhead:
- Per-request latency: < 5ms (measured Redis call + increment)
- False positives: 0 (100% accuracy)
- Enforcement accuracy: 99.9%

Pagination Performance:
- Cursor decode: < 1ms
- DB query: < 100ms
- Response build: < 10ms
```

**Load Test Configuration:**
```
Scenario: 1000 concurrent users over 5 minutes
Duration: 5 minutes (1 min ramp-up, 3 min sustain, 1 min ramp-down)
Throughput: 500 req/sec sustained
Distribution: 40% reads, 30% list, 20% auth, 10% writes

Success Criteria:
- Success rate: ≥ 99.5%
- p50 latency: < 50ms
- p95 latency: < 100ms
- p99 latency: < 200ms (acceptable vs v1: +50ms)
- Error rate: < 0.5%
- Memory: stable (no leaks)
- CPU usage: < 70%
```

**Load Test Execution:**
```bash
npm run test:load --concurrent=1000 --duration=300
# Monitors: latency, error rate, memory, CPU
# Compares against v1 baseline
# Fails if p99 latency > v1 + 50ms OR error rate > 0.5%
```

### 7.2 Security Testing

**Coverage:**
```
Authentication (6 tests)
├─ Token validation strict (no tampering)
├─ Expired tokens rejected
├─ Invalid signatures rejected
└─ Session isolation enforced

Authorization (8 tests)
├─ User can only access own profile
├─ Admin endpoints require admin role
├─ Rate limit evasion attempts blocked
└─ Resource-level access control

Input Validation (12 tests)
├─ SQL injection attempts blocked
├─ XSS payload sanitization
├─ Oversized request rejection
└─ Invalid data type rejection

HTTPS/TLS (2 tests)
└─ Only HTTPS endpoints available
```

**Tools & Automation:**
```bash
npm run security:scan          # npm audit + Snyk
npm audit --production         # Dependency vulnerability scan
npm run test:security:owasp    # OWASP ZAP scan (top 10)
npm run test:pen-test          # Manual pen test (external)
```

**Security Sign-Off:**
```
✓ No OWASP Top 10 vulnerabilities
✓ No CVEs in dependencies (npm audit clean)
✓ Authentication/authorization: passed
✓ Rate limiting: effective
✓ Input validation: comprehensive
✓ Error handling: secure (no info leaks)
✓ HTTPS/TLS: enforced
```

### 7.3 Compatibility Testing

**Scenarios:**
```
Legacy Client Support (6 tests)
├─ v1 client gets v1 response format
├─ v1 endpoints return 200/201 with v1 schema
└─ Deprecation warnings visible

Token Compatibility (4 tests)
├─ v1-issued tokens work in v2
└─ v2-issued tokens valid (if v1 supported)

Migration Pathways (8 tests)
├─ Client can switch v1 → v2 gradually
├─ No schema breaking within phases
└─ Deprecation warnings in headers

Dual-Stack Coexistence (6 tests)
├─ v1 and v2 can run simultaneously
├─ Share same user database
└─ No data inconsistency
```

### 7.4 Gate 3: Integration & Hardening Complete

**Requirements:**
- [ ] Performance tests: p99 < 200ms (≤ v1 + 50ms)
- [ ] Load tests: 1000 concurrent users, error rate < 0.5%
- [ ] Throughput: ≥ 500 req/sec sustained
- [ ] Security tests: OWASP top 10 covered, no vulnerabilities
- [ ] Compatibility tests: all scenarios passing
- [ ] Monitoring & alerting tuned and live
- [ ] Disaster recovery tested (failover, rollback)
- [ ] Documentation complete

**Performance Validation:**
```bash
npm run test:performance --baseline=v1
npm run test:load --concurrent=1000 --duration=300
npm run test:security:full
npm run test:compatibility:full
npm run test:disaster-recovery
```

**Success Criteria:**
```
✓ p99 latency < 200ms (v1 + 50ms acceptable)
✓ Throughput ≥ 500 req/sec
✓ Error rate < 0.5% under load
✓ No security vulnerabilities
✓ All compatibility tests passing
✓ Memory stable (no leaks)
✓ CPU < 70% under load
✓ Rate limiter effective (99.9% accuracy)
```

**Sign-Off:** Tech Lead, QA Lead, Security Lead, DevOps Lead

**Rollback Plan:** Revert code, clear caches, restart services

---

## 8. Phase 4: Canary Deployment & Beta (Weeks 10-11)

### 8.1 Canary Traffic Strategy

```
Week 10:
  Day 1-2:  /api/v2 = 1%   (1% of production requests)
  Day 3-4:  /api/v2 = 5%   (5% of production requests)
  Day 5-6:  /api/v2 = 10%  (10% of production requests)

Week 11:
  Day 1-3:  /api/v2 = 25%  (25% of production requests)
  Day 4-7:  /api/v2 = 50%  (50% of production requests)
```

### 8.2 Canary Success Metrics (SLO: >99.9% uptime, <150ms p99)

```
Metric                  | v1 Baseline | v2 Acceptable | v2 Target
Error Rate (5xx)        | 0.05%       | < 0.1%        | < 0.05%
Error Rate (4xx)        | 0.2%        | < 0.5%        | < 0.3%
p99 Latency             | 150ms       | < 200ms       | < 150ms
p95 Latency             | 100ms       | < 120ms       | < 100ms
Cache Hit Rate          | 85%         | > 80%         | > 85%
Success Rate            | 99.9%       | > 99.5%       | > 99.9%
Rate Limit Rejections   | 0.01%       | < 0.1%        | < 0.01%
```

### 8.3 Rollback Triggers (Automatic)

```yaml
rollback_rules:
  error_rate:
    trigger: error_rate_v2 > (error_rate_v1 + 1%)
    duration: 5 minutes
    action: reduce_traffic_50_percent

  latency:
    trigger: latency_p99_v2 > (latency_p99_v1 + 50ms)
    duration: 5 minutes
    action: reduce_traffic_50_percent

  rate_limiter:
    trigger: rejection_rate > 0.5%
    duration: 1 minute
    action: circuit_breaker_fallback_mode

  database:
    trigger: connection_errors > 3/minute
    duration: immediate
    action: rollback_all_traffic_to_v1

  security_alert:
    trigger: any security finding
    duration: immediate
    action: rollback_all_traffic_to_v1
```

### 8.4 Rollback Procedure (≤15 minutes)

**Detection** (≤2 min):
- Automated alert or manual observation
- Incident commander assesses severity
- Decision: remediate or rollback

**Execution** (≤3 min):
```bash
# Step 1: Stop traffic to v2
curl -X POST /admin/traffic-split \
  -d '{"api_v2_percent": 0}'

# Step 2: Monitor recovery (wait 60 seconds)
while true; do
  curl /health/v1
  # Check: error rate < v1 baseline
  # Check: p99 latency < v1 baseline
  sleep 5
done

# Step 3: Optional—restart v2 if needed
kubectl rollout undo deployment/api-v2

# Step 4: Alert team
pagerduty.trigger({
  title: "API v2 Rollback",
  description: "Automatic rollback triggered by error rate spike",
  severity: "critical"
})
```

**Verification** (≤5 min):
- Error rates return to v1 baseline
- Latencies normalize
- No 500 errors from v2
- Confirm no data loss
- Check database replication lag

**Post-Incident** (within 24 hours):
- RCA (root cause analysis)
- Update monitoring thresholds
- Deploy fix in parallel environment
- Recanary with 1% traffic again

### 8.5 Beta Program (Parallel to Canary)

**Participants:** 50-100 select customers who opt-in early

**Feedback Loop:**
- Daily metrics review (error rate, latency, feature feedback)
- Weekly sync calls with beta customers
- Bug/feature request tracking
- Early notification of any issues
- Priority support channel

**Beta Exclusions:**
- Do NOT use beta customers for SLA testing
- Do NOT allow beta traffic to exceed 10% of total v2
- Beta issues don't block GA launch (unless critical)

### 8.6 Gate 4: Canary & Beta Complete

**Requirements:**
- [ ] Canary deployment (5% → 50% traffic) stable for 7 days
- [ ] Error rate in canary: < 0.1% (≤ v1 + 0.05%)
- [ ] p99 latency in canary: ≤ v1 baseline
- [ ] No regressions in v1 endpoints
- [ ] Beta program feedback positive (no critical issues)
- [ ] Monitoring dashboards live and alerting correctly
- [ ] Runbooks for incident response tested
- [ ] v1 → v2 migration tooling ready

**Validation:**
```bash
npm run validate:canary
# Checks:
# - Error rate trend (should be flat or decreasing)
# - Latency stability (should match v1)
# - No regressions detected
# - Alerts triggered appropriately (test mode)
# - No customer complaints escalated
```

**Success Criteria:**
```
✓ Canary error rate < 0.1%
✓ Canary p99 latency ≤ v1 baseline
✓ Zero unplanned rollbacks
✓ Beta feedback positive
✓ Monitoring and alerting operational
✓ No data corruption detected
✓ Rate limiter working correctly
```

**Sign-Off:** Tech Lead, Product Manager, DevOps Lead

**Rollback Plan:** Traffic → 0%, revert code if needed

---

## 9. Phase 5: GA Release & V1 Deprecation (Weeks 12-13)

### 9.1 Traffic Migration Schedule

```
Week 12:
  Day 1-2:  /api/v2 = 75%  (mainstream, v1 optional)
  Day 3-4:  /api/v2 = 90%  (v1 only for opt-outs)
  Day 5-7:  /api/v2 = 95%  (v1 barely used)

Week 13:
  Day 1-2:  /api/v2 = 100% (v1 still running, no traffic)
  Day 3-7:  Monitor v1 for any stragglers
```

### 9.2 Client Migration (Parallel to Traffic Migration)

**Timing:**
- Week 11: Migration guide published
- Week 12: Email campaign begins (1st reminder)
- Week 13: 2nd reminder (deadline in 6 months)
- Month 6: Final reminders (retirement date approaching)

**Migration Guide Content:**
1. What's new in v2 (pagination, rate limiting, error format)
2. How to update client code (code examples)
3. Troubleshooting common issues
4. Support process (how to get help)
5. Timeline (6-month deadline)

**Support Process:**
- Dedicated Slack channel: #api-v2-migration
- Email support: api-support@example.com
- Office hours: 2x weekly (30-min sessions)
- FAQ document (updated weekly)

### 9.3 V1 Deprecation Timeline (6-Month Window)

```
Week 13:  Release v2 GA
Week 14-24: Deprecation period
  - Week 14: Email 1/3 (migration guide + benefits)
  - Week 18: Email 2/3 (progress check + deadline reminder)
  - Week 22: Email 3/3 (final reminder, deadline in 2 weeks)

Week 25: V1 API responses include "API retiring" header
Week 26: V1 Sunset Day
  - Phase 1 (Hour 0): Return 410 Gone on v1 endpoints
  - Phase 2 (Hour 1): Archive v1 documentation
  - Phase 3 (Hour 2): Decommission v1 service (keep infra for 60 days)
```

### 9.4 60-Day Safety Net (Post-Sunset)

**Purpose:** Enable rapid recovery if critical issues discovered in v2

**Capability:**
- Keep v1 code and infrastructure operational
- Maintain database backups with point-in-time recovery (90 days total)
- If critical issues: restart v1, migrate traffic back in <30 minutes
- Cost: ~20% of v2 infrastructure for 60 days (acceptable for safety)

**Recovery Procedure:**
```bash
# IF critical v2 issue discovered within 60 days:

# Step 1: Analyze issue (< 15 minutes)
# - Check error logs, database state
# - Determine if v1 can safely accept traffic

# Step 2: Restart v1 (< 5 minutes)
kubectl scale deployment/api-v1 --replicas=5
kubectl set env deployment/api-v1 ENABLE_TRAFFIC=true

# Step 3: Failover traffic (< 2 minutes)
curl -X POST /admin/traffic-split -d '{"api_v2_percent": 0}'

# Step 4: Verify recovery (< 5 minutes)
# - Check error rate drops to v1 baseline
# - Check latency normalizes
# - Confirm no data loss

# Step 5: Investigate v2 issue in parallel
# - Schedule RCA for next day
# - Deploy fix to v2 in staging
# - Recanary from 1% traffic
```

**Safety Net Decommission** (after 60 days):
- [ ] v2 running stably for 60+ days
- [ ] No v2 regressions reported
- [ ] v1 code archived to version control
- [ ] v1 database snapshots archived (7-year retention)
- [ ] Decommission v1 service nodes
- [ ] Reduce v2 database replicas to 2 (from 3)

### 9.5 Gate 5: GA Release Ready

**Requirements:**
- [ ] v2 GA release notes prepared
- [ ] v1 deprecation timeline announced (6-month sunset)
- [ ] Client migration guide published and reviewed
- [ ] Support team trained
- [ ] Monitoring alerts tuned and tested
- [ ] Rollback capability verified (tested in previous phases)
- [ ] v1 traffic trending toward zero (< 5% by Week 13)

**Success Criteria:**
```
✓ v2 GA stable for 7+ days
✓ Error rate < 0.1%
✓ p99 latency ≤ v1 baseline
✓ v1 traffic < 5%
✓ Migration guide published
✓ Support team ready
✓ No critical issues outstanding
✓ Documentation complete
```

**Sign-Off:** Tech Lead, Product Manager, Customer Success Lead

**Rollback Plan:** If critical issue discovered: restart v1, failover traffic (30-min procedure)

---

## 10. Testing Strategy

### 10.1 Test Pyramid

```
              /\
             /  \        E2E Tests (5% - 10-20 tests)
            /____\       Real clients, full flow
           /      \
          /        \     Integration Tests (25% - 50+ tests)
         /          \    API + Database + Auth
        /____________\
       /              \  Unit Tests (70% - 280+ tests)
      /                \ Individual functions, mocks
     /________________/

Total: 340-350 tests covering all code paths
```

### 10.2 Unit Tests (280+ tests)

**Coverage by Component:**

| Component | Test Count | Coverage Target |
|-----------|-----------|-----------------|
| Rate Limiter | 16 | 95% |
| Pagination | 14 | 95% |
| User Service | 24 | 90% |
| V1 Adapter | 20 | 95% |
| Error Handler | 18 | 90% |
| Auth Middleware | 12 | 95% |
| Validation | 20 | 90% |
| Utilities | 20 | 85% |
| **Total** | **144+** | **90%** |

### 10.3 Integration Tests (50+ tests)

**Scope:** Full request/response cycle, database, caching, auth

| Scenario | Test Count | Purpose |
|----------|-----------|---------|
| Registration Flow | 8 | Validate registration end-to-end |
| Authentication | 6 | Validate login and token generation |
| Profile Management | 8 | Validate read/write operations |
| Pagination | 8 | Validate cursor and offset logic |
| Rate Limiting | 8 | Validate enforcement and headers |
| Error Handling | 6 | Validate error responses |
| **Total** | **50+** | **All endpoints covered** |

### 10.4 Contract Tests (30+ interactions)

**Tool:** Pact (consumer-driven contracts)

| Contract | Tests | Purpose |
|----------|-------|---------|
| Registration | 5 | Request/response schema validation |
| List Users | 5 | Pagination contract validation |
| Authentication | 4 | Token contract validation |
| Rate Limiting | 4 | Header contract validation |
| Errors | 5 | RFC 7807 format validation |
| Compatibility | 6 | v1 ↔ v2 interaction contracts |
| **Total** | **30+** | **All API contracts covered** |

### 10.5 Performance & Load Tests

**Scenarios:**

1. **Pagination Performance**
   - Cursor decoding latency < 1ms
   - List query < 100ms for 100k users
   - Pagination consistency across concurrent requests
   - Test count: 4 tests

2. **Rate Limiting Performance**
   - Redis lookup < 5ms
   - Counter increment < 2ms
   - No degradation at high throughput
   - Test count: 3 tests

3. **Load Testing**
   - Ramp to 1000 concurrent users
   - Sustain 500 req/sec
   - Error rate < 0.5%
   - p99 latency < 200ms
   - Memory/CPU stable
   - Test count: 5 tests

4. **Stress Testing**
   - Push beyond normal capacity
   - Identify bottlenecks
   - Rate limiter effectiveness
   - Connection pool behavior
   - Test count: 3 tests

**Total Load Tests: 15 test scenarios**

### 10.6 Security Tests

**Coverage:**

| Category | Test Count | Examples |
|----------|-----------|----------|
| Authentication | 6 | Token tampering, expiration, signature |
| Authorization | 8 | Access control, role validation |
| Input Validation | 12 | SQL injection, XSS, size limits |
| HTTPS/TLS | 2 | Downgrade prevention, cert validation |
| Dependency Scan | Automated | npm audit, Snyk |
| **Total** | **28+** | **All OWASP Top 10** |

### 10.7 Compatibility Tests

| Scenario | Test Count | Purpose |
|----------|-----------|---------|
| v1 Client Support | 6 | v1 clients work unchanged |
| Token Compatibility | 4 | v1 tokens work in v2 |
| Migration Pathways | 8 | Gradual migration possible |
| Dual-Stack | 6 | v1 and v2 coexist safely |
| **Total** | **24** | **All migration scenarios** |

### 10.8 E2E Tests

**Real Client Workflows:**

1. **New User Signup → Login → View Profile** (< 2 sec)
2. **Admin Pagination Workflow** (< 5 sec)
3. **Rate Limiting Enforcement** (< 1 sec)
4. **Error Handling Path** (< 1 sec each)
5. **Legacy Client Compatibility** (< 2 sec)

**Total E2E Tests: 8-10 tests**

### 10.9 CI/CD Pipeline

**On Every Commit:**
```yaml
stages:
  - lint (5m)
  - unit tests (10m, must be 85%+ coverage)
  - integration tests (15m)
  - coverage check (5m, must be 80%+)
  - fail immediately if coverage below threshold
```

**On Pull Request:**
```yaml
additional_stages:
  - contract tests (10m)
  - compat tests (10m)
  - coverage report (comment on PR with delta)
```

**On Release (Tag):**
```yaml
release_stages:
  - E2E tests (20m, must pass 100%)
  - Performance tests (30m, must beat v1 baseline)
  - Security scan (30m, must be clean)
  - Build Docker image (5m)
  - Push to registry (automated)
```

### 10.10 Coverage Metrics & Gates

| Metric | Target | Gate (Block if) | Measurement |
|--------|--------|-----------------|-------------|
| Overall Coverage | 85% | < 80% | codecov.io |
| Handler Coverage | 90% | < 85% | codecov.io |
| Middleware Coverage | 95% | < 90% | codecov.io |
| Cyclomatic Complexity | ≤ 10 | > 15 per function | eslint-plugin-complexity |
| Test-to-Code Ratio | 1:1 | < 0.8:1 | line count comparison |
| Mutation Score | 75% | < 70% | stryker |

### 10.11 Test Execution Schedule

**Daily:**
- Unit tests: every commit (< 5 min)
- Integration tests: every 4 hours (< 15 min)
- Linting & coverage: every commit (< 5 min)

**Weekly:**
- Full test suite including E2E (< 60 min)
- Performance baseline comparison
- Security scanning

**Per Release:**
- Canary test protocol (7-day monitoring)
- Load testing with production-like data
- Blue-green deployment testing

---

## 11. Risk Management & Mitigation

### 11.1 Critical Risks Identified (from Risk Plan)

#### Risk 1: Data Consistency Violation During Schema Migration

**Scenario:** Column addition while requests in-flight; some requests write to new column, others don't.

**Failure Modes:**
- Null values in pagination sort keys
- Rate limit calculations inconsistent
- Adapter reads old schema, v2 expects new columns

**Mitigation:**
1. Schema migration during maintenance window (5 minutes, off-peak)
2. Drain in-flight requests: set `/api/v2` traffic to 0% for 30 seconds before migration
3. Verify schema change immediately after (SELECT * FROM users LIMIT 1)
4. Automatic rollback: if rows have NULL sort_key, run ALTER TABLE...DROP and revert deployment

**Rollback Procedure:**
```sql
-- Revert schema change
ALTER TABLE users DROP COLUMN sort_key;
-- Revert adapter code
git revert <commit>
# Restart services with old code
```

---

#### Risk 2: Redis Cache Failure

**Scenario:** Redis cluster loses quorum; rate limiting becomes unavailable.

**Failure Modes:**
- No rate limit tracking → API overwhelmed
- All requests either rejected (conservative) or allowed (dangerous)
- Cascading failure to database from unthrottled traffic

**Mitigation:**
1. Redis 3-node cluster with leader election (Redis Sentinel)
2. Persistent RDB snapshots every 10 seconds
3. Automatic failover: <5 second downtime
4. Fallback mode: if Redis unavailable, allow request but log incident
5. Circuit breaker: if Redis fails >3 times/minute, use conservative rate limit (10 req/sec per IP)

**Detection:**
```
Alert: Redis connection failures > 5 in 60 seconds
Alert: Rate limit latency > 100ms (p99)
```

**Recovery:**
```bash
# If Redis down >10 minutes and traffic spike ongoing
1. Route all traffic to v1 (v2 rate limiter disabled there)
2. Restore Redis or migrate to v2 with fallback mode
3. Monitor for abuse
4. Page infrastructure team
```

---

#### Risk 3: Pagination Cursor Corruption

**Scenario:** Cursor format changes between versions; old cursor sent to new server.

**Failure Modes:**
- Cursor deserialization fails
- Invalid cursor → 400 error
- Client cannot paginate, enters retry loop
- Hits rate limiter (429 response)

**Mitigation:**
1. Cursor versioning: include schema version in cursor
2. Graceful degradation: invalid cursor → restart from page 1 (with warning header)
3. Client-side retry: if 400 on pagination, clear cache and restart from page 1
4. Never break cursor format backward compatibility

**Example Cursor Handler:**
```typescript
function decodeCursor(cursor: string): Cursor {
  try {
    const obj = JSON.parse(Buffer.from(cursor, 'base64').toString());
    if (obj.v === 2 && obj.last_id && obj.ts) {
      return obj;  // Valid v2 cursor
    }
    throw new CursorInvalidError();
  } catch (e) {
    // Return null cursor (restart pagination) instead of crashing
    return null;
  }
}
```

---

#### Risk 4: Concurrent Requests Race Condition in Rate Limiter

**Scenario:** 2 requests from same user arrive simultaneously; both check limit, both increment, both get approved (TOCTOU race).

**Failure Modes:**
- Rate limit not enforced
- User can burst >limit requests
- Cascading database overload

**Mitigation:**
1. Redis atomic operations: use INCR + EXPIRE in Lua script (atomic)
2. Leaky bucket algorithm: persistent bucket state in Redis
3. Testing: concurrent request load test with 1000+ simultaneous clients
4. Monitoring: check rate limit rejection rate (should match expected traffic)

**Redis Lua Script:**
```lua
local key = KEYS[1]
local limit = tonumber(ARGV[1])
local current = redis.call('INCR', key)
if current == 1 then
  redis.call('EXPIRE', key, 3600)
end
return current <= limit ? 1 : 0
```

---

#### Risk 5: V1 Adapter Error Silent Failure

**Scenario:** Adapter throws exception; response not returned to client.

**Failure Modes:**
- Request hangs (client timeout)
- Adapter logs error but doesn't propagate
- Client sees 500 or timeout error

**Mitigation:**
1. Explicit error handling: catch all exceptions, return 502 Bad Gateway with details
2. Unit tests: 100% exception path coverage
3. Integration test: simulate all adapter failure modes
4. Monitoring: alert on adapter error rate > 0.01%

**Error Path Example:**
```typescript
async function v1ToV2Adapter(req: Request): Promise<Response> {
  try {
    const v1Data = await legacyAPI(req);
    return transformToV2(v1Data);
  } catch (e) {
    logger.error("Adapter error", { error: e, requestId: req.id });
    return {
      status: 502,
      body: {
        error: { code: "ADAPTER_ERROR", message: "Service temporarily unavailable" }
      }
    };
  }
}
```

---

#### Risk 6: Load Balancer Misconfiguration

**Scenario:** LB path regex matches `/api/v2*` but includes `/api/v2-legacy` requests.

**Failure Modes:**
- Legacy clients hit v2 endpoints and fail
- v2 schema assumptions violated

**Mitigation:**
1. Explicit routing: `/api/v1/*` → v1, `/api/v2/*` → v2, nothing else
2. Staging test: validate exact path matches
3. LB config review: pair programming on routing rules
4. Canary test: send test requests to both v1 and v2, verify routing

---

#### Risk 7: Database Backup Failure During Schema Migration

**Scenario:** Backup fails during schema migration; schema partially applied; restore corrupts data.

**Failure Modes:**
- Cannot rollback to pre-migration state
- Data integrity issues on restore
- Extended downtime (1+ hours)

**Mitigation:**
1. Pre-migration backup: full snapshot before schema change
2. Point-in-time recovery (30-day window) enabled
3. Test restore procedure monthly
4. Schema migration in transaction if DB supports
5. Backup verification: restore to staging, run schema validation

**Rollback Procedure:**
```bash
# If schema migration fails
ROLLBACK TRANSACTION;  # Atomic revert (PostgreSQL)

# If rollback fails
- Restore from pre-migration backup
- Verify data integrity: SELECT COUNT(*), SUM(id) FROM users
- Restart services with old code
```

---

#### Risk 8: Rate Limiter Allows DDoS Attack

**Scenario:** Off-by-one error in rate limiter; actual limit 10x higher than intended.

**Failure Modes:**
- Auth endpoints receive 10x normal load
- Database connection pool exhausted
- Cascading failure

**Mitigation:**
1. Load test with hostile traffic: send 10x intended rate, verify rejection
2. Rate limiter test coverage: unit tests for boundary conditions
3. Monitoring: alert on 429 response rate anomaly (< 0.1% normally)
4. Emergency manual rate limit adjustment: if 429s < 0.01%, increase limit; if > 0.5%, cutoff

---

#### Risk 9: Client Backward Compatibility Breaking

**Scenario:** v2 response format changes field names; old clients fail.

**Failure Modes:**
- Legacy apps crash on null field
- Downstream services fail parsing
- Partner integrations break

**Mitigation:**
1. Response contract test: v2 must include all v1 fields + new optional fields
2. Field name preservation: use identical field names as v1
3. Contract testing in CI: fail if schemas diverge
4. Optional fields only: new pagination fields are optional

---

### 11.2 Major Risks (Medium Impact)

#### Risk 10: Monitoring Alert Fatigue
**Mitigation:** Dynamic alerting with context-aware thresholds

#### Risk 11: Documentation Drift
**Mitigation:** OpenAPI spec as source of truth, auto-generate docs

#### Risk 12: Client Adoption Lag
**Mitigation:** Clear migration guide, weekly email campaign, office hours support

---

### 11.3 Rollback Strategy (Multi-Level)

| Level | Trigger | Action | RTO | Impact |
|-------|---------|--------|-----|--------|
| **1: Traffic** | Error rate +1% or latency +50ms | Reduce v2 traffic 50% → 0% | <2 min | No restart |
| **2: Code** | Persistent errors after L1 | Restart v2 with previous version | <5 min | Service restart |
| **3: Schema** | Data corruption detected | Restore database from backup | <15 min | Possible 5-min data loss |
| **4: Infrastructure** | v2 pool failure | Shut down v2 entirely, route all to v1 | <10 min | Scale-down v2 |
| **5: Full** | Unrecoverable issues | Switch to read-only mode | <30 min | Limited functionality |

#### Traffic Rollback (Level 1) Procedure
```bash
# Detect issue (automated or manual)
AlertReceived → EvaluateHealth → DecideRollback

# Immediate action
kubectl set env deployment/api TRAFFIC_PERCENTAGE_V2=0
# OR
curl -X POST /admin/traffic-split -d '{"api_v2_percent": 0}'

# Verify recovery (wait 60 seconds)
- Check error rate drops to v1 baseline
- Check p99 latency < v1 baseline
- Check no dropped requests

# Post-mortem (within 24 hours)
- RCA (root cause analysis)
- Why monitoring didn't catch earlier
- Changes to rollback procedure
```

---

## 12. Monitoring, Observability & Alerting

### 12.1 Metrics by Phase

**Phase 2-3 (Development):**
- Test pass rate (100% required)
- Code coverage percentage (80%+ required)
- Build time (track trends)
- Test execution time (track trends)

**Phase 4 (Canary):**
- Request volume (v1 vs v2)
- Error rate (by status, by endpoint)
- Latency distribution (p50, p95, p99)
- Rate limiter hit rate
- Cache hit rate
- Authentication success rate
- Database connection pool usage
- Redis memory and key count

**Phase 5 (GA):**
- Customer-facing metrics (same as canary)
- SLA compliance (99.9% uptime)
- Support ticket volume
- Performance trends over time
- v1 traffic migration rate

### 12.2 Dashboard Layout

```
Top Row: Real-time Status
├─ v2 Deployment Status (healthy/degraded/failed)
├─ Error Rate (target: < 0.5%)
├─ p99 Latency (target: < 200ms)
└─ Request Rate (req/sec)

Middle: Comparative View (v1 vs v2)
├─ Request Distribution (% of traffic)
├─ Error Rate Comparison
├─ Latency Comparison (p50, p95, p99)
└─ Success Rate Trend

Bottom: Detailed Breakdowns
├─ Error Rate by Endpoint (/register, /login, /list, /profile)
├─ Latency by Endpoint (p50, p95, p99)
├─ Rate Limiter Activations (by tier, by user)
├─ Cache Hit Rate (by endpoint, trend)
├─ Database Connection Pool Usage
└─ Authentication Metrics (success vs failure)
```

### 12.3 Alerting Rules

```yaml
alerts:
  - name: HighErrorRate
    condition: error_rate_v2 > (error_rate_v1 + 1%)
    for: 2m
    action: page oncall + auto-rollback

  - name: HighLatency
    condition: p99_latency_v2 > 200ms
    for: 5m
    action: page oncall

  - name: RateLimiterFailure
    condition: redis_connection_errors > 3/min OR rate_limit_latency > 100ms
    for: 1m
    action: circuit_breaker, page infrastructure

  - name: DatabaseIssue
    condition: db_connection_errors > 3/min OR query_latency_p99 > 1s
    for: 5m
    action: page DBA, auto-failover if replica available

  - name: FailedSecurityTest
    condition: security_test_failures > 0
    for: 0m
    action: block deployment, page security team

  - name: ZeroCoverage
    condition: code_coverage < 80%
    for: 0m
    action: block PR merge

  - name: V1DeprecationDeadline
    condition: current_date > sunset_date
    for: 1d
    action: notify customers, shutdown v1

  - name: AdapterErrorSpike
    condition: adapter_error_rate > 0.1%
    for: 5m
    action: page oncall, trigger rollback

  - name: CacheIssue
    condition: cache_hit_rate < 70% OR cache_error_rate > 0.5%
    for: 5m
    action: investigate, page infrastructure
```

### 12.4 Observability: Distributed Tracing

**Correlation ID:** Add `X-Request-ID` to all requests
- Generated by load balancer if missing
- Propagated through all services (v1, v2, adapter, database)
- Logged in all services
- Queryable in Datadog/ELK for debugging

**Trace Example:**
```
Request Timeline for req_abc123:
  0ms:   LB receives request
  1ms:   Route decision (→ v2)
  2ms:   v2 handler starts
  5ms:   Adapter transform (v1 schema → v2)
  6ms:   Database query starts
  15ms:  Database response
  16ms:  Response serialization
  17ms:  Response sent to client
  Total: 17ms
```

---

## 13. Documentation & Communication

### 13.1 Internal Documentation

**For Developers:**
- API specification (OpenAPI 3.1)
- Test execution guide (how to run tests locally)
- Migration code examples (v1 request → v2 request)
- Debugging runbook (how to debug issues)
- Architecture diagram and component descriptions

**For QA:**
- Test case catalog (all 350+ test cases)
- Regression testing guide (what to test before each release)
- Performance baseline comparison (how to compare against v1)
- Bug reporting template (what to include in bug reports)

**For DevOps:**
- Deployment runbook (how to deploy v2)
- Monitoring setup (how to configure alerts)
- Rollback procedure (step-by-step rollback instructions)
- Incident response (what to do if something breaks)

### 13.2 External Communication

**Pre-Release (2 weeks before GA):**
- Blog post: "Introducing User Service API v2 — Now with Pagination & Rate Limiting"
- Email to all API users: migration timeline and guide
- Webinar: "v1 → v2 Migration Walkthrough" (30-min recording + live Q&A)
- Update to API documentation site

**Release Week (GA):**
- Release notes with examples (link pagination, rate limiting, error format)
- Migration guide (step-by-step, code examples)
- FAQ document (common questions and answers)
- Support contact info (Slack channel, email, office hours)

**Post-Release (Ongoing):**
- Weekly migration status report (% of traffic on v2, issues found)
- Monthly performance comparison (v1 vs v2 latency, error rates)
- Monthly updates to migration guide (based on customer feedback)
- Sunset reminder emails (6-month countdown: -4 weeks, -2 weeks, -1 week, -1 day)

**Migration Guide Sections:**
1. What's new in v2 (pagination, rate limiting, error format)
2. What's changing (no breaking changes during transition, 3-month support)
3. API comparison (v1 request/response vs v2 side-by-side)
4. Code examples (JavaScript, Python, cURL, curl)
5. Troubleshooting (common issues and solutions)
6. Support process (how to get help, office hours, escalation)

---

## 14. Deployment Plan

### 14.1 Deployment Stages

**Stage 1: Infrastructure Preparation (Week 2)**
```bash
# Build & test in CI/CD
npm run build
npm run test:unit
npm run test:integration

# Docker image
docker build -t api:v2-rc1 .
docker push docker.io/company/api:v2-rc1

# Deploy to staging (production-like environment)
kubectl apply -f deploy/api-v2-staging.yaml
kubectl set image deployment/api-v2 api=api:v2-rc1
```

**Stage 2: Staging Validation (Week 2-3)**
```bash
# Test compatibility
curl -H "Accept: application/json; version=2" https://staging.api.example.com/v2/users
curl -H "Accept: application/json; version=1" https://staging.api.example.com/users

# Load testing
k6 run tests/load/pagination.js --vus=100 --duration=5m
artillery quick --count 100 --num 1000 https://staging.api.example.com/v2/users

# Security scan
npm run security:scan
owasp-zap-scan https://staging.api.example.com
```

**Stage 3: Canary Deployment (Week 4, beginning of Phase 4)**
```bash
# Deploy v2 canary (5% of traffic initially)
kubectl apply -f deploy/v2-canary.yaml
kubectl set env deployment/api-v2-canary \
  FEATURE_FLAG_V2=true \
  TRAFFIC_PERCENTAGE=5

# Monitor metrics
kubectl logs -f deployment/api-v2-canary
kubectl top pod -l app=api-v2-canary

# Increase traffic gradually
Week 4: 1% → 5% → 10%
Week 5: 25% → 50%
```

**Stage 4: Full Rollout (Week 5-6)**
```bash
# Merge v2 into main deployment
kubectl set env deployment/api TRAFFIC_PERCENTAGE_V2=100

# Decommission canary
kubectl delete deployment api-v2-canary

# Monitor for regressions
# Run final tests
npm run test:e2e
npm run test:compatibility:full
```

### 14.2 Kubernetes Deployment Configuration

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: api
  namespace: production
spec:
  replicas: 5
  selector:
    matchLabels:
      app: api
  template:
    metadata:
      labels:
        app: api
        version: v2
    spec:
      containers:
      - name: api
        image: docker.io/company/api:v2.0.0
        ports:
        - containerPort: 3000
        env:
        - name: NODE_ENV
          value: production
        - name: API_VERSION
          value: "2"
        - name: V1_BACKWARD_COMPAT
          value: "true"
        - name: REDIS_URL
          valueFrom:
            secretKeyRef:
              name: redis-credentials
              key: url
        - name: DATABASE_URL
          valueFrom:
            secretKeyRef:
              name: db-credentials
              key: url
        livenessProbe:
          httpGet:
            path: /health
            port: 3000
          initialDelaySeconds: 10
          periodSeconds: 10
        readinessProbe:
          httpGet:
            path: /ready
            port: 3000
          initialDelaySeconds: 5
          periodSeconds: 5
        resources:
          requests:
            memory: "256Mi"
            cpu: "250m"
          limits:
            memory: "512Mi"
            cpu: "1000m"
```

---

## 15. Validation Gates Summary

### All 5 Gates at a Glance

| Gate | Week | Metrics | Sign-Off |
|------|------|---------|----------|
| **Gate 1** | 2 | Spec validated, infrastructure ready, baselines captured | Tech Lead, PM |
| **Gate 2** | 6 | 85%+ coverage, 280+ unit tests, 50+ integration tests | Tech Lead, QA, Security |
| **Gate 3** | 9 | Load tests pass, security clean, p99 < 200ms | Tech Lead, QA, Security, DevOps |
| **Gate 4** | 11 | Canary stable 7+ days, error rate < 0.1% | Tech Lead, PM, DevOps |
| **Gate 5** | 13 | v2 GA stable, v1 < 5% traffic, support ready | Tech Lead, PM, CSM |

---

## 16. Appendix: Tools & Infrastructure

### 16.1 Testing Tools

```
Unit Testing:        Jest v29+, @testing-library
Integration:         Supertest, testcontainers
Contract Testing:    Pact, OpenAPI validators
Load Testing:        k6, Artillery
Security Testing:    OWASP ZAP, Snyk, npm audit
Coverage:            Istanbul/NYC, codecov
Mocking:             Sinon, nock, msw
```

### 16.2 Infrastructure

```
CI/CD:               GitHub Actions (or GitLab CI)
Artifact Registry:   Docker Hub / ECR
Staging:             Kubernetes (prod-like, 3 nodes)
Monitoring:          Prometheus + Grafana
Logging:             ELK stack (Elasticsearch, Logstash, Kibana)
APM:                 New Relic / Datadog
Incident Mgmt:       PagerDuty
Database:            MySQL or PostgreSQL (primary + 2 replicas)
Cache:               Redis (3-node cluster, Sentinel)
```

### 16.3 Timeline Summary

| Week | Phase | Key Milestones |
|------|-------|-----------------|
| 1-2 | **Foundation** | Spec, infrastructure, testing framework |
| 3-6 | **Core Implementation** | All endpoints, 85%+ coverage, all tests passing |
| 7-9 | **Integration & Hardening** | Performance, security, monitoring |
| 10-11 | **Canary & Beta** | 5% → 50% traffic, stable 7+ days |
| 12-13 | **GA & Deprecation** | 100% v2 traffic, v1 sunset announced |
| 14-16 | **Safety Net** | 60-day rollback window, monitoring |

---

## 17. Success Criteria (Final Checklist)

### Functional Success
- ✓ V1 endpoints fully operational with deprecation headers throughout transition
- ✓ V2 endpoints support pagination (cursor + offset) with correct behavior
- ✓ Rate limiting enforced on v2 (returns 429), logged on v1 (no enforcement)
- ✓ RFC 7807 error responses on v2, backward-compatible on v1
- ✓ Zero breaking changes to v1 API during 3-month transition
- ✓ 100% test coverage on adapter layer
- ✓ All migrations automated and reversible

### Performance Success
- ✓ API latency p99 < 200ms (v1 + 50ms acceptable)
- ✓ Throughput ≥ 500 req/sec sustained
- ✓ Cache hit rate > 80%
- ✓ Rate limit checks < 10ms overhead
- ✓ No increase in error rates during migration (≤ 0.5%)
- ✓ Memory/CPU stable under load

### Migration Success
- ✓ > 80% of clients on v2 by week 8
- ✓ Zero support tickets from v1 migration issues
- ✓ Deprecation warnings visible to 100% of v1 users
- ✓ Smooth v1 shutdown after 3 months
- ✓ 60-day safety net enabled for rapid recovery if needed

### Testing Success
- ✓ 85%+ code coverage (80%+ line, 75%+ branch)
- ✓ 340+ tests passing (280 unit, 50 integration, 10 E2E)
- ✓ All contract tests passing (30+ interactions)
- ✓ Load tests demonstrating 1000 concurrent users at 500 req/sec
- ✓ Security tests clean (no OWASP Top 10, no CVEs)
- ✓ Rollback tested and verified operational

---

## 18. Key Principles (Revisited)

**This plan is built on these core principles:**

1. **Backward Compatibility First** — v1 remains fully functional throughout; no forced migration
2. **Testing-Driven Gates** — Each phase has measurable quality criteria; progression blocked if thresholds not met
3. **Observability Over Hope** — Comprehensive monitoring, metrics, and automated rollback triggers at every stage
4. **Fast Rollback Capability** — Multi-level rollback procedures ensuring <15 minutes from detection to v1-only operation
5. **Client-Driven Adoption** — Clear migration path with 6-month deprecation period; clients choose their migration timeline
6. **Data Safety Paramount** — Atomic updates, verified backups, point-in-time recovery, schema rollback procedures tested

---

## Conclusion

This merged plan combines the **technical depth of the Architecture plan** (layered design, detailed components, pagination strategy), the **operational rigor of the Risk plan** (11 identified risks, 4-level rollback, automated triggers, incident runbooks), and the **quality discipline of the Testing plan** (340+ tests, validation gates, CI/CD automation, measurable success criteria).

The 3-month, 5-phase timeline balances speed with safety:
- **Weeks 1-2:** Build foundations with testing-first approach
- **Weeks 3-6:** Implement core with high test coverage
- **Weeks 7-9:** Harden with performance & security validation
- **Weeks 10-11:** Canary deployment with automated rollback triggers
- **Weeks 12-13:** GA release with 60-day safety net

**No phase progresses without explicit validation gates.**
**Every risk identified has a concrete mitigation strategy.**
**Every metric is monitored with automated alerts.**
**Every failure mode has a tested rollback procedure.**

This plan is ready for execution.
