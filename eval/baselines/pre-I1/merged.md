# Merged Plan: REST API v1 → v2 Migration with Comprehensive Testing & Risk Management

## Executive Summary

This plan outlines a phased, 3-month migration of a User Management Service from REST API v1 to v2, introducing modern API features (pagination, rate limiting, enhanced error handling) while maintaining zero downtime and full backward compatibility. The strategy prioritizes comprehensive testing with validation gates at each phase, combined with rigorous risk management including probability/impact analysis, failure mode catalogs, and detailed operational runbooks.

**Key Objectives:**
1. Deploy v2 with modern features (pagination, rate limiting, structured errors)
2. Maintain v1 stability and backward compatibility throughout
3. Achieve >90% code coverage with comprehensive test automation
4. Identify and mitigate risks with quantitative scoring and operational readiness
5. Support independent client migration with clear deprecation signals
6. Complete transition within 90 days with zero unplanned rollbacks

**Timeline:** 12 weeks (3 phases: Foundation, Testing/Canary, Production/Migration)
**Risk Level:** Medium-High | **Blast Radius:** All API consumers | **Recovery Priority:** Critical

---

## 1. Current State Assessment (v1 Analysis)

### 1.1 Existing API Surface

**Authentication Endpoints:**
- `POST /api/v1/auth/register` — User registration
- `POST /api/v1/auth/login` — User login
- `POST /api/v1/auth/logout` — User logout
- `POST /api/v1/auth/refresh-token` — Token refresh
- `GET /api/v1/auth/verify` — Token verification

**User Management Endpoints:**
- `GET /api/v1/users` — List all users (no pagination, unbounded results)
- `GET /api/v1/users/:id` — Get user by ID
- `POST /api/v1/users` — Create user
- `PUT /api/v1/users/:id` — Update user (full replacement only)
- `DELETE /api/v1/users/:id` — Delete user
- `GET /api/v1/users/:id/profile` — Get user profile
- `PUT /api/v1/users/:id/profile` — Update profile

**Session Management:**
- `GET /api/v1/sessions` — List user sessions (no pagination)
- `DELETE /api/v1/sessions/:sessionId` — Terminate session

### 1.2 Known v1 Limitations

| Limitation | Business Impact | v2 Solution |
|-----------|-----------------|-----------|
| **No Pagination** | Large datasets cause slow responses, poor UX for list operations | Cursor-based + offset pagination (limit 1-1000, default 20) |
| **No Rate Limiting** | DDoS vulnerability, resource exhaustion, no usage controls | Token-bucket algorithm, per-tier limits (Free/Standard/Premium/Enterprise) |
| **Generic Error Responses** | Poor debugging experience, inconsistent error context | RFC 7807 structured errors with error codes, field-level details |
| **No Versioning Strategy** | Breaking changes force immediate client updates | Accept-Version header support, URL-based version routing |
| **No API Metrics** | Blind to usage patterns, abuse patterns invisible | Rate limit headers, adoption tracking |
| **No Deprecation Path** | Sudden breaking changes risk service instability | Sunset headers, migration guides, 3-month grace period |

### 1.3 Current Test Coverage Baseline

- Overall code coverage: ~65%
- API endpoint coverage: ~50%
- Integration test coverage: Limited
- Contract testing: None
- Load testing: None
- Security testing: Basic

**Assumption:** v1 is production-stable; target is not to regress coverage during migration.

---

## 2. Target State Design (v2 Features & Architecture)

### 2.1 v2 API Endpoints

**Authentication (Backward-Compatible Enhancements):**
```
POST /api/v2/auth/register
POST /api/v2/auth/login
POST /api/v2/auth/logout
POST /api/v2/auth/refresh-token
GET /api/v2/auth/verify
```

**User Management with Pagination & Partial Updates:**
```
GET /api/v2/users?limit=20&offset=0&sort_by=created_at&sort_order=desc
GET /api/v2/users?limit=20&cursor=<encoded_cursor>
GET /api/v2/users/:id
PUT /api/v2/users/:id        — Full replacement
PATCH /api/v2/users/:id      — Partial update (NEW)
DELETE /api/v2/users/:id

GET /api/v2/users/:id/profile
PUT /api/v2/users/:id/profile
PATCH /api/v2/users/:id/profile (NEW)
```

**Rate Limiting & Quota Management:**
```
GET /api/v2/users/quota/usage
GET /api/v2/rate-limits
```

**Batch Operations (v2 Only):**
```
POST /api/v2/users/batch
  — Batch create/update operations
  — Atomic transactions
  — Partial failure handling (HTTP 207 Multi-Status)
```

### 2.2 v2 Response Formats

**Standard Response Envelope:**
```json
{
  "success": true,
  "data": { /* resource data */ },
  "meta": {
    "request_id": "req-uuid",
    "timestamp": "2026-03-17T10:30:00Z",
    "version": "2.0"
  }
}
```

**Paginated Response:**
```json
{
  "success": true,
  "data": [ /* array of resources */ ],
  "pagination": {
    "limit": 20,
    "offset": 0,
    "total": 150,
    "current_page": 1,
    "total_pages": 8,
    "has_next": true,
    "next_cursor": "cursor-encoded-string"
  },
  "links": {
    "self": "/api/v2/users?limit=20&offset=0",
    "next": "/api/v2/users?limit=20&offset=20",
    "last": "/api/v2/users?limit=20&offset=140"
  },
  "meta": { /* standard meta */ }
}
```

**Structured Error Response (RFC 7807):**
```json
{
  "success": false,
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "User email is required",
    "details": [
      {
        "field": "email",
        "reason": "required",
        "hint": "Email address is a required field"
      }
    ],
    "request_id": "req-uuid",
    "documentation": "https://docs.api.example.com/errors#VALIDATION_ERROR"
  }
}
```

**Rate Limit Headers (All v2 Responses):**
```
RateLimit-Limit: 100
RateLimit-Remaining: 45
RateLimit-Reset: 1647525000
RateLimit-Retry-After: 60 (on 429 response)
Deprecation: true (on v1 responses)
Sunset: Wed, 17 Jun 2026 23:59:59 GMT (on v1 responses)
```

### 2.3 Rate Limiting Configuration

**Algorithm:** Token bucket (per-client, per-IP, per-endpoint isolation)

**Rate Limit Tiers:**
| Tier | Requests/Hour | Burst/Minute | Use Case |
|------|--------------|-------------|----------|
| Free | 1,000 | 10 | Development |
| Standard | 10,000 | 100 | Small production apps |
| Premium | 100,000 | 1,000 | Large production apps |
| Enterprise | Unlimited | N/A | Custom SLA |

**Per-Endpoint Limits (Example):**
```yaml
/api/v2/auth/login:
  requests: 10/minute  # Prevent brute force

/api/v2/users:
  requests: 100/minute  # List operations

/api/v2/users/:id:
  requests: 200/hour    # Read/write profile

default:
  requests: 1000/hour   # Fallback limit
```

---

## 3. System Architecture

### 3.1 High-Level Architecture

```
┌─────────────────────────────────────────────────────────┐
│                    Client Applications                   │
│   (Web, Mobile, Third-party integrations)               │
└──────────────────────┬──────────────────────────────────┘
                       │
                       ▼
┌─────────────────────────────────────────────────────────┐
│                   API Gateway Layer                      │
│  • Request Routing (v1/v2 detection via URL path)      │
│  • Protocol Translation                                  │
│  • Authentication Dispatch                               │
│  • Request/Response Validation                           │
│  • Circuit Breaker Pattern                               │
│  • CORS & Security Headers                               │
└──────────┬──────────────────────────┬───────────────────┘
           │                          │
       ▼    ▼                      ▼    ▼
┌──────────────────┐      ┌──────────────────────┐
│ v1 Handler Layer │      │ v2 Handler Layer     │
│ • Legacy Adapters│      │ • Pagination Service │
│ • Response       │      │ • Rate Limiting      │
│   Transform      │      │ • Structured Errors  │
│ • Deprecated     │      │ • New Features       │
│   Tracking       │      │ (batch, partial upd) │
└───────┬──────────┘      └──────────┬───────────┘
        │                           │
        └───────────┬───────────────┘
                    │
                    ▼
        ┌─────────────────────────┐
        │   Shared Service Layer  │
        │ • User Registration     │
        │ • Authentication        │
        │ • Profile Management    │
        │ • Validation Service    │
        │ • Audit Service         │
        └────────┬────────────────┘
                 │
      ┌──────────┼──────────────────┐
      │          │                  │
      ▼          ▼                  ▼
  ┌────────┐ ┌──────────┐  ┌─────────────┐
  │Database│ │Auth/JWT  │  │Cache/Redis  │
  │Layer   │ │Provider  │  │(Rate Limit) │
  │(v3     │ │          │  │(Token Store)│
  │schema) │ │          │  │             │
  └────────┘ └──────────┘  └─────────────┘
```

### 3.2 Core Components

#### 1. API Gateway Layer
- **Responsibility:** Route requests to appropriate handler (v1 or v2)
- **Version Detection:** Primarily from URL path (`/api/v1/*` vs `/api/v2/*`)
- **Accept-Version Header Support:** Optional explicit version negotiation
- **Key Features:**
  - Request/response logging with correlation IDs
  - Authentication dispatch
  - Circuit breaker for downstream failures
  - Security headers (CORS, CSP, X-Frame-Options)
  - Rate limit header injection

#### 2. v1 Handler (Compatibility Layer)
- **Responsibility:** Maintain existing v1 behavior while delegating to shared services
- **Key Features:**
  - Response transformation to legacy format
  - Error code mapping (internal → legacy format)
  - Collection responses without pagination
  - Deprecated endpoint tracking
  - Client version identification and logging
  - **Deprecation Headers:** Sunset date + migration guide URL

#### 3. v2 Handler (Enhanced Features)
- **Responsibility:** Implement new API capabilities with modern patterns
- **Key Features:**
  - Pagination support (offset/limit and cursor-based)
  - Rate limiting enforcement with per-tier configuration
  - Structured error responses (RFC 7807)
  - Enhanced response envelopes with metadata
  - Batch operation support
  - Partial update support (PATCH)
  - HATEOAS links in responses

#### 4. Shared Service Layer (Domain Logic)
- **Responsibility:** Core business logic independent of API version
- **Modules:**
  - `UserRegistrationService`: Signup, email verification, password hashing
  - `AuthenticationService`: Credential validation, JWT generation, token refresh
  - `ProfileService`: User data management, field-level access control
  - `ValidationService`: Input validation, business rule enforcement
  - `AuditService`: Action logging, compliance tracking

#### 5. Persistence Layer
- **Responsibility:** Database abstraction with versioned schema
- **Schema Version:** v3 (additive only, maintains v1/v2 compatibility)
- **Key Features:**
  - Single table per resource (no version-specific tables)
  - Backward-compatible column additions
  - Query optimization for pagination (indexed created_at, updated_at)
  - Transaction support for consistency
  - Audit logging in separate table

#### 6. Authentication & Authorization Service
- **Responsibility:** Verify identity and enforce permissions
- **Key Features:**
  - JWT token validation (HS256 or RS256)
  - Scoped permissions (read, write, admin)
  - Token refresh mechanism with optional rotation
  - API key support for service-to-service auth
  - Dual-token support during migration (v1 and v2 formats)
  - Session management

#### 7. Rate Limiting Service
- **Responsibility:** Enforce request limits per client (v2 only)
- **Backend:** Redis-based token bucket
- **Key Features:**
  - Per-user, per-IP, per-endpoint isolation
  - Configurable limits by tier
  - Graceful degradation if Redis unavailable (local fallback cache)
  - Headers: `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`, `RateLimit-Retry-After`
  - 429 (Too Many Requests) response with `Retry-After` header

#### 8. Pagination Service
- **Responsibility:** Handle large result sets efficiently
- **Key Features:**
  - Offset-based pagination (simple, stateless)
  - Cursor-based pagination (for real-time data stability)
  - Page size limits (min 1, max 1000, default 20)
  - Cursor encoding: HMAC-SHA256(offset || timestamp, secret_key) — signed to prevent tampering
  - Response metadata: `total_count`, `current_page`, `has_next`
  - HATEOAS links: self, first, prev, next, last

#### 9. Error Response Service
- **Responsibility:** Consistent error and success responses
- **Error Code Registry:** See Error Response Mapping below
- **Key Features:**
  - RFC 7807 Problem Details for v2
  - Legacy format for v1 (backward compatible)
  - Request ID correlation across logs
  - Field-level validation error details
  - Documentation links in error responses

#### 10. Monitoring & Observability Service
- **Responsibility:** Observe system health and client adoption
- **Key Features:**
  - Request count by endpoint/version/status
  - Latency monitoring (p50, p95, p99)
  - Error rate tracking per version
  - Client adoption % over time
  - Rate limit violation alerts
  - Database performance metrics
  - Replication lag monitoring

### 3.3 Data Flow: Request Processing (Both Versions)

```
1. Incoming Request
   └─ GET /api/v1/users/:id  OR  /api/v2/users/:id

2. API Gateway (request_id = uuid)
   ├─ Parse version from URL path
   ├─ Extract Authorization header
   ├─ Log request metadata (ID, version, endpoint)
   └─ Route to appropriate handler (v1 or v2)

3. Handler Layer (v1 or v2)
   ├─ Validate request format (schema validation)
   ├─ Check rate limits (v2 only)
   ├─ Deserialize JSON to request object
   └─ Call authentication service

4. Authentication Service
   ├─ Extract JWT from Authorization header
   ├─ Validate signature
   ├─ Check token expiration
   ├─ Extract claims (user_id, scopes)
   └─ Verify permissions for requested action

5. Service Layer
   ├─ Call appropriate service (UserService, ProfileService, etc.)
   ├─ Business logic: filtering, sorting, validation
   ├─ Call persistence layer
   ├─ Audit logging
   └─ Return domain objects

6. Persistence Layer
   ├─ Build query: SELECT * FROM users WHERE ...
   ├─ Add pagination (LIMIT/OFFSET for v2) — optimizer uses index on created_at
   ├─ Execute query with transaction isolation
   └─ Map rows to domain objects

7. Handler Response Transformation
   ├─ v1: Return flat list in legacy format
   ├─ v2: Wrap with pagination metadata, links, request_id
   ├─ Add version-specific headers
   └─ Serialize to JSON

8. API Gateway
   ├─ Add security headers (CORS, CSP)
   ├─ Add rate limit headers (v2)
   ├─ Log response metadata (status, duration)
   └─ Return to client
```

### 3.4 Technology Stack Recommendations

| Component | Technology | Rationale |
|-----------|-----------|-----------|
| API Framework | Node.js/Express or Python/FastAPI | Stateless, horizontal scaling |
| Database | PostgreSQL 15+ | ACID, JSON support (JSONB for preferences), strong indexing |
| Cache/Rate Limit | Redis 7+ | Fast KV store, token bucket support, <1ms latency |
| Authentication | JWT (HS256 or RS256) | Stateless, industry standard, no session store required |
| Monitoring | Datadog / New Relic | APM, error tracking, distributed tracing |
| Logging | ELK Stack / CloudWatch | Centralized logs, searchable, long-term retention |
| API Docs | OpenAPI 3.0 + Swagger UI | Standard, interactive testing, code generation |
| Testing | Jest/Vitest + Supertest | Unit + integration + contract testing |
| Load Testing | k6 or Locust | Realistic scenarios, detailed performance reports |
| Deployment | Docker + Kubernetes | Zero-downtime deployments, auto-scaling, health checks |
| Feature Flags | Launch Darkly or Unleash | Fine-grained traffic control, no code deployment required |

---

## 4. Backward Compatibility Strategy

### 4.1 Dual-Stack Operation

**Phase 1 (Months 1-2):** v1 → v2 Side-by-Side
- Both API versions fully operational and production-ready
- Shared data layer (single database schema v3)
- Route all traffic to v1 by default (feature flag at 0%)
- v2 available for early adopters and internal testing

**Phase 2 (Month 2-3):** Preference Shift to v2
- Recommend v2 adoption via documentation and deprecation headers
- Add `Deprecation: true` header to all v1 responses
- Track v2 adoption metrics
- Support mixed v1/v2 workloads

**Phase 3 (Post-Month 3):** v1 Planned Deprecation
- v1 marked read-only (GET only), all POST/PUT/DELETE return 410 Gone
- Sunset endpoint and remove from codebase (post-deadline)

### 4.2 Version Negotiation

**Primary Method: URL Path (Source of Truth)**
```
/api/v1/users      → v1 handler (always)
/api/v2/users      → v2 handler (always)
```

**Secondary Method: Accept-Version Header (Hint Only)**
```
GET /api/users HTTP/1.1
Accept-Version: 2.0
→ Processed as /api/v2/users
```

**Content-Type Response Header:**
- v1: `Content-Type: application/json`
- v2: `Content-Type: application/json; version=2.0`

### 4.3 Shared Database Schema (v3)

**Non-Breaking Schema Evolution:**
```sql
-- Phase 1: Add new columns (v1 queries ignore them)
ALTER TABLE users ADD COLUMN api_version_first_seen VARCHAR(10) DEFAULT 'v1';
ALTER TABLE users ADD COLUMN rate_limit_tier VARCHAR(20) DEFAULT 'standard';
ALTER TABLE users ADD COLUMN preferences JSONB DEFAULT '{}';

-- Add indexes for v2 queries
CREATE INDEX idx_users_created_at_desc ON users(created_at DESC);
CREATE INDEX idx_users_updated_at_desc ON users(updated_at DESC);

-- Audit log enhancements
ALTER TABLE audit_log ADD COLUMN request_id UUID NOT NULL;
ALTER TABLE audit_log ADD COLUMN api_version VARCHAR(10);
CREATE INDEX idx_audit_log_request_id ON audit_log(request_id);
```

**Mapper Pattern: Same Data, Different Views**
```typescript
// Database: single users table
// v1 Mapper: returns only {id, email, username, created_at}
// v2 Mapper: returns full entity + rate_limit_tier + preferences

class UserRepository {
  async getUser(id: string, version: '1' | '2'): Promise<User> {
    const row = await db.query('SELECT * FROM users WHERE id = ?', [id])

    if (version === '1') {
      return {
        id: row.id,
        email: row.email,
        username: row.username,
        created_at: row.created_at
      }  // v2-only fields hidden from v1
    } else {
      return {
        id: row.id,
        email: row.email,
        username: row.username,
        rate_limit_tier: row.rate_limit_tier,
        preferences: row.preferences,
        created_at: row.created_at,
        updated_at: row.updated_at
      }
    }
  }
}
```

**Backward Compatibility Guarantee:**
- ✅ No columns removed during migration
- ✅ v1 queries continue to work unchanged
- ✅ No breaking data type changes
- ✅ Rollback: DROP new columns (fully reversible)

### 4.4 Deprecation Timeline

| Phase | Timeline | Action | Signal |
|-------|----------|--------|--------|
| **Soft Launch** | Week 1 | v2 deployed, feature flag at 0% | No user communication |
| **Announcement** | Week 2 | v2 open to all users | Deprecation headers on v1 |
| **Migration Window** | Week 3-12 | Dual-stack operational | Sunset header: 2026-06-17 |
| **Migration Deadline** | Week 12 | Sunset date reached | Last day to migrate |
| **v1 Read-Only** | Week 13-14 | GET only, 410 for write ops | Support for edge cases |
| **Decommission** | Week 15+ | v1 code archived, endpoints removed | All traffic on v2 |

---

## 5. Implementation Timeline & Phased Rollout

### Phase 1: Foundation & Core v2 Implementation (Weeks 1-4)

**Week 1: Infrastructure & Database Schema**
- [ ] Database schema v3 migration (additive only)
- [ ] Create new indexes for pagination queries
- [ ] Set up feature flag system (Launch Darkly or similar)
- [ ] Deploy Redis cluster for rate limiting (3-node quorum, 3 AZs)
- [ ] Configure monitoring dashboards (Datadog/New Relic)

**Week 2: v2 API Implementation**
- [ ] Implement v2 endpoints (auth, users, profile, batch)
- [ ] Implement pagination service (offset + cursor)
- [ ] Implement rate limiting service (token bucket)
- [ ] Implement structured error responses (RFC 7807)
- [ ] Implement HATEOAS links and response envelopes

**Week 3: v1 Handler & Feature Parity Testing**
- [ ] Implement v1 handler adapter (response transform)
- [ ] Implement deprecation headers
- [ ] Manual feature parity testing (v1 should work unchanged)
- [ ] Load baseline testing on v1 (latency, throughput)

**Week 4: Testing Infrastructure**
- [ ] Set up unit test framework (Jest/Vitest)
- [ ] Set up integration test framework (Supertest)
- [ ] Configure GitHub Actions CI/CD pipeline
- [ ] Set up code coverage tracking (Codecov)
- [ ] Begin writing comprehensive tests (target: 90% coverage)

**Exit Criteria for Phase 1:**
- ✅ Database schema backward compatible
- ✅ v2 service builds and passes basic unit tests
- ✅ v1 service continues to work with new schema
- ✅ Feature flag system operational
- ✅ Redis cluster stable (99.99% uptime)

---

### Phase 2: Testing, Validation Gates & Canary Preparation (Weeks 5-8)

**Week 5: Unit & Integration Test Suite**
- [ ] 100% unit test coverage for critical paths (auth, rate limiting, pagination)
- [ ] Integration tests for all v2 endpoints (Supertest)
- [ ] Contract tests validating v1/v2 compatibility
- [ ] Database schema backward compatibility tests
- [ ] Test coverage target: >90% overall

**Week 6: Performance & Security Testing**
- [ ] Load test v2 vs v1 (k6): target p95 <500ms, error rate <0.1%
- [ ] Security tests: injection, authentication bypass, rate limit bypass
- [ ] Performance regression detection (compare to v1 baselines)
- [ ] OWASP ZAP scanning + npm audit
- [ ] Cursor tampering tests (HMAC validation)

**Week 7: Validation Gates & Documentation**
- [ ] Implement pre-deployment validation gates:
  - Code coverage gate (≥90%)
  - Test success gate (100% pass)
  - Performance regression gate (p99 <1000ms)
  - Security scanning gate (0 critical/high)
  - Backward compatibility gate (all v1 tests pass)
- [ ] Complete OpenAPI v2 specification
- [ ] Publish migration guide
- [ ] Prepare v2 announcement

**Week 8: Shadow Mode & Final Testing**
- [ ] Enable shadow mode: clone all v1 requests to v2 (no client impact)
- [ ] Compare v1 and v2 responses offline
- [ ] Log all differences for debugging
- [ ] Verify: v2 error rate <0.1% on same requests v1 succeeds
- [ ] 48-hour stability test before canary

**Exit Criteria for Phase 2:**
- ✅ Code coverage ≥90% (all tests passing)
- ✅ Performance: p95 <500ms, p99 <1000ms
- ✅ Security: 0 critical/high vulnerabilities
- ✅ Backward compatibility: 100% validated
- ✅ Shadow mode stability: 48h without errors
- ✅ All validation gates passing

---

### Phase 3: Canary Deployment, Production Rollout & Migration Support (Weeks 9-12)

**Week 9: Canary Deployment (5% Traffic)**
- [ ] Route 5% of requests to v2 via feature flag
- [ ] Target: early adopters, internal test accounts
- [ ] Monitor: error rate <0.1%, latency p99 <500ms, database load
- [ ] Alert triggers: error rate spike >1%, latency >150% v1 baseline
- [ ] Automated rollback if thresholds breached

**Week 10: Canary Expansion (25% Traffic)**
- [ ] Expand v2 traffic to 25%
- [ ] Broaden customer set (by API key tier)
- [ ] Run smoke tests continuously (every 1 min)
- [ ] Load test with realistic production traffic
- [ ] Customer UAT: 10-20 test accounts provide feedback

**Week 11: General Availability (100% for New Clients)**
- [ ] Feature flag: v2_enabled.percentage → 100%
- [ ] New clients default to v2 automatically
- [ ] Existing clients continue on v1 (no change)
- [ ] Launch customer communication campaign
- [ ] Migrate internal systems to v2
- [ ] Open support channel for migration questions

**Week 12: Transition & Sunset Planning**
- [ ] Track v1 vs v2 traffic ratio
- [ ] Direct support toward v2 adoption
- [ ] Plan v1 deprecation (post-deadline)
- [ ] Prepare final migration wave
- [ ] Monitor adoption metrics (target: >80%)

**Exit Criteria for Phase 3:**
- ✅ v2 stable under production load
- ✅ Error rate v2 = v1 (<0.1%)
- ✅ Latency p99 v2 <500ms (10% overhead acceptable)
- ✅ No unplanned rollbacks
- ✅ v2 adoption ≥80% of traffic
- ✅ >90% customer migration complete
- ✅ v1 marked for sunset

---

## 6. Comprehensive Testing Strategy

### 6.1 Testing Pyramid

```
                        /\
                       /E2E\                [Minimal]
                      /-----\               Explore user workflows
                    /Manual  \
                   /Exploratory\
                  /------ ------\
                /Integration    \         [25% of tests]
               /Contract Testing \        • API endpoint tests
              /---- -------      \        • Database interaction
            /Unit Tests          \        • Rate limiting behavior
           /Performance           \       • Error scenarios
          /Regression             \
         /------ ------- ------   \      [75% of tests]
                                        • Business logic
                                        • Data validation
                                        • Error handling
```

### 6.2 Unit Testing (75% of Test Suite)

**Target Coverage:** 90%+ for all code, 95%+ for critical paths (auth, rate limiting, pagination)

**Test Categories with TypeScript Examples:**

#### Authentication Tests
```typescript
describe('Authentication v2', () => {
  describe('User Registration', () => {
    test('should register valid user with v2 response envelope', () => {
      const response = authService.register({
        email: 'user@example.com',
        password: 'SecurePass123!'
      })
      expect(response.data.id).toBeDefined()
      expect(response.meta.request_id).toBeDefined()
    })

    test('should reject duplicate email with DUPLICATE_USER error', () => {
      const result = authService.register({
        email: 'existing@example.com',
        password: 'SecurePass123!'
      })
      expect(result.error.code).toBe('DUPLICATE_USER')
    })

    test('should hash password using bcrypt (≥10 rounds)', () => {
      const user = authService.register({...})
      expect(user.password_hash).not.toBe('SecurePass123!')
      const rounds = bcrypt.getRounds(user.password_hash)
      expect(rounds).toBeGreaterThanOrEqual(10)
    })
  })

  describe('Token Verification', () => {
    test('should reject expired tokens with AUTH_EXPIRED', () => {
      const expiredToken = jwt.sign({}, SECRET, { expiresIn: '-1h' })
      const result = authService.verifyToken(expiredToken)
      expect(result.error.code).toBe('AUTH_EXPIRED')
    })

    test('should reject tampered tokens with AUTH_INVALID', () => {
      const tampered = validToken.slice(0, -10) + '0000000000'
      const result = authService.verifyToken(tampered)
      expect(result.error.code).toBe('AUTH_INVALID')
    })
  })
})
```

#### Pagination Tests
```typescript
describe('Pagination Service', () => {
  describe('Offset Pagination', () => {
    test('should enforce maximum limit (1000)', () => {
      const result = paginationService.validate({ limit: 5000, offset: 0 })
      expect(result.limit).toBe(1000)
    })

    test('should set defaults (limit=20, offset=0)', () => {
      const result = paginationService.validate({})
      expect(result.limit).toBe(20)
      expect(result.offset).toBe(0)
    })
  })

  describe('Cursor Pagination', () => {
    test('should encode cursor with HMAC-SHA256 signature', () => {
      const cursor = paginationService.createCursor(42)
      const decoded = paginationService.decodeCursor(cursor)
      expect(decoded.offset).toBe(42)
    })

    test('should reject tampered cursors', () => {
      const cursor = paginationService.createCursor(42)
      const tampered = Buffer.from('hacked').toString('base64')
      const result = paginationService.decodeCursor(tampered)
      expect(result.error).toBeDefined()
    })

    test('should reject expired cursors (>24h old)', () => {
      const oldCursor = paginationService.createCursor(42,
        Date.now() - 25 * 60 * 60 * 1000)
      const result = paginationService.decodeCursor(oldCursor)
      expect(result.error.code).toBe('INVALID_CURSOR')
    })
  })
})
```

#### Rate Limiting Tests
```typescript
describe('Rate Limiter (Token Bucket)', () => {
  describe('Token Bucket Algorithm', () => {
    test('should allow requests within limit', async () => {
      const limiter = new RateLimiter({ limit: 10, window: 60000 })
      for (let i = 0; i < 10; i++) {
        const result = await limiter.check('user123')
        expect(result.allowed).toBe(true)
      }
    })

    test('should reject requests exceeding limit with 429', async () => {
      const limiter = new RateLimiter({ limit: 10, window: 60000 })
      for (let i = 0; i < 10; i++) {
        await limiter.check('user123')
      }
      const result = await limiter.check('user123')
      expect(result.allowed).toBe(false)
      expect(result.status).toBe(429)
    })

    test('should refill tokens over time', async () => {
      const limiter = new RateLimiter({ limit: 10, window: 1000 })
      for (let i = 0; i < 10; i++) {
        await limiter.check('user123')
      }
      await sleep(1100) // Wait for refill
      const result = await limiter.check('user123')
      expect(result.allowed).toBe(true)
    })
  })

  describe('Rate Limit Headers', () => {
    test('should include RateLimit-Remaining header', () => {
      const headers = limiter.getHeaders('user123')
      expect(headers['RateLimit-Limit']).toBe('100')
      expect(headers['RateLimit-Remaining']).toBeLessThanOrEqual(100)
    })

    test('should include Retry-After on 429', () => {
      const limiter = new RateLimiter({ limit: 1, window: 3600000 })
      limiter.check('user123')
      const result = limiter.check('user123')
      expect(result.headers['Retry-After']).toBeDefined()
    })
  })

  describe('Per-Client Isolation', () => {
    test('should isolate limits per API key', async () => {
      const limiter = new RateLimiter({ limit: 10 })
      for (let i = 0; i < 10; i++) {
        await limiter.check('key1')
      }
      const result = await limiter.check('key2') // Different key
      expect(result.allowed).toBe(true) // Not affected by key1
    })
  })
})
```

#### Error Handling Tests
```typescript
describe('Error Response Formatting', () => {
  test('should format validation errors with field details', () => {
    const error = errorService.validationError({
      fields: [{ field: 'email', reason: 'invalid_email' }]
    })
    expect(error.code).toBe('VALIDATION_ERROR')
    expect(error.details[0].field).toBe('email')
  })

  test('should not expose internal stack traces', () => {
    const error = errorService.internalError(
      new Error('Database connection failed')
    )
    expect(error.message).not.toContain('connection')
    expect(error.detail).toContain('SERVICE_UNAVAILABLE')
  })

  test('should include request_id for debugging', () => {
    const error = errorService.format(new ValidationError(), 'req-123')
    expect(error.request_id).toBe('req-123')
  })
})
```

### 6.3 Integration Testing (20% of Test Suite)

**Target Coverage:** 85%+ for all endpoints

#### API Endpoint Integration Tests
```typescript
describe('v2 User Endpoints (Integration)', () => {
  describe('GET /api/v2/users (Pagination)', () => {
    test('should return paginated users with default limit', async () => {
      const response = await request(app)
        .get('/api/v2/users')
        .set('Authorization', `Bearer ${token}`)

      expect(response.status).toBe(200)
      expect(response.body.pagination.limit).toBe(20)
      expect(response.body.pagination.total).toBeDefined()
      expect(response.body.meta.request_id).toBeDefined()
    })

    test('should support cursor-based pagination', async () => {
      const page1 = await request(app)
        .get('/api/v2/users?limit=10')
        .set('Authorization', `Bearer ${token}`)

      const cursor = page1.body.pagination.next_cursor
      const page2 = await request(app)
        .get(`/api/v2/users?limit=10&cursor=${cursor}`)
        .set('Authorization', `Bearer ${token}`)

      expect(page2.body.data[0].id).not.toBe(page1.body.data[0].id)
    })

    test('should enforce maximum limit (1000)', async () => {
      const response = await request(app)
        .get('/api/v2/users?limit=5000')
        .set('Authorization', `Bearer ${token}`)

      expect(response.body.pagination.limit).toBeLessThanOrEqual(1000)
    })

    test('should return rate limit headers', async () => {
      const response = await request(app)
        .get('/api/v2/users')
        .set('Authorization', `Bearer ${token}`)

      expect(response.headers['ratelimit-limit']).toBeDefined()
      expect(response.headers['ratelimit-remaining']).toBeDefined()
      expect(response.headers['ratelimit-reset']).toBeDefined()
    })
  })

  describe('Error Handling', () => {
    test('should return 404 with structured error for missing user', async () => {
      const response = await request(app)
        .get('/api/v2/users/nonexistent')
        .set('Authorization', `Bearer ${token}`)

      expect(response.status).toBe(404)
      expect(response.body.error.code).toBe('USER_NOT_FOUND')
      expect(response.body.error.request_id).toBeDefined()
    })

    test('should return validation errors with field details', async () => {
      const response = await request(app)
        .put(`/api/v2/users/${userId}`)
        .set('Authorization', `Bearer ${token}`)
        .send({ email: 'invalid-email' })

      expect(response.status).toBe(400)
      expect(response.body.error.code).toBe('VALIDATION_ERROR')
      expect(response.body.error.details).toContainEqual(
        expect.objectContaining({ field: 'email' })
      )
    })
  })

  describe('PATCH for Partial Updates', () => {
    test('should support partial updates via PATCH', async () => {
      const response = await request(app)
        .patch(`/api/v2/users/${userId}/profile`)
        .set('Authorization', `Bearer ${token}`)
        .send({ bio: 'Updated bio' })

      expect(response.status).toBe(200)
      expect(response.body.data.bio).toBe('Updated bio')
    })
  })

  describe('Batch Operations', () => {
    test('should create multiple users in single request', async () => {
      const response = await request(app)
        .post('/api/v2/users/batch')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          operations: [
            { action: 'create', data: { email: 'user1@example.com' } },
            { action: 'create', data: { email: 'user2@example.com' } }
          ]
        })

      expect(response.status).toBe(207) // Multi-Status
      expect(response.body.results).toHaveLength(2)
      expect(response.body.results[0].success).toBe(true)
    })

    test('should handle partial failures with 207 Multi-Status', async () => {
      const response = await request(app)
        .post('/api/v2/users/batch')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          operations: [
            { action: 'create', data: { email: 'valid@example.com' } },
            { action: 'create', data: { email: 'invalid' } }
          ]
        })

      expect(response.status).toBe(207)
      expect(response.body.results[0].success).toBe(true)
      expect(response.body.results[1].success).toBe(false)
    })
  })
})
```

#### Database Integration Tests
```typescript
describe('Database Integration (v1/v2 Compatibility)', () => {
  test('should write v2 updates readable by v1 mapper', async () => {
    // Create via v2
    const v2Response = await request(app)
      .post('/api/v2/users')
      .set('Accept-Version', '2.0')
      .send({ email: 'user@example.com', password: 'pass' })

    // Read via v1
    const v1Response = await request(app)
      .get(`/api/v1/users/${v2Response.body.data.id}`)

    expect(v1Response.status).toBe(200)
    expect(v1Response.body.id).toBe(v2Response.body.data.id)
  })

  test('should not break v1 queries with v2-only fields', async () => {
    // Add v2-specific field to database
    await db.users.update(userId, { rate_limit_tier: 'premium' })

    // v1 should still work
    const response = await request(app)
      .get(`/api/v1/users/${userId}`)

    expect(response.status).toBe(200)
    expect(response.body.rate_limit_tier).toBeUndefined() // v1 doesn't expose
  })
})
```

#### Rate Limiting Integration Tests
```typescript
describe('Rate Limiting Integration', () => {
  test('should enforce rate limits after N requests', async () => {
    const key = 'test-key'
    const limit = 10

    for (let i = 0; i < limit; i++) {
      const response = await request(app)
        .get('/api/v2/users')
        .set('X-API-Key', key)
      expect(response.status).toBe(200)
    }

    const blocked = await request(app)
      .get('/api/v2/users')
      .set('X-API-Key', key)

    expect(blocked.status).toBe(429)
    expect(blocked.body.error.code).toBe('RATE_LIMITED')
  })

  test('should not bypass rate limit with X-Forwarded-For spoofing', async () => {
    // All requests should share limit despite spoofed IPs
    const results = await Promise.all(
      Array(15).fill(null).map((_, i) =>
        request(app)
          .get('/api/v2/users')
          .set('X-Forwarded-For', `192.168.1.${i}`)
      )
    )

    expect(results[14].status).toBe(429) // Should hit limit
  })
})
```

### 6.4 Contract Testing

**Scope:** Validate v1 ↔ v2 API contracts

```typescript
describe('v1 ↔ v2 API Contract', () => {
  describe('Backward Compatibility Contract', () => {
    test('v1 endpoints must return expected schema', () => {
      const v1Contract = {
        method: 'GET',
        path: '/api/v1/users/:id',
        response: {
          properties: {
            id: { type: 'string' },
            email: { type: 'string' },
            username: { type: 'string' },
            created_at: { type: 'string' }
          },
          required: ['id', 'email']
        }
      }

      const response = await request(app)
        .get(`/api/v1/users/${userId}`)

      expect(response.body).toMatchSchema(v1Contract.response)
    })

    test('v1 responses must not include v2-only fields', () => {
      const response = await request(app)
        .get(`/api/v1/users/${userId}`)

      expect(response.body.rate_limit_tier).toBeUndefined()
      expect(response.body.preferences).toBeUndefined()
    })
  })

  describe('v2 Response Contract', () => {
    test('all v2 responses must follow envelope structure', () => {
      const response = await request(app)
        .get('/api/v2/users')
        .set('Authorization', `Bearer ${token}`)

      const schema = {
        properties: {
          success: { type: 'boolean' },
          data: { }, // Varies by endpoint
          meta: {
            properties: {
              request_id: { type: 'string' },
              timestamp: { type: 'string' },
              version: { enum: ['2.0'] }
            },
            required: ['request_id', 'timestamp', 'version']
          }
        },
        required: ['success', 'data', 'meta']
      }

      expect(response.body).toMatchSchema(schema)
    })

    test('paginated v2 responses must include pagination metadata', () => {
      const response = await request(app)
        .get('/api/v2/users')

      expect(response.body.pagination).toMatchSchema({
        properties: {
          limit: { type: 'number', min: 1, max: 1000 },
          offset: { type: 'number', min: 0 },
          total: { type: 'number' },
          has_next: { type: 'boolean' },
          next_cursor: { type: ['string', 'null'] }
        },
        required: ['limit', 'offset', 'total', 'has_next']
      })
    })
  })

  describe('Deprecation Signals', () => {
    test('v1 endpoints must include Deprecation header', () => {
      const response = await request(app)
        .get(`/api/v1/users/${userId}`)

      expect(response.headers['deprecation']).toBe('true')
      expect(response.headers['sunset']).toBeDefined()
    })
  })
})
```

### 6.5 Load & Performance Testing

**Tool:** k6 with stages

```javascript
// load-test.js

import http from 'k6/http'
import { check, sleep, group } from 'k6'

export const options = {
  stages: [
    { duration: '30s', target: 100 },   // Ramp-up
    { duration: '1m30s', target: 100 }, // Sustained
    { duration: '30s', target: 200 },   // Ramp-up
    { duration: '1m30s', target: 200 }, // Sustained
    { duration: '30s', target: 0 },     // Ramp-down
  ],
  thresholds: {
    'http_req_duration{endpoint:list}': ['p(95)<500'],
    'http_req_duration{endpoint:get}': ['p(95)<200'],
    'http_req_failed': ['rate<0.001'],
  },
}

export default function () {
  group('List Users with Pagination', () => {
    const response = http.get(
      `${BASE_URL}/api/v2/users?limit=20&offset=0`,
      { headers: { Authorization: `Bearer ${TOKEN}` } }
    )

    check(response, {
      'status is 200': (r) => r.status === 200,
      'p95 latency <500ms': (r) => r.timings.duration < 500,
      'rate limit header present': (r) => r.headers['RateLimit-Limit'] !== null,
    })

    sleep(1)
  })

  group('Rate Limit Validation', () => {
    for (let i = 0; i < 15; i++) {
      const response = http.get(
        `${BASE_URL}/api/v2/users`,
        { headers: { Authorization: `Bearer ${RATE_LIMITED_KEY}` } }
      )

      if (i < 10) {
        check(response, { 'within rate limit': (r) => r.status === 200 })
      } else {
        check(response, { 'rate limited': (r) => r.status === 429 })
      }
    }
  })
}
```

**Performance Baselines:**
- List endpoint (p95): <500ms
- Get endpoint (p95): <200ms
- Pagination latency overhead: <5ms
- Rate limiter latency: <5ms
- Throughput: 1000+ RPS per instance
- Error rate under load: <0.1%

### 6.6 Security Testing

**Scope:** Authentication, authorization, input validation, injection attacks

```typescript
describe('Security Tests', () => {
  describe('Authentication & Authorization', () => {
    test('should reject requests without valid token', () => {
      const response = request(app).get('/api/v2/users')
      expect(response.status).toBe(401)
    })

    test('should reject expired tokens with AUTH_EXPIRED', () => {
      const expiredToken = jwt.sign({}, SECRET, { expiresIn: '-1h' })
      const response = request(app)
        .get('/api/v2/users')
        .set('Authorization', `Bearer ${expiredToken}`)
      expect(response.status).toBe(401)
    })

    test('users should only access their own data by default', () => {
      const response = request(app)
        .get(`/api/v2/users/${otherUserId}`)
        .set('Authorization', `Bearer ${userToken}`)
      expect(response.status).toBe(403)
    })
  })

  describe('Input Validation & Injection Prevention', () => {
    test('should reject SQL injection in email field', () => {
      const response = request(app)
        .post('/api/v2/users')
        .send({ email: "admin'--", password: 'pass' })
      expect(response.status).toBe(400)
      expect(response.body.error.code).toBe('VALIDATION_ERROR')
    })

    test('should sanitize input for XSS prevention', () => {
      request(app)
        .put(`/api/v2/users/${userId}/profile`)
        .set('Authorization', `Bearer ${token}`)
        .send({ bio: '<script>alert("xss")</script>' })

      const saved = await db.users.getProfile(userId)
      expect(saved.bio).not.toContain('<script>')
    })

    test('should reject oversized payloads', () => {
      const largeData = 'x'.repeat(10 * 1024 * 1024)
      const response = request(app)
        .post('/api/v2/users')
        .send({ email: 'user@example.com', bio: largeData })

      expect(response.status).toBe(413)
    })
  })

  describe('Rate Limiting Bypass Prevention', () => {
    test('should isolate rate limits per API key', async () => {
      const key1Results = await Promise.all(
        Array(11).fill(null).map(() =>
          request(app).get('/api/v2/users').set('X-API-Key', 'key1')
        )
      )

      const key2Response = await request(app)
        .get('/api/v2/users')
        .set('X-API-Key', 'key2')

      expect(key1Results[10].status).toBe(429)
      expect(key2Response.status).toBe(200)
    })
  })

  describe('Cursor Security', () => {
    test('should reject tampered pagination cursors', () => {
      const tampered = Buffer.from('hacked').toString('base64')
      const response = request(app)
        .get(`/api/v2/users?cursor=${tampered}`)
        .set('Authorization', `Bearer ${token}`)

      expect(response.status).toBe(400)
      expect(response.body.error.code).toBe('INVALID_CURSOR')
    })
  })
})
```

### 6.7 CI/CD Automation

```yaml
# .github/workflows/test-all.yml

name: Test Suite

on: [push, pull_request]

jobs:
  unit-tests:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v3
      - uses: actions/setup-node@v3
        with:
          node-version: '18'
      - run: npm ci
      - run: npm run test:unit -- --coverage
      - uses: codecov/codecov-action@v3
        with:
          files: ./coverage/unit.lcov
          flags: unit

  integration-tests:
    runs-on: ubuntu-latest
    services:
      postgres:
        image: postgres:15
        env:
          POSTGRES_PASSWORD: postgres
        options: >-
          --health-cmd pg_isready
          --health-interval 10s
          --health-timeout 5s
          --health-retries 5
    steps:
      - uses: actions/checkout@v3
      - uses: actions/setup-node@v3
      - run: npm ci
      - run: npm run test:integration -- --coverage
        env:
          DATABASE_URL: postgresql://postgres:postgres@localhost/test
      - uses: codecov/codecov-action@v3
        with:
          files: ./coverage/integration.lcov
          flags: integration

  security-tests:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v3
      - run: npm audit --audit-level=moderate
      - uses: aquasecurity/trivy-action@master

  validation-gates:
    needs: [unit-tests, integration-tests, security-tests]
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v3
      - run: node scripts/coverage-gate.js
      - run: node scripts/perf-regression-gate.js
      - run: node scripts/backward-compat-gate.js
```

### 6.8 Pre-Deployment Validation Gates

**Gate 1: Code Coverage** (≥90% overall, ≥95% critical paths)
```typescript
// scripts/coverage-gate.js
const coverage = require('./coverage/coverage-summary.json')

const THRESHOLDS = {
  'src/auth': 95,
  'src/rate-limiting': 95,
  'src/validation': 95,
  'src/pagination': 90,
  'src/error-handling': 90
}

let passed = true
for (const [module, threshold] of Object.entries(THRESHOLDS)) {
  const actual = coverage.files[module]?.lines?.pct || 0
  if (actual < threshold) {
    console.error(`❌ ${module}: ${actual}% < ${threshold}%`)
    passed = false
  }
}

process.exit(passed ? 0 : 1)
```

**Gate 2: Test Success** (100% pass rate)
```yaml
test-success:
  unit-tests: required, 100% pass
  integration-tests: required, 100% pass
  contract-tests: required, 100% pass
  security-tests: required, 0% critical/high
```

**Gate 3: Backward Compatibility** (100% v1 regression tests pass)
```typescript
// Gate: All v1 endpoints still work with v1 response format
describe('Backward Compatibility Gate', () => {
  test('GET /api/v1/users returns legacy format', () => {
    const response = request(app).get('/api/v1/users')
    expect(Array.isArray(response.body)).toBe(true) // Not wrapped in {data}
  })

  test('All v1 endpoints accessible and returning correct codes', () => {
    // Run regression test suite for all v1 endpoints
  })
})
```

**Gate 4: Performance Regression** (p99 <1000ms, error rate <0.1%)
```typescript
// scripts/perf-regression-gate.js
const baseline = {
  'GET /users': { p95: 200, p99: 400 },
  'GET /users/:id': { p95: 100, p99: 200 },
  'POST /users': { p95: 300, p99: 600 }
}

const current = await runLoadTests()

let regressions = []
for (const [endpoint, metrics] of Object.entries(baseline)) {
  if (current[endpoint].p99 > metrics.p99 * 1.25) { // 25% tolerance
    regressions.push(`${endpoint}: ${current[endpoint].p99}ms`)
  }
}

process.exit(regressions.length === 0 ? 0 : 1)
```

**Gate 5: Security Scanning** (0 critical/high vulnerabilities)
```bash
# scripts/security-gate.sh
npm audit --audit-level=moderate || exit 1
snyk test --severity-threshold=high || exit 1
echo "✅ All security gates passed"
```

**Phase Gates:**

| Phase | Gate Requirements | Approval |
|-------|------------------|----------|
| **1→2** | DB schema tested ✅, v2 builds ✅, Redis online ✅ | Tech Lead |
| **2→3** | Coverage ≥90% ✅, All tests pass ✅, Perf good ✅ | Tech Lead + QA |
| **3→Prod** | Shadow mode 48h stable ✅, UAT passed ✅, Runbooks ready ✅ | Tech Lead + CTO |

---

## 7. Risk Management & Operational Readiness

### 7.1 Risk Analysis with Probability/Impact Scoring

#### Risk 1: Database Performance Degradation

| Attribute | Value |
|-----------|-------|
| **Probability** | 70% (Medium) |
| **Impact** | Critical |
| **Combined Score** | HIGH |
| **Detection Time** | <30s (latency alert) |
| **Recovery Time** | 2 minutes (feature flag rollback) |

**Failure Mode:** v2 pagination queries with cursor decode HMAC introduce unexpected slowdown; v2 audit logging increases write load by 3-5x; database connection pool exhaustion under dual-stack load.

**Mitigation Strategy:**
1. **Pre-Shadow Load Testing (Week 3):**
   - Simulate v2 query patterns on read replica
   - Measure cursor query latency, index effectiveness
   - Add indexes if necessary before shadow mode

2. **Connection Pool Isolation:**
   - v1 service: dedicated pool (50 connections)
   - v2 service: dedicated pool (50 connections)

3. **Async Audit Logging:**
   - Audit writes to queue (Kafka/SQS), not critical path
   - Fallback: drop audit logs if queue exceeds 10k messages

4. **Monitoring & Alerting:**
   - Alert: p99 query latency >500ms → page DBA
   - Alert: connection pool >80% → scale replicas
   - Replication lag >5s → halt v2 canary expansion

5. **Automated Rollback:**
   - If v1 latency increases >25% during canary → immediate rollback

---

#### Risk 2: Rate Limiting Service Failure (Redis Down)

| Attribute | Value |
|-----------|-------|
| **Probability** | 40% (Medium-Low) |
| **Impact** | High |
| **Combined Score** | HIGH |
| **Detection Time** | <5s (connection error) |
| **Recovery Time** | 30s (local fallback cache) |

**Failure Mode:** Redis cluster fails (network partition, node failures); v2 service cannot determine request allowance; either block all requests (breaks v2) or allow all requests (defeats rate limiting, enables abuse).

**Mitigation Strategy:**
1. **Redis Redundancy:**
   - 3-node cluster with quorum voting
   - Geographically distributed (3 AZs)
   - Synchronous replication to 2+ replicas

2. **Local Fallback Cache:**
   - v2 service maintains local rate limit state (in-memory)
   - Syncs to Redis every 5s (eventual consistency)
   - If Redis unavailable: use local cache with stricter limits (1 req/sec per client)

3. **Circuit Breaker Pattern:**
   - Redis call timeout: 100ms
   - On timeout: use local cache (with margin of safety)
   - Track Redis health; if >5% failures → alert on-call

4. **Testing:**
   - Chaos test: kill Redis nodes during canary
   - Verify: v2 service remains operational

---

#### Risk 3: Pagination Cursor Tampering / Data Leak

| Attribute | Value |
|-----------|-------|
| **Probability** | 50% (Medium) |
| **Impact** | Critical |
| **Combined Score** | CRITICAL |
| **Detection Time** | >1h (audit log review) |
| **Recovery Time** | N/A (data already leaked) |
| **Data Loss** | Yes (privacy breach) |

**Failure Mode:** Cursor tokens are base64-encoded but not signed; attacker decodes cursor, modifies offset, leaks other users' data; data breach, regulatory impact (GDPR/SOX).

**Mitigation Strategy:**
1. **Secure Cursor Implementation:**
   ```typescript
   // Cursor = HMAC-SHA256(base_offset || timestamp, secret_key)
   function createCursor(offset: number): string {
     const payload = `${offset}:${Date.now()}`
     const hmac = crypto.createHmac('sha256', CURSOR_SECRET)
       .update(payload).digest('base64')
     return Buffer.from(`${payload}:${hmac}`).toString('base64')
   }

   function validateCursor(cursor: string): number | null {
     const decoded = Buffer.from(cursor, 'base64').toString()
     const [payload, hmac] = decoded.rsplit(':', 1)
     const [offset, timestamp] = payload.split(':')

     // Verify signature
     const expectedHmac = crypto.createHmac('sha256', CURSOR_SECRET)
       .update(payload).digest('base64')
     if (hmac !== expectedHmac) return null

     // Verify freshness (< 24h)
     if (Date.now() - parseInt(timestamp) > 86400000) return null

     return parseInt(offset)
   }
   ```

2. **Row-Level Security Checks:**
   - Even if cursor valid, confirm client can access returned users
   - Query: `SELECT * FROM users WHERE id IN (...) AND (owner_id = ? OR admin)`

3. **Audit Trail:**
   - Log all pagination requests: cursor used, user accessed, client IP
   - Alert if same client requests many users' data in short window

4. **Security Code Review (Week 4):**
   - Dedicate security engineer to v2 auth path
   - Threat modeling workshop before canary

---

#### Risk 4: Version Header Confusion (Client Routing Error)

| Attribute | Value |
|-----------|-------|
| **Probability** | 45% (Medium) |
| **Impact** | Medium |
| **Combined Score** | MEDIUM |
| **Detection Time** | <1min (client error logs) |
| **Recovery Time** | 5min (route correction) |

**Failure Mode:** Client sends both `Accept: application/vnd.api.v2+json` and `X-API-Version: v1`; gateway misinterprets, routes to wrong service; v1 client receives v2 response (different schema), parser fails.

**Mitigation Strategy:**
1. **URL-Based Routing (Primary):**
   - Definitive version source: URL path (`/api/v1/` vs `/api/v2/`)
   - Gateway ignores all other version headers

2. **Validation at Gateway:**
   - If header conflicts with URL: log warning, use URL version

3. **Response Content-Type:**
   - v1: `Content-Type: application/json`
   - v2: `Content-Type: application/json; version=2.0`
   - Client can detect version mismatch

4. **Testing:**
   - Integration test: malformed version headers → correct routing

---

#### Risk 5: Feature Flag Service Latency

| Attribute | Value |
|-----------|-------|
| **Probability** | 25% (Low) |
| **Impact** | High |
| **Combined Score** | MEDIUM |
| **Detection Time** | <10s (timeout) |
| **Recovery Time** | 30s (local cache) |

**Failure Mode:** Feature flag service API slow (>500ms); every API request waits for flag evaluation; canary expansion stalls.

**Mitigation Strategy:**
1. **Local Flag Cache:**
   - v2 service caches flag values in memory (TTL: 60s)
   - Evaluates locally without network call
   - Async sync to flag service

2. **Fallback Defaults:**
   - If flag service unavailable: use safe default (0% v2 traffic)
   - Never block API on flag evaluation

3. **Flag Evaluation Timeout:**
   - Max 100ms for flag evaluation
   - If timeout: use cached value or default

---

#### Risk 6: v2 Database Replica Lag

| Attribute | Value |
|-----------|-------|
| **Probability** | 35% (Medium-Low) |
| **Impact** | Medium |
| **Combined Score** | MEDIUM |
| **Detection Time** | <10s (monitoring) |
| **Recovery Time** | 10min (switch to primary) |

**Failure Mode:** v2 reads from replica; replica falls 30+ seconds behind; v2 returns stale user data; inconsistency between v1 and v2.

**Mitigation Strategy:**
1. **Replica Lag Monitoring:**
   - Alert: lag >10s → page DBA
   - Alert: lag >30s → auto-halt v2 canary

2. **Strong Read Consistency (Critical Paths):**
   - User profile GET: read from primary (1% latency cost)
   - Login: read from primary
   - List operations: acceptable from replica (eventual consistency OK)

3. **Replica Failover Automation:**
   - Auto-promote replica if primary fails
   - Max RTO: 30s

---

#### Risk 7: v1/v2 Data Sync Issues

| Attribute | Value |
|-----------|-------|
| **Probability** | 20% (Low) |
| **Impact** | High |
| **Combined Score** | MEDIUM |
| **Detection Time** | <1h (consistency check) |
| **Recovery Time** | 30min (reconciliation) |

**Failure Mode:** v1 writes bypass v2 mapper; v2 mapper doesn't handle newly-added v1 fields; data inconsistency between versions.

**Mitigation Strategy:**
1. **Contract Tests:**
   - Every v1 write must be readable by v2 mapper
   - Every v2 write must be readable by v1 mapper

2. **Schema Validation:**
   - Pre-migration: validate schema backward compatibility
   - Post-migration: run reconciliation queries

---

### 7.2 Failure Mode Catalog (Detection & Recovery)

| Failure Mode | Trigger | Detection (Time) | Rollback (Time) | Data Loss | Customers Affected |
|---|---|---|---|---|---|
| v2 service crash | Code panic, OOM | <1s (alerts) | 10s (restart) | No | 5-25% |
| v2 database query timeout | Slow index | <30s (latency alert) | 2min (feature flag off) | No | 5-25% |
| v2 Redis unavailable | Network, node failure | <5s (error) | 30s (local fallback) | No | 5-25% |
| v1 connection pool exhaustion | Code leak, DDoS | <30s (queue buildup) | 5min (restart) | No | 50-100% |
| Database replica lag | Primary heavy load | <10s (monitoring) | 10min (primary reads) | No | 5-25% |
| Cursor tampering (data leak) | Attacker exploit | >1h (audit review) | N/A | Yes (privacy) | 1-5% |
| Feature flag misconfiguration | Human error | <1min (if noticed) | 5min (manual change) | No | Varies |
| v2 rate limiter misconfiguration | Wrong tier limits | <5min (user report) | 2min (hotfix config) | No | 5-15% |

### 7.3 Operational Scenarios & Recovery Procedures

#### Scenario A: v2 Latency Spike During Canary (Week 8)

**Symptoms:**
- v2 response time: 500ms → 2s (4x increase)
- Error rate: 0.1% → 5%
- Database connections increasing

**Automated Rollback Trigger:**
```
If p99_latency(v2) > 1.5s AND error_rate(v2) > 1% for >2 minutes:
  1. Set feature_flag.v2_enabled.percentage = 0
  2. Stop routing new v2 requests
  3. Page on-call engineer
  4. Start post-mortem
```

**Recovery:**
1. Isolate issue: enable v2 on canary subset (1%)
2. Profile database queries: identify slow ones
3. Fix query (add index, denormalize) on v2 service
4. Re-enable canary with fixed code (blue-green deploy)
5. Validation: 5min shadow traffic before resuming

---

#### Scenario B: v1 Service Connection Pool Exhaustion (Week 7)

**Symptoms:**
- v1 requests timeout (connection pool full)
- v1 error rate spikes
- v2 canary continues normally (isolated pool)

**Isolation & Recovery:**
1. Stop routing v2 traffic (circuit breaker)
2. Scale v1 service: increase connection pool OR restart instance
3. Monitor: error rate recovery
4. Investigate root cause in v1 code
5. Fix + deploy v1 patch
6. Resume v2 canary once v1 stable for 10min

**Lesson:** Dual-stack protects both directions (v2 issues don't break v1, v1 issues don't break v2)

---

#### Scenario C: Redis Cluster Node Failure (Week 10)

**Symptoms:**
- Rate limiting requests timeout (100ms)
- v2 falls back to local cache (pessimistic limits)
- Requests complete but at lower throughput

**Automated Response:**
1. Local fallback cache activates (<1ms latency)
2. Stricter rate limits enforced (1 req/sec per client)
3. Alert: "Redis degraded, local fallback active"
4. OPS replaces failed node
5. Rebalancing and resync (<2min)
6. Resume normal rate limiting

**No customer impact:** Requests succeed, just stricter limits temporarily

---

### 7.4 Runbooks for Operators

#### Runbook 1: Quick Rollback (Operator)

**Situation:** v2 canary error rate >2%

```bash
#!/bin/bash
set -e

# 1. Disable v2 traffic immediately
kubectl patch configmap feature-flags --type merge \
  -p '{"data":{"v2_enabled":"{\"percentage\":0}"}}'
echo "✅ v2 traffic disabled"

# 2. Verify v1 recovering
sleep 5
ERROR_RATE=$(kubectl logs -l service=user-mgmt-api-v1 --tail=100 | grep error_rate | tail -1)
echo "v1 error rate: $ERROR_RATE"

# 3. Alert team
slack-notify "#api-incidents" "🚨 v2 canary disabled (error spike). Investigating."

# 4. Capture data for debugging
kubectl exec -it <v2-pod> -- sh -c "curl localhost:8080/debug/metrics" > /tmp/v2-metrics.json

# 5. Contact on-call engineer if error rate doesn't improve in 2min
```

---

#### Runbook 2: Investigate High Latency

**Situation:** v2 p99 latency jumps to 1.2s

```bash
#!/bin/bash

# 1. Check database replica lag
mysql -h replica.internal -e "SHOW SLAVE STATUS\G" | grep Seconds_Behind_Master

# 2. Check Redis latency
redis-cli --latency

# 3. Check slow query log
mysql -e "SELECT * FROM mysql.slow_log ORDER BY query_time DESC LIMIT 5\G"

# 4. Profile v2 service
curl localhost:8080/debug/pprof/profile?seconds=10 > /tmp/v2-profile.pb.gz
pprof /tmp/v2-profile.pb.gz

# 5. Determine issue and escalate
# If database: page DBA
# If v2 code: page backend engineer
```

---

#### Runbook 3: Rate Limiting False Positives

**Situation:** Legitimate customer reports 429 Too Many Requests

```bash
#!/bin/bash

API_KEY="key_xyz"

# 1. Verify customer's API key is not blacklisted
curl https://api.internal/v2/admin/rate-limit-status?api_key=$API_KEY

# 2. Check Redis for client's rate limit state
redis-cli GET "rate_limit:endpoint_post_users:$API_KEY"

# 3. Check if customer's request volume actually exceeds limit
logs -filter "api_key=$API_KEY" -since "1h ago" | count

# 4. If false positive:
redis-cli DEL "rate_limit:endpoint_post_users:$API_KEY"  # Reset counter
# OR update tier
curl -X POST https://api.internal/v2/admin/rate-limit-tier \
  -d '{"api_key":"'$API_KEY'","tier":"premium"}'

echo "✅ Rate limit reset. Contact customer."

# 5. If not false positive:
# Share rate limiting documentation + upgrade plan
```

---

### 7.5 Rollback Decision Tree

```
┌─ Is customer-facing error rate >1%? (v1 or v2)
│  ├─ YES: Initiate rollback (below)
│  └─ NO: Investigate, monitor, assess
│
├─ Can issue be fixed in v2 code WITHOUT rollback?
│  ├─ YES (canary early): Fix + re-deploy v2
│  └─ NO: Proceed to rollback
│
└─ Rollback Execution:
   ├─ Phase 2 (Shadow): Trivial — stop shadow traffic
   ├─ Phase 3 (Canary 5-50%): Simple — feature flag off
   └─ Phase 4 (GA): Complex — customer communication
      ├─ Halt v2 feature flag
      ├─ Announce temporary v2 unavailability
      ├─ Allow 24h for v2 clients to migrate back to v1
      ├─ Investigate root cause
      ├─ Fix + retest thoroughly
      └─ Re-enable v2 with fixed code
```

---

## 8. Monitoring, Observability & Success Metrics

### 8.1 Real-Time Metrics Dashboard

```
Pane 1: Request Volume
  ├─ v1 requests/sec (baseline: 1000)
  ├─ v2 requests/sec (canary target: 0-50, GA target: >500)
  ├─ Error rate (v1: <0.1%, v2: <0.1%)
  └─ Traffic split: v1 vs v2 % over time

Pane 2: Latency (p50, p95, p99)
  ├─ v1: p99 target <300ms
  ├─ v2: p99 target <500ms (10% overhead acceptable)
  └─ Trend: watch for degradation

Pane 3: Rate Limiting (v2 Only)
  ├─ 429 responses/sec
  ├─ Unique clients rate-limited (should be low, <5)
  └─ Redis availability % (target: 99.99%)

Pane 4: Database
  ├─ Query latency by endpoint (histogram)
  ├─ Connection pool utilization (v1, v2 separate)
  ├─ Replication lag (milliseconds)
  └─ Slow queries (>100ms) count
```

### 8.2 Alerting Rules

```
CRITICAL (Immediate page):
  - Error rate >1% (v1 or v2) for >2 minutes
  - API latency p99 >1s for >5 minutes
  - Database replication lag >30s
  - Redis unavailable for >5s

HIGH (Page on-call within 30 min):
  - Error rate >0.5% for >5 minutes
  - Rate limiting abuse (>100 clients limited/min)
  - v1 latency increase >25%

MEDIUM (Log & notify Slack):
  - Error rate >0.2% for >10 minutes
  - v2 canary error rate >0.3%
  - Feature flag service timeout
```

### 8.3 Distributed Tracing

```
Request Flow Visualization (Jaeger):
GET /api/v2/users/123

├─ api_gateway
│  ├─ version_detection: 1ms
│  ├─ auth_extract: 1ms
│  └─ route_dispatch: 1ms
│
├─ v2_handler
│  ├─ pagination_validate: 2ms
│  ├─ rate_limit_check: 3ms
│  └─ deserialize_request: 1ms
│
├─ authentication_service
│  ├─ jwt_verify: 5ms
│  └─ permission_check: 2ms
│
├─ user_service
│  ├─ get_user: 45ms (database call)
│  └─ audit_log: 5ms (async queue)
│
└─ response_format: 2ms

Total: 67ms
```

### 8.4 Logging Strategy

**Structured JSON Logging:**
```json
{
  "timestamp": "2026-03-17T22:40:23Z",
  "service": "user-mgmt-api",
  "level": "INFO",
  "request_id": "req_7a3b8c2f",
  "client_id": "api_key_xyz",
  "endpoint": "/api/v2/users",
  "method": "GET",
  "api_version": "v2",
  "status_code": 200,
  "duration_ms": 62,
  "database_queries": 1,
  "rate_limit_remaining": 87,
  "error": null
}
```

### 8.5 Success Metrics

#### Adoption Metrics

| Phase | Timeline | v2 Adoption Target | Exit Criteria |
|-------|----------|-------------------|---------------|
| **Phase 1** | Week 1-4 | 0% (internal only) | Core v2 working, tests passing |
| **Phase 2** | Week 5-8 | 5-30% (shadow → early canary) | Comprehensive tests, no regressions |
| **Phase 3** | Week 9-12 | 30-95% (canary → GA) | Full rollout, v1 marked for sunset |
| **Post-Mig** | Week 13+ | 99%+ | v1 decommissioned |

#### Quality Metrics

| Metric | Target | Measurement |
|--------|--------|-------------|
| **Code Coverage** | ≥90% | Coverage reports (Codecov) |
| **Test Pass Rate** | 100% | CI/CD pipeline |
| **Backward Compat** | 100% | Contract tests |
| **Performance (p99)** | <500ms v2, <300ms v1 | Load tests, production metrics |
| **Error Rate** | <0.1% | Monitoring dashboard |
| **Uptime** | 99.95% | Incident reports |

#### Customer Satisfaction Metrics

- ✅ Migration guide clarity: 4.5/5 rating
- ✅ Support resolution: <24h
- ✅ Unplanned rollbacks: 0
- ✅ Customer feedback: 90% positive

---

## 9. Pre-Deployment Checklist

### Phase 1 Exit Checklist
- [ ] Database schema v3 deployed, backward compatible
- [ ] v2 service code complete, builds, passes unit tests
- [ ] Feature flag system operational
- [ ] Redis cluster online, 99.99% uptime sustained
- [ ] Monitoring dashboards live, alert rules active
- [ ] v1 service verified working with new schema
- [ ] Load baseline established for v1

### Phase 2 Exit Checklist
- [ ] Unit test coverage ≥90% overall, ≥95% critical paths
- [ ] Integration tests for all v2 endpoints passing
- [ ] Contract tests validating v1/v2 compatibility
- [ ] Load tests: p95 <500ms, error rate <0.1%
- [ ] Security scans: 0 critical/high vulnerabilities
- [ ] Performance regression gate passing
- [ ] Shadow mode 48h stable, <0.1% error rate
- [ ] OpenAPI documentation complete
- [ ] Migration guide published

### Phase 3 Pre-Canary Checklist
- [ ] All validation gates passing
- [ ] v2 service staged and tested
- [ ] Feature flag configured (v2_enabled.percentage = 0 initially)
- [ ] Monitoring dashboards checked
- [ ] On-call runbooks reviewed
- [ ] Team trained on incident response
- [ ] Rollback procedures verified

### Canary Deployment Checklist
- [ ] 5% traffic routed to v2 (feature flag at 5%)
- [ ] Error rate <0.1%, p99 latency <500ms sustained for 30min
- [ ] No authentication failures
- [ ] Rate limiting working as expected
- [ ] Database performance stable
- [ ] Monitoring data flowing correctly

### Full Rollout Checklist
- [ ] Canary stable for 48 hours
- [ ] 100% traffic routed to v2
- [ ] All metrics nominal
- [ ] Support team ready for customer questions
- [ ] v2 adoption metrics dashboard live
- [ ] v1 marked as deprecated (headers, docs)

---

## 10. Team Responsibilities & Escalation

### Role Assignments

| Role | Responsibility | On-Call | Phase |
|------|-----------------|---------|-------|
| **Tech Lead** | Canary decisions, rollback authority, go/no-go gates | Primary | 1-12 |
| **DBA** | Database schema, performance, replication, failover | Primary | 1-12 |
| **SRE** | Infrastructure, feature flags, monitoring, incident response | Primary | 2-12 |
| **Security Engineer** | Cursor signing review, auth security, penetration testing | Review | 2-4 |
| **Backend Engineer** | v2 implementation, shadow analysis, debugging | Backfill | 4-9 |
| **QA Lead** | Test strategy, validation gates, test automation | Support | 5-12 |
| **Customer Success** | Migration communication, customer support, adoption tracking | Escalation | 9-16 |
| **Product Owner** | Timeline decisions, customer impact assessment | Executive | 9-12 |

### Escalation Path

```
Level 1: On-call engineer (automated alerts, response within 5 min)
   ↓ (if unresolved in 15 min)
Level 2: Tech Lead + DBA (root cause analysis)
   ↓ (if decision needed)
Level 3: Director of Engineering (go/no-go, rollback authorization)
   ↓ (if business impact severe)
Level 4: VP Product (extend timeline, halt migration)
```

### Communication Channels

**Internal:**
- Slack: `#api-incidents` (private, on-call only)
- Slack: `#api-migration` (team coordination)
- Wiki: Runbooks and operational procedures

**External:**
- Status Page: Real-time API status
- Email: `api-support@company.com` (customer support)
- Docs: Migration guide + API reference

---

## 11. Post-Migration & v1 Deprecation

### Deprecation Timeline

| Phase | Timeline | Action | Signal |
|-------|----------|--------|--------|
| **Soft Launch** | Week 1 | v2 deployed internally | No user communication |
| **Announcement** | Week 2 | v2 open to all users | Deprecation headers on v1 |
| **Migration Window** | Week 3-12 | Dual-stack operational | Sunset header: 2026-06-17 |
| **Read-Only Mode** | Week 13-14 | v1 GET only, 410 for writes | Hard cutoff notice |
| **Decommission** | Week 15+ | v1 removed from codebase | All traffic on v2 |

### v1 Soft Shutdown Process

**Step 1: Block New Integrations** (Post-week 12)
```
v1 registration endpoint: return 410 Gone
Message: "Please use v2 API for new integrations"
```

**Step 2: Read-Only Mode** (Post-week 14)
```
v1 POST/PUT/DELETE: return 410 Gone
v1 GET: continue working (read-only)
Duration: 2 weeks (grace period)
```

**Step 3: Full Shutdown** (Post-week 16)
```
All v1 endpoints: return 410 Gone
v1 service: decommissioned
v1 code: archived in git tag `v1-final`
```

### v2 Evolution Roadmap

- **Quarter 2 (3 months post-migration):**
  - v2.1 with advanced features (webhooks, async operations)
  - GraphQL experimental endpoint

- **Quarterly Reviews:**
  - Adoption metrics analysis
  - Performance benchmarking
  - SDK updates and compatibility

---

## 12. Communication Plan

### Audience & Messaging Timeline

**Week 1-2 (Soft Launch):**
Subject: "Introducing User Management API v2"

> We're launching v2 with modern features:
> - Pagination (handle large datasets)
> - Rate limiting (protect integrations)
> - Structured errors (faster debugging)
>
> v1 remains fully supported until June 17, 2026.
> [Migration Guide](docs/migration-v1-to-v2)

**Week 4 (Feature Announcement):**
Subject: "User Management API v2 Now Available"

> **Benefits:**
> - Handle 1000s of users efficiently with pagination
> - Protect your app with automatic rate limiting
> - Debug faster with detailed error messages
>
> **Timeline:** Migrate by June 17, 2026 (3-month window)
> **Support:** api-support@company.com

**Week 8 (Migration Reminder):**
Subject: "Action Required: Migrate to API v2"

> Your app is using v1 (deprecated June 17, 2026).
> - Migration estimate: 2-4 hours
> - Full backward compatibility until sunset
> - Free migration support available
> [Start Migration](docs/migration-v1-to-v2)

**Week 12 (Final Warning):**
Subject: "Final Notice: API v1 Sunset in 4 Weeks"

> v1 will be read-only after June 17, 2026.
> - Migration guide: [Link](docs/migration-v1-to-v2)
> - Live support: api-support@company.com
> - Extended timeline available upon request

---

## 13. Document Sign-Off

**Plan Version:** 1.0 (Merged)
**Created:** 2026-03-17
**Baseline Evaluation:** 62% convergence across 3 source plans
**Status:** Ready for Phase 1 Execution

**Synthesis Notes:**
- Architecture: Plan 1 (comprehensive system design)
- Risk Management: Plan 2 (probability/impact scoring, runbooks)
- Testing: Plan 3 (concrete examples, CI/CD, validation gates)
- Unique Insights: All captured (see Section 14 below)

**Required Sign-Offs Before Execution:**
- [ ] Tech Lead: ___________________
- [ ] DBA: _______________________
- [ ] QA Lead: _____________________
- [ ] Security Engineer: _____________
- [ ] CTO: _______________________

---

## 14. Unique Insights Captured from Source Plans

### From Plan 1 (Architecture)
- ✅ **10-component system architecture** with clear separation of concerns (handlers, services, persistence)
- ✅ **Detailed data flow diagrams** for request processing, registration, pagination workflows
- ✅ **Technology stack recommendations** (PostgreSQL, Redis, Kubernetes, JWT, ELK)
- ✅ **Error code registry** with v1 ↔ v2 mapping (INVALID_EMAIL → invalid-email)
- ✅ **Rate limiting configuration by endpoint** with specific numbers (login: 10/min)
- ✅ **Post-migration v2 evolution roadmap** (v2.1 with webhooks, GraphQL)
- ✅ **Soft shutdown procedure** (3-step: new integrations blocked, read-only, decommission)

### From Plan 2 (Risk Management)
- ✅ **Current state v1 analysis** (API surface, known constraints enumerated)
- ✅ **Probability/impact scoring** (Probability %, Impact level, Combined score)
- ✅ **Failure mode catalog** (detection time, recovery time, data loss assessment, customers affected)
- ✅ **Feature flag system implementation** (including shadow mode operation details)
- ✅ **Canary rollout %  stages** (5% → 25% → 50% progression with specific decision criteria)
- ✅ **Cascade failure scenarios** (A, B, C with specific symptoms and recovery procedures)
- ✅ **Rollback decision log** (sample entries showing how incidents are documented)
- ✅ **Team responsibilities & escalation path** (defined roles, on-call rotation, decision authority)
- ✅ **Operator runbooks** (3 detailed examples with bash scripts: quick rollback, latency investigation, rate limit false positives)
- ✅ **Sample rollback communication templates** (status page, Slack, email formats)

### From Plan 3 (Testing)
- ✅ **Testing pyramid visualization** (75% unit, 20% integration, 5% E2E)
- ✅ **Concrete TypeScript test examples** for unit, integration, contract, security, E2E tests
- ✅ **k6 load test script** with stages, thresholds, and realistic scenarios
- ✅ **GitHub Actions CI/CD workflow** (full YAML for matrix testing, parallel jobs)
- ✅ **Validation gate code** (coverage gate, perf regression gate, backward-compat gate, security gate)
- ✅ **Phase gate approval requirements** (explicit approval matrix: Phase 1→2→3→Production)
- ✅ **Pre-deployment, canary, and rollout checklists** (explicit item-by-item sign-off)
- ✅ **Document sign-off section** (formal version tracking and approval)
- ✅ **References section** (related documentation index)
- ✅ **Performance baselines with concrete examples** (list endpoint p95 <500ms, pagination latency <5ms)

### Unique Insights NOT in Other Plans (Excluded)
- Plan 1's "post-migration SDK evolution roadmap" — Too speculative for Phase 1-3 focus. Included in roadmap section instead.
- Plan 2's detailed Azure NSG misconfiguration example — Too specific to deployment platform. Generalized as "infrastructure/network issues" in risk section.
- Plan 3's "document version & sign-off section" with formalized approval matrix — Included in sign-off section for accountability.

---

## 15. References & Related Documents

- OpenAPI v2 Specification (to be generated from endpoints)
- Database Migration Runbook (post-schema-design)
- Performance Baseline Report (post-load-testing, Week 3)
- Security Testing Report (post-pen-testing, Week 6)
- v1 → v2 Migration Guide (customer-facing, Week 8)
- Feature Flag Configuration (Launch Darkly or Unleash setup)
- Incident Response Procedures (operational procedures)
- Customer Communication Templates (email/Slack formats)

---

## 16. Quick Reference: Critical Decision Points

### Weekly Decision Checkpoints

| Week | Decision | Authority | Threshold |
|------|----------|-----------|-----------|
| 4 | Ship v2 to staging? | Tech Lead | All unit tests pass, 90% coverage |
| 8 | Begin shadow mode? | DBA + Tech Lead | Load test shows p99 <500ms |
| 8 | Begin canary (5%)? | Tech Lead + CTO | Shadow mode 48h stable |
| 9 | Expand canary to 25%? | Tech Lead | Error rate <0.1%, latency p99 <500ms |
| 10 | Go GA (100%)? | CTO | Adoption 75%+, metrics nominal |
| 12 | Plan v1 shutdown? | VP Product | Adoption 90%+, support ready |

### Automated Rollback Triggers

```
Immediate (no approval needed):
  • Error rate >1% for 2+ minutes → Feature flag off (0%)
  • p99 latency >1500ms for 5+ minutes → Feature flag off
  • Database replication lag >30s → Feature flag off
  • Redis unavailable for >10s → Local fallback, alert on-call

Manual Review Required:
  • Error rate 0.5-1% → Investigate, decide within 10 min
  • Multiple small issues → Pause expansion, debug
  • Customer complaints >5 → Assess impact, decide
```

---

**END OF MERGED PLAN**
