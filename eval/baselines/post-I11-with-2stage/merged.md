# Merged Plan: REST API v1→v2 Migration – User Management Service

**Status**: Migration Planning
**Duration**: 3 months (12 weeks)
**Timeline**: Phase 1 (Weeks 1-2), Phase 2 (Weeks 3-8), Phase 3 (Weeks 9-12)
**Owner**: API Platform Team
**Last Updated**: 2026-03-18

---

## 1. Executive Summary

Migrate the User Management Service REST API from v1 to v2 with three critical features:
- **Pagination** (offset/limit and cursor-based options)
- **Rate Limiting** (per-user, per-IP, per-partner, and global with distributed quorum voting)
- **Structured Error Responses** (RFC 7807 Problem Details with tracing)

**Maintain full backward compatibility for 3 months** via dual-stack deployment, allowing time for gradual client migration.

### Key Success Criteria
- **95%+ client migration** within 3-month window
- **Zero unplanned downtime** during migration
- **<0.1% error rate increase** month-over-month
- **<5ms p99 latency increase** (negligible user impact)
- **88% test coverage** with zero regressions
- **<5 minutes** rollback capability for critical bugs
- **Full observability** into dual-version traffic

---

## 2. Current State Analysis (v1)

### Existing Endpoints
```
GET    /api/v1/users                    # Returns ALL users (unbounded)
POST   /api/v1/users                    # Create user
GET    /api/v1/users/{id}               # Fetch single user
PUT    /api/v1/users/{id}               # Update user (full replacement)
DELETE /api/v1/users/{id}               # Delete user
POST   /api/v1/auth/register            # Registration
POST   /api/v1/auth/login               # Basic JWT (24h expiry)
```

### Known Limitations
1. **No Pagination**: `/api/v1/users` returns entire dataset (2GB+ user records)
   - Memory risk for database and API
   - Network bandwidth waste
   - Client timeout vulnerability

2. **No Rate Limiting**: Vulnerable to abuse, no quotas per client/IP

3. **Unstructured Error Responses**: Inconsistent error formats, no request tracing

4. **Missing Metadata**: No timestamps (created_at, updated_at), change tracking

5. **Monolithic Auth**: JWT only, no token scopes or refresh mechanism

6. **No Request Tracing**: Difficult to debug across services, no correlation IDs

### Current Traffic Profile
- ~5,000 requests/minute (baseline)
- ~200 concurrent connections
- p99 latency: <200ms
- Data size: ~2GB user records
- Client distribution:
  - 30 internal services
  - 45 external partners
  - ~200 mobile clients

---

## 3. Target State (v2)

### v2 API Endpoints
```
GET    /api/v2/users?limit=20&offset=0&sort=created_at&filter[status]=active
POST   /api/v2/users
GET    /api/v2/users/{id}
PUT    /api/v2/users/{id}              # Full update
PATCH  /api/v2/users/{id}              # Partial update (new)
DELETE /api/v2/users/{id}
POST   /api/v2/auth/register
POST   /api/v2/auth/login
POST   /api/v2/auth/logout             # (new)
POST   /api/v2/auth/refresh            # (new)
GET    /api/v2/profile
PUT    /api/v2/profile
GET    /api/v2/profile/preferences     # (new)
PUT    /api/v2/profile/preferences
GET    /api/v2/health/status           # (new)
GET    /api/v2/health/ready            # (new)
```

### v2 Features

#### Pagination
- **Offset/Limit** (default, recommended for most use cases)
  - Query: `?limit=20&offset=0` (max limit: 100, default: 20)
  - Metadata: total count, current page, has_more flag
  - Simple, stateless, intuitive

- **Cursor-Based** (for large datasets >10k records)
  - Query: `?limit=20&cursor=<opaque_cursor>`
  - Metadata: next_cursor, has_more flag
  - Handles concurrent deletions, scales better for large offsets

#### Rate Limiting
- **Per-User** (authenticated): 1,000 req/hour
- **Per-IP** (unauthenticated): 500 req/hour
- **Per-Partner** (isolated buckets via X-Client-Id header): custom per SLA
- **Global** (circuit breaker): 100,000 req/minute
- **Burst Allowance**: 20% spike tolerance (per-user: 1200 req burst)
- **Fallback**: If Redis unavailable >30s, allow traffic (prefer availability)
- **Response Headers**:
  ```
  X-RateLimit-Limit: 1000
  X-RateLimit-Remaining: 945
  X-RateLimit-Reset: 1710777600
  X-RateLimit-RetryAfter: 35  (429 only)
  ```

#### Structured Error Responses (RFC 7807)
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

#### Deprecation Support
- **Headers on v1 responses**:
  ```
  Deprecation: true
  Sunset: Wed, 18 Jun 2026 23:59:59 GMT
  Link: </api/v2/users>; rel="successor-version"
  ```

---

## 4. Architecture Design

### High-Level Service Architecture

```
┌──────────────────────────────────────────────────────┐
│         Client Applications (v1 & v2)                │
└────────────────┬─────────────────────────────────────┘
                 │
        ┌────────▼──────────┐
        │  API Gateway      │
        │ (Version Routing) │
        └────────┬──────────┘
                 │
      ┌──────────┴──────────┐
      │                     │
 ┌────▼────┐         ┌─────▼──────┐
 │ v1 Path │         │ v2 Router   │
 │ (Legacy)│         │             │
 └────┬────┘         └─────┬───────┘
      │                    │
      │              ┌─────▼──────────────┐
      │              │                    │
      │          ┌───▼────┐    ┌─────────▼──┐
      │          │ Auth   │    │ User       │
      │          │ Service│    │ Service    │
      │          └───┬────┘    └─────┬──────┘
      │              │               │
      │          ┌───▼────────────────▼────┐
      │          │  Middleware Layer       │
      │          │  - Rate Limiter         │
      │          │  - Request Tracing      │
      │          │  - Error Handler        │
      │          │  - Auth Validator       │
      │          └────────┬────────────────┘
      │                   │
      └───┬───────────────┘
          │
    ┌─────▼──────────────────┐
    │    Data Layer           │
    │  ┌──────────────────┐   │
    │  │ PostgreSQL DB    │   │
    │  │ (Shared v1/v2)   │   │
    │  └──────────────────┘   │
    │  ┌──────────────────┐   │
    │  │ Redis (Cache &   │   │
    │  │ Rate Limit State)│   │
    │  └──────────────────┘   │
    └──────────────────────────┘
```

### Core Components

#### 1. API Gateway (Version Routing)
**Responsibility**: Request routing, version detection, initial validation

**Version Detection** (in order of precedence):
1. Path-based: `/api/v1/...` → v1, `/api/v2/...` → v2
2. Header-based (Accept): `application/vnd.api+json; version=2` → v2
3. Explicit header: `X-API-Version: 2` → v2
4. Default: v1 (backward compatibility)

**Features**:
- Unique trace ID per request (UUID v4)
- Structured request logging (JSON)
- Request ID propagation to downstream services

#### 2. Authentication Service
**Responsibility**: User registration, login, token validation, refresh logic

**v2 Enhancements**:
- Token scopes (read, write, admin)
- Configurable token expiry per client
- Refresh tokens with rotation
- Device fingerprinting for abuse detection
- Logout endpoint (token invalidation)

#### 3. User Service
**Responsibility**: User profile CRUD, data validation, pagination

**v2 Enhancements**:
- PATCH endpoint for partial updates
- Pagination parameters (limit, offset, cursor)
- Comprehensive filtering (by status, email_verified, etc.)
- Sorting (by created_at, name, email)
- Sub-resources (preferences)

#### 4. Rate Limiting Service
**Responsibility**: Enforce usage quotas per client/user/IP

**Implementation** (Redis-backed):
- **Algorithm**: Token Bucket with distributed quorum voting
  - Quorum: 2/3 Redis replicas must agree on rate limit decision
  - Fallback: If quorum unavailable >30s, allow traffic (prefer availability)
  - Prevents single-node failures from blocking valid requests

**Storage** (Redis):
```
# Per-user rate limit counter
Key: ratelimit:user:{user_id}:endpoint:{endpoint}
Value: {
  "tokens": 945,              # remaining tokens in current window
  "refill_time": 1710777600,  # next refill timestamp
  "last_check": 1710777540
}
TTL: 3600 (1 hour)

# Rate limit configuration (per partner)
Key: ratelimit:config:{user_id}
Value: {
  "tier": "standard",
  "requests_per_hour": 1000,
  "burst_size": 1200
}
TTL: 86400 (24 hours, refreshed on access)

# Admin overrides (emergency)
Key: ratelimit:override:{user_id}
Value: {
  "action": "allow",
  "expires_at": 1710777600,
  "reason": "support_ticket_12345"
}
TTL: 3600 (1 hour, auto-expires)
```

**Per-Partner Isolation**:
- Identify via X-Client-Id header (bulk operations)
- Separate rate limit buckets per partner
- Per-partner circuit breaker: if 10 consecutive 500s → reject for 30s
- Admin tool to manually disable partner traffic (with override codes)

**Circuit Breaker Fallback**:
```
If Redis replication lag > 5s for >2 min:
  1. Alert operations team
  2. Switch to pessimistic mode: apply lower global limit (50k req/min)

If Redis unavailable >30s:
  1. Alert operations team
  2. Switch to allow-all mode (temporary, prefer availability)
  3. Gradually re-enable rate limiting as Redis recovers
```

#### 5. Error Handling Middleware
**Responsibility**: Standardized error responses (RFC 7807 Problem Details)

**Error Categories & HTTP Status Codes**:
| Category | Status | Examples |
|----------|--------|----------|
| `VALIDATION_*` | 400 | `VALIDATION_EMAIL_INVALID` |
| `AUTH_*` | 401/403 | `AUTH_INVALID_TOKEN` |
| `RATE_LIMIT_*` | 429 | `RATE_LIMIT_EXCEEDED` |
| `NOT_FOUND_*` | 404 | `NOT_FOUND_USER` |
| `CONFLICT_*` | 409 | `CONFLICT_DUPLICATE_EMAIL` |
| `SERVER_*` | 500+ | `SERVER_DATABASE_ERROR` |

#### 6. Request Tracing Middleware
**Responsibility**: Correlation ID propagation, performance metrics

**Features**:
- Unique trace ID per request (included in all logs)
- Structured logging (JSON format with trace context)
- Span tracking for each service call (auth → user → database)
- Compatible with centralized logging (Datadog, ELK)

#### 7. Caching Layer
**Responsibility**: Performance optimization via Redis

**Cached Resources**:
- User profiles (invalidated on update)
- Token blacklist (for logout)
- Rate limit counters (explicitly managed)

**Cache Invalidation Strategy**:
- Explicit: update user → invalidate profile cache
- TTL: 1 hour for profiles, 30 min for other resources
- Background job: hourly cache consistency check

---

## 5. Data Flows & Integration Points

### Registration Flow (v1 & v2)

```
Client: POST /api/{version}/auth/register

API Gateway (Version Detection)
  ├─ Extract version from path/header
  ├─ Route to Auth Service
  └─ Generate trace_id

Middleware Chain
  ├─ Rate Limiter Check (5 reg/min per IP)
  ├─ Validation (email format, password strength)
  └─ Request Logger (trace_id)

Auth Service
  ├─ Check email uniqueness (database)
  ├─ Hash password (bcrypt, 12 rounds)
  ├─ Create user record (atomic)
  ├─ Generate JWT token (expiry, scopes)
  └─ Generate refresh_token

Response Formatter
  ├─ v1: {id, email, name, token}
  └─ v2: {data: {id, email, name, created_at, email_verified}, meta: {token, expires_in, refresh_token}, _links}

Response
  ├─ Status: 201 Created
  ├─ Deprecation: true (v1 only)
  ├─ X-Trace-Id: trace-uuid
  └─ Body: {...}
```

### List Users with Pagination (v2)

```
Client: GET /api/v2/users?limit=20&offset=40&sort=created_at&filter[status]=active

Middleware Chain
  ├─ Rate Limiter Check
  │  ├─ Key: user_id + endpoint (/api/v2/users)
  │  ├─ Limit: 100 req/min
  │  └─ Check Redis (quorum voting if distributed)
  │
  ├─ Auth Validator
  │  ├─ Extract token from Authorization header
  │  ├─ Verify signature (cached public key)
  │  └─ Extract user_id, scopes
  │
  └─ Request Logger
     └─ Trace ID: uuid-v4

User Service Query
  ├─ Parse & validate pagination params
  │  ├─ limit: 1-100 (default 20)
  │  ├─ offset: >= 0 (default 0)
  │  └─ Calculate: LIMIT 20 OFFSET 40
  │
  ├─ Apply filters & sorting
  │  ├─ WHERE status = 'active'
  │  ├─ ORDER BY created_at DESC
  │  └─ Index: idx_users_status_created_at
  │
  ├─ Database Query (Indexed)
  │  ├─ SELECT COUNT(*) for total (separate query, cached)
  │  ├─ SELECT users LIMIT 20 OFFSET 40
  │  └─ Execution time tracked
  │
  └─ Response Formatter (v2)
     ├─ Envelope: {data[], meta, _links}
     ├─ meta: {total, limit, offset, page, has_more}
     └─ _links: {self, first, next, prev, last}

Response
  ├─ Status: 200 OK
  ├─ Headers:
  │  ├─ X-RateLimit-Limit: 100
  │  ├─ X-RateLimit-Remaining: 87
  │  ├─ X-Trace-Id: abc-def-123
  │  └─ Deprecation: (not set for v2)
  └─ Body: {...}
```

### Error Flow (v2 Enhanced)

```
Client: POST /api/v2/auth/login (invalid email)

Validation Middleware
  ├─ Validate email format
  └─ Error: Invalid email format

Error Handler Middleware
  ├─ Type: ValidationError
  ├─ Status: 400 Bad Request
  ├─ Build RFC 7807 response with:
  │  ├─ code: VALIDATION_EMAIL_INVALID
  │  ├─ message: User-friendly error text
  │  ├─ details: {field, expected, received}
  │  ├─ trace_id: xyz-123
  │  └─ timestamp: ISO-8601
  └─ Response sent

Response to Client
  ├─ Status: 400 Bad Request
  ├─ Headers:
  │  └─ X-Trace-Id: xyz-123
  └─ Body: RFC 7807 error structure
```

---

## 6. API Specification: v1 vs v2 Detailed Comparison

### Authentication Endpoints

#### v1: POST /api/v1/auth/register
```
Request:
{
  "email": "user@example.com",
  "password": "SecurePassword123!",
  "name": "John Doe"
}

Response (201 Created):
{
  "id": "user-123",
  "email": "user@example.com",
  "name": "John Doe",
  "token": "eyJhbGc..."
}
```

#### v2: POST /api/v2/auth/register
```
Request: (same as v1)

Response (201 Created):
{
  "data": {
    "id": "user-123",
    "email": "user@example.com",
    "name": "John Doe",
    "created_at": "2026-03-18T10:30:00Z",
    "email_verified": false
  },
  "meta": {
    "token": "eyJhbGc...",
    "token_expires_in": 3600,
    "token_type": "Bearer",
    "refresh_token": "ref_123..."
  },
  "_links": {
    "self": "/api/v2/users/user-123",
    "verify_email": "/api/v2/auth/verify-email"
  }
}

Headers:
X-RateLimit-Limit: 5
X-RateLimit-Remaining: 4
X-Trace-Id: trace-uuid
```

### User List Endpoint

#### v1: GET /api/v1/users
```
Response (200):
{
  "users": [
    {"id": "user-1", "email": "user1@example.com", "name": "User 1"},
    {"id": "user-2", "email": "user2@example.com", "name": "User 2"},
    ... (all users, no pagination)
  ]
}

Problems:
- Unbounded response (2GB+ possible)
- No pagination support
- Network timeout for large datasets
```

#### v2: GET /api/v2/users?limit=20&offset=0
```
Query Parameters:
- limit: 20 (max: 100, default: 20)
- offset: 0 (default: 0)
- sort: created_at (default) | name | email
- filter[status]: active | inactive
- filter[email_verified]: true | false

Response (200):
{
  "data": [
    {
      "id": "user-1",
      "email": "user1@example.com",
      "name": "User 1",
      "status": "active",
      "created_at": "2026-03-10T10:30:00Z",
      "updated_at": "2026-03-15T10:30:00Z"
    },
    ...
  ],
  "meta": {
    "total": 1547,
    "limit": 20,
    "offset": 0,
    "page": 1,
    "total_pages": 78,
    "has_more": true
  },
  "_links": {
    "self": "/api/v2/users?limit=20&offset=0",
    "first": "/api/v2/users?limit=20&offset=0",
    "next": "/api/v2/users?limit=20&offset=20",
    "prev": null,
    "last": "/api/v2/users?limit=20&offset=1520"
  }
}

Headers:
X-RateLimit-Limit: 100
X-RateLimit-Remaining: 92
X-Trace-Id: trace-uuid
```

#### v2: Cursor-Based Pagination (Alternative)
```
Query: GET /api/v2/users?limit=20&cursor=eyJpZCI6IjEyMzQ1In0=

Cursor Format (Base64 encoded JSON):
{
  "id": "last_record_id",
  "timestamp": "2026-03-18T10:30:00Z",
  "hash": "sha256_checksum"  # validates cursor integrity
}

Response:
{
  "data": [...],
  "meta": {
    "limit": 20,
    "has_more": true
  },
  "_links": {
    "self": "/api/v2/users?limit=20&cursor=...",
    "next": "/api/v2/users?limit=20&cursor=eyJpZCI6IjIzNDU2In0="
  }
}
```

### User Update Endpoint

#### v1: PUT /api/v1/users/{id}
```
Request: (must provide all fields)
{
  "email": "newemail@example.com",
  "name": "New Name"
}

Response (200):
{
  "id": "user-123",
  "email": "newemail@example.com",
  "name": "New Name"
}
```

#### v2: PATCH /api/v2/users/{id} (Partial Updates)
```
Request: (only required fields)
{
  "name": "New Name"
}

Response (200):
{
  "data": {
    "id": "user-123",
    "email": "user@example.com",  # unchanged
    "name": "New Name",
    "created_at": "2026-03-10T10:30:00Z",
    "updated_at": "2026-03-18T11:45:00Z"
  },
  "_links": {
    "self": "/api/v2/users/user-123"
  }
}

Headers:
X-RateLimit-Limit: 100
X-RateLimit-Remaining: 91
X-Trace-Id: trace-uuid
```

### Error Responses (v2 Detailed)

#### Validation Error (400)
```
Status: 400 Bad Request

{
  "type": "https://api.example.com/errors/validation_failed",
  "title": "Validation Failed",
  "status": 400,
  "detail": "Password does not meet security requirements",
  "instance": "/api/v2/auth/register",
  "request_id": "req-abc123",
  "timestamp": "2026-03-18T11:45:00Z",
  "errors": [
    {
      "field": "password",
      "code": "VALIDATION_PASSWORD_WEAK",
      "message": "Must contain 1 uppercase, 1 number, 1 special char",
      "requirements_failed": ["uppercase", "special_char"]
    }
  ],
  "_help": "https://docs.example.com/errors/VALIDATION_PASSWORD_WEAK"
}
```

#### Authentication Error (401)
```
Status: 401 Unauthorized

{
  "type": "https://api.example.com/errors/auth_failed",
  "title": "Authentication Failed",
  "status": 401,
  "detail": "Token is expired",
  "request_id": "req-def456",
  "timestamp": "2026-03-18T11:45:00Z",
  "errors": [
    {
      "field": "authorization",
      "code": "AUTH_TOKEN_EXPIRED",
      "message": "Token expired at 2026-03-18T10:45:00Z",
      "refresh_available": true
    }
  ],
  "_help": "https://docs.example.com/errors/AUTH_TOKEN_EXPIRED"
}
```

#### Rate Limit Error (429)
```
Status: 429 Too Many Requests

{
  "type": "https://api.example.com/errors/rate_limit_exceeded",
  "title": "Rate Limit Exceeded",
  "status": 429,
  "detail": "Too many requests",
  "request_id": "req-ghi789",
  "timestamp": "2026-03-18T11:45:30Z",
  "errors": [
    {
      "field": "rate_limit",
      "code": "RATE_LIMIT_EXCEEDED",
      "message": "Limit: 100 req/min, Reset: 2026-03-18T11:46:00Z",
      "limit": 100,
      "remaining": 0,
      "reset_at": "2026-03-18T11:46:00Z"
    }
  ],
  "_help": "https://docs.example.com/errors/RATE_LIMIT_EXCEEDED"
}

Headers:
X-RateLimit-Limit: 100
X-RateLimit-Remaining: 0
X-RateLimit-Reset: 1710777600
Retry-After: 30
```

#### Conflict Error (409)
```
Status: 409 Conflict

{
  "type": "https://api.example.com/errors/resource_conflict",
  "title": "Resource Conflict",
  "status": 409,
  "detail": "Email is already registered",
  "request_id": "req-jkl012",
  "instance": "/api/v2/auth/register",
  "timestamp": "2026-03-18T11:45:00Z",
  "errors": [
    {
      "field": "email",
      "code": "CONFLICT_DUPLICATE_EMAIL",
      "message": "Email already registered to user-789",
      "existing_user_id": "user-789",
      "recovery_options": ["password_reset", "contact_support"]
    }
  ],
  "_help": "https://docs.example.com/errors/CONFLICT_DUPLICATE_EMAIL"
}
```

---

## 7. Pagination Strategy

### Offset-Based Pagination (v2 Default)

**Pros**: Simple, intuitive, familiar to clients, stateless
**Cons**: Inefficient for large offsets (requires scanning), inconsistent with concurrent deletions

**Query Structure**:
```
GET /api/v2/users?limit=20&offset=40

SQL Generated:
SELECT * FROM users
ORDER BY created_at DESC
LIMIT 20 OFFSET 40
```

**Response Metadata**:
```json
{
  "meta": {
    "total": 1547,           # Total record count
    "limit": 20,             # Page size
    "offset": 40,            # Current position
    "page": 3,               # Current page (1-indexed)
    "total_pages": 78,       # Total pages
    "has_more": true         # More records exist
  }
}
```

**Performance Optimization** (for large offsets):
- **Index**: `CREATE INDEX idx_users_created_at ON users(created_at DESC)`
- **Denormalization** (optional): Cache total_count in separate table, refresh hourly
- **Query Limit**: max offset = 1,000,000 (prevent full table scans)

### Cursor-Based Pagination (v2 Alternative, for >10k records)

**Pros**: Efficient for large datasets, handles concurrent deletions, scales better
**Cons**: Opaque cursors, must order by unique field, more complex

**Query Structure**:
```
GET /api/v2/users?limit=20&cursor=eyJpZCI6IjEyMzQ1In0=

# Cursor decodes to: {"id": "12345", "timestamp": "...", "hash": "..."}

SQL Generated:
SELECT * FROM users
WHERE id > '12345'
ORDER BY id ASC
LIMIT 20
```

**Cursor Format** (Base64 encoded):
```json
{
  "id": "last_record_id",
  "timestamp": "2026-03-18T10:30:00Z",
  "hash": "sha256_of_id_plus_secret"  # prevent cursor tampering
}
```

**Response with Cursor**:
```json
{
  "data": [...],
  "meta": {
    "limit": 20,
    "has_more": true
  },
  "_links": {
    "self": "/api/v2/users?limit=20&cursor=...",
    "next": "/api/v2/users?limit=20&cursor=eyJpZCI6IjIzNDU2In0="
  }
}
```

### Implementation Recommendation
- **Default**: Offset-based (familiar, easier client migration from v1)
- **Alternative**: Cursor-based for endpoints with >10k records
- **Client Choice**: Offer both; client indicates preference with parameter
- **API Validation**:
  - Offset mode: max limit 100, min offset 0
  - Cursor mode: max limit 100, validate cursor format before decoding

---

## 8. Backward Compatibility Strategy

### Dual-Stack Deployment (Weeks 7-9)

```
┌─────────────────────────────────────────────┐
│     Load Balancer / API Gateway             │
│  Routes by: path (/api/v1 vs /api/v2),    │
│  header (Accept, X-API-Version), or        │
│  user-agent (gradual client rollout)       │
└────────────┬────────────────────────────────┘
             │
     ┌───────┴───────┐
     │               │
 ┌───▼─────┐    ┌───▼──────┐
 │  V1     │    │ V2       │
 │ Cluster │    │ Cluster  │
 │ (Stable)│    │ (New)    │
 │ 60%     │    │ 40%      │
 │ traffic │    │ traffic  │
 └────┬────┘    └────┬─────┘
      │              │
      └──────┬───────┘
             │
        ┌────▼──────────┐
        │  Shared DB    │
        │  (PostgreSQL) │
        │  (Multi-AZ)   │
        └───────────────┘
```

### Routing Rules (Priority Order)

1. **URL Path-Based** (highest priority):
   - `/api/v1/*` → v1 cluster
   - `/api/v2/*` → v2 cluster

2. **Header-Based**:
   - `Accept: application/vnd.api+json; version=2` → v2
   - `X-API-Version: 2` → v2
   - No version header → v1 (with deprecation warning added)

3. **User-Agent-Based** (gradual rollout during Phase 3):
   - Opt-in clients → v2 (tracked via user-agent string)
   - Others → v1 until Week 10

### Database Compatibility

**Schema Changes** (backward compatible, additive only):
```sql
-- Week 1: Add new columns (nullable, defaults)
ALTER TABLE users ADD COLUMN created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE users ADD COLUMN updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE users ADD COLUMN email_verified BOOLEAN DEFAULT FALSE;
ALTER TABLE users ADD COLUMN last_login_at TIMESTAMP NULL;

-- Week 2: Create indices for v2 queries
CREATE INDEX idx_users_created_at ON users(created_at DESC);
CREATE INDEX idx_users_email_verified ON users(email_verified) WHERE email_verified = true;

-- Week 3: Create audit table (optional)
CREATE TABLE user_audit (
  id SERIAL PRIMARY KEY,
  user_id VARCHAR(255) NOT NULL,
  operation VARCHAR(50),  -- INSERT, UPDATE, DELETE
  changed_fields JSONB,
  changed_by VARCHAR(255),
  changed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id)
);

-- Populate timestamps for existing records during off-peak (Week 6)
UPDATE users SET
  created_at = COALESCE(created_at, NOW() - interval '7 days'),
  updated_at = COALESCE(updated_at, NOW())
WHERE created_at IS NULL
LIMIT 1000;  -- Run in batches to avoid locking
```

**v1 Compatibility**:
- v1 clients don't see new columns (response filtering)
- v1 inserts still work (column defaults applied)
- v1 queries unaffected (no schema destruction)

### Deprecation Communication

**Headers on v1 Responses**:
```
Deprecation: true
Sunset: Sun, 18 Jun 2026 00:00:00 GMT
Link: </api/v2/users>; rel="successor-version"
```

**Migration Helper Endpoint** (v2):
```
GET /api/v2/migration-guide?from=v1

Response:
{
  "current_version": "v2",
  "deprecation_timeline": {
    "announced": "2026-03-18",
    "sunset_date": "2026-06-18",
    "days_remaining": 90
  },
  "breaking_changes": [
    {
      "v1_endpoint": "/api/v1/users",
      "v2_endpoint": "/api/v2/users",
      "v2_changes": [
        "Pagination required (limit, offset)",
        "Response wrapped in {data, meta, _links}",
        "New rate limit headers",
        "Enhanced error responses"
      ],
      "migration_example": "..."
    }
  ],
  "_links": {
    "docs": "https://docs.example.com/v2-migration",
    "support": "https://support.example.com"
  }
}
```

---

## 9. Testing Strategy

### Testing Pyramid (Target: 88% Overall Coverage)

```
                    ▲
                   /E\
                  / E \
                 /  E  \        E2E Tests (5%)
                /_______\       ~20 tests
               /         \
              / I T       \
             /  I T  \     \    Integration Tests (30%)
            /____I T__\     \   ~80 tests
           /            \    \
          / U  U  U      \    \
         /___U__U__U_____ \____\

        Unit Tests (65%)
        ~250 tests
```

### Coverage Targets

| Component | Line | Branch | Function | Target Overall |
|-----------|------|--------|----------|-----------------|
| Auth | 90% | 88% | 95% | 90% |
| User Management | 85% | 83% | 90% | 85% |
| Profile | 85% | 83% | 90% | 85% |
| Pagination | 95% | 92% | 100% | 95% |
| Rate Limiting | 90% | 88% | 95% | 90% |
| Error Handling | 95% | 93% | 100% | 95% |
| Authorization | 90% | 88% | 95% | 90% |
| **Overall** | **88%** | **87%** | **94%** | **88%** |

---

### Unit Tests (~250 tests)

#### Auth Module (30+ tests)
- **Register**: valid, duplicate email, weak password, invalid format, error responses
- **Login**: valid, invalid credentials, account locked, error responses
- **Logout**: token invalidation, session cleanup
- **Refresh**: valid token, expired token, token rotation
- **Token validation**: signature, expiry, scopes

#### User Management (40+ tests)
- **getUsers()**: pagination (page 1, 100, boundary), sorting (multiple fields), filtering (by status, email_verified), invalid params, response structure
- **getUser()**: existing, non-existent (404), deleted (404)
- **createUser()**: valid, duplicate email (409), invalid format (400), password requirements, response structure
- **updateUser()**: update name/email/status, partial updates, uniqueness, immutable fields, authorization
- **deleteUser()**: soft delete, idempotency, cascade effects

#### Profile Module (20+ tests)
- **getProfile()**: authenticated (200), unauthenticated (401), includes preferences
- **updateProfile()**: bio, avatar, timezone, validation (max 500 chars), immutable fields
- **getPreferences()**: defaults, structure
- **updatePreferences()**: notification settings, theme, enum validation

#### Error Handling (25+ tests)
- **Validation** (400): missing fields, invalid types, constraints
- **Auth** (401): missing token, invalid signature, expired
- **Authorization** (403): insufficient permissions, resource ownership
- **Not Found** (404): user, resource
- **Conflict** (409): duplicate email, constraints
- **Rate Limit** (429): headers set, response body, Retry-After
- **Server** (500): generic message, no internal details, trace ID

#### Rate Limiting (30+ tests)
- **Token bucket**: refill rate, burst capacity, reset time
- **Per-endpoint**: login 5/min, general 100/min, correct limits applied
- **Per-client**: isolation by IP/user_id
- **Distributed quorum**: 2/3 replicas vote, fallback to allow if quorum unavailable
- **Headers**: X-RateLimit-* set correctly

#### Pagination (35+ tests)
- **Offset/Limit**: page 1, 100, boundary cases (empty, single, large dataset)
- **Cursor**: opaque cursor, validity, expiry, integrity hash
- **Sorting**: created_at, name, email (ascending/descending)
- **Filtering**: by status, email_verified, multiple filters
- **Metadata**: total count accurate, has_more flag correct

---

### Integration Tests (~80 tests)

#### End-to-End Workflows
- **Signup + Login**: register → login → access protected → verify JWT issued
- **Token Lifecycle**: login → token issued → refresh before expiry → new token → logout → token invalid
- **User CRUD with Pagination**: create 100 users → list with pagination (20/page) → verify total → verify all accessible via pagination → update from page 3 → delete → adjust pagination
- **Rate Limit Enforcement**: login endpoint 5/req → 6th returns 429 → wait for reset → succeeds; per-client isolation (different IPs separate buckets)
- **Profile Management**: get → update → verify changes; preferences: get → update → verify
- **Authorization**: user cannot access other profile; cannot delete other users (non-admin); admin can delete any; regular user blocked from /api/v2/admin

#### Database Integration
- **Transaction Safety**: concurrent registration with email uniqueness constraint; update consistency; delete cascades
- **Data Integrity**: user count matches pagination total; timestamps accurate; soft deletes excluded from queries; status transitions valid
- **Query Performance**: pagination query <100ms for 1M records (indexed); filtering efficient; sorting without full table scan

#### Error Scenarios
- **Concurrent Operations**: simultaneous registration (email conflict); simultaneous updates; simultaneous deletes
- **State Consistency**: rate limit state accurate under concurrent requests; token state consistent; session cleanup after logout
- **Graceful Degradation**: database timeout → 503 with proper message; cache miss → fallback to database

---

### E2E Tests (~20 critical journeys)

#### Critical User Journeys
1. **New User Signup & Profile Setup**
   - Register account
   - Verify email (if required)
   - Login
   - Set profile picture
   - Configure notification preferences
   - Verify settings persisted

2. **User Discovery (Admin)**
   - List all users (paginated)
   - Filter by status
   - Sort by registration date
   - Export list
   - Verify permissions per role

3. **Account Deletion (GDPR)**
   - User requests deletion
   - Confirmation email sent
   - Delete after confirmation
   - Verify data removed/anonymized
   - Verify cannot login

4. **Rate Limit Enforcement (Client)**
   - Make rapid requests
   - Receive 429 with X-RateLimit-Reset
   - Wait and retry
   - Request succeeds

5. **Token Refresh Flow**
   - Login → tokens issued
   - Wait for token near expiry
   - Use refresh_token → new tokens
   - Seamless session continuation
   - Logout → tokens invalid

#### Cross-Client Compatibility
- Web (JavaScript/TypeScript)
- Mobile (iOS/Android)
- Desktop (Electron)
- CLI (curl/httpie)
- Testing tools (Postman, Insomnia)

#### Backward Compatibility
- v1 endpoints unchanged, identical response format
- v1 clients can coexist with v2
- No forced upgrade deadline (until month 3)
- Graceful migration path provided

---

### Performance Testing

#### Load Testing (Baseline: 1,000 req/sec)
```bash
npm run test:load -- --vus=100 --duration=5m --ramp-up=1m

Target Results:
- Throughput: 1000+ req/sec (maintain baseline)
- p50 latency: <100ms
- p95 latency: <200ms
- p99 latency: <500ms
- Error rate: <0.1%
```

**Pagination Impact**:
- page=1, limit=20: <100ms
- page=100, limit=20 (2000 offset): <200ms
- page=10000, limit=20 (on indexed query): <300ms

**Rate Limiting Overhead**:
- Per-request check: <5ms (in-memory or local Redis)
- Distributed quorum voting: <20ms (if remote)

#### Stress Testing (Spike Handling)
```
Spike: 10x normal traffic (5000 → 50k req/sec)

Expected Behavior:
- Graceful degradation (not crash)
- Queue requests if needed
- Shed requests with 429 (rate limit) or 503 (overloaded)
- Recovery to normal latency <30s
```

#### Endurance Testing
```
8-hour test @ 500 req/sec

Target:
- No memory leaks
- Connection pool stable (no exhaustion)
- No performance degradation over time
- Error rate < 0.1%
```

---

### Validation Gates (10 stages)

#### Pre-Deployment Gates

**Gate 1: Unit Test Success**
```
Criteria:
- All unit tests pass
- Code coverage >= 88% (line coverage)
- No skipped tests (.only, .skip)
- No flaky tests (run 3x consecutively)
- No warnings in output
Blocker: YES → prevents integration testing
Command: npm run test:unit -- --coverage
```

**Gate 2: Integration Test Success**
```
Criteria:
- All integration tests pass
- Database state verified after each test
- No orphaned data (cleanup verified)
- Concurrent test runs succeed (no race conditions)
Blocker: YES
Timeout: 10 minutes
Command: npm run test:integration
```

**Gate 3: Linting & Code Quality**
```
Criteria:
- ESLint: 0 errors, 0 warnings
- TypeScript: no type errors
- Prettier: formatting passes
- Security scan: no high/critical vulns
Blocker: YES
Command: npm run lint && npm run type-check
```

**Gate 4: Backward Compatibility**
```
Criteria:
- v1 API responds identically to current production
- Response diff < 0.1% variance (allowed: timestamps)
- No v1 endpoint latency regression > 5%
- All v1 client libraries still work
Blocker: YES (Phase 2+)
Command: npm run test:backward-compat
```

#### Staging Validation Gates

**Gate 5: E2E Test Suite**
```
Criteria:
- All critical journeys pass
- Error scenarios handled gracefully
- Rate limiting enforced correctly
- Pagination works for all filter/sort combinations
Blocker: YES
Timeout: 15 minutes
Environment: Staging (staging DB, mocked external services)
```

**Gate 6: Load Testing**
```
Criteria:
- Throughput >= 1000 req/sec (baseline maintained)
- p99 latency <= 500ms
- Error rate < 0.1%
- Rate limiter enforces limits correctly
Blocker: YES (Phase 2+)
Duration: 5 minutes baseline
Tool: k6, JMeter, or Locust
```

**Gate 7: Compatibility Matrix**
```
Criteria:
- Auth flow works with all client types
- Pagination works with JavaScript, Python, curl, Go, Ruby
- Error responses parseable by all clients
- Rate limit headers present in all responses
Blocker: YES
Clients tested: JS (fetch, axios), Python (requests), curl, Go, Ruby
```

**Gate 8: Data Integrity**
```
Criteria:
- No data corruption during migration
- User count matches v1 and v2
- Timestamps preserved
- Soft deletes enforced (deleted users not returned)
Blocker: YES
Database: Staging clone (read-only verification)
```

#### Production Validation Gates

**Gate 9: Smoke Tests (Continuous)**
```
Criteria:
- Critical endpoints respond < 1 second
- Auth succeeds for 99.9% of requests
- Error rate < 0.1%
Blocker: YES (triggers rollback if fails)
Frequency: Every 5 minutes
Threshold: 3 consecutive failures = automatic rollback
```

**Gate 10: Regression Testing (Post-Deploy)**
```
Criteria:
- v1 response matches golden baseline (byte-for-byte, timestamps ignored)
- v2 response structure matches specification
- No new errors in error logs
Blocker: YES (must complete within 1 hour post-deploy)
Baseline: Previous production golden files
```

---

### Test Execution

```bash
# Unit tests (5 min)
npm run test:unit

# Integration tests (10 min)
npm run test:integration

# E2E tests (15 min)
npm run test:e2e

# Load test (5-30 min)
npm run test:load -- --duration=5m --vus=100

# Full CI pipeline (45 min)
npm run ci:test

# Pre-commit hook (smoke tests)
npm run test:smoke
```

---

## 10. Risk Management & Failure Mode Analysis

### Technical Risks (Probability × Impact Matrix)

| Risk | Probability | Impact | Mitigation |
|------|-------------|--------|-----------|
| Dual-write data divergence (v1 ≠ v2) | High | **Critical** | Hourly reconciliation job with checksums; write to v1 first (source of truth), then v2 with async retry |
| Rate limiter false positives | Medium | **High** | Quorum voting (2/3 replicas); circuit breaker with fallback-allow; admin override mechanism |
| Pagination cursor corruption | Medium | **High** | Cursor integrity hash (SHA256); cursor decode error handling; fallback to offset mode |
| JWT compatibility breaking | Low | **High** | Token format unchanged; exp/iat preserved; only add v2 scopes claim |
| DB performance regression | Medium | **High** | Load test baseline 5x peak; index pre-creation; query optimization |
| Cascading client failures | Medium | **High** | Service timeout 10s strict (not client timeout); per-partner circuit breaker; request queue |
| Client SDK versioning chaos | Medium | **Medium** | Semantic versioning; SDK version header; support 2 prior minor versions |
| Cache invalidation bugs | Low | **Medium** | Explicit invalidation on updates; TTL-based fallback; cache consistency job |

### Operational Risks

| Risk | Probability | Impact | Mitigation |
|------|-------------|--------|-----------|
| Insufficient logging/observability | Medium | **Critical** | Structured JSON logging with trace_id; centralized logging (Datadog/ELK); pre-built dashboards |
| Runbook not followed in incident | Medium | **High** | On-call drills monthly; automated runbook suggestions; post-incident review process |
| Partner notification failure | Low | **High** | 3-email campaign + in-app notifications + account manager outreach |
| Regional deployment skew | Medium | **Medium** | Synchronized deployments; region-aware canary thresholds |
| v1 traffic spike during transition | Low | **Medium** | Auto-scaling policies; circuit breaker; fallback to v1-only mode |
| Redis replication lag | Medium | **High** | 3-replica cluster; monitor lag >5s alert; auto-failover; fallback to allow-all |

### Business Risks

| Risk | Probability | Impact | Mitigation |
|------|-------------|--------|-----------|
| Partners can't migrate in time | Low | **High** | 6-month total window; white-glove support; deadline extension negotiation |
| Revenue impact from partner churn | Low | **Critical** | Early communication of benefits; clear migration path; dedicated support channel |
| Public perception of instability | Medium | **Medium** | Transparent status page; proactive incident communication; detailed post-mortems |

---

### Catastrophic Failure Modes & Mitigation

#### FM-1: Dual-Write Divergence (Data Inconsistency)

**Scenario**: Write succeeds on v2 but fails on v1; reader gets stale data from v1.

**Detection**:
- Automated reconciliation job (hourly) compares row counts, checksums
- Alert if `|v1_rows - v2_rows| > 10`
- Client-side read verification (optional checksum in response)

**Mitigation**:
1. Write to v1 first (source of truth)
2. If v1 succeeds, write to v2
3. If v2 fails: log, alert, retry async (exponential backoff, max 24 hours)
4. Async reconciliation worker: reads from v1, writes to v2
5. Keep v1 → v2 mapping log for 30 days (recovery audit trail)

**Rollback**:
- Stop accepting v2 traffic
- Drain in-flight requests (5-second timeout)
- Resume v1-only mode
- Manual data recovery if needed

---

#### FM-2: Rate Limiter Misbehavior (False Positives)

**Scenario**: Legitimate users blocked; legitimate requests rejected with 429.

**Detection**:
- Alert if `rate_limit_rejection_ratio > 5%` (p99 of users)
- Correlate with client SDK versions
- Monitor Redis replication lag (`>5s` = alert)

**Mitigation**:
1. **Quorum Voting**: 2/3 Redis replicas must agree on rate limit decision
2. **Circuit Breaker**: If quorum unavailable >30s, allow all traffic (prefer availability)
3. **Admin Override**: Whitelist IP ranges, users for emergency (manual + auto-revoke after 1 hour)
4. **Fallback Mode**: If Redis down >30s, apply simple IP-based limit (not Redis-dependent)

**Rollback**:
- Increase global limit by 50%
- Reduce per-user limit to v1 baseline (effectively unlimited)
- Switch to IP-based throttling only (no Redis dependency)

---

#### FM-3: Pagination Cursor Corruption

**Scenario**: Cursor decoding fails; clients stuck unable to fetch next page.

**Detection**:
- Alert if `cursor_decode_error_ratio > 0.1%`
- Log all cursor decode failures with request context
- Monitor distinct error patterns (base64 decode, timestamp invalid, hash mismatch)

**Mitigation**:
1. Cursor format: `{version}:{base64(id:timestamp:hash)}`
2. Validate hash before decoding (detects corruption)
3. Fallback cursor: "reset to offset=0 if invalid"
4. Client SDK retry logic: reset pagination on decode error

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
1. Per-partner rate limiting (separate buckets)
2. Request timeout: 10s strict (half of partner's typical 20s timeout)
3. Bulk header: `X-Client-Id` for identifying partners
4. Circuit breaker per partner: 10 consecutive 500s → reject for 30s (with override codes)
5. Admin tool to manually disable partner traffic

**Rollback**:
- Disable problematic partner's v2 access
- Route back to v1 transparently
- Incident review before re-enabling

---

### Degradation Scenarios (Non-Catastrophic)

#### FD-1: Elevated Error Rates (Non-Critical)
**Threshold**: Error rate > 1% for >2 minutes

**Response**:
1. Alert on-call engineer
2. Check obvious issues (recent deploy, dependency outage)
3. If v2-specific: start gradual traffic shift back to v1 (reduce to 90% v2, then 80%, etc.)
4. If widespread: check infrastructure (DB, Redis, network)

#### FD-2: Performance Degradation
**Threshold**: p99 latency > 500ms OR p50 latency > 200ms for >5 minutes

**Response**:
1. Check for slow queries (pagination query plan)
2. Check Redis latency (if rate limiter is slow)
3. Adjust pagination limits if needed (reduce max from 100 to 50)
4. Scale up database read replicas
5. If unresolved in 10 min: reduce v2 traffic to 50%

#### FD-3: Redis Replication Lag
**Threshold**: Replication lag > 5s

**Response**:
1. Check network between Redis nodes
2. Monitor CPU on replication leader
3. Temporarily increase `max_sync_bytes_per_sec`
4. If lag > 30s for >2 min: fail over to standby node
5. If cascading failures: disable rate limiting (fallback-allow mode)

---

## 11. Rollback Strategy

### Rollback Triggers

**IMMEDIATE (0–5 min)**:
- Unplanned 500+ error spike (>10% error rate)
- Data corruption detected (v1 vs v2 mismatch >100 rows)
- Security vulnerability in v2 discovered
- Major partner escalation (>50 clients affected)
- Authentication failures >0.5%

**RAPID (5–15 min)**:
- Rate limiter causing >5% of traffic to be rejected (false positives)
- Performance degradation (p99 >1s sustained >5 min)
- Data consistency drift (reconciliation detects >1% mismatch)
- Cascading 500+ errors for >2 min

**NORMAL (1–24 hours)**:
- Pagination bugs in <1% of requests
- Non-critical error responses (4xx)
- Minor client SDK issues

### Rollback Procedures (4 Levels)

#### Level 1: Traffic Shift (0–5 min execution)
```bash
# Gradually shift traffic back to v1
# Target: shift 100% of traffic in 5 minutes (20% per minute)

curl -X POST https://api.example.com/admin/rollback \
  -d '{"target_v2_traffic_percent": 80, "duration_seconds": 60}'

# Monitor: v2_traffic_percent gauge → 80% over 60 seconds
# If error rate drops: continue shifting to 60%, 40%, 20%, 0%
# If error rate stays high: proceed to Level 2

Automation: Canary system auto-triggers if metrics exceed thresholds
Manual override: On-call can trigger immediately via Slack bot
```

**Prerequisites**:
- v1 cluster must be healthy
- Load balancer capable of weighted routing

**Success Criteria**:
- v2 traffic reduced to target %
- Error rate decreases within 2 minutes
- v1 latency stays <200ms p99

#### Level 2: Feature Flag Disable (5–15 min execution)
```bash
# Disable v2 service code entirely
# v2 endpoints return 503 Service Unavailable
# Clients must fall back to v1 (or fail gracefully)

curl -X POST https://api.example.com/admin/feature-flags \
  -d '{"flag": "v2_enabled", "value": false}'

# Propagation: 5–10 seconds (all servers)
# Monitor: v2 request latency → drops to near-zero (mostly 503s)
# Verify: v1 handling 100% of traffic

Automation: Triggered manually by on-call
Reversal: Set flag back to true once root cause fixed and verified in staging
```

**Prerequisites**:
- v1 must be handling 100% of traffic (verify in Level 1)
- Circuit breaker on v2 → v1 redirection enabled
- Clients configured to handle 503 gracefully

**Success Criteria**:
- All v2 endpoints return 503
- v1 traffic increases to 100%
- Error rate normalized

#### Level 3: Container Revert (5–30 min execution)
```bash
# Revert to previous release
# Git revert, rebuild, redeploy

git revert HEAD --no-edit
make deploy ENV=production

# Monitoring:
# - Pod restart time: ~30s per pod
# - Traffic recovery: ~5s (load balancer health checks)
# - Total time: ~5 minutes (rolling deployment)

Automation: Manual, requires approval from Tech Lead
Execution: DevOps pipeline (CI/CD)
Verification: All endpoints responding, no 500+ errors
```

**Prerequisites**:
- Previous version proven stable (monitor for 5 min)
- Deployment pipeline tested in staging
- Rollback branch identified (git tag or commit)

**Success Criteria**:
- Pods re-started successfully
- Health checks pass
- v1 traffic back to normal

#### Level 4: Database Rollback (15 min–2 hours execution)
**Scenario**: Dual-write corruption requires reverting v2 datastore

```bash
# 1. Restore v2 database from point-in-time backup (T - 10 min)
# 2. Run data reconciliation: copy clean data from v1 to v2
# 3. Validate checksums
# 4. Resume v2 traffic

aws rds restore-db-instance-to-point-in-time \
  --db-instance-identifier user-mgmt-v2-db-rollback \
  --source-db-instance-identifier user-mgmt-v2-db \
  --restore-time 2026-03-18T14:20:00Z \
  --backup-retention-period 35

# Estimated time:
# - PITR restore: 10–15 min (depends on data size)
# - Data validation: 5–10 min
# - Reconciliation (v1 → v2): 5–10 min
# - Traffic resume: 5 min
# Total: 25–50 minutes

Automation: Manual, requires DBA approval
Testing: PITR procedure tested monthly in staging
Logging: All recovery steps logged with timestamps for audit
```

**Prerequisites**:
- Automated backups enabled (hourly PITR window)
- PITR window: 35 days
- Restore requires separate RDS cluster (not in-place)
- Data validation scripts ready (checksum comparison)

**Success Criteria**:
- Database restored to known-good state
- Data consistency verified
- v2 endpoints functional
- No data loss

### Rollback Decision Matrix

| Scenario | Error Rate | Latency | Immediate Action | Follow-up | Owner |
|----------|-----------|---------|------------------|-----------|--------|
| v2 error spike | >10% | Any | Level 1 (shift 50%) | Root cause | On-call |
| Data mismatch | Any | Any | Level 2 (disable flag) | DB reconciliation | DBA |
| Security bug | Any | Any | Level 1 + patch | Level 3 (revert) | Security |
| Auth down | >0.5% | Any | Level 1 (full shift) | Investigation | Platform |
| Rate limiter false pos | Any | Any | Level 2 + circuit breaker | Logic review | API |
| Partner cascading | >50% partner errors | Any | Level 1 (shift 50%) | White-glove call | Partner mgmt |
| DB connection failure | Any | >5s p99 | Level 3 (revert) | Infrastructure | DevOps |

---

## 12. Monitoring & Observability

### Key Performance Indicators (KPIs)

**Business Metrics**:
```
v2_traffic_percentage           # % of total requests on v2
v2_adoption_by_client_type      # Internal / Partner / Mobile split
partner_migration_progress      # % of partners live on v2
v2_error_rate_vs_v1            # Error rate comparison
v2_p99_latency_vs_v1           # Latency comparison
rollback_frequency              # Unplanned rollbacks/month (target: 0)
client_satisfaction_nps         # Post-migration survey (target: >8/10)
```

**Technical Metrics**:
```
# Dual-write consistency
data_consistency_drift          # % of rows with v1 ≠ v2 (goal: 0%)
dual_write_failure_rate         # % writes failing on v2 after v1 success
reconciliation_duration         # Time for hourly reconciliation job

# Rate limiting
rate_limit_hit_ratio            # % of requests hitting limits (baseline)
rate_limit_rejection_ratio      # % of requests rejected (429)
rate_limiter_latency_p99        # Redis round-trip time
redis_replication_lag           # Seconds between primary & replica

# Pagination
cursor_decode_error_ratio       # % of invalid cursors
pagination_latency_p99          # Latency for /users with pagination
max_offset_requested            # Track outlier offset values

# Error handling
error_response_format_valid     # % of 4xx/5xx responses in RFC 7807
request_id_coverage             # % of requests with req_id
field_level_error_detail        # % of validation errors with fields[]

# Client compatibility
sdk_version_distribution        # Histogram of SDK versions in use
deprecation_header_compliance   # % of clients reading Sunset header
v1_only_clients                # Count of clients not migrating
```

### Production Monitoring (Real-Time Dashboard)

```
┌──────────────────────────────────────────────────────────────┐
│ V1→V2 Migration Status (Live)                               │
├─────────────────────────┬──────────────────────────────────┤
│ V2 Traffic: 45%         │ Errors: 0.3% (v1) | 0.2% (v2)   │
│ Target: 50% (on track)  │ Latency p99: 120ms (v1) | 135ms │
├─────────────────────────┼──────────────────────────────────┤
│ Data Consistency        │ Rate Limiter Health              │
│ Drift: 0 rows           │ Redis Replication Lag: 100ms     │
│ Last reconcile: 2m ago  │ Hit Ratio: 0.8% (normal)        │
├─────────────────────────┼──────────────────────────────────┤
│ Partner Migration       │ Critical Alerts                  │
│ 15/45 live (~33%)       │ ✓ All clear (0 P1 alerts)      │
│ Next: Acme Corp (ETA 3d)│                                 │
└─────────────────────────┴──────────────────────────────────┘
```

### Incident Dashboard (Auto-Triggered)

```
┌──────────────────────────────────────────────────────────────┐
│ INCIDENT: High Error Rate Detected (6:15 PM)               │
├──────────────────────────────────────────────────────────────┤
│ V2 Error Rate: 8.3% (threshold: 1%)                         │
│ Affected Endpoint: POST /api/v2/auth/login (95% of errors) │
│ Affected Clients: Mobile SDK v1.2.0 (68% of errors)        │
│ Root Cause (detected): SDK timeout loop (p99 latency 2.5s)│
│                                                              │
│ Suggested Actions:                                          │
│ 1. Shift 50% traffic back to v1 (1 click)                  │
│ 2. Page API team lead                                       │
│ 3. Check recent deployment (v2 release 5 min ago)          │
│                                                              │
│ [SHIFT 50%]  [FULL ROLLBACK]  [DISMISS]                   │
└──────────────────────────────────────────────────────────────┘
```

### Alerting Rules

| Alert | Condition | Severity | Action |
|-------|-----------|----------|--------|
| V2 Error Rate High | error_rate > 1% for 2 min | P1 | Page on-call |
| Data Consistency Drift | drift > 100 rows (1 hour) | P1 | Page DBA |
| Dual-Write Failures | failure_rate > 0.1% | P2 | Monitor, investigate |
| Rate Limiter Lag | redis_latency_p99 > 100ms | P2 | Investigate Redis |
| Cursor Decode Errors | error_ratio > 0.1% | P2 | Investigate SDK |
| Authentication Down | login_error_rate > 0.5% | P1 | Page on-call, rollback |
| Pagination Latency | p99_latency > 500ms | P2 | Investigate queries |
| Partner Critical Error | client_error_rate > 10% | P1 | Page partner mgmt |
| Redis Replication Lag | lag > 5s for >2 min | P2 | Investigate network |
| Cascading 500s | 500_error_rate > 5% for 1 min | P1 | Auto-rollback triggered |

### Structured Logging (JSON Format)

```json
{
  "timestamp": "2026-03-18T14:30:45.123Z",
  "request_id": "req-abc123-xyz",
  "trace_id": "trace-789",
  "api_version": "v2",
  "endpoint": "POST /api/v2/auth/login",
  "method": "POST",
  "user_id": "user-456",
  "client_id": "mobile-app-v1.5.0",
  "status_code": 200,
  "latency_ms": 125,
  "rate_limit_remaining": 999,
  "error": null
}
```

---

## 13. Database Considerations

### Schema Evolution (Backward Compatible)

```sql
-- Week 1: Add new columns (non-breaking, with defaults)
ALTER TABLE users ADD COLUMN created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE users ADD COLUMN updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE users ADD COLUMN email_verified BOOLEAN DEFAULT FALSE;
ALTER TABLE users ADD COLUMN last_login_at TIMESTAMP NULL;

-- Week 2: Create indices for v2 queries
CREATE INDEX idx_users_created_at ON users(created_at DESC);
CREATE INDEX idx_users_email_verified ON users(email_verified) WHERE email_verified = true;

-- Week 3: Create audit table (optional, for change tracking)
CREATE TABLE user_audit (
  id SERIAL PRIMARY KEY,
  user_id VARCHAR(255) NOT NULL,
  operation VARCHAR(50),  -- INSERT, UPDATE, DELETE
  changed_fields JSONB,
  changed_by VARCHAR(255),
  changed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (user_id) REFERENCES users(id)
);

-- Week 6: Backfill timestamps for existing records (during off-peak)
UPDATE users SET
  created_at = COALESCE(created_at, NOW() - interval '7 days'),
  updated_at = COALESCE(updated_at, NOW())
WHERE created_at IS NULL
LIMIT 1000;  -- Run in batches to avoid table locking
```

### Performance Optimization

**Pagination Denormalization** (optional, for extreme scale):
```sql
-- Cache total_users count (refreshed hourly)
CREATE TABLE users_page_stats (
  total_count INT,
  last_updated_at TIMESTAMP,
  PRIMARY KEY (total_count)
);

-- Scheduled job every 5 min:
UPDATE users_page_stats SET
  total_count = (SELECT COUNT(*) FROM users),
  last_updated_at = NOW();

-- Use cached count for pagination metadata (approximate)
-- Sacrifices accuracy for performance
```

**Connection Pool Tuning**:
- v1 cluster: 20 conn/instance × 5 instances = 100 total
- v2 cluster: 30 conn/instance × 3 instances = 90 total
- Shared DB: Configure PostgreSQL `max_connections = 250` (headroom for scaling)

---

## 14. Communication & Training

### Internal Communication Timeline

**Week 1** (Kickoff):
- Announcement email: migration plan, timeline, FAQs
- Tech talk: 1-hour deep dive on v2 features, migration path
- Slack channel: #api-v2-migration (updates, Q&A, incident notifications)

**Week 3** (Start of internal migration):
- Retrospective on Phase 1 findings
- Service owners briefing: migration checklist, timeline
- Weekly syncs: 30-minute status updates (every Wednesday)

**Week 7** (Start of external notification):
- Partner outreach campaign begins
- Documentation updated on public API docs site
- SDK releases published to package registries

---

### External Communication (Partner Campaign)

**Email Campaign** (3 emails over 30 days):

**Email 1** (Week 7): "Introducing v2 API - Pagination & Rate Limiting"
- Subject: New features, benefits, timeline
- Content: Feature highlights, backward compat guarantee, migration incentives
- CTA: Start testing v2 in staging environment
- Attachment: Migration guide PDF, API specification, SDK documentation

**Email 2** (Week 9): "v2 API Open Beta - 30 Days to Migrate"
- Subject: Final call before deprecation, deadline clarity
- Content: Urgency, support availability, success stories from early adopters
- CTA: Migrate to v2 or request extension
- Support: Office hours calendar, dedicated Slack channel link

**Email 3** (Week 11): "v1 Deprecation - Final Week"
- Subject: Last chance, hard deadline (Week 13 sunset)
- Content: Timeline, support availability escalation, what happens if you don't migrate
- CTA: Finish migration or lose v1 access (auto-redirect to v2 errors)
- Support: Emergency hotline (24/7 during final week)

---

### In-App Notifications (for Mobile Clients)

**Week 7**: Gentle notice (banner, no action required)
> "New v2 API available with improved features - Learn More"

**Week 9**: Stronger notice (modal, "Learn More" button)
> "Migrate to v2 - v1 will be discontinued in 4 weeks"

**Week 11**: Actionable notice (blocking modal, "Update Now" button)
> "Update required: v1 API is deprecated. Update to latest version."

---

### Training Materials

**Video Series** (5 × 10-min videos):
1. Intro to v2 features (pagination, rate limiting, better errors)
2. Pagination deep dive (offset vs cursor, best practices)
3. Rate limiting handling (understand headers, implement exponential backoff)
4. Error response handling (RFC 7807 parsing, retry logic)
5. Migration step-by-step (code examples for each client type)

**Migration Runbooks** (per client type):
- Backend service migration (Node.js, Python, Go, Java)
- Mobile app migration (iOS, Android)
- CLI/tooling migration (curl, httpie, custom scripts)

**SDK Examples**:
- GitHub repo with v1→v2 migration code samples
- Live migration example: before/after comparison
- Error handling patterns (with exponential backoff)
- Rate limit handling (reading headers, implementing queues)

**FAQ Document**:
- Common questions about v1 vs v2 differences
- Troubleshooting guide (e.g., "Why am I getting 429?")
- Support contact info by issue type

**Office Hours**:
- Weekly 1-hour zoom sessions (Wednesdays 2 PM UTC, Fridays 10 AM PT)
- Recorded for async consumption
- Live Q&A with API team members

---

## 15. Timeline & Phases

### Phase 1: Foundation & Infrastructure (Weeks 1-2)

**Objectives**:
- Establish test harness and validation gates
- Deploy dual-stack infrastructure (v1 + v2 side-by-side)
- Design v2 API specification

**Deliverables**:
- [ ] Comprehensive test infrastructure (unit, integration, E2E)
- [ ] v2 API spec (OpenAPI/Swagger)
- [ ] Dual-mode server (v1 + v2 routing)
- [ ] Test data factories (users, tokens, fixtures)
- [ ] Golden baselines (v1 API response snapshots)
- [ ] CI/CD pipeline with 10 validation gates

**Test Deliverables**:
- [ ] Unit test framework with target 88% coverage
- [ ] Integration test database setup
- [ ] E2E test environment (staging-like)
- [ ] Load test scripts (k6/JMeter)
- [ ] All 30+ basic unit tests for auth, user, error modules (passing initially fails, then pass as impl progresses)

**Phase 1 Exit Criteria**:
- [ ] All unit tests fail initially (red, not implemented yet)
- [ ] Test infrastructure operational and CI pipeline green
- [ ] v1 and v2 coexist in same process (no cross-contamination)
- [ ] Golden baselines captured for v1 endpoints
- [ ] Team trained on test pyramid and validation gates

---

### Phase 2: Feature Implementation & Validation (Weeks 3-8)

#### Weeks 3-4: V2 Core Implementation
- [ ] Implement Auth Service (register, login, logout, refresh)
- [ ] Implement User Service (CRUD with pagination)
- [ ] Implement Profile Service (profile + preferences)
- [ ] Rate Limiting middleware (Redis token bucket)
- [ ] Error Handling middleware (RFC 7807 responses)
- [ ] Request Tracing middleware (trace IDs)

**Test Coverage**:
- [ ] Unit tests: 88%+ coverage achieved
- [ ] Integration tests: CRUD workflows, pagination, auth flow
- [ ] Backward compatibility: v1 endpoints unchanged, responses identical

**Exit Criteria**:
- Gate 1: Unit tests pass (88% coverage)
- Gate 2: Integration tests pass
- Gate 3: Linting passes (ESLint, TypeScript, Prettier)
- Gate 4: Backward compatibility verified

#### Weeks 5-6: Performance & Load Testing
- [ ] Database migrations (add new columns, indices)
- [ ] Pagination query optimization
- [ ] Rate limiter tuning (per-endpoint limits)
- [ ] Caching layer implementation

**Performance Testing**:
- [ ] Load test: 1000 req/sec baseline maintained
- [ ] Pagination: page 1 <100ms, page 10000 <300ms
- [ ] Rate limiting: <5ms overhead per check
- [ ] Stress test: 10x spike handled gracefully
- [ ] Endurance: 8-hour test <0.1% error rate

**Test Coverage**:
- [ ] E2E critical journeys: 100% (all 5 scenarios)
- [ ] Compatibility matrix: all client types
- [ ] Data integrity: checksums, user count match
- [ ] Regression testing: golden baselines vs v2

**Exit Criteria**:
- Gate 5: E2E tests pass (15 min, all critical journeys)
- Gate 6: Load test passes (1000+ req/sec, p99 <500ms)
- Gate 7: Compatibility matrix passes
- Gate 8: Data integrity verified

#### Weeks 7-8: Staging Validation
- [ ] Deploy v2 to staging environment
- [ ] Full end-to-end testing with real database
- [ ] Rollback procedure dry-run (deploy → rollback → verify v1)
- [ ] Prepare production deployment runbook
- [ ] Prepare communication templates

**Validation**:
- [ ] Smoke tests: critical endpoints <1s response
- [ ] Regression testing: v1 response matches baseline <0.1% diff
- [ ] No new errors in logs
- [ ] Team readiness: runbook reviews, on-call drills

**Phase 2 Exit Criteria**:
- [ ] v2 production-ready (all gates green)
- [ ] Performance meets or exceeds v1
- [ ] Rollback procedure tested and documented
- [ ] All team members trained on incident response

---

### Phase 3: Rollout & Stabilization (Weeks 9-12)

#### Week 9: Canary Release (5% Traffic)
- [ ] Deploy v2 to production
- [ ] Configure load balancer: 5% v2, 95% v1
- [ ] Monitor error rates, latency, resource usage
- [ ] Success criteria: <0.1% error increase, <5% latency impact

**Monitoring**:
- [ ] Dashboard live (v2 traffic, error rate, latency)
- [ ] Alerts configured (P1: >1% error rate, P2: latency >500ms)
- [ ] On-call schedule activated
- [ ] Incident response team on standby

**Partner Communication**:
- Email 1 sent: "v2 available, start testing"
- Migration guide published
- SDKs released to package registries

**Week 9 Exit Criteria**:
- [ ] Gate 9: Smoke tests passing continuously
- [ ] Gate 10: Regression testing clean
- [ ] Error rate <0.1%, latency impact <5%
- [ ] No rollback needed

#### Week 10: Beta Release (25% Traffic)
- [ ] Increase v2 traffic: 25%, v1 traffic: 75%
- [ ] Client onboarding begins
- [ ] Support tickets monitored closely
- [ ] v1 deprecation warnings sent to all clients

**Partner Migration**:
- Email 2 sent: "Open beta, 30 days to migrate"
- Office hours started (weekly)
- Dedicated Slack channel for support
- Account manager outreach to strategic partners

**Week 10 Exit Criteria**:
- [ ] Error rate remains <0.1%, latency stable
- [ ] <2 critical support issues (resolvable within 4 hours)
- [ ] >10% of partners testing v2
- [ ] No unplanned rollback

#### Weeks 11-12: Broader Release (75% → 100% Traffic)
- [ ] Week 11: 75% v2, 25% v1
- [ ] Week 12: 95%+ v2, <5% v1 (only laggards)
- [ ] Heavy client migration during this window
- [ ] Final bug fixes and optimizations
- [ ] Prepare v1 deprecation announcement

**Partner Migration Pushes**:
- Email 3 sent (Week 11): "Final week to migrate"
- Personal calls to critical partners
- Emergency support hotline (24/7)
- Migration incentives (early adopter perks)

**Week 12 Exit Criteria** (Phase 3 Complete):
- [ ] 95%+ traffic on v2
- [ ] <0.1% error rate v2 vs v1
- [ ] 90%+ partner migration
- [ ] Post-launch monitoring report completed
- [ ] Production v1 marked read-only (optional, for final week)

---

### Week 13 (Decommission, not detailed phases above but mentioned in risk analysis)
- [ ] v1 API endpoints disabled
- [ ] Sunset date announced (30 days before final shutdown)
- [ ] Maintenance mode v1 available for 30 more days (read-only)
- [ ] Publish v1 shutdown blog post
- [ ] Archive v1 docs and code (git tag)

---

## 16. Deployment Strategy

### Infrastructure Requirements

**v2 Deployment Architecture**:
```
┌─────────────────────────────────────────────┐
│   Application Load Balancer                 │
│  (Weighted routing, health checks)          │
└──────────────┬──────────────────────────────┘
               │
       ┌───────┴────────────┐
       │                    │
   ┌───▼─────┐         ┌───▼──────┐
   │ v1 Pods │         │ v2 Pods  │
   │ (10)    │         │ (5)      │
   │ Load:   │         │ Load:    │
   │ 95%→60% │         │  5%→40%  │
   └────┬────┘         └────┬─────┘
        │                   │
        └─────┬─────────────┘
              │
        ┌─────▼──────┐
        │ Shared DB  │
        │PostgreSQL  │
        │(Multi-AZ)  │
        │(read repls)│
        └────────────┘
```

### Canary Deployment Steps

**Step 1: Build & Push Image** (Week 9, Tuesday)
```bash
docker build -t user-api:v2.0.0 .
docker push gcr.io/project/user-api:v2.0.0
```

**Step 2: Deploy to Canary** (Week 9, Tuesday 2 AM UTC, off-peak)
```bash
kubectl set image deployment/user-api-v2 \
  user-api=gcr.io/project/user-api:v2.0.0 \
  --record
```

**Step 3: Configure Traffic Split** (Week 9, Tuesday 2:05 AM)
```yaml
apiVersion: networking.istio.io/v1beta1
kind: VirtualService
metadata:
  name: user-api
spec:
  hosts:
  - user-api
  http:
  - match:
    - headers:
        x-api-version:
          exact: "2"
    route:
    - destination:
        host: user-api-v2
  - route:
    - destination:
        host: user-api-v1
      weight: 95
    - destination:
        host: user-api-v2
      weight: 5
```

**Step 4: Monitor Metrics** (Week 9, Tuesday 2:15 AM - 6 AM)
- Error rate (target: <0.1% increase)
- P99 latency (target: <5% increase)
- Database connection pool usage
- Cache hit ratios
- Rate limit rejection ratio

**Step 5: Automated Decision** (Week 9, Tuesday 6 AM)
- If all metrics OK: increase to 25% (Week 10)
- If metrics degraded: Level 1 rollback (shift to 0%)

---

## 17. Success Metrics & Validation

### Go/No-Go Gates (by Phase)

#### Phase 1 Exit Gate (End of Week 2)
- [ ] v2 endpoints deployed and responding (<200ms p99 latency)
- [ ] Canary metrics dashboard live and validated
- [ ] Test infrastructure operational (all 8 gates working)
- [ ] Runbook tested by on-call team (dry-run)
- [ ] Team trained on rollback procedures

**Go Decision**: All above criteria met, zero critical blockers

#### Phase 2 Exit Gate (End of Week 8)
- [ ] 88%+ code coverage achieved (line, branch, function)
- [ ] All 10 validation gates passing consistently
- [ ] Integration test error rate = 0%
- [ ] Load test: 1000+ req/sec, p99 <500ms, <0.1% error
- [ ] No rollbacks in past 7 days
- [ ] Backward compatibility: v1 response diff <0.1%

**Go Decision**: All above criteria met, v2 production-ready

#### Phase 3 Exit Gate (End of Week 12)
- [ ] 95%+ traffic on v2 (measure v2_traffic_percentage metric)
- [ ] Error rate v2 = v1 ±0.1%
- [ ] 90%+ partner migration (internal + external clients)
- [ ] 0 escalations (or <2 minor issues resolved within 4 hours)
- [ ] External documentation fully updated and published

**Go Decision**: All above criteria met, GA announcement ready

---

### Quantitative Success Metrics

| Metric | Target | Measurement | Owner |
|--------|--------|-------------|-------|
| **Code Coverage** | 88%+ | codecov.io CI report | Tech Lead |
| **Critical Path E2E** | 99.9%+ pass rate | CI logs, weekly report | QA Lead |
| **v2 Error Rate** | <0.1% increase vs v1 | CloudWatch/Datadog | On-call |
| **v2 p99 Latency** | <5% increase vs v1 | Prometheus metrics | Platform |
| **Data Consistency** | <1% drift (reconciliation catches) | Hourly automated job | DBA |
| **Rate Limit Accuracy** | 99.99% | Load test + production metrics | API Team |
| **Partner Adoption** | 95% by end of week 12 | API logs (User-Agent, version header) | Product |
| **Rollback Capability** | <5 minutes to execute | Dry-run tested | DevOps |
| **Unplanned Downtime** | 0 minutes (target) | Incident reports | Platform |
| **Client Satisfaction** | NPS >8/10 | Post-migration survey | Product |

---

## 18. Implementation Roadmap (Week-by-Week)

### Week 1: Test Infrastructure & API Design
- [ ] Set up Jest/Vitest, database test containers, E2E framework
- [ ] Design v2 API spec (OpenAPI) with team alignment
- [ ] Write 30+ unit tests (auth, user, error modules) — initially fail
- [ ] Create test data factories (users, tokens)
- [ ] Set up CI/CD pipeline with 8 validation gates
- [ ] Capture v1 API golden baselines

### Week 2: Dual-Mode Server & Planning
- [ ] Implement dual-mode server (v1 + v2 routing)
- [ ] Deploy to staging environment
- [ ] Write integration test infrastructure (test database, fixtures)
- [ ] Design database migrations (add new columns)
- [ ] Document rollback procedure with bash scripts
- [ ] Schedule team training on test pyramid

### Week 3: Auth Service Implementation
- [ ] Implement Auth Service (register, login, logout, refresh)
- [ ] Implement password hashing (bcrypt, 12 rounds)
- [ ] Implement JWT token generation with scopes
- [ ] Write 50+ integration tests (signup → login → access flow)
- [ ] Unit test coverage: Auth module 90%
- [ ] Backward compat test: v1 /auth endpoints unchanged

### Week 4: User Service & Rate Limiting
- [ ] Implement User Service (CRUD, pagination)
- [ ] Implement Rate Limiting middleware (Redis token bucket)
- [ ] Create Redis rate limit schema
- [ ] Write 40+ user CRUD tests + 30+ rate limit tests
- [ ] Test pagination (offset, cursor, boundary cases)
- [ ] Unit test coverage: User module 85%, Rate limit 90%

### Week 5: Error Handling & Database
- [ ] Implement Error Handling middleware (RFC 7807)
- [ ] Implement Request Tracing (trace IDs)
- [ ] Implement Caching layer (Redis)
- [ ] Run database migrations (add columns, indices)
- [ ] Write 25+ error handling tests
- [ ] Load test baseline: 1000 req/sec established

### Week 6: Performance Optimization
- [ ] Optimize pagination queries (indices, denormalization if needed)
- [ ] Tune rate limiter (per-endpoint limits)
- [ ] Implement connection pool tuning
- [ ] Run performance benchmarks (load, stress, endurance)
- [ ] Load test results: p99 <500ms, <0.1% error confirmed
- [ ] All 88%+ coverage targets achieved

### Week 7: Staging Validation & Comms
- [ ] Deploy v2 to staging (full staging environment)
- [ ] Run full E2E test suite (20 critical journeys)
- [ ] Rollback dry-run (deploy → rollback → verify v1)
- [ ] Prepare production runbook & communications
- [ ] Partner communication: Email 1 sent ("v2 available")
- [ ] SDKs released to package registries

### Week 8: Finalization & Readiness
- [ ] Finalize rollback procedures (all 4 levels tested)
- [ ] Complete incident response training (on-call drills)
- [ ] Monitor staging for 1 week (zero issues required)
- [ ] Dashboard & alerting fully configured
- [ ] Team certification: all members ready for on-call
- [ ] Production deployment approved by Tech Lead + DevOps

### Week 9: Canary Release (5% Traffic)
- [ ] Deploy v2 to production (off-peak, Tuesday 2 AM)
- [ ] Load balancer: 95% v1, 5% v2 traffic
- [ ] Monitor closely (error rate, latency, resource usage)
- [ ] No rollback needed (metrics good)
- [ ] Partner communication: Office hours started

### Week 10: Beta Release (25% Traffic)
- [ ] Increase v2 traffic to 25%, v1 to 75%
- [ ] Partner communication: Email 2 sent ("Open beta")
- [ ] Monitor support tickets (target: <2 critical issues)
- [ ] Dedicated Slack channel active
- [ ] Account manager outreach to key partners

### Weeks 11-12: Rollout (75% → 100% Traffic)
- [ ] Week 11: 75% v2, 25% v1
- [ ] Week 12: 95%+ v2, <5% v1
- [ ] Partner communication: Email 3 sent ("Final week")
- [ ] Emergency support hotline active
- [ ] Heavy client migration during this window
- [ ] Phase 3 exit criteria verified

---

## 19. Conclusion

This merged migration plan provides a comprehensive, low-risk pathway to REST API v2 with:

### Key Strengths

1. **Comprehensive Architecture**: Service-oriented design with explicit middleware, data flows, and specific patterns (Redis schema, routing strategy, caching) necessary for implementation

2. **Holistic Risk Management**: Technical, operational, and business risks identified with specific failure mode analysis, detection methods, multi-level rollback procedures, and phase-based go/no-go gates

3. **Rigorous Testing**: Pyramid structure (65% unit, 30% integration, 5% E2E) with 88% coverage targets, detailed test scenarios, 10-stage validation gates, CI/CD integration, and weekly roadmap

4. **Backward Compatibility**: Dual-stack deployment strategy, additive-only schema changes, deprecation headers, 3-month window for client migration, and graceful v1/v2 coexistence

5. **Observability & Monitoring**: Real-time dashboards, comprehensive metric collection, incident auto-detection, structured logging with tracing, and clear alerting rules

6. **Clear Timeline**: 12-week phases with weekly breakdown, go/no-go gates at each phase boundary, partner communication cadence, and concrete deliverables

### Critical Success Factors

- **Discipline**: Follow the testing pyramid, validation gates, and runbooks exactly
- **Communication**: Keep partners informed with 3-email campaign + in-app notifications
- **Monitoring**: Real-time dashboards with actionable alerts enable rapid incident response
- **Preparation**: Rollback procedures tested monthly; on-call drills ensure team readiness
- **Humility**: Willingness to rollback quickly if metrics degrade, rather than pushing through

### Expected Outcome

By the end of Week 12, **95%+ traffic on v2** with:
- Zero unplanned downtime
- <0.1% error rate increase
- <5% latency increase
- 90%+ partner migration
- Strong client satisfaction (NPS >8/10)
- Documented lessons learned for v3 planning

---

**Document Version**: 1.0 (Merged Plan)
**Merge Date**: 2026-03-18
**Source Plans**: architecture, risk, testing
**Next Review**: 2026-04-18 (post-Phase 2)
