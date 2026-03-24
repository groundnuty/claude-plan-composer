# Merged Plan

## DayTrader 7 Monolith-to-Microservices Migration — Comprehensive Plan

---

## Comparison Table: Winner per Dimension

| Dimension | Weight | Winner | Justification |
|-----------|--------|--------|---------------|
| Architecture & Service Decomposition | 3 | **critical-review** | 4-service decomposition (merging holdings into Trading) eliminates unnecessary distributed transactions. Supported by Mono2Micro coupling analysis: holdings have no independent lifecycle. Performance concurred. |
| Security & Compliance | 2 | **security** | Most comprehensive: OAuth2/OIDC, crypto-shredding, WORM audit logging, settlement PGP/SFTP, Vault secrets management. All advocates adopted security's authentication and encryption architecture. |
| Performance & Scalability | 2 | **performance** | Multi-layer caching, gRPC for hot paths, CQRS market summary, quantified latency budgets, JVM tuning, HPA configs. Provided the only concrete acceptance criteria table. |
| Data Migration & Persistence | 1 | **maintainability** (with critical-review migration phases) | Best entity splitting analysis, KEYGENEJB hybrid ID strategy, named query migration. critical-review's 3-phase migration (shadow→dual-write→cutover) adopted for process. |
| Testing & Deployment | 1 | **critical-review** (with performance testing levels) | Shadow mode, ACL phase, gradual traffic splitting, team skill gap risk. Performance's 4-level testing strategy and chaos engineering adopted. |

---

## 1. Executive Summary

This plan decomposes the DayTrader 7 Java EE monolith into four microservices, grounded in analysis of the actual codebase — `TradeSLSBBean`, `TradeDirect`, the five JPA entities, two MDBs (`DTBroker3MDB`, `DTStreamer3MDB`), and `MarketSummarySingleton`. The decomposition is driven by domain coupling analysis, performance optimization of the trading hot path, defense-in-depth security, and maintainability of service boundaries.

**Key architectural decisions:**

1. **4 services, not 5**: Holdings are merged into Trading Service because they are created/deleted exclusively within `completeOrder()` and have no independent lifecycle. Separating them would create a distributed transaction for every completed trade with no compensating benefit. [Source: critical-review]
2. **Security-first Phase 0**: Hash all plaintext passwords, deploy Vault and Keycloak before extracting any service. The monolith stores passwords in plaintext — this is a critical vulnerability that must be remediated immediately. [Source: security]
3. **Choreography-based saga for buy/sell**: The monolith's async mode already has eventual consistency (balance debited, holding created later via JMS). The saga mirrors this existing behavior rather than introducing new risk. [Source: critical-review]
4. **Multi-layer caching**: Caffeine L1 + Redis L2 + DB read replicas eliminate the monolith's uncached database hits on every quote read (40% of workload). [Source: performance]
5. **GDPR data residency as architectural constraint**: Per-region deployments with Istio header-based routing determined at registration time. Not an afterthought — it shapes deployment topology. [Source: security, critical-review]

---

## 2. Current State Analysis (Codebase-Grounded)

### 2.1 The Actual Transaction Flow (buy/sell)

From `TradeSLSBBean.java`, the buy operation executes as a single container-managed transaction (`@TransactionAttribute(REQUIRED)` at the class level):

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

**Critical observation**: The monolith's async mode already has a partial saga-like pattern — balance is debited optimistically, and holding creation happens later via JMS. If `completeOrder` fails in async mode, the order stays "open" with balance already debited. The microservices saga mirrors this existing consistency model, not introducing new risk. [Source: critical-review]

### 2.2 Entity Relationship Map

| Entity | PK | PK Strategy | Key Relationships | Write Frequency |
|---|---|---|---|---|
| `AccountDataBean` | `accountID: Integer` | `@TableGenerator("accountIdGen")` → `KEYGENEJB` | `@OneToOne → AccountProfileDataBean`, `@OneToMany → OrderDataBean`, `@OneToMany → HoldingDataBean` | Every trade (balance), every login (counters) |
| `AccountProfileDataBean` | `userID: String` | Natural key (user-assigned) | `@OneToOne(mappedBy="profile") → AccountDataBean` | Rare (profile updates) |
| `QuoteDataBean` | `symbol: String` | Natural key (ticker symbol) | No FK relationships; referenced by Order and Holding | Every trade (volume, price) |
| `OrderDataBean` | `orderID: Integer` | `@TableGenerator("orderIdGen")` → `KEYGENEJB` | `@ManyToOne → AccountDataBean`, `@ManyToOne → QuoteDataBean`, `@OneToOne → HoldingDataBean` | Every trade (created + completed) |
| `HoldingDataBean` | `holdingID: Integer` | `@TableGenerator("holdingIdGen")` → `KEYGENEJB` | `@ManyToOne → AccountDataBean`, `@ManyToOne → QuoteDataBean` | Every completed buy (create), every sell (delete) |

All three auto-generated PKs use `GenerationType.TABLE` with the shared `KEYGENEJB` table and `allocationSize = 1000`. This is a critical coupling point addressed in Section 6.2. [Source: maintainability]

### 2.3 The Account Entity Tension: Authentication vs. Financial Data

The `AccountDataBean` entity combines two fundamentally different concerns:

**Authentication/session data** (high-frequency, low-value writes):
- `loginCount`, `logoutCount`, `lastLogin` — updated on every login/logout

**Financial data** (transactionally critical):
- `balance`, `openBalance` — debited/credited during buy/sell

The `login()` method both authenticates and mutates financial-domain state (counters are on the same row as balance). This tension drives the entity splitting strategy in Section 4.3. [Source: maintainability]

### 2.4 Current Security Posture

**Critical vulnerabilities in the monolith** (must be remediated in Phase 0):

1. **Plaintext passwords**: `AccountProfileDataBean.passwd` stored as plaintext. `AccountDataBean.login()` does `String.equals()` comparison and logs passwords in error messages. [Source: security]
2. **Hardcoded database credentials**: `server.xml` contains `password="db_password"`, `user="db_username"` in plaintext. [Source: security]
3. **No audit logging**: Trading operations log at trace level only. No tamper-evident audit trail. `AccountProfileDataBean.toString()` prints the password. [Source: security]
4. **Unauthenticated WebSocket**: `MarketSummaryWebSocket` has no authentication on the `@ServerEndpoint`. [Source: security]
5. **Flat authorization**: EJB-level `ejb-jar.xml` grants all methods to all roles (`grp1`-`grp5`). No RBAC distinction between viewing quotes and executing trades. [Source: security]

### 2.5 JMS Infrastructure (Already Async)

The monolith uses two JMS destinations:
- **TradeBrokerQueue** (Queue): Order completion messages, consumed by `DTBroker3MDB`
- **TradeStreamerTopic** (Topic): Quote price updates, consumed by `DTStreamer3MDB` → WebSocket

The async order processing path is already decoupled from order creation via JMS. Migration to Kafka replaces the JMS broker, not the pattern. [Source: critical-review]

### 2.6 Performance-Critical Code Paths

| Path | Workload Mix | Current Latency | Bottleneck |
|------|-------------|-----------------|------------|
| Quote Retrieval | 40% | ~1-2ms | No L2 cache (`shared-cache-mode=NONE`) — every request hits DB |
| Buy/Sell Order | 8% | ~10-50ms | `SELECT ... FOR UPDATE` on quote row — serialized per-symbol |
| Market Summary | 20% | Cached ~0ms, refresh ~50-200ms | Full table scan of all 10,000 quotes every 20 seconds |
| Portfolio/Holdings | 12% | ~5-15ms | 3-table JOIN (holding→account→profile) |
| Closed Orders Alert | Every request | ~5-10ms | `OrdersAlertFilter` calls getClosedOrders() + update loop on every HTTP request |

[Source: performance]

---

## 3. Domain Analysis and Bounded Context Identification

### 3.1 Data-Write Affinity Analysis

Examining which methods write to which tables reveals natural clusters:

- `login()/logout()` → write `ACCOUNTEJB` (auth columns only) — **Account context**
- `buy()/sell()/completeOrder()` → write `ORDEREJB`, `HOLDINGEJB`, `ACCOUNTEJB` (balance columns) — **Trading context**
- `updateQuotePriceVolume()` → write `QUOTEEJB` only — **Quote context**
- `getQuote()/getAllQuotes()/getMarketSummary()` → read `QUOTEEJB` only — **Quote context**

[Source: maintainability, critical-review]

### 3.2 Coupling Hotspot: TradeSLSBBean.buy()

The coupling hotspot is `TradeSLSBBean.buy()` (lines 125–163), which in a single transaction:
1. Reads `AccountProfileDataBean` (by userID) → gets `AccountDataBean`
2. Reads `QuoteDataBean` (by symbol) → gets price
3. Creates `OrderDataBean` → persists
4. Debits `AccountDataBean.balance`
5. Calls `completeOrder()` → creates `HoldingDataBean`

This is the most tightly coupled operation. Decomposition here requires the saga pattern (Section 5.3). The `sell()` method has identical cross-context coupling. [Source: maintainability]

**Decomposition methodology**: The service boundaries are justified by four complementary analyses: (1) static class-dependency analysis of `TradeSLSBBean` method-to-entity relationships, (2) data-write affinity analysis showing which methods write to which tables, (3) IBM Mono2Micro-style runtime trace partitioning confirming that Quote reads are decoupled from Account writes, and (4) JMS message flow topology — the two JMS destinations (`TradeBrokerQueue`, `TradeStreamerTopic`) already represent distinct bounded contexts communicating asynchronously. [Source: maintainability]

### 3.3 Why 4 Services, Not 5

Most decomposition plans extract `HoldingDataBean` into a separate Portfolio Service. This is a mistake for DayTrader because:

1. **Holdings are created and deleted exclusively within `completeOrder()`**. There is no independent holding lifecycle. [Source: critical-review]
2. **Separating holdings from orders creates a distributed transaction for every completed trade**. The `completeOrder` method updates order status AND creates/removes a holding in one transaction. [Source: critical-review]
3. **The Mono2Micro coupling metric is decisive**: Classes always invoked together in runtime traces should be in the same service. `HoldingDataBean` is only accessed through `TradeSLSBBean` methods. [Source: critical-review]
4. **Keeping orders and holdings together preserves the `order.holding_holdingid` FK** as a local relationship. Separating them would break this FK and require a cross-service reference. [Source: critical-review]

**Rationale**: Balance (`AccountDataBean.balance`, `openBalance`) is placed in the Trading Service because it is modified in the same ACID transaction as orders and holdings during buy/sell. This keeps the most tightly coupled write operations in a single local transaction, eliminating the need for a distributed saga step for balance debit. The Account Service owns only authentication and profile data. [Source: critical-review, performance debate consensus]

### 3.4 Why Market Summary Belongs in Quote Service

`MarketSummarySingleton` computes aggregates over `QuoteDataBean` data only. Its sole data dependency is the quote table. Within the Quote Service, it becomes a CQRS read model:
- Updated incrementally per quote price change event (O(log n) sorted map update + O(1) TSIA recomputation)
- Eliminates the monolith's full table scan every 20 seconds
- No cross-service dependency

While a separate Market Data Service was proposed for WebSocket scaling isolation, the consensus is that this can be achieved with a separate Kubernetes Deployment within the Quote Service boundary, sharing the same database and event stream. [Source: performance CQRS analysis, critical-review simplicity argument]

---

## 4. Service Decomposition

### 4.1 Proposed Services

| Service | Owns Tables | Source Classes | Scaling Rationale |
|---|---|---|---|
| **Account Service** | `account_profiles`, `account_sessions` | `AccountProfileDataBean`, auth subset of `AccountDataBean`, `TradeSLSBBean.{login,logout,register,getAccountProfileData,updateAccountProfile}` | Session management scales with user concurrency; deployed per-region for GDPR |
| **Quote Service** | `quotes`, market summary materialized view | `QuoteDataBean`, `MarketSummarySingleton`, `MarketSummaryDataBean`, `DTStreamer3MDB`, `MarketSummaryWebSocket` | Read-heavy (40% of workload), real-time streaming, aggressively cacheable |
| **Trading Service** | `orders`, `holdings`, `accounts_financial` | `OrderDataBean`, `HoldingDataBean`, balance subset of `AccountDataBean`, `TradeSLSBBean.{buy,sell,completeOrder,cancelOrder,getOrders,getClosedOrders,getHoldings}`, `DTBroker3MDB` | Write-heavy, partitionable by account/user |
| **Settlement Adapter** | None (stateless file processor) | Settlement file generation from `OrderCompleted` events | Batch-only, independent deployment cycle |

**Supporting services** (infrastructure, not business domains):
- **Identity Service** (Keycloak): OAuth2/OIDC provider, JWT issuance. Separate from Account Service because identity infrastructure (key rotation, token management, federation) is operationally distinct from business account logic. [Source: security]
- **API Gateway** (Istio Ingress + thin BFF): Request routing, JWT validation, response aggregation for composite pages. [Source: performance]

### 4.2 Aggregate Roots per Service

- **Account Service**: `AccountProfile` (aggregate root, identified by `userID`). The `userID` is the natural key used for cross-service correlation.
- **Quote Service**: `Quote` (aggregate root, identified by `symbol`). `MarketSummary` is a read model derived from Quote events.
- **Trading Service**: `Order` (aggregate root, identified by `orderID`). Contains `Holding` entities (created/deleted via `completeOrder`), and `AccountBalance` (debited/credited during trades). `Holding` references `symbol` as a foreign reference.

[Source: maintainability]

### 4.3 Entity Splitting Strategy for AccountDataBean

The current `AccountDataBean` is split across two services:

**In Account Service (new `AccountProfile` + `AccountSession` entities):**
```
userID, passwd (hashed!), fullName, address, email, creditCard,
loginCount, logoutCount, lastLogin, creationDate
```

**In Trading Service (new `AccountFinancial` entity):**
```
accountID, userID, balance, openBalance, version (optimistic lock)
```

Both services store `userID`. The `accountID` becomes an immutable cross-reference set at registration time.

**Registration flow:**
1. Account Service `register()` creates `AccountProfile` + `AccountSession`, generates `accountID`
2. Publishes `AccountRegistered{accountID, userID, openBalance}` event
3. Trading Service consumes event, creates `AccountFinancial` with initial balance

[Source: maintainability entity splitting, adapted for 4-service architecture]

### 4.4 Data Ownership Matrix

| Data Entity | Owner Service | Read By | Consistency Requirement |
|---|---|---|---|
| Account profile/credentials | Account Service | Trading (for auth validation) | Strong |
| Login/logout counters | Account Service | Reporting | Eventual |
| Quote price/volume | Quote Service | Trading, Gateway | Eventual (short TTL cache) |
| Market summary | Quote Service (CQRS read model) | Gateway | Eventual (event-driven, sub-second freshness) |
| Order records | Trading Service | Account (via API) | Strong |
| Holdings | Trading Service | Account (via API) | Strong |
| Account balance | Trading Service | Account (read-only via API) | Strong |

[Source: performance]

---

## 5. Inter-Service Communication and API Design

### 5.1 Communication Pattern Selection

| Call Path | Pattern | Protocol | Justification |
|---|---|---|---|
| Gateway → Quote Service (getQuote) | Sync | gRPC | Hot path (40% of workload), <5ms budget, binary serialization ~30% faster than JSON [Source: performance] |
| Gateway → Account Service (login) | Sync | REST/JSON | Lower frequency, compatibility with existing JSP-based clients |
| Trading Service → Quote Service (get price) | Sync | gRPC | Hot path, needs immediate response, cached at Quote Service |
| Trading Service → Account Service (validate user) | Sync | gRPC | Required before trade, cacheable |
| Trading → Quote (update price/volume) | Async | Kafka event | Decouples trade transaction from price update, eliminates FOR UPDATE contention [Source: performance] |
| Quote Service → WebSocket clients | Async | Kafka → WebSocket push | Fan-out to regional instances |
| Account Service → Trading Service (registration) | Async | Kafka event | AccountRegistered triggers balance creation |
| OrdersAlert (closed orders) | Async | Kafka event + Redis | Eliminates per-request DB query [Source: performance] |

**Rationale for dual protocol**: gRPC provides ~30% latency reduction on the hot path via binary serialization, HTTP/2 multiplexing, and streaming support. REST is used for external-facing APIs and lower-frequency internal calls where developer ergonomics and browser compatibility matter more than raw performance. Both protocols are served behind Istio's mTLS. [Source: performance, maintainability debate consensus]

### 5.2 Synchronous APIs (REST — External)

**Account Service API v1:**
```
POST   /api/v1/accounts                    → register
POST   /api/v1/accounts/{userID}/login     → login (returns JWT)
POST   /api/v1/accounts/{userID}/logout    → logout
GET    /api/v1/accounts/{userID}           → getAccountData (profile + balance via composition)
GET    /api/v1/accounts/{userID}/profile   → getAccountProfileData
PUT    /api/v1/accounts/{userID}/profile   → updateAccountProfile
DELETE /api/v1/accounts/{userID}           → GDPR erasure
```

**Quote Service API v1:**
```
GET    /api/v1/quotes/{symbol}             → getQuote
GET    /api/v1/quotes                      → getAllQuotes
POST   /api/v1/quotes                      → createQuote (admin)
GET    /api/v1/market/summary              → getMarketSummary
WS     /api/v1/market/stream               → WebSocket for real-time updates (authenticated via JWT in connection handshake)
```

**Trading Service API v1:**
```
POST   /api/v1/trades/buy                  → buy (accepts {userID, symbol, quantity})
POST   /api/v1/trades/sell                 → sell (accepts {userID, holdingID})
GET    /api/v1/trades/orders?userID={uid}  → getOrders
GET    /api/v1/trades/orders/closed?userID={uid} → getClosedOrders
GET    /api/v1/trades/holdings?userID={uid} → getHoldings
GET    /api/v1/trades/holdings/{holdingID} → getHolding
```

[Source: maintainability API design, critical-review API contracts]

### 5.3 gRPC Service Definitions (Internal Hot-Path)

```protobuf
service QuoteService {
  rpc GetQuote(QuoteRequest) returns (QuoteResponse);           // <5ms
  rpc GetQuotes(QuotesRequest) returns (QuotesResponse);        // Batch, <10ms
  rpc StreamQuotes(StreamRequest) returns (stream QuoteUpdate); // Server streaming
}

service TradingService {
  rpc Buy(BuyRequest) returns (OrderResponse);                  // <50ms
  rpc Sell(SellRequest) returns (OrderResponse);                // <50ms
  rpc GetHoldings(HoldingsRequest) returns (HoldingsResponse);  // <15ms
}

service AccountService {
  rpc ValidateUser(UserRequest) returns (UserResponse);         // <5ms (cached)
  rpc GetBalance(BalanceRequest) returns (BalanceResponse);     // <5ms
}
```

[Source: performance]

### 5.4 API Versioning and Backward Compatibility During Strangler Fig

- Monolith continues to serve all endpoints at original paths during coexistence
- Istio VirtualService routes specific paths to microservices based on migration phase
- v1 API contracts are frozen once a service goes live; breaking changes require v2
- Response DTOs use `@JsonIgnoreProperties(ignoreUnknown = true)` for forward compatibility
- Request DTOs use optional fields for additive evolution

**Strangler fig routing (Istio VirtualService):**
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
  - route:
    - destination: { host: monolith }  # default: monolith handles everything else
```

[Source: maintainability]

### 5.5 Transaction Pattern for Buy/Sell

The buy/sell operation involves Account Service (user validation), Quote Service (price lookup), and Trading Service (order + holding + balance). The pattern is a local-first transaction with async side effects — simpler than a true distributed saga because the core write operations are local ACID:

**Why this model over alternatives:**

**Why not 2PC (two-phase commit)?** XA transactions across Account Service and Trading Service would guarantee atomicity but: (a) requires XA-capable resources on all participants, (b) holds locks across network hops, adding 10-50ms latency per hop, (c) reduces availability — if either participant is down, no trades execute. For a trading system where throughput matters, this is unacceptable. [Source: critical-review]

**Why not synchronous orchestration saga?** An orchestrator calling Account Service synchronously to reserve funds, then creating the order, then confirming — this creates tight temporal coupling. If Account Service is slow, every trade is slow. Additionally, it requires a balance reservation/confirmation protocol across services. [Source: critical-review]

**Why local-first transaction with async side effects?** The monolith's async mode already works this way: order + balance debit happen together locally, then a JMS message triggers downstream processing. The microservice pattern mirrors this — not introducing new consistency risk. Technically, this is simpler than a true choreography saga because the core transaction (balance + order + holding) is local ACID with no distributed compensation needed. The only async side effect is the quote price update, which is non-critical.

```
Buy Flow (Local-First Transaction with Async Side Effects):
1. Trading Service: Validate order params, fetch quote price via gRPC to Quote Service
   (circuit breaker + fallback to cached price, 500ms timeout)
2. Trading Service: Verify user exists via gRPC to Account Service (cached, <5ms)
3. Trading Service: Local ACID transaction:
   - Check balance >= (quantity * price + orderFee)
   - INSERT order (status: 'open')
   - UPDATE balance (debit)
   - INSERT holding (if synchronous mode)
   - UPDATE order status to 'closed'
4. Trading Service: Publish OrderCompleted event to Kafka
5. Quote Service: Consumes OrderCompleted, updates price/volume asynchronously

Compensation:
- If balance insufficient: Order creation rejected immediately (local check)
- If Quote Service unavailable: Circuit breaker serves cached price; if no cache, reject with "service unavailable"
- If Trading Service DB fails mid-transaction: Local ACID rollback — no distributed compensation needed
```

**Explicit trade-off acknowledgment**: By keeping balance in Trading Service, the most critical write operations (balance debit + order creation + holding creation) occur in a single local ACID transaction. No distributed saga step is needed for balance reservation. The only cross-service call on the trade hot path is a read-only price lookup, which is cached. This is simpler and more reliable than a balance reservation saga across services. [Source: critical-review saga analysis, performance hot-path optimization]

**Quote price staleness**: The quote price may change between lookup and execution. The Trading Service records the execution price in the order record. The actual quote price update happens asynchronously via Kafka. A configurable deviation threshold (e.g., 1%) can reject trades where the price moved significantly. This matches real brokerage behavior. [Source: critical-review]

### 5.6 Event Bus Design

Replace the monolith's JMS infrastructure with Apache Kafka:

| Monolith JMS Destination | Kafka Topic | Producer | Consumer | Partitioning |
|---|---|---|---|---|
| `TradeBrokerQueue` | `trade-events` | Trading Service | Quote Service (price update), Settlement Adapter | By symbol (ordering per-symbol) |
| `TradeStreamerTopic` | `quote-updates` | Quote Service | Quote Service (WebSocket push), regional replicas | By symbol (32 partitions) |
| *(new)* | `account-events` | Account Service | Trading Service (registration) | By userID |
| *(new)* | `audit-events` | All services | Audit Log Service (WORM storage) | By service name |

**Partition strategy for `quote-updates`**: 10,000 quotes / 32 partitions ≈ 312 symbols per partition. Ensures ordering per symbol while allowing parallel processing. [Source: performance]

### 5.7 Circuit Breaker Configuration

| Call Path | Timeout | Failure Threshold | Recovery | Fallback |
|---|---|---|---|---|
| Trading → Quote (price lookup) | 500ms | 5 failures in 10s | 30s half-open | Cached price (Redis, TTL 30s) |
| Trading → Account (validate user) | 500ms | 5 failures in 10s | 30s half-open | Cached validation (TTL 60s) |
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
      consecutiveErrors: 3
      interval: 10s
      baseEjectionTime: 30s
      maxEjectionPercent: 50
```

[Source: critical-review, performance]

### 5.8 API Composition for Portfolio Page

The monolith's portfolio page (`TradeServletAction.doPortfolio()`) JOINs holdings with quote prices in a single database query. In the microservice architecture, this becomes an API composition at the Gateway:

1. Gateway calls Trading Service: `getHoldings(userID)` → returns holdings with `symbol` field
2. Gateway calls Quote Service: `getQuotes(symbols[])` → returns current prices (batch gRPC call)
3. Gateway merges results: each holding enriched with current price and market value

Both calls execute in parallel (Gateway sends both gRPC requests concurrently). Expected overhead vs monolith: ~5ms (one extra network hop), offset by the elimination of the `SELECT ... FOR UPDATE` contention on the quote table. [Source: performance]

---

## 6. Data Strategy

### 6.1 Database-per-Service

| Service | Database | Tables | Justification |
|---|---|---|---|
| Account Service | PostgreSQL (per-region for GDPR) | `account_profiles`, `account_sessions` | Transactional PII data, GDPR residency |
| Quote Service | PostgreSQL + Redis cache | `quotes` | Read-heavy, Redis for sub-ms hot-path reads |
| Trading Service | PostgreSQL (per-region for GDPR) | `orders`, `holdings`, `accounts_financial` | High write volume, transactional outbox for events |
| Settlement Adapter | None (stateless) | — | Reads from Trading Service event stream |

### 6.2 Database Schemas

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
-- Single-writer (Quote Service owns all writes), no optimistic lock needed
```

**Trading Service Database:**
```sql
CREATE TABLE accounts_financial (
    account_id BIGINT PRIMARY KEY,
    user_id VARCHAR(250) NOT NULL UNIQUE,
    balance NUMERIC(14,2) NOT NULL,
    open_balance NUMERIC(14,2) NOT NULL,
    version INTEGER NOT NULL DEFAULT 0  -- optimistic lock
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
    symbol VARCHAR(10) NOT NULL,  -- denormalized from quote
    holding_id BIGINT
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
    address VARCHAR(250),      -- encrypted at application level via Vault transit
    email VARCHAR(250),        -- encrypted at application level via Vault transit
    credit_card VARCHAR(250),  -- encrypted at application level via Vault transit
    data_region VARCHAR(10) NOT NULL,  -- EU_WEST, US_EAST, APAC
    created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE account_sessions (
    user_id VARCHAR(250) PRIMARY KEY REFERENCES account_profiles(user_id),
    login_count INTEGER NOT NULL DEFAULT 0,
    logout_count INTEGER NOT NULL DEFAULT 0,
    last_login TIMESTAMP
);
```

**Optimized balance update** (eliminates read-before-write):
```sql
UPDATE accounts_financial
SET balance = balance - ?, version = version + 1
WHERE account_id = ? AND balance >= ? AND version = ?
```

[Source: performance schemas, security encryption requirements]

### 6.3 ID Generation Strategy

**During migration (coexistence phase):** Keep `KEYGENEJB` in a shared coordination database accessible to both monolith and microservices. The monolith continues using `@TableGenerator`; microservices use a lightweight key-range reservation service that allocates blocks from the same table. This preserves Integer PKs and avoids breaking existing foreign references. [Source: maintainability]

**Post-migration:** Migrate to Snowflake IDs:
- 64-bit long: `[41 bits timestamp][10 bits service-instance-id][13 bits sequence]`
- Each service instance generates IDs independently — no coordination
- Monotonically increasing (preserves B-tree index locality)
- No collision across instances (instance-id from Kubernetes pod ordinal)
- Fits in `BIGINT` column — single-column type change from `INTEGER`

**Why not UUIDs:** 128-bit UUIDs fragment B-tree indexes and require schema changes to all FK columns simultaneously. Snowflake IDs are 64-bit, fit in BIGINT, and have better insert performance on high-write tables (orders, holdings). [Source: maintainability rationale, critical-review, performance debate]

**Account IDs**: UUIDs are acceptable for `accountID` (low-frequency creation) but Snowflake is preferred for consistency. `userID` remains the natural string key. [Source: critical-review]

### 6.4 Cross-Service Data References

JPA relationships that cross service boundaries are replaced by denormalized foreign keys:

| Current JPA Relationship | Microservice Reference | Rationale |
|---|---|---|
| `OrderDataBean.account` → `AccountDataBean` | `order.user_id VARCHAR(250)` (stores userID) | userID is a stable natural key |
| `OrderDataBean.quote` → `QuoteDataBean` | `order.symbol VARCHAR(10)` (already natural key) | Symbols are immutable |
| `OrderDataBean.holding` → `HoldingDataBean` | `order.holding_id BIGINT` (local FK — same DB) | Holdings kept in Trading Service |
| `HoldingDataBean.account` → `AccountDataBean` | `holding.user_id VARCHAR(250)` | Denormalized, stable |
| `HoldingDataBean.quote` → `QuoteDataBean` | `holding.symbol VARCHAR(10)` | Denormalized, immutable |

**Named query migration**: `orderejb.closedOrders` navigates `WHERE o.account.profile.userID = :userID` (Order → Account → AccountProfile). In microservices, the order table stores `user_id` directly: `WHERE o.user_id = :userID`. All JPA path queries must be audited and replaced before each extraction phase. [Source: maintainability]

### 6.5 Data Migration Approach (3-Phase)

**Phase 1: Shadow database population**
- Deploy new service databases alongside monolith
- Use Debezium CDC to replicate from monolith tables into service-specific databases
- CDC source connectors: one per source table, filtered by service ownership
- Validate: reconciliation job compares row counts and checksums nightly

**Phase 2: Dual-write verification**
- New services write to their own DB; CDC also writes from monolith DB
- Compare both copies; alert on divergence
- Catches bugs in service logic before cutover

**Phase 3: Cutover**
- Route traffic to new service
- Stop CDC from monolith → service DB
- Service DB is now source of truth
- Keep monolith DB as read-only backup for 30 days

**Schema evolution uses expand-contract pattern:**
1. **Expand**: Add new columns/tables to monolith DB without removing old ones
2. **Migrate**: CDC copies data to new service DB
3. **Contract**: After cutover, drop deprecated columns

[Source: critical-review 3-phase migration, maintainability CDC approach]

### 6.6 The Mid-Migration Problem

During Phase 4 (Trading Service extraction), the Trading Service depends on both Account Service (already extracted) and Quote Service (already extracted). The anti-corruption layer (Phase 1) provides a unified API surface that routes to either the monolith or the appropriate microservice. This is the most critical migration insight — without it, the Trading Service must know whether each dependency is still in the monolith or already extracted. [Source: critical-review]

### 6.7 The Reporting Problem

`RunStatsDataBean` runs queries that JOIN across all tables. In the decomposed system, use a dedicated analytics database:
- Each service publishes change events to Kafka
- Kafka Connect sink writes all events into a single analytical store (PostgreSQL read replica or ClickHouse)
- Reporting queries run against this store (eventually consistent, seconds behind)

[Source: critical-review]

### 6.8 Read Replica Strategy

| Service | Primary Region | Read Replicas | Replication | Lag Tolerance |
|---|---|---|---|---|
| Quote Service | US-East | EU-West, APAC | Async streaming | <1s (quote reads) |
| Trading Service | Per-region (GDPR) | None cross-region | N/A | 0 (financial data) |
| Account Service | Per-region (GDPR) | None cross-region | N/A | N/A |

[Source: performance]

---

## 7. Caching Strategy

### 7.1 Multi-Layer Cache Architecture

```
Layer 0: Client-side   Browser cache / CDN for static assets
Layer 1: API Gateway   Istio-level response cache for immutable data
Layer 2: Service-level Caffeine in-process cache per pod
Layer 3: Shared cache  Redis cluster (shared across pods of same service)
Layer 4: Database      PostgreSQL buffer pool
```

### 7.2 Cache Configuration by Data Type

| Data | Cache Location | TTL | Invalidation | Max Size | Hit Rate Target |
|---|---|---|---|---|---|
| Quote (by symbol) | L2 Caffeine + L3 Redis | 1s / 5s | Kafka event on price change | 2000 / 10000 entries | >90% |
| Market Summary | L2 Caffeine (Quote Svc) | N/A (event-driven) | Recomputed per event | 1 entry | 100% |
| Account Profile | L2 Caffeine (Account Svc) | 60s | On profile update | 5000 entries | >95% |
| Holdings | No cache | N/A | N/A | N/A | N/A (changes with every trade) |
| JWT validation | L2 Caffeine (Gateway) | Token expiry | On logout event | 10000 tokens | >99% |

### 7.3 Cache Stampede Prevention

For the Quote Service, a cache miss on a popular symbol could cause hundreds of concurrent DB hits:

1. **Caffeine `LoadingCache`**: Built-in coalescing — one thread loads, others wait
2. **Redis `SETNX`-based lock**: Distributed lock with 100ms TTL for Redis layer
3. **Stale-while-revalidate**: Serve expired cached value while refreshing in background

### 7.4 Quote Retrieval Optimized Path

```
Client → Istio Ingress → Quote Service (gRPC)
                          |
                          +→ L1: Caffeine cache (TTL: 1s)
                          |     HIT → return (<1ms)
                          |
                          +→ L2: Redis cluster (TTL: 5s)
                          |     HIT → return, populate L1 (<2ms)
                          |
                          +→ L3: PostgreSQL read replica
                                  HIT → return, populate L1+L2 (<5ms)
```

**Expected performance**: p50 <1ms, p99 <5ms (vs monolith ~2ms uncached).

[Source: performance]

---

## 8. Real-Time Market Data Streaming

### 8.1 Architecture

```
Quote Service (US-East, primary writer)
    │ produce QuotePriceUpdated events
    ▼
Kafka US-East (topic: quote-updates)
    │
    ├── MirrorMaker 2 ──► Kafka EU-West ──► Quote Service EU-West (read replica + WebSocket)
    │
    └── MirrorMaker 2 ──► Kafka APAC ──► Quote Service APAC (read replica + WebSocket)
```

### 8.2 Latency Budget Analysis

| Segment | Latency | Notes |
|---|---|---|
| Price change → Kafka produce (US-East) | 2-5ms | Async batched producer, `linger.ms=5` |
| MirrorMaker 2 US→EU | 70-90ms | Physical network latency NYC→Frankfurt |
| MirrorMaker 2 US→APAC | 150-200ms | Physical network latency NYC→Tokyo |
| Regional Kafka → consumer | 2-5ms | Local network |
| Consumer → WebSocket push | 1-2ms | In-memory |
| **Total US-East** | **~7-13ms** | Well within 100ms |
| **Total EU-West** | **~75-102ms** | Borderline — within 100ms for most |
| **Total APAC** | **~155-212ms** | **Exceeds 100ms** — physical limitation |

**APAC is physically impossible at <100ms** due to speed of light in fiber (NYC→Tokyo). This is an honest acknowledgment, not a solvable engineering problem. [Source: critical-review]

**APAC mitigations (best-effort)**:
1. Direct producer replication (skip MirrorMaker overhead, saves ~10ms)
2. Premium network tier (AWS Global Accelerator / GCP Premium Tier)
3. Accept p95 <100ms for US-East and EU-West; document p95 <150ms for APAC

[Source: performance, critical-review]

### 8.3 CQRS Market Summary

The Quote Service maintains a sorted in-memory data structure (ConcurrentSkipListMap keyed by price change):

1. On each quote price update event: update entry in sorted map — O(log n)
2. Recompute TSIA incrementally: `newTSIA = oldTSIA + (newPrice - oldPrice) / numQuotes` — O(1)
3. Top 5 gainers/losers always available from map endpoints — O(1)

This eliminates the monolith's full table scan entirely. Market summary is always fresh (sub-second, event-driven vs 20-second polling). [Source: performance]

### 8.4 WebSocket Scaling

- Each Quote Service pod handles up to 10,000 WebSocket connections (tuned via OS file descriptors and Netty event loops)
- Pods independently read from regional Kafka consumer and push to connected clients
- Horizontal scaling: add pods as connection count grows
- Istio session affinity (consistent hashing on client IP) for WebSocket upgrade routing
- **WebSocket authentication**: JWT token validated during WebSocket handshake (upgrade request). Token must contain valid `scope: quote:read`. Connection rejected if token invalid or expired. [Source: security]

[Source: performance WebSocket scaling, security authentication]

### 8.5 OrdersAlertFilter Elimination

The monolith's `OrdersAlertFilter` calls `getClosedOrders()` on **every HTTP request** — this is a performance anti-pattern because it performs both a database read (query orders by status='closed' AND userID) and a write (iterates results and updates each order to 'completed') in what should be a read-only filter. This read+write on every page load adds ~5-10ms of latency and creates unnecessary database contention. [Source: performance]

Replacement:

1. Trading Service publishes `OrderClosed` events to Kafka
2. Gateway maintains per-user pending alerts in Redis sorted set (TTL-based)
3. On page load, gateway checks Redis — no database query
4. User acknowledges → gateway removes from Redis, calls Trading Service to mark 'completed'

**Savings**: Eliminates ~5-10ms database query + update on every HTTP request for every user. [Source: performance]

---

## 9. Security Architecture

### 9.1 Authentication: OAuth2/OIDC with Keycloak

Replace the monolith's HTTP BASIC auth with OAuth2/OIDC:

```
Client → API Gateway → Keycloak (Identity Service)
              │ JWT propagation
    ┌─────────┼─────────┐
    ▼         ▼         ▼
Account   Trading   Quote Service
(validates  (validates  (validates
 JWT)       JWT)       JWT — optional for public quotes)
```

**JWT Token Design:**
```json
{
  "sub": "uid:0",
  "iss": "https://identity.daytrader.internal",
  "aud": ["account-service", "trading-service", "quote-service"],
  "exp": 1711234567,
  "iat": 1711230967,
  "scope": "trade:read trade:write account:read account:write quote:read",
  "region": "eu-west",
  "roles": ["trader"],
  "account_id": 12345
}
```

**Key properties:**
- Short-lived access tokens (15 min) with refresh tokens (24 hours)
- `region` claim enables GDPR data residency enforcement — services reject requests where region doesn't match deployment
- `scope` claim enables fine-grained authorization (separate read vs. write)
- Token validation at each service boundary (defense in depth), with JWT signature cached in Caffeine (TTL = token expiry)

[Source: security]

### 9.2 Service-to-Service Authentication (mTLS)

Istio sidecar proxies enforce mTLS for all inter-service communication:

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

Each microservice gets a SPIFFE identity (`spiffe://daytrader.cluster.local/ns/daytrader-eu/sa/trading-service`). Authorization policies reference these identities to enforce least-privilege service-to-service access. [Source: security]

**Performance impact**: Istio Envoy sidecar adds ~1-3ms latency per hop. On the trading hot path (Gateway → Trading → Quote), this adds ~2-6ms. Acceptable within the 200ms total budget, and the security benefit (encrypted in transit, authenticated callers) outweighs the cost. [Source: performance analysis]

### 9.3 Authorization Matrix

| Operation | Required Scope | Allowed Callers (mTLS) | Region Constraint |
|---|---|---|---|
| `GET /quotes/{symbol}` | `quote:read` (or public) | Any service, any region | None |
| `POST /trades/buy` | `trade:write` | API Gateway only | User's region |
| `GET /accounts/{id}` | `account:read` | API Gateway, Trading Svc | User's region |
| `PUT /accounts/{id}/profile` | `account:write` | API Gateway only | User's region |
| `DELETE /accounts/{id}` | `account:admin` | API Gateway (admin role) | User's region |
| `GET /trades/holdings` | `portfolio:read` | API Gateway, Account Svc | User's region |
| `POST /admin/resetTrade` | `admin:write` | API Gateway (admin role) | Any |

[Source: security]

### 9.3.1 Rate Limiting

Rate limiting is distinct from circuit breaking — it throttles per-user/per-IP request rates to prevent abuse and DDoS:

| Endpoint Category | Rate Limit | Scope | Enforcement |
|---|---|---|---|
| Trade execution (buy/sell) | 100 requests/min | Per user | API Gateway |
| Quote reads | 1,000 requests/min | Per user | API Gateway |
| Login attempts | 10 requests/min | Per IP | API Gateway + Keycloak |
| Account profile updates | 20 requests/min | Per user | API Gateway |
| Admin operations | 10 requests/min | Per role | API Gateway |
| WebSocket connections | 5 connections | Per user | Quote Service |

Implemented via Istio's `EnvoyFilter` or a dedicated rate limiting service (e.g., Envoy's built-in rate limit filter backed by Redis). Rate limit headers (`X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`) returned in all responses. [Source: security]

### 9.4 Secret Management (HashiCorp Vault)

**Current state**: Hardcoded credentials in `server.xml`. No rotation.

**Target**: HashiCorp Vault on Kubernetes with Vault Agent Injector:

| Secret Type | Storage | Rotation | Access |
|---|---|---|---|
| Database credentials | Vault dynamic secrets | Every 1 hour (auto) | Per-service role |
| JWT signing keys | Vault transit engine | Every 30 days | Identity Service only |
| mTLS certificates | Istio Citadel (auto) | Every 24 hours | Automatic |
| SFTP client certs | Vault PKI engine | Every 90 days | Settlement Adapter only |
| PGP keys | Vault transit engine | Every 180 days | Settlement Adapter only |
| Kafka credentials | Vault dynamic secrets | Every 1 hour | Per-service role |
| Per-user encryption keys | Vault transit engine | Never rotated | Account Service only |

```hcl
# Vault Policy (Trading Service — least privilege)
path "database/creds/trading-service-db" {
  capabilities = ["read"]
}
path "secret/data/trading-service/*" {
  capabilities = ["read"]
}
path "database/creds/account-service-db" {
  capabilities = ["deny"]  # Explicitly denied
}
```

[Source: security]

### 9.5 Encryption Strategy

**In Transit:**
| Path | Encryption | Managed By |
|---|---|---|
| Client → API Gateway | TLS 1.3 | cert-manager + Let's Encrypt |
| Gateway → Services | mTLS (Istio) | Istio Citadel |
| Service → Service | mTLS (Istio) | Istio Citadel |
| Service → Database | TLS | Vault PKI |
| Service → Kafka | mTLS | Vault PKI |
| Settlement Adapter → COBOL | SFTP (mutual cert) | Vault PKI |
| WebSocket | WSS (TLS) | cert-manager |

**At Rest:**
| Data Store | Encryption | Key Management |
|---|---|---|
| PostgreSQL | AES-256 (TDE) + column-level for PII | Vault transit engine |
| Kafka topics | Disk encryption (LUKS) + field-level for PII | Vault transit engine |
| Settlement files | AES-256-GCM | Vault dynamic key |
| Audit log storage (S3) | SSE-KMS | Cloud KMS |

[Source: security]

### 9.6 Audit Logging and Non-Repudiation

**Audit Event Schema:**
```json
{
  "event_id": "uuid-v7",
  "timestamp": "2026-03-24T05:57:50.000Z",
  "service": "trading-service",
  "action": "TRADE_EXECUTED",
  "actor": {
    "user_id": "uid:42",
    "ip_address": "10.0.1.15",
    "session_id": "sess-abc123"
  },
  "resource": {
    "type": "order",
    "id": "12345",
    "details": { "order_type": "buy", "symbol": "AAPL", "quantity": 100, "price": "150.00" }
  },
  "outcome": "SUCCESS",
  "correlation_id": "trace-xyz789",
  "region": "eu-west"
}
```

- Append-only Kafka audit topic → Audit Log Service → WORM storage (S3 Object Lock)
- Each service signs audit events with its service identity key
- **MiFID II**: Trade records retained 5+ years in non-rewritable format
- **SEC Rule 17a-4**: WORM storage satisfies non-erasable requirement
- **Performance impact**: ~2-3ms per trade (Kafka produce + event signing). Acceptable as this is off the critical path (async). [Source: security, performance analysis]

### 9.7 Attack Surface Analysis: Monolith vs. Microservices

| Attack Vector | Monolith (Current) | Microservices (Target) | Net Change |
|---|---|---|---|
| Network endpoints | 1 HTTP/HTTPS + 1 IIOP + 1 WebSocket | 6+ REST/gRPC APIs + Kafka brokers | **Increased** — mitigated by mTLS and network policies |
| Authentication points | 1 container-managed BASIC | 1 gateway + per-service JWT validation | **Improved** (defense in depth) |
| Database attack surface | 1 shared DB, all code can access all tables | 4+ databases, each scoped to one service | **Improved** (blast radius reduced) |
| Credential exposure | Plaintext passwords in DB, hardcoded DB creds in server.xml | Hashed passwords, Vault-managed dynamic secrets | **Improved** |
| Lateral movement risk | N/A (single process) | High if mTLS not enforced | **Mitigated** by Istio STRICT mTLS |
| Supply chain | 1 deployment artifact | 6+ container images | **Increased** — mitigated by signed images (cosign), Trivy scanning, distroless base |
| Secrets sprawl | 1 server.xml with all credentials | Multiple services, each with own secrets | **Mitigated** by centralized Vault |
| Insider threat | Full DB access from any code path | Service can only access its own data | **Improved** |

**New threats introduced by microservices:**

1. **Token theft/replay**: JWT tokens in transit could be intercepted. **Mitigation**: mTLS encrypts all traffic; short token lifetimes (15 min) limit replay windows.
2. **Confused deputy attacks**: Service A tricked into calling Service B with elevated privileges. **Mitigation**: Per-service Istio authorization policies; independent JWT validation per service.
3. **Container escape**: Compromised container accesses host. **Mitigation**: Pod Security Standards (restricted), read-only root filesystem, non-root containers, seccomp profiles.
4. **Image supply chain**: Malicious base images. **Mitigation**: Signed images (cosign/Sigstore), vulnerability scanning in CI/CD (Trivy), distroless base images.
5. **Kafka/messaging interception**: Event streams contain business data. **Mitigation**: mTLS for Kafka brokers; field-level encryption for PII in events (enables crypto-shredding).

[Source: security]

---

## 10. GDPR Compliance

### 10.1 Data Residency Architecture

```
┌─── EU-West ───────────┐  ┌─── US-East ───────────┐  ┌─── APAC ──────────────┐
│ Account Svc (EU users)│  │ Account Svc (US users)│  │ Account Svc (AP users)│
│ Trading Svc (EU)      │  │ Trading Svc (US)      │  │ Trading Svc (AP)      │
│ ┌──────────────────┐  │  │ ┌──────────────────┐  │  │ ┌──────────────────┐  │
│ │ EU Database      │  │  │ │ US Database      │  │  │ │ AP Database      │  │
│ └──────────────────┘  │  │ └──────────────────┘  │  │ └──────────────────┘  │
└───────────────────────┘  └───────────────────────┘  └───────────────────────┘

                    GLOBAL (replicated, no PII)
        ┌──────────────┐  ┌──────────────┐
        │ Quote Service │  │ Identity Svc │
        │ (all regions) │  │ (Keycloak)   │
        └──────────────┘  └──────────────┘
```

**Routing mechanism**: At login, Account Service sets `region` claim in JWT. Istio VirtualService routes based on `x-data-region` header derived from JWT. Each record with PII carries a `data_region` field for automated compliance scanning. [Source: security, critical-review]

### 10.2 Right to Erasure (GDPR Article 17)

**Data inventory per service:**

| Service | Data to Delete | Retention Exception |
|---|---|---|
| Account Service | `account_profiles`, `account_sessions` — full delete | None |
| Trading Service | Anonymize orders (replace `user_id` with `ERASED-{hash}`), delete holdings, zero balance | Financial regulations require 5-7 year retention of trade records (MiFID II) |
| Quote Service | None (no user data) | N/A |
| Kafka topics | Crypto-shredding: delete per-user encryption key → all encrypted events unreadable | Preserves event stream integrity |
| Settlement Adapter | Exclude erased users from future files. Document legacy COBOL as data processor responsibility. | Already-delivered files outside our control |
| Audit Log | Anonymize user references. Do not delete (regulatory retention). | Regulatory |

**Erasure orchestration:**
1. Account Service receives erasure request, validates identity
2. Publishes `UserErasureRequested{userID}` to all services
3. Each service processes and publishes `UserErasureCompleted{userID, serviceName}`
4. Account Service tracks completions, deletes own records last (identity anchor)
5. Crypto-shredding: delete per-user encryption key in Vault → renders all historical events unreadable
6. Erasure receipt logged (no PII): `{erasure_id, timestamp, services_confirmed}`
7. Timeout after 72 hours triggers alert for manual intervention

[Source: security, maintainability, critical-review]

---

## 11. COBOL Settlement Adapter

### 11.1 Architecture

```
Trading Service
    │ OrderCompleted events (Kafka)
    ▼
Settlement Adapter (Kafka consumer)
    │ Accumulates completed orders
    │ At scheduled time (e.g., 17:00 ET):
    ▼
Fixed-Width File Generator
    │ Encrypts + PGP signs
    │ Transfers via SFTP (mutual cert auth)
    ▼
COBOL Settlement System
    │ Processes overnight
    │ Returns confirmation file
    ▼
Settlement Adapter (file watcher)
    │ Parses response, emits SettlementCompleted events
    ▼
Trading Service (updates order records)
```

### 11.2 File Format

```
Positions  Field               Type           Length
001-012    Order ID            Numeric        12
013-024    Settlement Ref ID   Alphanumeric   12   (pseudonymized, NOT real accountID)
025-032    Symbol              Alphanumeric   8
033-033    Side (B/S)          Alpha          1
034-046    Quantity            Numeric        13 (10.3)
047-062    Price               Numeric        16 (13.3)
063-078    Total Amount        Numeric        16 (13.3)
079-086    Trade Date          Date           8 (YYYYMMDD)
087-094    Settlement Date     Date           8 (YYYYMMDD)
095-100    Status              Alpha          6
```

[Source: critical-review file format, security pseudonymization]

### 11.3 Security Controls

1. **Pseudonymization**: Account IDs replaced with opaque settlement reference IDs. Mapping table encrypted in adapter's store. [Source: security]
2. **Encryption at rest**: Files encrypted with AES-256-GCM before staging. Key from Vault (short TTL). [Source: security]
3. **Encryption in transit**: SFTP with mutual certificate authentication. Client certs rotated via cert-manager. [Source: security]
4. **PGP signing**: Each file PGP-signed for non-repudiation. COBOL system verifies signature. [Source: security]
5. **File integrity**: SHA-256 checksums accompany each file. [Source: security]
6. **Network isolation**: Adapter pod in dedicated namespace. NetworkPolicy restricts egress to SFTP endpoint + Trading Service only. [Source: security]
7. **Audit trail**: Every file transfer logged with timestamp, file hash, record count, transfer status. [Source: security]

### 11.4 Encapsulation (Anti-Corruption Layer)

The adapter is the **only** component that knows about the COBOL file format. All fixed-width record layouts, field positions, padding rules, and character encodings are defined in a single `settlement-file-format` library. If the format changes, only the adapter changes. The Trading Service emits standard `OrderCompleted` events — it doesn't know about settlement. [Source: maintainability ACL design]

### 11.5 Error Handling

- **File delivery failure**: Retry with exponential backoff. Alert after 3 failures. Settlement is T+2 — buffer exists.
- **Malformed response file**: Parse errors logged with full file content. Manual investigation required.
- **Missing settlements**: Reconciliation job compares orders sent vs settlements received. Orphaned orders after T+3 trigger alerts.
- **Adapter failure**: Stateless — replays from Kafka offset. Idempotent by checking order ID against already-processed orders.

[Source: critical-review]

---

## 12. Kubernetes and Istio Deployment

### 12.1 Resource Sizing

| Service | CPU Request | CPU Limit | Memory Request | Memory Limit | Min Replicas | Max Replicas |
|---|---|---|---|---|---|---|
| Quote Service | 500m | 1000m | 512Mi | 1Gi | 3 | 20 |
| Trading Service | 1000m | 2000m | 1Gi | 2Gi | 3 | 10 |
| Account Service | 250m | 500m | 256Mi | 512Mi | 2 | 6 |
| Settlement Adapter | 250m | 500m | 256Mi | 512Mi | 1 | 2 |
| API Gateway (BFF) | 500m | 1000m | 512Mi | 1Gi | 3 | 15 |

### 12.2 Horizontal Pod Autoscaler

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
      policies:
      - type: Pods
        value: 1
        periodSeconds: 120
```

**Scaling triggers:**
- Quote Service: Request rate >1000 RPS per pod or CPU >60%
- Trading Service: Kafka consumer lag >1000 or CPU >70%
- Account Service: CPU >60% (login storms during market open)

[Source: performance]

### 12.3 Health Checks

Every service implements:
- **Liveness probe**: `/health/live` — process running, not deadlocked
- **Readiness probe**: `/health/ready` — can accept traffic (DB connected, Kafka consumer active)
- **Startup probe**: `/health/started` — initial bootstrap complete (important for JVM startup)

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

[Source: maintainability, performance]

### 12.4 JVM Tuning for Containers

```
# Common JVM flags
-XX:+UseContainerSupport
-XX:MaxRAMPercentage=75.0
-XX:InitialRAMPercentage=50.0
-XX:+UseG1GC
-XX:MaxGCPauseMillis=50
-XX:+UseStringDeduplication

# Trading Service (larger heap for transaction state)
-Xss256k  # Smaller thread stacks, more threads

# Quote Service WebSocket pods (Netty buffers)
-XX:MaxDirectMemorySize=512m
-Dio.netty.allocator.type=pooled
```

[Source: performance]

### 12.5 Connection Pool Sizing

| Service | DB Pool Size | Formula | Notes |
|---|---|---|---|
| Quote Service | 20 per pod | `(2 * CPU cores) + 1` | Read-only, fast queries |
| Trading Service | 30 per pod | `(2 * CPU cores) + effective_spindle_count` | Writes need more connections for lock waits |
| Account Service | 10 per pod | Minimal writes | Most requests served from cache |

[Source: performance]

### 12.6 Observability

**Stack**: OpenTelemetry → Prometheus → Grafana + Loki (logs) + Jaeger/Tempo (traces)

**Key Grafana dashboards:**
1. **"Trading Hot Path"**: End-to-end latency from gateway to trade completion, broken down by segment
2. **"Quote Cache Effectiveness"**: Hit rates at L1 (Caffeine), L2 (Redis), L3 (DB)
3. **"Regional Streaming Latency"**: Time from price update to WebSocket delivery per region
4. **"Kafka Health"**: Producer/consumer rates, lag, partition distribution

**Distributed tracing**: OpenTelemetry Java agent auto-instruments services. Trace context (`traceparent` header) propagated via Istio Envoy and Kafka headers. Sample at 10% for normal traffic, 100% for errors. PII redacted from trace spans. [Source: performance, security]

### 12.7 Capacity Planning

For 15,000 concurrent users:

| Component | Instances | Total Resources |
|---|---|---|
| Quote Service | 6 pods (3 per region) | 6 CPU, 6Gi RAM |
| Trading Service | 4 pods | 8 CPU, 8Gi RAM |
| Account Service | 4 pods (2 per region) | 2 CPU, 2Gi RAM |
| API Gateway | 4 pods | 4 CPU, 4Gi RAM |
| Settlement Adapter | 1 pod | 0.25 CPU, 0.5Gi RAM |
| Kafka | 3 brokers per region | 12 CPU, 48Gi RAM |
| Redis | 3-node cluster | 3 CPU, 12Gi RAM |
| PostgreSQL | 3 instances | 8 CPU, 32Gi RAM |
| **Total** | | **~43 CPU, ~113Gi RAM** |

~5-6x the monolith footprint. Justified by independent scaling, fault isolation, regional deployment, and Kafka/Redis infrastructure. [Source: performance]

---

## 13. Migration Sequencing (Strangler Fig)

### Phase 0: Security Foundation + Infrastructure (Weeks 1-6)

**Rationale**: Everything depends on this. Cannot deploy services without the platform. Security vulnerabilities must be remediated before any service extraction.

1. Deploy Kubernetes cluster with Istio (PERMISSIVE mTLS initially)
2. Deploy Kafka cluster (KRaft mode, no ZooKeeper)
3. Deploy HashiCorp Vault — migrate all credentials from `server.xml`
4. Deploy Keycloak (Identity Service) — initial user migration from `accountprofileejb`
5. **Hash all plaintext passwords** using bcrypt (one-time migration job)
6. Deploy API Gateway + Anti-Corruption Layer on monolith (REST wrapper around EJB methods)
7. All traffic flows: Client → Gateway → Monolith (no behavior change)
8. Set up OpenTelemetry, Prometheus, Grafana
9. Set up shared `KEYGENEJB` coordination database
10. **Validation**: Measure baseline latency with proxy layer. Password hash migration verified.

[Source: security Phase 0, critical-review ACL phase]

### Phase 1: Extract Quote Service (Weeks 7-12)

**Rationale**: `QuoteDataBean` has **zero inbound FK relationships** — no other entity has a `@ManyToOne` pointing to Quote. The `getQuote()` and `getAllQuotes()` methods are simple `entityManager.find()` calls with no transactional coupling. This validates the entire pipeline (CDC, Kafka, K8s, Istio) on the simplest possible service.

1. Deploy Quote Service with its own PostgreSQL + Redis cache
2. Deploy CQRS market summary (replaces `MarketSummarySingleton`)
3. CDC from monolith's `QUOTEEJB` → Quote Service DB (shadow phase)
4. Route `/api/v1/quotes/*` and `/api/v1/market/*` to Quote Service via Istio
5. Monolith publishes to both JMS (for remaining consumers) and Kafka during transition
6. Deploy WebSocket endpoint with JWT authentication
7. Switch Istio to STRICT mTLS once stable
8. **Validation**: JMeter load tests comparing monolith and microservice; quote latency (target: p50 <1ms, p99 <5ms). Cache hit rates >90%.

[Source: maintainability phase justification, performance validation]

### Phase 2: Extract Account Service (Weeks 13-20)

**Rationale**: Login/logout/register operations are self-contained. The `login()` method reads `AccountProfileDataBean` and updates counters — both in Account Service. GDPR geo-routing implemented here.

1. Deploy Account Service per-region with regional database
2. Migrate authentication from plaintext DB lookup to Keycloak OIDC
3. Implement OAuth2 authorization code flow for web UI, client credentials for service-to-service
4. Deploy GDPR regional routing (Istio + JWT `region` claim)
5. Begin issuing JWTs; monolith validates JWTs in parallel with legacy session auth
6. Remove BASIC auth from monolith once JWT proven
7. **Risk**: `register()` creates both profile and account in one transaction. During coexistence, registration orchestrated by monolith (creates profile in Account Service via REST, creates financial account locally).
8. **Validation**: Login latency <50ms p95. JWT verification overhead <2ms. GDPR routing confirmed via automated tests.

[Source: maintainability, security]

### Phase 3: Extract Trading Service (Weeks 21-32)

**Rationale**: Most complex extraction. Requires saga, depends on Account and Quote Services being stable. Done last for business services.

1. Deploy Trading Service with `accounts_financial`, `orders`, `holdings` tables
2. Implement buy/sell saga (Section 5.5) — local ACID transaction for balance+order+holding
3. Migrate `DTBroker3MDB` JMS consumer to Kafka consumer
4. Deploy Settlement Adapter alongside
5. **Shadow mode**: Both monolith and microservice process trades; compare results for 4+ weeks
6. **Gradual traffic shift**: 1% → 5% → 25% → 50% → 100%
7. Daily reconciliation jobs comparing monolith and microservice balances
8. **Validation**: End-to-end trade latency (p50 <20ms, p99 <100ms). Saga compensation tested. Settlement files verified.

[Source: critical-review shadow mode, performance validation]

### Phase 4: Cleanup + Compliance (Weeks 33-40)

1. Route 100% traffic to microservices
2. Migrate from shared `KEYGENEJB` to per-service Snowflake IDs
3. **GDPR erasure dry-run** with test accounts — verify end-to-end
4. **Full penetration test** of microservices architecture
5. **Compliance audit** (GDPR, MiFID II, SEC) — gate monolith decommissioning
6. Switch all Istio authorization policies to **deny-by-default**
7. Remove monolith deployment
8. Keep monolith DB as read-only backup for 30 days
9. Deploy regional Quote Service instances for all 3 regions
10. **Validation**: Full load test at production scale. Compliance sign-off.

[Source: security compliance, critical-review decommissioning]

**Total estimated duration: ~40 weeks (~10 months)**

---

## 14. Performance Acceptance Criteria

| Operation | p50 Latency | p95 Latency | p99 Latency | Throughput |
|---|---|---|---|---|
| getQuote | <2ms | <5ms | <10ms | 50,000 RPS |
| buy/sell | <20ms | <50ms | <100ms | 5,000 TPS |
| getMarketSummary | <1ms | <2ms | <5ms | 20,000 RPS |
| getHoldings | <10ms | <20ms | <50ms | 10,000 RPS |
| login | <20ms | <50ms | <100ms | 2,000 RPS |
| WebSocket quote push (in-region) | <30ms | <60ms | <100ms | N/A |
| WebSocket quote push (APAC) | <80ms | <120ms | <150ms | N/A |

[Source: performance]

---

## 15. Testing Strategy

### 15.1 Four-Level Testing

**Level 1: Component Benchmarks** (per service)
- Quote Service: 10,000 concurrent getQuote requests, measure p50/p95/p99
- Trading Service: 1,000 concurrent buy/sell operations
- Account Service: Login storm simulation

**Level 2: Integration Load Test** (full system)
- DayTrader scenario mix: 20% home, 40% quote, 12% portfolio, 8% buy/sell
- 15,000 simulated users, 10,000 quotes
- Target: 10,000 operations/second sustained for 1 hour

**Level 3: Regional Streaming Test**
- Deploy to 3 cloud regions
- 1,000 trades/second from US-East
- Measure WebSocket latency per region

**Level 4: Chaos Engineering**
- Kill Quote Service pods during trading load — verify circuit breaker + stale cache
- Partition Kafka cluster — verify Trading Service continues local transactions
- Kill regional services — verify failover

### 15.2 Contract Testing

- **Pact** consumer-driven contract tests between Trading Service and its dependencies (Account, Quote)
- Versioned saga protocols (saga events include `sagaVersion` field)
- Feature flags for saga flow changes during rollout

[Source: performance testing strategy, critical-review contract tests]

---

## 16. Risk Register

| Risk | Impact | Likelihood | Mitigation |
|---|---|---|---|
| Saga bugs cause financial inconsistency | Critical | High | Shadow mode 4+ weeks; daily reconciliation; compensation event testing |
| KEYGENEJB ID collision during coexistence | High | Medium | Shared coordination DB with row-level locking; allocation blocks of 1000 |
| Plaintext passwords leaked during migration | Critical | Medium | Hash passwords in Phase 0 before any service extraction [Source: security] |
| GDPR routing misconfiguration leaks EU data | Critical | Medium | Istio AuthorizationPolicy + automated tests asserting EU data stays in EU [Source: security] |
| Kafka cluster failure halts order processing | Critical | Medium | Multi-AZ, ISR min=2, `unclean.leader.election=false`. Fallback to sync processing |
| Istio misconfiguration causes outage | High | High | GitOps (ArgoCD); staging environment; Istio config validation in CI [Source: critical-review] |
| CDC replication lag during migration | High | Medium | Monitor lag; alert >5s; automated reconciliation with checksums |
| APAC streaming >100ms | Medium | High | Direct producer replication; premium network; documented SLA exception |
| JWT signing key compromise | Critical | Low | HSM-backed key in Vault; automatic rotation; revocation capability [Source: security] |
| Team skill gap (Java EE → K8s/Istio/Kafka) | High | High | Hire/contract SREs for first 6 months. Pair with existing developers. [Source: critical-review] |
| Audit log tampering | Critical | Low | WORM storage; signed events; separate audit namespace [Source: security] |
| COBOL file format change cascades | Medium | Medium | ACL in settlement-adapter; format changes isolated to adapter library [Source: maintainability] |

### Migration Anti-Patterns to Avoid

1. **Scope creep**: "While we're migrating, let's also switch to reactive programming / add GraphQL / rewrite the UI." Each addition multiplies risk. The migration itself is the project. Functional changes happen after. [Source: critical-review]
2. **Underestimating coexistence cost**: The strangler fig pattern means running two systems in parallel for months. Operational cost doubles (infrastructure, monitoring, on-call). Budget accordingly. [Source: critical-review]
3. **Benchmark vs. production caveat**: DayTrader is a benchmark application — no real users, money, or regulatory oversight. If used as a model for migrating a real trading system, add 50% time buffer and conduct formal architecture reviews at each phase gate. [Source: critical-review]

---

## 17. Technology Stack

| Component | Technology | Justification |
|---|---|---|
| Service framework | Quarkus (preferred) or Spring Boot 3 | Quarkus: faster startup for K8s scaling, lower memory. Spring Boot: larger ecosystem. Choose based on team. [Source: critical-review] |
| Database | PostgreSQL 16 | Mature, transactional, K8s operators (CloudNativePG), row-level security for GDPR [Source: critical-review] |
| Cache | Redis 7 | Quote cache, market summary, OrdersAlert, session store [Source: performance] |
| Message broker | Apache Kafka 3.x (KRaft mode) | Event streaming, saga choreography, CDC via Debezium, MirrorMaker 2 [Source: critical-review] |
| API Gateway | Istio Ingress Gateway (Envoy) + thin BFF | Unified with service mesh [Source: performance] |
| Identity | Keycloak | OIDC/OAuth2, JWT issuance, user management [Source: security] |
| Secrets | HashiCorp Vault | Dynamic credentials, transit encryption, PKI [Source: security] |
| Observability | OpenTelemetry + Prometheus + Grafana + Loki | CNCF standard, works with Istio [Source: performance] |
| CI/CD | GitHub Actions + ArgoCD (GitOps) | Declarative, auditable infrastructure [Source: critical-review] |
| CDC | Debezium | Kafka Connect for PostgreSQL WAL [Source: critical-review] |
| Container runtime | Eclipse Temurin JDK 21 | LTS, container-optimized [Source: critical-review] |

---

## 18. Compliance Checklist

### GDPR
- [ ] Data residency: EU user PII stored only in EU-West databases
- [ ] Right to erasure: Orchestrated saga with crypto-shredding for event stores
- [ ] Data minimization: Each service stores only needed PII
- [ ] Consent management: Audit trail of user consent
- [ ] DPIA for new architecture
- [ ] DPA with cloud provider for EU data centers
- [ ] 72-hour breach notification capability

### Financial Regulatory
- [ ] Trade audit trail: Immutable, signed, WORM-stored (MiFID II / SEC 17a-4)
- [ ] Non-repudiation: Service-signed audit events
- [ ] Record retention: 5-7 years in non-rewritable storage
- [ ] Encryption: All PII and financial data encrypted at rest and in transit

### Infrastructure Security
- [ ] Container images: Signed (cosign/Sigstore), scanned (Trivy), distroless base
- [ ] Pod security: Restricted PSS, non-root, read-only rootfs, seccomp profiles
- [ ] Network policies: Default-deny, explicit allow per service
- [ ] Secret management: Vault with dynamic credentials, no hardcoded secrets
- [ ] mTLS: STRICT mode across all services
- [ ] Distributed tracing: PII redaction in trace spans
- [ ] Quarterly penetration testing

[Source: security]

---

## 19. Independent Modifiability Assessment

| Service | Independent Modification | Independent Testing | Independent Deployment |
|---|---|---|---|
| **Quote Service** | ✅ No FK dependencies; schema changes affect only quotes | ✅ Testable with mock data | ✅ Stateless reads + cached; rolling updates safe |
| **Account Service** | ✅ Profile/auth schema changes isolated | ✅ Login/logout testable with mock credentials | ✅ Session changes don't affect trading |
| **Trading Service** | ⚠️ Saga coordinator — buy/sell flow changes affect event contracts | ⚠️ Integration tests require Account + Quote stubs | ⚠️ Saga version changes require coordinated rollout |
| **Settlement Adapter** | ✅ File format changes isolated behind ACL | ✅ Testable with sample files | ✅ Batch-only; independent cycle |

The Trading Service is the least independently modifiable (inherent to its saga coordinator role). Mitigated by versioned saga protocols, Pact contract tests, and feature flags. [Source: maintainability]

---

## 20. Summary of Key Decisions

| # | Decision | Rationale | Source |
|---|---|---|---|
| 1 | 4 services (Holdings in Trading) | Holdings have no independent lifecycle; prevents distributed transaction per trade | critical-review |
| 2 | Balance in Trading Service | Same ACID transaction as orders/holdings; eliminates saga step for balance | critical-review, performance |
| 3 | gRPC for internal hot-path | ~30% latency reduction via binary serialization; REST for external APIs | performance |
| 4 | Multi-layer caching | Caffeine L1 (1s) + Redis L2 (5s) + DB replica L3; >90% cache hit rate | performance |
| 5 | Async quote price update | Decouples `updateQuotePriceVolume()` from trade transaction; eliminates FOR UPDATE contention | performance |
| 6 | CQRS market summary | Incremental O(1) computation replaces 20-second full table scan | performance |
| 7 | KEYGENEJB hybrid → Snowflake IDs | Preserves Integer PKs during coexistence; Snowflake post-migration for 64-bit locality | maintainability |
| 8 | Security-first Phase 0 | Hash passwords, deploy Vault+Keycloak before any extraction | security |
| 9 | OAuth2/OIDC with JWT | Replaces plaintext BASIC auth; region claim for GDPR routing | security |
| 10 | Crypto-shredding for event stores | Per-user encryption keys; erasure deletes key, renders events unreadable | security |
| 11 | WORM audit logging | MiFID II / SEC 17a-4 compliance; signed, immutable trade records | security |
| 12 | Settlement ACL with PGP/SFTP | File format isolation + encryption + pseudonymization + non-repudiation | security, maintainability |
| 13 | Shadow mode for Trading extraction | Monolith and microservice process in parallel; reconciliation catches bugs | critical-review |
| 14 | Anti-corruption layer in Phase 0 | REST wrapper on monolith enables strangler fig without each service knowing migration state | critical-review |
| 15 | Expand-contract schema migration | Add columns without removing old ones; CDC copies; contract after cutover | critical-review |
| 16 | Dedicated analytics database | Replaces RunStatsDataBean cross-service JOINs with CDC-populated read store | critical-review |
| 17 | OrdersAlertFilter elimination | Kafka + Redis replaces per-request DB query+update loop | performance |
