# Plan: REST API Migration from v1 to v2 with Comprehensive Testing Strategy

## Executive Summary

This plan outlines a structured 3-month migration from User Management Service API v1 to v2, introducing pagination, rate limiting, and improved error handling while maintaining backward compatibility. The migration prioritizes comprehensive test coverage with validation gates at each phase to ensure quality and reliability.

**Key Objectives:**
- Deploy v2 API with new features (pagination, rate limiting, enhanced errors)
- Maintain v1 API stability throughout the transition period
- Achieve >90% code coverage on v2 endpoints
- Implement validation gates to prevent regressions
- Support graceful client migration with clear deprecation signals

---

## 1. Current State Assessment (v1 API)

### 1.1 Existing Endpoints

#### Authentication
- `POST /api/v1/auth/register` - User registration
- `POST /api/v1/auth/login` - User login
- `POST /api/v1/auth/logout` - User logout
- `POST /api/v1/auth/refresh-token` - Token refresh
- `GET /api/v1/auth/verify` - Token verification

#### User Management
- `GET /api/v1/users` - List all users (no pagination)
- `GET /api/v1/users/:id` - Get user by ID
- `POST /api/v1/users` - Create user
- `PUT /api/v1/users/:id` - Update user
- `DELETE /api/v1/users/:id` - Delete user
- `GET /api/v1/users/:id/profile` - Get user profile
- `PUT /api/v1/users/:id/profile` - Update profile

#### Session Management
- `GET /api/v1/sessions` - List user sessions (no pagination)
- `DELETE /api/v1/sessions/:sessionId` - Terminate session

### 1.2 Current Limitations

| Limitation | Impact | v2 Solution |
|-----------|--------|-----------|
| No pagination | Large datasets cause slow responses | Cursor-based + offset pagination |
| No rate limiting | DDoS vulnerability | Token-bucket algorithm, per-client limits |
| Generic error responses | Poor debugging experience | Structured errors with error codes |
| No request versioning headers | Breaking changes force client updates | Accept-Version header support |
| No API usage metrics | Blind to abuse patterns | Built-in rate limit response headers |
| No deprecation path | Sudden breaking changes | Sunset headers, migration guides |

### 1.3 Current Test Coverage

**Assumed baseline:**
- ~65% overall code coverage
- 50% coverage on API endpoints
- Limited integration tests
- No contract testing
- No load testing

---

## 2. v2 API Design Specification

### 2.1 New v2 Endpoints

#### Authentication (Backward Compatible Enhancements)
```
POST /api/v2/auth/register
POST /api/v2/auth/login
POST /api/v2/auth/logout
POST /api/v2/auth/refresh-token
GET /api/v2/auth/verify
```

**Changes:**
- Structured error responses with error codes
- Rate limit headers on all responses
- Request ID correlation for debugging

#### User Management with Pagination
```
GET /api/v2/users
  ?limit=20&offset=0
  ?limit=20&cursor=<encoded_cursor>
  ?sort_by=created_at&sort_order=desc

GET /api/v2/users/:id
PUT /api/v2/users/:id
DELETE /api/v2/users/:id

GET /api/v2/users/:id/profile
PUT /api/v2/users/:id/profile
PATCH /api/v2/users/:id/profile
```

**Changes:**
- Pagination with offset and cursor options
- Sorting capabilities (created_at, updated_at, email, last_login)
- PATCH endpoint for partial updates
- Response envelope with metadata

#### Rate Limiting & Quota Management
```
GET /api/v2/users/quota/usage
GET /api/v2/rate-limits
```

#### Batch Operations (v2 Only)
```
POST /api/v2/users/batch
  - Batch create/update operations
  - Atomic transactions
  - Partial failure handling
```

### 2.2 Response Formats

#### v2 Standard Response Envelope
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

#### v2 Paginated Response
```json
{
  "success": true,
  "data": [ /* array of resources */ ],
  "pagination": {
    "limit": 20,
    "offset": 0,
    "total": 150,
    "has_next": true,
    "next_cursor": "cursor-encoded-string"
  },
  "meta": { /* standard meta */ }
}
```

#### v2 Error Response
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
        "message": "Email address is required"
      }
    ],
    "request_id": "req-uuid"
  }
}
```

#### v2 Rate Limit Headers
```
RateLimit-Limit: 100
RateLimit-Remaining: 45
RateLimit-Reset: 1647525000
RateLimit-Retry-After: 60
```

### 2.3 Rate Limiting Strategy

**Algorithm:** Token Bucket per API Key

**Rate Limit Tiers:**
| Tier | Requests/min | Burst | Use Case |
|------|-------------|-------|----------|
| Free | 60 | 10 | Development |
| Standard | 300 | 50 | Small apps |
| Premium | 1000 | 200 | Production |
| Enterprise | Unlimited | - | Custom agreement |

**Scoping:**
- Per API key (authenticated)
- Per IP address (unauthenticated)
- Per user ID (for data operations)
- Global circuit breaker (all APIs)

---

## 3. Backward Compatibility Strategy

### 3.1 Dual API Version Approach

**Phase 1 (Month 1):** v1 → v2 Side-by-Side
- Both API versions fully operational
- Shared data layer
- Route all traffic to v1 by default
- v2 available for early adopters

**Phase 2 (Month 2):** Preference Shift
- Recommend v2 adoption
- Add deprecation warnings to v1
- Monitor v2 adoption metrics
- Support mixed v1/v2 workloads

**Phase 3 (Month 3):** v1 Deprecation
- v1 enters read-only mode (GET only)
- Strong deprecation warnings
- Prepare v1 shutdown communication
- Extend timeline if <80% adoption

### 3.2 Version Negotiation

**Accept-Version Header (Preferred)**
```
GET /api/users HTTP/1.1
Accept-Version: 2.0
Accept-Version: 1.0; q=0.7

→ Returns v2 response
```

**Fallback: URL Versioning**
```
/api/v1/users → v1 response
/api/v2/users → v2 response
```

**Default:** v1 responses until explicitly set

### 3.3 Data Compatibility

**Shared database schema:**
- V1 and V2 write to same tables
- Backward-compatible schema changes (additive only)
- No breaking migrations during transition
- Separate API transformation layer per version

**Example:**
```
Database: users table
  ├─ v1 Mapper: Returns only {id, email, username, created_at}
  └─ v2 Mapper: Returns full entity + metadata
```

### 3.4 Deprecation Timeline

**Day 1-7:**
- v2 soft launch
- No announcements
- Monitor error rates

**Week 2-4:**
- Email early adopters about v2
- Add `Deprecation: true` header to v1 responses
- Add `Sunset: 2026-06-17T00:00:00Z` header
- Publish migration guide
- Open v2 to all users

**Week 5-8:**
- Strong deprecation warnings
- Track v1 usage metrics
- Direct support toward v2

**Week 9-12:**
- Final migration window
- Prepare v1 shutdown
- Set date for full v1 deprecation

---

## 4. Implementation Phases

### 4.1 Phase 1: Foundation & Core v2 API (Weeks 1-4)

**Deliverables:**
- v2 API endpoints implemented
- Rate limiting infrastructure
- Error handling framework
- Test infrastructure setup

**Milestones:**
- Week 1: API schema & data models
- Week 2: Authentication + user endpoints
- Week 3: Pagination, sorting, filtering
- Week 4: Rate limiting integration

### 4.2 Phase 2: Testing & Validation Gates (Weeks 5-8)

**Deliverables:**
- Comprehensive test suite
- Validation gate automation
- Performance baselines
- Security scanning

**Milestones:**
- Week 5: Unit tests (target >90%)
- Week 6: Integration tests + contract tests
- Week 7: Load testing + performance validation
- Week 8: Security testing + gate setup

### 4.3 Phase 3: Production Deployment & Monitoring (Weeks 9-12)

**Deliverables:**
- Canary deployment
- Full rollout
- Migration dashboard
- Deprecation support

**Milestones:**
- Week 9: Canary deployment (5% traffic)
- Week 10: Progressive rollout (25%, 50%)
- Week 11: Full rollout (100%)
- Week 12: Transition completion, v1 planned deprecation

---

## 5. Comprehensive Testing Strategy

### 5.1 Testing Pyramid

```
                        /\
                       /E2E\
                      /-----\
                    /Manual  \
                   /Exploratory\
                  /------ ------\
                /Integration    \
               /Contract Testing \
              /---- -------      \
            /Unit Tests          \
           /Performance           \
          /Regression             \
         /------ ------- ------   \
```

### 5.2 Unit Testing

**Scope:** Individual functions, services, utilities

**Test Categories:**

#### 2.2.1 Authentication Tests
```typescript
// test/auth.unit.test.ts

describe('Authentication v2', () => {
  describe('User Registration', () => {
    test('should register valid user with v2 response envelope', () => { })
    test('should validate email format before registration', () => { })
    test('should reject duplicate email with DUPLICATE_USER error', () => { })
    test('should hash password securely', () => { })
    test('should generate rate limit aware response', () => { })
  })

  describe('Token Generation', () => {
    test('should generate JWT with correct claims', () => { })
    test('should include request_id in token metadata', () => { })
    test('should set correct expiration', () => { })
  })

  describe('Token Verification', () => {
    test('should verify valid tokens', () => { })
    test('should reject expired tokens with AUTH_EXPIRED', () => { })
    test('should reject malformed tokens with AUTH_INVALID', () => { })
  })
})
```

#### 2.2.2 Pagination Tests
```typescript
describe('Pagination Service', () => {
  describe('Offset Pagination', () => {
    test('should calculate correct offset from limit and page', () => { })
    test('should enforce maximum limit (1000)', () => { })
    test('should set defaults (limit=20, offset=0)', () => { })
  })

  describe('Cursor Pagination', () => {
    test('should encode cursor correctly', () => { })
    test('should decode cursor without tampering', () => { })
    test('should handle cursor expiration', () => { })
  })

  describe('Metadata Generation', () => {
    test('should calculate has_next correctly', () => { })
    test('should generate valid next_cursor', () => { })
    test('should set total count accurately', () => { })
  })
})
```

#### 2.2.3 Rate Limiting Tests
```typescript
describe('Rate Limiter (Token Bucket)', () => {
  describe('Token Bucket Algorithm', () => {
    test('should allow requests within limit', () => { })
    test('should reject requests exceeding limit', () => { })
    test('should refill tokens over time', () => { })
    test('should respect burst capacity', () => { })
  })

  describe('Rate Limit Headers', () => {
    test('should include RateLimit-Limit header', () => { })
    test('should decrement RateLimit-Remaining', () => { })
    test('should set RateLimit-Reset correctly', () => { })
    test('should include Retry-After on 429', () => { })
  })

  describe('Per-Client Isolation', () => {
    test('should isolate limits per API key', () => { })
    test('should isolate limits per IP', () => { })
    test('should isolate limits per user', () => { })
  })
})
```

#### 2.2.4 Error Handling Tests
```typescript
describe('Error Response Formatting', () => {
  test('should format validation errors with field details', () => { })
  test('should include error codes (VALIDATION_ERROR, AUTH_FAILED, etc.)', () => { })
  test('should include request_id for debugging', () => { })
  test('should not expose internal stack traces', () => { })
  test('should handle nested validation errors', () => { })
})
```

#### 2.2.5 Data Validation Tests
```typescript
describe('User Input Validation', () => {
  test('should validate email format (RFC 5322)', () => { })
  test('should enforce password complexity', () => { })
  test('should sanitize input fields', () => { })
  test('should validate pagination parameters', () => { })
  test('should reject oversized payloads', () => { })
})
```

**Unit Test Coverage Goals:**
- **Authentication:** 95%+ coverage
- **Rate Limiting:** 95%+ coverage
- **Data Validation:** 95%+ coverage
- **Error Handling:** 90%+ coverage
- **Utilities:** 85%+ coverage
- **Overall Unit Tests:** 90%+ coverage

**Tools:** Jest/Vitest with coverage reports

### 5.3 Integration Testing

**Scope:** Full request/response cycles, database interactions, service dependencies

#### 5.3.1 API Endpoint Integration Tests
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
    })

    test('should handle custom limit parameter', async () => {
      const response = await request(app)
        .get('/api/v2/users?limit=50')
        .set('Authorization', `Bearer ${token}`)

      expect(response.body.pagination.limit).toBe(50)
    })

    test('should enforce maximum limit (1000)', async () => {
      const response = await request(app)
        .get('/api/v2/users?limit=5000')
        .set('Authorization', `Bearer ${token}`)

      expect(response.body.pagination.limit).toBeLessThanOrEqual(1000)
    })

    test('should support cursor-based pagination', async () => {
      const page1 = await getUsers({ limit: 10 })
      const cursor = page1.body.pagination.next_cursor

      const page2 = await getUsers({ limit: 10, cursor })
      expect(page2.body.data[0].id).not.toBe(page1.body.data[0].id)
    })

    test('should sort by specified field', async () => {
      const response = await request(app)
        .get('/api/v2/users?sort_by=created_at&sort_order=desc')
        .set('Authorization', `Bearer ${token}`)

      const dates = response.body.data.map(u => new Date(u.created_at))
      expect(dates).toEqual(dates.sort((a, b) => b - a))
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

  describe('GET /api/v2/users/:id', () => {
    test('should return user with v2 response envelope', async () => {
      const response = await request(app)
        .get(`/api/v2/users/${userId}`)
        .set('Authorization', `Bearer ${token}`)

      expect(response.body.success).toBe(true)
      expect(response.body.data.id).toBe(userId)
      expect(response.body.meta.request_id).toBeDefined()
    })

    test('should return 404 with structured error for missing user', async () => {
      const response = await request(app)
        .get('/api/v2/users/nonexistent')
        .set('Authorization', `Bearer ${token}`)

      expect(response.status).toBe(404)
      expect(response.body.success).toBe(false)
      expect(response.body.error.code).toBe('USER_NOT_FOUND')
      expect(response.body.error.request_id).toBeDefined()
    })
  })

  describe('PUT /api/v2/users/:id', () => {
    test('should update user successfully', async () => {
      const response = await request(app)
        .put(`/api/v2/users/${userId}`)
        .set('Authorization', `Bearer ${token}`)
        .send({ email: 'newemail@example.com' })

      expect(response.status).toBe(200)
      expect(response.body.data.email).toBe('newemail@example.com')
    })

    test('should return validation errors with field details', async () => {
      const response = await request(app)
        .put(`/api/v2/users/${userId}`)
        .set('Authorization', `Bearer ${token}`)
        .send({ email: 'invalid-email' })

      expect(response.status).toBe(400)
      expect(response.body.error.code).toBe('VALIDATION_ERROR')
      expect(response.body.error.details).toContainEqual(
        expect.objectContaining({
          field: 'email',
          reason: 'invalid_email'
        })
      )
    })
  })

  describe('PATCH /api/v2/users/:id/profile', () => {
    test('should support partial updates via PATCH', async () => {
      const response = await request(app)
        .patch(`/api/v2/users/${userId}/profile`)
        .set('Authorization', `Bearer ${token}`)
        .send({ bio: 'Updated bio' })

      expect(response.status).toBe(200)
      expect(response.body.data.bio).toBe('Updated bio')
    })
  })

  describe('POST /api/v2/users/batch', () => {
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

      expect(response.status).toBe(207) // Multi-status
      expect(response.body.results).toHaveLength(2)
      expect(response.body.results[0].success).toBe(true)
    })

    test('should handle partial failures in batch', async () => {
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
      expect(response.body.results[1].error.code).toBe('VALIDATION_ERROR')
    })
  })
})
```

#### 5.3.2 Rate Limiting Integration Tests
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

    const response = await request(app)
      .get('/api/v2/users')
      .set('X-API-Key', key)

    expect(response.status).toBe(429)
    expect(response.body.error.code).toBe('RATE_LIMITED')
    expect(response.headers['retry-after']).toBeDefined()
  })

  test('should reset rate limit after TTL', async () => {
    const key = 'test-key'

    // Exhaust limit
    for (let i = 0; i < 10; i++) {
      await request(app).get('/api/v2/users').set('X-API-Key', key)
    }

    // Wait for reset
    await sleep(61000)

    const response = await request(app)
      .get('/api/v2/users')
      .set('X-API-Key', key)

    expect(response.status).toBe(200)
  })

  test('should allow burst traffic within burst capacity', async () => {
    const key = 'test-key'

    // Send burst requests
    const promises = Array(50)
      .fill(null)
      .map(() => request(app).get('/api/v2/users').set('X-API-Key', key))

    const responses = await Promise.all(promises)
    const successCount = responses.filter(r => r.status === 200).length

    // Burst should allow burst_capacity + normal requests
    expect(successCount).toBeGreaterThan(10)
  })
})
```

#### 5.3.3 Authentication Integration Tests
```typescript
describe('v2 Authentication Integration', () => {
  test('should accept Accept-Version header for version negotiation', async () => {
    const response = await request(app)
      .post('/api/auth/login')
      .set('Accept-Version', '2.0')
      .send({ email: 'user@example.com', password: 'password' })

    expect(response.body.meta).toBeDefined() // v2 format
  })

  test('should default to v1 response format without Accept-Version', async () => {
    const response = await request(app)
      .post('/api/auth/login')
      .send({ email: 'user@example.com', password: 'password' })

    expect(response.body.meta).toBeUndefined() // v1 format
  })

  test('should include deprecation headers on v1 endpoints', async () => {
    const response = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'user@example.com', password: 'password' })

    expect(response.headers['deprecation']).toBe('true')
    expect(response.headers['sunset']).toBeDefined()
  })
})
```

#### 5.3.4 Database Integration Tests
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
    // Add v2-specific fields to database
    await db.users.update(userId, {
      rate_limit_tier: 'premium',
      last_api_call: new Date()
    })

    // v1 should still work
    const response = await request(app)
      .get(`/api/v1/users/${userId}`)

    expect(response.status).toBe(200)
    expect(response.body.rate_limit_tier).toBeUndefined() // v1 doesn't expose
  })
})
```

**Integration Test Coverage Goals:**
- **Critical paths:** 100% coverage
  - Authentication flows
  - Rate limiting enforcement
  - Pagination mechanics
  - Error responses
- **Happy paths:** 95%+ coverage
- **Error scenarios:** 90%+ coverage
- **Overall integration:** 85%+ coverage

**Tools:** Supertest, Docker for database isolation

### 5.4 Contract Testing

**Scope:** API contract between client and server versions

#### 5.4.1 v1 ↔ v2 Contract Tests
```typescript
describe('v1 ↔ v2 API Contract', () => {
  describe('Backward Compatibility Contract', () => {
    test('v2 should respond to v1 clients on /api/v1/* routes', () => {
      // v1 client expectations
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

      // Test that v2 doesn't break v1 contract
      expect(actualResponse).toMatchSchema(v1Contract.response)
    })

    test('v1 clients can still list users without pagination', () => {
      // Legacy clients expect simple array
      const response = await request(app).get('/api/v1/users')

      expect(Array.isArray(response.body)).toBe(true)
    })
  })

  describe('Forward Compatibility Signals', () => {
    test('v1 endpoints should include migration headers', () => {
      const response = await request(app).get('/api/v1/users/:id')

      expect(response.headers['deprecation']).toBe('true')
      expect(response.headers['sunset']).toBe('2026-06-17T00:00:00Z')
      expect(response.headers['x-migration-guide']).toBe('/docs/migration-v1-to-v2')
    })
  })

  describe('v2 Response Contract', () => {
    test('all v2 responses must follow envelope structure', () => {
      // Every v2 response must have this structure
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

      expect(actualResponse).toMatchSchema(schema)
    })

    test('paginated v2 responses must include pagination metadata', () => {
      const response = await request(app).get('/api/v2/users')

      expect(response.body.pagination).toMatchSchema({
        properties: {
          limit: { type: 'number', min: 1, max: 1000 },
          offset: { type: 'number', min: 0 },
          total: { type: 'number' },
          has_next: { type: 'boolean' },
          next_cursor: { type: 'string', nullable: true }
        },
        required: ['limit', 'offset', 'total', 'has_next']
      })
    })

    test('error responses must follow error schema', () => {
      const response = await request(app)
        .get('/api/v2/users/invalid')

      expect(response.body.error).toMatchSchema({
        properties: {
          code: { type: 'string', pattern: '^[A-Z_]+$' },
          message: { type: 'string' },
          details: { type: 'array', nullable: true },
          request_id: { type: 'string' }
        },
        required: ['code', 'message', 'request_id']
      })
    })
  })
})
```

**Contract Testing Tools:** Pact, OpenAPI schema validation

### 5.5 Load & Performance Testing

**Scope:** Performance under load, rate limiting effectiveness, database scalability

#### 5.5.1 Load Testing Scenarios
```bash
# k6 load test script

import http from 'k6/http'
import { check, sleep, group } from 'k6'

export const options = {
  stages: [
    { duration: '30s', target: 100 },   // Ramp-up
    { duration: '1m30s', target: 100 }, // Stay at 100 users
    { duration: '30s', target: 200 },   // Ramp-up to 200
    { duration: '1m30s', target: 200 }, // Stay at 200 users
    { duration: '30s', target: 0 },     // Ramp-down
  ],
  thresholds: {
    http_req_duration: ['p(95)<500', 'p(99)<1000'],
    http_req_failed: ['rate<0.1'],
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
      'has pagination': (r) => r.json('pagination') !== null,
      'response time < 500ms': (r) => r.timings.duration < 500,
      'rate limit header present': (r) => r.headers['RateLimit-Limit'] !== null,
    })

    sleep(1)
  })

  group('Create User', () => {
    const response = http.post(
      `${BASE_URL}/api/v2/users`,
      JSON.stringify({
        email: `user-${Date.now()}@example.com`,
        password: 'SecurePass123!',
      }),
      { headers: { Authorization: `Bearer ${TOKEN}` } }
    )

    check(response, {
      'status is 201': (r) => r.status === 201,
      'response time < 1000ms': (r) => r.timings.duration < 1000,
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
        check(response, {
          'within rate limit': (r) => r.status === 200,
        })
      } else {
        check(response, {
          'rate limited': (r) => r.status === 429,
          'has retry-after': (r) => r.headers['Retry-After'] !== null,
        })
      }
    }
  })
}
```

#### 5.5.2 Performance Baselines
```typescript
describe('Performance Baselines (Integration)', () => {
  test('GET /users should respond in <200ms for 20 items', async () => {
    const start = performance.now()
    await request(app).get('/api/v2/users?limit=20')
    const duration = performance.now() - start

    expect(duration).toBeLessThan(200)
  })

  test('GET /users should respond in <500ms for 1000 items', async () => {
    const start = performance.now()
    await request(app).get('/api/v2/users?limit=1000')
    const duration = performance.now() - start

    expect(duration).toBeLessThan(500)
  })

  test('POST /users/batch should handle 100 creates in <2s', async () => {
    const operations = Array(100)
      .fill(null)
      .map((_, i) => ({
        action: 'create',
        data: { email: `user${i}@example.com`, password: 'pass' }
      }))

    const start = performance.now()
    await request(app)
      .post('/api/v2/users/batch')
      .send({ operations })
    const duration = performance.now() - start

    expect(duration).toBeLessThan(2000)
  })

  test('Rate limiter should add <5ms overhead per request', async () => {
    const baselineRequest = () =>
      request(app).get('/api/v2/users')

    // Measure without rate limiter
    const noLimitStart = performance.now()
    await baselineRequest()
    const noLimitDuration = performance.now() - noLimitStart

    // Measure with rate limiter (subsequent requests)
    const withLimitStart = performance.now()
    await baselineRequest()
    const withLimitDuration = performance.now() - withLimitStart

    const overhead = withLimitDuration - noLimitDuration
    expect(overhead).toBeLessThan(5)
  })
})
```

**Performance Targets:**
- p95 response time: <500ms
- p99 response time: <1000ms
- Throughput: 1000+ RPS per instance
- Rate limiter overhead: <5ms
- Pagination cursor generation: <10ms
- Error rate under load: <0.1%

**Tools:** k6, Artillery, Apache JMeter

### 5.6 Security Testing

**Scope:** Authentication, authorization, input validation, injection attacks

#### 5.6.1 Security Test Cases
```typescript
describe('Security Tests', () => {
  describe('Authentication & Authorization', () => {
    test('should reject requests without valid token', () => {
      const response = request(app).get('/api/v2/users')
      expect(response.status).toBe(401)
    })

    test('should reject expired tokens', () => {
      const expiredToken = jwt.sign({}, SECRET, { expiresIn: '-1h' })
      const response = request(app)
        .get('/api/v2/users')
        .set('Authorization', `Bearer ${expiredToken}`)
      expect(response.status).toBe(401)
    })

    test('should reject tampered tokens', () => {
      const tampered = token.slice(0, -10) + '0000000000'
      const response = request(app)
        .get('/api/v2/users')
        .set('Authorization', `Bearer ${tampered}`)
      expect(response.status).toBe(401)
    })

    test('users should only access their own data by default', () => {
      const response = request(app)
        .get(`/api/v2/users/${otherUserId}`)
        .set('Authorization', `Bearer ${userToken}`)
      expect(response.status).toBe(403)
    })

    test('only admins should access batch operations', () => {
      const response = request(app)
        .post('/api/v2/users/batch')
        .set('Authorization', `Bearer ${regularUserToken}`)
        .send({ operations: [] })
      expect(response.status).toBe(403)
    })
  })

  describe('Input Validation & Injection Prevention', () => {
    test('should reject SQL injection in email field', () => {
      const response = request(app)
        .post('/api/v2/users')
        .set('Authorization', `Bearer ${token}`)
        .send({
          email: "admin'--",
          password: 'pass'
        })
      expect(response.status).toBe(400)
      expect(response.body.error.code).toBe('VALIDATION_ERROR')
    })

    test('should sanitize input for XSS prevention', () => {
      const response = request(app)
        .put(`/api/v2/users/${userId}/profile`)
        .set('Authorization', `Bearer ${token}`)
        .send({
          bio: '<script>alert("xss")</script>'
        })

      const saved = await db.users.getProfile(userId)
      expect(saved.bio).not.toContain('<script>')
    })

    test('should reject oversized payloads', () => {
      const largeData = 'x'.repeat(10 * 1024 * 1024) // 10MB
      const response = request(app)
        .post('/api/v2/users')
        .set('Authorization', `Bearer ${token}`)
        .send({ email: 'user@example.com', bio: largeData })

      expect(response.status).toBe(413)
    })

    test('should validate pagination limits', () => {
      const response = request(app)
        .get('/api/v2/users?limit=-1')
        .set('Authorization', `Bearer ${token}`)

      expect(response.status).toBe(400)
    })
  })

  describe('Rate Limiting Bypass Prevention', () => {
    test('should not bypass rate limit with X-Forwarded-For spoofing', async () => {
      for (let i = 0; i < 15; i++) {
        const response = await request(app)
          .get('/api/v2/users')
          .set('X-Forwarded-For', `192.168.1.${i}`)

        // All requests from same client should share limit
        if (i === 14) {
          expect(response.status).toBe(429)
        }
      }
    })

    test('should isolate rate limits per API key', async () => {
      const key1Results = await Promise.all(
        Array(11).fill(null).map(() =>
          request(app).get('/api/v2/users').set('X-API-Key', 'key1')
        )
      )

      const key2Response = await request(app)
        .get('/api/v2/users')
        .set('X-API-Key', 'key2')

      // key1 should be rate limited, key2 should work
      expect(key1Results[10].status).toBe(429)
      expect(key2Response.status).toBe(200)
    })
  })

  describe('Cryptography & Secrets', () => {
    test('should hash passwords with bcrypt (>10 rounds)', async () => {
      const password = 'TestPassword123!'
      const response = await request(app)
        .post('/api/v2/users')
        .send({ email: 'user@example.com', password })

      const user = await db.users.get(response.body.data.id)

      // Verify password is hashed
      expect(user.password_hash).not.toBe(password)
      // Verify hash strength
      const rounds = await bcrypt.getRounds(user.password_hash)
      expect(rounds).toBeGreaterThanOrEqual(10)
    })

    test('should not expose secrets in error messages', () => {
      const response = request(app)
        .post('/api/v2/auth/login')
        .send({ email: 'user@example.com', password: 'wrong' })

      expect(response.body.error.message).not.toContain('database')
      expect(response.body.error.message).not.toContain('connection')
      expect(response.body.error.message).not.toContain(process.env.DB_HOST)
    })
  })
})
```

**Security Testing Tools:** OWASP ZAP, Snyk, npm audit

### 5.7 End-to-End (E2E) Testing

**Scope:** Complete user workflows across v1 and v2

#### 5.7.1 E2E Test Scenarios
```typescript
describe('E2E: User Workflows', () => {
  describe('Complete Registration → Login → Profile Update Flow (v2)', () => {
    test('user should register, login, and update profile', async () => {
      // Step 1: Register
      const registerRes = await request(app)
        .post('/api/v2/auth/register')
        .set('Accept-Version', '2.0')
        .send({
          email: 'newuser@example.com',
          password: 'SecurePass123!',
          username: 'newuser'
        })

      expect(registerRes.status).toBe(201)
      const userId = registerRes.body.data.id
      const token = registerRes.body.data.token

      // Step 2: Login
      const loginRes = await request(app)
        .post('/api/v2/auth/login')
        .set('Accept-Version', '2.0')
        .send({
          email: 'newuser@example.com',
          password: 'SecurePass123!'
        })

      expect(loginRes.status).toBe(200)
      expect(loginRes.body.data.token).toBeDefined()

      // Step 3: Update Profile
      const updateRes = await request(app)
        .patch(`/api/v2/users/${userId}/profile`)
        .set('Authorization', `Bearer ${token}`)
        .send({
          bio: 'Software engineer',
          phone: '+1234567890'
        })

      expect(updateRes.status).toBe(200)
      expect(updateRes.body.data.bio).toBe('Software engineer')
    })
  })

  describe('Complete Migration Flow (v1 → v2)', () => {
    test('v1 clients should receive migration guidance', async () => {
      const v1Response = await request(app).get('/api/v1/users/:id')

      expect(v1Response.headers['deprecation']).toBe('true')
      expect(v1Response.headers['sunset']).toBeDefined()
      expect(v1Response.headers['x-migration-guide']).toBe(
        '/docs/migration-v1-to-v2'
      )
    })

    test('v2 clients should work seamlessly with pagination', async () => {
      // Create multiple users for pagination
      const userIds = []
      for (let i = 0; i < 25; i++) {
        const res = await createUser(`user${i}@example.com`)
        userIds.push(res.body.data.id)
      }

      // Page 1
      const page1 = await request(app)
        .get('/api/v2/users?limit=20')
        .set('Authorization', `Bearer ${token}`)

      expect(page1.body.pagination.limit).toBe(20)
      expect(page1.body.pagination.has_next).toBe(true)
      expect(page1.body.data.length).toBe(20)

      // Page 2 using cursor
      const page2 = await request(app)
        .get(
          `/api/v2/users?limit=20&cursor=${page1.body.pagination.next_cursor}`
        )
        .set('Authorization', `Bearer ${token}`)

      expect(page2.body.pagination.has_next).toBe(false)
      expect(page2.body.data.length).toBe(5) // Remaining users
    })
  })

  describe('Error Recovery & Retry Flows', () => {
    test('client should handle 429 with exponential backoff', async () => {
      let retries = 0
      let delay = 100 // Start with 100ms

      while (retries < 5) {
        const response = await request(app)
          .get('/api/v2/users')
          .set('X-API-Key', rateLimitedKey)

        if (response.status === 429) {
          retries++
          const retryAfter = parseInt(response.headers['retry-after']) * 1000
          await sleep(retryAfter || delay)
          delay *= 2 // Exponential backoff
        } else {
          expect(response.status).toBe(200)
          break
        }
      }

      expect(retries).toBeLessThanOrEqual(5)
    })

    test('client should handle validation errors gracefully', async () => {
      const response = await request(app)
        .post('/api/v2/users')
        .set('Authorization', `Bearer ${token}`)
        .send({
          email: 'invalid-email',
          password: 'weak'
        })

      expect(response.status).toBe(400)
      expect(response.body.error.code).toBe('VALIDATION_ERROR')
      expect(response.body.error.details).toBeDefined()

      // Client can retry with correct data
      const correctedResponse = await request(app)
        .post('/api/v2/users')
        .set('Authorization', `Bearer ${token}`)
        .send({
          email: 'valid@example.com',
          password: 'SecurePass123!'
        })

      expect(correctedResponse.status).toBe(201)
    })
  })
})
```

**E2E Testing Tools:** Playwright, Cypress, API client scripts

---

## 6. Test Automation & CI/CD

### 6.1 Test Execution Automation

#### 6.1.1 GitHub Actions Workflow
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

  contract-tests:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v3
      - uses: actions/setup-node@v3
      - run: npm ci
      - run: npm run test:contract
      - uses: codecov/codecov-action@v3
        with:
          files: ./coverage/contract.lcov
          flags: contract

  security-tests:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v3
      - run: npm audit
      - uses: aquasecurity/trivy-action@master
      - uses: returntocorp/semgrep-action@v1

  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v3
      - uses: actions/setup-node@v3
      - run: npm ci
      - run: npm run build
      - uses: actions/upload-artifact@v3
        with:
          name: build
          path: dist/

  lint:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v3
      - uses: actions/setup-node@v3
      - run: npm ci
      - run: npm run lint

  coverage:
    needs: [unit-tests, integration-tests, contract-tests]
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v3
      - uses: codecov/codecov-action@v3
        with:
          files: ./coverage/*.lcov
```

### 6.1.2 Test Commands
```json
{
  "scripts": {
    "test": "vitest run",
    "test:watch": "vitest",
    "test:unit": "vitest run test/unit",
    "test:integration": "vitest run test/integration",
    "test:contract": "vitest run test/contract",
    "test:security": "vitest run test/security",
    "test:e2e": "vitest run test/e2e",
    "test:load": "k6 run load-test.js",
    "test:coverage": "vitest run --coverage",
    "test:all": "npm run test:unit && npm run test:integration && npm run test:contract && npm run test:security"
  }
}
```

---

## 7. Validation Gates & Quality Checks

### 7.1 Pre-Deployment Validation Gates

All gates must pass before progression to next phase.

#### Gate 1: Code Coverage Requirements
```typescript
// coverage-gate.js

const coverage = require('./coverage/coverage-summary.json')

const THRESHOLDS = {
  branches: 85,
  functions: 90,
  lines: 90,
  statements: 90
}

let passed = true
for (const [type, threshold] of Object.entries(THRESHOLDS)) {
  const actual = coverage.total[type].pct
  if (actual < threshold) {
    console.error(
      `❌ ${type} coverage ${actual}% < ${threshold}% threshold`
    )
    passed = false
  } else {
    console.log(`✅ ${type} coverage ${actual}% >= ${threshold}%`)
  }
}

// Track per-module coverage
const criticalModules = [
  'src/auth',
  'src/rate-limiting',
  'src/validation',
  'src/error-handling'
]

for (const module of criticalModules) {
  const moduleCov = coverage.files[`./${module}.js`]
  if (moduleCov && moduleCov.lines.pct < 95) {
    console.error(
      `❌ ${module} line coverage ${moduleCov.lines.pct}% < 95%`
    )
    passed = false
  }
}

process.exit(passed ? 0 : 1)
```

**Coverage Metrics:**
- Overall: ≥85% lines, ≥85% branches
- Critical paths (auth, rate limiting): ≥95% coverage
- v2 endpoints: ≥90% coverage
- Error handling: ≥90% coverage

#### Gate 2: Test Success Requirements
```yaml
# test-gate.yml

test-success:
  unit-tests:
    required: true
    success-rate: 100%
  integration-tests:
    required: true
    success-rate: 100%
  contract-tests:
    required: true
    success-rate: 100%
  security-tests:
    required: true
    failure-tolerance: 0%
  load-tests:
    required: true
    p95-latency: < 500ms
    p99-latency: < 1000ms
    error-rate: < 0.1%
```

#### Gate 3: Backward Compatibility Validation
```typescript
// backward-compat-gate.js

const tests = [
  'v1 endpoints respond correctly',
  'v1 response format unchanged',
  'database schema backward compatible',
  'v1 clients pass all regression tests',
  'deprecation headers present on v1'
]

const allPass = await runTests(tests)
process.exit(allPass ? 0 : 1)
```

**Backward Compatibility Checks:**
- ✅ All v1 endpoints return expected response format
- ✅ v1 response codes unchanged
- ✅ v1 database queries still work
- ✅ Legacy clients (1+ year old) still work
- ✅ No breaking schema migrations

#### Gate 4: Performance Regression Detection
```typescript
// perf-regression-gate.js

const baseline = {
  'GET /users': { p95: 200, p99: 400 },
  'GET /users/:id': { p95: 100, p99: 200 },
  'POST /users': { p95: 300, p99: 600 },
  'PUT /users/:id': { p95: 250, p99: 500 }
}

const current = await runLoadTests()

let regressions = []
for (const [endpoint, metrics] of Object.entries(baseline)) {
  if (current[endpoint].p95 > metrics.p95 * 1.1) {
    // 10% tolerance
    regressions.push(
      `${endpoint} p95: ${current[endpoint].p95}ms (baseline: ${metrics.p95}ms)`
    )
  }
}

if (regressions.length > 0) {
  console.error('❌ Performance Regressions Detected:')
  regressions.forEach(r => console.error(`  - ${r}`))
  process.exit(1)
}

console.log('✅ No performance regressions')
process.exit(0)
```

**Performance Gates:**
- p95 latency: <500ms (vs baseline)
- p99 latency: <1000ms (vs baseline)
- Throughput: >1000 RPS (vs baseline)
- Memory: <10% increase vs baseline
- Rate limiter overhead: <5ms

#### Gate 5: Security Scan Validation
```bash
# security-gate.sh

set -e

echo "Running security scans..."

# npm audit
npm audit --audit-level=moderate
if [ $? -ne 0 ]; then
  echo "❌ npm audit failed"
  exit 1
fi

# Snyk
snyk test --severity-threshold=high
if [ $? -ne 0 ]; then
  echo "❌ Snyk scan failed"
  exit 1
fi

# OWASP ZAP
zaproxy -t http://localhost:3000
if [ $? -ne 0 ]; then
  echo "❌ OWASP ZAP scan failed"
  exit 1
fi

echo "✅ All security scans passed"
exit 0
```

**Security Gates:**
- ✅ No critical/high npm vulnerabilities
- ✅ OWASP ZAP: No critical/high issues
- ✅ SAST: No critical/high code issues
- ✅ No hardcoded secrets
- ✅ Input validation: 100% coverage

#### Gate 6: API Documentation Validation
```typescript
// docs-gate.js

const checks = [
  'OpenAPI spec is valid',
  'All v2 endpoints documented',
  'All error codes documented',
  'Rate limit behavior documented',
  'Migration guide exists',
  'Examples provided for all endpoints'
]

const allValid = await validateAPIDocumentation()
process.exit(allValid ? 0 : 1)
```

**Documentation Gates:**
- ✅ OpenAPI/Swagger spec valid
- ✅ All endpoints documented
- ✅ All error codes enumerated
- ✅ Rate limiting clearly explained
- ✅ Migration guide comprehensive
- ✅ Examples for each endpoint

### 7.2 Phase Gates

#### Phase 1 → Phase 2 Gate
```yaml
phase1-completion:
  all-unit-tests: passing ✅
  code-coverage: >= 90% ✅
  v2-api-endpoints: 100% complete ✅
  rate-limiting: implemented ✅
  error-handling: implemented ✅
  db-schema: backward compatible ✅

  approval: @maintainers required
```

#### Phase 2 → Phase 3 Gate
```yaml
phase2-completion:
  all-tests: passing (unit, integration, contract) ✅
  coverage: >= 90% ✅
  backward-compat: 100% validated ✅
  performance: no regressions ✅
  security: all gates pass ✅
  documentation: complete ✅

  approval: @maintainers + @devops required
```

#### Phase 3 → Production Gate
```yaml
production-release:
  all-tests: passing ✅
  coverage: >= 90% ✅
  performance-tested: under production load ✅
  security: passed OWASP + vulnerability scans ✅
  backward-compatibility: validated with v1 ✅
  monitoring: alerts configured ✅
  runbooks: documented ✅

  approval: @cto required
```

### 7.3 Gate Automation

```yaml
# .github/workflows/validation-gates.yml

name: Validation Gates

on: [push, pull_request]

jobs:
  coverage-gate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v3
      - uses: actions/setup-node@v3
      - run: npm run test:coverage
      - run: node coverage-gate.js

  test-success-gate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v3
      - uses: actions/setup-node@v3
      - run: npm run test:all
      - run: npm run test:load

  backward-compat-gate:
    runs-on: ubuntu-latest
    services:
      postgres:
        image: postgres:15
    steps:
      - uses: actions/checkout@v3
      - run: npm run test:backward-compat
      - run: node backward-compat-gate.js

  perf-regression-gate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v3
      - run: npm run test:load
      - run: node perf-regression-gate.js

  security-gate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v3
      - run: bash security-gate.sh

  docs-gate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v3
      - run: node docs-gate.js
```

---

## 8. Risk Mitigation & Rollback Plan

### 8.1 Identified Risks

| Risk | Probability | Impact | Mitigation |
|------|-------------|--------|-----------|
| Rate limiting too strict | Medium | High | Tunable limits, soft rollout |
| Database performance degrades | Low | High | Load testing, query optimization |
| v1/v2 data sync issues | Low | High | Contract tests, data validation |
| Client migration delays | High | Medium | Clear deprecation timeline, support |
| Security vulnerability in v2 | Low | Critical | Security gates, pen testing |
| Rate limiter bypassed | Low | High | Comprehensive security tests |
| Pagination cursor tampering | Low | Medium | Encryption, signature validation |

### 8.2 Rollback Procedures

#### Immediate Rollback (< 5 minutes)
```bash
# If v2 has critical issues

# 1. Route traffic back to v1
kubectl patch service api -p \
  '{"spec":{"selector":{"version":"v1"}}}'

# 2. Disable v2 endpoints
kubectl scale deployment api-v2 --replicas=0

# 3. Revert database migrations (if applicable)
npm run migrate:rollback

# 4. Alert team
./scripts/notify-rollback.sh "Critical issue in v2"
```

#### Graceful Deprecation Rollback (< 1 hour)
```bash
# If v2 quality is insufficient

# 1. Extend v1 sunset date
UPDATE api_versions SET sunset_date = NOW() + INTERVAL '3 months'

# 2. Revert deprecation headers
git revert <deprecation-commit>

# 3. Stop v2 adoption marketing
./scripts/stop-migration-campaign.sh

# 4. Post-mortem
./scripts/schedule-postmortem.sh
```

### 8.3 Testing Under Failure Conditions

```typescript
describe('Failure Mode Testing', () => {
  describe('Database Connection Loss', () => {
    test('should return 503 Service Unavailable', async () => {
      await simulateDatabaseFailure()

      const response = await request(app).get('/api/v2/users')
      expect(response.status).toBe(503)
      expect(response.body.error.code).toBe('SERVICE_UNAVAILABLE')
    })

    test('should be gracefully recoverable', async () => {
      await simulateDatabaseFailure(5000) // 5 second outage

      const responses = []
      for (let i = 0; i < 10; i++) {
        const response = await request(app).get('/api/v2/users')
        responses.push(response.status)
        await sleep(1000)
      }

      // Should fail initially, then recover
      expect(responses.slice(0, 5)).toContain(503)
      expect(responses.slice(5)).toContain(200)
    })
  })

  describe('Rate Limiter Failure', () => {
    test('should degrade gracefully if rate limiter fails', async () => {
      await disableRateLimiter()

      const responses = await Promise.all(
        Array(1000).fill(null).map(() =>
          request(app).get('/api/v2/users')
        )
      )

      // Should allow requests through without blocking
      const successCount = responses.filter(r => r.status === 200).length
      expect(successCount).toBeGreaterThan(900)

      // Rate limit headers should indicate unavailable
      expect(responses[0].headers['ratelimit-limit']).toBeDefined()
      expect(responses[0].headers['ratelimit-limit']).toBe('UNAVAILABLE')
    })
  })

  describe('Pagination Cursor Corruption', () => {
    test('should gracefully fallback to offset pagination', async () => {
      const corruptedCursor = Buffer.from('corrupted').toString('base64')

      const response = await request(app)
        .get(`/api/v2/users?cursor=${corruptedCursor}`)
        .set('Authorization', `Bearer ${token}`)

      expect(response.status).toBe(400)
      expect(response.body.error.code).toBe('INVALID_CURSOR')
      expect(response.body.error.message).toContain(
        'Use offset pagination instead'
      )
    })
  })
})
```

---

## 9. Monitoring & Observability

### 9.1 Key Metrics

```typescript
// metrics.ts

interface APIMetrics {
  // Latency
  latency_p50: number
  latency_p95: number
  latency_p99: number

  // Throughput
  requests_per_second: number
  requests_total: number

  // Errors
  error_rate: number
  error_by_code: Map<string, number>

  // Authentication
  auth_success_rate: number
  auth_failures_total: number

  // Rate Limiting
  rate_limited_requests: number
  rate_limit_violations_per_tier: Map<string, number>

  // Pagination
  pagination_cursor_errors: number
  pagination_offset_errors: number

  // Database
  db_query_time_p95: number
  db_connection_pool_utilization: number

  // v1 vs v2 Usage
  v1_traffic_percentage: number
  v2_traffic_percentage: number
  version_negotiation_failures: number
}
```

### 9.2 Alerting Thresholds

```yaml
alerts:
  latency:
    - name: High p95 Latency
      threshold: latency_p95 > 500ms
      severity: warning
      action: Check database performance

    - name: High p99 Latency
      threshold: latency_p99 > 1000ms
      severity: critical
      action: Trigger incident response

  errors:
    - name: High Error Rate
      threshold: error_rate > 1%
      severity: critical
      action: Page oncall

    - name: Authentication Failures
      threshold: auth_failures > 100/min
      severity: warning
      action: Check auth service

  rate-limiting:
    - name: High Rate Limit Violations
      threshold: rate_limited_requests > 10% of traffic
      severity: warning
      action: Review rate limit tiers

  backward-compat:
    - name: Version Negotiation Failures
      threshold: version_negotiation_failures > 5/min
      severity: warning
      action: Check client compatibility

  migration:
    - name: v1 Traffic Plateau
      threshold: v1_traffic_percentage > 50% after week 8
      severity: critical
      action: Extend migration timeline
```

### 9.3 Dashboards

**Grafana dashboards for:**
- API Health (latency, errors, throughput)
- Rate Limiting (violations by tier, refill patterns)
- v1 vs v2 Traffic Split
- Database Performance
- Pagination Usage (cursor vs offset)
- Authentication Metrics
- Error Distribution

---

## 10. Success Metrics & Completion Criteria

### 10.1 Quality Metrics

| Metric | Target | Measurement |
|--------|--------|-------------|
| Code Coverage | ≥90% | Coverage reports |
| Test Success Rate | 100% | CI/CD pipeline |
| Backward Compatibility | 100% | Contract tests |
| Performance Regression | <5% | Load test baseline |
| Security Issues | 0 critical | Security scans |
| API Documentation | 100% | OpenAPI spec |

### 10.2 Adoption Metrics

| Phase | Timeline | Target v2 Adoption | Exit Criteria |
|-------|----------|-------------------|---------------|
| Phase 1 | Week 1-4 | 5% | Core v2 working, tests passing |
| Phase 2 | Week 5-8 | 30% | Comprehensive tests, no regressions |
| Phase 3 | Week 9-12 | 95% | Full rollout, v1 planned deprecation |
| Post-Migration | Week 13+ | 99% | v1 sunset |

### 10.3 User Satisfaction Metrics

- ✅ Migration guide clarity: 4.5/5 rating
- ✅ Support ticket resolution: <24h
- ✅ Zero unplanned rollbacks
- ✅ Client feedback: 90% positive

---

## 11. Migration Support & Communication

### 11.1 Client Communication Timeline

**Week 1:** Soft launch announcement
```
Subject: Introducing User Management API v2

We're launching v2 with:
- Pagination support
- Rate limiting
- Improved error responses

v1 will remain fully supported until 2026-06-17.
Migration guide: /docs/migration-v1-to-v2
```

**Week 2:** Feature announcement
```
Subject: API v2 Features & Migration Timeline

v2 Benefits:
- Handle large datasets with pagination
- Protect your integration with rate limiting
- Debug faster with structured errors

Timeline: Migrate by 2026-06-17
Support: api-support@company.com
```

**Week 6:** Migration reminder
```
Subject: Action Required: Migrate to User Management API v2

Your app is currently using v1 (deprecated 2026-06-17).
- Migration estimate: 2-4 hours
- Full backward compatibility until sunset
- Free migration support available
```

**Week 10:** Final warning
```
Subject: Final Notice: User Management API v1 Sunset (4 weeks remaining)

v1 will be read-only after 2026-06-17.
- Migration guide: /docs/migration-v1-to-v2
- Live support: api-support@company.com
- Extended timeline available upon request
```

### 11.2 Support Resources

- **Migration guide:** `/docs/migration-v1-to-v2`
- **API reference:** `/docs/api/v2`
- **Status page:** `/status`
- **Support email:** `api-support@company.com`
- **Slack channel:** `#api-migration`
- **Office hours:** Tuesdays 10am-12pm PT

---

## 12. Appendix: Test Checklist

### Pre-Deployment Checklist

- [ ] All unit tests passing (target: 90% coverage)
- [ ] All integration tests passing
- [ ] Contract tests validate v1/v2 compatibility
- [ ] Load tests: p95 < 500ms, p99 < 1000ms
- [ ] Security scans: 0 critical/high issues
- [ ] Backward compatibility tests: 100% pass
- [ ] Performance baselines: No regressions
- [ ] API documentation: Complete & valid OpenAPI
- [ ] Deprecation headers: Present on v1
- [ ] Rate limiting: Tuned and tested
- [ ] Error responses: All scenarios covered
- [ ] Pagination: Offset & cursor working
- [ ] Database migrations: Tested & reversible
- [ ] Monitoring: Alerts configured
- [ ] Runbooks: Documented
- [ ] Team training: Completed

### Canary Deployment Checklist

- [ ] 5% traffic routed to v2
- [ ] Error rate < 0.1%
- [ ] p95 latency < 500ms
- [ ] No authentication failures
- [ ] Rate limiting working as expected
- [ ] No database issues
- [ ] Monitoring data flowing
- [ ] 24-hour stability observed

### Full Rollout Checklist

- [ ] Canary stable for 48 hours
- [ ] 100% traffic routed to v2
- [ ] All metrics nominal
- [ ] Support team ready
- [ ] Client migration 95%+ complete
- [ ] v1 traffic < 5%

---

## 13. Document Version & Sign-Off

**Document Version:** 1.0
**Created:** 2026-03-17
**Last Updated:** 2026-03-17
**Status:** Ready for Phase 1 Execution

**Sign-Offs:**
- [ ] Tech Lead: _________________
- [ ] QA Lead: _________________
- [ ] DevOps Lead: _________________
- [ ] Product Owner: _________________
- [ ] CTO: _________________

---

## 14. References & Related Documents

- API v2 Design Specification (separate document)
- Rate Limiting Implementation Guide
- OpenAPI v2 Specification
- Database Migration Runbook
- Incident Response Procedures
- Performance Baseline Report
- Security Testing Report
