# Plan: REST API Migration from v1 to v2 with Testing Strategy & Validation Gates

**Project**: User Management Service REST API Migration
**Duration**: 3 months (90 days)
**Focus**: Testing Strategy, Coverage, and Validation Gates
**Status**: Planning Phase

---

## 1. Executive Summary

This plan orchestrates a controlled migration from REST API v1 to v2 for a user management service, maintaining backward compatibility throughout a 3-month transition period. The core focus is a robust testing framework with multiple validation gates to ensure zero-downtime migration and client compatibility.

**Key Objectives**:
- Introduce pagination, rate limiting, and improved error responses in v2
- Run v1 and v2 in parallel with routing layer support
- Achieve ≥90% API endpoint test coverage
- Validate backward compatibility at every stage
- Implement automated regression gates before production deployment
- Enable safe client migration with clear deprecation timeline

---

## 2. API Design & Backward Compatibility Strategy

### 2.1 Parallel API Architecture

```
Client Requests
    ↓
API Gateway / Router (Version Detection)
    ├─ v1 Requests → v1 Service (Frozen)
    ├─ v2 Requests → v2 Service (Active Development)
    └─ Unversioned → v2 (Default, with v1 fallback option)
```

**Implementation Approach**:
- **URL Versioning**: `/api/v1/*` and `/api/v2/*` paths
- **Header Versioning** (secondary): `Accept: application/vnd.userservice.v2+json`
- **Router Logic**:
  - Route based on URL prefix priority
  - For unversioned requests, default to v2 with compatibility layer
  - Log all v1 requests with deprecation warnings

### 2.2 v1 API Endpoints (Frozen)

```
POST   /api/v1/auth/register          → unchanged
POST   /api/v1/auth/login             → unchanged
GET    /api/v1/profile/{userId}       → unchanged
PUT    /api/v1/profile/{userId}       → unchanged
DELETE /api/v1/profile/{userId}       → unchanged
GET    /api/v1/users                  → unchanged (no pagination)
```

**v1 Contract**: Serialized for contract testing; immutable during migration.

### 2.3 v2 API Endpoints (Enhanced)

```
POST   /api/v2/auth/register          → enhanced error responses
POST   /api/v2/auth/login             → enhanced error responses
GET    /api/v2/profile/{userId}       → unchanged (single resource)
PUT    /api/v2/profile/{userId}       → enhanced validation
DELETE /api/v2/profile/{userId}       → unchanged

GET    /api/v2/users?page=1&limit=20  → paginated, sorted
GET    /api/v2/users?role=admin       → filtering + pagination
GET    /api/v2/profiles               → bulk profile list (paginated)
```

**v2 Enhancements**:
- **Pagination**: `page`, `limit`, `offset` query parameters + metadata
- **Sorting**: `sort_by`, `sort_order` (asc/desc)
- **Filtering**: Role-based, status-based filters
- **Rate Limiting Headers**: `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`
- **Error Standardization**:
  ```json
  {
    "error": {
      "code": "VALIDATION_ERROR",
      "message": "Email is invalid",
      "details": {
        "field": "email",
        "constraint": "format"
      },
      "request_id": "req_123abc"
    }
  }
  ```

### 2.4 Data Schema Considerations

**Database Changes (v2)**:
- Add `created_at`, `updated_at` timestamps if missing (migration required)
- Add `is_active` status field for filtering
- Add soft-delete support for compliance
- Ensure pagination cursor fields are indexed

**Migration Strategy**:
- Schema changes applied to shared database with backward-compatible migrations
- v1 queries continue to work with new schema
- v2 can access new fields without affecting v1

---

## 3. Comprehensive Testing Strategy

### 3.1 Testing Pyramid Architecture

```
                    /\
                   /  \          E2E Tests (5%)
                  /----\         - Production-like scenarios
                 /      \        - Client integration
                /        \
               /----------\      Integration Tests (25%)
              /            \     - API contract tests
             /              \    - Database integration
            /                \   - Auth flows
           /--------------------\
          /                      \  Unit Tests (70%)
         /                        \ - Endpoint handlers
        /____________________________\- Validators
                                     - Rate limiters
                                     - Error responses
```

### 3.2 Unit Testing (70% of coverage)

**Scope**: Isolated component testing without external dependencies.

**Test Categories**:

#### A. Request Handlers & Validators

```typescript
// test/unit/handlers/auth-handler.test.ts
describe('POST /api/v2/auth/register', () => {
  test('should accept valid registration', () => {
    const payload = {
      email: 'user@example.com',
      password: 'SecurePass123!',
      name: 'John Doe'
    };
    expect(validateRegistration(payload)).toBe(true);
  });

  test('should reject invalid email format', () => {
    const payload = { email: 'invalid-email', password: '...', name: '...' };
    expect(() => validateRegistration(payload))
      .toThrow('VALIDATION_ERROR');
  });

  test('should reject weak passwords', () => {
    const payload = { email: 'valid@test.com', password: 'weak', name: '...' };
    expect(() => validateRegistration(payload))
      .toThrow('PASSWORD_POLICY_ERROR');
  });

  test('should return v2 error format', () => {
    const error = createErrorResponse('VALIDATION_ERROR', 'Email required');
    expect(error.error.code).toBe('VALIDATION_ERROR');
    expect(error.error.request_id).toBeDefined();
  });
});
```

#### B. Pagination Logic

```typescript
// test/unit/pagination/paginator.test.ts
describe('Pagination', () => {
  test('should calculate correct offsets', () => {
    const result = paginate({ page: 2, limit: 10, total: 100 });
    expect(result.offset).toBe(10);
    expect(result.page).toBe(2);
  });

  test('should handle boundary pages', () => {
    expect(() => paginate({ page: 0, limit: 10 }))
      .toThrow('PAGE_INVALID');
    expect(() => paginate({ page: 1, limit: 0 }))
      .toThrow('LIMIT_INVALID');
  });

  test('should include pagination metadata', () => {
    const result = paginate({ page: 1, limit: 20, total: 47 });
    expect(result.total_pages).toBe(3);
    expect(result.has_next).toBe(true);
    expect(result.has_prev).toBe(false);
  });

  test('should validate max limit enforcement', () => {
    const result = paginate({ page: 1, limit: 10000 }, { maxLimit: 100 });
    expect(result.limit).toBe(100); // capped
  });
});
```

#### C. Rate Limiting

```typescript
// test/unit/rate-limiting/limiter.test.ts
describe('Rate Limiter', () => {
  test('should track requests per user', () => {
    const limiter = createLimiter({ maxRequests: 100, windowMs: 60000 });
    for (let i = 0; i < 99; i++) {
      expect(limiter.checkLimit('user123')).toBe(true);
    }
    expect(limiter.checkLimit('user123')).toBe(false); // 100th request
  });

  test('should reset window after timeout', async () => {
    const limiter = createLimiter({ maxRequests: 1, windowMs: 100 });
    expect(limiter.checkLimit('user456')).toBe(true);
    expect(limiter.checkLimit('user456')).toBe(false);
    await sleep(150);
    expect(limiter.checkLimit('user456')).toBe(true); // window reset
  });

  test('should return rate limit headers', () => {
    const headers = getRateLimitHeaders('user789', limiter);
    expect(headers['X-RateLimit-Limit']).toBe('100');
    expect(headers['X-RateLimit-Remaining']).toBeGreaterOrEqual(0);
    expect(headers['X-RateLimit-Reset']).toBeDefined();
  });

  test('should enforce different limits by tier', () => {
    const limiter = createTieredLimiter({
      free: { maxRequests: 100 },
      premium: { maxRequests: 1000 }
    });
    expect(limiter.checkLimit('free_user')).toBe(true);
    expect(limiter.checkLimit('premium_user')).toBe(true); // different quota
  });
});
```

#### D. Error Response Format

```typescript
// test/unit/errors/error-formatter.test.ts
describe('Error Formatting', () => {
  test('should format validation errors', () => {
    const error = createValidationError('email', 'format', 'Invalid email');
    expect(error.error.code).toBe('VALIDATION_ERROR');
    expect(error.error.details.field).toBe('email');
    expect(error.error.details.constraint).toBe('format');
  });

  test('should include request_id in errors', () => {
    const error = createError('INTERNAL_ERROR', 'Server error');
    expect(error.error.request_id).toMatch(/^req_[a-z0-9]+$/);
  });

  test('should not expose sensitive info in errors', () => {
    const error = createError('AUTH_ERROR', 'User not found');
    expect(JSON.stringify(error)).not.toContain('password');
    expect(JSON.stringify(error)).not.toContain('jwt_secret');
  });

  test('should maintain v1 error format for v1 routes', () => {
    const v1Error = createV1ErrorFormat('Invalid input');
    expect(v1Error.error).toBeDefined();
    expect(v1Error.error.code).toBeUndefined(); // old format
  });
});
```

#### E. Backward Compatibility Shims

```typescript
// test/unit/compat/v1-adapter.test.ts
describe('v1 Compatibility Adapter', () => {
  test('should map v2 response to v1 format', () => {
    const v2Response = {
      users: [{ id: '1', email: 'test@test.com' }],
      pagination: { page: 1, limit: 20 }
    };
    const v1Response = adaptToV1Format(v2Response);
    expect(v1Response).not.toHaveProperty('pagination');
    expect(Array.isArray(v1Response.users)).toBe(true);
  });

  test('should preserve v1 request semantics', () => {
    const v1Request = { email: 'test@test.com', password: '...' };
    const adapted = adaptV1RequestToV2(v1Request);
    expect(adapted).toEqual(v1Request); // v1 requests work as-is
  });
});
```

**Unit Test Coverage Target**: ≥90% line coverage for handlers, validators, and business logic.

**Tools**:
- Jest/Vitest for test execution
- Istanbul/c8 for coverage reports
- Boundary testing for all numeric inputs

---

### 3.3 Integration Testing (25% of coverage)

**Scope**: Testing components working together with databases and caches.

#### A. Database Integration Tests

```typescript
// test/integration/database/user-repository.test.ts
describe('User Repository - Database Integration', () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await TestDatabase.create();
    await db.migrate();
  });

  afterEach(async () => {
    await db.truncate(['users', 'profiles']);
  });

  test('should insert and retrieve user with timestamps', async () => {
    const userId = await userRepo.create({
      email: 'new@test.com',
      password_hash: 'hashed',
      name: 'Test User'
    });

    const user = await userRepo.findById(userId);
    expect(user.created_at).toBeDefined();
    expect(user.updated_at).toBeDefined();
  });

  test('should paginate users correctly', async () => {
    // Insert 45 test users
    for (let i = 0; i < 45; i++) {
      await userRepo.create({
        email: `user${i}@test.com`,
        password_hash: 'hash',
        name: `User ${i}`
      });
    }

    const page1 = await userRepo.listPaginated({ page: 1, limit: 20 });
    expect(page1.data).toHaveLength(20);
    expect(page1.total).toBe(45);
    expect(page1.total_pages).toBe(3);

    const page2 = await userRepo.listPaginated({ page: 2, limit: 20 });
    expect(page2.data[0].id).not.toEqual(page1.data[0].id);
  });

  test('should filter users by role', async () => {
    await userRepo.create({ email: 'admin@test.com', role: 'admin' });
    await userRepo.create({ email: 'user@test.com', role: 'user' });

    const admins = await userRepo.listPaginated({
      page: 1,
      limit: 10,
      filter: { role: 'admin' }
    });
    expect(admins.data).toHaveLength(1);
    expect(admins.data[0].role).toBe('admin');
  });

  test('should maintain transaction consistency', async () => {
    // Test atomic registration: user + profile in same transaction
    const userId = await userRepo.transaction(async (txn) => {
      const id = await txn.users.create({
        email: 'test@test.com',
        password_hash: 'hash',
        name: 'Test'
      });
      await txn.profiles.create({ user_id: id, bio: 'Initial' });
      return id;
    });

    const user = await userRepo.findById(userId);
    const profile = await profileRepo.findByUserId(userId);
    expect(user).toBeDefined();
    expect(profile).toBeDefined();
  });
});
```

#### B. API Contract Tests (Pact)

```typescript
// test/integration/contracts/user-service-contract.test.ts
describe('User Service API Contract', () => {
  const provider = new PactProvider();

  beforeAll(() => {
    provider.startServer({ port: 8888 });
  });

  afterAll(() => {
    provider.stopServer();
  });

  describe('v2 Contracts', () => {
    test('should register user with v2 response format', async () => {
      provider
        .uponReceiving('a user registration request')
        .withRequest('POST', '/api/v2/auth/register', {
          email: 'test@test.com',
          password: 'SecurePass123!',
          name: 'Test User'
        })
        .willRespondWith(201, {
          data: {
            user_id: Matchers.uuid(),
            email: 'test@test.com',
            created_at: Matchers.iso8601DateTime()
          }
        });

      const response = await fetch('http://localhost:8888/api/v2/auth/register', {
        method: 'POST',
        body: JSON.stringify({ /* payload */ })
      });

      expect(response.status).toBe(201);
      expect(response.json()).toHaveProperty('data.user_id');
    });

    test('should return paginated users with v2 metadata', async () => {
      provider
        .uponReceiving('a list users request')
        .withRequest('GET', '/api/v2/users?page=1&limit=20')
        .willRespondWith(200, {
          data: [
            Matchers.eachLike({ id: Matchers.uuid(), email: Matchers.email() })
          ],
          pagination: {
            page: 1,
            limit: 20,
            total: 45,
            total_pages: 3,
            has_next: true,
            has_prev: false
          }
        });

      const response = await fetch('http://localhost:8888/api/v2/users?page=1&limit=20');
      expect(response.json()).toHaveProperty('pagination.total_pages');
    });

    test('should return v2 error format on 400', async () => {
      provider
        .uponReceiving('an invalid registration')
        .withRequest('POST', '/api/v2/auth/register', { email: 'invalid' })
        .willRespondWith(400, {
          error: {
            code: 'VALIDATION_ERROR',
            message: Matchers.string(),
            details: {
              field: 'email',
              constraint: 'format'
            },
            request_id: Matchers.regex(/^req_/)
          }
        });

      const response = await fetch('http://localhost:8888/api/v2/auth/register', {
        method: 'POST',
        body: JSON.stringify({ email: 'invalid' })
      });

      expect(response.status).toBe(400);
      expect(response.json()).toHaveProperty('error.code');
    });
  });

  describe('v1 Contracts (Frozen)', () => {
    test('should maintain v1 response format', async () => {
      provider
        .uponReceiving('a v1 user list request')
        .withRequest('GET', '/api/v1/users')
        .willRespondWith(200, {
          users: Matchers.eachLike({ id: Matchers.uuid(), email: Matchers.email() })
        });

      const response = await fetch('http://localhost:8888/api/v1/users');
      expect(response.json()).toHaveProperty('users');
      expect(response.json()).not.toHaveProperty('pagination'); // v1 has no pagination
    });
  });
});
```

#### C. Authentication Flow Integration Tests

```typescript
// test/integration/flows/auth-flow.test.ts
describe('Authentication Flow - v2 with Improved Errors', () => {
  let testDb: TestDatabase;

  beforeAll(async () => {
    testDb = await TestDatabase.create();
  });

  test('complete registration and login flow', async () => {
    // Register
    const registerRes = await apiClient.post('/api/v2/auth/register', {
      email: 'newuser@test.com',
      password: 'SecurePass123!',
      name: 'New User'
    });
    expect(registerRes.status).toBe(201);
    const { user_id } = registerRes.data.data;

    // Login
    const loginRes = await apiClient.post('/api/v2/auth/login', {
      email: 'newuser@test.com',
      password: 'SecurePass123!'
    });
    expect(loginRes.status).toBe(200);
    expect(loginRes.data.data).toHaveProperty('access_token');
    const token = loginRes.data.data.access_token;

    // Access protected resource
    const profileRes = await apiClient.get(`/api/v2/profile/${user_id}`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(profileRes.status).toBe(200);
    expect(profileRes.data.data.email).toBe('newuser@test.com');
  });

  test('login with incorrect password returns detailed error', async () => {
    await testDb.createUser({
      email: 'existing@test.com',
      password_hash: hashPassword('correctpass')
    });

    const res = await apiClient.post('/api/v2/auth/login', {
      email: 'existing@test.com',
      password: 'wrongpass'
    });

    expect(res.status).toBe(401);
    expect(res.data.error.code).toBe('AUTH_FAILED');
    expect(res.data.error.message).toMatch(/incorrect.*password/i);
    expect(res.data.error.request_id).toBeDefined();
  });

  test('login with non-existent user returns generic error for security', async () => {
    const res = await apiClient.post('/api/v2/auth/login', {
      email: 'nonexistent@test.com',
      password: 'anypass'
    });

    expect(res.status).toBe(401);
    // Should NOT reveal whether email exists (timing attack prevention)
    expect(res.data.error.code).toBe('AUTH_FAILED');
    expect(res.data.error.message).not.toContain('not found');
  });
});
```

#### D. Rate Limiting Integration Tests

```typescript
// test/integration/rate-limiting/rate-limit-flow.test.ts
describe('Rate Limiting - Integration', () => {
  let apiClient: ApiClient;

  beforeAll(() => {
    apiClient = new ApiClient({
      baseURL: 'http://localhost:3000',
      rateLimitConfig: {
        maxRequests: 10,
        windowMs: 1000 // 10 requests per second for testing
      }
    });
  });

  test('should enforce rate limits per user', async () => {
    const userId = 'test-user-123';
    const responses = [];

    for (let i = 0; i < 12; i++) {
      const res = await apiClient.get('/api/v2/users', {
        headers: { Authorization: `Bearer token-${userId}` }
      });
      responses.push(res);
    }

    // First 10 should succeed
    for (let i = 0; i < 10; i++) {
      expect(responses[i].status).toBe(200);
      expect(responses[i].headers['x-ratelimit-remaining']).toBe(String(10 - i - 1));
    }

    // Next 2 should be rate limited
    expect(responses[10].status).toBe(429);
    expect(responses[11].status).toBe(429);
  });

  test('should reset rate limit after window expires', async () => {
    const userId = 'reset-test-user';

    // Use up quota
    for (let i = 0; i < 10; i++) {
      await apiClient.get('/api/v2/users', {
        headers: { Authorization: `Bearer token-${userId}` }
      });
    }

    // Should be rate limited
    let res = await apiClient.get('/api/v2/users', {
      headers: { Authorization: `Bearer token-${userId}` }
    });
    expect(res.status).toBe(429);

    // Wait for window to reset
    await sleep(1100);

    // Should succeed again
    res = await apiClient.get('/api/v2/users', {
      headers: { Authorization: `Bearer token-${userId}` }
    });
    expect(res.status).toBe(200);
    expect(res.headers['x-ratelimit-remaining']).toBe('9');
  });

  test('should include rate limit headers in all responses', async () => {
    const res = await apiClient.get('/api/v2/users');
    expect(res.headers['x-ratelimit-limit']).toBeDefined();
    expect(res.headers['x-ratelimit-remaining']).toBeDefined();
    expect(res.headers['x-ratelimit-reset']).toBeDefined();
  });

  test('should return Retry-After header on 429', async () => {
    const userId = 'retry-test-user';

    // Consume quota
    for (let i = 0; i < 10; i++) {
      await apiClient.get('/api/v2/users', {
        headers: { Authorization: `Bearer token-${userId}` }
      });
    }

    const res = await apiClient.get('/api/v2/users', {
      headers: { Authorization: `Bearer token-${userId}` }
    });

    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBeDefined();
    expect(parseInt(res.headers['retry-after'])).toBeGreaterThan(0);
  });
});
```

**Integration Test Coverage Target**: ≥80% endpoint coverage with database state.

**Tools**:
- TestContainers for isolated database per test
- Pact for API contract testing
- Supertest for HTTP assertions

---

### 3.4 Contract Testing with Backward Compatibility Focus

**Purpose**: Ensure v1 and v2 contracts never break unexpectedly.

```typescript
// test/contracts/backward-compatibility.test.ts
describe('Backward Compatibility Contracts', () => {
  const baseURL = 'http://localhost:3000';

  describe('v1 API Immutability', () => {
    test('v1 endpoints respond with frozen schema', async () => {
      const v1Contract = require('./fixtures/v1-contract.json');

      for (const endpoint of v1Contract.endpoints) {
        const response = await fetch(`${baseURL}${endpoint.path}`);
        const actual = await response.json();

        // Validate response shape matches recorded contract
        expect(actual).toMatchSchema(endpoint.responseSchema);

        // Ensure no new fields added (would break old clients)
        const extraFields = Object.keys(actual).filter(
          k => !Object.keys(endpoint.responseSchema.properties).includes(k)
        );
        expect(extraFields).toHaveLength(0);
      }
    });

    test('v1 error format never changes', async () => {
      const res = await fetch(`${baseURL}/api/v1/auth/login`, {
        method: 'POST',
        body: JSON.stringify({ email: 'invalid', password: '' })
      });

      const error = await res.json();
      expect(Object.keys(error)).toEqual(
        expect.arrayContaining(['error', 'status'])
      );
      // No new 'request_id' or 'details' fields in v1
      expect(error).not.toHaveProperty('error.request_id');
      expect(error).not.toHaveProperty('error.details');
    });
  });

  describe('v2 API Evolution', () => {
    test('v2 responses include all required new fields', async () => {
      const res = await fetch(`${baseURL}/api/v2/users?page=1`);
      const data = await res.json();

      expect(data).toHaveProperty('data');
      expect(data).toHaveProperty('pagination');
      expect(data.pagination).toHaveProperty('page');
      expect(data.pagination).toHaveProperty('total_pages');
    });

    test('v2 error format includes request_id for tracing', async () => {
      const res = await fetch(`${baseURL}/api/v2/auth/register`, {
        method: 'POST',
        body: JSON.stringify({ email: 'invalid' })
      });

      const error = await res.json();
      expect(error.error.request_id).toMatch(/^req_/);
    });
  });

  describe('Client Upgrade Path', () => {
    test('client can switch from v1 to v2 by changing URL only', async () => {
      const email = `migrate-${Date.now()}@test.com`;
      const password = 'TestPass123!';

      // Register via v1
      const v1Reg = await fetch(`${baseURL}/api/v1/auth/register`, {
        method: 'POST',
        body: JSON.stringify({ email, password, name: 'Test' })
      });
      expect(v1Reg.status).toBe(201);

      // Login via v2 with same credentials
      const v2Login = await fetch(`${baseURL}/api/v2/auth/login`, {
        method: 'POST',
        body: JSON.stringify({ email, password })
      });
      expect(v2Login.status).toBe(200);
      const token = (await v2Login.json()).data.access_token;

      // Use token to access v2 resources
      const profile = await fetch(`${baseURL}/api/v2/profile/123`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      expect(profile.status).toBe(200);
    });
  });
});
```

---

### 3.5 End-to-End (E2E) Testing (5% of coverage)

**Scope**: Full user journeys in production-like environment.

```typescript
// test/e2e/migration-scenarios.test.ts
describe('E2E: API Migration Scenarios', () => {
  const BASE_URL = process.env.API_BASE_URL || 'http://localhost:3000';

  /**
   * Scenario 1: Client gradually upgrades endpoints
   */
  test('client can migrate endpoints incrementally', async () => {
    const email = `e2e-${Date.now()}@test.com`;
    const password = 'E2ETestPass123!';

    // Phase 1: Register with v1
    const registerRes = await fetch(`${BASE_URL}/api/v1/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, name: 'E2E User' })
    });
    expect(registerRes.status).toBe(201);
    const userId = (await registerRes.json()).user_id;

    // Phase 2: Login with v2 (enhanced errors)
    const loginRes = await fetch(`${BASE_URL}/api/v2/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password })
    });
    expect(loginRes.status).toBe(200);
    const token = (await loginRes.json()).data.access_token;

    // Phase 3: Access v2 profile with pagination-aware list
    const listRes = await fetch(`${BASE_URL}/api/v2/users?page=1&limit=10`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(listRes.status).toBe(200);
    const { data, pagination } = await listRes.json();
    expect(Array.isArray(data)).toBe(true);
    expect(pagination).toHaveProperty('total_pages');

    // Verify no errors during mixed v1/v2 usage
    expect(listRes.headers['x-ratelimit-remaining']).toBeDefined();
  });

  /**
   * Scenario 2: Rate limiting during normal usage
   */
  test('rate limiting does not impact normal user workflows', async () => {
    const email = `e2e-rate-limit-${Date.now()}@test.com`;
    const token = await createTestUser(email);

    // Simulate normal API usage pattern
    const endpoints = [
      '/api/v2/profile/me',
      '/api/v2/users?page=1',
      '/api/v2/profiles?page=1'
    ];

    // Each endpoint called 3 times = 9 requests (below 10 req/sec limit)
    for (let i = 0; i < 3; i++) {
      for (const endpoint of endpoints) {
        const res = await fetch(`${BASE_URL}${endpoint}`, {
          headers: { Authorization: `Bearer ${token}` }
        });
        expect(res.status).toBeLessThan(429);
        expect(res.headers['x-ratelimit-remaining']).toBeDefined();
      }
    }
  });

  /**
   * Scenario 3: Error handling consistency across v1/v2
   */
  test('both API versions handle errors gracefully', async () => {
    const invalidEmail = 'not-an-email';

    // v1 error
    const v1Res = await fetch(`${BASE_URL}/api/v1/auth/register`, {
      method: 'POST',
      body: JSON.stringify({ email: invalidEmail, password: '123', name: '' })
    });
    expect(v1Res.status).toBe(400);

    // v2 error (enhanced format)
    const v2Res = await fetch(`${BASE_URL}/api/v2/auth/register`, {
      method: 'POST',
      body: JSON.stringify({ email: invalidEmail, password: '123', name: '' })
    });
    expect(v2Res.status).toBe(400);
    const error = await v2Res.json();
    expect(error.error.code).toBe('VALIDATION_ERROR');
    expect(error.error.request_id).toBeDefined();
  });

  /**
   * Scenario 4: Database consistency across versions
   */
  test('data written via v1 is readable via v2', async () => {
    const email = `e2e-consistency-${Date.now()}@test.com`;

    // Create user via v1
    const registerRes = await fetch(`${BASE_URL}/api/v1/auth/register`, {
      method: 'POST',
      body: JSON.stringify({
        email,
        password: 'TestPass123!',
        name: 'Consistency Test'
      })
    });
    const userId = (await registerRes.json()).user_id;

    // Retrieve via v2
    const token = await loginUser(email, 'TestPass123!', 'v2');
    const profileRes = await fetch(`${BASE_URL}/api/v2/profile/${userId}`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    expect(profileRes.status).toBe(200);
    const profile = (await profileRes.json()).data;
    expect(profile.email).toBe(email);
    expect(profile.name).toBe('Consistency Test');
  });
});

// Helper functions
async function createTestUser(email: string): Promise<string> {
  const res = await fetch(`${BASE_URL}/api/v2/auth/register`, {
    method: 'POST',
    body: JSON.stringify({
      email,
      password: 'TestPass123!',
      name: 'Test User'
    })
  });
  const { user_id } = (await res.json()).data;
  return loginUser(email, 'TestPass123!', 'v2');
}

async function loginUser(email: string, password: string, version: 'v1' | 'v2'): Promise<string> {
  const endpoint = version === 'v1' ? '/api/v1/auth/login' : '/api/v2/auth/login';
  const res = await fetch(`${BASE_URL}${endpoint}`, {
    method: 'POST',
    body: JSON.stringify({ email, password })
  });
  const data = version === 'v1'
    ? await res.json()
    : (await res.json()).data;
  return data.access_token || data.token;
}
```

**E2E Test Coverage Target**: ≥80% of critical user journeys.

**Environment**: Dedicated staging environment with realistic data volume.

---

### 3.6 Regression Testing & Golden Baselines

**Purpose**: Detect unintended behavior changes in v2.

```typescript
// test/regression/golden-baseline.test.ts
describe('Regression Tests - Golden Baselines', () => {
  const BASELINE_DIR = './test/fixtures/regression-baselines';

  /**
   * Test: List users pagination consistency
   */
  test('users list pagination order is deterministic', async () => {
    const token = await getTestToken();

    // Fetch same page multiple times
    const responses = await Promise.all(
      Array(5).fill(0).map(() =>
        fetch('http://localhost:3000/api/v2/users?page=1&limit=10&sort_by=created_at&sort_order=asc', {
          headers: { Authorization: `Bearer ${token}` }
        })
      )
    );

    const data = await Promise.all(responses.map(r => r.json()));

    // All responses should have identical user order
    for (let i = 1; i < data.length; i++) {
      expect(data[i].data.map(u => u.id)).toEqual(data[0].data.map(u => u.id));
    }

    // Compare against baseline
    const baseline = loadBaseline('users-list-pagination.json');
    expect(data[0]).toMatchBaseline(baseline);
  });

  /**
   * Test: Error response consistency
   */
  test('validation errors always match baseline format', async () => {
    const response = await fetch('http://localhost:3000/api/v2/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email: 'invalid-email', password: 'weak' })
    });

    const error = await response.json();
    const baseline = loadBaseline('auth-validation-error.json');

    // Schema must match
    expect(error).toMatchSchema(baseline.schema);

    // Error code must be deterministic
    expect(error.error.code).toBe(baseline.error.code);
  });

  /**
   * Test: Rate limit reset time calculation
   */
  test('rate limit reset time is consistent', async () => {
    const token = await getTestToken();
    const limiter = new LocalRateLimiter({ maxRequests: 5, windowMs: 10000 });

    // Make 5 requests to trigger limit
    for (let i = 0; i < 5; i++) {
      await fetch('http://localhost:3000/api/v2/users', {
        headers: { Authorization: `Bearer ${token}` }
      });
    }

    // Next request should be rate limited
    const response = await fetch('http://localhost:3000/api/v2/users', {
      headers: { Authorization: `Bearer ${token}` }
    });

    const resetTime = parseInt(response.headers['x-ratelimit-reset']);
    const now = Date.now();
    const timeTillReset = resetTime - now;

    // Should be approximately 10 seconds (±500ms tolerance)
    expect(timeTillReset).toBeGreaterThan(9500);
    expect(timeTillReset).toBeLessThan(10500);

    // Compare against baseline expectation
    const baseline = loadBaseline('rate-limit-window.json');
    expect(timeTillReset).toBeCloseTo(baseline.expectedWindow, -2);
  });
});

function loadBaseline(filename: string): any {
  const path = `./test/fixtures/regression-baselines/${filename}`;
  return JSON.parse(require('fs').readFileSync(path, 'utf8'));
}
```

**Process**:
1. Establish baselines for critical behaviors in v1
2. Run same tests against v2 implementation
3. Flag any deviations as regression candidates
4. Investigate and document intentional changes

---

## 4. Validation Gates & Automation

### 4.1 Pre-Deployment Validation Gates

**Gate 1: Test Coverage Gate**

```yaml
# .github/workflows/test-coverage-gate.yml
name: Test Coverage Gate

on: [pull_request]

jobs:
  coverage:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v3
      - uses: actions/setup-node@v3
        with:
          node-version: '18'

      - name: Install dependencies
        run: npm ci

      - name: Run tests with coverage
        run: npm run test:coverage

      - name: Check coverage thresholds
        run: |
          COVERAGE=$(npx c8 report --reporter json | jq '.total.lines.pct')
          if (( $(echo "$COVERAGE < 90" | bc -l) )); then
            echo "❌ Line coverage ${COVERAGE}% below 90% threshold"
            exit 1
          fi
          echo "✅ Line coverage ${COVERAGE}% meets threshold"

      - name: Validate backward compatibility
        run: npm run test:contracts

      - name: Generate coverage report
        run: npx c8 report --reporter=lcov

      - name: Upload coverage
        uses: codecov/codecov-action@v3
        with:
          files: ./coverage/lcov.info
          flags: unittests
```

**Gate 2: API Contract Validation**

```typescript
// scripts/validate-contracts.ts
import { validateContracts } from './test-utils/contract-validator';

async function main() {
  console.log('🔍 Validating API contracts...\n');

  const checks = {
    'v1 endpoint immutability': validateV1Immutability(),
    'v2 schema compliance': validateV2Schema(),
    'error format consistency': validateErrorFormats(),
    'pagination metadata': validatePaginationSchema(),
    'rate limit headers': validateRateLimitHeaders(),
    'backward compatibility': validateBackwardCompatibility()
  };

  let passed = 0;
  let failed = 0;

  for (const [name, check] of Object.entries(checks)) {
    try {
      await check;
      console.log(`✅ ${name}`);
      passed++;
    } catch (error) {
      console.log(`❌ ${name}: ${error.message}`);
      failed++;
    }
  }

  console.log(`\n📊 Results: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
```

**Gate 3: Database Migration Validation**

```typescript
// scripts/validate-migrations.ts
async function validateMigrations() {
  console.log('📋 Validating database migrations...\n');

  const testDb = await createTestDatabase();

  try {
    // Test forward migration
    console.log('Testing forward migration...');
    await testDb.migrate();

    const hasTimestamps = await testDb.query(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'users' AND column_name IN ('created_at', 'updated_at')"
    );

    if (hasTimestamps.length !== 2) {
      throw new Error('Timestamp columns not created');
    }
    console.log('✅ Forward migration successful');

    // Test backward migration
    console.log('Testing backward migration...');
    await testDb.rollback();

    const columnsAfterRollback = await testDb.query(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'users'"
    );

    console.log('✅ Rollback migration successful');

    // Test idempotency
    console.log('Testing migration idempotency...');
    await testDb.migrate();
    await testDb.migrate(); // Should not error on second run
    console.log('✅ Migrations are idempotent');

  } finally {
    await testDb.cleanup();
  }
}

validateMigrations().catch(error => {
  console.error('❌ Migration validation failed:', error.message);
  process.exit(1);
});
```

**Gate 4: Load Testing for Rate Limiting**

```typescript
// scripts/load-test-rate-limiting.ts
import k6 from 'k6';
import http from 'k6/http';

export const options = {
  vus: 50, // 50 virtual users
  duration: '60s',
  thresholds: {
    'http_req_duration': ['p(95)<500'], // 95% of requests < 500ms
    'http_reqs': ['rate>100'] // At least 100 requests/sec
  }
};

export default function () {
  // Get valid token
  const token = getValidToken(); // cached from setup

  // Test normal request (should succeed)
  const res = http.get('http://localhost:3000/api/v2/users?page=1', {
    headers: { Authorization: `Bearer ${token}` }
  });

  // Validate rate limit headers present
  if (!res.headers['x-ratelimit-limit']) {
    throw new Error('Missing X-RateLimit-Limit header');
  }

  // Check for 429 responses (expected for some users)
  if (res.status === 429) {
    // Verify Retry-After header
    if (!res.headers['retry-after']) {
      throw new Error('Missing Retry-After on 429');
    }
  }
}
```

---

### 4.2 Staging Validation Checklist

**Pre-Canary Deployment**:

```markdown
## Staging Validation Checklist

### API Functionality
- [ ] All v2 endpoints respond with correct status codes
- [ ] All v1 endpoints remain unchanged
- [ ] Pagination works with all filter combinations
- [ ] Rate limiting enforces limits and returns proper headers
- [ ] Error responses match v2 format with request_id

### Data Integrity
- [ ] Data written via v1 is readable via v2
- [ ] Data written via v2 is readable via v1
- [ ] Timestamps (created_at, updated_at) are accurate
- [ ] Transaction rollback works correctly

### Performance
- [ ] v2 list endpoints with pagination perform < 500ms p95
- [ ] Rate limiter impact < 10ms per request
- [ ] Database migration completes in < 5 minutes

### Backward Compatibility
- [ ] Old API clients continue to work
- [ ] Old client libraries can upgrade incrementally
- [ ] v1 deprecation warnings logged but non-blocking

### Security
- [ ] No sensitive data in error messages or logs
- [ ] Rate limiting prevents brute force attempts
- [ ] Authentication tokens work across v1/v2
- [ ] SQL injection tests pass
```

---

### 4.3 Canary Deployment & Monitoring

**Canary Release Configuration**:

```yaml
# k8s/canary-deployment.yaml
apiVersion: flagger.app/v1beta1
kind: Canary
metadata:
  name: user-service-v2-migration
spec:
  targetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: user-service

  # Gradually shift traffic to v2
  progressDeadlineSeconds: 3600
  service:
    port: 3000

  analysis:
    interval: 1m
    threshold: 5
    maxWeight: 50
    stepWeight: 10

    metrics:
    - name: error_rate
      thresholdRange:
        max: 5
    - name: latency_p95
      thresholdRange:
        max: 500
    - name: rate_limit_enforcement
      thresholdRange:
        max: 0 # Should see zero rate limit errors in canary

    webhooks:
    - name: acceptance-tests
      url: http://flagger-loadtester/
      timeout: 30s
      metadata:
        type: smoke
        cmd: |
          curl -s http://user-service/api/v2/users?page=1 | grep -q 'pagination'
        logCmdOutput: "true"

  skipAnalysis: false
```

**Canary Success Criteria**:
- Error rate ≤ 1% (vs baseline v1)
- p95 latency ≤ 500ms
- 0 unexpected 429 responses (rate limiting only applies to expected scenarios)
- 0 data corruption issues

---

## 5. Implementation Timeline

### Phase 1: Foundation (Weeks 1-3)

**Week 1: Setup & Schema**
- [ ] Create feature branch `feature/api-v2-migration`
- [ ] Add database migrations for timestamps, status fields
- [ ] Create `/api/v2` route handlers (skeleton)
- [ ] Write unit tests for pagination logic (50+ tests)

**Week 2: v2 Implementation**
- [ ] Implement v2 endpoint handlers
- [ ] Build rate limiting middleware
- [ ] Implement improved error formatter
- [ ] Write integration tests (40+ tests)
- [ ] Draft contract specifications

**Week 3: Testing Infrastructure**
- [ ] Set up contract testing with Pact
- [ ] Create backward compatibility test suite
- [ ] Build coverage reporting
- [ ] Deploy to development environment

**Success Criteria**:
- ✅ 90%+ unit test coverage
- ✅ All backward compatibility tests passing
- ✅ v1 endpoints frozen (no changes)

---

### Phase 2: Validation (Weeks 4-6)

**Week 4: Staging Deployment**
- [ ] Deploy v1 + v2 to staging
- [ ] Run full integration test suite
- [ ] Execute manual QA on 20+ scenarios
- [ ] Performance baseline: measure v1 vs v2 latency

**Week 5: Load Testing**
- [ ] Run k6 load tests for 8 hours
- [ ] Verify rate limiting under 50+ concurrent users
- [ ] Validate database stability
- [ ] Regression test against golden baselines

**Week 6: Documentation & Client Preview**
- [ ] Publish v2 API documentation
- [ ] Release v2 client SDKs (optional features)
- [ ] Create migration guide for clients
- [ ] Communicate timeline to stakeholders

**Success Criteria**:
- ✅ 0 critical issues found in staging
- ✅ Rate limiting enforced correctly under load
- ✅ p95 latency < 500ms for all endpoints

---

### Phase 3: Production Rollout (Weeks 7-12)

**Week 7: Canary (5% traffic)**
- [ ] Deploy canary with 5% traffic to v2
- [ ] Monitor for 24 hours
- [ ] Alert on any 429 responses
- [ ] Verify error rates ≤ 0.5%

**Week 8: Gradual Increase (10% → 25% traffic)**
- [ ] Increase canary weight by 10%
- [ ] Monitor database query performance
- [ ] Check rate limiting accuracy
- [ ] Verify backward compatibility in production

**Week 9: Validation (25% → 50% traffic)**
- [ ] Analyze real-world usage patterns
- [ ] Adjust rate limiting thresholds if needed
- [ ] Test client library updates
- [ ] Publish v2 adoption metrics

**Week 10: Majority (50% → 90% traffic)**
- [ ] Increase to 90% traffic on v2
- [ ] Monitor for anomalies
- [ ] Prepare v1 deprecation message
- [ ] Update internal services to v2

**Week 11: Full Transition (100% traffic)**
- [ ] Switch 100% traffic to v2
- [ ] Keep v1 available for 2 more weeks
- [ ] Monitor and optimize
- [ ] Collect performance metrics

**Week 12: Deprecation (v1 sunset)**
- [ ] Send final deprecation notices
- [ ] Sunset v1 endpoints
- [ ] Archive v1 code to branch
- [ ] Post-mortem and lessons learned

**Success Criteria**:
- ✅ 0 unplanned incidents during rollout
- ✅ 99%+ client compatibility
- ✅ All metrics within SLA

---

## 6. Testing Checklist & Coverage Matrix

### Coverage Matrix

| Component | Unit | Integration | E2E | Target |
|-----------|------|-------------|----|--------|
| Handlers | 95% | 90% | 80% | ≥90% overall |
| Validators | 98% | 85% | - | ≥95% |
| Rate Limiter | 92% | 88% | 75% | ≥90% |
| Error Formatter | 100% | 90% | 70% | ≥95% |
| Pagination | 96% | 92% | 85% | ≥95% |
| Auth Flow | 90% | 95% | 90% | ≥92% |
| Database Layer | 85% | 98% | 80% | ≥90% |

### Pre-Deployment Testing Checklist

```
UNIT TESTS
[ ] All request validators tested
[ ] All response formatters tested
[ ] Pagination edge cases (page 0, limit overflow, etc.)
[ ] Rate limiter reset logic
[ ] Error message generation
[ ] Token validation

INTEGRATION TESTS
[ ] Full auth flow (register → login → access resource)
[ ] Database transactions and rollback
[ ] Rate limiting with real database state
[ ] Pagination with 1000+ records
[ ] Concurrent requests
[ ] All v1 endpoints unchanged

CONTRACT TESTS
[ ] v1 response schema immutable
[ ] v2 response schema stable
[ ] Error format matches contract
[ ] All query parameters validated

REGRESSION TESTS
[ ] Golden baseline comparisons
[ ] User list ordering deterministic
[ ] Pagination offsets correct
[ ] Error codes consistent

E2E TESTS
[ ] Client registration → login → profile access
[ ] Mixed v1/v2 usage
[ ] Rate limiting doesn't break normal workflows
[ ] Error handling across both versions

LOAD TESTS
[ ] 50 concurrent users for 60 seconds
[ ] Rate limiting enforcement under load
[ ] No memory leaks
[ ] Database connection pooling
[ ] Latency p95 < 500ms

SECURITY TESTS
[ ] SQL injection attempts blocked
[ ] XSS in error messages prevented
[ ] No sensitive data in logs
[ ] Authentication bypass attempts fail
[ ] Rate limit bypass attempts fail
```

---

## 7. Rollback & Disaster Recovery

### 7.1 Rollback Procedures

**Immediate Rollback (< 5 minutes)**:

```bash
# If critical issue detected in canary
kubectl rollout undo deployment/user-service
kubectl scale deployment/user-service-v2 --replicas=0
# or, switch ingress back to v1
kubectl patch ingress user-service -p '{"spec":{"rules":[{"http":{"paths":[{"path":"/api/*","backend":{"serviceName":"user-service-v1"}}]}}]}'
```

**Partial Rollback**:

```bash
# If issues only in specific endpoints, roll back canary weight
flagger rollback canary user-service-v2-migration
```

**Database Rollback**:

```sql
-- If migration caused data issues
-- 1. Restore from point-in-time backup
-- 2. Re-apply migrations up to previous version
-- 3. Notify clients of service window
```

### 7.2 Monitoring & Alerting

**Key Metrics to Monitor**:

```yaml
# prometheus/recording-rules.yml
groups:
  - name: api_migration
    rules:
      # Error rates
      - alert: HighErrorRateV2
        expr: |
          rate(http_requests_total{api_version="v2", status=~"5.."}[5m]) > 0.01
        for: 2m
        annotations:
          summary: "v2 API error rate > 1%"

      # Rate limiting accuracy
      - alert: UnexpectedRateLimitResponses
        expr: |
          rate(http_requests_total{api_version="v2", status="429"}[5m]) > 0.001
        for: 2m
        annotations:
          summary: "Unexpected 429 responses from v2"

      # Latency degradation
      - alert: V2LatencyHigherThanV1
        expr: |
          histogram_quantile(0.95, rate(http_request_duration_seconds_bucket{api_version="v2"}[5m]))
          >
          histogram_quantile(0.95, rate(http_request_duration_seconds_bucket{api_version="v1"}[5m])) * 1.2
        for: 5m
        annotations:
          summary: "v2 API 20% slower than v1"

      # Data integrity
      - alert: DataInconsistencyDetected
        expr: |
          rate(data_consistency_errors_total{migration="v1_to_v2"}[5m]) > 0
        for: 1m
        annotations:
          summary: "Data inconsistency between v1 and v2"
```

---

## 8. Documentation & Client Communication

### 8.1 Migration Guide for Clients

**Client Migration Path**:

```markdown
# Upgrading from API v1 to v2

## Step 1: Update your client library (Weeks 1-8)
npm install user-service-sdk@2.0.0

## Step 2: Migrate endpoints (Weeks 4-10)
All endpoints available in both v1 and v2.

### Example: List Users with Pagination
**Before (v1)**:
GET /api/v1/users

**After (v2)**:
GET /api/v2/users?page=1&limit=20

## Step 3: Handle new error format (Weeks 8-12)
v2 errors include `request_id` for debugging:
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Email is invalid",
    "details": {"field": "email"},
    "request_id": "req_abc123"
  }
}

## Timeline
- Weeks 1-8: v1 available, v2 recommended
- Weeks 8-12: v1 in maintenance mode
- Week 12+: v1 endpoints removed
```

### 8.2 API Deprecation Policy

```
Deprecation Schedule:
- Week 7: Announce v1 deprecation (v2 GA)
- Week 10: Add `Deprecation: true` and `Sunset: [date]` headers to v1 responses
- Week 12: Remove v1 endpoints
- After week 12: v1 requests return 410 Gone
```

---

## 9. Success Metrics & KPIs

### Technical Metrics

| Metric | Target | Measurement |
|--------|--------|-------------|
| Unit Test Coverage | ≥90% | C8 coverage report |
| Integration Test Pass Rate | 100% | CI/CD pipeline |
| Backward Compat Tests | 100% | Contract tests |
| E2E Test Pass Rate | 100% | Staging + canary |
| API Latency p95 | <500ms | APM monitoring |
| Error Rate | <0.5% | Error tracking |
| Rate Limit Accuracy | 100% | Metrics validation |

### Migration Metrics

| Metric | Target | Measurement |
|--------|--------|-------------|
| Client Adoption of v2 | 90% by week 12 | API gateway logs |
| Zero v1 Dependency Traffic | By week 13 | Traffic analysis |
| Zero Data Loss | 100% | Data audits |
| Unplanned Incidents | 0 | Incident tracker |

---

## 10. Risk Mitigation

### Identified Risks

| Risk | Probability | Impact | Mitigation |
|------|-------------|--------|-----------|
| Rate limiter causes legitimate user lockout | Medium | High | Load test first, conservative thresholds, whitelist IPs |
| Pagination breaks existing clients | Low | High | Contract tests, golden baselines, staged rollout |
| Data inconsistency between v1/v2 | Low | Critical | Integration tests, post-migration audits, rollback plan |
| Performance degradation in v2 | Medium | Medium | Load testing, latency monitoring, performance profiling |
| Client migration delays | High | Low | Client SDKs provided, clear timeline, support |
| Database migration errors | Low | Critical | Test on replica first, backup before migration, rollback script |

---

## 11. Conclusion

This comprehensive testing and migration plan ensures:

✅ **Robustness**: 90%+ test coverage with multiple validation gates
✅ **Safety**: Backward compatibility validated at every step
✅ **Speed**: Staged rollout with continuous monitoring
✅ **Clarity**: Clear timeline and client communication
✅ **Recovery**: Rollback procedures for any contingency

**Next Steps**:
1. Kick off implementation sprint (Week 1)
2. Establish monitoring dashboards
3. Create feature branch
4. Begin unit test development
5. Schedule stakeholder communication