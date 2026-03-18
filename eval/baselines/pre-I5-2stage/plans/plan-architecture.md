# Plan: REST API Migration from v1 to v2 - User Management Service

## Executive Summary

This plan outlines the migration of the user management service REST API from v1 to v2, introducing pagination, rate limiting, and improved error responses while maintaining full backward compatibility during a 3-month transition period. The migration follows a dual-stack architecture pattern, allowing clients to migrate at their own pace with clear deprecation timelines.

**Key Objectives:**
- Zero downtime during transition
- Client-chosen migration timeline
- Enhanced API features (pagination, rate limiting, error handling)
- Maintained data integrity and security
- Clear deprecation pathway

---

## 1. Current State Analysis (v1)

### 1.1 v1 API Endpoints

**Authentication:**
- `POST /api/v1/auth/register` - User registration
- `POST /api/v1/auth/login` - User authentication
- `POST /api/v1/auth/logout` - Session termination
- `POST /api/v1/auth/refresh-token` - Token refresh

**User Management:**
- `GET /api/v1/users` - List users (no pagination, all results returned)
- `GET /api/v1/users/{id}` - Get user by ID
- `POST /api/v1/users` - Create user
- `PUT /api/v1/users/{id}` - Update user profile
- `DELETE /api/v1/users/{id}` - Delete user

**Profile Management:**
- `GET /api/v1/profile` - Get authenticated user profile
- `PUT /api/v1/profile` - Update authenticated user profile
- `DELETE /api/v1/profile` - Delete authenticated user account

### 1.2 v1 Limitations

| Issue | Impact | Priority |
|-------|--------|----------|
| No pagination | Large result sets cause memory issues, slow responses | HIGH |
| No rate limiting | API vulnerable to abuse, DoS attacks | HIGH |
| Generic error responses | Difficult debugging, poor client UX | MEDIUM |
| No request/response versioning | Clients can't distinguish API versions | MEDIUM |
| No request ID tracking | Difficult to debug issues across services | MEDIUM |
| No rate limit headers | Clients can't anticipate throttling | LOW |

### 1.3 v1 Technology Stack

- **Framework:** Express.js / Node.js
- **Database:** PostgreSQL
- **Authentication:** JWT (access + refresh tokens)
- **Logging:** Structured JSON logs
- **Deployment:** Docker/Kubernetes

---

## 2. Target State (v2)

### 2.1 v2 API Endpoints

**Authentication (unchanged endpoint structure, enhanced responses):**
- `POST /api/v2/auth/register`
- `POST /api/v2/auth/login`
- `POST /api/v2/auth/logout`
- `POST /api/v2/auth/refresh-token`

**User Management (with pagination support):**
- `GET /api/v2/users?page=1&limit=20&sort=created_at:desc` - List with pagination
- `GET /api/v2/users/{id}` - Get user by ID
- `POST /api/v2/users` - Create user
- `PUT /api/v2/users/{id}` - Update user profile
- `DELETE /api/v2/users/{id}` - Delete user

**Profile Management:**
- `GET /api/v2/profile` - Get authenticated user profile
- `PUT /api/v2/profile` - Update authenticated user profile
- `DELETE /api/v2/profile` - Delete authenticated user account

### 2.2 v2 Enhancements

**Pagination:**
```json
{
  "data": [...],
  "pagination": {
    "page": 1,
    "limit": 20,
    "total": 150,
    "totalPages": 8,
    "hasNextPage": true,
    "hasPreviousPage": false
  },
  "meta": {
    "version": "2.0.0",
    "requestId": "req-abc123def456"
  }
}
```

**Rate Limiting:**
- Headers: `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`
- Per-user limits: 1000 requests/hour (authenticated), 100 requests/hour (anonymous)
- Per-IP limits: 500 requests/hour
- Endpoint-specific limits: Authentication (50/hour), User creation (100/hour)

**Improved Error Responses:**
```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Request validation failed",
    "details": [
      {
        "field": "email",
        "issue": "Invalid email format",
        "value": "not-an-email"
      }
    ],
    "requestId": "req-abc123def456",
    "timestamp": "2026-03-18T10:30:45Z"
  }
}
```

---

## 3. System Architecture

### 3.1 Component Diagram

```
┌─────────────────────────────────────────────────────┐
│                    Client Layer                      │
│  (Web, Mobile, Third-party Integrations)            │
└────────────┬────────────────────────────────────────┘
             │
     ┌───────▼────────┐
     │ API Gateway    │
     │ (Versioning)   │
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
   │ A  │ M  │ R         │ Log    │
   │ U  │ I  │ L         │ &      │
   │ T  │ D  │ I         │ Metrics│
   │ H  │ D  │ M         │        │
   │    │ L  │ I         │        │
   │ S  │ E  │ T         │        │
   │ V  │    │ E         │        │
   │ C  │    │ R         │        │
   └─┬──┴────┴───┬───────┴────┬───┘
     │           │            │
     │      ┌────▼───┐   ┌────▼────┐
     │      │ Business   │ Security │
     │      │ Logic      │ Service  │
     │      │ Layer      │          │
     │      └────┬───────┴────┬─────┘
     │           │            │
     │      ┌────▼────────────▼───────┐
     │      │  Data Access Layer      │
     │      │  (Repository Pattern)   │
     │      └────┬───────────────┬────┘
     │           │               │
  ┌──▼─────────┐ │        ┌──────▼──────┐
  │ JWT Token  │ │        │ PostgreSQL  │
  │ Cache      │ │        │ Database    │
  │ (Redis)    │ │        │             │
  └────────────┘ │        └─────────────┘
                 │
            ┌────▼─────────────────┐
            │ Message Queue (Kafka)│
            │ (Async Events)       │
            └──────────────────────┘
```

### 3.2 Core Components

#### 3.2.1 API Gateway Layer
- **Route Handler:** Receives HTTP requests, determines API version
- **Version Router:** Dispatches to v1 or v2 implementation stack
- **Middleware Stack:** Applied to both versions
  - CORS validation
  - Request logging
  - Security headers
  - Request ID injection

#### 3.2.2 v1 Stack (Legacy)
- Existing controllers and routes
- Wraps with v2-compatible response envelope (with `meta.version: "1.0.0"`)
- Handled by deprecated middleware flag
- Minimal changes to production code

#### 3.2.3 v2 Stack (New)
- New controllers with enhanced request/response handling
- Pagination middleware
- Rate limiting middleware
- Enhanced error handler
- Improved validation with detailed error messages

#### 3.2.4 Shared Services

**Authentication Service:**
- JWT generation/validation
- Token refresh logic
- Session management
- Shared between v1 and v2

**Rate Limiting Service:**
- Token bucket algorithm
- Redis-backed counters
- Per-user, per-IP, per-endpoint limits
- Headers generation

**Pagination Service:**
- Offset-based pagination for v2
- Cursor-based pagination option (future)
- Total count caching

**Error Handling Service:**
- Standardized error codes
- Detailed error responses
- Request ID tracking
- Logging integration

**Validation Service:**
- Shared validation schemas (Zod, Joi, or similar)
- v1: Returns generic error
- v2: Returns detailed field-level errors

#### 3.2.5 Data Layer
- Repository pattern abstracts database
- No breaking changes to queries
- V2 adds pagination parameters to existing queries

#### 3.2.6 Security Layer
- Input sanitization (shared)
- Output encoding (shared)
- HTTPS enforcement
- CORS policy management
- Rate limit enforcement

#### 3.2.7 Observability Layer
- Structured logging (JSON format)
- Request/response tracing via request ID
- Metrics collection (Prometheus-compatible)
- Performance monitoring

---

## 4. Data Flow

### 4.1 Request Flow (Both Versions)

```
┌──────────────┐
│ Client       │
│ Request      │
└──────┬───────┘
       │
       ▼
┌──────────────────────────────┐
│ 1. API Gateway               │
│    - Route matching          │
│    - Request logging         │
│    - Security headers        │
└──────┬───────────────────────┘
       │
       ▼
┌──────────────────────────────┐
│ 2. Version Router            │
│    - v1 vs v2 detection      │
│    - Dispatch to stack       │
└──────┬───────────────────────┘
       │
   ┌───┴──────────────┐
   │                  │
   ▼                  ▼
┌──────────┐     ┌────────────┐
│ v1 Route │     │ v2 Route   │
└────┬─────┘     └────┬───────┘
     │                │
     ▼                ▼
┌──────────┐     ┌────────────────────┐
│ v1 Auth  │     │ v2 Auth Middleware │
│ Middleware     │ - Token validation │
└────┬─────┘     │ - Rate limiting    │
     │           │ - Input validation │
     │           └────┬───────────────┘
     │                │
     ▼                ▼
┌──────────┐     ┌──────────────┐
│ v1       │     │ v2           │
│ Controller      │ Controller   │
└────┬─────┘     └────┬────────┘
     │                │
     └────┬───────────┘
          │
          ▼
┌──────────────────────────┐
│ Shared Business Logic    │
│ Service Layer            │
└────┬─────────────────────┘
     │
     ▼
┌──────────────────────────┐
│ Repository Layer         │
│ (Data Access)            │
└────┬─────────────────────┘
     │
     ▼
┌──────────────────────────┐
│ PostgreSQL Database      │
└──────────────────────────┘
```

### 4.2 Response Flow (v1 vs v2)

**v1 Response:**
```
┌─────────────────────────────┐
│ v1 Service Response         │
└────────────┬────────────────┘
             │
             ▼
┌─────────────────────────────┐
│ v1 Response Wrapper         │
│ Adds: meta.version = "1.0.0"│
│ Adds: requestId             │
└────────────┬────────────────┘
             │
             ▼
┌─────────────────────────────┐
│ HTTP Response (v1 format)   │
│ Status 200/400/500 etc      │
└─────────────────────────────┘
```

**v2 Response:**
```
┌─────────────────────────────┐
│ v2 Service Response         │
└────────────┬────────────────┘
             │
             ▼
┌─────────────────────────────────┐
│ Pagination Middleware (if list) │
│ - Adds pagination object        │
│ - Adds total count              │
└────────────┬────────────────────┘
             │
             ▼
┌─────────────────────────────────┐
│ v2 Response Envelope            │
│ - Adds meta (version, requestId)│
│ - Adds rate limit headers       │
│ - Enhanced error details        │
└────────────┬────────────────────┘
             │
             ▼
┌─────────────────────────────┐
│ HTTP Response (v2 format)   │
│ With rate limit headers     │
└─────────────────────────────┘
```

### 4.3 Authentication Flow

**Both Versions (Shared):**
```
┌──────────────────────────┐
│ Client submits creds     │
│ POST /auth/login         │
└──────────┬───────────────┘
           │
           ▼
┌──────────────────────────┐
│ Validate credentials     │
│ - Email format           │
│ - Password strength      │
└──────────┬───────────────┘
           │
           ▼
┌──────────────────────────┐
│ Query User Database      │
│ - Find user by email     │
│ - Verify password hash   │
└──────────┬───────────────┘
           │
           ├─ Success ──────┐
           │                │
           └─ Failure ──┐   │
                        │   │
                        │   ▼
                        │  ┌─────────────────────┐
                        │  │ Generate JWT tokens │
                        │  │ - Access token      │
                        │  │ - Refresh token     │
                        │  └──────┬──────────────┘
                        │         │
                        │         ▼
                        │  ┌──────────────────────┐
                        │  │ Cache in Redis       │
                        │  │ - Token invalidation │
                        │  │ - Session data       │
                        │  └──────┬───────────────┘
                        │         │
                        │  ┌──────▼────────────┐
                        │  │ Return response   │
                        │  │ with tokens       │
                        │  └───────────────────┘
                        │
                        ▼
                ┌───────────────────┐
                │ Return 401 Error  │
                │ Invalid creds     │
                └───────────────────┘
```

---

## 5. Integration Points

### 5.1 External System Integrations

**Email Service Integration (both versions):**
- User registration confirmation emails
- Password reset requests
- Account notifications
- Same endpoint, enhanced logging in v2

**Analytics Service:**
- v1: Basic event tracking
- v2: Enhanced tracking with detailed attributes
  - `api_version` field
  - Pagination metrics
  - Rate limit events

**Third-party OAuth Providers:**
- Google OAuth
- GitHub OAuth
- Extended in v2 with provider-specific features

**Mobile App Clients:**
- Update required to use v2 endpoints
- Gradual rollout over 3-month period
- Deprecation warnings in v1 responses

**Admin Dashboard:**
- May use v1 or v2 APIs
- v2 provides better pagination for large user lists
- Rate limit monitoring dashboard new in v2

### 5.2 Internal Service Dependencies

**Notification Service:**
- Async event-driven via message queue
- Publishes events: user.registered, user.deleted, password.changed
- Both versions trigger same events
- v2 includes enhanced metadata in events

**Audit Service:**
- Logs all user mutations (v1 and v2)
- Request ID for correlation
- v2 provides detailed change tracking

**Cache Layer (Redis):**
- Token blacklist (logout invalidation)
- Session data
- Rate limit counters (new in v2)
- Pagination cursor cache

---

## 6. Migration Strategy: Dual-Stack Architecture

### 6.1 High-Level Approach

```
Current State (Pre-Migration)
    ↓
    ├─ Deploy v2 stack (parallel)
    ├─ API Gateway routes to v1 by default
    ├─ v2 features available at /v2 prefix
    │
Transition State (Month 1-3)
    ├─ Clients gradually migrate to /v2
    ├─ Both stacks fully operational
    ├─ Deprecation warnings in v1 responses
    ├─ Monitoring for compatibility issues
    │
Target State (Post-Migration)
    ├─ Majority of traffic on v2
    ├─ v1 in sunset mode (read-only recommendations)
    ├─ EOL notice: v1 to be removed in 6 months
    │
Final State
    └─ v1 completely removed, v2 is default
```

### 6.2 Backward Compatibility Guarantees

**API Contract Preservation:**
- v1 endpoints remain unchanged in request format
- v1 response format remains compatible (with version wrapper)
- v1 HTTP status codes unchanged
- v1 error codes mapped to new error schema

**Data Consistency:**
- Same database schema for both versions
- Shared business logic layer
- No data migration needed (schema-agnostic)
- Transactional integrity maintained

**Authentication Compatibility:**
- JWT tokens valid for both v1 and v2
- Refresh token endpoint works with both versions
- Session management shared

### 6.3 Implementation Phases

#### Phase 1: Foundation (Week 1-2)
1. Set up v2 code structure (parallel to v1)
2. Implement shared services (rate limiting, pagination, enhanced errors)
3. Create API Gateway version routing logic
4. Deploy to staging environment
5. Internal testing of v2 API

#### Phase 2: Initial Release (Week 3-4)
1. Deploy dual-stack to production (v2 behind feature flag)
2. Enable v2 for internal clients and beta testers
3. Monitor performance, error rates, compatibility
4. Gather feedback from early adopters
5. Fix critical issues

#### Phase 3: Gradual Rollout (Week 5-8)
1. Public announcement of v2 API availability
2. Documentation and migration guides published
3. Enable v2 for all clients (opt-in migration)
4. Rate limit: 30% traffic on v2, 70% on v1 (week 5-6)
5. Rate limit: 50% traffic on v2, 50% on v1 (week 7-8)

#### Phase 4: Transition Completion (Week 9-12)
1. Rate limit: 70% traffic on v2, 30% on v1 (week 9-10)
2. Rate limit: 90% traffic on v2, 10% on v1 (week 11)
3. v1 marked as deprecated (removed from primary documentation)
4. Announce EOL date for v1 (6 months out)

---

## 7. Technical Specifications

### 7.1 Pagination Implementation

**Query Parameters:**
- `page`: Integer (default: 1, min: 1)
- `limit`: Integer (default: 20, min: 1, max: 100)
- `sort`: String in format `field:direction` (e.g., `created_at:desc`)
- `filter`: JSON object for advanced filtering (future)

**Response Structure:**
```json
{
  "data": [
    {
      "id": "user-123",
      "email": "user@example.com",
      "createdAt": "2026-03-18T10:00:00Z"
    }
  ],
  "pagination": {
    "page": 1,
    "limit": 20,
    "total": 150,
    "totalPages": 8,
    "hasNextPage": true,
    "hasPreviousPage": false
  },
  "meta": {
    "version": "2.0.0",
    "requestId": "req-abc123",
    "timestamp": "2026-03-18T10:30:45Z"
  }
}
```

**Database Optimization:**
- Add index on `created_at` column
- Implement efficient LIMIT/OFFSET queries
- Cache total count (refresh every 5 minutes)
- Cursor-based pagination available as opt-in

### 7.2 Rate Limiting Implementation

**Algorithm: Token Bucket**
```
User Rate Limit:
  - Authenticated users: 1000 requests/hour (~ 16.67/min)
  - Anonymous users: 100 requests/hour (~ 1.67/min)

IP-Based Limit:
  - 500 requests/hour per IP

Endpoint-Specific Limits:
  - POST /auth/login: 50 requests/hour (brute-force protection)
  - POST /auth/register: 100 requests/hour
  - DELETE /users/{id}: 50 requests/hour (destructive operations)
```

**Response Headers:**
```
X-RateLimit-Limit: 1000
X-RateLimit-Remaining: 987
X-RateLimit-Reset: 1647592200
Retry-After: 3600 (if rate limited)
```

**Storage (Redis):**
```
Key format: `rate_limit:{type}:{identifier}:{endpoint}`
Examples:
  - `rate_limit:user:user-123:global`
  - `rate_limit:ip:192.168.1.1:global`
  - `rate_limit:ip:192.168.1.1:/v2/auth/login`
```

**Rate Limit Exceeded Response (HTTP 429):**
```json
{
  "error": {
    "code": "RATE_LIMIT_EXCEEDED",
    "message": "Too many requests. Please try again after 3600 seconds.",
    "retryAfter": 3600,
    "requestId": "req-abc123",
    "timestamp": "2026-03-18T10:30:45Z"
  }
}
```

### 7.3 Enhanced Error Response Format

**HTTP 400 - Validation Error:**
```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Request validation failed",
    "details": [
      {
        "field": "email",
        "issue": "Invalid email format",
        "value": "not-an-email",
        "suggestion": "Provide a valid email address (e.g., user@example.com)"
      },
      {
        "field": "password",
        "issue": "Too short",
        "minLength": 8,
        "currentLength": 6
      }
    ],
    "requestId": "req-abc123",
    "timestamp": "2026-03-18T10:30:45Z"
  }
}
```

**HTTP 401 - Unauthorized:**
```json
{
  "error": {
    "code": "INVALID_TOKEN",
    "message": "Authentication token is invalid or expired",
    "details": {
      "reason": "expired",
      "expiredAt": "2026-03-18T09:30:45Z"
    },
    "requestId": "req-abc123",
    "timestamp": "2026-03-18T10:30:45Z"
  }
}
```

**HTTP 403 - Forbidden:**
```json
{
  "error": {
    "code": "INSUFFICIENT_PERMISSIONS",
    "message": "You do not have permission to perform this action",
    "requiredPermission": "users:delete",
    "requestId": "req-abc123",
    "timestamp": "2026-03-18T10:30:45Z"
  }
}
```

**HTTP 404 - Not Found:**
```json
{
  "error": {
    "code": "RESOURCE_NOT_FOUND",
    "message": "User with ID 'user-999' not found",
    "resourceType": "User",
    "resourceId": "user-999",
    "requestId": "req-abc123",
    "timestamp": "2026-03-18T10:30:45Z"
  }
}
```

**HTTP 409 - Conflict:**
```json
{
  "error": {
    "code": "DUPLICATE_RESOURCE",
    "message": "A user with this email already exists",
    "field": "email",
    "value": "existing@example.com",
    "requestId": "req-abc123",
    "timestamp": "2026-03-18T10:30:45Z"
  }
}
```

**HTTP 500 - Server Error:**
```json
{
  "error": {
    "code": "INTERNAL_SERVER_ERROR",
    "message": "An unexpected error occurred. Please try again later.",
    "requestId": "req-abc123",
    "timestamp": "2026-03-18T10:30:45Z",
    "support": "Contact support with request ID for investigation"
  }
}
```

### 7.4 Request/Response Versioning

**Version Header Detection:**
```
Option 1: Path-based (Preferred)
  - v1: /api/v1/users
  - v2: /api/v2/users

Option 2: Accept Header (Future support)
  - Accept: application/vnd.api+json;version=2.0.0

Option 3: Custom Header (Future support)
  - X-API-Version: 2.0.0
```

**Request ID Injection:**
```
Input (optional):
  X-Request-ID: custom-123

Output (always present):
  X-Request-ID: req-abc123def456 (generated if not provided)
```

---

## 8. Backward Compatibility Bridge

### 8.1 v1 Response Wrapper

All v1 responses automatically wrapped with v2-compatible metadata:

```javascript
// v1 Controller returns:
{
  id: "user-123",
  email: "user@example.com"
}

// v1 Response Middleware wraps:
{
  data: {
    id: "user-123",
    email: "user@example.com"
  },
  meta: {
    version: "1.0.0",
    requestId: "req-abc123",
    timestamp: "2026-03-18T10:30:45Z",
    deprecationNotice: "API v1 will be deprecated on 2026-09-18. Please migrate to v2."
  }
}
```

### 8.2 Error Code Mapping

| v1 Code | v2 Code | Status | Handling |
|---------|---------|--------|----------|
| `Invalid credentials` | `INVALID_CREDENTIALS` | 401 | Exact mapping |
| `User not found` | `RESOURCE_NOT_FOUND` | 404 | Mapping layer |
| `Validation failed` | `VALIDATION_ERROR` | 400 | Enhanced details |
| `Internal error` | `INTERNAL_SERVER_ERROR` | 500 | Mapping layer |

### 8.3 Deprecation Strategy

**Timeline:**
```
Month 1: Announce v2 availability (no deprecation warnings yet)
Month 2: Add deprecation warnings to v1 responses
Month 3: Remove v2 beta status, mark v1 with EOL date
Month 4-6: Collect metrics on remaining v1 usage
Month 7: Final sunset notice, removal scheduled for Month 12
Month 12: Remove v1 completely
```

**Deprecation Warning Header (Month 2-3):**
```
Deprecation: true
Sunset: 2026-09-18T00:00:00Z
Link: </api/v2/users>; rel="successor-version"
```

**Response Body Notice (Month 2-3):**
```json
{
  "meta": {
    "deprecationNotice": "API v1 is deprecated as of 2026-06-18 and will be removed on 2026-09-18. Please migrate to API v2: https://docs.example.com/migration-guide",
    "migratedEndpoint": "/api/v2/users"
  }
}
```

---

## 9. Data Flow - Detailed Scenarios

### 9.1 Scenario: User Registration (Both Versions)

```
1. Client → POST /api/v{1,2}/auth/register
   {
     "email": "user@example.com",
     "password": "SecurePass123",
     "firstName": "John",
     "lastName": "Doe"
   }

2. API Gateway:
   - Receive request
   - Determine version (v1 or v2)
   - Inject request ID
   - Log request start

3. Version-Specific Middleware:
   v1: Basic validation
   v2: Detailed validation + rate limit check

4. AuthService.register():
   - Validate email uniqueness (database query)
   - Hash password (bcrypt)
   - Create user record
   - Generate JWT tokens
   - Log audit event

5. Database:
   - INSERT INTO users (...)
   - COMMIT transaction

6. Notification Service (async):
   - Publish user.registered event
   - Trigger email confirmation

7. Response Construction:
   v1: {
     data: { id, email, ... },
     meta: { version: "1.0.0", ... }
   }

   v2: {
     data: { id, email, ... },
     meta: { version: "2.0.0", ... },
     authentication: { accessToken, refreshToken }
   }

8. Client receives HTTP 201 Created with response body
```

### 9.2 Scenario: List Users with Pagination (v2 Only)

```
1. Client → GET /api/v2/users?page=2&limit=20&sort=created_at:desc
   Authorization: Bearer {accessToken}

2. API Gateway:
   - Route to v2 handler
   - Inject request ID
   - Validate authorization header

3. v2 Rate Limiting Middleware:
   - Check X-RateLimit-* headers
   - Verify limit not exceeded
   - Return 429 if exceeded

4. v2 Authentication Middleware:
   - Decode JWT token
   - Verify signature
   - Extract user ID
   - Check token expiration

5. PaginationService.calculateOffset():
   - page=2, limit=20 → offset=20
   - Validate: page >= 1, limit 1-100

6. UserRepository.findAll():
   - Query: SELECT * FROM users
            ORDER BY created_at DESC
            LIMIT 20 OFFSET 20
   - Parallel: COUNT(*) for total (cached)

7. Response Construction:
   {
     "data": [20 user objects],
     "pagination": {
       "page": 2,
       "limit": 20,
       "total": 150,
       "totalPages": 8,
       "hasNextPage": true,
       "hasPreviousPage": true
     },
     "meta": {
       "version": "2.0.0",
       "requestId": "req-xyz789",
       "timestamp": "2026-03-18T10:35:00Z"
     }
   }

8. Add Rate Limit Headers:
   X-RateLimit-Limit: 1000
   X-RateLimit-Remaining: 965
   X-RateLimit-Reset: 1647592200

9. Client receives HTTP 200 OK with paginated response
```

### 9.3 Scenario: Rate Limit Exceeded

```
1. Client → GET /api/v2/users (1001st request in hour)

2. Rate Limiting Middleware:
   - Check Redis key: rate_limit:user:user-123:global
   - Current count: 1000
   - Limit: 1000
   - Action: REJECT

3. Return HTTP 429 Too Many Requests:
   {
     "error": {
       "code": "RATE_LIMIT_EXCEEDED",
       "message": "Rate limit exceeded",
       "retryAfter": 3600
     }
   }

   Headers:
   X-RateLimit-Limit: 1000
   X-RateLimit-Remaining: 0
   X-RateLimit-Reset: 1647596400 (3600s later)
   Retry-After: 3600

4. Client implements exponential backoff, retries after hour
```

---

## 10. Deployment & Rollout Plan

### 10.1 Deployment Architecture

**Pre-Migration (Current State):**
```
[Load Balancer]
        ↓
[Production v1 Servers]
(Users, Orders, Payments)
        ↓
[PostgreSQL Master]
```

**During Migration (Dual-Stack):**
```
[Load Balancer]
    ↙        ↘
[v1 Servers] [v2 Servers]
    ↖        ↙
[API Gateway / Version Router]
    ↓
[PostgreSQL Master]
(Shared schema)
    ↓
[Redis] (New rate limiting cache)
```

**Post-Migration (v2 Only):**
```
[Load Balancer]
        ↓
[v2 Servers]
        ↓
[PostgreSQL Master]
        ↓
[Redis]
```

### 10.2 Canary Deployment Strategy

**Week 1-2: Internal Testing**
```
v2 Stack: Staging environment only
- Performance testing
- Load testing
- Integration testing
- Manual QA
```

**Week 3-4: Canary Release (5% traffic)**
```
v2 Stack: Production with 5% traffic
- Monitor error rates
- Track latency
- Check rate limiting effectiveness
- Internal users only
- Kill switch enabled
```

**Week 5-6: Ramped Deployment (30% traffic)**
```
v2 Stack: Production with 30% traffic
- Beta customers opt-in
- Monitor performance metrics
- Gather user feedback
- Readiness for general availability
```

**Week 7-12: Gradual Rollout**
```
Week 7-8:   50% traffic to v2
Week 9-10:  70% traffic to v2
Week 11:    90% traffic to v2
Week 12:    99% traffic to v2, v1 in legacy mode
```

### 10.3 Monitoring & Observability

**Metrics to Track:**
```
Performance:
  - Response time (p50, p95, p99)
  - Throughput (requests/sec)
  - Error rate (4xx, 5xx)
  - Rate limit hits

Functional:
  - User registration success rate
  - Authentication failures
  - Pagination cursor validity
  - Data consistency checks

Business:
  - Active API clients
  - Client version distribution
  - Migration progress
  - Adoption rates
```

**Alerting Rules:**
```
- Error rate > 1% → Page on-call
- Response time p99 > 1s → Alert
- Rate limit abuse detected → Alert
- Database connection pool > 80% → Alert
- Redis memory > 80% → Alert
```

**Rollback Triggers:**
```
- Error rate sustained > 5%
- p99 latency > 5s
- Authentication failures > 10% of requests
- Database query failures > 1%
- Data corruption detected
```

---

## 11. Testing & Validation Strategy

### 11.1 Unit Testing

**Scope (85 tests):**
- Rate limiting logic (10 tests)
  - Token bucket algorithm
  - Header generation
  - Redis interactions
  - Edge cases

- Pagination logic (8 tests)
  - Offset calculation
  - Parameter validation
  - Edge cases (page 0, negative limit)
  - Boundary conditions

- Error handling (12 tests)
  - Error code mapping
  - Detail generation
  - Request ID injection
  - Status code correctness

- Authentication (15 tests)
  - Token generation
  - Token validation
  - Token refresh
  - Expiration handling

- Validation (12 tests)
  - Field-level validation
  - Detail message generation
  - v1 vs v2 error format

- Backward compatibility (15 tests)
  - v1 response wrapper
  - Error mapping
  - Data format compatibility

- Endpoint logic (13 tests)
  - User registration
  - User list
  - User update
  - User deletion

### 11.2 Integration Testing

**Test Scenarios:**
1. Full user registration flow (v1 and v2)
2. Authentication and token refresh
3. Rate limiting across multiple requests
4. Pagination with various parameters
5. Error scenarios and recovery
6. Database transaction rollback
7. Concurrent requests handling
8. Rate limit reset on hour boundary

**Test Environment:**
- Containerized PostgreSQL (Docker)
- Embedded Redis
- Mock email service
- Test API clients

### 11.3 Load Testing

**Scenario 1: Normal Load**
```
- 1000 concurrent users
- 100 requests/sec across all users
- Mix of endpoints (40% list, 30% get, 20% create, 10% update)
- Duration: 10 minutes
- Success target: > 99.5%
- Latency target: p99 < 500ms
```

**Scenario 2: Rate Limit Testing**
```
- 100 users exceeding rate limits
- 10 requests/sec per user (should be rate limited)
- Verify 429 responses
- Verify headers correct
- Duration: 5 minutes
```

**Scenario 3: Spike Test**
```
- Gradual ramp to 10x normal traffic
- Measure system behavior
- Verify rate limiting kicks in
- Check for cascading failures
- Duration: 5 minutes
```

### 11.4 Compatibility Testing

**Matrix:**
```
┌────────────────────┬──────────┬──────────┬──────────┐
│ Client Library     │ v1 API   │ v2 API   │ Mixed    │
├────────────────────┼──────────┼──────────┼──────────┤
│ cURL               │    ✓     │    ✓     │    ✓     │
│ Node.js axios      │    ✓     │    ✓     │    ✓     │
│ Python requests    │    ✓     │    ✓     │    ✓     │
│ Java HttpClient    │    ✓     │    ✓     │    ✓     │
│ iOS URLSession     │    ✓     │    ✓     │    ✓     │
│ Android OkHttp     │    ✓     │    ✓     │    ✓     │
└────────────────────┴──────────┴──────────┴──────────┘
```

### 11.5 Security Testing

**Checklist:**
- [ ] Rate limiting prevents brute force attacks
- [ ] JWT validation prevents token tampering
- [ ] Input validation prevents injection attacks
- [ ] Password hashing uses strong algorithms
- [ ] HTTPS enforcement verified
- [ ] CORS policy correctly configured
- [ ] Error messages don't leak sensitive data
- [ ] Request ID prevents log spoofing

---

## 12. Client Migration Guide

### 12.1 Migration Checklist for Clients

**Phase 1: Preparation**
- [ ] Review API v2 documentation
- [ ] Identify all v1 API calls in codebase
- [ ] Evaluate rate limiting impact
- [ ] Plan pagination implementation
- [ ] Test in staging environment

**Phase 2: Implementation**
- [ ] Update base URL: `/api/v1` → `/api/v2`
- [ ] Implement pagination for list endpoints
- [ ] Add rate limit header handling
- [ ] Update error handling for detailed errors
- [ ] Add request ID logging

**Phase 3: Testing**
- [ ] Integration tests pass
- [ ] Load testing completed
- [ ] Error handling verified
- [ ] Rate limiting tested
- [ ] Pagination works correctly

**Phase 4: Deployment**
- [ ] Deploy to staging
- [ ] Verify functionality
- [ ] Deploy to production
- [ ] Monitor logs for issues
- [ ] Verify metrics

### 12.2 Common Migration Patterns

**Before (v1):**
```javascript
// Get all users (potentially unbounded)
const response = await fetch('/api/v1/users', {
  headers: { 'Authorization': `Bearer ${token}` }
});
const users = response.json();
```

**After (v2):**
```javascript
// Get users with pagination
const response = await fetch(
  '/api/v2/users?page=1&limit=20&sort=created_at:desc',
  {
    headers: { 'Authorization': `Bearer ${token}` }
  }
);
const result = response.json();
const users = result.data;
const pagination = result.pagination;

// Handle pagination
if (pagination.hasNextPage) {
  // Fetch next page
}
```

**Error Handling - Before (v1):**
```javascript
if (!response.ok) {
  console.error('Error:', response.statusText);
}
```

**Error Handling - After (v2):**
```javascript
if (!response.ok) {
  const error = response.json().error;
  console.error(`${error.code}: ${error.message}`);

  // Detailed field errors for validation failures
  if (error.details) {
    error.details.forEach(detail => {
      console.error(`  - ${detail.field}: ${detail.issue}`);
    });
  }
}
```

**Rate Limiting - Before (v1):**
```javascript
// No visibility into rate limits
```

**Rate Limiting - After (v2):**
```javascript
const remaining = response.headers.get('X-RateLimit-Remaining');
const limit = response.headers.get('X-RateLimit-Limit');
const resetTime = response.headers.get('X-RateLimit-Reset');

console.log(`${remaining}/${limit} requests remaining, reset at ${new Date(resetTime * 1000)}`);

if (response.status === 429) {
  const retryAfter = response.headers.get('Retry-After');
  console.log(`Rate limited, retry after ${retryAfter}s`);
}
```

---

## 13. Known Risks & Mitigation

### 13.1 Risk Assessment

| Risk | Likelihood | Impact | Mitigation |
|------|------------|--------|-----------|
| v1 clients unable to migrate in 3 months | Medium | High | Extend transition period to 6 months |
| Rate limiting too aggressive | Medium | Medium | Gradual rollout with monitoring |
| Performance regression in v2 | Low | High | Load testing before release |
| Data corruption during migration | Very Low | Critical | Transaction testing, backups |
| Redis cache failures | Low | Medium | Fallback to database counting |
| Backward incompatibility bugs | Medium | High | Extensive compatibility testing |
| Client library issues with v2 | Low | Medium | Early testing with popular libraries |

### 13.2 Mitigation Strategies

**Risk: Clients unable to migrate**
```
Actions:
1. Provide 6-month transition instead of 3 months
2. Offer migration consulting/support
3. Provide code samples for popular platforms
4. Create migration automation tools
```

**Risk: Rate limiting too aggressive**
```
Actions:
1. Start with generous limits (1000/hour)
2. Monitor hit rate over first month
3. Adjust limits based on usage patterns
4. Provide whitelist for trusted clients
5. Gradual ramp-up schedule
```

**Risk: Performance regression**
```
Actions:
1. Run load tests pre-release
2. Compare p99 latency v1 vs v2
3. Implement caching layer (Redis)
4. Use database query optimization
5. Monitor in production with alerts
```

**Risk: Data corruption**
```
Actions:
1. Daily backups before migration
2. Point-in-time recovery testing
3. Database constraints validation
4. Transactional integrity checks
5. Rollback procedure documented
```

---

## 14. Success Metrics

### 14.1 Adoption Metrics

```
Target Metrics (at end of Month 3):
- v2 API traffic: > 80% of total
- v1 API traffic: < 20% of total
- Zero critical incidents during migration
- 95% of known integrations migrated
```

### 14.2 Performance Metrics

```
Baseline (v1):
- p50 latency: 150ms
- p99 latency: 400ms
- Error rate: 0.1%

Target (v2):
- p50 latency: ≤ 150ms (same or better)
- p99 latency: ≤ 400ms (same or better)
- Error rate: ≤ 0.1% (same or better)
```

### 14.3 User Experience Metrics

```
- Deprecation warning read rate: > 70% (based on header awareness)
- Documentation page views: > 500/day during transition
- Support tickets about migration: < 10/week
- Migration guide completion rate: > 80%
```

### 14.4 Business Metrics

```
- API uptime: > 99.95%
- Client satisfaction: > 4/5 stars
- No customer churn attributed to migration
- Support cost increase: < 20%
```

---

## 15. Implementation Timeline

### Month 1: Foundation (Weeks 1-4)

**Week 1-2: Development**
```
- [x] v2 code structure set up
- [x] Shared services implemented (auth, validation)
- [x] Rate limiting service developed
- [x] Pagination logic implemented
- [x] Error handler refactored
```

**Week 3-4: Testing & Staging**
```
- [x] Unit tests (85 tests) implemented
- [x] Integration tests completed
- [x] Staging deployment and QA
- [x] Performance baseline established
- [x] Documentation drafted
```

**Deliverables:**
- Fully tested v2 codebase
- Design documentation
- Migration guide (draft)
- Performance baseline

### Month 2: Rollout & Adoption (Weeks 5-8)

**Week 5-6: Canary Release (5-30% traffic)**
```
- [x] Production deployment (v2 in parallel)
- [x] Feature flag enabled for beta users
- [x] Monitoring and alerts configured
- [x] Public announcement of v2 availability
- [x] Documentation published
```

**Week 7-8: Gradual Adoption (30-50% traffic)**
```
- [x] Migrate internal services to v2
- [x] Gather feedback from early adopters
- [x] Address critical issues
- [x] Publish migration tools/scripts
- [x] Client communication campaign
```

**Deliverables:**
- v2 API live in production
- Migration guides (per platform)
- Client support resources
- Adoption metrics

### Month 3: Transition & Completion (Weeks 9-12)

**Week 9-10: Momentum Building (50-70% traffic)**
```
- [x] v2 becomes de facto standard
- [x] v1 marked as deprecated
- [x] Additional migration support
- [x] Address remaining compatibility issues
```

**Week 11-12: Legacy Mode (70-99% traffic)**
```
- [x] v1 in read-only/legacy mode
- [x] Final clients migrated
- [x] EOL date announced (Month 7)
- [x] Decommission planning begins
```

**Deliverables:**
- > 80% of traffic on v2
- All documentation updated
- Remaining clients identified
- v1 sunset plan documented

---

## 16. Rollback Plan

### 16.1 Rollback Scenarios

**Scenario 1: Critical Bug in v2 (Week 1-3)**
```
Trigger: Error rate > 5% sustained for 5 minutes
Action:
  1. Disable v2 feature flag (immediate)
  2. Route all traffic to v1
  3. Page on-call engineer
  4. Investigate root cause
  5. Fix and re-test
  6. Re-enable with canary
```

**Scenario 2: Performance Degradation (Week 1-3)**
```
Trigger: p99 latency > 1 second sustained
Action:
  1. Reduce v2 traffic to 10%
  2. Increase v1 traffic to 90%
  3. Investigate bottleneck (database, cache, code)
  4. Optimize and re-test
  5. Gradual ramp-up
```

**Scenario 3: Data Corruption (Any time)**
```
Trigger: Checksum mismatch detected
Action:
  1. IMMEDIATE: Stop all write operations to v2
  2. Restore database from backup (pre-migration)
  3. Investigate data loss
  4. Root cause analysis
  5. Implement additional safeguards
  6. Careful re-deployment
```

**Scenario 4: Client Integration Failures (Week 7-12)**
```
Trigger: > 10 clients unable to migrate
Action:
  1. Extend transition period by 3 months
  2. Provide direct technical support
  3. Create custom migration tools
  4. Offer on-site consulting
  5. Update communication timeline
```

### 16.2 Rollback Procedures

**Feature Flag Rollback:**
```bash
# Disable v2
$ cpc-admin toggle-feature --feature api-v2 --enabled false

# Verify traffic shifted
$ curl -s https://api.example.com/metrics | jq '.api_version_distribution'
# Should show v1: 100%, v2: 0%

# Monitor error rates
$ curl -s https://api.example.com/health | jq '.error_rate'
# Should drop below 1%
```

**Database Rollback:**
```sql
-- Restore from backup (automated)
RESTORE DATABASE user_db FROM '/backups/user_db_2026-03-18-09:00:00.bak'

-- Verify data integrity
SELECT COUNT(*) as user_count FROM users;
SELECT COUNT(*) as discrepancy FROM users
  WHERE created_at > NOW() - INTERVAL '1 hour';
```

**Code Rollback:**
```bash
# Revert to stable v1 commit
$ git revert HEAD~N
$ git push
$ kubernetes rollout undo deployment/api-v1
```

---

## 17. Appendix: File Structure

### 17.1 Repository Layout

```
user-management-api/
├── src/
│   ├── api/
│   │   ├── v1/
│   │   │   ├── routes/
│   │   │   │   ├── auth.ts
│   │   │   │   ├── users.ts
│   │   │   │   └── profile.ts
│   │   │   ├── controllers/
│   │   │   │   └── [controllers]
│   │   │   └── middleware/
│   │   │       └── v1-response-wrapper.ts
│   │   └── v2/
│   │       ├── routes/
│   │       │   ├── auth.ts
│   │       │   ├── users.ts
│   │       │   └── profile.ts
│   │       ├── controllers/
│   │       │   └── [controllers]
│   │       └── middleware/
│   │           ├── rate-limiter.ts
│   │           ├── pagination.ts
│   │           └── error-handler.ts
│   ├── services/
│   │   ├── auth-service.ts
│   │   ├── user-service.ts
│   │   ├── rate-limit-service.ts
│   │   ├── pagination-service.ts
│   │   └── error-service.ts
│   ├── models/
│   │   ├── user.ts
│   │   └── error.ts
│   ├── db/
│   │   ├── migrations/
│   │   ├── seeds/
│   │   └── connection.ts
│   ├── gateway.ts (version routing)
│   └── index.ts
├── test/
│   ├── unit/
│   │   ├── rate-limit-service.test.ts
│   │   ├── pagination-service.test.ts
│   │   ├── error-handler.test.ts
│   │   └── [more tests]
│   ├── integration/
│   │   ├── auth-flow.test.ts
│   │   ├── user-list.test.ts
│   │   └── [more tests]
│   └── load/
│       ├── normal-load.test.ts
│       ├── rate-limit-test.ts
│       └── spike-test.ts
├── docs/
│   ├── api/
│   │   ├── v1-deprecation.md
│   │   ├── v2-guide.md
│   │   └── error-codes.md
│   ├── migration/
│   │   ├── client-guide.md
│   │   ├── nodejs-migration.md
│   │   ├── python-migration.md
│   │   └── java-migration.md
│   └── architecture/
│       ├── overview.md
│       ├── rate-limiting.md
│       └── pagination.md
├── docker/
│   ├── Dockerfile
│   ├── docker-compose.yml
│   └── [compose files]
├── k8s/
│   ├── deployment-v1.yaml
│   ├── deployment-v2.yaml
│   ├── service.yaml
│   └── [k8s resources]
├── migrations/
│   ├── 001_create_users.sql
│   ├── 002_add_indexes.sql (created for v2)
│   └── [migration files]
├── .env.example
├── package.json
├── tsconfig.json
├── jest.config.js
├── .github/
│   └── workflows/
│       ├── test.yml
│       ├── deploy-staging.yml
│       └── deploy-production.yml
└── README.md
```

### 17.2 Configuration Files

**`.env.example` (v2 additions):**
```bash
# Existing
DATABASE_URL=postgresql://user:pass@localhost/users
JWT_SECRET=your-secret
JWT_EXPIRY=3600

# New for v2
REDIS_URL=redis://localhost:6379
RATE_LIMIT_ENABLED=true
RATE_LIMIT_WINDOW_MS=3600000
RATE_LIMIT_MAX_REQUESTS=1000
PAGINATION_DEFAULT_LIMIT=20
PAGINATION_MAX_LIMIT=100
API_V2_FEATURE_FLAG=true
```

**`docker-compose.yml` (v2 additions):**
```yaml
version: '3.8'
services:
  api:
    # ... existing config
  postgres:
    # ... existing config
  redis:  # NEW for v2
    image: redis:7-alpine
    ports:
      - "6379:6379"
    volumes:
      - redis_data:/data
volumes:
  redis_data:
```

---

## 18. Conclusion

This comprehensive REST API migration plan provides:

✅ **Clear Architecture:** Dual-stack design allows v1 and v2 to coexist
✅ **Risk Mitigation:** Detailed rollback procedures and monitoring
✅ **Client Support:** Migration guides for all major platforms
✅ **Quality Assurance:** Extensive testing and validation strategy
✅ **Business Alignment:** 3-month transition with clear timeline
✅ **Operational Excellence:** Observability, metrics, and alerting

**Key Success Factors:**
1. Maintain 100% backward compatibility during transition
2. Provide exceptional migration support and tooling
3. Monitor adoption and adapt timeline if needed
4. Establish clear communication channels
5. Have robust rollback procedures in place
6. Test extensively before production release

The migration from v1 to v2 positions the user management service for long-term scalability while respecting the needs of existing clients during the transition period.
