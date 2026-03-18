# Plan: REST API v1 to v2 Migration with Testing Strategy

## Executive Summary

Migrate a user management service REST API from v1 to v2, introducing pagination, rate limiting, and improved error handling while maintaining backward compatibility for 3 months. This plan prioritizes testing as a first-class safety net, with coverage targets, metamorphic regression gates, and multi-phase validation.

**Timeline**: 12 weeks total
- Weeks 1-3: Development & Testing
- Weeks 4-8: Parallel Operation (v1 + v2)
- Weeks 9-12: v1 Deprecation & v2 Stabilization

**Testing Focus**: 85%+ coverage, regression-free migration, validated against golden baselines

---

## 1. Architecture & Design

### 1.1 Service Structure

```
user-management-service/
├── src/
│   ├── v1/              # Current API (frozen during migration)
│   │   ├── handlers/    # Route handlers
│   │   ├── models/      # Data models
│   │   └── middleware/
│   ├── v2/              # New API implementation
│   │   ├── handlers/    # Enhanced handlers with pagination, rate limiting
│   │   ├── models/      # Extended models
│   │   ├── middleware/  # Pagination, rate limiting, error normalization
│   │   └── validation/
│   ├── shared/          # Common utilities
│   │   ├── database/
│   │   ├── auth/
│   │   ├── errors/      # Unified error classes
│   │   └── pagination/
│   └── compat/          # Backward compatibility layer
├── test/
│   ├── unit/            # Unit tests (90% target)
│   ├── integration/      # Integration tests (70% target)
│   ├── e2e/             # End-to-end tests (v1 & v2 parity)
│   ├── regression/      # Metamorphic + golden baseline tests
│   └── fixtures/        # Test data, mock responses
├── scripts/
│   ├── evaluate-coverage.ts  # Pre-merge coverage gate
│   ├── validate-compat.ts    # Backward compatibility validator
│   └── golden-baseline.ts    # Generate/compare regression tests
└── docs/
    ├── v1-api.md        # Existing (unchanged)
    ├── v2-api.md        # New specification
    └── migration-guide.md
```

### 1.2 Backward Compatibility Strategy

**Parallel API Support**:
- v1 endpoints remain unchanged: `/api/v1/*`
- v2 endpoints coexist: `/api/v2/*`
- Request router determines version based on path prefix
- Shared domain layer ensures data consistency

**Request Routing**:
```typescript
// Express middleware
app.use('/api/v1', v1Router);     // Frozen, fully tested
app.use('/api/v2', v2Router);     // New, extensively tested
app.use('/api', defaultRouter);   // Defaults to v2 after week 8
```

**Database Schema**:
- Single schema supports both versions
- V2 adds optional fields for pagination metadata, rate limit info
- No destructive migrations during transition period

---

## 2. V2 API Specification

### 2.1 Core Endpoints

#### User Registration
```
POST /api/v2/users/register

Request (v2 identical to v1 for backward compat):
{
  "email": "user@example.com",
  "password": "secure_password",
  "full_name": "John Doe"
}

Response (200 Created):
{
  "id": "user_uuid",
  "email": "user@example.com",
  "full_name": "John Doe",
  "created_at": "2026-03-18T10:30:00Z",
  "status": "active"
}
```

#### Authentication
```
POST /api/v2/auth/login

Request (v2 identical to v1):
{
  "email": "user@example.com",
  "password": "secure_password"
}

Response (200 OK):
{
  "access_token": "jwt_token",
  "refresh_token": "refresh_token",
  "expires_in": 3600,
  "token_type": "Bearer"
}
```

#### Profile Management (NEW: Pagination Support)
```
GET /api/v2/users?page=1&limit=20&sort=created_at:desc

Response (200 OK):
{
  "data": [
    {
      "id": "user_uuid",
      "email": "user@example.com",
      "full_name": "John Doe",
      "created_at": "2026-03-18T10:30:00Z"
    }
  ],
  "pagination": {
    "page": 1,
    "limit": 20,
    "total_count": 150,
    "total_pages": 8,
    "has_next": true,
    "has_prev": false
  }
}

GET /api/v2/users/{id}
Response (200 OK):
{
  "id": "user_uuid",
  "email": "user@example.com",
  "full_name": "John Doe",
  "profile": {
    "bio": "Bio text",
    "avatar_url": "https://...",
    "preferences": { ... }
  },
  "created_at": "2026-03-18T10:30:00Z",
  "updated_at": "2026-03-18T11:00:00Z"
}

PATCH /api/v2/users/{id}
Request:
{
  "full_name": "Jane Doe",
  "profile": {
    "bio": "Updated bio"
  }
}

Response (200 OK): [updated user object]

DELETE /api/v2/users/{id}
Response (204 No Content)
```

### 2.2 Rate Limiting (NEW)

**Per-User Rate Limits**:
- Authentication endpoints: 5 req/min per IP
- User registration: 10 req/hour per IP (spam prevention)
- Profile endpoints: 100 req/hour per user
- Admin endpoints: 500 req/hour per user

**Response Headers**:
```
X-RateLimit-Limit: 100
X-RateLimit-Remaining: 87
X-RateLimit-Reset: 1711014600
```

**429 Response on Limit Exceeded**:
```json
{
  "error": {
    "code": "RATE_LIMIT_EXCEEDED",
    "message": "Too many requests. Please try again in 47 seconds.",
    "retry_after": 47
  }
}
```

### 2.3 Improved Error Responses (NEW)

**Unified Error Format**:
```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "One or more validation errors occurred",
    "details": [
      {
        "field": "email",
        "code": "INVALID_EMAIL",
        "message": "Email format is invalid"
      }
    ],
    "request_id": "req_1711014600_abc123"
  }
}
```

**Error Code Taxonomy**:
- `VALIDATION_ERROR` (400)
- `UNAUTHORIZED` (401)
- `FORBIDDEN` (403)
- `NOT_FOUND` (404)
- `CONFLICT` (409) — e.g., duplicate email
- `RATE_LIMIT_EXCEEDED` (429)
- `INTERNAL_SERVER_ERROR` (500)
- `SERVICE_UNAVAILABLE` (503)

---

## 3. Testing Strategy

### 3.1 Test Pyramid Architecture

```
                    /\
                   /  \
                  / E2E \         3-5 critical user journeys
                 /--------\
                /          \
               / Integration \  25-40 integration tests
              /----------------\
             /                  \
            /   Unit Tests       \  150-200 unit tests
           /________________________\
```

**Target Coverage Metrics**:
- **Unit Tests**: 90% line coverage
- **Integration Tests**: 70% API endpoint coverage
- **E2E Tests**: 100% of critical user paths
- **Overall**: 82%+ combined coverage

### 3.2 Unit Testing Strategy

**Scope**: Individual functions, utilities, validators, error handling

**Key Test Categories**:

1. **Pagination Logic** (12 tests)
   - Valid page/limit combinations
   - Boundary conditions (page=0, negative limit)
   - Empty result sets
   - Cursor-based vs offset pagination
   - Sorting validation
   - Total count calculation

2. **Rate Limiting** (15 tests)
   - Token bucket algorithm correctness
   - Per-user limits enforcement
   - Per-IP limits for auth endpoints
   - Window reset timing
   - Concurrent request handling
   - Redis state consistency

3. **Error Handling** (18 tests)
   - Error code mapping (v1 errors → v2 codes)
   - Validation error aggregation
   - Request ID generation
   - Error response serialization
   - HTTP status code mapping

4. **Authentication & Authorization** (20 tests)
   - JWT token generation/validation
   - Refresh token logic
   - Token expiration
   - Invalid credentials
   - Missing auth headers
   - Malformed tokens
   - Multi-factor auth (if applicable)

5. **Database Queries** (25 tests)
   - User registration (unique email constraint)
   - Profile retrieval with pagination
   - Update operations
   - Delete operations (soft delete if applicable)
   - Transaction handling
   - Query performance (N+1 detection)

6. **Input Validation** (20 tests)
   - Email format validation
   - Password strength requirements
   - Name length limits
   - Special character handling
   - SQL injection prevention
   - XSS prevention (if applicable)

**Example Test Suite** (TypeScript + Vitest):
```typescript
// test/unit/pagination.test.ts
import { describe, it, expect } from 'vitest';
import { PaginationService } from '../../src/v2/pagination';

describe('PaginationService', () => {
  describe('calculateOffset', () => {
    it('should calculate correct offset for valid page/limit', () => {
      expect(PaginationService.calculateOffset(2, 20)).toBe(20);
      expect(PaginationService.calculateOffset(5, 50)).toBe(200);
    });

    it('should throw on invalid page number', () => {
      expect(() => PaginationService.calculateOffset(0, 20)).toThrow();
      expect(() => PaginationService.calculateOffset(-1, 20)).toThrow();
    });

    it('should throw on invalid limit', () => {
      expect(() => PaginationService.calculateOffset(1, 0)).toThrow();
      expect(() => PaginationService.calculateOffset(1, 10001)).toThrow();
    });
  });

  describe('buildPaginationMetadata', () => {
    it('should include has_next and has_prev', () => {
      const meta = PaginationService.buildPaginationMetadata({
        page: 1,
        limit: 20,
        totalCount: 150
      });

      expect(meta).toEqual({
        page: 1,
        limit: 20,
        total_count: 150,
        total_pages: 8,
        has_next: true,
        has_prev: false
      });
    });
  });
});

// test/unit/rate-limiter.test.ts
describe('RateLimiter', () => {
  it('should allow requests within limit', async () => {
    const limiter = new RateLimiter({ limit: 10, window: 60 });
    const userId = 'user_123';

    for (let i = 0; i < 10; i++) {
      const allowed = await limiter.isAllowed(userId);
      expect(allowed).toBe(true);
    }
  });

  it('should reject request exceeding limit', async () => {
    const limiter = new RateLimiter({ limit: 5, window: 60 });
    const userId = 'user_456';

    for (let i = 0; i < 5; i++) {
      await limiter.isAllowed(userId);
    }

    const rejected = await limiter.isAllowed(userId);
    expect(rejected).toBe(false);
  });

  it('should reset limits after window expires', async () => {
    const limiter = new RateLimiter({ limit: 2, window: 1 });
    const userId = 'user_789';

    await limiter.isAllowed(userId);
    await limiter.isAllowed(userId);
    expect(await limiter.isAllowed(userId)).toBe(false);

    // Wait for window reset
    await new Promise(r => setTimeout(r, 1100));
    expect(await limiter.isAllowed(userId)).toBe(true);
  });
});

// test/unit/error-mapping.test.ts
describe('ErrorMapper', () => {
  it('should map database constraint errors to CONFLICT', () => {
    const dbError = new DatabaseError('Unique constraint violation on email');
    const v2Error = ErrorMapper.mapError(dbError);

    expect(v2Error.code).toBe('CONFLICT');
    expect(v2Error.statusCode).toBe(409);
  });

  it('should map validation errors with details', () => {
    const validationErrors = [
      { field: 'email', message: 'Invalid email format' },
      { field: 'password', message: 'Too short' }
    ];
    const v2Error = ErrorMapper.fromValidationErrors(validationErrors);

    expect(v2Error.code).toBe('VALIDATION_ERROR');
    expect(v2Error.details).toHaveLength(2);
  });
});
```

### 3.3 Integration Testing Strategy

**Scope**: API endpoints, middleware chains, database interactions, external service calls

**Key Test Scenarios** (40 tests total):

1. **Authentication Flow** (8 tests)
   - Successful registration
   - Duplicate email rejection
   - Successful login
   - Invalid credentials
   - Token refresh
   - Expired token handling
   - Concurrent logins (session management)
   - Logout invalidation

2. **User Management Endpoints** (12 tests)
   - GET /api/v2/users (with pagination)
   - GET /api/v2/users/{id}
   - PATCH /api/v2/users/{id}
   - DELETE /api/v2/users/{id}
   - Profile field validation
   - Permission checks (own profile vs admin)
   - 404 handling for missing users
   - Concurrent updates (conflict resolution)

3. **Pagination Integration** (8 tests)
   - List endpoint with page/limit params
   - Default pagination values
   - Cursor-based pagination (if implemented)
   - Sorting combinations
   - Empty result pagination
   - Large result set handling
   - Invalid sort field rejection
   - Pagination with filters

4. **Rate Limiting Integration** (6 tests)
   - Auth endpoint rate limiting (per IP)
   - User endpoint rate limiting (per user)
   - Rate limit headers present
   - 429 response format
   - Rate limit reset behavior
   - Concurrent request handling

5. **Error Response Integration** (6 tests)
   - Validation error response format
   - Multiple validation errors in single response
   - Request ID inclusion
   - Error code consistency
   - Stack trace absence in production responses
   - Client error vs server error distinction

**Example Integration Test**:
```typescript
// test/integration/auth.test.ts
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { app } from '../../src/app';
import { db } from '../../src/shared/database';

describe('POST /api/v2/auth/login', () => {
  beforeAll(async () => {
    await db.migrations.up();
  });

  afterAll(async () => {
    await db.migrations.down();
  });

  it('should return access token and refresh token on successful login', async () => {
    // Setup: Create user
    const registerRes = await request(app)
      .post('/api/v2/users/register')
      .send({
        email: 'test@example.com',
        password: 'SecurePass123!',
        full_name: 'Test User'
      });

    expect(registerRes.status).toBe(201);

    // Test: Login
    const loginRes = await request(app)
      .post('/api/v2/auth/login')
      .send({
        email: 'test@example.com',
        password: 'SecurePass123!'
      });

    expect(loginRes.status).toBe(200);
    expect(loginRes.body).toHaveProperty('access_token');
    expect(loginRes.body).toHaveProperty('refresh_token');
    expect(loginRes.body.token_type).toBe('Bearer');
    expect(loginRes.body.expires_in).toBeGreaterThan(0);
  });

  it('should reject invalid credentials', async () => {
    const res = await request(app)
      .post('/api/v2/auth/login')
      .send({
        email: 'nonexistent@example.com',
        password: 'WrongPassword'
      });

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHORIZED');
  });

  it('should enforce rate limiting on auth endpoints', async () => {
    const email = 'ratelimit@example.com';

    // Make 6 login attempts (limit is 5/min)
    for (let i = 0; i < 6; i++) {
      const res = await request(app)
        .post('/api/v2/auth/login')
        .send({
          email,
          password: 'wrong'
        });

      if (i < 5) {
        expect(res.status).toBe(401); // Invalid credentials
      } else {
        expect(res.status).toBe(429); // Rate limited
        expect(res.body.error.code).toBe('RATE_LIMIT_EXCEEDED');
      }
    }
  });
});

// test/integration/pagination.test.ts
describe('GET /api/v2/users (Pagination)', () => {
  it('should return paginated results with metadata', async () => {
    // Create 50 test users
    for (let i = 0; i < 50; i++) {
      await request(app)
        .post('/api/v2/users/register')
        .send({
          email: `user${i}@example.com`,
          password: 'Pass123!',
          full_name: `User ${i}`
        });
    }

    const res = await request(app)
      .get('/api/v2/users?page=1&limit=20&sort=created_at:desc')
      .set('Authorization', `Bearer ${adminToken}`);

    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(20);
    expect(res.body.pagination).toEqual({
      page: 1,
      limit: 20,
      total_count: 50,
      total_pages: 3,
      has_next: true,
      has_prev: false
    });
  });
});
```

### 3.4 End-to-End (E2E) Testing Strategy

**Scope**: Complete user journeys, cross-cutting concerns, real API calls

**Critical User Paths** (5 tests):

1. **New User Onboarding**
   - Register account
   - Verify email (if applicable)
   - Complete profile
   - Validate data in GET endpoint with pagination

2. **Authentication & Session Management**
   - Login with credentials
   - Access protected endpoints with token
   - Refresh token when expired
   - Logout (token invalidation)

3. **Profile Management**
   - Retrieve own profile
   - Update profile fields
   - Upload avatar (if applicable)
   - Verify updates reflected in list endpoints

4. **List & Pagination**
   - Retrieve user list with default pagination
   - Navigate through pages
   - Filter results
   - Verify sorting

5. **Error Handling**
   - Trigger validation error (comprehensive response)
   - Hit rate limit (proper 429 response)
   - Access denied (proper 403 response)
   - Not found (proper 404 response)

**Example E2E Test**:
```typescript
// test/e2e/user-onboarding.test.ts
describe('E2E: New User Onboarding', () => {
  it('should complete full onboarding flow', async () => {
    const email = 'onboarding@example.com';
    const password = 'OnboardPass123!';

    // Step 1: Register
    const registerRes = await request(app)
      .post('/api/v2/users/register')
      .send({
        email,
        password,
        full_name: 'Onboarding User'
      });

    expect(registerRes.status).toBe(201);
    const userId = registerRes.body.id;

    // Step 2: Login
    const loginRes = await request(app)
      .post('/api/v2/auth/login')
      .send({ email, password });

    expect(loginRes.status).toBe(200);
    const { access_token } = loginRes.body;

    // Step 3: Update Profile
    const updateRes = await request(app)
      .patch(`/api/v2/users/${userId}`)
      .set('Authorization', `Bearer ${access_token}`)
      .send({
        profile: {
          bio: 'New user bio',
          preferences: {
            notifications: true
          }
        }
      });

    expect(updateRes.status).toBe(200);
    expect(updateRes.body.profile.bio).toBe('New user bio');

    // Step 4: Verify in List
    const listRes = await request(app)
      .get(`/api/v2/users?page=1&limit=20`)
      .set('Authorization', `Bearer ${access_token}`);

    expect(listRes.status).toBe(200);
    const user = listRes.body.data.find(u => u.id === userId);
    expect(user).toBeDefined();
  });
});
```

### 3.5 Regression Testing Strategy

**Metamorphic Testing**:
- V1 and V2 must return functionally equivalent results for overlapping operations
- V2 extends v1 but must not break existing behavior

**Golden Baseline Tests**:

```typescript
// test/regression/golden-baseline.ts
import { generateGoldenBaseline, compareBaselines } from '../fixtures/golden';

describe('Regression: API Parity', () => {
  it('should maintain v1/v2 parity for user registration', async () => {
    const testCases = [
      { email: 'user1@example.com', password: 'Pass123!', full_name: 'User One' },
      { email: 'user2@example.com', password: 'P@ssw0rd!', full_name: 'User Two' }
    ];

    const baseline = await generateGoldenBaseline('registration', testCases);
    const current = await executeRegistrationTests(testCases);

    const diff = compareBaselines(baseline, current, {
      ignoreFields: ['created_at', 'updated_at'], // Timestamps vary
      ignoreNewFields: ['request_id'] // V2 adds request_id
    });

    expect(diff.breaking).toHaveLength(0); // No breaking changes
    expect(diff.warnings).toHaveLength(0); // No semantic changes
  });

  it('should maintain user authentication parity', async () => {
    // V1 returns: { access_token, token_type, expires_in }
    // V2 adds: { refresh_token, ... }
    // Must maintain backward compatibility

    const baseline = await generateGoldenBaseline('auth', [
      { email: 'auth@example.com', password: 'Pass123!' }
    ]);

    const current = await executeAuthTests([
      { email: 'auth@example.com', password: 'Pass123!' }
    ]);

    const diff = compareBaselines(baseline, current, {
      ignoreNewFields: ['refresh_token'] // OK to add in v2
    });

    expect(diff.breaking).toHaveLength(0);
  });
});
```

**Baseline Fixtures**:
```yaml
# test/fixtures/golden/registration-baseline.yaml
registration:
  - case: "valid_registration"
    request:
      email: "user1@example.com"
      password: "Pass123!"
      full_name: "User One"
    expected_response:
      status: 201
      body:
        id: "user_uuid"
        email: "user1@example.com"
        full_name: "User One"
        status: "active"
      headers:
        content-type: "application/json"
        x-request-id: "present" # Just check it exists

  - case: "duplicate_email"
    request:
      email: "duplicate@example.com"
      password: "Pass123!"
      full_name: "Duplicate"
    expected_response:
      status: 409
      body:
        error:
          code: "CONFLICT"
          message: "contains_email"

auth:
  - case: "successful_login"
    request:
      email: "user1@example.com"
      password: "Pass123!"
    expected_response:
      status: 200
      body:
        access_token: "jwt_token"
        token_type: "Bearer"
        expires_in: "number"
      headers:
        x-ratelimit-limit: "5"
```

### 3.6 Pre-Merge Validation Gates

**Gate 1: Coverage Gate** (MUST PASS)
```typescript
// scripts/evaluate-coverage.ts
import * as fs from 'fs';
import { execSync } from 'child_process';

interface CoverageTarget {
  unit: { line: 90, branch: 85, function: 90 };
  integration: { line: 70, branch: 60, function: 75 };
  overall: { line: 82, branch: 75, function: 85 };
}

async function evaluateCoverage(): Promise<boolean> {
  const targets: CoverageTarget = {
    unit: { line: 90, branch: 85, function: 90 },
    integration: { line: 70, branch: 60, function: 75 },
    overall: { line: 82, branch: 75, function: 85 }
  };

  // Run coverage
  const output = execSync('vitest run --coverage', { encoding: 'utf-8' });
  const coverage = JSON.parse(fs.readFileSync('coverage/coverage-final.json', 'utf-8'));

  let passed = true;
  for (const [suite, target] of Object.entries(targets)) {
    const actual = coverage[suite];
    console.log(`\n${suite} Coverage:`);

    for (const [metric, required] of Object.entries(target)) {
      const actualValue = actual[metric];
      const status = actualValue >= required ? '✓' : '✗';
      console.log(`  ${metric}: ${actualValue}% (required: ${required}%) ${status}`);

      if (actualValue < required) {
        passed = false;
      }
    }
  }

  return passed;
}

// Usage in CI
if (!(await evaluateCoverage())) {
  process.exit(1);
}
```

**Gate 2: Regression Gate** (MUST PASS)
```typescript
// scripts/validate-compat.ts
async function validateBackwardCompat(): Promise<boolean> {
  console.log('Running backward compatibility tests...\n');

  const baselines = await loadGoldenBaselines();
  const tests = [
    validateRegistrationParity(baselines),
    validateAuthParity(baselines),
    validateProfileParity(baselines),
    validateErrorCodeMapping(baselines)
  ];

  const results = await Promise.all(tests);

  let passed = true;
  for (const result of results) {
    if (result.breaking.length > 0) {
      console.error(`✗ BREAKING CHANGES DETECTED:`);
      result.breaking.forEach(bc => console.error(`  - ${bc}`));
      passed = false;
    } else {
      console.log(`✓ ${result.testName}: No breaking changes`);
    }
  }

  return passed;
}

if (!(await validateBackwardCompat())) {
  console.error('\nBackward compatibility validation FAILED');
  process.exit(1);
}
```

**Gate 3: Performance Gate** (MUST PASS)
```typescript
// test/performance/baseline.test.ts
describe('Performance Gates', () => {
  it('should register user in < 200ms (p95)', async () => {
    const times: number[] = [];

    for (let i = 0; i < 100; i++) {
      const start = Date.now();
      await registerUser({ ... });
      times.push(Date.now() - start);
    }

    const p95 = percentile(times, 0.95);
    expect(p95).toBeLessThan(200);
  });

  it('should paginate 10k records in < 100ms', async () => {
    await createUsers(10000);

    const start = Date.now();
    const res = await request(app)
      .get('/api/v2/users?page=1&limit=100');
    const elapsed = Date.now() - start;

    expect(elapsed).toBeLessThan(100);
  });

  it('should rate limit check in < 5ms (Redis)', async () => {
    const times: number[] = [];

    for (let i = 0; i < 1000; i++) {
      const start = Date.now();
      await rateLimiter.isAllowed('user_123');
      times.push(Date.now() - start);
    }

    const p95 = percentile(times, 0.95);
    expect(p95).toBeLessThan(5);
  });
});
```

**Gate 4: Mutation Testing Gate** (SHOULD PASS)
```typescript
// Detect test quality via stryker mutations
// Ensures tests actually catch bugs, not just coverage
{
  "stryker": {
    "testFramework": "vitest",
    "mutator": "typescript",
    "checkers": ["typescript"],
    "reporters": ["html", "json"],
    "thresholds": {
      "high": 80,
      "medium": 70
    }
  }
}
```

---

## 4. Migration Timeline

### Phase 1: Development (Weeks 1-3)

**Week 1: Foundation**
- [ ] Set up v2 directory structure
- [ ] Implement pagination service (offset & cursor support)
- [ ] Implement rate limiting (Redis backing)
- [ ] Implement unified error mapper
- [ ] 35 unit tests written and passing

**Week 2: V2 API Implementation**
- [ ] Implement v2 handlers (registration, auth, profile)
- [ ] Add middleware chain (auth, rate limit, error handler)
- [ ] Implement validation layer
- [ ] 25 integration tests written and passing
- [ ] Unit tests reach 85%+ coverage

**Week 3: Testing & Hardening**
- [ ] Add E2E tests for critical paths
- [ ] Generate golden baselines
- [ ] Backward compatibility validation
- [ ] Performance testing & tuning
- [ ] Security audit (OWASP Top 10)
- [ ] All tests passing, gates green

**Deliverables**:
- V2 API fully implemented
- Test coverage: 82%+ (unit + integration + E2E)
- Golden baselines established
- Documentation: v2-api.md, migration-guide.md

### Phase 2: Parallel Operation (Weeks 4-8)

**Weeks 4-5: Pilot Rollout**
- [ ] Deploy v2 to staging (full test harness)
- [ ] Enable v2 for 10% of new users (canary)
- [ ] Monitor error rates, performance, logs
- [ ] Collect user feedback
- [ ] Fix any issues found in production

**Weeks 6-7: Gradual Rollout**
- [ ] Increase v2 traffic to 50% of new users
- [ ] Enable v2 for existing users (opt-in)
- [ ] Monitor API parity metrics
- [ ] Run continuous regression tests
- [ ] Update migration documentation

**Week 8: Full Rollout**
- [ ] 100% of traffic to v2
- [ ] V1 still operational (fallback)
- [ ] Default router switched to v2
- [ ] Deprecation notice sent to clients

**Monitoring During Phase 2**:
```typescript
// src/shared/metrics.ts
export interface MigrationMetrics {
  v1_requests_total: number;
  v2_requests_total: number;
  v1_error_rate: number;     // %
  v2_error_rate: number;     // %
  v1_p95_latency_ms: number;
  v2_p95_latency_ms: number;
  parity_violations: number;  // Cases where v1 ≠ v2
  rate_limit_hits: number;
  pagination_errors: number;
}

// Dashboards:
// - Grafana: V1 vs V2 error rates, latencies
// - DataDog: Request volume, error trends
// - Custom: API parity metrics (daily report)
```

### Phase 3: Deprecation (Weeks 9-12)

**Week 9-10: Deprecation Period Begins**
- [ ] Send formal deprecation notice to clients
- [ ] Respond with `Deprecation: true` header on v1 requests
- [ ] Monitor v1 usage (should decline)
- [ ] Fix any remaining issues in v2
- [ ] Update SDKs to use v2 by default

**Week 11-12: Sunset Preparation**
- [ ] Finalize v1 shutdown date (post week 12)
- [ ] Send final reminder to slow migrators
- [ ] Prepare v1 to v2 coercion (optional)
- [ ] Conduct post-mortem
- [ ] Archive v1 code (git tag)

---

## 5. Rollout & Validation Gates

### 5.1 Pre-Canary Validation

**Checklist Before 10% Canary**:
- [ ] Unit test coverage ≥ 90%
- [ ] Integration test coverage ≥ 70%
- [ ] All E2E tests passing
- [ ] Performance benchmarks pass
- [ ] Golden baseline regression tests pass
- [ ] Mutation testing score ≥ 75%
- [ ] Security scan clean (no critical vulns)
- [ ] Load test: 1000 req/s sustained
- [ ] Chaos test: random API errors, latencies
- [ ] Backward compatibility verified (golden baselines)
- [ ] Documentation complete & reviewed

### 5.2 Canary Metrics (10% → 50%)

**Required Green Metrics**:
- V2 error rate ≤ 0.5% (v1 baseline: 0.3%)
- V2 p95 latency ≤ v1 + 10%
- No parity violations (regression tests)
- Rate limit accuracy ≥ 99.5%
- Pagination accuracy ≥ 99.9%

**Red Flags (Rollback Triggers)**:
- V2 error rate > 2%
- V2 p95 latency > v1 × 1.5
- >5 parity violations in 1 hour
- Rate limiter false positives >1%
- Database query errors > 10/min

### 5.3 Full Rollout Validation

**Final Checklist Before 100%**:
- [ ] 7 days of ≤0.3% error rate at 50% traffic
- [ ] Zero critical issues found
- [ ] Performance stable & predictable
- [ ] All golden baseline tests passing
- [ ] Customer feedback positive
- [ ] Rollback procedure tested & documented
- [ ] On-call runbook prepared

---

## 6. Monitoring & Metrics

### 6.1 Key Performance Indicators (KPIs)

```yaml
kpis:
  error_rate:
    v1: 0.3%      # Baseline
    v2_target: 0.5%
    alert: 2%

  latency:
    v1_p95: 150ms
    v2_target: 165ms (150 + 10%)
    alert: 225ms

  pagination:
    accuracy: 99.9%  # Correct page bounds
    edge_case_pass_rate: 100%

  rate_limiting:
    accuracy: 99.5%  # Correct token consumption
    false_positive_rate: <0.1%

  backward_compatibility:
    parity_violations_per_hour: <5
    regression_tests_passing: 100%
```

### 6.2 Logging & Tracing

**Request Tracing**:
```typescript
// Add request ID to all v2 responses
middleware.requestId = (req, res, next) => {
  const requestId = `req_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  res.setHeader('X-Request-Id', requestId);
  res.locals.requestId = requestId;
  next();
};

// Log in structured format (JSON)
logger.info('user_registered', {
  request_id: res.locals.requestId,
  user_id: user.id,
  email: user.email,
  api_version: 'v2',
  duration_ms: Date.now() - startTime,
  status: 201
});
```

**Log Aggregation**:
- ELK Stack or DataDog for centralized logs
- Alerts on v2 error rates exceeding thresholds
- Daily reports: v1 vs v2 comparison

---

## 7. Risk Management

### 7.1 Identified Risks

| Risk | Impact | Probability | Mitigation |
|------|--------|-------------|-----------|
| V1/V2 parity violations in production | High | Medium | Golden baseline regression tests, staged rollout |
| Rate limiter Redis failure | High | Low | Fallback: local in-memory state, graceful degradation |
| Pagination off-by-one errors | Medium | Medium | Extensive unit + mutation tests, golden baselines |
| Backward incompatible error format | High | Low | Separate error mapper, comprehensive schema tests |
| Performance regression under load | High | Medium | Load testing gates, performance benchmarks |
| Database migration issues | High | Low | Schema-agnostic approach, blue-green DB setup |
| Client library incompatibility | Medium | Medium | SDK pre-release, early adopter program |

### 7.2 Contingency Plans

**Scenario 1: V2 Error Rate > 2%**
1. Immediately roll back 100% traffic to v1
2. Investigate logs for root cause
3. Fix issues with regression test validation
4. Re-deploy after gates pass

**Scenario 2: Parity Violation Detected**
1. Block v2 traffic (maintenance mode)
2. Run golden baseline diff to identify cause
3. Update test fixtures if expected change
4. Deploy fix with regression test validation
5. Resume rollout

**Scenario 3: Rate Limiter Redis Offline**
1. Fall back to in-memory token bucket
2. Alert engineering team
3. Monitor memory usage (may exhaust on very high traffic)
4. Restore Redis from backup
5. Reset in-memory state after Redis recovery

---

## 8. Testing Artifacts & Deliverables

### 8.1 Test Output Structure

```
test-results/
├── coverage/
│   ├── coverage-summary.json       # Overall: 82.5% line coverage
│   ├── unit/                       # 90.2% line coverage
│   │   ├── pagination.json
│   │   ├── rate-limiting.json
│   │   └── ...
│   ├── integration/                # 71.3% line coverage
│   │   ├── auth.json
│   │   ├── user-endpoints.json
│   │   └── ...
│   └── lcov-report/                # HTML coverage report
│       └── index.html
│
├── regression/
│   ├── golden-baseline.yaml        # Master reference
│   ├── current-run.yaml            # Latest test run
│   └── diff-report.md              # Detailed comparison
│
├── performance/
│   ├── benchmark-results.json      # p50, p95, p99 latencies
│   ├── load-test-report.html       # 1000 req/s sustained test
│   └── memory-usage.csv            # Peak memory, trends
│
├── mutation/
│   ├── mutation-report.html        # Stryker results
│   └── mutation-score.txt          # Score: 78%
│
└── e2e/
    ├── e2e-results.json            # 5 critical paths: all pass
    └── screenshot-artifacts/       # (if UI involved)
```

### 8.2 CI/CD Integration

```yaml
# .github/workflows/test.yml
name: Test & Validation Gates

on: [push, pull_request]

jobs:
  unit-tests:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v3
      - run: npm ci
      - run: npm run test:unit
      - run: npm run test:unit:coverage
      - uses: codecov/codecov-action@v3
        with:
          fail_ci_if_error: true
          thresholds: '{"v2": {"line": 90, "branch": 85}}'

  integration-tests:
    runs-on: ubuntu-latest
    services:
      postgres:
        image: postgres:15
      redis:
        image: redis:7
    steps:
      - uses: actions/checkout@v3
      - run: npm ci
      - run: npm run test:integration
      - run: npm run test:regression:golden-baseline

  performance-tests:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v3
      - run: npm ci
      - run: npm run test:performance
      - run: npm run test:load # 1000 req/s
      - uses: actions/upload-artifact@v3
        with:
          name: perf-report
          path: test-results/performance/

  validation-gates:
    needs: [unit-tests, integration-tests, performance-tests]
    runs-on: ubuntu-latest
    steps:
      - run: npm run evaluate:coverage
      - run: npm run validate:compat
      - run: npm run validate:performance
```

---

## 9. Documentation Requirements

### 9.1 User-Facing Docs

**v2-api.md**:
- Complete API reference
- Endpoint definitions
- Request/response examples
- Error code reference
- Rate limiting guide
- Pagination guide
- Migration examples (v1 → v2 code changes)

**migration-guide.md**:
- Why migrate (new features: pagination, rate limits, better errors)
- Timeline: 3-month transition period
- How to: activate v2 endpoint
- Troubleshooting: common issues
- FAQs
- Support contact

### 9.2 Internal Docs

**test-strategy.md**:
- Architecture & test pyramid
- Coverage targets & gates
- Test suite organization
- Running tests locally
- CI/CD flow

**rollout-guide.md**:
- Staged rollout: canary, gradual, full
- Monitoring checklist
- Rollback procedures
- On-call runbook
- Incident response

---

## 10. Success Criteria

### 10.1 Development Phase Success

- [ ] 82%+ combined test coverage (unit + integration + E2E)
- [ ] 100% of E2E critical paths passing
- [ ] Golden baselines established & validated
- [ ] Zero code quality violations (ESLint, TypeScript)
- [ ] All validation gates passing (coverage, perf, compat, mutation)

### 10.2 Rollout Phase Success

- [ ] 10% canary: <0.5% error rate, no regressions
- [ ] 50% traffic: stable for 7 days, parity tests passing
- [ ] 100% traffic: fully deployed, v1 still available
- [ ] Zero customer-impacting incidents
- [ ] Positive customer feedback from early adopters

### 10.3 Migration Phase Success

- [ ] >80% of users migrated to v2 by week 8
- [ ] <10% remaining v1 traffic by week 12
- [ ] Zero parity violations in production
- [ ] Performance: v2 ≤ v1 + 10% latency
- [ ] Rate limiter accuracy ≥ 99.5%
- [ ] Zero security incidents
- [ ] All regression tests passing

### 10.4 Post-Migration Success

- [ ] V1 sunset scheduled and communicated
- [ ] V2 fully stabilized (SLA: 99.9% uptime)
- [ ] Customer satisfaction: >4.5/5
- [ ] Technical debt cleared
- [ ] Operational runbooks updated
- [ ] Team trained on v2 monitoring/debugging

---

## Appendix: Test File Structure

```
test/
├── unit/                          # 150-200 tests, 90% coverage target
│   ├── pagination.test.ts         # 12 tests
│   ├── rate-limiter.test.ts       # 15 tests
│   ├── error-mapper.test.ts       # 18 tests
│   ├── auth.test.ts               # 20 tests
│   ├── database.test.ts           # 25 tests
│   └── validation.test.ts         # 20 tests
│
├── integration/                   # 35-40 tests, 70% coverage target
│   ├── auth-flow.test.ts          # 8 tests
│   ├── user-endpoints.test.ts     # 12 tests
│   ├── pagination.test.ts         # 8 tests
│   ├── rate-limiting.test.ts      # 6 tests
│   └── error-responses.test.ts    # 6 tests
│
├── e2e/                           # 5 critical paths
│   ├── user-onboarding.test.ts
│   ├── auth-session.test.ts
│   ├── profile-management.test.ts
│   ├── list-pagination.test.ts
│   └── error-scenarios.test.ts
│
├── regression/                    # Backward compatibility
│   ├── golden-baseline.test.ts
│   └── parity-validation.test.ts
│
├── performance/                   # Load & perf tests
│   ├── latency.test.ts            # p50, p95, p99
│   ├── load.test.ts               # 1000 req/s
│   └── memory.test.ts
│
├── mutation/                      # Test quality
│   └── stryker.config.ts
│
├── fixtures/
│   ├── golden/
│   │   ├── registration-baseline.yaml
│   │   ├── auth-baseline.yaml
│   │   └── ...
│   ├── mocks/
│   │   ├── user-data.ts
│   │   └── responses.ts
│   └── db-seeds.sql
│
└── setup.ts                       # Vitest global setup
```

---

## Summary

This 12-week plan provides a comprehensive, test-driven approach to migrating a user management API from v1 to v2. Key strengths:

1. **Testing-First**: 82%+ coverage, golden baseline regression tests, multi-phase validation gates
2. **Safety**: Staged rollout (10% → 50% → 100%), canary metrics, rollback procedures
3. **Backward Compatibility**: Parallel API support, golden baseline parity validation, 3-month transition
4. **Quality**: Mutation testing, performance gates, security audit
5. **Observability**: Request tracing, structured logging, real-time dashboards

The plan prioritizes regression testing and validation gates to ensure zero customer impact during migration, while new features (pagination, rate limiting, error handling) provide clear value to API consumers.
