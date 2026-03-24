# Merged Plan

## DayTrader 7 Monolith-to-Microservices Migration: Comprehensive Plan

---

## 1. Executive Summary

This plan decomposes the DayTrader 7 Java EE monolith into microservices, synthesizing critical architectural analysis, security hardening, performance optimization, and maintainability concerns. The decomposition is grounded in codebase analysis of `TradeSLSBBean`, `TradeDirect`, the five JPA entities, the two MDBs (`DTBroker3MDB`, `DTStreamer3MDB`), and the `MarketSummarySingleton`.

**Key architectural decisions:**

1. **4 services, not 5** — Portfolio Service is merged into Trading Service because holdings have no independent lifecycle and separating them creates unnecessary distributed transactions for every trade completion.
2. **Choreography-based saga** for buy/sell — mirrors the monolith's existing async processing model via JMS MDBs, not introducing new consistency risks.
3. **Defense-in-depth security** — replacing plaintext passwords, hardcoded credentials, and flat authorization with OAuth2/OIDC, mTLS, Vault-managed secrets, and per-service authorization.
4. **Multi-layer caching and gRPC** on the quote retrieval hot path — achieving p50 <1ms quote lookups while enabling independent scaling.
5. **GDPR compliance by design** — per-region data deployment with Istio-enforced boundaries, crypto-shredding for event stores, and orchestrated right-to-erasure.

---

## 2. Current State Analysis (Codebase-Grounded)

### 2.1 The Actual Transaction Flow (buy/sell)

From `TradeSLSBBean.java`, the buy operation executes as a **single container-managed transaction** (`@TransactionAttribute(REQUIRED)` at the class level):

```
buy(userID, symbol, quantity, orderProcessingMode):
  1. accountProfile = em.find(AccountProfileDataBean, userID)     // auth lookup
  2. account = accountProfile.getAccount()                         // account + balance
  3. quote = em.find(QuoteDataBean, symbol)                        // current price
  4. order = createOrder(account, quote, "buy", quantity)          // new OrderDataBean
  5. balance -= (quantity * quote.price + orderFee)                // debit balance
  6. account.setBalance(balance)                                   // update account
  7. if SYNCH: completeOrder(order) → createHolding()              // immediate completion
  8. if ASYNCH: em.flush() → queueOrder(orderID, twoPhase)        // JMS to DTBroker3MDB
```

**Critical observation**: Steps 1-6 are one JPA flush within one DB transaction. The monolith **already** has a partial saga-like pattern for async mode: balance is debited optimistically, and holding creation happens later via `DTBroker3MDB.onMessage()`. If `completeOrder` fails in async mode, the order stays in "open" status with balance already debited — a known inconsistency that the monolith accepts.

**Implication for decomposition**: Any saga pattern for buy/sell must be compared against the consistency model that already exists. The monolith is not fully ACID for async orders — it's closer to "local-first with deferred completion."

### 2.2 Entity Relationship Reality

| Entity | Table | Key FKs | Write Frequency |
|--------|-------|---------|-----------------|
| `AccountDataBean` | `accountejb` | FK to `accountprofileejb` | Every trade (balance), every login (loginCount) |
| `AccountProfileDataBean` | `accountprofileejb` | FK from `accountejb` | Rare (profile updates) |
| `QuoteDataBean` | `quoteejb` | None (referenced by orders, holdings) | Every trade (volume, price) |
| `OrderDataBean` | `orderejb` | FK to `accountejb`, `quoteejb`, `holdingejb` | Every trade (created + completed) |
| `HoldingDataBean` | `holdingejb` | FK to `accountejb`, `quoteejb` | Every completed buy (create), every sell (delete) |

**Critical observation**: `QuoteDataBean` has **no declared JPA relationships** — it's referenced via `@ManyToOne` from `OrderDataBean` and `HoldingDataBean`, but `QuoteDataBean` itself has no `@OneToMany` back-references. This is a natural seam, making it the cleanest extraction candidate.

`OrderDataBean` has FKs to **three other entities** across proposed service boundaries — this entity is the hardest to extract.

### 2.3 Performance-Critical Code Paths

| Path | Mix % | Current Latency | Key Bottleneck |
|------|-------|----------------|----------------|
| Quote Retrieval | 40% | ~1-2ms | No L2 cache (`shared-cache-mode=NONE`), every request hits DB |
| Market Summary (home) | 20% | Cached ~0ms; refresh ~50-200ms | Full table scan of all quotes every 20s |
| Portfolio/Holdings | 12% | ~5-15ms | JPA CriteriaQuery joining holdings→account→profile |
| Buy/Sell | 8% | ~10-50ms | `SELECT ... FOR UPDATE` on quote row serializes per-symbol trades |
| Closed Orders Alert | Every page | ~5ms + write | Read+write in same operation on every HTTP request |

[Source: performance] The `updateQuotePriceVolume()` uses `SELECT ... FOR UPDATE` (pessimistic lock on quoteejb row), creating a serialization point for all trades on the same symbol. This is critical to address in decomposition.

### 2.4 Current Security Posture (Critical Vulnerabilities)

[Source: security] The monolith has severe security issues that must be addressed during migration:

1. **Plaintext passwords**: `AccountProfileDataBean.passwd` stored as plaintext; `login()` uses `String.equals()` comparison; passwords appear in error log messages via `toString()`.
2. **Hardcoded credentials**: `server.xml` contains `password="db_password"`, `user="db_username"` in plaintext.
3. **No audit logging**: The `Log` utility class is debug-only; no structured, tamper-evident audit trail for trading operations.
4. **Flat authorization**: EJB method permissions grant `grp1`-`grp5` access to all operations — no distinction between viewing quotes (public) and executing trades (sensitive).
5. **Unauthenticated WebSocket**: `MarketSummaryWebSocket` has no auth token validation on the `@ServerEndpoint`.

### 2.5 JMS Infrastructure and Existing Async Patterns

Two JMS destinations exist:
- **TradeBrokerQueue** (Queue): Receives `neworder` commands, processed by `DTBroker3MDB` calling `completeOrder()`
- **TradeStreamerTopic** (Topic): Receives quote price updates, processed by `DTStreamer3MDB` forwarding ~5% to WebSocket clients

The async order processing path is already decoupled from order creation via JMS. Migration to Kafka replaces the broker technology, not the pattern.

### 2.6 The Account Entity Tension

[Source: maintainability] The `AccountDataBean` conflates two fundamentally different write-pattern concerns:

**Authentication/session data** (high-frequency, low-value writes): `loginCount`, `logoutCount`, `lastLogin` — incremented on every login/logout.

**Financial data** (transactionally critical): `balance`, `openBalance` — debited/credited during buy/sell.

The `login()` method both authenticates (checking password) and mutates the same row that holds the balance. This must be separated in the decomposition.

---

## 3. Service Decomposition

### 3.1 Proposed Services (4 Core + 1 Adapter)

| Service | Entities Owned | Key Operations | Scaling Profile |
|---------|---------------|----------------|-----------------|
| **Account Service** | `AccountProfileDataBean`, auth fields from `AccountDataBean` (loginCount, logoutCount, lastLogin) | register, login, logout, profile CRUD, JWT issuance | Session-bound, moderate read |
| **Quote Service** | `QuoteDataBean`, market summary computation, WebSocket streaming | getQuote, getAllQuotes, createQuote, updateQuotePriceVolume, getMarketSummary, WebSocket streaming | Read-heavy (100:1), horizontally scalable, cache-friendly |
| **Trading Service** | `OrderDataBean`, `HoldingDataBean`, financial fields from `AccountDataBean` (balance, openBalance) | buy, sell, completeOrder, cancelOrder, getOrders, getHoldings, balance queries | Write-heavy, partitionable by account |
| **Settlement Adapter** | None (stateless file processor) | EOD settlement file generation, COBOL integration | Batch, minimal resources |
| **API Gateway** | None | Routing, auth validation, response composition | Connection-heavy |

### 3.2 Why Not a Separate Portfolio Service?

This is the most debated decomposition decision. After analysis:

1. **Holdings have no independent lifecycle**: `HoldingDataBean` is created and deleted exclusively within `completeOrder()`. There is no independent holding CRUD.
2. **Separating holdings from orders creates a distributed transaction for every completed trade**: `completeOrder` updates order status AND creates/removes a holding in one transaction. Splitting these forces a saga step on every trade.
3. **The coupling metric is decisive**: In Mono2Micro methodology, classes always invoked together in runtime traces belong in the same service. `HoldingDataBean` is only accessed through `TradeSLSBBean` methods.
4. **The `order.holding_holdingid` FK stays local**: By keeping orders and holdings together, we preserve the most important FK relationship.

**When to reconsider**: If holdings queries become extremely high-volume (e.g., mobile portfolio dashboards polling every second), add a CQRS read model, not a separate service.

### 3.3 Why Market Summary Belongs in Quote Service

`MarketSummarySingleton` computes aggregates over `QuoteDataBean` data exclusively. Its sole data dependency is the quote table. Placing it within Quote Service as a CQRS read model (materialized by consuming its own `QuotePriceUpdated` events) has no cross-service dependency.

[Source: performance] The market summary computation is optimized as an event-driven in-memory sorted structure (ConcurrentSkipListMap) within Quote Service, eliminating the full table scan. TSIA is computed incrementally: `newTSIA = oldTSIA + (newPrice - oldPrice) / numQuotes` — O(1) per update. Top 5 gainers/losers are always available from map endpoints — O(1).

### 3.4 Entity Splitting Strategy for AccountDataBean

The current `AccountDataBean` is split across two services:

**In Account Service:**
```
accountID, userID (from profile), loginCount, logoutCount, lastLogin, creationDate
+ all AccountProfileDataBean fields (passwd → bcrypt hash, fullName, address, email, creditCard)
```

**In Trading Service (new `AccountBalance` entity):**
```
accountID, userID, balance, openBalance, version (optimistic lock)
```

Both services store `accountID` and `userID`. The `@OneToOne` JPA relationship is replaced by event-driven synchronization at registration time.

**Registration flow (split transaction):**

[Source: critical-review + maintainability] In the monolith, `TradeSLSBBean.register()` (lines 579-606) creates both `AccountProfileDataBean` and `AccountDataBean` in a single JTA transaction. In the decomposed system:

1. Account Service receives registration request, creates `AccountProfile` + `AccountIdentity`, generates `accountID`
2. Account Service publishes `AccountRegistered` event: `{accountId, userID, openBalance, region}`
3. Trading Service consumes event, creates `AccountBalance` with initial balance and `openBalance`
4. If Trading Service is unavailable, the event remains in Kafka and is processed when the service recovers — eventual consistency is acceptable for registration (not a hot path)

**During the migration coexistence phase**: Registration is orchestrated by the monolith, which creates the profile in Account Service via REST, then creates the financial account locally, ensuring atomicity until Trading Service is extracted.

### 3.5 Aggregate Roots per Service

- **Account Service**: `AccountProfile` (aggregate root, identified by `userID`)
- **Quote Service**: `Quote` (aggregate root, identified by `symbol`). `MarketSummary` is a derived read-model.
- **Trading Service**: `Order` (aggregate root, identified by `orderID`). `Holding` and `AccountBalance` are managed within the same bounded context.

---

## 4. Transaction Boundary Analysis for Buy/Sell

**This is the single most important architectural decision in the entire migration.**

### 4.1 Transaction Decomposition

| Step | Service | Data Modified | Consistency Requirement |
|------|---------|--------------|------------------------|
| 1. Get current price | Quote Service | None (read-only) | Can tolerate staleness (price may change) |
| 2. Reserve/debit balance | Trading Service | account_balance | Must be ACID locally |
| 3. Create order | Trading Service | order record | Must be ACID locally (same DB as balance) |
| 4. Complete order (create holding) | Trading Service | holding record, order status | Must be ACID locally (same DB) |
| 5. Update quote price/volume | Quote Service | quote record | Eventual (async) |

### 4.2 Chosen Model: Simplified Saga with Local-First Semantics

Because balance, orders, and holdings are all in the Trading Service, the buy operation is simpler than in a 5-service decomposition:

```
Buy Flow:
1. Trading Service: Validate user, fetch quote price (sync gRPC call to Quote Service
   with circuit breaker + fallback to cached price)
2. Trading Service: LOCAL ACID TRANSACTION:
   - Verify sufficient balance (conditional update — see below)
   - Debit balance
   - Create order (status: open)
   - If SYNC mode: create holding, mark order closed
3. If ASYNC mode: internal event triggers completeOrder() → creates holding
4. Trading Service: Publish OrderCompleted event to Kafka
5. Quote Service: Consumes OrderCompleted, updates price/volume asynchronously
```

**Why this is superior to a full distributed saga**: Steps 2-3 are a single local transaction. No distributed compensation is needed for the balance-order-holding interaction. The only cross-service interaction is the quote price lookup (step 1, read-only) and the quote price update (step 5, fire-and-forget).

[Source: performance] **Critical optimization — decoupling quote price update**: Moving `updateQuotePriceVolume()` out of the trade transaction eliminates the `SELECT ... FOR UPDATE` serialization bottleneck on the quote row. The trading transaction only locks its own account/order/holding rows.

[Source: performance] **Critical optimization — conditional balance update**: Replace the monolith's implicit JPA optimistic lock (read-then-write pattern) with an explicit conditional update:

```sql
UPDATE accounts_financial
SET balance = balance - :total, version = version + 1
WHERE account_id = :accountId AND balance >= :total
```

This reduces the balance debit from 2 DB round-trips (SELECT + UPDATE) to 1 (conditional UPDATE). If the UPDATE affects 0 rows, the balance is insufficient — the transaction is rolled back without a separate check. This is safe because balance, orders, and holdings share the same database.

### 4.3 Quote Price Staleness Handling

The quote price may change between lookup and execution. In the monolith, even within a single transaction, the price could be updated by a concurrent transaction (the `quoteForUpdate` named query uses `SELECT ... FOR UPDATE` to prevent this, but at a performance cost).

In the microservices version:
- Quote Service provides a "quoted price" with a short TTL (5 seconds)
- Trading Service uses the quoted price for the trade and records it in the order
- If the actual price deviates beyond a configurable threshold (e.g., 1%), the trade is rejected
- This matches real brokerage behavior and eliminates cross-service locking

### 4.4 Compensation Scenarios

| Failure | Compensation | Impact |
|---------|-------------|--------|
| Quote Service unavailable | Circuit breaker activates; use cached price (Redis, TTL 30s) | Trade proceeds with slightly stale price |
| Insufficient balance | Conditional UPDATE affects 0 rows; local transaction rolls back | No inconsistency |
| Trading Service crashes mid-transaction | DB rolls back uncommitted transaction | No inconsistency |
| Kafka publish fails (step 4) | Transactional outbox pattern ensures eventual delivery | Quote price update delayed, not lost |
| Account Service unavailable during portfolio view | Trading Service owns balance data; no dependency | No impact on trading |

---

## 5. Authentication & Authorization Architecture

### 5.1 Replacing BASIC Auth with OAuth2/OIDC

[Source: security] The current BASIC auth is fundamentally unsuitable for microservices. The target architecture:

```
┌──────────┐     ┌────────────┐     ┌──────────────────┐
│  Client  │────▶│ API Gateway│────▶│ Identity Provider │
│ (Browser/│     │ (Istio     │     │ (Keycloak)        │
│  Mobile) │◀────│  Ingress)  │◀────│                   │
│          │JWT  │            │JWT  │ OAuth2 + OIDC     │
└──────────┘     └────────────┘     └──────────────────┘
                       │ JWT propagation (mTLS between services)
          ┌────────────┼────────────┐
          ▼            ▼            ▼
    Account Svc   Trading Svc   Quote Svc
    (validates    (validates    (public data,
     JWT claims)   JWT claims)   optional auth)
```

**JWT Token Design**:
```json
{
  "sub": "uid:0",
  "iss": "https://identity.daytrader.internal",
  "aud": ["account-service", "trading-service"],
  "exp": 1711234567,
  "iat": 1711230967,
  "scope": "trade:read trade:write account:read account:write",
  "region": "eu-west",
  "roles": ["trader"],
  "account_id": 12345
}
```

- Short-lived access tokens (15 min) with refresh tokens (24 hours)
- The `region` claim enables GDPR data residency enforcement
- The `scope` claim enables fine-grained authorization (read vs write, trading vs account management)
- Token validation at each service boundary — defense in depth

### 5.2 Service-to-Service Authentication (mTLS via Istio)

```yaml
apiVersion: security.istio.io/v1
kind: PeerAuthentication
metadata:
  name: default
  namespace: daytrader
spec:
  mtls:
    mode: STRICT
```

Each microservice gets a SPIFFE identity (`spiffe://daytrader.cluster.local/ns/daytrader-eu/sa/trading-service`) via Istio Citadel. Authorization policies restrict which services can call which:

```yaml
apiVersion: security.istio.io/v1
kind: AuthorizationPolicy
metadata:
  name: trading-service-callers
  namespace: daytrader-eu
spec:
  selector:
    matchLabels:
      app: trading-service
  rules:
  - from:
    - source:
        principals:
        - "cluster.local/ns/daytrader-eu/sa/api-gateway"
    to:
    - operation:
        methods: ["POST", "GET"]
        paths: ["/api/*"]
```

### 5.3 Authorization Matrix

| Operation | Required Scope | Allowed Callers (mTLS) | Region Constraint |
|-----------|---------------|----------------------|-------------------|
| `GET /quotes/{symbol}` | None (public) | Any service, any region | None |
| `POST /trades/buy` | `trade:write` | API Gateway only | User's region |
| `GET /accounts/{id}` | `account:read` | API Gateway, Trading Svc | User's region |
| `PUT /accounts/{id}/profile` | `account:write` | API Gateway only | User's region |
| `DELETE /accounts/{id}` (erasure) | `account:admin` | API Gateway only (admin) | User's region |
| `POST /admin/resetTrade` | `admin:write` | API Gateway (admin role) | Any |

---

## 6. Secret Management

### 6.1 HashiCorp Vault on Kubernetes

[Source: security] Replace all hardcoded credentials with dynamic secrets:

```yaml
# Pod annotation for secret injection
vault.hashicorp.com/agent-inject: "true"
vault.hashicorp.com/role: "trading-service"
vault.hashicorp.com/agent-inject-secret-db: "database/creds/trading-service-db"
```

**Secret Categories and Rotation**:

| Secret Type | Storage | Rotation | Access |
|-------------|---------|----------|--------|
| Database credentials | Vault dynamic secrets | Every 1 hour (auto) | Per-service role |
| JWT signing keys | Vault transit engine | Every 30 days | Identity Provider only |
| mTLS certificates | Istio Citadel (auto) | Every 24 hours | Automatic via Istio |
| SFTP client certs (settlement) | Vault PKI engine | Every 90 days | Settlement Adapter only |
| Kafka credentials | Vault dynamic secrets | Every 1 hour | Per-service role |
| Per-user encryption keys (crypto-shredding) | Vault transit engine | Never rotated | Account Service only |

**Vault Policy Example** (Trading Service):
```hcl
path "database/creds/trading-service-db" {
  capabilities = ["read"]
}
path "secret/data/trading-service/*" {
  capabilities = ["read"]
}
path "database/creds/account-service-db" {
  capabilities = ["deny"]
}
```

---

## 7. Encryption Strategy

### 7.1 Encryption in Transit

| Communication Path | Encryption | Managed By |
|-------------------|------------|------------|
| Client → API Gateway | TLS 1.3 (public cert) | cert-manager + Let's Encrypt |
| Gateway → Services | mTLS (Istio) | Istio Citadel (auto-rotated) |
| Service → Service | mTLS (Istio) | Istio Citadel |
| Service → Database | TLS (server cert) | Vault PKI |
| Service → Kafka | mTLS | Vault PKI |
| Settlement Adapter → COBOL | SFTP (mutual cert) | Vault PKI |
| WebSocket (market data) | WSS (TLS) | cert-manager |

### 7.2 Encryption at Rest

| Data Store | Encryption | Key Management |
|-----------|------------|----------------|
| PostgreSQL databases | AES-256 (TDE) + column-level for PII | Vault transit engine |
| Kafka topics | Disk encryption (LUKS) + field-level for PII | Vault transit engine |
| Settlement files (staging) | AES-256-GCM | Vault dynamic key |
| Audit log storage (S3) | SSE-KMS | Cloud KMS |

**Column-Level Encryption for PII** (Account Service): `passwd` (bcrypt hash), `creditCard`, `email`, and `address` fields are encrypted at the application level using Vault's transit engine before persistence. This provides defense-in-depth beyond TDE.

---

## 8. Inter-Service Communication Design

### 8.1 Communication Pattern Selection

| Call Path | Pattern | Protocol | Latency Budget | Justification |
|-----------|---------|----------|----------------|---------------|
| Gateway → Quote Service (getQuote) | Sync | gRPC unary | <5ms | Hot path (40% of mix), strongly typed, cache-friendly |
| Gateway → Account Service (login) | Sync | REST/JSON | <50ms | Lower frequency, compatibility with web clients |
| Trading → Quote Service (price lookup) | Sync | gRPC unary | <5ms | Hot path, cached at Quote Service |
| Trading → Quote Service (price update) | Async | Kafka event | N/A | Decouples trade from price update, eliminates FOR UPDATE contention |
| Quote Service → clients (streaming) | Async | WebSocket/SSE | <100ms intra-region | Fan-out to regional clients |
| Account → Trading (registration) | Async | Kafka event | N/A | AccountRegistered → creates AccountBalance |
| Closed orders alert | Async | Kafka + Redis | N/A | Eliminates per-request DB query from OrdersAlertFilter |

### 8.2 gRPC Service Definitions (Hot Path)

```protobuf
service QuoteService {
  rpc GetQuote(QuoteRequest) returns (QuoteResponse);           // <5ms
  rpc GetQuotes(QuotesRequest) returns (QuotesResponse);        // batch, <10ms
  rpc StreamQuotes(StreamRequest) returns (stream QuoteUpdate); // server streaming
}

service TradingService {
  rpc Buy(BuyRequest) returns (OrderResponse);                  // <50ms
  rpc Sell(SellRequest) returns (OrderResponse);                // <50ms
  rpc GetHoldings(HoldingsRequest) returns (HoldingsResponse);  // <15ms
  rpc GetOrders(OrdersRequest) returns (OrdersResponse);        // <20ms
}
```

### 8.3 REST API Contracts

**Quote Service:**
```
GET  /api/v1/quotes/{symbol}          → QuoteResponse
GET  /api/v1/quotes                   → List<QuoteResponse>
GET  /api/v1/quotes/market-summary    → MarketSummaryResponse
PUT  /api/v1/quotes/{symbol}/price    → QuoteResponse (internal only)
WS   /ws/quotes/stream                → Server-push quote updates (authenticated via WSS token)
```

**Account Service:**
```
POST /api/v1/accounts                 → AccountResponse (register)
POST /api/v1/accounts/{userID}/login  → LoginResponse (JWT)
POST /api/v1/accounts/{userID}/logout → void
GET  /api/v1/accounts/{userID}        → AccountResponse
GET  /api/v1/accounts/{userID}/profile → ProfileResponse
PUT  /api/v1/accounts/{userID}/profile → ProfileResponse
DELETE /api/v1/accounts/{userID}      → void (GDPR erasure)
```

**Trading Service:**
```
POST /api/v1/trades/buy               → OrderResponse
POST /api/v1/trades/sell              → OrderResponse
GET  /api/v1/trades/orders?accountId= → List<OrderResponse>
GET  /api/v1/trades/holdings?accountId= → List<HoldingResponse>
GET  /api/v1/trades/balance/{userID}  → BalanceResponse
```

### 8.4 Event Contracts (Kafka Topics)

```
quotes.price-updated      → { symbol, price, volume, timestamp }
trading.order-completed   → { orderId, accountId, symbol, type, quantity, price, holdingId }
trading.order-cancelled   → { orderId, accountId, reason }
accounts.registered       → { accountId, userID, openBalance, region }
accounts.user-deletion    → { userId, requestTimestamp }
accounts.user-erased      → { userId, serviceId, timestamp }
audit.events              → { event_id, timestamp, service, action, actor, resource, outcome }
```

### 8.5 Circuit Breaker Configuration

| Call Path | Timeout | Failure Threshold | Recovery | Fallback |
|-----------|---------|-------------------|----------|----------|
| Trading → Quote (price lookup) | 500ms | 5 failures in 10s | 30s half-open | Use cached price (Redis, TTL 30s) |
| Gateway → any service | 3000ms | 10 failures in 30s | 60s half-open | Return 503 with retry-after header |

```yaml
apiVersion: networking.istio.io/v1beta1
kind: DestinationRule
metadata:
  name: quote-service
spec:
  host: quote-service
  trafficPolicy:
    connectionPool:
      tcp:
        maxConnections: 1000
      http:
        h2UpgradePolicy: UPGRADE  # HTTP/2 for gRPC
        maxRequestsPerConnection: 100
    outlierDetection:
      consecutiveErrors: 5
      interval: 10s
      baseEjectionTime: 30s
      maxEjectionPercent: 50
```

### 8.6 End-to-End Latency Budget for Buy Operation

[Source: performance]

```
Client request (network)         ~20ms
Gateway routing                  ~1ms
Auth token validation            ~2ms  (cached JWT verification)
Trading Service:
  Get account+balance (local DB) ~3ms
  Get quote (gRPC to Quote Svc)  ~5ms  (with cache hit)
  DB transaction (INSERT+UPDATE) ~10ms
  Kafka produce (trade event)    ~5ms
Response serialization           ~1ms
Client response (network)        ~20ms
─────────────────────────────────
Total                            ~67ms
```

---

## 9. Caching Strategy

### 9.1 Multi-Layer Cache Architecture

[Source: performance]

```
Quote Retrieval Path:
Client → Istio Ingress → Quote Service (gRPC or REST)
                          │
                          +→ L1: In-process Caffeine cache (TTL: 1s)
                          │     HIT → return immediately (<1ms)
                          │
                          +→ L2: Redis cluster (TTL: 5s)
                          │     HIT → return, populate L1 (<2ms)
                          │
                          +→ L3: PostgreSQL read replica
                                  HIT → return, populate L1+L2 (<5ms)
```

**Cache invalidation via events**: When `updateQuotePriceVolume()` writes a new price, it publishes a Kafka event. Quote Service pods consume this event and invalidate their L1 cache entry. Redis is updated with the new value, giving sub-second cache freshness for actively traded symbols.

### 9.2 Cache Configuration by Data Type

| Data | Cache Location | TTL | Invalidation | Max Entries | Hit Rate Target |
|------|---------------|-----|--------------|-------------|----------------|
| Quote (by symbol) | L1 Caffeine + L2 Redis | 1s / 5s | Kafka event on price change | 2000 / 10000 | >90% |
| Market Summary | L1 Caffeine (Quote Svc) | N/A (event-driven) | Recomputed per event | 1 | 100% |
| Account Profile | L1 Caffeine (Account Svc) | 60s | On profile update (rare) | 5000 | >95% |
| Holdings | No cache | N/A | N/A | N/A | N/A (changes every trade) |
| JWT validation | L1 Caffeine (Gateway) | Token expiry | On logout event | 10000 | >99% |

### 9.3 Cache Stampede Prevention

- **Caffeine `LoadingCache`**: Built-in coalescing — only one thread loads a missing entry while others wait
- **Redis `SETNX`-based lock**: Distributed lock with 100ms TTL prevents thundering herd on popular symbols
- **Stale-while-revalidate**: Serve expired cached value while refreshing asynchronously in background

### 9.4 OrdersAlertFilter Optimization

[Source: performance] The current `OrdersAlertFilter` calls `getClosedOrders()` on **every HTTP request**, executing a query + update loop — a significant performance tax.

**Solution**: Trading Service publishes `OrderClosed` events to Kafka. The API Gateway maintains a per-user Redis sorted set of pending closed order IDs. On page load, check Redis — no DB query. When user acknowledges, remove from Redis and call Trading Service to mark as 'completed'.

---

## 10. Data Strategy

### 10.1 Database-per-Service

| Service | Database | Justification |
|---------|----------|---------------|
| Account Service | PostgreSQL (per-region for GDPR) | Transactional PII data, regional residency |
| Quote Service | PostgreSQL + Redis cache | Read-heavy, Redis for sub-ms hot path |
| Trading Service | PostgreSQL with transactional outbox | High write volume, event publishing must be atomic |
| Settlement Adapter | No persistent store (stateless) | Reads from Kafka, generates files |

### 10.2 Schema Design

**Quote Service Database:**
```sql
CREATE TABLE quotes (
    symbol VARCHAR(10) PRIMARY KEY,
    company_name VARCHAR(250),
    volume DOUBLE PRECISION NOT NULL DEFAULT 0,
    price NUMERIC(14,2),
    open_price NUMERIC(14,2),
    low NUMERIC(14,2),
    high NUMERIC(14,2),
    price_change DOUBLE PRECISION NOT NULL DEFAULT 0,
    last_updated TIMESTAMP DEFAULT NOW()
);
```

**Trading Service Database:**
```sql
CREATE TABLE accounts_financial (
    account_id BIGINT PRIMARY KEY,
    user_id VARCHAR(250) NOT NULL UNIQUE,
    balance NUMERIC(14,2) NOT NULL,
    open_balance NUMERIC(14,2) NOT NULL,
    version INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE orders (
    order_id BIGINT PRIMARY KEY,  -- Snowflake ID
    order_type VARCHAR(10) NOT NULL,
    order_status VARCHAR(20) NOT NULL,
    open_date TIMESTAMP NOT NULL,
    completion_date TIMESTAMP,
    quantity DOUBLE PRECISION NOT NULL,
    price NUMERIC(14,2),
    order_fee NUMERIC(14,2),
    account_id BIGINT NOT NULL REFERENCES accounts_financial(account_id),
    symbol VARCHAR(10) NOT NULL,  -- denormalized
    holding_id BIGINT             -- local FK
);
CREATE INDEX idx_orders_account ON orders(account_id);
CREATE INDEX idx_orders_status ON orders(order_status);

CREATE TABLE holdings (
    holding_id BIGINT PRIMARY KEY,  -- Snowflake ID
    purchase_price NUMERIC(14,2),
    quantity DOUBLE PRECISION NOT NULL,
    purchase_date TIMESTAMP,
    account_id BIGINT NOT NULL REFERENCES accounts_financial(account_id),
    symbol VARCHAR(10) NOT NULL  -- denormalized
);
CREATE INDEX idx_holdings_account ON holdings(account_id);
```

**Account Service Database:**
```sql
CREATE TABLE account_profiles (
    user_id VARCHAR(250) PRIMARY KEY,
    password_hash VARCHAR(250) NOT NULL,  -- bcrypt, NOT plaintext
    full_name VARCHAR(250),
    address VARCHAR(250),
    email VARCHAR(250),
    credit_card VARCHAR(250),  -- encrypted via Vault transit
    created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE account_sessions (
    user_id VARCHAR(250) PRIMARY KEY REFERENCES account_profiles(user_id),
    account_id BIGINT NOT NULL,
    login_count INTEGER NOT NULL DEFAULT 0,
    logout_count INTEGER NOT NULL DEFAULT 0,
    last_login TIMESTAMP
);
```

### 10.3 The Key Generation Problem and Solution

[Source: maintainability] The monolith uses a shared `KEYGENEJB` table with `allocationSize=1000` for `accountID`, `orderID`, `holdingID`.

**During migration (coexistence phase):** Keep `KEYGENEJB` in a shared coordination database accessible to both monolith and microservices. Microservices use a lightweight key-range reservation service allocating blocks from the same table, preserving Integer PKs and avoiding breaking existing foreign references.

**Post-migration:** Migrate to **Snowflake IDs** (64-bit):
- `[41 bits timestamp][10 bits service-instance-id][13 bits sequence]`
- Each service instance generates IDs independently — no coordination
- Monotonically increasing (preserves B-tree index locality)
- No collision across instances (instance-id from Kubernetes pod ordinal)
- Fits in `BIGINT` column — single-column type change, done incrementally

**Why not UUIDs:** Existing schema uses `INTEGER` PKs. UUIDs (128-bit) fragment B-tree indexes and require schema changes to all FK columns simultaneously. Snowflake IDs fit in `BIGINT`.

### 10.4 Cross-Service Data References

JPA relationships crossing service boundaries become denormalized foreign keys:

| Current JPA Relationship | Microservice Resolution | Trade-off |
|---|---|---|
| `order.account_accountid` → Account | Store `accountId` + `userId` as denormalized fields. Validated during registration event. | Orphaned orders possible if account deleted — handled by GDPR erasure workflow |
| `order.quote_symbol` → Quote | Store `symbol` as denormalized string. Symbols are natural keys and immutable. | No downside |
| `order.holding_holdingid` → Holding | Local FK preserved — both in Trading Service | **Key benefit of merging holdings with orders** |

Named queries that navigated cross-entity paths (e.g., `WHERE o.account.profile.userID = :userID`) become direct queries: `WHERE o.user_id = :userID`.

### 10.5 The Reporting Problem

`RunStatsDataBean` runs queries JOINing across all tables. In decomposed system:

**Solution: Dedicated analytics database.** Each service publishes change events to Kafka. A Kafka Connect sink writes all events into a single analytical store (PostgreSQL read replica or ClickHouse). Reporting queries run against this store. Eventually consistent (seconds behind) but sufficient for benchmarking and admin dashboards.

---

## 11. Data Migration Approach

### 11.1 Phased Migration with Expand-Contract Pattern

**Phase 1: Shadow database population**
- Deploy new service databases alongside monolith
- Use Debezium CDC to replicate from monolith's tables into service-specific databases
- Validate: reconciliation job compares row counts and checksums nightly

**Phase 2: Dual-write verification**
- New services write to their own DB; CDC also writes from monolith DB
- Compare both copies; alert on divergence
- This catches bugs in service logic before cutover

**Phase 3: Cutover**
- Route traffic to new service
- Stop CDC from monolith → service DB
- Service DB is now source of truth
- Keep monolith DB as read-only backup for 30 days

### 11.2 The Mid-Migration Coexistence Problem

[Source: critical-review] During the coexistence period, some requests go to the monolith and some to new services. The monolith must expose the same API contract that microservices implement. This requires an **anti-corruption layer** — a REST adapter wrapping the monolith's EJB methods.

The existing `TradeAction` class already selects between EJB3 and JDBC modes. We extend this with a `MICROSERVICE` mode:

```java
if (TradeConfig.runTimeMode == TradeConfig.MICROSERVICE) {
    trade = new TradeMicroserviceClient(); // REST client calling microservices
}
```

### 11.3 Database Schema Migration

Each phase uses the **expand-contract** pattern:
1. **Expand**: Add new columns/tables to monolith DB without removing old ones
2. **Migrate**: CDC copies data to new service DB, both kept in sync
3. **Contract**: After cutover, decommission monolith tables

During expand: monolith JPA entities remain backward-compatible — no column renames, no type changes, new columns with defaults or nullable.

---

## 12. Real-Time Market Data Streaming

### 12.1 Architecture

```
Quote Service (US-East, primary writer)
    │
    │ produce QuotePriceUpdated events
    ▼
Kafka US-East (topic: quotes.price-updates)
    │
    ├── MirrorMaker 2 ──► Kafka EU-West ──► Quote Service EU-West (read replica)
    │                                            │
    │                                            ▼
    │                                       WebSocket/SSE → EU clients
    │
    └── MirrorMaker 2 ──► Kafka APAC ──► Quote Service APAC (read replica)
                                              │
                                              ▼
                                         WebSocket/SSE → APAC clients
```

### 12.2 Latency Budget Analysis

| Segment | Latency | Notes |
|---------|---------|-------|
| Price change → Kafka produce (US-East) | 2-5ms | Async batched producer, `linger.ms=5` |
| Kafka → consumer (same region) | 2-5ms | Local network |
| Consumer → WebSocket push | 1-2ms | In-memory |
| **Total US-East (intra-region)** | **~12-27ms** | Well within 100ms |
| MirrorMaker 2 US→EU | 40-60ms | Transatlantic network |
| **Total EU-West** | **~52-87ms** | Within 100ms budget |
| MirrorMaker 2 US→APAC | 60-80ms | Transpacific network |
| **Total APAC** | **~72-107ms** | **Tight — may exceed 100ms** |

### 12.3 APAC Latency Mitigation

[Source: critical-review + performance] The US→APAC path approaches or exceeds 100ms due to physics. Options:

1. **Direct producer fan-out**: Quote Service produces directly to all 3 regional Kafka clusters, eliminating MirrorMaker consumer-producer overhead (~10ms savings)
2. **Premium network tier**: AWS Global Accelerator or GCP Premium Tier for inter-region traffic
3. **Accept p99 > 100ms for APAC**: Define <100ms as intra-region SLA. Document APAC latency honestly. p95 <100ms achievable; p99 may reach ~150ms.

**Recommendation**: Option 3 with option 1 as optimization. The <100ms requirement is physically impossible for cross-region from US-East to APAC at p99.

### 12.4 WebSocket Scaling

The monolith's `MarketSummaryWebSocket` uses a static `CopyOnWriteArrayList<Session>` — doesn't scale beyond one JVM.

**Microservice approach**:
- Each Quote Service pod handles up to 10,000 WebSocket connections (tuned via OS fd limits and Netty event loops)
- Each pod independently reads from Kafka and pushes to its own connected clients
- No inter-pod communication needed
- Horizontal scaling: add pods as connection count grows
- Istio session affinity (consistent hashing on client IP) for WebSocket upgrade routing

### 12.5 Kafka Topic Design

```
Topics:
  trading.order-completed    # Partitioned by symbol (compact, 7d retention)
  quotes.price-updates       # Partitioned by symbol (compact)
  quotes.price-stream        # Regional streaming, 1h retention
  accounts.events            # Partitioned by userID
  audit.events               # Partitioned by service, long retention
```

**Partition strategy for `quotes.price-updates`**: Partition by symbol hash. With 10,000 quotes and 32 partitions, each partition handles ~312 symbols. All updates for a given symbol are ordered (important for price consistency).

---

## 13. GDPR Compliance Strategy

### 13.1 Data Residency Architecture

| Service | EU User Deployment | Non-EU User Deployment |
|---------|-------------------|----------------------|
| Account Service | EU-West (exclusive) | US-East / APAC |
| Trading Service | EU-West (exclusive) | US-East / APAC |
| Quote Service | All regions (not PII) | All regions |
| Settlement Adapter | Per-region | Per-region |

**Routing mechanism**: Istio VirtualService with header-based routing using JWT `region` claim:
```yaml
apiVersion: networking.istio.io/v1beta1
kind: VirtualService
metadata:
  name: account-service-routing
spec:
  hosts: ["account-service"]
  http:
  - match:
    - headers:
        x-data-region:
          exact: "EU"
    route:
    - destination:
        host: account-service-eu
  - route:
    - destination:
        host: account-service-us
```

**Data Residency Enforcement**: [Source: security] Istio `AuthorizationPolicy` prevents EU Account Service pods from communicating with non-EU database endpoints. Automated compliance tests verify EU data never reaches non-EU endpoints.

**Data Tagging**: [Source: critical-review] Each PII-containing record carries a `dataRegion` field (enum: `EU_WEST`, `US_EAST`, `APAC`). Middleware rejects writes where `dataRegion` doesn't match the deployment region.

### 13.2 Right to Erasure

**Data inventory per service:**

| Service | PII Fields | Erasure Action |
|---------|-----------|----------------|
| Account Service | `fullName`, `address`, `email`, `creditCard`, `passwd`, `userID` | Hard delete account + profile. Retain anonymized audit log entry. |
| Trading Service | `accountId`, `userId` on orders/holdings | Pseudonymize: replace with `ERASED-{hash}`. Retain order structure for MiFID II (5-year retention). |
| Quote Service | None | No action |
| Kafka topics | `userId` in event payloads | Crypto-shredding: delete per-user encryption key from Vault, rendering events unreadable |
| Settlement files | `accountId` | Files already delivered to COBOL system documented in GDPR data processing agreement. Adapter excludes erased users from future files. |

**Erasure orchestration**: Account Service receives deletion request → validates identity → emits `UserDeletionRequested` event. Each service processes independently and emits `UserDataErased` confirmation. Account Service tracks completions. Timeout after 72 hours triggers alert for manual intervention.

### 13.3 Crypto-Shredding for Event Stores

[Source: security] All user PII in Kafka event streams is encrypted with a per-user key stored in Account Service (via Vault transit engine). Erasure deletes the key, rendering all historical events unreadable without actual deletion — critical for maintaining event sourcing integrity while satisfying GDPR.

---

## 14. Audit Logging and Non-Repudiation

### 14.1 Audit Architecture

[Source: security]

```
┌─────────────┐  ┌─────────────┐  ┌─────────────┐
│Account Svc  │  │Trading Svc  │  │Quote Svc    │
│ Audit Event │  │ Audit Event │  │ Audit Event │
│ Emitter     │  │ Emitter     │  │ Emitter     │
└──────┬──────┘  └──────┬──────┘  └──────┬──────┘
       │                │                │
       ▼                ▼                ▼
┌───────────────────────────────────────────────┐
│         Kafka Audit Topic (append-only)        │
│  Replicated across regions, encrypted at rest  │
└────────────────────┬──────────────────────────┘
                     ▼
┌───────────────────────┐     ┌──────────────────┐
│ Audit Log Consumer    │────▶│ Immutable Storage │
│                       │     │ (S3 Object Lock / │
│                       │     │  WORM)            │
└───────────────────────┘     └──────────────────┘
```

**Audit Event Schema:**
```json
{
  "event_id": "uuid-v7",
  "timestamp": "2026-03-24T05:57:50.000Z",
  "service": "trading-service",
  "action": "TRADE_EXECUTED",
  "actor": { "user_id": "uid:42", "ip_address": "10.0.1.15", "session_id": "sess-abc123" },
  "resource": { "type": "order", "id": "12345",
    "details": { "order_type": "buy", "symbol": "AAPL", "quantity": 100, "price": "150.00" }
  },
  "outcome": "SUCCESS",
  "correlation_id": "trace-xyz789",
  "region": "eu-west"
}
```

**Regulatory compliance**: MiFID II (EU) trade record retention for 5+ years. SEC Rule 17a-4 (US) non-rewritable storage via S3 Object Lock. Each service signs audit events with its service identity key for non-repudiation.

---

## 15. Legacy COBOL Settlement Integration

### 15.1 Adapter Design

```
Trading Service
    │ OrderCompleted events (Kafka)
    ▼
Settlement Adapter (Kafka consumer)
    │ Accumulates completed orders throughout the day
    │ At scheduled time (e.g., 17:00 ET):
    ▼
Fixed-Width File Generator
    │ Writes encrypted files to SFTP
    ▼
COBOL Settlement System
    │ Processes overnight, returns response file
    ▼
Settlement Adapter (file watcher)
    │ Parses response, emits SettlementCompleted events
    ▼
Trading Service (updates order records)
```

### 15.2 File Format Specification

```
Positions  Field               Type          Length
001-012    Order ID            Numeric       12
013-024    Settlement Ref ID   Alphanumeric  12  (pseudonymized, not real accountId)
025-032    Symbol              Alphanumeric  8
033-033    Side (B/S)          Alpha         1
034-046    Quantity            Numeric       13 (10.3)
047-062    Price               Numeric       16 (13.3)
063-078    Total Amount        Numeric       16 (13.3)
079-086    Trade Date          Date          8 (YYYYMMDD)
087-094    Settlement Date     Date          8 (YYYYMMDD)
095-100    Status              Alpha         6
```

### 15.3 Security Controls

[Source: security]
1. **Encryption at Rest**: Files encrypted with AES-256-GCM; key from Vault with short TTL
2. **Encryption in Transit**: SFTP with mutual certificate authentication (no password-based SFTP)
3. **PGP Signing**: Each file is PGP-signed for non-repudiation
4. **Pseudonymization**: Account IDs replaced with opaque settlement reference IDs; mapping table encrypted in adapter's store
5. **File Integrity**: SHA-256 checksums accompany each file
6. **Network Isolation**: Settlement Adapter pod in dedicated namespace; NetworkPolicy restricts egress to SFTP endpoint and Kafka only
7. **Audit Trail**: Every file generation and transfer logged with timestamp, file hash, record count, transfer status

### 15.4 Error Handling

- **File delivery failure**: Retry with exponential backoff. Alert after 3 failures. Settlement is T+2 so there's buffer.
- **Malformed response file**: Parse errors logged with full file content. Manual investigation required.
- **Missing settlements**: Reconciliation compares orders sent vs settlements received. Orphaned orders after T+3 trigger alerts.
- **Adapter failure**: Replays from Kafka offset. Idempotency ensured by checking order ID against already-processed orders.

### 15.5 Encapsulation

The adapter is the only component that knows the COBOL file format. If the format changes, only the adapter changes. Trading Service emits standard `OrderCompleted` events — it doesn't know about the settlement mechanism. [Source: maintainability] This anti-corruption layer ensures format changes never cascade to trading services.

---

## 16. Kubernetes + Istio Deployment

### 16.1 Resource Sizing and Autoscaling

| Service | CPU Req/Limit | Memory Req/Limit | Min/Max Replicas | HPA Trigger |
|---------|-------------|-----------------|-----------------|-------------|
| Quote Service | 500m/1000m | 512Mi/1Gi | 3/20 | CPU >60%, RPS >1000/pod |
| Trading Service | 1000m/2000m | 1Gi/2Gi | 3/10 | CPU >70%, Kafka lag >1000 |
| Account Service | 250m/500m | 256Mi/512Mi | 2/6 | CPU >60% |
| Settlement Adapter | 250m/250m | 256Mi/512Mi | 1/2 | N/A (batch) |
| API Gateway (BFF) | 500m/1000m | 512Mi/1Gi | 3/15 | CPU >60%, RPS >2000/pod |

**HPA Configuration Example:**
```yaml
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: quote-service-hpa
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: quote-service
  minReplicas: 3
  maxReplicas: 20
  metrics:
  - type: Resource
    resource:
      name: cpu
      target:
        type: Utilization
        averageUtilization: 60
  - type: Pods
    pods:
      metric:
        name: http_requests_per_second
      target:
        type: AverageValue
        averageValue: "1000"
  behavior:
    scaleUp:
      stabilizationWindowSeconds: 30
      policies:
      - type: Pods
        value: 2
        periodSeconds: 60
    scaleDown:
      stabilizationWindowSeconds: 300
```

### 16.2 Health Checks

Every service implements:
- **Liveness probe**: `/health/live` — process running, not deadlocked
- **Readiness probe**: `/health/ready` — DB connected, Kafka consumer active
- **Startup probe**: `/health/started` — JVM bootstrap complete (important for startup time)

```yaml
readinessProbe:
  httpGet:
    path: /health/ready
    port: 8080
  initialDelaySeconds: 10
  periodSeconds: 5
livenessProbe:
  httpGet:
    path: /health/live
    port: 8080
  initialDelaySeconds: 30
  periodSeconds: 10
```

### 16.3 JVM Tuning for Containers

[Source: performance]
```
# Common flags
-XX:+UseContainerSupport
-XX:MaxRAMPercentage=75.0
-XX:InitialRAMPercentage=50.0
-XX:+UseG1GC
-XX:MaxGCPauseMillis=50
-XX:+UseStringDeduplication

# Trading Service (larger heap for transaction state)
-Xss256k

# Quote Service with WebSocket (off-heap for Netty buffers)
-XX:MaxDirectMemorySize=512m
-Dio.netty.allocator.type=pooled
```

### 16.4 Connection Pool Sizing

| Service | DB Pool Size | Formula | Notes |
|---------|-------------|---------|-------|
| Quote Service | 20 per pod | `(2 * CPU cores) + 1` | Read-only, fast queries |
| Trading Service | 30 per pod | `(2 * cores) + spindle_count` | Writes need more for lock waits |
| Account Service | 10 per pod | Minimal | Most requests served from cache |

### 16.5 Observability Stack

```
OpenTelemetry Collector
  ├── Traces → Jaeger/Tempo (distributed trace visualization)
  ├── Metrics → Prometheus → Grafana dashboards
  │     - Request latency histograms per service
  │     - Kafka consumer lag per partition
  │     - Cache hit ratios (Caffeine + Redis)
  │     - DB connection pool utilization
  │     - WebSocket connection count per pod
  │     - JVM GC pause times
  │     - Circuit breaker state (open/closed/half-open)
  └── Logs → Loki (structured JSON logs with trace IDs)
```

**Key Grafana dashboards**:
1. "Trading Hot Path" — end-to-end latency from gateway to trade completion, broken down by segment
2. "Quote Cache Effectiveness" — hit rates at L1 (Caffeine), L2 (Redis), L3 (DB)
3. "Regional Streaming Latency" — time from price update to WebSocket delivery per region
4. "Kafka Health" — producer/consumer rates, lag, partition distribution

### 16.6 Pod Security

[Source: security]
- Container images: Signed (cosign/Sigstore), scanned (Trivy), distroless base
- Pod Security Standards: Restricted profile, non-root, read-only rootfs
- Network policies: Default-deny, explicit allow per service pair
- Seccomp profiles applied to all pods

### 16.7 Honest Evaluation of Istio Operational Cost

[Source: critical-review] Kubernetes + Istio is specified as a constraint. What it provides that we need: mTLS (GDPR encryption in transit), traffic splitting (canary deployments), header-based routing (GDPR geo-routing), circuit breakers, distributed tracing integration.

**What it costs**: Envoy sidecar adds ~50MB memory per pod and 1-3ms latency per hop. Istio control plane requires dedicated resources. Configuration complexity with VirtualService, DestinationRule, AuthorizationPolicy CRDs. Debugging network issues becomes harder. Quarterly upgrades with potential breaking changes.

**Mitigation**: Team must invest in Istio training and operational runbooks. GitOps for all Istio config (ArgoCD). Staging environment mirrors production topology. Istio config validation in CI pipeline.

---

## 17. Migration Sequencing (Strangler Fig)

### 17.1 Phase Sequencing

| Phase | Duration | What | Why This Order |
|-------|----------|------|----------------|
| **Phase 0** | 4 weeks | Security foundation + infrastructure | Deploy Vault, Keycloak, K8s cluster, Istio (PERMISSIVE mode), Kafka, CI/CD, OpenTelemetry. **Hash all existing plaintext passwords** via one-time migration job. Deploy API Gateway proxying all traffic to monolith. |
| **Phase 1** | 6 weeks | Quote Service extraction | **Leaf service with zero inbound data dependencies.** No other service writes to `quoteejb`. Validates entire pipeline (CDC, Kafka, K8s, Istio routing) on simplest service. Non-PII data — lowest GDPR risk. Switch Istio to STRICT mTLS once stable. |
| **Phase 2** | 6 weeks | Account Service extraction | **Second-simplest.** Login/logout/register are self-contained. Migrate auth from plaintext DB lookup to Keycloak OIDC. Deploy per-region with GDPR routing. Begin issuing JWTs; monolith validates in parallel with legacy session auth. |
| **Phase 3** | 10 weeks | Trading Service extraction (orders + holdings + balance) | **Most complex.** Requires saga implementation, integration with Quote and Account services. Deploy Settlement Adapter alongside. Run shadow mode for 4+ weeks before cutover. |
| **Phase 4** | 4 weeks | Monolith decommissioning + cleanup | Remove anti-corruption layer. Migrate from shared KEYGENEJB to per-service Snowflake IDs. Full penetration test. GDPR erasure dry-run. Compliance audit. Switch Istio to deny-by-default authorization. |

**Total estimated duration**: 30 weeks (~7.5 months)

### 17.2 Traffic Splitting Strategy (Phase 3)

1. Deploy Trading Service in **shadow mode** — receives copies of all trading requests, processes them, results discarded
2. Compare shadow results with monolith results (reconciliation of balances, order counts)
3. Gradually shift traffic: 1% → 5% → 25% → 50% → 100%
4. Rollback at any point by routing 100% back to monolith
5. Daily reconciliation jobs comparing monolith and microservice data

### 17.3 The Mid-Migration Problem

During Phase 3, the Trading Service depends on both Quote Service (Phase 1, already extracted) and Account Service (Phase 2, already extracted). The anti-corruption layer (Phase 0) provides a unified API surface routing to either monolith or appropriate microservice.

**Istio VirtualService for strangler fig routing:**
```yaml
apiVersion: networking.istio.io/v1beta1
kind: VirtualService
metadata:
  name: daytrader-routing
spec:
  hosts: ["daytrader.example.com"]
  http:
  - match:
    - uri: { prefix: "/api/v1/quotes" }
    route:
    - destination: { host: quote-service }
  - match:
    - uri: { prefix: "/api/v1/accounts" }
    route:
    - destination: { host: account-service }
  - route:
    - destination: { host: monolith }  # default: monolith handles everything else
```

---

## 18. Performance Testing Strategy

### 18.1 Test Levels

[Source: performance]

**Level 1: Component Benchmarks (per service)**
- Quote Service: 10,000 concurrent getQuote requests, measure p50/p95/p99
- Trading Service: 1,000 concurrent buy/sell operations, measure throughput and consistency
- Quote Service WebSocket: 5,000 concurrent connections, measure push latency

**Level 2: Integration Load Test (full system)**
- Replicate DayTrader scenario mix: 20% home, 40% quote, 12% portfolio, 8% buy/sell
- 15,000 simulated users with 10,000 quotes
- Target: 10,000 operations/second sustained for 1 hour

**Level 3: Regional Streaming Test**
- Deploy to 3 cloud regions
- Generate 1,000 trades/second from US-East
- Measure time from trade completion to WebSocket push in each region
- Validate <100ms p95 for US-East and EU-West; document APAC latency

**Level 4: Chaos Engineering**
- Kill Quote Service pods during trading load — verify circuit breaker + stale cache
- Partition Kafka cluster — verify Trading Service continues local DB transactions, events replayed on reconnect
- Kill regional Quote Service instance — verify WebSocket client reconnection

### 18.2 Performance Acceptance Criteria

| Operation | p50 | p95 | p99 | Throughput |
|-----------|-----|-----|-----|-----------|
| getQuote | <2ms | <5ms | <10ms | 50,000 RPS |
| buy/sell | <20ms | <50ms | <100ms | 5,000 TPS |
| getMarketSummary | <1ms | <2ms | <5ms | 20,000 RPS |
| getHoldings | <10ms | <20ms | <50ms | 10,000 RPS |
| login | <20ms | <50ms | <100ms | 2,000 RPS |
| WebSocket push (intra-region) | <30ms | <60ms | <100ms | N/A |
| WebSocket push (cross-region EU) | <60ms | <90ms | <120ms | N/A |

---

## 19. Independent Modifiability Assessment

[Source: maintainability] For each proposed service, can it be independently modified, tested, and deployed?

| Service | Independent Modification | Independent Testing | Independent Deployment |
|---|---|---|---|
| **Quote Service** | Yes — no FK dependencies; schema changes affect only `quotes` table | Yes — testable with mock data; no dependency on Account or Trading | Yes — stateless reads + cached market summary; rolling updates safe |
| **Account Service** | Yes — profile/auth schema changes isolated | Yes — login/logout testable with mock credentials | Yes — session management changes don't affect trading |
| **Trading Service** | Partial — buy/sell flow changes may affect Account Service (registration event) and Quote Service (price lookup contract) | Partial — integration tests require running Quote Service stubs | Partial — saga event schema changes require coordinated rollout |
| **Settlement Adapter** | Yes — file format changes isolated behind ACL | Yes — testable with sample fixed-width files | Yes — batch-only; independent deployment cycle |

The Trading Service is the least independently modifiable, which is inherent to its role as the transaction coordinator. Mitigations:

1. **Consumer-driven contract tests (Pact)**: Trading Service defines Pact contracts with Quote Service and Account Service. Contract tests run in CI to detect breaking changes before deployment.
2. **Versioned event schemas**: All Kafka events include a `schemaVersion` field. Consumers handle multiple schema versions during rollout, enabling independent service deployment.
3. **Feature flags for flow changes**: Old and new trading flows run in parallel during rollout. Traffic is gradually shifted via feature flags, enabling per-service rollback.

---

## 20. Technology Stack

| Component | Technology | Justification |
|-----------|-----------|---------------|
| Service framework | Quarkus (preferred) or Spring Boot 3 | Quarkus: faster startup for K8s scaling, lower memory. Spring Boot: larger ecosystem, more familiar to Java EE teams. Choose based on team skills. |
| Database | PostgreSQL 16 | Mature, transactional, excellent K8s operators (CloudNativePG), row-level security for GDPR |
| Cache | Redis 7 | Quote cache (L2), market summary, closed orders alerts, session supplementary data |
| Message broker | Apache Kafka 3.x (KRaft, no ZooKeeper) | Event streaming, saga choreography, CDC via Debezium, cross-region replication via MirrorMaker 2 |
| API Gateway | Istio Ingress Gateway (Envoy-based) | Unified with service mesh, avoids running separate gateway |
| Identity Provider | Keycloak | OIDC/OAuth2, JWT issuance, replaces monolith's session-based auth |
| Secret Management | HashiCorp Vault | Dynamic credentials, transit encryption, crypto-shredding keys |
| Observability | OpenTelemetry + Prometheus + Grafana + Loki | CNCF standard, Istio integration |
| CI/CD | GitHub Actions/GitLab CI + ArgoCD (GitOps) | Declarative, auditable infrastructure deployment |
| CDC | Debezium | Kafka Connect source connector for PostgreSQL WAL |
| Container images | Eclipse Temurin JDK 21 (distroless) | LTS Java, container-optimized, free, minimal attack surface |
| Container signing | cosign/Sigstore | Supply chain security |
| Vulnerability scanning | Trivy | CI/CD integration for image scanning |
| Contract testing | Pact | Consumer-driven contract tests between services |

---

## 21. Risk Assessment

### 21.1 High-Risk Items

| Risk | Impact | Likelihood | Mitigation |
|------|--------|------------|------------|
| Quote price staleness causes incorrect trades | High — financial loss | Medium | Record execution price in order; quote TTL 5s; reject if price deviates >1% from quoted; reconcile post-trade |
| Kafka cluster failure halts order event publishing | Critical — lost trade events | Medium | Multi-AZ deployment, ISR min=2, unclean.leader.election=false. Transactional outbox ensures at-least-once delivery. |
| GDPR routing misconfiguration leaks EU data to US | Critical — regulatory fine | Medium | Istio AuthorizationPolicy + NetworkPolicy. Automated compliance tests in CI. Regular pen testing. Data tagging with runtime validation. |
| Plaintext passwords leaked during migration | Critical — credential exposure | Medium | Hash passwords in Phase 0 **before** any service extraction. One-time bcrypt migration job. |
| Istio misconfiguration causes service failures | High — partial outage | High | GitOps (ArgoCD) for all config. Staging mirrors production topology. Config validation in CI. |
| CDC replication lag during migration causes divergence | High — inconsistent reads | Medium | Monitor lag, alert if >5s. Automated reconciliation with checksum comparison. |
| Team skill gap with K8s + Istio + Kafka + Vault | High — project delay | High | This is not 1 new technology — it's 5+ simultaneously. Contract SREs with experience for first 6 months. Pair with existing developers. Invest in training before Phase 1. |
| Scope creep during migration | High — multiplied risk | Medium | Freeze scope. Migration is the project. Functional changes happen after. Each addition multiplies risk. |
| Operational cost doubles during coexistence | High — budget overrun | High | [Source: critical-review] The strangler fig pattern means running two systems in parallel for months. Budget for double infrastructure and double monitoring during Phases 1-3. Plan for ~18 weeks of dual-system operation. |
| Treating DayTrader as production system model | Medium — misapplied patterns | Low | [Source: critical-review] DayTrader is a benchmark application — no real users, money, or regulatory oversight. If using this plan as a model for a real trading system, add 50% time buffer and conduct formal architecture reviews at each phase gate. |

### 21.2 Capacity Planning (15,000 Concurrent Users)

[Source: performance]

| Component | Instances | Total Resources |
|-----------|----------|----------------|
| Quote Service | 6 pods (3/region) | 6 CPU, 6Gi RAM |
| Trading Service | 4 pods | 8 CPU, 8Gi RAM |
| Account Service | 4 pods (2/region) | 2 CPU, 2Gi RAM |
| API Gateway | 4 pods | 4 CPU, 4Gi RAM |
| Settlement Adapter | 2 pods | 0.5 CPU, 1Gi RAM |
| Kafka | 3 brokers/region | 12 CPU, 48Gi RAM |
| Redis | 3-node cluster | 3 CPU, 12Gi RAM |
| PostgreSQL | 3 instances | 8 CPU, 32Gi RAM |
| **Total** | | **~44 CPU, ~111Gi RAM** |

This is ~5-6x the monolith's footprint (500m CPU, 2Gi RAM). Justified by: independent scaling, fault isolation, regional deployment, and streaming infrastructure. Per-transaction cost decreases as throughput scales horizontally.

---

## 22. Compliance Checklist

### GDPR
- [ ] Data residency: EU user PII stored only in EU-West databases
- [ ] Right to erasure: Orchestrated saga with crypto-shredding for event stores
- [ ] Data minimization: Each service stores only needed PII
- [ ] Data tagging: `dataRegion` field on all PII records with runtime validation
- [ ] 72-hour breach notification capability

### Financial Regulatory (MiFID II / SEC)
- [ ] Trade audit trail: Immutable, signed, WORM-stored (S3 Object Lock)
- [ ] Non-repudiation: Service-signed audit events
- [ ] Record retention: 5-7 years in non-rewritable storage
- [ ] Anonymization (not deletion) of trade records on GDPR erasure

### Infrastructure Security
- [ ] Container images: Signed, scanned, distroless base
- [ ] Pod security: Restricted PSS, non-root, read-only rootfs
- [ ] Network policies: Default-deny, explicit allow per service
- [ ] Secret management: Vault with dynamic credentials, no hardcoded secrets
- [ ] mTLS: STRICT mode across all services (after Phase 1 validation)
- [ ] Distributed tracing: OpenTelemetry with PII redaction in trace spans

---

## 23. Attack Surface Analysis

[Source: security]

| Attack Vector | Monolith (Current) | Microservices (Target) | Net Change |
|--------------|-------------------|----------------------|------------|
| Network endpoints | 1 HTTP + 1 IIOP + 1 WebSocket | 4+ REST/gRPC APIs + Kafka | **Increased** — mitigated by mTLS + AuthorizationPolicy |
| Authentication | 1 BASIC auth (plaintext passwords) | OAuth2/OIDC + per-service JWT validation | **Improved** (defense in depth) |
| Database access | 1 shared DB, all code accesses all tables | 3+ databases, scoped per service | **Improved** (blast radius reduced) |
| Credential exposure | Plaintext in DB + hardcoded in server.xml | Bcrypt + Vault dynamic secrets | **Improved** |
| Lateral movement | N/A (single process) | Mitigated by STRICT mTLS + SPIFFE identities | **Mitigated** |
| Supply chain | 1 artifact | 4+ container images | **Increased** — mitigated by cosign + Trivy |

### 23.1 Microservices-Specific Threat Mitigations

[Source: security] The move to microservices introduces new threat vectors not present in the monolith:

| Threat | Description | Mitigation |
|--------|------------|------------|
| **Confused deputy attack** | Service A tricked into calling Service B with elevated privileges on behalf of a malicious caller | Per-service authorization policies in Istio; each service validates JWT claims independently; never trust caller-provided identity without verification |
| **Container escape** | Compromised container accesses host or other containers | Pod Security Standards (restricted profile), read-only root filesystem, non-root containers, seccomp profiles, no privilege escalation |
| **Image supply chain attack** | Malicious base images or compromised dependencies | Signed images (cosign/Sigstore), vulnerability scanning (Trivy) in CI/CD pipeline, distroless base images to minimize attack surface |
| **Kafka/messaging interception** | Event streams between services contain business data | mTLS for Kafka brokers; encrypt PII fields in events with per-user keys (enables crypto-shredding); network policies restricting Kafka access |
| **Token theft/replay** | JWT tokens intercepted between services | mTLS encrypts all service-to-service traffic; short token lifetimes (15 min) limit replay windows; logout event invalidates cached tokens |

---

## Appendix A: Comparison Analysis Summary

### Dimension Winners

| Dimension | Weight | Winner | Justification |
|-----------|--------|--------|---------------|
| Architecture & Decomposition | 3 | Critical-review | 4-service model with strongest codebase-grounded justification; holdings merge avoids unnecessary distributed transactions |
| Security & Compliance | 2 | Security | Comprehensive auth, encryption, audit, GDPR, secret management; other plans only touch surface |
| Performance & Scalability | 2 | Performance | Quantified latency budgets, multi-layer caching, gRPC definitions, JVM tuning, capacity planning |
| Data Migration | 1 | Critical-review | Mid-migration dual-dependency problem, expand-contract pattern, anti-corruption layer |
| Testing & Deployment | 1 | Performance | 4-level testing strategy with chaos engineering and specific p50/p95/p99 targets |

### Key Disagreement Resolutions

| Topic | Disagreement Type | Resolution |
|-------|-------------------|------------|
| 4 vs 5 services (Portfolio separate?) | GENUINE TRADE-OFF | Merged to 4: holdings have no independent lifecycle; separation creates distributed transaction per trade |
| Market Data as separate service | GENUINE TRADE-OFF | Kept in Quote Service as internal module; can be extracted later if WebSocket scaling demands it |
| gRPC vs REST for hot path | COMPLEMENTARY | gRPC for inter-service hot path (quote lookup); REST for external-facing APIs |
| Balance ownership (Account vs Trading) | GENUINE TRADE-OFF | Trading Service owns balance — enables local ACID transaction for buy/sell without distributed saga |
| Choreography vs orchestration saga | ARBITRARY DIVERGENCE | Choreography chosen — matches existing JMS async pattern in monolith |

### Unique Insights Incorporated

- [Source: critical-review] Monolith's async mode already has saga-like consistency model — new saga mirrors existing behavior, not introducing new risk
- [Source: critical-review] APAC <100ms streaming is physically impossible — documented honestly with alternatives
- [Source: critical-review] Operational cost doubles during coexistence; benchmark vs production caveat
- [Source: maintainability] `KEYGENEJB` shared table problem and hybrid migration strategy (shared during coexistence, Snowflake post-migration)
- [Source: maintainability] Named query navigation paths (`o.account.profile.userID`) simplified to direct `user_id` queries after denormalization
- [Source: maintainability] Independent modifiability assessment with Pact contract testing and saga versioning
- [Source: performance] Decoupling `updateQuotePriceVolume()` from trade transaction eliminates `SELECT ... FOR UPDATE` serialization bottleneck
- [Source: performance] Conditional balance update optimization reduces DB round-trips from 2 to 1
- [Source: performance] Incremental TSIA computation (O(1)) replaces full table scan (O(n)) for market summary
- [Source: performance] OrdersAlertFilter optimization via Kafka + Redis eliminates per-request DB query
- [Source: security] Crypto-shredding for GDPR erasure of event store data via per-user Vault keys
- [Source: security] Settlement adapter pseudonymization — opaque reference IDs instead of real account IDs in COBOL files
- [Source: security] `toString()` on AccountProfileDataBean prints passwords — must be fixed immediately
- [Source: security] Microservices-specific threats: confused deputy, container escape, supply chain attacks with specific mitigations
