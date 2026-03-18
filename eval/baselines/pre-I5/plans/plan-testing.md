# Plan: REST API Migration v1→v2 with Comprehensive Testing & Validation Gates

## Executive Summary

Migrate user management service from REST API v1 to v2 over 3 months, introducing pagination, rate limiting, and improved error responses. Focus on test coverage, validation gates, and zero-downtime backward compatibility. Shift-left testing ensures regressions are caught early; validation gates prevent broken changes from reaching production.

---

## 1. Current State Analysis (v1 API)

### Existing Endpoints
- `POST /api/v1/auth/register` — User registration
- `POST /api/v1/auth/login` — Authentication (returns JWT)
- `GET /api/v1/users/:id` — Fetch user profile
- `PUT /api/v1/users/:id` — Update profile
- `GET /api/v1/users` — List all users (unbounded)
- `DELETE /api/v1/users/:id` — Soft delete user

### Known Limitations
- No pagination on list endpoints (memory/performance risk at scale)
- No rate limiting (vulnerable to DoS, brute force)
- Generic HTTP error codes (no structured error details)
- Inconsistent error response format
- No API versioning in response headers
- No deprecation warnings

### Traffic Assumptions
- ~10M users in system
- Peak: 50k requests/min
- 80% read, 20% write
- Mobile + web clients

---

## 2. v2 API Design

### New Endpoints (Parallel to v1)
```
POST   /api/v2/auth/register
POST   /api/v2/auth/login
GET    /api/v2/users                    [NEW: pagination]
GET    /api/v2/users/:id
PUT    /api/v2/users/:id
DELETE /api/v2/users/:id
POST   /api/v2/auth/refresh-token       [NEW: token management]
```

### Core v2 Features

#### 2.1 Pagination
- Query params: `?page=1&limit=50` (default limit: 20, max: 100)
- Response envelope:
  ```json
  {
    "data": [...],
    "pagination": {
      "page": 1,
      "limit": 50,
      "total": 150000,
      "hasMore": true,
      "nextPage": 2,
      "totalPages": 3000
    }
  }
  ```
- Cursor-based pagination (optional fallback for large datasets)

#### 2.2 Rate Limiting
- **Strategy**: Token bucket per client (IP + API key)
  - Authenticated: 1000 req/hr, 100 req/min
  - Unauthenticated: 100 req/hr, 10 req/min
- **Headers**:
  ```
  X-RateLimit-Limit: 1000
  X-RateLimit-Remaining: 999
  X-RateLimit-Reset: 1234567890
  X-RateLimit-RetryAfter: 60
  ```
- **Response** (429 Too Many Requests): includes retry-after

#### 2.3 Improved Error Responses
- **Structured format**:
  ```json
  {
    "error": {
      "code": "VALIDATION_ERROR",
      "message": "Invalid email format",
      "details": {
        "field": "email",
        "constraint": "format"
      },
      "requestId": "req-123-abc",
      "timestamp": "2026-03-18T10:30:00Z"
    }
  }
  ```
- **Error codes**:
  - `VALIDATION_ERROR` (400)
  - `UNAUTHORIZED` (401)
  - `FORBIDDEN` (403)
  - `NOT_FOUND` (404)
  - `CONFLICT` (409)
  - `RATE_LIMIT_EXCEEDED` (429)
  - `SERVER_ERROR` (500)
  - `SERVICE_UNAVAILABLE` (503)

#### 2.4 API Versioning & Deprecation
- Response header: `API-Version: 2.0`
- v1 responses include: `Deprecation: true`, `Sunset: 2026-06-18`
- Client library updated with deprecation warnings

---

## 3. Testing Strategy (Primary Focus)

### 3.1 Test Pyramid & Coverage Requirements

```
                    /\
                   /  \
                  / E2E \         [10-15%] End-to-end, smoke tests
                 /        \
                /----------\
               /            \
              / Integration   \  [25-35%] Contract, API contract, DB
             /                \
            /------------------\
           /                    \
          /      Unit Tests       \ [50-65%] Business logic, validators,
         /                        \ formatters, middleware
        /------------------------------\
```

**Target Coverage**: 85% overall (statements), 80% branches, 75% functions
- Critical paths (auth, payment-adjacent): 95%+
- v1/v2 compatibility layer: 90%+

### 3.2 Unit Tests (Phase 1: Foundation)

**Scope**: Validators, middleware, utilities, response formatters

#### 3.2.1 Validation Tests
```typescript
// Example: email validator
describe('EmailValidator', () => {
  test('accepts valid email', () => {
    expect(isValidEmail('user@example.com')).toBe(true);
  });
  test('rejects invalid email', () => {
    expect(isValidEmail('invalid')).toBe(false);
  });
  test('rejects SQL injection attempt', () => {
    expect(isValidEmail("'; DROP TABLE users--")).toBe(false);
  });
  test('rejects XSS payload', () => {
    expect(isValidEmail('<img src=x>')).toBe(false);
  });
  test('accepts international email (IDN)', () => {
    expect(isValidEmail('user@例え.jp')).toBe(true);
  });
});
```

#### 3.2.2 Pagination Tests
```typescript
describe('PaginationService', () => {
  test('calculates offset from page and limit', () => {
    const result = calculateOffset(page: 2, limit: 50);
    expect(result).toEqual({ offset: 50, limit: 50 });
  });
  test('enforces max limit (100)', () => {
    const result = calculateOffset(page: 1, limit: 500);
    expect(result.limit).toBe(100);
  });
  test('defaults limit to 20', () => {
    const result = calculateOffset(page: 1, limit: undefined);
    expect(result.limit).toBe(20);
  });
  test('throws on invalid page (<1)', () => {
    expect(() => calculateOffset(page: 0, limit: 20)).toThrow();
  });
  test('calculates totalPages correctly', () => {
    const result = paginationMetadata(total: 150000, page: 1, limit: 50);
    expect(result.totalPages).toBe(3000);
  });
});
```

#### 3.2.3 Rate Limiting Tests
```typescript
describe('RateLimiter', () => {
  test('allows requests within limit', () => {
    const limiter = new RateLimiter({ limit: 10, window: 60 });
    for (let i = 0; i < 10; i++) {
      expect(limiter.isAllowed('client-1')).toBe(true);
    }
  });
  test('blocks requests exceeding limit', () => {
    const limiter = new RateLimiter({ limit: 10, window: 60 });
    for (let i = 0; i < 10; i++) limiter.isAllowed('client-1');
    expect(limiter.isAllowed('client-1')).toBe(false);
  });
  test('returns reset timestamp', () => {
    const limiter = new RateLimiter({ limit: 1, window: 60 });
    limiter.isAllowed('client-1');
    const resetTime = limiter.getResetTime('client-1');
    expect(resetTime).toBeCloseTo(Date.now() + 60000, -3);
  });
  test('isolates limits per client', () => {
    const limiter = new RateLimiter({ limit: 5, window: 60 });
    for (let i = 0; i < 5; i++) limiter.isAllowed('client-1');
    expect(limiter.isAllowed('client-1')).toBe(false);
    expect(limiter.isAllowed('client-2')).toBe(true);
  });
  test('resets after window expires', async () => {
    const limiter = new RateLimiter({ limit: 1, window: 100 });
    limiter.isAllowed('client-1');
    expect(limiter.isAllowed('client-1')).toBe(false);
    await sleep(101);
    expect(limiter.isAllowed('client-1')).toBe(true);
  });
});
```

#### 3.2.4 Error Response Tests
```typescript
describe('ErrorResponse', () => {
  test('formats validation error', () => {
    const error = new ValidationError('Invalid email', { field: 'email' });
    const response = error.toJSON();
    expect(response).toEqual({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Invalid email',
        details: { field: 'email' },
        requestId: expect.any(String),
        timestamp: expect.any(String)
      }
    });
  });
  test('includes request ID', () => {
    const error = new ValidationError('Bad request');
    const response = error.toJSON();
    expect(response.error.requestId).toMatch(/^req-[a-f0-9-]+$/);
  });
  test('does not leak internal stack trace', () => {
    const error = new ValidationError('Bad request');
    const response = error.toJSON();
    expect(response.error).not.toHaveProperty('stack');
  });
});
```

**Unit Test Goal**: 65% code coverage minimum
**Tools**: Jest/Vitest, Istanbul coverage reports
**CI Gate**: Coverage drops → PR blocked

---

### 3.3 Integration Tests (Phase 2: v1 & v2 Stacks)

**Scope**: API endpoints, database interactions, middleware chains, authentication flow

#### 3.3.1 v1 Endpoint Tests (Regression Suite)
```typescript
describe('v1 API - Regression Suite', () => {
  describe('POST /api/v1/auth/register', () => {
    test('registers new user with valid email/password', async () => {
      const res = await request(app)
        .post('/api/v1/auth/register')
        .send({ email: 'test@example.com', password: 'SecurePass123!' })
        .expect(201);

      expect(res.body).toHaveProperty('user.id');
      expect(res.body.user.email).toBe('test@example.com');
    });

    test('rejects duplicate email', async () => {
      await createUser('test@example.com');
      const res = await request(app)
        .post('/api/v1/auth/register')
        .send({ email: 'test@example.com', password: 'SecurePass123!' })
        .expect(409);
    });

    test('validates password strength', async () => {
      const res = await request(app)
        .post('/api/v1/auth/register')
        .send({ email: 'test@example.com', password: '123' })
        .expect(400);
    });
  });

  describe('GET /api/v1/users', () => {
    test('returns all users (unbounded list)', async () => {
      for (let i = 0; i < 50; i++) {
        await createUser(`user${i}@example.com`);
      }
      const res = await request(app)
        .get('/api/v1/users')
        .expect(200);

      expect(Array.isArray(res.body)).toBe(true);
      expect(res.body.length).toBe(50);
    });
  });
});
```

#### 3.3.2 v2 Endpoint Tests (New Features)
```typescript
describe('v2 API - New Features', () => {
  describe('GET /api/v2/users?page=1&limit=20', () => {
    test('returns paginated response', async () => {
      for (let i = 0; i < 100; i++) {
        await createUser(`user${i}@example.com`);
      }
      const res = await request(app)
        .get('/api/v2/users')
        .query({ page: 1, limit: 20 })
        .expect(200);

      expect(res.body).toHaveProperty('data');
      expect(res.body.data.length).toBe(20);
      expect(res.body.pagination).toEqual({
        page: 1,
        limit: 20,
        total: 100,
        totalPages: 5,
        hasMore: true,
        nextPage: 2
      });
    });

    test('enforces max limit of 100', async () => {
      const res = await request(app)
        .get('/api/v2/users')
        .query({ page: 1, limit: 500 })
        .expect(200);

      expect(res.body.pagination.limit).toBe(100);
    });

    test('rejects invalid page number', async () => {
      const res = await request(app)
        .get('/api/v2/users')
        .query({ page: 0, limit: 20 })
        .expect(400);

      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    });
  });

  describe('Rate Limiting', () => {
    test('returns 429 when limit exceeded', async () => {
      const limiter = mockRateLimiter({ limit: 5, window: 60 });

      for (let i = 0; i < 5; i++) {
        await request(app)
          .get('/api/v2/users')
          .set('X-Client-ID', 'test-client')
          .expect(200);
      }

      const res = await request(app)
        .get('/api/v2/users')
        .set('X-Client-ID', 'test-client')
        .expect(429);

      expect(res.headers['x-ratelimit-remaining']).toBe('0');
      expect(res.headers['x-ratelimit-reset']).toBeDefined();
    });

    test('includes retry-after header on 429', async () => {
      // ... setup ...
      const res = await request(app).get('/api/v2/users').expect(429);
      expect(res.headers['retry-after']).toBe('60');
    });
  });

  describe('Error Responses (v2 format)', () => {
    test('returns structured error for validation failure', async () => {
      const res = await request(app)
        .post('/api/v2/users')
        .send({ email: 'invalid-email' })
        .expect(400);

      expect(res.body).toEqual({
        error: {
          code: 'VALIDATION_ERROR',
          message: expect.any(String),
          details: expect.any(Object),
          requestId: expect.stringMatching(/^req-/),
          timestamp: expect.any(String)
        }
      });
    });

    test('returns 404 with structured format', async () => {
      const res = await request(app)
        .get('/api/v2/users/nonexistent')
        .expect(404);

      expect(res.body.error.code).toBe('NOT_FOUND');
    });
  });
});
```

#### 3.3.3 Authentication Flow Tests
```typescript
describe('Authentication (v1 & v2)', () => {
  test('JWT token refreshes correctly', async () => {
    const user = await createUser('test@example.com');
    const loginRes = await request(app)
      .post('/api/v2/auth/login')
      .send({ email: 'test@example.com', password: 'SecurePass123!' })
      .expect(200);

    const refreshRes = await request(app)
      .post('/api/v2/auth/refresh-token')
      .set('Authorization', `Bearer ${loginRes.body.refreshToken}`)
      .expect(200);

    expect(refreshRes.body).toHaveProperty('accessToken');
  });

  test('expired token rejects requests', async () => {
    const expiredToken = jwt.sign({ userId: '123' }, SECRET, { expiresIn: '0s' });

    const res = await request(app)
      .get('/api/v2/users/123')
      .set('Authorization', `Bearer ${expiredToken}`)
      .expect(401);

    expect(res.body.error.code).toBe('UNAUTHORIZED');
  });
});
```

**Integration Test Goal**: 30% code coverage (v1 + v2 combined)
**Database**: In-memory SQLite or test container (PostgreSQL)
**Tools**: Supertest, test factories, database fixtures
**CI Gate**: All integration tests pass + no regressions vs v1 baseline

---

### 3.4 Contract Tests (API Compatibility Layer)

**Scope**: Ensure v1 and v2 coexist without breaking existing clients

#### 3.4.1 v1 Client Compatibility Tests
```typescript
describe('v1 Client Compatibility Contracts', () => {
  describe('Legacy Mobile App (v1.2.1)', () => {
    test('login response includes all v1 fields', async () => {
      const res = await request(app)
        .post('/api/v1/auth/login')
        .send({ email: 'test@example.com', password: 'SecurePass123!' });

      // Legacy fields MUST exist
      expect(res.body).toHaveProperty('token');
      expect(res.body).toHaveProperty('user.id');
      expect(res.body).toHaveProperty('user.email');
      expect(res.body).toHaveProperty('user.createdAt');

      // Can have additional fields, but not remove old ones
      expect(Object.keys(res.body.user)).toContain('id');
      expect(Object.keys(res.body.user)).toContain('email');
    });

    test('list users returns flat array (v1 behavior)', async () => {
      const res = await request(app).get('/api/v1/users');

      // Legacy apps expect array at root
      expect(Array.isArray(res.body)).toBe(true);
    });
  });

  describe('v1 Deprecation Warnings', () => {
    test('includes Deprecation header on v1 endpoints', async () => {
      const res = await request(app).get('/api/v1/users');
      expect(res.headers['deprecation']).toBe('true');
    });

    test('includes Sunset header with sunset date', async () => {
      const res = await request(app).get('/api/v1/users');
      expect(res.headers['sunset']).toBe('Wed, 18 Jun 2026 00:00:00 GMT');
    });

    test('includes Link header with API-Version', async () => {
      const res = await request(app).get('/api/v1/users');
      expect(res.headers['link']).toContain('rel="successor-version"');
      expect(res.headers['link']).toContain('</api/v2/users>');
    });
  });
});
```

#### 3.4.2 v2 Contract Evolution Tests
```typescript
describe('v2 API Contract Stability', () => {
  test('pagination response shape is stable', async () => {
    const schema = {
      data: expect.any(Array),
      pagination: {
        page: expect.any(Number),
        limit: expect.any(Number),
        total: expect.any(Number),
        totalPages: expect.any(Number),
        hasMore: expect.any(Boolean),
        nextPage: expect.any(Number) // may be null
      }
    };

    const res = await request(app).get('/api/v2/users').expect(200);
    expect(res.body).toMatchObject(schema);
  });

  test('error response structure never changes', async () => {
    const errorSchema = {
      error: {
        code: expect.any(String),
        message: expect.any(String),
        details: expect.any(Object),
        requestId: expect.any(String),
        timestamp: expect.any(String)
      }
    };

    const res = await request(app)
      .get('/api/v2/users/invalid')
      .expect(404);
    expect(res.body).toMatchObject(errorSchema);
  });
});
```

**Contract Test Goal**: Zero breaking changes to v1 API shape during transition
**Tools**: jest-json-schema, PACT (for future microservices)
**CI Gate**: Contract tests must pass; any breaking change detected → PR blocked

---

### 3.5 Performance & Load Tests (Phase 3)

**Scope**: Pagination performance, rate limiter under load, memory usage

#### 3.5.1 Pagination Performance Benchmarks
```typescript
describe('Performance - Pagination', () => {
  test('list 10M users with pagination under 200ms (p95)', async () => {
    const times: number[] = [];
    for (let page = 1; page <= 100; page += 10) {
      const start = Date.now();
      await request(app)
        .get('/api/v2/users')
        .query({ page, limit: 50 });
      times.push(Date.now() - start);
    }

    const p95 = percentile(times, 95);
    expect(p95).toBeLessThan(200); // milliseconds
  });

  test('count query for total users under 500ms (p95)', async () => {
    const times: number[] = [];
    for (let i = 0; i < 100; i++) {
      const start = Date.now();
      await getTotalUserCount();
      times.push(Date.now() - start);
    }

    const p95 = percentile(times, 95);
    expect(p95).toBeLessThan(500);
  });

  test('database index on users table exists', async () => {
    const indexes = await db.query(
      "SELECT * FROM pg_indexes WHERE tablename = 'users'"
    );
    expect(indexes).toContainEqual(
      expect.objectContaining({
        indexname: 'idx_users_created_at_id'
      })
    );
  });
});
```

#### 3.5.2 Rate Limiter Stress Tests
```typescript
describe('Performance - Rate Limiting', () => {
  test('handles 50k requests/min without memory leak', async () => {
    const limiter = new RateLimiter({ limit: 1000, window: 60 });
    const initialMemory = process.memoryUsage().heapUsed;

    for (let i = 0; i < 50000; i++) {
      limiter.isAllowed(`client-${i % 1000}`);
    }

    const finalMemory = process.memoryUsage().heapUsed;
    const leakMB = (finalMemory - initialMemory) / 1024 / 1024;
    expect(leakMB).toBeLessThan(50); // max 50MB increase
  });

  test('cleanup removes expired entries', async () => {
    const limiter = new RateLimiter({ limit: 10, window: 100, cleanupInterval: 50 });

    for (let i = 0; i < 100; i++) {
      limiter.isAllowed(`client-${i}`);
    }
    expect(limiter.getClientCount()).toBe(100);

    await sleep(150);
    expect(limiter.getClientCount()).toBeLessThan(50);
  });
});
```

#### 3.5.3 End-to-End Load Test (k6)
```javascript
// load-test.js (k6 script)
import http from 'k6/http';
import { check, sleep } from 'k6';

export const options = {
  stages: [
    { duration: '5m', target: 10000 }, // ramp-up to 10k VUs
    { duration: '10m', target: 10000 }, // hold at 10k
    { duration: '5m', target: 0 }, // ramp-down
  ],
  thresholds: {
    'http_req_duration{staticAsset:no}': ['p(95)<500', 'p(99)<1000'],
    'http_req_failed': ['rate<0.1'], // <10% failure rate
  },
};

export default function () {
  const page = Math.floor(Math.random() * 100) + 1;
  const res = http.get(`http://localhost:3000/api/v2/users?page=${page}&limit=50`);

  check(res, {
    'status is 200 or 429': (r) => r.status === 200 || r.status === 429,
    'response has pagination': (r) => r.body.includes('pagination'),
    'p95 latency < 500ms': (r) => r.timings.duration < 500,
  });

  sleep(1);
}
```

**Performance Test Goal**: p95 latency <500ms, no memory leaks, graceful degradation under load
**Tools**: k6, autocannon, clinic.js, memory profiler
**CI Gate**: Load test thresholds must pass; <10% error rate

---

### 3.6 Security Tests (Phase 3)

**Scope**: SQL injection, XSS, auth bypass, rate limiting evasion

#### 3.6.1 SQL Injection Prevention
```typescript
describe('Security - SQL Injection', () => {
  test('email parameter escapes SQL', async () => {
    const maliciousEmail = "'; DROP TABLE users; --";
    const res = await request(app)
      .post('/api/v2/auth/register')
      .send({ email: maliciousEmail, password: 'SecurePass123!' });

    // Should either reject or treat as literal string
    expect(res.status).toBeOneOf([400, 409]); // validation or conflict

    // Verify table still exists
    const users = await db.query('SELECT COUNT(*) FROM users');
    expect(users[0].count).toBeGreaterThan(0);
  });

  test('query parameters sanitize input', async () => {
    const res = await request(app)
      .get('/api/v2/users')
      .query({ page: "1; DELETE FROM users; --", limit: 20 });

    // Should either reject or treat as string
    expect(res.status).toBeOneOf([400, 200]);
  });
});
```

#### 3.6.2 Rate Limit Evasion Prevention
```typescript
describe('Security - Rate Limit Bypass', () => {
  test('X-Forwarded-For spoofing is ignored', async () => {
    const limiter = mockRateLimiter({ limit: 5 });

    for (let i = 0; i < 5; i++) {
      await request(app)
        .get('/api/v2/users')
        .set('X-Forwarded-For', `fake-ip-${i}`)
        .expect(200);
    }

    // 6th request should be rate-limited (not spoofed)
    const res = await request(app)
      .get('/api/v2/users')
      .set('X-Forwarded-For', 'another-fake-ip')
      .expect(429);
  });

  test('distributed attack across IPs is tracked', async () => {
    // Simulates attacker using proxy rotation
    for (let i = 0; i < 10; i++) {
      const res = await request(app)
        .get('/api/v2/users')
        .set('X-Real-IP', `192.168.1.${i}`);

      // Depending on tracking strategy (per-endpoint vs global)
      if (i > 5) {
        expect(res.status).toBeOneOf([200, 429]);
      }
    }
  });
});
```

#### 3.6.3 Authentication Bypass Prevention
```typescript
describe('Security - Auth Bypass', () => {
  test('missing token rejects with 401', async () => {
    const res = await request(app)
      .get('/api/v2/users/123')
      .expect(401);

    expect(res.body.error.code).toBe('UNAUTHORIZED');
  });

  test('malformed token rejects with 401', async () => {
    const res = await request(app)
      .get('/api/v2/users/123')
      .set('Authorization', 'Bearer invalid.token.here')
      .expect(401);
  });

  test('expired token cannot refresh', async () => {
    const expiredRefreshToken = jwt.sign({ userId: '123' }, SECRET, { expiresIn: '-1h' });

    const res = await request(app)
      .post('/api/v2/auth/refresh-token')
      .set('Authorization', `Bearer ${expiredRefreshToken}`)
      .expect(401);
  });

  test('JWT secret cannot be guessed', async () => {
    // Attempt to forge token with wrong secret
    const forgedToken = jwt.sign({ userId: '999', admin: true }, 'wrong-secret');

    const res = await request(app)
      .get('/api/v2/users')
      .set('Authorization', `Bearer ${forgedToken}`)
      .expect(401);
  });
});
```

**Security Test Goal**: 100% coverage of OWASP Top 10 relevant vectors
**Tools**: OWASP ZAP, Snyk, npm audit in CI
**CI Gate**: No high/critical security findings; all manual penetration tests pass

---

## 4. Validation Gates & CI/CD Pipeline

### 4.1 Pre-Merge Gates (Feature Branch)

```mermaid
Code Committed
    ↓
[1] Unit Tests (65% coverage)
    ↓ FAIL → Blocked
[2] Lint & Format Check
    ↓ FAIL → Blocked
[3] Integration Tests (v1 + v2)
    ↓ FAIL → Blocked
[4] Contract Tests (v1 compat)
    ↓ FAIL → Blocked
[5] Security Scan (npm audit, OWASP ZAP)
    ↓ FAIL → Blocked (high/critical)
[6] Performance Baseline (p95 <500ms)
    ↓ FAIL → Review Required
[7] Code Review (2 approvals)
    ↓ APPROVE
Merge to Staging
```

**Implementation**: GitHub Actions + branch protection rules

```yaml
# .github/workflows/validate.yml
name: Validation Gates
on: [pull_request]

jobs:
  unit-tests:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v3
      - uses: actions/setup-node@v3
        with:
          node-version: '20'
      - run: npm ci
      - run: npm run test:unit -- --coverage
      - name: Check Coverage
        run: |
          COVERAGE=$(npx nyc report --reporter=json | jq '.total.lines.pct')
          if (( $(echo "$COVERAGE < 65" | bc -l) )); then
            echo "Coverage $COVERAGE% below 65%"
            exit 1
          fi

  integration-tests:
    runs-on: ubuntu-latest
    services:
      postgres:
        image: postgres:15
        env:
          POSTGRES_PASSWORD: test
        options: >-
          --health-cmd pg_isready
          --health-interval 10s
          --health-timeout 5s
          --health-retries 5
    steps:
      - uses: actions/checkout@v3
      - uses: actions/setup-node@v3
        with:
          node-version: '20'
      - run: npm ci
      - run: npm run test:integration
      - name: Upload Coverage
        uses: codecov/codecov-action@v3

  security-scan:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v3
      - run: npm audit --audit-level=moderate
      - uses: github/super-linter@v4
      - run: npx snyk test --severity-threshold=high

  performance-baseline:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v3
      - uses: actions/setup-node@v3
      - run: npm ci
      - run: npm run perf:benchmark
      - name: Compare to Baseline
        run: |
          BASELINE=$(cat .perf-baseline.json | jq '.p95')
          CURRENT=$(npm run perf:benchmark --silent | jq '.p95')
          if (( $(echo "$CURRENT > $BASELINE * 1.1" | bc -l) )); then
            echo "Performance regression: p95 $CURRENT > baseline $BASELINE"
            exit 1
          fi
```

### 4.2 Staging Deployment Gates

**Manual Checklist Before Promotion to Staging**:
- [ ] All CI gates passed
- [ ] Feature owner approval
- [ ] No regressions in v1 regression suite
- [ ] Load test under 50k req/min
- [ ] Database migration is reversible

```sql
-- migrations/001_add_pagination.sql (REVERSIBLE)
-- Up
ALTER TABLE users ADD COLUMN IF NOT EXISTS indexed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP;
CREATE INDEX CONCURRENTLY idx_users_created_at_id ON users(created_at DESC, id);

-- Down (rollback)
DROP INDEX CONCURRENTLY IF EXISTS idx_users_created_at_id;
ALTER TABLE users DROP COLUMN IF EXISTS indexed_at;
```

### 4.3 Canary Deployment Gates (Production)

**Week 1**: 5% traffic to v2 endpoints
- Monitor error rates, latency, rate limit rejections
- Gate: Error rate <0.5%

**Week 2**: 25% traffic
- Gate: p95 latency <300ms, error rate <0.1%

**Week 3-4**: 50% traffic
- Gate: All metrics stable for 48hrs

**Week 5-12**: 100% v1 soft-deprecated, v2 default
- v1 endpoints still available with warnings
- Gate: No spike in production errors

**Canary Monitoring** (Prometheus + Grafana):
```yaml
# prometheus-rules.yml
groups:
  - name: api_migration
    rules:
      - alert: V2APIErrorRateHigh
        expr: rate(http_requests_total{endpoint=~"/api/v2/.*",status=~"5.."}[5m]) > 0.005
        for: 5m
        annotations:
          summary: "v2 API error rate >0.5%"

      - alert: RateLimitRejectionSpike
        expr: rate(http_requests_total{status="429"}[5m]) > 0.01
        for: 10m
        annotations:
          summary: "Rate limit rejections >1%"

      - alert: LatencyRegression
        expr: histogram_quantile(0.95, http_request_duration_seconds) > 0.3
        for: 10m
        annotations:
          summary: "p95 latency >300ms"
```

### 4.4 Rollback Criteria (Automatic)

- Error rate >2% for 5 minutes → Automatic canary rollback
- p99 latency >1s for 10 minutes → Investigate + rollback decision
- Database connection pool exhaustion → Immediate rollback + incident
- Rate limiter misconfiguration causing cascading failures → Rollback + fix

```javascript
// rollback-automation.js
const CircuitBreaker = require('opossum');

const canaryHealthCheck = new CircuitBreaker(async () => {
  const metrics = await prometheus.query('api_v2_health');
  if (metrics.errorRate > 0.02) {
    throw new Error('Error rate exceeds 2%');
  }
  if (metrics.p99Latency > 1000) {
    throw new Error('p99 latency exceeds 1s');
  }
}, {
  timeout: 30000,
  errorThresholdPercentage: 50,
  resetTimeout: 300000, // 5 min auto-retry
});

canaryHealthCheck.fallback(() => {
  logger.error('Canary health check failed - initiating rollback');
  return rollbackCanary();
});
```

---

## 5. Test Coverage Checklist

| Component | Unit | Integration | Contract | Perf | Security | Target |
|-----------|------|-------------|----------|------|----------|--------|
| User Registration (v1) | ✓ | ✓ | ✓ | — | ✓ | 95% |
| User Registration (v2) | ✓ | ✓ | — | — | ✓ | 95% |
| Login (v1) | ✓ | ✓ | ✓ | — | ✓ | 95% |
| Login (v2) | ✓ | ✓ | — | — | ✓ | 95% |
| Pagination | ✓ | ✓ | — | ✓ | — | 90% |
| Rate Limiting | ✓ | ✓ | — | ✓ | ✓ | 95% |
| Error Responses | ✓ | ✓ | ✓ | — | — | 85% |
| JWT Refresh | ✓ | ✓ | — | — | ✓ | 95% |
| Profile Update (v1) | ✓ | ✓ | ✓ | — | ✓ | 90% |
| Profile Update (v2) | ✓ | ✓ | — | — | ✓ | 90% |

---

## 6. Test Execution Timeline (3-Month Transition)

### Month 1: Foundation & v1 Regression (Weeks 1-4)

| Week | Phase | Activities | Validation |
|------|-------|-----------|-----------|
| 1 | Design | Finalize v2 API spec, create Postman collection | v2 contract approved |
| 2 | Unit Tests | Write validators, pagination, rate limiter tests | 65% unit coverage |
| 2-3 | Integration (v1) | Build regression suite for all v1 endpoints | v1 100% tested |
| 3 | Contract Tests | Define v1→v2 compatibility contracts | All contracts passing |
| 4 | Staging Pilot | Deploy to staging, run full suite | All gates passing |

**Output**: v2 API available in staging, v1 fully regression-tested

### Month 2: v2 Launch & Canary (Weeks 5-8)

| Week | Phase | Activities | Validation |
|------|-------|-----------|-----------|
| 5 | Load Testing | Run k6 perf tests, optimize DB queries | p95 <500ms |
| 5 | Security Audit | OWASP ZAP scan, penetration testing | 0 high/critical |
| 6 | Production Deploy | Canary 5% to v2, monitor 48hrs | Error rate <0.5% |
| 6-7 | Ramp-up | Increase canary to 25% if metrics stable | Sustained <0.1% errors |
| 8 | Full Rollout | 100% v2, v1 remains with deprecation warnings | Stable for 24hrs |

**Output**: v2 in production, v1 soft-deprecated (3-month sunset)

### Month 3: v1 Sunset & Stabilization (Weeks 9-12)

| Week | Phase | Activities | Validation |
|------|-------|-----------|-----------|
| 9-10 | Monitoring | Collect v1 usage metrics, client migration stats | <10% v1 traffic |
| 10-11 | Client Migration | Send deprecation emails, provide migration guides | Respond to issues |
| 11-12 | Final Testing | Verify all clients migrated to v2 | Sanity test suite passes |
| 12 | v1 Shutdown | Remove v1 endpoints (or archive) | Migration complete |

---

## 7. Test Infrastructure & Tooling

### 7.1 Local Development Setup

```bash
# Install test dependencies
npm install --save-dev \
  vitest \
  supertest \
  jest-json-schema \
  @testing-library/jest-dom \
  factory.ts \
  testcontainers \
  k6

# Run test suite locally
npm run test:unit              # Fast, 2-3 min
npm run test:integration      # Medium, 5-10 min (starts DB)
npm run test:contract        # Fast, 2-3 min
npm run test:perf            # Load test, 15+ min
npm run test:security        # OWASP + audit, 5-10 min

# Generate coverage report
npm run test:coverage        # Opens HTML report
```

### 7.2 CI/CD Tools

| Tool | Purpose | Configuration |
|------|---------|---------------|
| GitHub Actions | Orchestration | `.github/workflows/validate.yml` |
| Vitest + NYC | Unit + coverage | `vitest.config.ts` + `.nycrc.json` |
| Supertest | HTTP testing | `test/integration/setup.ts` |
| Testcontainers | Database mocking | `test/fixtures/database.ts` |
| k6 | Load testing | `load-test.js` (separate k6 project) |
| Snyk | Dependency scanning | CI integration + CLI |
| OWASP ZAP | Security scanning | Automated + manual review |
| Prometheus + Grafana | Canary monitoring | Production dashboards |

### 7.3 Coverage Reporting

```bash
# Generate LCOV report for Codecov
npx nyc report --reporter=lcov --reporter=text-summary

# Local HTML report
open coverage/index.html

# Set CI gate in codecov.yml
coverage:
  precision: 2
  range: [75, 95]
  round: down
  require_changes: true
  status:
    patch:
      default:
        target: 80
        threshold: 2%
```

---

## 8. Risk Mitigation

### 8.1 Potential Failures & Mitigations

| Risk | Probability | Impact | Mitigation |
|------|-------------|--------|-----------|
| v1 regression (backward compat break) | **Medium** | **High** | Contract tests in CI, v1 regression suite 100% coverage |
| Pagination query slow (10M users) | **High** | **Medium** | Load test early, add database indexes, optimize query |
| Rate limiter false positives | **Medium** | **Medium** | Test IP spoofing, distributed attacks; use per-endpoint tracking |
| JWT token refresh collision | **Low** | **High** | Unique nonce + timestamp, refresh token rotation |
| Database migration deadlock | **Low** | **High** | Reversible migrations, test on staging with prod data clone |
| Canary traffic spike crashes v2 | **Low** | **High** | Start with 5% canary, auto-rollback on error >2%, circuit breaker |
| Client library incompatibility | **Medium** | **Medium** | Postman collection, SDK migration guide, deprecation warnings |

### 8.2 Testing Failure Response Protocol

```
Test Failure Detected
  ↓
[1] Critical (Unit/Integration fail in main)
  → Immediate rollback commit
  → Root cause analysis
  → Fix + re-test
  → 24-hour moratorium on deployments

[2] Warning (Performance regression 5-10%)
  → Investigation ticket
  → Can merge after approval + optimization plan

[3] Security finding (High/Critical)
  → Block PR immediately
  → Fix required before any merge
  → Manual penetration test re-validation
```

---

## 9. Success Criteria

### 9.1 Testing Success Metrics

- **Unit test coverage**: 65% → 80% by week 4
- **Integration test coverage**: All endpoints v1+v2 tested
- **Contract test pass rate**: 100% (zero breaking changes)
- **Security findings**: 0 high/critical OWASP violations
- **Performance**: p95 latency <500ms, p99 <1s, error rate <0.1%
- **v1 regression**: 100% pass rate maintained throughout migration

### 9.2 Operational Success Metrics

- **Canary rollout**: 5% → 25% → 50% → 100% without incident
- **Client migration**: 90% traffic on v2 by end of week 8
- **Error rate**: <0.5% during canary, <0.1% at full rollout
- **Latency SLO**: Maintain p95 <300ms after full rollout
- **Rate limit accuracy**: <1% false positives, <0.1% false negatives

### 9.3 Migration Success Criteria

- **v1 endpoints active**: All 3 months
- **v2 endpoints stable**: Week 8 onward
- **Client updates**: 90% adoption before sunset
- **Zero data loss**: All user data correctly migrated
- **Audit trail**: All changes logged and traceable

---

## 10. Appendices

### 10.1 Postman Collection (v1 + v2 Regression)

```json
{
  "info": {
    "name": "User Management API - v1 & v2",
    "version": "2.0"
  },
  "item": [
    {
      "name": "v1 Endpoints (Deprecated)",
      "item": [
        {
          "name": "Register",
          "request": {
            "method": "POST",
            "url": "{{base_url}}/api/v1/auth/register",
            "body": {
              "mode": "raw",
              "raw": "{\"email\": \"test@example.com\", \"password\": \"SecurePass123!\"}"
            }
          }
        }
      ]
    },
    {
      "name": "v2 Endpoints (Current)",
      "item": [
        {
          "name": "List Users (Paginated)",
          "request": {
            "method": "GET",
            "url": "{{base_url}}/api/v2/users?page=1&limit=50"
          }
        }
      ]
    }
  ]
}
```

### 10.2 Database Migration Script

```sql
-- migrations/002_optimize_for_v2.sql
BEGIN;

-- Add indexes for pagination queries
CREATE INDEX CONCURRENTLY idx_users_created_at_id
  ON users(created_at DESC, id)
  WHERE deleted_at IS NULL;

CREATE INDEX CONCURRENTLY idx_users_email
  ON users(email)
  WHERE deleted_at IS NULL;

-- Add rate limiting tracking table (optional: move to Redis)
CREATE TABLE IF NOT EXISTS rate_limit_buckets (
  client_id VARCHAR(255) PRIMARY KEY,
  request_count INT DEFAULT 0,
  window_start TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_rate_limit_window ON rate_limit_buckets(window_start);

-- Add API version tracking
ALTER TABLE users ADD COLUMN IF NOT EXISTS api_version VARCHAR(10) DEFAULT 'v1';

COMMIT;
```

### 10.3 Client Migration Guide

```markdown
# Migration Guide: User Management API v1 → v2

## Why Migrate?

- **Better performance**: Pagination instead of loading all users
- **Rate limiting**: Protected endpoints, fair usage
- **Structured errors**: Better error codes and details
- **Future-proof**: v1 sunset June 18, 2026

## Breaking Changes

| Feature | v1 | v2 | Action |
|---------|----|----|--------|
| List users | No pagination | `?page=1&limit=50` | Add pagination params |
| Error format | `{"error": "string"}` | Structured `{error: {code, message, details}}` | Update error handling |
| Refresh token | Not available | `POST /auth/refresh-token` | Implement token refresh |

## Non-Breaking Additions

- Rate limit headers: `X-RateLimit-*`
- Deprecation headers: `Deprecation`, `Sunset`
- New endpoint: `POST /api/v2/auth/refresh-token`

## Migration Steps

1. **Update pagination**: Change from loading all users to paginated requests
   ```javascript
   // Before (v1)
   const users = await fetch('/api/v1/users').then(r => r.json());

   // After (v2)
   const { data, pagination } = await fetch('/api/v2/users?page=1&limit=50').then(r => r.json());
   ```

2. **Handle rate limiting**: Implement exponential backoff on 429
   ```javascript
   if (response.status === 429) {
     const retryAfter = response.headers.get('Retry-After');
     await sleep(parseInt(retryAfter) * 1000);
     // retry request
   }
   ```

3. **Update error handling**: Parse structured errors
   ```javascript
   // Before (v1)
   const error = await response.json(); // {"error": "Invalid email"}

   // After (v2)
   const { error } = await response.json();
   console.log(error.code, error.message, error.details);
   ```

## Timeline

- **Now**: v2 API available, v1 still supported
- **June 18, 2026**: v1 endpoints removed
- **Recommended**: Migrate by May 2026
```

### 10.4 Monitoring & Alerting

```yaml
# alerts.yaml - Prometheus alert rules
groups:
  - name: api_migration_v1_v2
    rules:
      - alert: V1APIErrorRateHigh
        expr: rate(http_requests_total{endpoint=~"/api/v1/.*",status=~"5.."}[5m]) > 0.01
        for: 10m
        annotations:
          summary: "v1 API error rate >1% for 10min"
          runbook: "Check v1 backward compatibility; consider fast-tracking sunset"

      - alert: V2APISlowResponse
        expr: histogram_quantile(0.95, http_request_duration_seconds{endpoint=~"/api/v2/.*"}) > 0.5
        for: 15m
        annotations:
          summary: "v2 API p95 latency >500ms"
          runbook: "Check pagination query performance, database load"

      - alert: PaginationQueryTimeout
        expr: increase(http_request_duration_seconds_bucket{endpoint="/api/v2/users",le="+Inf"}[5m]) > 100
        for: 5m
        annotations:
          summary: "Pagination queries timing out frequently"
          runbook: "Verify database indexes; check for missing idx_users_created_at_id"
```

---

## Summary

This plan provides a **phased, test-first approach** to REST API migration with:

1. **Comprehensive test coverage** (65% unit, 30% integration, 100% contract, perf, security)
2. **Multiple validation gates** at each stage (CI/CD, staging, canary, production)
3. **Risk mitigation** with rollback automation and metrics-driven decisions
4. **Backward compatibility** maintained throughout 3-month transition
5. **Clear success criteria** and failure response protocols

**Key Testing Artifacts**:
- Unit test suite (65% coverage)
- Integration regression suite (v1 + v2)
- Contract tests (v1 compatibility)
- Load test (k6 script)
- Security test suite (OWASP, injection, auth bypass)
- Monitoring dashboards (Prometheus + Grafana)
- Automated rollback (circuit breaker + health checks)

The migration is ready to begin Week 1.
