# Plan

## DayTrader 7 Monolith-to-Microservices Migration — Maintainability Perspective

### 1. Executive Summary

This plan decomposes the DayTrader 7 monolith into five bounded-context-aligned microservices, prioritizing modularity, minimal inter-service coupling, and independent deployability. The decomposition is grounded in analysis of the actual codebase — its JPA entity relationships, EJB session bean responsibilities, JMS message-driven bean flows, and the shared `KEYGENEJB` table-based ID generation strategy. The plan addresses the critical tension between authentication data and financial data in the `AccountDataBean` entity, proposes a concrete ID generation migration strategy, and defines versioned API contracts that enable coexistence of the monolith and microservices during a strangler fig migration.

---

### 2. Domain Analysis and Bounded Context Identification

#### 2.1 Entity Relationship Map (from codebase)

The monolith has five JPA entities in `com.ibm.websphere.samples.daytrader.entities`, all registered in a single persistence unit (`daytrader`) sharing one `DataSource` (`jdbc/TradeDataSource`):

| Entity | PK | PK Strategy | Key Relationships |
|---|---|---|---|
| `AccountDataBean` | `accountID: Integer` | `@TableGenerator("accountIdGen")` → `KEYGENEJB` | `@OneToOne → AccountProfileDataBean`, `@OneToMany → OrderDataBean`, `@OneToMany → HoldingDataBean` |
| `AccountProfileDataBean` | `userID: String` | Natural key (user-assigned) | `@OneToOne(mappedBy="profile") → AccountDataBean` |
| `QuoteDataBean` | `symbol: String` | Natural key (ticker symbol) | No FK relationships; referenced by Order and Holding |
| `OrderDataBean` | `orderID: Integer` | `@TableGenerator("orderIdGen")` → `KEYGENEJB` | `@ManyToOne → AccountDataBean`, `@ManyToOne → QuoteDataBean`, `@OneToOne → HoldingDataBean` |
| `HoldingDataBean` | `holdingID: Integer` | `@TableGenerator("holdingIdGen")` → `KEYGENEJB` | `@ManyToOne → AccountDataBean`, `@ManyToOne → QuoteDataBean` |

All three auto-generated PKs (`accountID`, `orderID`, `holdingID`) use `GenerationType.TABLE` with the shared `KEYGENEJB` table and an allocation size of 1000. This is a critical coupling point — see Section 5.

#### 2.2 The Account Entity Tension: Authentication vs. Financial Data

The `AccountDataBean` entity (lines 46–280 of `AccountDataBean.java`) combines two fundamentally different write-pattern concerns:

**Authentication/session data** (high-frequency, low-value writes):
- `loginCount` (incremented on every `login()` call — line 252)
- `logoutCount` (incremented on every `logout()` call — line 256)
- `lastLogin` (updated on every `login()` call — line 251)

**Financial data** (transactionally critical, consistency-demanding writes):
- `balance` (debited/credited during `buy()`/`sell()` in `TradeSLSBBean` — lines 145–146, 201–203)
- `openBalance` (set at registration, read for reporting)

The `login()` method on `AccountDataBean` (line 243) both authenticates (checking password against the associated `AccountProfileDataBean`) and mutates financial-domain state (login counters are on the same row as the balance). In the monolith, this is one JPA-managed entity updated in a single transaction. Splitting this requires:

1. **Separating `AccountProfileDataBean`** (credentials: `userID`, `passwd`, `fullName`, `address`, `email`, `creditCard`) into an Account/Identity service
2. **Separating authentication counters** (`loginCount`, `logoutCount`, `lastLogin`) — these logically belong with the Identity service, not the financial ledger
3. **Keeping `balance` and `openBalance`** in a Portfolio/Account-Balance service that is transactionally consistent with holdings

The `@OneToOne` relationship between `AccountDataBean` and `AccountProfileDataBean` (joined by `PROFILE_USERID` FK) becomes a cross-service reference by `userID` (a natural key that both services store).

#### 2.3 Bounded Contexts Derived from Domain Analysis

Using class-dependency analysis of the EJB module:

**Context 1 — Account & Identity**
- Entities: `AccountProfileDataBean`, authentication-related fields from `AccountDataBean`
- Operations from `TradeServices`: `login()`, `logout()`, `register()`, `getAccountProfileData()`, `updateAccountProfile()`, `getAccountData()` (profile portion)
- EJB methods: `TradeSLSBBean.login()` (lines 542–560), `TradeSLSBBean.logout()` (lines 562–577), `TradeSLSBBean.register()` (lines 579–606)
- Write pattern: High-frequency session mutations (login/logout counters), low-frequency profile updates

**Context 2 — Quote / Market Data**
- Entities: `QuoteDataBean`
- Operations: `getQuote()`, `getAllQuotes()`, `createQuote()`, `updateQuotePriceVolume()`, `getMarketSummary()`
- EJB methods: `TradeSLSBBean.getQuote()`, `TradeSLSBBean.getAllQuotes()`, `TradeSLSBBean.updateQuotePriceVolume()`, `MarketSummarySingleton.updateMarketSummary()`
- MDB: `DTStreamer3MDB` (subscribes to `TradeStreamerTopic` for quote price change events)
- WebSocket: `MarketSummaryWebSocket` (pushes real-time price changes to clients)
- Write pattern: High-frequency price/volume updates, read-heavy for quote lookups
- **No FK dependencies on Account or Order tables** — `QuoteDataBean` has no `@OneToMany` mappings; it is referenced by Order and Holding but does not reference them

**Context 3 — Order Processing**
- Entities: `OrderDataBean`
- Operations: `buy()`, `sell()`, `queueOrder()`, `completeOrder()`, `cancelOrder()`, `getOrders()`, `getClosedOrders()`
- EJB methods: `TradeSLSBBean.buy()` (lines 125–163), `TradeSLSBBean.sell()` (lines 166–220), `TradeSLSBBean.completeOrder()` (lines 254–328)
- MDB: `DTBroker3MDB` (subscribes to `TradeBrokerQueue` for async order completion)
- Write pattern: Transactional, involves balance debit/credit (cross-context with Account), holding creation/removal (cross-context with Portfolio)

**Context 4 — Portfolio (Holdings)**
- Entities: `HoldingDataBean`, financial fields from `AccountDataBean` (`balance`, `openBalance`)
- Operations: `getHoldings()`, `getHolding()`, holding creation (via `createHolding()` in `TradeSLSBBean` line 669), holding removal (on sell completion)
- Write pattern: Created on buy completion, removed on sell completion — always as part of order processing workflow

**Context 5 — Benchmarking / Admin**
- Operations: `resetTrade()`, `TradeBuildDB`
- Classes: `RunStatsDataBean`, `TradeConfig`, `TradeBuildDB`
- Write pattern: Batch/admin only, not part of trading flow

#### 2.4 Justification via Coupling Analysis

The coupling hotspot is `TradeSLSBBean.buy()` (lines 125–163), which in a single transaction:
1. Reads `AccountProfileDataBean` (by userID) → gets `AccountDataBean`
2. Reads `QuoteDataBean` (by symbol) → gets price
3. Creates `OrderDataBean` → persists
4. Debits `AccountDataBean.balance`
5. Calls `completeOrder()` → creates `HoldingDataBean`

This is the most tightly coupled operation. Decomposition here requires the **Saga pattern** (see Section 4.3). The `sell()` method has identical cross-context coupling.

The `getQuote()` and `getMarketSummary()` methods, by contrast, touch only `QuoteDataBean` — they are natural candidates for an independently scalable service with zero cross-context writes.

---

### 3. Service Decomposition

#### 3.1 Proposed Services

| Service | Owns Tables | Source Classes | Independent Scaling Rationale |
|---|---|---|---|
| **account-service** | `ACCOUNTPROFILEEJB`, `ACCOUNTEJB` (auth fields: loginCount, logoutCount, lastLogin, creationDate) | `AccountProfileDataBean`, auth subset of `AccountDataBean`, `TradeSLSBBean.{login,logout,register,getAccountProfileData,updateAccountProfile}` | Session management scales with user concurrency |
| **quote-service** | `QUOTEEJB` | `QuoteDataBean`, `MarketSummarySingleton`, `MarketSummaryDataBean`, `DTStreamer3MDB`, `MarketSummaryWebSocket`, `RecentStockChangeList` | Read-heavy, real-time streaming, caching-friendly |
| **order-service** | `ORDEREJB` | `OrderDataBean`, `TradeSLSBBean.{buy,sell,queueOrder,completeOrder,cancelOrder,getOrders,getClosedOrders}`, `DTBroker3MDB` | Write-heavy, async processing, saga coordinator |
| **portfolio-service** | `HOLDINGEJB`, `ACCOUNTEJB` (financial fields: balance, openBalance) | `HoldingDataBean`, balance subset of `AccountDataBean`, `TradeSLSBBean.{getHoldings,getHolding,getAccountData}` | Scales with portfolio complexity and user count |
| **admin-service** | None (cross-service orchestrator) | `RunStatsDataBean`, `TradeBuildDB`, `TradeConfigServlet`, `TradeConfig` | Low-frequency, batch operations |

#### 3.2 Aggregate Roots per Service

- **account-service**: `AccountProfile` (aggregate root, identified by `userID`). The `userID` is the natural key used for cross-service correlation.
- **quote-service**: `Quote` (aggregate root, identified by `symbol`). `MarketSummary` is a read-model derived from Quote aggregates.
- **order-service**: `Order` (aggregate root, identified by `orderID`). References `userID` and `symbol` as foreign references (not JPA FKs).
- **portfolio-service**: `Portfolio` (aggregate root for the user's financial position, identified by `userID`). Contains `Holding` entities and `balance`/`openBalance`. `Holding` references `symbol` as a foreign reference.

#### 3.3 Entity Splitting Strategy for AccountDataBean

The current `AccountDataBean` is split across two services:

**In account-service (new `AccountIdentity` entity):**
```
accountID, userID (from profile), loginCount, logoutCount, lastLogin, creationDate
```

**In portfolio-service (new `AccountBalance` entity):**
```
accountID, userID, balance, openBalance
```

Both services store `accountID` and `userID`. The `accountID` becomes an immutable cross-reference set at registration time. The `@OneToOne` JPA relationship is replaced by an API call or event-driven sync.

**Registration flow (split transaction):**
1. `account-service.register()` creates `AccountProfile` + `AccountIdentity`, generates `accountID`
2. Publishes `AccountRegistered` event with `{accountID, userID, openBalance}`
3. `portfolio-service` consumes event, creates `AccountBalance` with initial balance

---

### 4. Inter-Service Communication and API Design

#### 4.1 Synchronous APIs (REST)

Each service exposes a versioned REST API. Version is conveyed via URL path prefix (`/api/v1/`) to support the strangler fig coexistence period.

**account-service API v1:**
```
POST   /api/v1/accounts                    → register
POST   /api/v1/accounts/{userID}/login      → login
POST   /api/v1/accounts/{userID}/logout     → logout
GET    /api/v1/accounts/{userID}            → getAccountData (identity portion)
GET    /api/v1/accounts/{userID}/profile    → getAccountProfileData
PUT    /api/v1/accounts/{userID}/profile    → updateAccountProfile
```

**quote-service API v1:**
```
GET    /api/v1/quotes/{symbol}              → getQuote
GET    /api/v1/quotes                       → getAllQuotes
POST   /api/v1/quotes                       → createQuote
GET    /api/v1/market/summary               → getMarketSummary
WS     /api/v1/market/stream                → WebSocket for real-time updates
```

**order-service API v1:**
```
POST   /api/v1/orders/buy                   → buy (accepts {userID, symbol, quantity})
POST   /api/v1/orders/sell                  → sell (accepts {userID, holdingID})
GET    /api/v1/orders?userID={userID}       → getOrders
GET    /api/v1/orders/closed?userID={userID} → getClosedOrders
```

**portfolio-service API v1:**
```
GET    /api/v1/portfolios/{userID}/holdings           → getHoldings
GET    /api/v1/portfolios/{userID}/holdings/{holdingID} → getHolding
GET    /api/v1/portfolios/{userID}/balance             → getAccountData (financial portion)
```

#### 4.2 API Versioning and Backward Compatibility During Strangler Fig

During the migration, the monolith's `TradeAction` class acts as a façade that can route to either the monolith's internal `TradeSLSBBean`/`TradeDirect` or to the new microservices. This is already the pattern in the codebase — `TradeAction.createTrade()` (lines 109–141) selects between EJB3 and JDBC modes. We extend this with a `MICROSERVICE` mode:

```java
if (TradeConfig.runTimeMode == TradeConfig.MICROSERVICE) {
    trade = new TradeMicroserviceClient(); // REST client calling microservices
}
```

**Versioning rules during coexistence:**
- Monolith continues to serve all endpoints at the original paths
- An API gateway (Istio `VirtualService`) routes specific paths to microservices based on feature flags
- v1 API contracts are frozen once a service goes live; breaking changes require v2
- Response DTOs use Jackson's `@JsonIgnoreProperties(ignoreUnknown = true)` for forward compatibility — new fields added by microservices are ignored by older monolith consumers
- Request DTOs use optional fields for additive evolution

**Strangler fig routing example (Istio VirtualService):**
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

#### 4.3 Asynchronous Communication and Saga Pattern

The `buy()` operation spans four bounded contexts. In the monolith, `TradeSLSBBean.buy()` does this in a single JTA transaction with `REQUIRED` propagation. In microservices, this becomes a choreography-based saga:

**Buy Saga:**
1. **order-service** creates Order (status: `open`), publishes `OrderCreated{orderID, userID, symbol, quantity}`
2. **quote-service** receives event, looks up current price, publishes `QuotePriced{orderID, symbol, price}`
3. **portfolio-service** receives event, debits balance, publishes `BalanceDebited{orderID, userID, amount}`
4. **order-service** receives event, calls `completeOrder` logic:
   - If buy: publishes `HoldingCreateRequested{orderID, userID, symbol, quantity, price}`
   - **portfolio-service** creates Holding, publishes `HoldingCreated{orderID, holdingID}`
5. **order-service** marks order `closed`

**Compensation (on failure):**
- If balance debit fails → `OrderCancelled` event → order status set to `cancelled`
- If holding creation fails → `BalanceCreditRequested` event → portfolio-service reverses the debit

The existing `DTBroker3MDB` (which consumes from `TradeBrokerQueue` and calls `completeOrder`) maps directly to step 4 — it is already an asynchronous order completion handler. In microservices, the JMS queue is replaced by a Kafka topic (`orders.completion`) with the same semantics.

#### 4.4 Event Bus Design

Replace the monolith's JMS infrastructure (Liberty's embedded messaging engine with `TradeBrokerQueue` and `TradeStreamerTopic`) with Apache Kafka:

| Monolith JMS Destination | Kafka Topic | Producer | Consumer |
|---|---|---|---|
| `TradeBrokerQueue` | `orders.commands` | order-service | order-service (saga orchestrator) |
| `TradeStreamerTopic` | `quotes.price-changes` | quote-service | quote-service (WebSocket push), portfolio-service (mark-to-market) |
| *(new)* | `accounts.events` | account-service | portfolio-service, order-service |
| *(new)* | `orders.events` | order-service | portfolio-service, admin-service |

The `DTStreamer3MDB.onMessage()` quote update handler (which fires CDI events to `MarketSummaryWebSocket`) becomes a Kafka consumer in the quote-service that pushes to WebSocket clients. The CDI `@Observes @WebSocketJMSMessage` event mechanism (line 174 of `MarketSummaryWebSocket.java`) is replaced by direct Kafka consumer → WebSocket push within the quote-service.

---

### 5. Data Strategy

#### 5.1 Database-per-Service

| Service | Database | Tables |
|---|---|---|
| account-service | `account_db` | `account_identity`, `account_profile` |
| quote-service | `quote_db` | `quote` |
| order-service | `order_db` | `order` |
| portfolio-service | `portfolio_db` | `holding`, `account_balance` |
| admin-service | None (stateless orchestrator) | — |

#### 5.2 The Key Generation Problem

The monolith uses a shared `KEYGENEJB` table with three rows (`account`, `holding`, `order`) to generate sequential Integer PKs. `KeySequenceDirect` (used by `TradeDirect`) allocates blocks of 1000 IDs at a time via `SELECT ... FOR UPDATE`. The JPA `@TableGenerator` in the EJB path uses the same `KEYGENEJB` table with `allocationSize = 1000`.

**Problem:** With database-per-service, there is no shared `KEYGENEJB` table. Two instances of `order-service` cannot safely use the same key table without a distributed lock.

**Solution — Hybrid approach:**

1. **During migration (coexistence phase):** Keep `KEYGENEJB` in a shared coordination database accessible to both monolith and microservices. The monolith continues using `@TableGenerator`; microservices use a lightweight key-range reservation service that allocates blocks from the same table. This preserves Integer PKs and avoids breaking existing foreign references.

2. **Post-migration (monolith retired):** Migrate to a snowflake-style ID scheme:
   - 64-bit long: `[41 bits timestamp][10 bits service-instance-id][13 bits sequence]`
   - Each service instance generates IDs independently — no coordination required
   - Monotonically increasing within a service instance (preserves database index locality)
   - No collision across instances (instance-id assigned by Kubernetes pod ordinal)

3. **Why not UUIDs:** The existing schema uses `INTEGER` PKs. UUIDs (128-bit) would require schema changes to all FK columns across all services simultaneously, and they fragment B-tree indexes. Snowflake IDs fit in a `BIGINT` column — a single-column type change that can be done incrementally.

4. **Migration of existing data:** During the coexistence phase, existing Integer IDs remain valid. New IDs start above the current max (e.g., `SELECT MAX(orderID) FROM ORDEREJB` → set snowflake epoch offset above this). No existing ID conflicts.

#### 5.3 Cross-Service Data References

JPA `@ManyToOne` and `@OneToOne` relationships that cross service boundaries are replaced by stored foreign keys (denormalized):

| Current JPA Relationship | Microservice Reference |
|---|---|
| `OrderDataBean.account` → `AccountDataBean` | `order.user_id VARCHAR(250)` (stores userID, not accountID) |
| `OrderDataBean.quote` → `QuoteDataBean` | `order.symbol VARCHAR(250)` (already the natural key) |
| `OrderDataBean.holding` → `HoldingDataBean` | `order.holding_id BIGINT` (cross-service FK, eventually consistent) |
| `HoldingDataBean.account` → `AccountDataBean` | `holding.user_id VARCHAR(250)` |
| `HoldingDataBean.quote` → `QuoteDataBean` | `holding.symbol VARCHAR(250)` |
| `AccountDataBean.profile` → `AccountProfileDataBean` | Co-located in account-service; remains a JPA relationship |

**Named queries that cross boundaries:**
- `orderejb.closedOrders` (line 58 of `OrderDataBean.java`): `WHERE o.account.profile.userID = :userID` — This navigates Order → Account → AccountProfile. In microservices, the order table stores `user_id` directly, so the query becomes `WHERE o.user_id = :userID`.
- `orderejb.completeClosedOrders` (line 59): Same navigation path, same simplification.

#### 5.4 GDPR Data Residency

EU user data must reside in EU data centers. The natural partitioning key is `userID` — the account-service determines user region at registration time:

- **account-service** and **portfolio-service** are deployed with region-aware database routing. EU users' data is stored in EU-West PostgreSQL instances.
- **quote-service** data (stock quotes) is not user-specific and is replicated globally.
- **order-service** stores `user_id` per order; EU users' orders are routed to EU-West instances using a sharding key.

**Right to erasure implementation:**
1. Admin-service receives erasure request for `userID`
2. Publishes `UserErasureRequested{userID}` event to all services
3. Each service:
   - account-service: deletes `AccountProfile` and `AccountIdentity`
   - portfolio-service: deletes all `Holding` records and `AccountBalance` for the user
   - order-service: anonymizes orders (replaces `user_id` with a hash, retains order structure for regulatory audit trail per MiFID II — configurable)
4. Each service publishes `UserErasureCompleted{userID, serviceName}` event
5. Admin-service tracks completion across all services, confirms full erasure

---

### 6. COBOL Settlement Adapter Layer

The legacy COBOL settlement system communicates via fixed-width file exchange on a batch schedule.

#### 6.1 Encapsulation Strategy — Anti-Corruption Layer (ACL)

Create a dedicated **settlement-adapter** sidecar/service that:

1. **Owns the file format knowledge** — all fixed-width record layouts, field positions, padding rules, and character encodings are defined in a single `settlement-file-format` library
2. **Exposes an internal API** to the order-service: `POST /internal/v1/settlement/batch` accepting a list of completed orders in JSON
3. **Translates** JSON → fixed-width files, writes them to the batch exchange directory
4. **Reads** settlement confirmations from the COBOL system's output files, translates them to `SettlementCompleted{orderID, status}` events

**Isolation guarantee:** If the COBOL file format changes (e.g., new fields, different padding):
- Only the `settlement-file-format` library and the `settlement-adapter` service change
- The order-service API contract (`/internal/v1/settlement/batch`) does not change
- No cascade to quote-service, account-service, or portfolio-service

#### 6.2 Deployment

The settlement-adapter runs as a Kubernetes `CronJob` (matching the batch schedule) or as a long-running pod with a file-watcher. It mounts a shared volume (or uses SFTP) for file exchange with the COBOL system.

---

### 7. Real-Time Streaming Architecture

#### 7.1 Quote Price Streaming

The existing flow:
1. `TradeSLSBBean.updateQuotePriceVolume()` → `publishQuotePriceChange()` → JMS Topic (`TradeStreamerTopic`)
2. `DTStreamer3MDB.onMessage()` → CDI event → `MarketSummaryWebSocket.onJMSMessage()` → WebSocket push

**Microservice flow:**
1. `quote-service` updates price in `quote_db` → publishes to Kafka topic `quotes.price-changes`
2. `quote-service` WebSocket handler consumes from Kafka → pushes to connected clients
3. Regional quote-service instances in US-East, EU-West, APAC subscribe to the same Kafka topic (Kafka MirrorMaker 2 for cross-region replication)

**Latency budget (<100ms within a region):**
- Kafka partition-local writes: ~2ms
- Kafka consumer poll: configurable via `fetch.max.wait.ms` (set to 10ms)
- WebSocket push: ~1ms
- Total intra-region: ~15ms (well within 100ms budget)
- Cross-region replication (MirrorMaker 2): 50–150ms depending on network; not within the 100ms budget for cross-region, which is why each region has a local quote-service instance

#### 7.2 MarketSummarySingleton Migration

The `MarketSummarySingleton` EJB (which recalculates market summary every 20 seconds via `@Schedule`) becomes a Kubernetes-native scheduled task within the quote-service:
- A background thread (or `@Scheduled` in Spring Boot / Quarkus equivalent) queries the local `quote_db` every 20 seconds
- Stores the result in an in-memory cache (replacing the `@Singleton` EJB's `@Lock(LockType.READ/WRITE)` pattern)
- Multiple quote-service replicas each maintain their own cache — eventual consistency is acceptable for market summary (it was already cached in the monolith with configurable staleness via `TradeConfig.getMarketSummaryInterval()`)

---

### 8. Kubernetes and Istio Deployment

#### 8.1 Per-Service Deployment Spec

Each service:
- Packaged as a container image (Quarkus or Spring Boot, replacing Liberty)
- Kubernetes `Deployment` with `readinessProbe` and `livenessProbe` (HTTP health checks)
- Istio sidecar injected for mTLS, traffic management, and distributed tracing

#### 8.2 Health Checks

Map to the existing monolith's ping servlets (`PingServlet`, `PingEJBLocal`, etc.) which are benchmarking primitives:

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

#### 8.3 Circuit Breakers (Istio DestinationRule)

```yaml
apiVersion: networking.istio.io/v1beta1
kind: DestinationRule
metadata:
  name: order-service
spec:
  host: order-service
  trafficPolicy:
    connectionPool:
      http:
        h2UpgradePolicy: DEFAULT
        maxRequestsPerConnection: 100
    outlierDetection:
      consecutiveErrors: 5
      interval: 30s
      baseEjectionTime: 30s
      maxEjectionPercent: 50
```

**Fault isolation example:** If order-service fails, the circuit breaker prevents cascade to quote-service. `getQuote()` and `getMarketSummary()` continue functioning — this was a key migration goal.

#### 8.4 Distributed Tracing (OpenTelemetry)

Each service includes the OpenTelemetry Java agent. Trace context is propagated via HTTP headers (`traceparent`, `tracestate`) and Kafka headers. The saga flow for `buy()` produces a single distributed trace spanning:
1. API Gateway → order-service (create order)
2. order-service → quote-service (get price)
3. order-service → portfolio-service (debit balance)
4. order-service → portfolio-service (create holding)

---

### 9. Migration Sequencing (Strangler Fig)

#### Phase 0: Preparation (Weeks 1–4)
- Set up Kubernetes cluster with Istio
- Deploy the monolith as-is in a container (Liberty in Docker — `Dockerfile` already exists in the repo)
- Set up Kafka cluster
- Set up shared `KEYGENEJB` coordination database
- Implement API gateway with Istio VirtualService routing all traffic to monolith
- Add OpenTelemetry instrumentation to monolith

#### Phase 1: Extract quote-service (Weeks 5–10)
- **Why first:** `QuoteDataBean` has zero inbound FK relationships. No other entity has a `@ManyToOne` pointing to Quote that would require cross-service joins. The `getQuote()` and `getAllQuotes()` methods in `TradeSLSBBean` are simple `entityManager.find()` calls with no transactional coupling to other entities.
- Extract `QuoteDataBean`, `MarketSummarySingleton`, `MarketSummaryDataBean`, `DTStreamer3MDB`, `MarketSummaryWebSocket` into a standalone service
- Replicate `QUOTEEJB` data to `quote_db` using CDC (Change Data Capture)
- Route `/api/v1/quotes/*` and `/api/v1/market/*` to quote-service via Istio
- Monolith's `TradeSLSBBean.updateQuotePriceVolume()` publishes to both JMS topic (for monolith consumers) and Kafka (for quote-service consumers) during transition
- **Validation:** Run JMeter load tests (using existing `jmeter_files/`) against both monolith and microservice paths; compare response correctness and latency

#### Phase 2: Extract account-service (Weeks 11–16)
- **Why second:** Login/logout/register operations are self-contained. The `login()` method reads `AccountProfileDataBean` and updates `AccountDataBean` counters — both of which will be in the account-service. No other service needs to write to these fields.
- Split `AccountDataBean` (auth fields to account-service, financial fields remain in monolith's DB for now)
- Replicate `ACCOUNTPROFILEEJB` and auth columns of `ACCOUNTEJB` to `account_db`
- Route `/api/v1/accounts/*` to account-service
- Monolith's `TradeAction.login()` rerouted via `TradeMicroserviceClient`
- **Risk:** The `register()` method creates both `AccountProfileDataBean` and `AccountDataBean` in one transaction (lines 579–606). During coexistence, registration is orchestrated by the monolith (which creates the profile in account-service via REST, then creates the financial account locally).

#### Phase 3: Extract portfolio-service (Weeks 17–22)
- **Why third:** Holdings queries (`getHoldings()`, `getHolding()`) are read-heavy and used in the portfolio display flow (`TradeServletAction.doPortfolio()`), which iterates holdings and calls `getQuote()` for each (lines 448–452). In microservices, portfolio-service calls quote-service for current prices.
- Move `HoldingDataBean` and `AccountDataBean` financial fields to `portfolio_db`
- Replace the `holdings.get("account").get("profile").get("userID")` JPA path query in `TradeSLSBBean.getHoldings()` (line 481) with a direct `WHERE user_id = :userID` query
- Route `/api/v1/portfolios/*` to portfolio-service

#### Phase 4: Extract order-service (Weeks 23–30)
- **Why last:** `buy()` and `sell()` are the most coupled operations. They require the saga pattern and depend on account-service, quote-service, and portfolio-service being available as microservices.
- Implement the buy/sell saga (Section 4.3)
- Move `OrderDataBean` to `order_db`
- Replace `DTBroker3MDB` JMS consumer with Kafka consumer
- Route `/api/v1/orders/*` to order-service
- **Critical path:** The `completeOrder()` method (lines 254–328 of `TradeSLSBBean`) creates holdings and removes them — this must call portfolio-service via the saga, not via direct JPA.

#### Phase 5: Retire monolith (Weeks 31–36)
- Switch all traffic to microservices
- Migrate from shared `KEYGENEJB` to per-service snowflake IDs
- Deploy settlement-adapter
- Remove monolith deployment
- Deploy regional quote-service instances for real-time streaming

---

### 10. Risk Mitigation

| Risk | Impact | Mitigation |
|---|---|---|
| Saga failure during buy/sell leaves inconsistent state | High — user balance debited but no holding created | Implement compensation events; use Kafka's exactly-once semantics; store saga state in order-service for recovery |
| KEYGENEJB ID collision during coexistence | High — duplicate PKs cause constraint violations | Shared coordination DB with row-level locking (same as current `SELECT ... FOR UPDATE` in `KeySequenceDirect`); allocation blocks prevent contention |
| Monolith and microservice both write to same data | High — split-brain | Use CDC + read-only replicas during transition; designate single writer per table per phase |
| Quote service latency exceeds 100ms budget | Medium — SLA violation | Deploy quote-service in each region; Kafka MirrorMaker 2 for cross-region replication; local caching with 20-second refresh (matching `MarketSummarySingleton` schedule) |
| COBOL file format change cascades to trading services | Medium — deployment coupling | Anti-corruption layer in settlement-adapter; format changes isolated to adapter library |
| JPA relationship queries break after entity split | High — runtime errors | Static analysis of all `CriteriaQuery` paths and named queries before each phase; replace JPA navigations with direct foreign key queries |

---

### 11. Decomposition Methodology: Mono2Micro and Static Analysis

The service boundaries proposed above are informed by:

1. **Static class-dependency analysis:** The `TradeSLSBBean` session bean is the central coupling point. Its methods can be partitioned by which entities they read/write. Methods that only touch `QuoteDataBean` (e.g., `getQuote()`, `getAllQuotes()`) have zero dependency on Account or Order entities, confirming Quote as an independent bounded context.

2. **Data-write affinity analysis:** Examining which methods write to which tables reveals natural clusters:
   - `login()/logout()` → write `ACCOUNTEJB` (auth columns only)
   - `buy()/sell()/completeOrder()` → write `ORDEREJB`, `HOLDINGEJB`, `ACCOUNTEJB` (balance columns)
   - `updateQuotePriceVolume()` → write `QUOTEEJB` only

3. **IBM Mono2Micro-style runtime trace partitioning:** The monolith's `TradeScenarioServlet` defines the standard DayTrader workload mix (login → home → quote → buy/sell → portfolio → logout). Runtime traces of this scenario would show that Quote reads are decoupled from Account writes, confirming the static analysis.

4. **JMS message flow topology:** The two JMS destinations (`TradeBrokerQueue` for order processing, `TradeStreamerTopic` for quote streaming) already represent distinct bounded contexts communicating asynchronously — the microservice decomposition formalizes this boundary.

---

### 12. Independent Modifiability Assessment

For each proposed service, can it be independently modified, tested, and deployed?

| Service | Independent Modification | Independent Testing | Independent Deployment |
|---|---|---|---|
| **quote-service** | ✅ No FK dependencies; schema changes affect only `QUOTEEJB` | ✅ Testable with mock data; no dependency on Account or Order | ✅ Stateless reads + cached market summary; rolling updates safe |
| **account-service** | ✅ Profile/auth schema changes isolated | ✅ Login/logout testable with mock credentials | ✅ Session-management changes don't affect trading |
| **portfolio-service** | ⚠️ Balance changes must be coordinated with order-service saga | ✅ Holdings CRUD testable with mock orders | ⚠️ Balance schema changes require saga update |
| **order-service** | ⚠️ Saga coordinator — changes to buy/sell flow affect all services | ⚠️ Integration tests require running account, quote, and portfolio stubs | ⚠️ Saga version changes require coordinated deployment |
| **settlement-adapter** | ✅ File format changes isolated behind ACL | ✅ Testable with sample fixed-width files | ✅ Batch-only; independent deployment cycle |

The order-service is the least independently modifiable, which is inherent to its role as a saga coordinator. This is mitigated by:
- Versioned saga protocols (saga events include a `sagaVersion` field)
- Consumer-driven contract tests (Pact) between order-service and its dependencies
- Feature flags for saga flow changes (old and new saga versions run in parallel during rollout)

---

### 13. Summary of Key Decisions

1. **Account entity split**: Auth data (loginCount, logoutCount, lastLogin) → account-service; financial data (balance, openBalance) → portfolio-service. Justified by different write patterns and coupling implications.
2. **Quote-first extraction**: QuoteDataBean has zero inbound FK dependencies — cleanest extraction boundary.
3. **Snowflake IDs post-migration**: Replaces shared `KEYGENEJB` table; preserves BIGINT compatibility and index locality.
4. **Choreography-based saga for buy/sell**: Replaces the JTA transaction in `TradeSLSBBean.buy()` with event-driven compensation.
5. **Kafka replaces JMS**: `TradeBrokerQueue` → `orders.commands`; `TradeStreamerTopic` → `quotes.price-changes`.
6. **Settlement ACL**: COBOL file format changes isolated in settlement-adapter; JSON API boundary prevents cascade.
7. **Istio VirtualService for strangler fig**: Progressive traffic shifting from monolith to microservices per bounded context.
