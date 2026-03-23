# Merged Plan

## DayTrader 7 Monolith-to-Microservices Migration — Comprehensive Plan

---

## 1. Architecture Decision: Hybrid Over Full Microservices

### 1.1 Why Not Full Microservices

DayTrader 7 is a benchmark application with five entity types (`AccountDataBean`, `AccountProfileDataBean`, `HoldingDataBean`, `OrderDataBean`, `QuoteDataBean`) and straightforward CRUD operations. The domain complexity does not warrant 6-8 microservices, each requiring its own CI/CD pipeline, database, monitoring, and on-call rotation. [Source: critical-review]

Evidence from the codebase that modularity already exists:
1. The `TradeServices` interface defines clean domain boundaries — both `TradeSLSBBean` and `TradeDirect` implement it
2. The EJB3/DIRECT dual-mode pattern in `TradeAction.createTrade()` (lines 109-141) already provides architectural flexibility within the monolith
3. `MarketSummarySingleton` handles the hot path with `@Singleton` and `@Schedule`

However, specific constraints justify partial decomposition:
- **GDPR data residency** (EU user data in EU data centers) is extremely difficult in a monolith with a single shared database
- **Real-time streaming to 3 regional data centers** with <100ms latency requires independent scaling of the quote pipeline
- **Independent scaling of order processing vs. quote retrieval** is justified when traffic patterns diverge
- **COBOL settlement integration** benefits from adapter isolation

### 1.2 Target Architecture: 3 Deployment Units + Adapters

| Component | Architecture | Justification |
|-----------|-------------|---------------|
| **Quote Service** | Standalone microservice | Real-time streaming, regional deployment, independent scaling, highest read traffic |
| **Order Service** | Standalone microservice | Independent scaling, fault isolation, COBOL adapter integration, saga orchestration |
| **Account Monolith** | Modular monolith (Account + Portfolio + Auth) | Tightly coupled in DB (account→profile→orders→holdings), GDPR handled at data layer, low change velocity |
| **Market Summary** | CQRS read model (Redis-backed) | Computed from quote events, eliminates pathological full-table scan |
| **Settlement Adapter** | Dedicated adapter service | Isolates COBOL temporal coupling, file format bridge |
| **API Gateway** | Routing + auth + validation | Replaces `TradeAction` facade, JWT validation, input schema enforcement |

```
┌─────────────────┐     ┌──────────────────┐     ┌─────────────────────────┐
│  Quote Service  │     │  Order Service   │     │  Account Monolith       │
│  (Stateless)    │     │  (Event-driven)  │     │  (Modular, on Liberty)  │
│                 │     │                  │     │                         │
│ - getQuote()    │     │ - buy()          │     │ - login() / logout()    │
│ - getAllQuotes() │     │ - sell()         │     │ - register()            │
│ - updateQuote() │     │ - completeOrder()│     │ - getAccount()          │
│ - price stream  │     │ - getOrders()    │     │ - getProfile()          │
│                 │     │ - queueOrder()   │     │ - getHoldings()         │
│ DB: quote-db    │     │ DB: order-db     │     │ - getHolding()          │
│ Cache: Redis    │     │ MQ: Kafka        │     │ DB: account-db          │
│ Stream: Kafka   │     │                  │     │ (EU-West for EU users)  │
└────────┬────────┘     └────────┬─────────┘     └────────┬────────────────┘
         │                       │                         │
         └───────────────────────┼─────────────────────────┘
                                 │
                    ┌────────────┴────────────┐
                    │   Settlement Adapter    │
                    │   (Batch, COBOL bridge) │
                    │   File exchange / SFTP  │
                    └─────────────────────────┘
```

This gives 80% of microservices benefits (independent scaling, fault isolation, regional deployment) at 30% of the operational complexity. [Source: critical-review]

---

## 2. Security Vulnerability Inventory & Remediation

### 2.1 Vulnerability Table

All vulnerabilities identified from the DayTrader 7 codebase with file/line references: [Source: security]

| # | Severity | Vulnerability | File | Lines | Target Service | Remediation |
|---|----------|--------------|------|-------|----------------|-------------|
| V1 | **CRITICAL** | Plaintext password storage (`passwd` column, no hashing) | `AccountProfileDataBean.java` | 44-45, 112-113 | Account Monolith | Hash with bcrypt (cost 12) / Argon2id; batch-migrate existing rows |
| V2 | **CRITICAL** | Unencrypted credit card storage (`CREDITCARD` column) | `AccountProfileDataBean.java` | 56-57, 140-146 | Account Monolith | Encrypt with AES-256-GCM via KMS; tokenize for display |
| V3 | **CRITICAL** | Password leaked in exception message on login failure (`profile.getPassword()` in error string) | `AccountDataBean.java` | 243-249 | Account Monolith | Remove credential data from all exception messages |
| V4 | **CRITICAL** | Password logged in exception (`"with password" + passwd`) | `TradeServletAction.java` | 344 | API Gateway | Remove password from exception message; never log credentials |
| V5 | **HIGH** | `toString()` and `toHTML()` dump password and credit card in plaintext | `AccountProfileDataBean.java` | 86-93 | Account Monolith | Mask/redact: `****` for passwd, last-4 for CC |
| V6 | **HIGH** | Password comparison via `String.equals()` — timing-attack vulnerable, no hashing | `AccountDataBean.java` | 245 | Account Monolith | Replace with `BCrypt.checkpw()` (constant-time) |
| V7 | **HIGH** | BASIC auth over HTTP (no TLS enforcement in web.xml) | `web.xml` | 302-306 | API Gateway | Replace with OAuth2/OIDC + JWT; Istio mTLS mesh-wide |
| V8 | **HIGH** | 8 overlapping security roles, ambiguous `/*` patterns — per the Servlet spec, when constraints overlap the most specific URL pattern wins, but since all use `/*`, the effective policy is ambiguous and container-dependent | `web.xml` | 160-300 | API Gateway | Simplify to 3 roles via JWT claims: `trader`, `admin`, `system` |
| V9 | **HIGH** | Hardcoded database credentials in server config | `server.xml` | 34-35, 38 | All services | K8s Secrets + HashiCorp Vault / AWS Secrets Manager |
| V10 | **HIGH** | No input validation — raw `req.getParameter()` for all actions | `TradeAppServlet.java` | 120-188 | API Gateway + each service | Bean Validation annotations + API Gateway schema validation |
| V11 | **MEDIUM** | `LoginValidator.java` static `Matcher` — thread-unsafe | `LoginValidator.java` | 35, 46 | Account Monolith | Make `Matcher` a local variable inside `validate()` |
| V12 | **MEDIUM** | No CSRF protection — forms use plain POST with no token | `TradeAppServlet.java`, JSPs | Throughout | API Gateway | Stateless JWT eliminates session-based CSRF |
| V13 | **MEDIUM** | Session fixation — `req.getSession(true)` without prior invalidation | `TradeServletAction.java` | 319 | API Gateway | Invalidate before creating new session; use stateless JWT |
| V14 | **LOW** | `Integer.parseInt()` on holdingID with no try/catch | `TradeAppServlet.java` | 163 | Account Monolith | Validate input; return 400 Bad Request |
| V15 | **LOW** | Action parameter reflected in output without encoding (XSS) | `TradeAppServlet.java` | 187 | API Gateway | HTML-encode reflected parameters; Content-Security-Policy headers |
| V16 | **INFO** | No audit logging for authentication events | Multiple | — | Account Monolith | Structured audit logging with OpenTelemetry |

### 2.2 Credential Storage Remediation

**Password Hashing Migration:**
```java
// AccountProfileDataBean — replace passwd with hash
@Column(name = "PASSWD_HASH", length = 72) // bcrypt output length
private String passwdHash;

// One-time migration batch job:
// For each row: passwdHash = BCrypt.hashpw(passwd, BCrypt.gensalt(12))
// UPDATE accountprofileejb SET PASSWD_HASH = ?, PASSWD = NULL WHERE USERID = ?
```

**Credit Card Encryption:**
- Envelope encryption: AES-256-GCM with data encryption key (DEK), DEK encrypted by key encryption key (KEK) in Vault/KMS
- API responses return only masked values (`****-****-****-1234`)
- Full credit card access requires separate, audited API endpoint with `system` role

**Credential Leakage Fixes:**
```java
// AccountDataBean.login() — BEFORE (line 245-248):
String error = "AccountBean:Login failure for account: " + getAccountID()
    + "\n\tIncorrect password-->" + profile.getUserID() + ":" + profile.getPassword();
// AFTER:
String error = "AccountBean:Login failure for account: " + getAccountID();
Log.warn("Failed login attempt for userID: " + profile.getUserID());

// TradeServletAction.doLogin() — BEFORE (line 344):
throw new ServletException("..." + "with password" + passwd, e);
// AFTER:
throw new ServletException("..." + "Exception logging in user " + userID, e);
```

**toString()/toHTML() Remediation:**
```java
@Override
public String toString() {
    return "\n\tAccount Profile Data for userID:" + getUserID()
        + "\n\t\t   passwd: [REDACTED]"
        + "\n\t\t   fullName:" + getFullName()
        + "\n\t\t    address:" + getAddress()
        + "\n\t\t      email:" + getEmail()
        + "\n\t\t creditCard: ****" + getCreditCard().substring(
            Math.max(0, getCreditCard().length() - 4));
}
```

### 2.3 Authentication & Authorization Architecture

**Replacing container-managed BASIC auth:**

| Aspect | Monolith (Current) | Target |
|--------|-------------------|--------|
| Auth mechanism | HTTP BASIC (`web.xml` line 304) | OAuth2 Authorization Code + PKCE for users; Client Credentials for service-to-service |
| Token format | Session cookie + container auth cache | Short-lived JWTs (RS256, 15 min TTL) + opaque refresh tokens (24h) |
| Identity provider | Liberty `basicRegistry` / `authData` | Keycloak deployed in-cluster as OIDC provider |
| Role model | 8 overlapping roles | 3 roles in JWT claims: `trader`, `admin`, `system` |
| Session management | Server-side `HttpSession` | Stateless JWT; no server-side session |
| Credential storage | Plaintext in DB | bcrypt (cost 12) for passwords; AES-256-GCM for credit cards |

**Inter-service authentication (e.g., Order Service → Account Monolith balance debit):**

1. **Istio mTLS** — All pod-to-pod traffic encrypted and mutually authenticated via SPIFFE identities (baseline zero-trust layer)
2. **Service-account JWTs** — Each service obtains short-lived JWT via `client_credentials` grant with scoped permissions (e.g., `account:debit`)
3. **Istio AuthorizationPolicy** — Restricts which services can call which endpoints:
   ```yaml
   apiVersion: security.istio.io/v1
   kind: AuthorizationPolicy
   metadata:
     name: account-service-policy
   spec:
     selector:
       matchLabels:
         app: account-monolith
     rules:
     - from:
       - source:
           principals: ["cluster.local/ns/daytrader/sa/order-service"]
       to:
       - operation:
           methods: ["POST"]
           paths: ["/api/v1/accounts/*/debit"]
   ```
4. **User context propagation** — Originating user's JWT propagated in `X-User-Token` header through call chain, preventing confused-deputy attacks

### 2.4 Input Validation Strategy

**Current state:** `TradeAppServlet.performTask()` (lines 120-188) reads all parameters with zero validation:
- `uid`, `passwd` — no length/format check
- `quantity` — parsed to `double` with no bounds (negative, NaN, Infinity possible)
- `holdingID` — `Integer.parseInt()` with no error handling
- `symbol` — no character restrictions
- `Credit Card Number` — no format/Luhn validation
- `action` — reflected in HTML output unencoded (XSS)

**Remediation — two layers:**

1. **API Gateway** — JSON Schema validation on all inbound requests; reject malformed payloads before reaching services
2. **Per-service DTOs with Bean Validation:**
   ```java
   public class BuyOrderRequest {
       @NotBlank @Size(max = 10) @Pattern(regexp = "^[A-Z]{1,5}$")
       private String symbol;

       @NotNull @Positive @Max(1000000)
       private Double quantity;
   }
   ```

### 2.5 Thread Safety Fix (V11)

```java
// LoginValidator.java — BEFORE (lines 35, 46):
static Matcher matcher;  // SHARED MUTABLE STATE
public void validate(...) {
    matcher = pattern.matcher(value.toString());  // Race condition
    if (!matcher.matches()) { ... }
}

// AFTER:
public void validate(FacesContext context, UIComponent component, Object value)
        throws ValidatorException {
    Matcher matcher = pattern.matcher(value.toString()); // LOCAL variable
    if (!matcher.matches()) {
        throw new ValidatorException(
            new FacesMessage(FacesMessage.SEVERITY_ERROR,
                "Username validation failed.", null));
    }
}
```

---

## 3. Risk Register

### RISK-001: TradeAction Static State Breaks in Distributed Deployment

**Likelihood: CERTAIN (5/5) | Impact: CRITICAL (5/5) | Score: 25**

`TradeAction` uses JVM-level static fields and synchronized blocks (lines 57-66, 188-207) to coordinate market summary caching:
```java
private static final Integer marketSummaryLock = new Integer(0);
private static long nextMarketSummary = System.currentTimeMillis();
private static MarketSummaryDataBean cachedMSDB = MarketSummaryDataBean.getRandomInstance();
private static TradeServices trade = null;
```

In multi-pod Kubernetes: each pod has its own `nextMarketSummary`, `marketSummaryLock` only synchronizes within single JVM, `cachedMSDB` differs between pods. [Source: critical-review]

**Migration path:**
1. **Phase 0:** Eliminate `TradeAction` entirely — it's a god-class facade adding indirection without abstraction. Replace with API Gateway routing.
2. **Phase 1:** Replace `MarketSummarySingleton` with Redis-backed CQRS read model (see Section 4.2). The `@Schedule(second = "*/20")` becomes event-driven.

**Alternative approach:** If staying monolithic (or during early transition before CQRS is ready), use Hazelcast/Infinispan distributed cache with JCache API to replace static fields without full code restructuring. This provides cross-pod cache coherence without requiring service decomposition. [Source: critical-review]

### RISK-002: Missing Foreign Keys Hide Data Integrity Risks

**Likelihood: HIGH (4/5) | Impact: CRITICAL (5/5) | Score: 20**

From `daytrader.sql`: `holdingejb`, `orderejb`, and `accountejb` have NO FK constraints — only PKs. JPA relationships (`@ManyToOne`, `@OneToMany`) exist in Java but not enforced at DB level. [Source: critical-review]

This matters because:
- `OrderDataBean` → `AccountDataBean` → `AccountProfileDataBean` (3-hop navigation in `TradeSLSBBean.completeOrder()` line 277)
- `HoldingDataBean` references both `account_accountid` and `quote_symbol` (straddles domains)
- `resetTrade()` (line 610-616) delegates to `TradeDirect` for manual cleanup — evidence integrity is fragile
- Without FK constraints, orphaned data silently exists

**Mitigation:**
1. **Before decomposition:** Add FK constraints to monolith DB, run data quality audits, fix orphaned records
2. **During decomposition:** Implement Saga pattern for cross-service operations with explicit compensating transactions
3. **Data duplication:** Denormalize cross-service references (quote price snapshot into order at creation time)

**Alternative approach:** Use a shared database with schema-level isolation (separate schemas, same database instance) during transition. This preserves referential integrity via cross-schema FK constraints while establishing logical service boundaries. Only split to fully separate databases when cross-service query patterns are understood and the saga infrastructure is battle-tested. [Source: critical-review]

### RISK-003: completeOrder() Circular Dependency

**Likelihood: CERTAIN (5/5) | Impact: HIGH (4/5) | Score: 20**

```java
// TradeSLSBBean.java lines 322-323
TradeAction tradeAction = new TradeAction();
tradeAction.orderCompleted(userID, orderID);
```

Creates circular dependency: `TradeSLSBBean.completeOrder()` → `new TradeAction()` → JNDI lookup → `TradeSLSBBean`. The `orderCompleted()` method (lines 363-371) is a no-op (just logging). [Source: critical-review]

**Fix:** Delete the `TradeAction` instantiation. If notifications needed, publish `OrderCompleted` event via Kafka (JMS infrastructure already exists via `TradeStreamerTopic`).

### RISK-004: EJB3/DIRECT Dual-Mode Indecision

**Likelihood: HIGH (4/5) | Impact: MEDIUM (3/5) | Score: 12**

`TradeDirect.java` is 700+ lines of raw JDBC duplicating all `TradeSLSBBean` logic. `DTBroker3MDB.getTrade()` (lines 150-159) also switches modes. `TradeSLSBBean.resetTrade()` (line 615) always delegates to `TradeDirect`. [Source: critical-review]

**Resolution:**
1. **Kill `TradeDirect`** — exists for bypassing EJB container overhead, unnecessary with lightweight frameworks
2. **Exception:** `resetTrade()` uses `TradeDirect` for `NOT_SUPPORTED` transaction semantics — extract to admin/ops service
3. **Establish ADRs** for every technology choice — no dual-mode implementations

### RISK-005: JMS Tight Coupling in MDBs

**Likelihood: HIGH (4/5) | Impact: HIGH (4/5) | Score: 16**

- `DTBroker3MDB` (line 50): `@EJB private TradeSLSBLocal tradeSLSB` — direct EJB injection
- `DTStreamer3MDB` (lines 63-65): CDI event firing to WebSocket endpoints
- `TradeSLSBBean.queueOrder()` (lines 223-251): Direct JMS with hardcoded destination names
- `TradeSLSBBean.publishQuotePriceChange()` (lines 618-648): JMS topic tightly coupled to quote update logic

**Migration:**
- `TradeBrokerQueue` → Kafka `orders.pending` topic
- `TradeStreamerTopic` → Kafka `quotes.price-changes` topic
- `DTBroker3MDB` → Kafka consumer in Order Service
- `DTStreamer3MDB` → Kafka consumer feeding WebSocket gateway

### RISK-006: L2 Cache Disabled (shared-cache-mode=NONE)

**Likelihood: MEDIUM (3/5) | Impact: MEDIUM (3/5) | Score: 9**

`persistence.xml` sets `<shared-cache-mode>NONE</shared-cache-mode>`. Every JPA query hits DB. `MarketSummarySingleton` is a workaround for missing cache. [Source: critical-review]

**Migration:** Quote Service uses aggressive Redis caching (short TTLs). Order Service uses no caching (strong consistency). Account Monolith enables L2 cache for read-heavy paths.

### RISK-007: Singleton State During Strangler Fig Transition

**Likelihood: HIGH (4/5) | Impact: HIGH (4/5) | Score: 16**

During transition, monolith and microservices coexist. `MarketSummarySingleton` still runs in monolith querying same DB. `DTBroker3MDB` still consumes from same JMS queue. Two systems writing same tables = data corruption.

**Mitigation:**
1. Feature flags (LaunchDarkly or similar) for per-operation routing
2. Database CDC (Debezium) during transition — both observe same change stream
3. Read-from-new, write-to-old pattern during cutover

### RISK-008: GDPR Compliance Across Service Boundaries

**Likelihood: HIGH (4/5) | Impact: CRITICAL (5/5) | Score: 20**

PII locations: `AccountProfileDataBean` (address, email, creditCard, fullName), `AccountDataBean` (balance, login timestamps), `OrderDataBean` (trading history), `HoldingDataBean` (portfolio). Without FK constraints, `DELETE FROM accountprofileejb WHERE userid = ?` succeeds but leaves orphans.

**Mitigation — choreographed deletion saga:**
1. Account Monolith publishes `UserErasureRequested` event
2. Order Service pseudonymizes orders (replace `userID` with hash; retain for MiFID II 5-year audit)
3. Account Monolith deletes account + profile + holdings
4. Each service publishes `UserErasureCompleted` confirmation
5. Erasure Coordinator tracks completion within GDPR 30-day window
6. Audit trail logged (without PII) for compliance proof
7. Weekly automated sweep for orphaned PII

**Data residency:** EU accounts flagged at registration time. API Gateway routes by `region` claim in JWT. EU Account Monolith instance authoritative for EU users.

### RISK-009: COBOL Settlement Temporal Coupling

**Likelihood: MEDIUM (3/5) | Impact: HIGH (4/5) | Score: 12**

**Mitigation — dedicated Settlement Adapter Service:**
- Subscribes to `order.completed` Kafka events
- Accumulates completed orders throughout day
- At scheduled cutoff (e.g., 16:30 ET), generates fixed-width files in COBOL copybook format
- Transfers via SFTP; monitors for response files
- Publishes `settlement.confirmed` events
- Idempotent via unique settlement references; daily reconciliation job
- Runs in isolated namespace with egress-only network policy [Source: security]

### RISK-010: <100ms Streaming Across 3 Regions

**Likelihood: MEDIUM (3/5) | Impact: HIGH (4/5) | Score: 12**

Current path: `updateQuotePriceVolume()` → JMS Topic → `DTStreamer3MDB` → WebSocket. JMS is single-region.

**Latency budget analysis:** [Source: performance]
| Segment | Budget |
|---------|--------|
| Quote DB write + outbox | ~10ms |
| Kafka publish (US-East) | ~5ms |
| Cross-region replication (MirrorMaker 2) | 30-60ms |
| Redis update + WebSocket push | ~5-10ms |
| **Total** | **50-85ms** ✓ |

Regional breakdown: US-East clients ~10ms, EU-West ~65ms, APAC ~90ms — all within 100ms.

### Risk Summary

| # | Risk | L | I | Score | Top Mitigation |
|---|------|---|---|-------|----------------|
| 001 | TradeAction static state | 5 | 5 | 25 | Eliminate TradeAction, CQRS market summary |
| 002 | No FK constraints | 4 | 5 | 20 | Add FKs before decomposition |
| 003 | completeOrder() circular dependency | 5 | 4 | 20 | Delete no-op callback, use events |
| 008 | GDPR across service boundaries | 4 | 5 | 20 | Erasure saga + PII registry |
| 005 | JMS tight coupling | 4 | 4 | 16 | Replace with Kafka |
| 007 | Singleton state during strangler fig | 4 | 4 | 16 | Feature flags, CDC |
| 004 | EJB3/DIRECT dual-mode | 4 | 3 | 12 | Kill TradeDirect, enforce ADRs |
| 009 | COBOL temporal coupling | 3 | 4 | 12 | Dedicated adapter + reconciliation |
| 010 | <100ms cross-region streaming | 3 | 4 | 12 | Kafka MirrorMaker 2 |
| 006 | L2 cache disabled | 3 | 3 | 9 | Per-service cache strategy |

**Critical path (Score ≥ 16): RISK-001, 002, 003, 005, 007, 008 — must be addressed in Phase 0.**

---

## 4. Performance Hotspot Analysis & Latency Budgets

### 4.1 Hotspot Inventory [Source: performance]

| # | Hotspot | Location | Concern |
|---|---------|----------|---------|
| H1 | `buy()/sell()` | `TradeSLSBBean` | Single CMT transaction spanning Account debit + Order create + Quote update + JMS queue |
| H2 | `MarketSummarySingleton` | `TradeSLSBBean` | `@Schedule` every 20s, full-table scan of ALL quotes with ORDER BY |
| H3 | `updateQuotePriceVolume()` | `TradeSLSBBean` | `SELECT FOR UPDATE` + JMS publish in `REQUIRES_NEW` |
| H4 | `getClosedOrders()` | `TradeSLSBBean` | CriteriaQuery with 3-level navigation `account.profile.userID` |
| H5 | `OrdersAlertFilter` | Web tier | Creates new `TradeAction` per HTTP request, calls `getClosedOrders()` |
| H6 | `MarketSummaryWebSocket` | Web tier | Broadcasts to all sessions via `CopyOnWriteArrayList`, synchronized per-session send |

### 4.2 H1: buy()/sell() — Orchestrator Saga

**Current (Monolith): ~8-15ms** (single JTA transaction, single DB, single JVM)
```
em.find(AccountProfile)     ~1ms
em.find(Quote)              ~1ms
account.setBalance(debit)   ~1ms
em.persist(Order)           ~1ms
em.flush()                  ~2ms
queueOrder(JMS)             ~2ms
```

**After Decomposition — Orchestrator Saga: ~30ms p50, ~45ms p99**
```
[1] Order Service: Create order (PENDING)          ~3ms (local DB)
[2] Order Service → Account Monolith: Reserve funds ~8ms (network + DB)
[3] Order Service → Quote Service: Update price     ~8ms (parallel with step 2)
[4] Order Service: Confirm order (OPEN)             ~3ms (local DB)
```

**Recommendation:** Use Orchestrator Saga (Order Service as coordinator) over choreography for deterministic timeout handling. Return to client immediately (~5ms, optimistic); saga completes asynchronously (~30ms).

**Compensation flows:**
- Account debit fails → Cancel order, no quote update needed
- Quote update fails → Non-critical, order can still complete (best-effort)
- Partial failure → Order moves to `CANCELLED`, account credit issued

### 4.3 H2: MarketSummarySingleton — CQRS Materialized View

**Current: ~50-200ms every 20 seconds** (full table scan of 400 quotes, sorts, computes TSIA)

**After: Event-driven CQRS (recommended):**
```
Quote Service publishes QuotePriceChanged events → Kafka
Market Summary consumer maintains:
  - Running TSIA sum (incremental, not full scan)
  - Top/bottom gainers (sorted set in Redis)
  - Pre-computed MarketSummary JSON

Event propagation: ~5-20ms (Kafka consumer lag)
Query latency: ~1-2ms (read from Redis)
End-to-end staleness: <25ms (vs. current 20,000ms)
```

**Key insight:** The decomposed version is *better* than the monolith — event-driven updates within milliseconds vs. 20-second schedule staleness.

### 4.4 H3: updateQuotePriceVolume() — Optimistic Concurrency

**Current: ~9ms** with `SELECT FOR UPDATE` row lock held for full duration.

The `@TransactionAttribute(REQUIRES_NEW)` annotation on this method is significant: it creates a separate transaction independent of the calling buy/sell transaction. This means the quote price update persists even if the calling transaction rolls back, and the row-level lock is held for the full duration of this independent transaction (including the subsequent JMS publish to `TradeStreamerTopic`). In a microservices context, this tight coupling between the lock, the DB write, and the JMS publish must be decomposed. [Source: performance]

**After: Optimistic Concurrency + Idempotent Updates**
```
Quote Service: PUT /quotes/{symbol}/price
  - Read current version (@Version column, optimistic lock)
  - Apply price/volume delta
  - Write with version check (retry on conflict)
  - Publish QuotePriceChanged to Kafka (async, batched)
  Latency: ~5-8ms (single service, local DB)
  Conflict rate: Low (each symbol updated independently)
```

For high-contention symbols: Redis atomic `INCRBYFLOAT` for volume, compare-and-swap for price; batch updates in 100ms windows.

### 4.5 H4: getClosedOrders() — Denormalize to Eliminate Cross-Service JOINs

**Current: ~3-8ms** — CriteriaQuery with 3-table JOIN: `Order → Account → Profile → userID`

**After: Single-table query with denormalized `userID`**
```sql
SELECT o FROM Order o WHERE o.userID = :userID AND o.status = 'closed'
-- Indexed on (userID, status), no joins
-- Latency: ~2-4ms
```

`userID` is immutable per order (set at creation) — no sync concern.

### 4.6 H5: OrdersAlertFilter — Push-Based Replacement

**Current: ~4-9ms overhead per request** (new TradeAction + DB query per HTTP request; 1000 req/s = 1000 unnecessary queries/s)

**After: Redis-cached push model**
- Order Service publishes `OrderClosed` event → Kafka → Redis cache (per user, TTL 30s)
- Gateway reads from Redis: ~1ms per request
- Post-migration: upgrade to WebSocket push for zero per-request cost

### 4.7 H6: MarketSummaryWebSocket — Pub/Sub Fan-Out

**Current:** `CopyOnWriteArrayList<Session>` on single JVM; 1000 clients × 0.5ms = 500ms sequential broadcast

**After:** WebSocket connections distributed across Gateway pods:
```
Quote Service → Kafka "quote-updates" topic
  → Each Gateway pod subscribes (consumer group per pod)
  → Pod broadcasts to local sessions (~200 sessions × 0.1ms = 20ms async)
  Total capacity: N pods × 200 concurrent WebSocket clients
```

### 4.8 Consolidated Latency Budgets

**Buy Order — End-to-End:**
```
Client → Gateway (HTTP POST /orders/buy)        2ms
Gateway → Order Service (gRPC)                   3ms
Order Service: create order (PENDING)            3ms  ← DB write
Order Service → Account Monolith: reserve funds  8ms  ← gRPC + DB
Order Service → Quote Service: update price      8ms  ← parallel with above
Order Service: confirm order (OPEN)              3ms  ← DB write
Order Service → Kafka: publish events            2ms  ← async

Client-visible: ~8ms (return after order creation)
Saga completion: ~25ms (background)
Total e2e: ~31ms p50, ~45ms p99
```

**Quote Retrieval:**
```
Gateway → Redis cache hit                        1ms
  (cache miss: Gateway → Quote Service gRPC)    +5ms
Total: 3ms (hit), 8ms (miss)
```

**Market Summary Propagation:**
```
Quote update → Kafka                             5ms
Market Summary consumer                          3ms
Redis update                                     1ms
Gateway → WebSocket push                         4ms
Total: ~13ms (vs. 20,000ms monolith)
```

---

## 5. Entity Dependency Matrix & Data Ownership

### 5.1 JPA Entity Relationships (Current)

```
AccountProfileDataBean (PK: userID)
       ↑ OneToOne (LAZY)
AccountDataBean (PK: accountID, FK: PROFILE_USERID)
       ↑ OneToMany (LAZY)         ↑ OneToMany (LAZY)
OrderDataBean                 HoldingDataBean
  (PK: orderID)                (PK: holdingID)
  FK: ACCOUNT_ACCOUNTID         FK: ACCOUNT_ACCOUNTID
  FK: QUOTE_SYMBOL (EAGER)      FK: QUOTE_SYMBOL (EAGER)
  FK: HOLDING_HOLDINGID (LAZY)
       ↓ ManyToOne (EAGER)       ↓ ManyToOne (EAGER)
QuoteDataBean (PK: symbol) — standalone, no outbound FKs
```

### 5.2 Cross-Entity Access Patterns [Source: maintainability]

| Operation | Entities Accessed | Join Path | Cross-Service Call |
|-----------|------------------|-----------|-------------------|
| `buy()` | Account, Quote, Order, (Holding) | Account ← Profile.userID; Quote ← symbol | Order → Account (balance), Order → Quote (price) |
| `sell()` | Account, Holding, Quote, Order | Holding ← holdingID | Order → Account (credit), Order → Account (get holding) |
| `completeOrder()` | Order, Account, Holding, Quote | Order → account, quote | Order → Account (adjust balance, create/remove holding) |
| `getClosedOrders()` | Order | `order.userID` (denormalized) | None — local query |
| `getHoldings()` | Holding, Account | `holding.account.profile.userID` | Account Monolith only — no cross-service |
| `getMarketSummary()` | Quote (aggregate) | All quotes | Market Summary reads Redis — no live query |
| `login()/register()` | Account, AccountProfile | Account ↔ Profile | Account Monolith only |
| `getQuote()` | Quote | Direct PK lookup | Quote Service only |

### 5.3 Dependency Direction

```
             Account    Quote    Order    MarketSummary
Account        —         —        —          —
Quote          —         —        —          —
Order         READ      READ      —          —
MarketSummary  —        READ      —          —
```

**Key insight:** Quote and Account are "upstream" services with no outbound dependencies. Order depends on both. This confirms Quote Service as the lowest-risk first extraction.

### 5.4 Data Ownership

| Table | Owner | Cross-Service Access |
|-------|-------|---------------------|
| `quoteejb` | Quote Service | Order Service reads via API (or denormalized snapshot) |
| `orderejb` | Order Service | Account Monolith reads via API for order history |
| `holdingejb` | Account Monolith | Order Service writes holding references via events |
| `accountejb` | Account Monolith | Order Service reads balance via API |
| `accountprofileejb` | Account Monolith | Auth/login only |
| `keygenejb` | Decomposed per service | Migrate to per-service strategies |

### 5.5 The Holdings Problem

`HoldingDataBean` straddles domains: created/deleted by Order Service during `completeOrder()`, queried by Account Monolith for portfolio display, references both `account_accountid` and `quote_symbol`.

**Decision:** Holdings owned by Account Monolith. Order Service sends `HoldingCreated`/`HoldingDeleted` events. Eventual consistency lag acceptable for portfolio display (users already see "order processing" states). [Source: critical-review]

### 5.6 Denormalization Strategy

| Current FK | Source Service | Denormalized Into | Value |
|-----------|---------------|-------------------|-------|
| `order.ACCOUNT_ACCOUNTID` | Account Monolith | Order Service: `orderejb.userID` (string) | Set at creation (immutable) |
| `order.QUOTE_SYMBOL` | Quote Service | Order Service: `orderejb.quoteSymbol` + `quotePriceAtOrder` | Snapshot at creation |
| `holding.ACCOUNT_ACCOUNTID` | Account Monolith | Account Monolith: `holdingejb.userID` | Backfill during migration |
| `holding.QUOTE_SYMBOL` | Quote Service | Account Monolith: `holdingejb.quoteSymbol` | Already string reference |

### 5.7 Database Migration Strategy (Database-First, Code-Second) [Source: maintainability]

Migration follows a 5-phase approach per service extraction, ensuring data integrity at every step:

1. **Phase A — Schema Views:** Create database views in the monolith DB that mirror future service boundaries. This validates the decomposition without moving data. Views expose read patterns that cross boundaries, revealing hidden coupling.

2. **Phase B — CDC Setup:** Set up Change Data Capture (Debezium) on the monolith tables that will move to the new service. CDC connectors publish row-level changes to Kafka topics.

3. **Phase C — Replicate:** Create the service-specific database (e.g., `quote-db`). Populate it via CDC from the monolith. The new service reads from its own DB; the monolith remains authoritative for writes.

4. **Phase D — Dual-Write Transition:** The new service begins accepting writes. During this period, CDC maintains bidirectional sync. Shadow traffic validation compares responses from both paths.

5. **Phase E — Cut Over:** Once validated, redirect all writes to the new service. Decommission CDC pipeline for this table. Drop the table from the monolith DB (or retain read-only for safety period).

This approach is applied sequentially: Phase 1 (Quote Service) completes all 5 database phases before Phase 2 (Account) begins its database migration.

---

## 6. Service API Definitions

### 6.1 Quote Service API [Source: maintainability]

```java
public interface QuoteService {
    QuoteData getQuote(String symbol);
    List<QuoteData> getAllQuotes();
    QuoteData updateQuotePriceVolume(String symbol, BigDecimal changeFactor,
                                     double sharesTraded);
    // Streaming: publishes to Kafka topic quotes.price-changes
}
```

### 6.2 Order Service API

```java
public interface OrderService {
    OrderData buy(String userID, String symbol, double quantity, int orderProcessingMode);
    OrderData sell(String userID, Integer holdingID, int orderProcessingMode);
    OrderData completeOrder(Integer orderID);
    void cancelOrder(Integer orderID);
    List<OrderData> getOrders(String userID);
    List<OrderData> getClosedOrders(String userID);
}
```

### 6.3 Account Monolith API (Internal Modules)

```java
// Account module
public interface AccountService {
    AccountData login(String userID, String password);
    void logout(String userID);
    AccountData register(String userID, String password, String fullname,
                         String address, String email, String creditcard,
                         BigDecimal openBalance);
    AccountData getAccountData(String userID);
    AccountProfileData getAccountProfileData(String userID);
    AccountProfileData updateAccountProfile(AccountProfileData profileData);
    // Service-to-service:
    void adjustBalance(String userID, BigDecimal amount);
    Integer resolveAccountID(String userID);
}

// Portfolio module (within Account Monolith)
public interface PortfolioService {
    List<HoldingData> getHoldings(String userID);
    HoldingData getHolding(Integer holdingID);
    HoldingData createHolding(String userID, String symbol, double quantity,
                              BigDecimal purchasePrice);
    void removeHolding(Integer holdingID);
}

// Market Summary (CQRS read model)
public interface MarketSummaryService {
    MarketSummaryData getMarketSummary();
    // Consumes from Kafka topic quotes.price-changes
}
```

---

## 7. ID Generation Decomposition

### 7.1 Problem

The monolith uses shared `KEYGENEJB` table with `@TableGenerator` for all entity IDs. Both `TradeSLSBBean` (JPA) and `TradeDirect` (`KeySequenceDirect`) access this table. `allocationSize = 1000` for block allocation.

### 7.2 Per-Service Strategy [Source: maintainability]

| Service | Strategy | Rationale |
|---------|----------|-----------|
| Quote Service | Natural key (`symbol`) | Already uses symbol as PK — no change |
| Order Service | Snowflake-style IDs (timestamp + node + seq) | High write volume; globally unique without coordination; sortable |
| Account Monolith | Database sequence (`account_id_seq`, `holding_id_seq`) or UUID | Low write volume; UUID enables multi-region without coordination |

### 7.3 Migration Path

1. **During coexistence:** Each service starts sequences at `MAX(current_keygenejb_value) + 10 * allocationSize` to prevent collisions
2. **After full migration:** Decommission `KEYGENEJB` table
3. **Monitor:** Alert on any ID collisions during transition period

---

## 8. Messaging Infrastructure: JMS to Kafka

### 8.1 Current JMS Topology

| Destination | Type | Producer | Consumer | Purpose |
|------------|------|----------|----------|---------|
| `jms/TradeBrokerQueue` | Queue | `buy()/sell()` | `TradeBrokerMDB` | Async order completion |
| `jms/TradeStreamerTopic` | Topic | `updateQuotePriceVolume()` | `MarketSummaryWebSocket` | Real-time quote updates |

### 8.2 Kafka Replacement [Source: performance]

| Kafka Topic | Partitioning | Producer | Consumer(s) | Retention |
|------------|--------------|----------|-------------|-----------|
| `orders.pending` | By `orderID` | Order Service | Order saga orchestrator | 7 days |
| `orders.events` | By `accountID` | Order Service | Account Monolith (holdings), GDPR handler | 30 days |
| `quotes.price-changes` | By `symbol` (12 partitions) | Quote Service | Market Summary, Gateway (WebSocket) | 24 hours |
| `accounts.events` | By `accountID` | Account Monolith | Order Service (saga) | 30 days |
| `settlement.batch` | Single partition | Order Service | COBOL Settlement Adapter | 24 hours |

**Partitioning for `quotes.price-changes`:** 400 symbols across 12 partitions, keyed by symbol for per-symbol ordering, enables parallel consumption across Gateway pods.

### 8.3 Latency Comparison

| Path | Monolith (JMS) | Microservices (Kafka) | Delta |
|------|---------------|----------------------|-------|
| Order queue | ~2ms | ~5ms | +3ms |
| Quote broadcast | ~3ms | ~8ms | +5ms |
| End-to-end buy | ~15ms | ~30ms | +15ms |
| Market summary freshness | 20,000ms | ~25ms | **-19,975ms** |

---

## 9. Real-Time Streaming Architecture

### 9.1 Cross-Region Topology

```
Quote Service (writes, US-East primary)
       ↓ (publish via transactional outbox)
  Apache Kafka (US-East primary cluster)
       ↓ (MirrorMaker 2 / Confluent Replicator)
  ┌────────────────┬────────────────┐
  ↓                ↓                ↓
Kafka US-East    Kafka EU-West    Kafka APAC
  ↓                ↓                ↓
Redis Cache      Redis Cache      Redis Cache
  ↓                ↓                ↓
WebSocket GW     WebSocket GW     WebSocket GW
```

### 9.2 Design Details

1. **Kafka topics:** `quotes.price-changes` partitioned by symbol hash; `market-data.summary` for aggregated updates
2. **Regional replication:** MirrorMaker 2 with target <50ms replication lag
3. **Local cache:** Redis per region caches latest quote values; WebSocket gateways push from local Redis
4. **Write path:** `updateQuotePriceVolume()` writes to Quote DB and publishes via **transactional outbox pattern** (avoids dual-write) [Source: maintainability]
5. **Latency budget:** 50-85ms total (within 100ms constraint)

---

## 10. TradeDirect Resolution

### 10.1 Problem

Two parallel `TradeServices` implementations: `TradeSLSBBean` (JPA/EJB3) and `TradeDirect` (700+ lines raw JDBC). This doubles maintenance surface.

### 10.2 Resolution [Source: maintainability]

1. **Eliminate `TradeDirect`**: Each service uses single data access layer (Spring Data JPA or Jakarta Persistence). The JDBC "direct" path was a benchmarking artifact.
2. **Preserve benchmark capability**: Implement as separate benchmark harness exercising service APIs, not embedded dual-mode.
3. **Replace `TradeAction` facade**: API Gateway routes requests. No service internally switches implementations.
4. **Transaction management**: Spring `@Transactional` for local transactions; Saga pattern for cross-service; Outbox pattern for reliable event publishing.
5. **Exception — `resetTrade()`**: Needs `NOT_SUPPORTED` transaction semantics for batch DDL. Extract to dedicated admin/ops endpoint, not part of trading path.

---

## 11. GDPR Compliance Strategy

### 11.1 Data Residency

| Data Type | Service | Storage Location | Rationale |
|-----------|---------|-----------------|-----------|
| Account profiles (name, email, address, CC) | Account Monolith | EU-West only for EU users | PII — must reside in EU |
| Account balances, login counts | Account Monolith | EU-West only for EU users | Linked to EU identity |
| Trading orders (EU users) | Order Service | EU-West primary, replicated with PII stripped | Contains `userID` |
| Holdings (EU users) | Account Monolith | EU-West primary | Contains `userID` |
| Stock quotes | Quote Service | All regions | No PII |

### 11.2 Multi-Region Routing

```
EU Users → API Gateway (region=EU in JWT) → Account Monolith (EU-West) → account-db (EU-West)
Non-EU → API Gateway → Account Monolith (US-East) → account-db (US-East)
```

### 11.3 Right to Erasure Implementation

1. **Erasure Coordinator** (within Account Monolith): Receives request, publishes `user.erasure.requested` to Kafka, tracks acknowledgments
2. **Account Monolith**: Hard-delete `AccountDataBean`, `AccountProfileDataBean`, all `HoldingDataBean`
3. **Order Service**: Pseudonymize `userID` in orders (hash replacement); retain for MiFID II 5-year regulatory audit
4. **Quote Service**: No action (no PII)
5. **Settlement Adapter**: Flag future files to exclude user; issue correction to COBOL system
6. **Verification**: Coordinator confirms all acknowledgments within 30-day SLA; failed acks trigger alerts
7. **Audit**: Erasure events logged (without PII) for compliance proof; weekly automated orphaned-PII sweep [Source: security]

---

## 12. COBOL Settlement Adapter

### 12.1 Architecture [Source: maintainability]

```
Order Service
     ↓ (order.completed events via Kafka)
Settlement Adapter Service
     ↓ (generate fixed-width files at EOD cutoff)
SFTP / MQ File Transfer
     ↓
COBOL Settlement System
     ↓ (settlement confirmation files)
SFTP / MQ File Transfer
     ↓
Settlement Adapter Service
     ↓ (settlement.confirmed events)
Order Service (update status to SETTLED)
```

### 12.2 Design

1. **Outbound (EOD):** Subscribe to `order.completed` Kafka topic → accumulate throughout day → at 16:30 ET cutoff, generate fixed-width file per COBOL copybook spec → SFTP transfer → record batch ID + checksum
2. **Inbound (next morning):** Poll output directory → parse fixed-width response → publish `settlement.confirmed` per order → Order Service updates to SETTLED
3. **Error handling:** Unmatched orders trigger reconciliation alerts; partial files rejected; dead letter queue for failures; manual reconciliation dashboard
4. **File format:** Configurable mapping between service DTOs and COBOL copybook layouts (field positions, widths, EBCDIC ↔ UTF-8 encoding, padding)
5. **Idempotency:** Sequence numbers prevent duplicate submissions
6. **Security:** Runs in isolated namespace with egress-only network policy; no inbound API [Source: security]

---

## 13. Cross-Service Communication Patterns

| Pattern | Use Case | Technology |
|---------|----------|-----------|
| **Synchronous gRPC** | Quote lookups during buy/sell, account balance checks | HTTP/2 via Istio with circuit breakers |
| **Async Events** | Order completion → holding update, quote changes → market summary | Apache Kafka |
| **Orchestrator Saga** | Buy/sell transactions spanning Order + Account + Quote | Order Service as coordinator via Kafka |
| **Transactional Outbox** | Reliable event publishing without dual-write | DB outbox table + Debezium CDC |

### Buy Saga Flow (Orchestrator Pattern)

```
1. Order Service: Create order (status=PENDING)
2. Order Service → Account Monolith: Reserve funds (balance -= cost)
   - On failure: Order Service marks order CANCELLED
3. Order Service → Quote Service: Get current price (snapshot)
4. Order Service: Update order (status=PROCESSING, price=snapshot)
5. Order Service → Account Monolith: Create holding (via event)
   - On failure: Compensate → Account Monolith: Release funds
6. Order Service: Mark order COMPLETED
7. Order Service → Quote Service: Update volume (async, best-effort)
8. Event published: order.completed (consumed by Market Summary, Settlement Adapter)
```

---

## 14. Kubernetes & Istio Deployment

### 14.1 Service Mesh Configuration

**Health checks (per service):**
```yaml
livenessProbe:
  httpGet:
    path: /health/live
    port: 8080
  initialDelaySeconds: 30
  periodSeconds: 10
readinessProbe:
  httpGet:
    path: /health/ready
    port: 8080
  initialDelaySeconds: 10
  periodSeconds: 5
startupProbe:
  httpGet:
    path: /health/started
    port: 8080
  failureThreshold: 12
  periodSeconds: 5
  # Grace periods vary: Account/Quote 30s, Order 45s, Market Summary 60s
```

**Istio JWT Authentication (ingress-level):** [Source: security]
```yaml
apiVersion: security.istio.io/v1
kind: RequestAuthentication
metadata:
  name: jwt-auth
spec:
  jwtRules:
  - issuer: "https://keycloak.daytrader.svc/realms/daytrader"
    jwksUri: "https://keycloak.daytrader.svc/realms/daytrader/protocol/openid-connect/certs"
    forwardOriginalToken: true
---
apiVersion: security.istio.io/v1
kind: AuthorizationPolicy
metadata:
  name: require-trader-role
spec:
  rules:
  - from:
    - source:
        requestPrincipals: ["*"]
    when:
    - key: request.auth.claims[realm_access.roles]
      values: ["trader", "admin"]
```

**Circuit breakers (Istio DestinationRule):**
```yaml
apiVersion: networking.istio.io/v1beta1
kind: DestinationRule
metadata:
  name: order-service
spec:
  host: order-service
  trafficPolicy:
    connectionPool:
      tcp:
        maxConnections: 100
      http:
        h2UpgradePolicy: DEFAULT
        http1MaxPendingRequests: 100
        http2MaxRequests: 1000
    outlierDetection:
      consecutive5xxErrors: 5
      interval: 30s
      baseEjectionTime: 30s
      maxEjectionPercent: 50
```

**Distributed tracing:**
- OpenTelemetry Java agent auto-instrumentation
- W3C `traceparent` header propagation (Istio injects automatically)
- Export to OpenTelemetry Collector → Jaeger/Tempo
- Critical traces: buy/sell saga spans, market summary refresh cycle

### 14.2 Horizontal Pod Autoscaler

| Service | Min | Max | Scale Metric | Target |
|---------|-----|-----|-------------|--------|
| Quote Service | 3 | 20 | CPU + req/s | 60% CPU, 1000 rps |
| Order Service | 2 | 15 | CPU + Kafka consumer lag | 70% CPU |
| Account Monolith | 2 | 10 | CPU | 70% CPU |
| Market Summary | 1 | 3 | Kafka consumer lag | <1000 lag |
| Gateway | 3 | 30 | Connection count + CPU | 70% CPU |

### 14.3 Multi-Region Topology

```
US-East (Primary)                EU-West                    APAC
├── Quote Service (R/W)          ├── Quote Service (R)      ├── Quote Service (R)
├── Order Service                ├── Account Monolith (EU)  ├── Quote Cache (Redis)
├── Account Monolith (non-EU)    ├── Order Service (EU)     └── WebSocket Gateway
├── Market Summary Service       └── Quote Cache (Redis)
├── Settlement Adapter
├── Kafka Primary Cluster
├── Quote Cache (Redis)
└── WebSocket Gateway
```

### 14.4 Network Policies [Source: security]

```yaml
# Default deny all ingress
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: default-deny
spec:
  podSelector: {}
  policyTypes: [Ingress]
---
# Allow only API Gateway + Order Service → Account Monolith
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: allow-to-account
spec:
  podSelector:
    matchLabels:
      app: account-monolith
  ingress:
  - from:
    - podSelector:
        matchLabels:
          app: api-gateway
    - podSelector:
        matchLabels:
          app: order-service
```

### 14.5 Pod Security Controls [Source: security]

| Control | Implementation |
|---------|---------------|
| mTLS | Istio `PeerAuthentication` STRICT mode (mesh-wide) |
| JWT validation | Istio `RequestAuthentication` at ingress (see Section 14.1) |
| Rate limiting | Envoy rate-limit filter at Gateway (100 req/s per user) |
| Secrets | No secrets in images; K8s Secrets + Vault with dynamic credentials (1-hour TTL) |
| Image scanning | Trivy in CI/CD; block images with CRITICAL CVEs |
| Pod security | `runAsNonRoot: true`, `readOnlyRootFilesystem: true`, drop all capabilities |
| Audit logging | Structured JSON to centralized system (ELK/Loki); all auth events logged |

### 14.6 Secret Management

**Replacing hardcoded `server.xml` credentials:**
```yaml
apiVersion: external-secrets.io/v1beta1
kind: ExternalSecret
metadata:
  name: account-db-creds
spec:
  refreshInterval: 1h
  secretStoreRef:
    name: vault-backend
    kind: ClusterSecretStore
  target:
    name: account-db-creds
  data:
  - secretKey: username
    remoteRef:
      key: daytrader/account-db
      property: username
  - secretKey: password
    remoteRef:
      key: daytrader/account-db
      property: password
```

---

## 15. Zero-Downtime Migration Sequencing (Strangler Fig)

### Phase 0: Foundation & Security Hardening (Weeks 1-4)

**Goal:** Infrastructure setup + fix critical security vulnerabilities in monolith before decomposition.

**Infrastructure:**
- [ ] Deploy Kubernetes cluster with Istio across 3 regions
- [ ] Set up Kafka clusters (US-East primary, MirrorMaker 2 to EU-West/APAC)
- [ ] Set up CI/CD pipelines per service repository
- [ ] Deploy OpenTelemetry collector and Jaeger/Tempo
- [ ] Set up API Gateway (Kong or Istio Ingress)
- [ ] Containerize monolith (Liberty Docker image) and deploy to Kubernetes
- [ ] Set up Istio service mesh around monolith

**Security hardening (in monolith):**
- [ ] V1: Add bcrypt password hashing — dual-write (hash on login, store hash, keep plaintext temporarily for rollback)
- [ ] V3, V4: Remove credentials from exception messages and logs (zero-effort, high-impact)
- [ ] V5: Redact `toString()`/`toHTML()`
- [ ] V9: Move `server.xml` credentials to Liberty `configDropins` with env var substitution
- [ ] V10, V14, V15: Add basic input validation to `TradeAppServlet`
- [ ] V11: Fix `LoginValidator` thread safety

**Data integrity:**
- [ ] Add FK constraints to monolith database; fix all orphaned records
- [ ] Add comprehensive integration tests for all `TradeServices` operations
- [ ] Instrument with OpenTelemetry (distributed tracing in monolith first)

**Code cleanup:**
- [ ] Delete `TradeAction.orderCompleted()` circular call (RISK-003)
- [ ] Remove unused code paths in `TradeAction`

### Phase 1: Extract Quote Service (Weeks 5-8)

**Why first:** Zero inbound entity dependencies, highest read traffic, validates streaming infrastructure, lowest risk. [Source: maintainability, performance]

**Database migration (per Section 5.7):**
- [ ] Create schema views in monolith for quote-related tables
- [ ] Set up CDC (Debezium) on `quoteejb` table
- [ ] Create dedicated `quote-db` (Postgres), replicate via CDC
- [ ] Shadow traffic validation: compare responses from monolith and new service

**Service build-out:**
- [ ] Create Quote Service (Spring Boot/Quarkus)
- [ ] Implement REST/gRPC API: `getQuote()`, `getAllQuotes()`, `updateQuotePriceVolume()`
- [ ] Implement optimistic concurrency (`@Version`) replacing `SELECT FOR UPDATE`
- [ ] Set up Kafka producer for `quotes.price-changes` topic (transactional outbox)
- [ ] Deploy regional Redis caches and WebSocket gateways
- [ ] Deploy Market Summary as CQRS consumer (Redis-backed, replaces `MarketSummarySingleton`)

**Cutover:**
- [ ] **Strangler routing:** API Gateway routes `/quotes/*`, `/marketSummary` to new services
- [ ] Istio traffic splitting: 5% → 25% → 50% → 100%
- [ ] Verify <100ms cross-region streaming latency
- [ ] Cut over writes to Quote Service; decommission CDC pipeline

### Phase 2: Extract Account Service & Auth (Weeks 9-13)

**Why second:** GDPR compliance requires data isolation. No outbound dependencies.

- [ ] Deploy Keycloak as OIDC provider
- [ ] Formalize Account Monolith API with JWT-based auth (replacing BASIC)
- [ ] V2: Credit card encryption (AES-256-GCM + KMS) in new schema
- [ ] V6: Constant-time password verification from day one
- [ ] V7, V8: JWT auth replaces BASIC auth for all paths
- [ ] Set up EU data residency routing in API Gateway
- [ ] Migrate `accountejb` + `accountprofileejb` to EU-West DB for EU users
- [ ] Implement GDPR erasure coordinator
- [ ] Denormalize: add `userID` to `holdingejb`, backfill from account joins
- [ ] **Strangler routing:** Route `/accounts/*`, `/login`, `/register`, `/portfolio/*` to Account Monolith
- [ ] Canary deployment: 10% → 50% → 100%

### Phase 3: Extract Order Service (Weeks 14-20)

**Why last:** Most complex — requires saga orchestration, depends on all other services.

- [ ] Create Order Service with dedicated `order-db`
- [ ] Denormalize: add `userID`, `quoteSymbol`, `quotePriceAtOrder` to `orderejb`; backfill
- [ ] Implement buy/sell orchestrator saga via Kafka
- [ ] Implement compensating transactions for saga failures
- [ ] Replace JMS `TradeBrokerQueue` with Kafka `orders.pending`
- [ ] Replace `OrdersAlertFilter` with Redis-cached push model
- [ ] Deploy Settlement Adapter Service for COBOL integration
- [ ] Implement per-service ID generation (Snowflake for orders)
- [ ] **Strangler routing:** Route `/orders/*`, `/buy`, `/sell` to Order Service
- [ ] Extensive testing: order completion, partial failures, concurrent orders, settlement files

### Phase 4: Decommission Monolith Components (Weeks 21-24)

- [ ] Verify zero traffic to legacy monolith paths via Istio telemetry
- [ ] Keep monolith in read-only standby for 2 weeks as safety net
- [ ] Eliminate `TradeDirect.java` entirely
- [ ] Extract `resetTrade()` into admin/ops endpoint
- [ ] Decommission shared `KEYGENEJB` table
- [ ] Remove CDC pipelines from Phase 1-2
- [ ] V12, V13: Session-based vulnerabilities eliminated (fully stateless JWT)
- [ ] Archive monolith codebase

### Rollback Strategy

Each phase has independent rollback:
1. **Phases 1-3:** Istio traffic routing instantly redirects 100% traffic back to monolith
2. **Data rollback:** CDC pipelines maintain bidirectional sync during transition
3. **Feature flags:** Each endpoint behind feature flag; can disable per-user or globally
4. **Canary deployment:** Progressive rollout with automated rollback on error rate >1%

---

## 16. Observability & SLOs

- **SLOs:** Quote Service p99 <50ms, Order Service p99 <500ms, availability >99.9%
- **Dashboards:** Per-service RED metrics (request rate, error rate, duration)
- **Alerts:**
  - Circuit breaker open
  - Kafka consumer lag >1000
  - Saga timeout (>5s)
  - GDPR erasure SLA breach (>72 hours)
  - Cross-region replication lag >70ms
- **Runbooks:** Documented procedures for each alert, including cross-service incident response

---

## 17. Risk Mitigation Summary

| Risk | Severity | Likelihood | Mitigation |
|------|----------|-----------|------------|
| Data inconsistency during saga | High | Medium | Orchestrator saga with timeout + compensation; daily cross-DB consistency checks |
| Latency increase from cross-service calls | Medium | High | Denormalization, Redis caching (<1ms), circuit breakers, connection pooling |
| KEYGENEJB ID collisions during coexistence | High | Low | Start at `MAX + 10*allocationSize`; collision alerting |
| COBOL adapter data loss | High | Low | Checksums, idempotent batch IDs, retry with backoff, reconciliation dashboard |
| Cross-region Kafka lag >100ms | Medium | Medium | Alert at 70ms; fallback to local cache with staleness indicator |
| GDPR erasure incomplete | High | Medium | Erasure coordinator + mandatory confirmations + weekly PII sweep |
| Monolith/microservice data drift | High | Medium | CDC (Debezium) + automated consistency validation |
| Credential theft during transition | Critical | Medium | Phase 0 bcrypt migration before any service extraction |
| JWT token theft | High | Low | 15-min TTL, refresh rotation, client fingerprint binding |
| Service impersonation | High | Low | Istio mTLS + AuthorizationPolicy per endpoint |
| Team skill gap (Java EE → cloud-native) | Medium | High | Training before Phase 1; pair programming during extractions |

---

## 18. Security Improvement Summary

| Metric | Before (Monolith) | After (Microservices) |
|--------|-------------------|----------------------|
| Password storage | Plaintext | bcrypt (cost 12) |
| Credit card storage | Plaintext | AES-256-GCM + KMS |
| Authentication | HTTP BASIC | OAuth2/OIDC + JWT |
| Transport encryption | Optional HTTP/HTTPS | Mandatory Istio mTLS mesh-wide |
| Authorization model | 8 overlapping web.xml roles | 3 JWT roles + service-level policies |
| Inter-service auth | N/A (in-process) | mTLS + service JWTs + user JWT propagation |
| Input validation | None | API Gateway schema + Bean Validation DTOs |
| Secret management | Hardcoded XML | Vault + K8s External Secrets (dynamic, 1h TTL) |
| Credential logging | Passwords in exceptions | Zero credential exposure |
| Audit trail | None | OpenTelemetry structured audit logging |
| GDPR | Not addressed | EU residency + cross-service erasure orchestration |

---

## Appendix A: Dimension Analysis & Plan Comparison

### Architecture and Service Decomposition (Weight: 3)

| Aspect | Critical-Review | Maintainability | Performance | Security |
|--------|----------------|-----------------|-------------|----------|
| Service count | 3 deployment units | 6 services | 6 services | 5 services |
| Holdings placement | Account domain | Separate Portfolio Service | Separate Portfolio Service | Separate Portfolio Service |
| Market Summary | Sidecar/edge cache | Standalone service | CQRS read model (Redis) | Not detailed |
| Rationale depth | Strong (questions assumptions) | Good (bounded contexts) | Good (scaling profiles) | Security-focused only |

**Winner: Critical-Review** — Most thoughtfully justified; hybrid approach avoids over-decomposition for a domain that fits on a napkin. Performance's CQRS insight for Market Summary incorporated.

**Disagreement: 3 vs 6 services** — GENUINE TRADE-OFF. Merged plan uses critical-review's 3-unit hybrid but acknowledges that Portfolio could be extracted later if Account Monolith scaling diverges.

### Security and Compliance (Weight: 2)

| Aspect | Critical-Review | Maintainability | Performance | Security |
|--------|----------------|-----------------|-------------|----------|
| Vulnerability inventory | GDPR only | GDPR + basic | GDPR + basic | 16 specific vulns with line numbers |
| Auth architecture | Not detailed | JWT mentioned | Not detailed | Full OAuth2/OIDC + Keycloak design |
| Input validation | Not addressed | Not addressed | Not addressed | Complete analysis with remediation code |
| Network policies | Not addressed | Not addressed | Not addressed | K8s NetworkPolicy + pod security |

**Winner: Security** — Overwhelmingly. No other plan addresses application-level vulnerabilities.

### Performance and Scalability (Weight: 2)

| Aspect | Critical-Review | Maintainability | Performance | Security |
|--------|----------------|-----------------|-------------|----------|
| Latency budgets | None | None | Detailed per-hotspot | None |
| Hotspot analysis | Mentions static state | None | 6 hotspots with before/after | None |
| CQRS design | Not detailed | Mentioned | Fully specified | Not detailed |
| Scaling targets | Not detailed | HPA table | HPA table | Not detailed |

**Winner: Performance** — Concrete latency budgets and hotspot-by-hotspot analysis make this actionable.

### Data Migration and Persistence (Weight: 1)

| Aspect | Critical-Review | Maintainability | Performance | Security |
|--------|----------------|-----------------|-------------|----------|
| FK constraint issue | Critical insight | Not mentioned | Not mentioned | Not mentioned |
| Denormalization | Mentioned | Fully specified | Fully specified | Not detailed |
| ID generation | Mentioned | Per-service strategies | Not detailed | Not detailed |
| CDC strategy | Mentioned | 5-phase migration | Mentioned | Not detailed |

**Winner: Maintainability** — Most complete data strategy. Critical-review's FK insight is essential and incorporated.

### Testing and Deployment (Weight: 1)

| Aspect | Critical-Review | Maintainability | Performance | Security |
|--------|----------------|-----------------|-------------|----------|
| Phase timeline | 14-22 weeks | 30 weeks | 24 weeks | 18 weeks |
| K8s configs | Basic | YAML examples | YAML examples | Network policies + pod security |
| Rollback strategy | Not detailed | Comprehensive | Mentioned | Mentioned |
| Observability | Mentioned | SLOs + alerts | SLOs + alerts | Audit logging |

**Winner: Maintainability** for phasing/rollback; **Security** for deployment hardening. COMPLEMENTARY — both merged.

### Unique Insights Included

- **[Source: critical-review]** Hybrid architecture justification, FK constraint risk, TradeAction elimination, contrarian 3-unit recommendation, alternative approaches (distributed cache, schema-level isolation)
- **[Source: performance]** Per-hotspot latency budgets, CQRS market summary design, OrdersAlertFilter push replacement, WebSocket fan-out scaling, REQUIRES_NEW transaction semantics
- **[Source: security]** Complete 16-vulnerability inventory with line references, Keycloak OIDC design, NetworkPolicy + pod security, thread-safety fix, credential leakage remediation code, Istio RequestAuthentication YAML
- **[Source: maintainability]** Entity dependency matrix, TradeServices interface split, denormalization strategy, ID generation decomposition, 5-phase database migration strategy, rollback strategy

### Unique Insights Excluded

- **Maintainability's separate Portfolio Service:** Excluded because holdings are tightly coupled to accounts in the DB and have low independent scaling needs. Can be extracted later.
- **Maintainability's separate Market Summary Service as standalone:** Excluded in favor of performance's CQRS Redis read model, which is simpler and more performant.
- **Performance's gRPC for all inter-service communication:** Not mandated; REST with HTTP/2 via Istio is sufficient and simpler for teams transitioning from Java EE. gRPC recommended for hot paths (quote lookups).

### Weighted Scoring

| Dimension | Weight | Winner |
|-----------|--------|--------|
| Architecture | 3 | Critical-Review |
| Security | 2 | Security |
| Performance | 2 | Performance |
| Data Migration | 1 | Maintainability |
| Testing/Deployment | 1 | Maintainability + Security |

Total estimated timeline: **24 weeks** with a team of 4-6 engineers.
