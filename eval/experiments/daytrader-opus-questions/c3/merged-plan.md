# Merged Plan

## DayTrader 7 Monolith-to-Microservices Migration — Comprehensive Plan

---

## 1. Codebase Analysis: Current Architecture and Coupling

### 1.1 Entity Relationship Map

The monolith's single persistence unit (`daytrader`) contains 5 JPA entities:

```
AccountProfileDataBean (PK: userID)
  └──1:1──► AccountDataBean (PK: accountID, FK: PROFILE_USERID)
                ├──1:N──► OrderDataBean (PK: orderID, FK: ACCOUNT_ACCOUNTID)
                │             ├──N:1──► QuoteDataBean (FK: QUOTE_SYMBOL, EAGER fetch)
                │             └──1:1──► HoldingDataBean (FK: HOLDING_HOLDINGID)
                └──1:N──► HoldingDataBean (PK: holdingID, FK: ACCOUNT_ACCOUNTID)
                              └──N:1──► QuoteDataBean (FK: QUOTE_SYMBOL, EAGER fetch)

QuoteDataBean (PK: symbol) — standalone, referenced by Orders and Holdings
```

**Critical coupling**: `OrderDataBean` and `HoldingDataBean` both use `@ManyToOne(fetch = FetchType.EAGER)` on `QuoteDataBean`, forcing joins to the quotes table on every query. This hard coupling must be broken during decomposition.

### 1.2 Business Logic Layer — God Interface

The `TradeServices` interface (25 methods) bundles all domain operations into a single contract:
- **Account**: `login`, `logout`, `register`, `getAccountData`, `getAccountProfileData`, `updateAccountProfile`
- **Quote**: `getQuote`, `getAllQuotes`, `createQuote`, `updateQuotePriceVolume`, `getMarketSummary`
- **Order**: `buy`, `sell`, `queueOrder`, `completeOrder`, `cancelOrder`, `getOrders`, `getClosedOrders`
- **Portfolio**: `getHoldings`, `getHolding`
- **Admin**: `resetTrade`

`TradeSLSBBean` (728 lines) implements all operations with a single JPA `EntityManager` spanning all 5 entities. `TradeAction` acts as a facade delegating to either `TradeSLSBBean` (EJB3) or `TradeDirect` (JDBC).

### 1.3 Performance-Critical Hot Paths

[Source: performance]

**Hot Path 1 — Quote Retrieval**: `TradeSLSBBean.getQuote()` is a simple PK lookup but JPA L2 cache is disabled (`<shared-cache-mode>NONE</shared-cache-mode>`), so every call hits the database. `MarketSummarySingleton` refreshes every 20 seconds via `@Schedule(second = "*/20")` with read/write locks.

**Hot Path 2 — Order Processing**: A single `buy()` involves 3 entity lookups, 1 persist, 1 balance update, and potentially a JMS publish — all within a single CMT `REQUIRED` transaction. This is the tightest coupling.

### 1.4 Current Security Posture

[Source: security]

| Mechanism | Location | Vulnerability |
|-----------|----------|---------------|
| HTTP BASIC auth | `web.xml` line 304 | Credentials sent base64-encoded per request |
| Plaintext passwords | `AccountDataBean.login()` does `profile.getPassword().equals(password)` | Passwords stored unencrypted in DB |
| Password in error logs | `AccountDataBean.login()` throws exception containing password | Password disclosure in logs |
| Password in trace logs | `TradeSLSBBean.login()` line 556 logs password | Credential leakage |
| Session identity | `session.getAttribute("uidBean")` | Session fixation risk, no CSRF protection |
| Hardcoded DB credentials | `server.xml` plaintext `password="db_password"` | Secret in source control |

### 1.5 Single Points of Failure

[Source: reliability]

| Component | Failure Impact | Current Mitigation |
|-----------|---------------|-------------------|
| Single relational database | Total system outage | None; no read replicas |
| JMS TradeBrokerQueue | Async order processing stops; `DTBroker3MDB` discards redelivered messages (silent data loss) | None |
| JMS TradeStreamerTopic | Quote price notifications lost | `MarketSummaryWebSocket` falls back to 2s polling |
| KEYGENEJB table | ID generation blocked; all entity creation fails | allocationSize=1000 mitigates but doesn't eliminate contention |
| Liberty application server | Complete outage | No clustering |

### 1.6 Messaging Dependencies

- **TradeBrokerQueue** (JMS Queue): `TradeSLSBBean.queueOrder()` → consumed by `DTBroker3MDB` for async order completion
- **TradeStreamerTopic** (JMS Topic): `TradeSLSBBean.publishQuotePriceChange()` → consumed by `DTStreamer3MDB` → CDI events → `MarketSummaryWebSocket`

These JMS-based patterns are natural seams for decomposition.

### 1.7 Key Coupling Anti-Patterns

| Anti-Pattern | Location | Impact |
|---|---|---|
| God Interface | `TradeServices` (25 methods, 6 entity types) | Must split into domain-specific interfaces |
| Shared EntityManager | `TradeSLSBBean` — single PersistenceContext | Must split into per-service databases |
| EAGER fetch across domains | `OrderDataBean.quote`, `HoldingDataBean.quote` | Replace FK joins with ID references + API calls |
| Static mutable state | `TradeConfig` — global config as static fields | Externalize per-service configuration |
| Circular dependency | `TradeSLSBBean.completeOrder()` creates `new TradeAction()` | Break with events |
| Cross-domain side-effect | `buy()`/`sell()` calls `updateQuotePriceVolume()` | Make async event |

### 1.8 Database Schema Performance Characteristics

[Source: performance]

| Table | PK | Access Pattern | Concern |
|-------|-----|----------------|---------|
| `QUOTEEJB` | `SYMBOL` (varchar) | Read-heavy, write on trades | No caching enabled |
| `ACCOUNTEJB` | `ACCOUNTID` (int, generated) | Read on every operation via profile join | FK coupling |
| `ACCOUNTPROFILEEJB` | `USERID` (varchar) | PK lookup on every authenticated operation | — |
| `ORDEREJB` | `ORDERID` (int, generated) | High write volume | Indexes on ACCOUNTID, HOLDINGID, CLOSED_ORDERS |
| `HOLDINGEJB` | `HOLDINGID` (int, generated) | Created on buy, deleted on sell | — |
| `KEYGENEJB` | `KEYNAME` | Contention bottleneck for ID generation | allocationSize=1000 mitigates |

---

## 2. Service Decomposition: Bounded Contexts and Aggregate Roots

### 2.1 Identified Bounded Contexts

Based on domain analysis, 5 bounded contexts with clear aggregate roots, plus supporting services:

#### BC1: Account Service
- **Aggregate Root**: `AccountDataBean` (with `AccountProfileDataBean` as value object)
- **Source classes**: Account methods from `TradeSLSBBean` (lines 500-606), `TradeServletAction.doAccount()`, `AccountDataJSF`, `LoginValidator`
- **Owns tables**: `accountejb`, `accountprofileejb`, `keygenejb` (account keys)
- **Operations**: `login`, `logout`, `register`, `getAccountData`, `getAccountProfileData`, `updateAccountProfile`
- **Data classification**: CONFIDENTIAL — EU PII (fullName, address, email, creditCard)
- **GDPR scope**: Primary data controller

#### BC2: Quote Service
- **Aggregate Root**: `QuoteDataBean`
- **Source classes**: Quote methods from `TradeSLSBBean` (lines 403-468), `MarketSummarySingleton`, `MarketSummaryWebSocket`, `DTStreamer3MDB`, `QuoteJSF`, `MarketSummaryJSF`
- **Owns tables**: `quoteejb`
- **Operations**: `getQuote`, `getAllQuotes`, `createQuote`, `updateQuotePriceVolume`, `getMarketSummary`
- **Data classification**: PUBLIC — no PII
- **Rationale for including Market Summary**: Market summary computes over quote data exclusively; separating it adds a network hop without clear benefit. The `MarketSummarySingleton` becomes an in-memory aggregation within Quote Service, computed from the `quote.price.changed` Kafka stream. [Trade-off: Performance plan proposes a separate Market Summary Service for independent scaling. If quote volume exceeds single-service capacity, extract later.]

#### BC3: Order Service
- **Aggregate Root**: `OrderDataBean`
- **Source classes**: Order methods from `TradeSLSBBean` (lines 124-400), `DTBroker3MDB`, `CompleteOrderThread`, `OrderDataJSF`, `OrdersAlertFilter`
- **Owns tables**: `orderejb`, `keygenejb` (order keys)
- **Operations**: `buy`, `sell`, `queueOrder`, `completeOrder`, `cancelOrder`, `getOrders`, `getClosedOrders`
- **Data classification**: CONFIDENTIAL — trading orders linked to accounts

#### BC4: Portfolio Service
- **Aggregate Root**: `HoldingDataBean`
- **Source classes**: Holding methods from `TradeSLSBBean` (lines 471-497), `PortfolioJSF`, `HoldingData`
- **Owns tables**: `holdingejb`, `keygenejb` (holding keys)
- **Operations**: `getHoldings`, `getHolding`, `createHolding`
- **Data classification**: CONFIDENTIAL — holdings linked to accounts

#### BC5: API Gateway / Web BFF
- **No aggregate root** — thin routing layer + security enforcement point
- **Source classes**: `TradeAppServlet`, `TradeScenarioServlet`, `TradeServletAction`, JSF beans, `TradeConfigServlet`
- **Owns tables**: None
- **Role**: Request routing, JWT validation, TLS termination, rate limiting

#### Supporting Services

- **Streaming Gateway**: WebSocket fan-out to browser clients, consuming from regional Kafka topics. 3 pods per region, each handling up to 10,000 WebSocket connections. [Source: performance]
- **Settlement Adapter**: Anti-Corruption Layer for COBOL settlement system. Kubernetes CronJob (not long-running). [Source: reliability]
- **Erasure Registry Service**: Tracks GDPR erasure requests across all services, provides DPO dashboard. [Source: security]
- **Audit Log Service**: Immutable append-only audit trail for all trading operations. [Source: security]

### 2.2 Service Dependency Graph

```
                    ┌──────────────────┐
                    │   API Gateway    │
                    │  (JWT validation,│
                    │   TLS, routing)  │
                    └──┬──┬──┬──┬─────┘
                       │  │  │  │
              ┌────────┘  │  │  └────────┐
              ▼           ▼  ▼           ▼
        ┌──────────┐ ┌──────────┐ ┌──────────────┐
        │ Account  │ │  Quote   │ │  Portfolio   │
        │ Service  │ │  Service │ │   Service    │
        └──────────┘ └──────────┘ └──────┬───────┘
              ▲           ▲              │
              │           │         reads quote
         owns user   reads quote    prices for
         identity    prices for    valuation
              │      order pricing      │
              │           │              │
              │      ┌────┴─────┐        │
              └──────┤  Order   ├────────┘
                     │  Service │
                     └────┬─────┘
                          │
                   ┌──────┴──────────┐
                   │  Settlement     │
                   │   Adapter       │
                   └─────────────────┘
```

**Dependency rules** (to minimize coupling):
1. Order Service → Quote Service: get current price at order time (sync gRPC)
2. Order Service → Account Service: validate user and reserve balance (sync gRPC)
3. Order Service emits `OrderCompleted` event → Portfolio Service creates/removes holdings (async Kafka)
4. Quote Service emits `QuotePriceChanged` event → Streaming Gateway fans out to clients (async Kafka)
5. Portfolio Service → Quote Service: current valuation (sync gRPC, cacheable)
6. Settlement Adapter consumes from Order Service (batch, pull-based via Kafka)

### 2.3 Mapping Monolith Classes to Microservice Locations

| Monolith Class | Target Service | Target Location | Transformation |
|---|---|---|---|
| `AccountDataBean` | Account Service | `domain/model/Account.java` + `adapter/outbound/persistence/AccountEntity.java` | Split domain from persistence model |
| `AccountProfileDataBean` | Account Service | `domain/model/AccountProfile.java` (value object) | Stays with Account aggregate |
| `QuoteDataBean` | Quote Service | `domain/model/Quote.java` | Remove cross-service FK references |
| `OrderDataBean` | Order Service | `domain/model/Order.java` | Replace entity refs with `String userID`, `String symbol` |
| `HoldingDataBean` | Portfolio Service | `domain/model/Holding.java` | Replace entity refs with `String userID`, `String symbol` |
| `TradeSLSBBean` (728 lines) | **Split across 4 services** | Domain services in each | Extract methods per bounded context |
| `TradeDirect` | **Eliminated** | — | Each service gets own data access |
| `TradeAction` | API Gateway / services | Thin REST/gRPC controllers | No longer God class |
| `TradeConfig` | Each service | `config/ServiceConfiguration.java` | Externalized to ConfigMaps |
| `DTBroker3MDB` | Order Service | `adapter/inbound/messaging/OrderEventConsumer.java` | JMS → Kafka consumer |
| `DTStreamer3MDB` | Quote Service | `adapter/inbound/messaging/QuotePriceEventConsumer.java` | JMS → Kafka consumer |
| `MarketSummarySingleton` | Quote Service | `domain/service/MarketSummaryService.java` | In-memory aggregation from Kafka stream |
| `MarketSummaryWebSocket` | Streaming Gateway | WebSocket endpoint | Fed by regional Kafka |

---

## 3. Internal Service Architecture (Hexagonal)

[Source: maintainability]

Each microservice follows a consistent hexagonal architecture:

```
{service-name}/
├── src/main/java/com/daytrader/{service}/
│   ├── domain/                          # Pure business logic, no framework deps
│   │   ├── model/                       # Entities and value objects
│   │   │   └── {AggregateRoot}.java
│   │   ├── event/                       # Domain events
│   │   │   └── OrderCompleted.java
│   │   ├── port/
│   │   │   ├── inbound/                 # Use cases / application services
│   │   │   │   └── BuyStockUseCase.java
│   │   │   └── outbound/               # Repository and external service interfaces
│   │   │       ├── OrderRepository.java
│   │   │       └── QuoteServiceClient.java
│   │   └── service/
│   │       └── OrderDomainService.java
│   ├── adapter/
│   │   ├── inbound/
│   │   │   ├── rest/                    # REST controllers (external API)
│   │   │   ├── grpc/                    # gRPC services (internal API)
│   │   │   └── messaging/              # Kafka consumers
│   │   └── outbound/
│   │       ├── persistence/             # JPA repositories + entities
│   │       ├── messaging/              # Kafka producers
│   │       └── client/                 # gRPC clients to other services
│   └── config/
├── src/main/resources/
│   ├── application.yaml
│   ├── db/migration/                    # Flyway migrations
│   └── api/
│       └── {service}-api.yaml           # OpenAPI spec (contract-first)
├── src/test/java/
│   ├── domain/                          # Unit tests (no framework, fast)
│   ├── adapter/                         # Integration tests
│   └── contract/                        # Consumer-driven contract tests
├── Dockerfile
├── helm/
└── pom.xml
```

**Rationale**: Separating domain model from persistence model ensures domain logic is testable without frameworks. Ports define clear interfaces; adapters are independently replaceable.

### 3.1 Shared Libraries Strategy

Extract as versioned Maven artifacts to avoid duplication without tight coupling:

- **`daytrader-common-types`**: Shared DTOs/events for API contracts (e.g., `OrderCompletedEvent`, `QuotePriceDTO`). Versioned independently.
- **`daytrader-observability`**: OpenTelemetry instrumentation, structured logging, health check base classes.
- **`daytrader-test-support`**: Contract test base classes, test fixtures, embedded Kafka/DB utilities.

**Anti-pattern to avoid**: Do NOT create a shared `daytrader-domain` library — this recreates `TradeServices` coupling.

---

## 4. Inter-Service Communication Strategy

### 4.1 Communication Pattern Decision Matrix

[Source: performance, with REST/gRPC trade-off resolved]

| Interaction | Current (Monolith) | Proposed | Justification |
|-------------|-------------------|----------|---------------|
| `getQuote(symbol)` | JPA PK lookup | **gRPC unary** (service-to-service) / **REST** (external API) | gRPC binary protocol ~10x less overhead than REST JSON for internal calls; REST for browser/external compatibility |
| `buy(userID, symbol, quantity)` | Single JPA transaction | **Orchestration-based saga** via Kafka | Cannot maintain distributed XA; eventual consistency with compensation |
| `updateQuotePriceVolume()` | JPA update + JMS topic | **Kafka topic** (`quote.price.changed`) | Replaces JMS `TradeStreamerTopic`; enables multi-region replication |
| `getMarketSummary()` | Singleton EJB | **In-memory aggregation** within Quote Service | Decouples from scheduled DB query; rebuilt from Kafka stream |
| `completeOrder()` | JMS Queue → MDB | **Kafka consumer group** | Replaces `TradeBrokerQueue`; partitioned by orderID |
| `getHoldings(userID)` | JPA criteria query | **gRPC unary** (Portfolio Service) | Read path; moderate frequency |
| `login/logout` | JPA update | **gRPC unary** → Keycloak OIDC | Low frequency; proper auth infrastructure |

**Decision framework**:
- **Synchronous (gRPC)**: Caller blocks on response, latency <10ms budget, read-only context
- **Asynchronous (Kafka)**: Cross-boundary side effects, fan-out required, downstream failure shouldn't fail upstream

### 4.2 API Specifications

#### Account Service API
```yaml
POST   /api/v1/accounts                    # register()
POST   /api/v1/accounts/login              # → Keycloak OIDC, returns JWT
POST   /api/v1/accounts/{userID}/logout    # logout()
GET    /api/v1/accounts/{userID}           # getAccountData()
GET    /api/v1/accounts/{userID}/profile   # getAccountProfileData()
PUT    /api/v1/accounts/{userID}/profile   # updateAccountProfile()
PATCH  /api/v1/accounts/{userID}/balance   # reserve/debit/credit (internal gRPC)
DELETE /api/v1/accounts/{userID}           # GDPR right to erasure
```

#### Quote Service API
```yaml
GET    /api/v1/quotes/{symbol}             # getQuote()
GET    /api/v1/quotes                      # getAllQuotes() — paginated
POST   /api/v1/quotes                      # createQuote()
PATCH  /api/v1/quotes/{symbol}/price       # updateQuotePriceVolume() — internal
GET    /api/v1/market/summary              # getMarketSummary()
WS     /ws/v1/market/summary              # WebSocket (via Streaming Gateway)
```

#### Order Service API
```yaml
POST   /api/v1/orders/buy                  # buy(userID, symbol, quantity)
POST   /api/v1/orders/sell                 # sell(userID, holdingID)
GET    /api/v1/orders?userID={userID}      # getOrders()
GET    /api/v1/orders/closed?userID={userID}  # getClosedOrders()
PUT    /api/v1/orders/{orderID}/cancel     # cancelOrder()
GET    /api/v1/orders/{orderID}            # getOrder()
```

#### Portfolio Service API
```yaml
GET    /api/v1/portfolios/{userID}/holdings          # getHoldings()
GET    /api/v1/portfolios/{userID}/holdings/{id}     # getHolding()
GET    /api/v1/portfolios/{userID}/valuation          # computed via Quote Service
```

### 4.3 Async Event Contracts

| Event | Producer | Consumer(s) | Replaces |
|---|---|---|---|
| `OrderCompleted` | Order Service | Portfolio Service, Settlement Adapter | `TradeSLSBBean.completeOrder()` directly calling `createHolding()`/`remove(holding)` |
| `QuotePriceChanged` | Quote Service | Streaming Gateway, Market Summary cache | `publishQuotePriceChange()` via JMS Topic |
| `OrderSubmitted` | Order Service | Order Service (async processor) | `queueOrder()` via JMS Queue |
| `UserErasureRequested` | Account Service | Order Service, Portfolio Service, Erasure Registry | New — GDPR |
| `UserErasureCompleted` | Each service | Erasure Registry | New — GDPR confirmation |

Events published via Apache Kafka with Avro schemas registered in Schema Registry for backward-compatible evolution.

### 4.4 Kafka Topic Design

[Source: performance]

```
Topic: quote.price.changed
  Partitions: 100 (aligned with top quotes for market summary)
  Partition key: symbol
  Retention: 1 hour (streaming data)
  Replication factor: 3

Topic: order.events
  Partitions: 50
  Partition key: orderID
  Retention: 7 days
  Replication factor: 3

Topic: account.events
  Partitions: 20
  Partition key: userID
  Retention: 7 days
  Replication factor: 3

Topic: audit.events
  Partitions: 10
  Partition key: service
  Retention: infinite (regulatory requirement)
  Replication factor: 3
```

---

## 5. The Buy/Sell Saga — Distributed Transaction

### 5.1 Current Monolith Transaction (Single ACID)

`TradeSLSBBean.buy()` in one `@TransactionAttribute(REQUIRED)`:
1. Find profile → get account → find quote → create order → debit balance → complete order → update quote price

### 5.2 Saga Design (Orchestration-Based)

[Source: reliability for saga state; performance for latency analysis]

**Saga Orchestrator** in Order Service tracks state in a local table:

```sql
CREATE TABLE saga_state (
    saga_id         UUID PRIMARY KEY,
    order_id        BIGINT NOT NULL,
    current_step    VARCHAR(50),
    status          VARCHAR(20),  -- STARTED, COMPENSATING, COMPLETED, FAILED
    created_at      TIMESTAMP,
    updated_at      TIMESTAMP,
    retry_count     INTEGER DEFAULT 0,
    context         JSONB
);
```

**Rationale for orchestration over choreography**: The buy/sell flow has a clear linear sequence with compensating actions. An orchestrator centralizes saga state and compensation logic in the Order Service, making it easier to reason about failure modes and debug incomplete sagas. Pure choreography would scatter saga logic across 4 services.

**Buy saga flow:**
```
Order Service: buy(userID, symbol, quantity)
  Step 1: Call Quote Service (gRPC, ~2ms) → get current price
  Step 2: Call Account Service (gRPC, ~2ms) → reserveBalance(userID, amount) → reservationID
  Step 3: Persist order as "open" locally (~3ms)
  Step 4: Publish OrderSubmitted to Kafka (~1ms async)

  Async completion:
  Step 5: Order Processor: completeOrder()
    ├─ If buy: Emit OrderCompleted → Portfolio Service creates holding
    ├─ If failure: Account Service → releaseReservation(reservationID) [compensating tx]
  Step 6: Emit QuotePriceUpdateRequested → Quote Service updates price/volume
```

**Sell saga flow:**
```
  Step 1: Order Service → Create sell order (status: PENDING)
  Step 2: Portfolio Service → Validate and lock holding (mark PENDING_SELL)
          ✗ Holding not found → Cancel order [compensating tx]
  Step 3: Quote Service → Update volume
  Step 4: Portfolio Service → Remove holding
  Step 5: Account Service → Credit balance (quantity × price - fee)
  Step 6: Order Service → Complete order (status: COMPLETED)
```

**Latency analysis:**
- Synchronous path (steps 1-3): ~7ms — user-facing latency
- Asynchronous path (steps 4-6): ~50ms via Kafka — invisible to user
- **Consistency trade-off**: Account Service uses "reservation" pattern — funds reserved on sync call, confirmed or released on saga outcome. Replaces monolith's `@TransactionAttribute(REQUIRED)` with eventual consistency.

### 5.3 Outbox Pattern for Reliable Event Publishing

[Source: reliability]

The saga requires atomic local-persist + event-publish. Without this guarantee, a service could persist state (e.g., create an order) but fail to publish the corresponding event (e.g., `OrderSubmitted`), causing the saga to deadlock. This is the **dual-write problem**.

**Solution — Transactional Outbox**:

```sql
CREATE TABLE outbox (
    event_id    UUID PRIMARY KEY,
    aggregate_type VARCHAR(50) NOT NULL,  -- e.g., 'Order', 'Account'
    aggregate_id   VARCHAR(250) NOT NULL,
    event_type  VARCHAR(50) NOT NULL,     -- e.g., 'OrderSubmitted', 'FundsReserved'
    payload     JSONB NOT NULL,
    created_at  TIMESTAMP DEFAULT NOW(),
    published   BOOLEAN DEFAULT FALSE
);
```

**Flow**:
1. Service persists state change AND writes event to `outbox` table in the **same database transaction**
2. A Debezium CDC connector (or polling publisher) reads new rows from the `outbox` table
3. Publisher sends the event to Kafka
4. Publisher marks the row as `published = TRUE` (or deletes it)

This guarantees at-least-once delivery: if the publisher crashes after persisting but before publishing, it will retry on restart. Combined with idempotent consumers (Section 5.4), this achieves exactly-once semantics end-to-end.

**Each service that participates in sagas** (Order, Account, Portfolio) includes an outbox table and a CDC connector.

### 5.4 Idempotency

[Source: reliability]

Every service operation must be idempotent for safe retries:
- **Order creation**: Idempotency key = `{userId}:{symbol}:{quantity}:{clientTimestamp}` in Redis, 5-minute TTL
- **Fund reservation**: Idempotency key = `{sagaId}:{step}` — re-reserving same saga is no-op
- **Holding creation**: Idempotency key = `{orderId}` — same order cannot create duplicate holdings

### 5.5 Eventual Consistency Windows

| Data | Window | User Impact |
|------|--------|-------------|
| Account balance after trade | 2–5 seconds | Balance may show pre-trade amount briefly |
| Portfolio after buy | 2–5 seconds | New holding may not appear immediately |
| Quote volume after trade | <1 second | Negligible; volume is approximate |
| Market summary | 20 seconds (same as current `@Schedule` interval) | No degradation |

---

## 6. Authentication and Authorization Architecture

[Source: security]

### 6.1 Replace BASIC Auth with OAuth2/OIDC

**Phase 1 — Identity Provider:**
- Deploy Keycloak as OIDC provider within the Kubernetes cluster
- Migrate user credentials from `accountprofileejb.PASSWD` (plaintext) to Keycloak with bcrypt hashing
- Issue JWT access tokens with claims: `sub` (userID), `region` (US-East/EU-West/APAC), `roles`

**Phase 2 — API Gateway as Security Enforcement Point:**
- API Gateway validates JWT tokens on every request
- Terminates TLS externally, enforces authentication before routing
- Maps current security roles (`grp1-5`, `AllAuthenticated`) to OIDC scopes/roles

**Phase 3 — JWT Propagation:**
```
Client → [TLS] → API Gateway (validate JWT) → [mTLS] → Service
```
- JWT propagated in `Authorization: Bearer <token>` header for all inter-service calls
- Services extract `userID` from JWT `sub` claim instead of `session.getAttribute("uidBean")`
- Quote Service can accept unauthenticated requests (public market data)

### 6.2 Service-to-Service Authentication (mTLS via Istio)

- **PeerAuthentication**: Starts in `PERMISSIVE` mode during Phase 0-1 (allows monolith without sidecar to communicate with extracted services). Transitions to `STRICT` in Phase 2 after Account Service extraction, when all critical services have Istio sidecars.
- Each service gets SPIFFE identity: `spiffe://daytrader.io/ns/trading/sa/<service-name>`
- **Deny-by-default** AuthorizationPolicy — explicit allow rules only:

```yaml
apiVersion: security.istio.io/v1
kind: AuthorizationPolicy
metadata:
  name: settlement-adapter-access
spec:
  selector:
    matchLabels:
      app: settlement-adapter
  rules:
  - from:
    - source:
        principals: ["cluster.local/ns/trading/sa/order-service"]
    to:
    - operation:
        methods: ["POST"]
        paths: ["/api/v1/settlements"]
```

Allowed communication paths:
- Order Service → Quote Service (read quotes for pricing)
- Order Service → Account Service (debit/credit balances)
- Order Service → Portfolio Service (create/remove holdings)
- Order Service → Settlement Adapter (end-of-day batch)
- Portfolio Service → Quote Service (get current prices for valuation)
- Settlement Adapter → Order Service (mark orders as settled)

### 6.3 Current Vulnerability Remediation

| Current Issue | Remediation | Phase |
|---|---|---|
| Plaintext passwords in DB | Bcrypt hashing via Keycloak; drop `PASSWD` column | Phase 0 |
| Password in error messages (`AccountDataBean.login()`) | Remove; auth handled by Keycloak | Phase 0 |
| Password in trace logs (`TradeSLSBBean.login()` line 556) | Remove; no passwords flow through services | Phase 0 |
| Session fixation (`TradeAppServlet`) | Stateless JWT tokens; no server-side sessions | Phase 1 |
| No CSRF protection | API Gateway adds CSRF tokens for browser clients | Phase 1 |
| Hardcoded DB credentials (`server.xml`) | Kubernetes Secrets + HashiCorp Vault | Phase 0 |

---

## 7. Secret Management

[Source: security]

### 7.1 HashiCorp Vault Integration

- Vault deployed in HA mode (dedicated namespace `vault-system`)
- Kubernetes authentication: each service's ServiceAccount authenticates to Vault
- **Dynamic secrets** for databases: Vault generates short-lived PostgreSQL credentials per service

| Secret Type | Vault Path | Authorized Services | Rotation |
|-------------|-----------|-------------------|----------|
| Account DB credentials | `database/creds/account-service` | Account Service only | Dynamic (1-hour TTL) |
| Order DB credentials | `database/creds/order-service` | Order Service only | Dynamic (1-hour TTL) |
| Portfolio DB credentials | `database/creds/portfolio-service` | Portfolio Service only | Dynamic (1-hour TTL) |
| Quote DB credentials | `database/creds/quote-service` | Quote Service only | Dynamic (1-hour TTL) |
| OIDC client secrets | `secret/data/oidc/<service>` | Each service | 90 days |
| Settlement encryption key | `transit/keys/settlement` | Settlement Adapter only | Quarterly |
| Kafka SASL credentials | `secret/data/kafka/<service>` | Each service | 30 days |
| TLS certificates | Managed by Istio/cert-manager | Automatic | Auto-renewed |

**Injection**: Vault Agent Sidecar — secrets mounted as files in `emptyDir` volumes, never in environment variables (prevents `/proc` exposure).

---

## 8. GDPR Compliance Architecture

### 8.1 Data Residency Enforcement

[Source: security]

**Regional Database Instances** for PII-containing services:

| Service | EU-West | US-East | APAC | Rationale |
|---------|---------|---------|------|-----------|
| Account Service | ✓ (EU users) | ✓ (US users) | ✓ (APAC users) | PII owner |
| Order Service | ✓ | ✓ | ✓ | Orders linked to accounts |
| Portfolio Service | ✓ | ✓ | ✓ | Holdings linked to accounts |
| Quote Service | Global (replicated) | — | — | No PII; replicated for latency |

**Routing enforcement**:
1. User `region` attribute stored in OIDC token at registration
2. API Gateway extracts `region` from JWT, routes to correct regional cluster via `X-User-Region` header
3. Istio `VirtualService` routes based on header
4. **Hard enforcement**: Regional DB credentials only available in corresponding cluster
5. Kubernetes `NetworkPolicy` prevents cross-region DB pod access
6. PostgreSQL `pg_hba.conf` restricts connections to regional VPC IP ranges

### 8.2 Right to Erasure

**Choreographed erasure via Kafka events:**

```
1. User requests erasure via Account Service API
2. Account Service publishes UserErasureRequested to Kafka (durable, 30-day retention)
3. Each service processes:
   - Account Service: Delete profile, account, credentials from Keycloak
   - Order Service: Anonymize orders (replace userId with irreversible hash)
   - Portfolio Service: Delete all holdings for userID
   - Settlement Adapter: Crypto-shred (destroy per-user encryption key)
4. Each service publishes UserErasureCompleted confirmation
5. Erasure Registry aggregates confirmations (72-hour timeout)
6. If any service doesn't confirm: alert DPO, retry, escalate
```

**Erasure Registry Service**:
- Tracks all erasure requests with per-service status
- DPO admin dashboard
- Retains proof of erasure (metadata only, no PII) for audits
- Automated weekly PII scan validates no orphaned data

### 8.3 Regulatory Retention vs. Right to Erasure

[Source: security]

Trading records subject to financial retention (e.g., MiFID II, 5 years):
- **Anonymization over deletion** for orders within retention period: replace `userID` with irreversible hash
- **Settlement files**: Encrypt with per-user key; upon erasure, destroy key (crypto-shredding)
- **Audit log**: Erasure request retained (without PII) to prove compliance

---

## 9. Data Strategy: Database-per-Service

### 9.1 Database Ownership

| Service | Database | Technology | Rationale |
|---------|----------|-----------|-----------|
| Account Service | `account_db` | PostgreSQL (per region) | ACID for balance; regional for GDPR |
| Quote Service | `quote_db` | PostgreSQL + Redis (read-through cache) | Read-heavy; Redis for sub-ms reads |
| Order Service | `order_db` | PostgreSQL (per region) | Write-heavy, transactional, ACID for saga state |
| Portfolio Service | `portfolio_db` | PostgreSQL (per region) | Moderate load; CQRS read model for valuation |

### 9.2 Breaking Cross-Service Foreign Keys

The monolith's `orderejb` table has FKs to `accountejb`, `quoteejb`, and `holdingejb`. In the decomposed system:

```sql
-- Order Service's order table (NO cross-service FKs)
CREATE TABLE orders (
    order_id        BIGINT PRIMARY KEY,  -- Snowflake ID (replaces KEYGENEJB)
    order_type      VARCHAR(10) NOT NULL,
    order_status    VARCHAR(20) NOT NULL,
    open_date       TIMESTAMP NOT NULL,
    completion_date TIMESTAMP,
    quantity        DOUBLE PRECISION NOT NULL,
    price           DECIMAL(10,2),
    order_fee       DECIMAL(10,2),
    user_id         VARCHAR(250) NOT NULL,   -- was: FK to accountejb
    symbol          VARCHAR(250) NOT NULL,   -- was: FK to quoteejb
    holding_id      BIGINT,                  -- was: FK to holdingejb; now just ID
    created_at      TIMESTAMP DEFAULT NOW(),
    updated_at      TIMESTAMP DEFAULT NOW()
);
```

**Referential integrity enforcement**:
1. API validation: Order Service validates `userID` by calling Account Service before order creation
2. Eventual consistency: `UserErasureRequested` event triggers order anonymization
3. Idempotency keys: All cross-service writes use idempotency keys

### 9.3 Replace KEYGENEJB with Snowflake IDs

[Source: performance]

`KEYGENEJB` is a contention bottleneck — the `@TableGenerator` serializes writes under high concurrency even with `allocationSize=1000`. Replace with Snowflake IDs (service-local, no DB contention, no cross-service coordination). This is a critical early migration step.

### 9.4 Quote Service Multi-Layer Caching

[Source: performance]

| Layer | Technology | TTL | Invalidation |
|-------|-----------|-----|-------------|
| L1: In-process | Caffeine (JVM local) | 500ms | Time-based expiry |
| L2: Distributed | Redis Cluster | 5s | Write-through on `updateQuotePriceVolume` |
| L3: Database | PostgreSQL | N/A | Source of truth |

Cache hit rate estimation: 10,000 symbols × ~200 bytes = ~2MB. Fits entirely in Redis and JVM heap. With 500ms L1 TTL under 1000 req/s: >99% hit rate. Effective latency: L1 = <0.1ms, L2 = ~0.5ms, L3 = ~2ms.

**Invalidation flow:**
```
updateQuotePriceVolume(symbol):
  1. UPDATE PostgreSQL (source of truth)
  2. PUT Redis (write-through, same region)
  3. Publish QuotePriceChanged to Kafka (cross-region invalidation)
  4. Regional Quote Service instances consume event, update local Redis
```

### 9.5 CQRS for Portfolio Views

[Source: performance]

Portfolio view requires holdings + current quote prices + gain/loss — the most complex cross-domain query.

**Implementation**: Kafka Streams application joining `holding-events` with `quote.price.changed` using KTable-KTable foreign-key join on `symbol`. Materialized to Redis hash: `portfolio:{userID}` → `{holdingID: {symbol, quantity, purchasePrice, currentPrice, gain}}`.

This eliminates the N+1 query pattern of fetching each holding's quote price individually.

### 9.6 Denormalize userID

[Source: performance]

Add `USER_ID VARCHAR(250)` to `ORDEREJB` and `HOLDINGEJB`, populated from account at creation time. Eliminates join through Account → Profile for `getClosedOrders` and `getHoldings` queries.

### 9.7 Database Transition Pattern (Per-Service Extraction)

[Source: reliability]

Each service extraction follows a three-phase database transition to ensure zero data loss:

**Phase A — Shared Database**: The new microservice reads/writes the same monolith tables directly. Simple to implement but couples deployment. Duration: first 1-2 weeks of each service extraction.

**Phase B — CDC (Change Data Capture)**: Debezium CDC connector streams changes from the monolith's database to the new service's dedicated database. The new service owns writes for its domain; the monolith gets a read-only sync back via CDC or dual-write. A reconciliation job runs every 5 minutes comparing row counts and checksums between source and target databases. Drift triggers an alert. Duration: 2-4 weeks per service.

**Phase C — Full Ownership**: The monolith no longer accesses the extracted tables. CDC connectors are removed. The microservice's database is the sole source of truth. Duration: permanent after cutover.

**Transition per service**:
| Service | Phase A Start | Phase B Start | Phase C Start |
|---------|---------------|---------------|---------------|
| Quote Service | Week 5 | Week 7 | Week 9 |
| Account Service | Week 11 | Week 13 | Week 15 |
| Order Service | Week 17 | Week 20 | Week 24 |
| Portfolio Service | Week 27 | Week 29 | Week 31 |

**Time-box**: Phase B (dual-database) is limited to 4 weeks maximum per service to prevent prolonged split-brain risk. If reconciliation shows drift, halt canary traffic and investigate before proceeding.

---

## 10. Real-Time Streaming Architecture

### 10.1 Replacing JMS with Kafka for Multi-Region Streaming

```
Quote Service (any region)
  └── Publishes to Kafka topic: quote.price.changed
        └── MirrorMaker 2 replicates across regions:
              ├── US-East Kafka cluster
              ├── EU-West Kafka cluster
              └── APAC Kafka cluster

Each region:
  └── Streaming Gateway (3 pods, 10k WebSocket connections each)
        ├── Consumes from local Kafka cluster
        ├── Updates local Redis cache (< 5ms)
        └── Pushes via WebSocket to connected clients
```

### 10.2 Latency Budget (<100ms total)

[Source: performance]

| Segment | Technology | Target Latency |
|---------|-----------|---------------|
| Quote Service → Kafka | Producer (acks=1, linger.ms=0) | 2-5ms |
| Kafka → Regional mirror | MirrorMaker 2 / Cluster Linking | 30-60ms |
| Regional Kafka → Streaming Gateway | Consumer (fetch.min.bytes=1) | 1-5ms |
| Gateway → WebSocket client | Push | 1-3ms |
| **Total (same region)** | | **4-13ms** ✓ |
| **Total (EU-West)** | | **34-73ms** ✓ |
| **Total (APAC)** | | **~80-120ms** ⚠ |

**APAC mitigation**: Deploy regional Quote Service + Kafka in APAC with last-writer-wins merge for quote prices. Consider Confluent Cluster Linking (lower latency than MirrorMaker). Accept 120ms p95 SLA for APAC if needed.

### 10.3 Replacing MarketSummarySingleton

The `@Schedule(second = "*/20")` singleton becomes an in-memory sorted set (Redis ZSET keyed by change value) within Quote Service, updated by consuming `quote.price.changed` events. This eliminates the full-table-scan query.

### 10.4 Streaming Gateway Pod Design

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: streaming-gateway
spec:
  replicas: 3  # per region
  template:
    spec:
      containers:
      - name: streaming-gateway
        resources:
          requests: { memory: "512Mi", cpu: "500m" }
          limits:   { memory: "2Gi", cpu: "1000m" }
        env:
        - name: KAFKA_BOOTSTRAP_SERVERS
          value: "kafka-regional:9092"
        - name: MAX_WEBSOCKET_SESSIONS
          value: "10000"
```

---

## 11. COBOL Settlement Adapter

### 11.1 Architecture (Anti-Corruption Layer)

[Source: maintainability for pattern; reliability for failure analysis; security for encryption]

```
Order Service → Kafka topic: order.completed
  → Settlement Adapter Service (Kubernetes CronJob)
      ├── Consumes OrderCompleted events
      ├── Accumulates orders until EOD batch window
      ├── Generates fixed-width file per COBOL copybook spec
      ├── Encrypts with AES-256-GCM (key from Vault)
      ├── Generates HMAC-SHA256 signature
      ├── Writes encrypted file + signature to SFTP staging
      ├── COBOL system retrieves via SFTP (Ed25519 key auth)
      ├── Polls for settlement response files
      └── Emits SettlementConfirmed events
```

**CronJob configuration:**
- `concurrencyPolicy: Forbid` (prevent overlapping runs)
- `startingDeadlineSeconds: 3600` (alert if >1 hour late)
- `backoffLimit: 3` (retry up to 3 times)

### 11.2 File Format Mapping

```java
public String formatRecord(OrderCompletedEvent event) {
    return String.format("%-10s%-10s%-8s%015.2f%010.4f%-8s",
        event.getOrderId(), event.getSymbol(), event.getOrderType(),
        event.getPrice().doubleValue(), event.getQuantity(),
        formatDate(event.getCompletionDate()));
}
```

### 11.3 Failure Modes

[Source: reliability]

| Failure | Mitigation |
|---------|------------|
| Adapter cannot reach Order Service | Retry every 15 min for 2 hours; generate from Order DB read replica; alert on-call |
| File transfer fails | Retry with exponential backoff (5/15/30 min); fallback SFTP → MQ; alert after 3 failures |
| COBOL rejects file (format error) | Pre-transfer format validator mirroring COBOL parser; hold file + alert on validation failure |
| COBOL partially processes | Per-record unique ID in response file; resubmit failed records next batch |
| COBOL system down | Settlement tolerates T+1 delay; queue and retry next business day; two consecutive failures → P1 alert |
| Duplicate file delivery | Filename includes date + sequence number; COBOL rejects duplicate filenames |

### 11.4 Security Controls

[Source: security]

- Encryption at rest: AES-256-GCM; keys managed by Vault
- Encryption in transit: SFTP with Ed25519 host keys; TLS 1.3 for Kafka
- Integrity: HMAC-SHA256 signature accompanies every data file
- Access control: Dedicated ServiceAccount with RBAC restricting Vault access to settlement keys only
- File lifecycle: Automated cleanup after 24 hours; alert on files older than 48 hours
- Audit trail: Every file exchange logged with timestamp, hash, record count, status
- GDPR erasure: Crypto-shredding (destroy per-user encryption key)

---

## 12. Audit Logging and Non-Repudiation

[Source: security]

### 12.1 Immutable Audit Log Service

Dedicated microservice backed by append-only storage. Every trading operation produces an audit event:

```json
{
  "eventId": "uuid-v4",
  "timestamp": "2026-03-23T03:21:45.123Z",
  "service": "order-service",
  "action": "ORDER_PLACED",
  "userId": "uid:1001",
  "region": "EU-West",
  "details": {
    "orderId": 50423,
    "orderType": "buy",
    "symbol": "s:102",
    "quantity": 100,
    "price": "142.50"
  },
  "traceId": "otel-trace-id",
  "sourceIp": "10.0.2.15",
  "jwtFingerprint": "sha256:abc123..."
}
```

**Non-repudiation controls**:
- JWT fingerprint (SHA-256) binds action to authenticated identity
- OpenTelemetry trace ID links audit event to full distributed trace
- Events signed with service's private key (from Vault)
- Kafka topic `audit.events` with infinite retention
- Hash chain: each record includes hash of previous record for tamper detection

**Scope**: All buy/sell/cancel, account modifications, login/logout, erasure requests. Retention: 7 years (configurable per jurisdiction).

---

## 13. Resilience Patterns

### 13.1 Circuit Breakers, Retries, Timeouts, Bulkheads

[Source: reliability for patterns; performance for Istio config]

**Istio-level:**
```yaml
apiVersion: networking.istio.io/v1beta1
kind: DestinationRule
metadata:
  name: quote-service
spec:
  host: quote-service
  trafficPolicy:
    connectionPool:
      tcp: { maxConnections: 1000 }
      http:
        h2UpgradePolicy: UPGRADE
        maxRequestsPerConnection: 100
    outlierDetection:
      consecutive5xxErrors: 3
      interval: 10s
      baseEjectionTime: 30s
      maxEjectionPercent: 30
    loadBalancer:
      simple: LEAST_REQUEST
```

**Application-level (Resilience4j):**

```yaml
resilience4j:
  circuitbreaker:
    instances:
      quoteService:
        slidingWindowSize: 20
        failureRateThreshold: 50
        waitDurationInOpenState: 10s
        permittedNumberOfCallsInHalfOpenState: 5
      accountService:
        slidingWindowSize: 10
        failureRateThreshold: 60
        waitDurationInOpenState: 15s

  retry:
    instances:
      quoteService:
        maxAttempts: 2
        waitDuration: 200ms
      accountService:
        maxAttempts: 3
        waitDuration: 500ms

  timelimiter:
    instances:
      quoteService:   { timeoutDuration: 500ms }
      accountService: { timeoutDuration: 1s }
      portfolioService: { timeoutDuration: 1s }

  bulkhead:
    instances:
      quoteService:     { maxConcurrentCalls: 50, maxWaitDuration: 100ms }
      orderProcessing:  { maxConcurrentCalls: 100, maxWaitDuration: 500ms }
```

**Order Service — no automatic retries** for buy/sell (non-idempotent at API level):
```yaml
timeout: 5s
retries:
  attempts: 0
```

### 13.2 Timeout Budget

Total user-facing request budget: **3 seconds**

```
API Gateway overhead:        50ms
├─ Order Service:           200ms local processing
│   ├─ Quote Service call:  500ms timeout (200ms retry)
│   ├─ Account Service:    1000ms timeout (500ms retry)
│   └─ Kafka publish:       100ms timeout
├─ Response serialization:   50ms
└─ Buffer:                  600ms
```

### 13.3 Per-Service Failure Modes and Degraded Operation

[Source: reliability]

| Service Down | Impact | Degraded Mode | Recovery |
|---|---|---|---|
| Quote Service | Can't view prices; buy/sell degraded | Redis cache serves stale quotes (30s TTL); Order Service uses last-known price with "stale" flag | Restart; cache warm-up from DB |
| Order Service | No new trades | Quote viewing, account mgmt, portfolio viewing continue; orders persisted to Kafka, replayed on recovery | Kafka consumer resumes from last committed offset; idempotent processing prevents duplicates |
| Account Service | No login/registration | JWT tokens allow continued operation for authenticated users; Order Service caches balance (60s TTL) | Stateless; multiple replicas with pod anti-affinity |
| Portfolio Service | Can't view holdings; sell degraded | Buy unaffected; sell accepted optimistically, validated at completion | Reconcile optimistic sells against actual holdings |
| Streaming Gateway | WebSocket clients disconnected | Clients reconnect with exponential backoff; regional cache valid 60s | Re-subscribe to Kafka; rebuild |
| Settlement Adapter | EOD settlement files not generated | Settlement tolerates T+1 delay; retry next business day | CronJob retry + manual intervention |

### 13.4 Cascading Failure Prevention

[Source: reliability]

**Scenario: Quote Service overloaded → Order Service backlog → cascade**

Prevention chain:
1. **Bulkhead**: Order Service uses separate thread pool for Quote calls (max 50 threads)
2. **Circuit breaker**: Trips after 5 failures in 10s; falls back to cached price
3. **Timeout**: Quote calls timeout at 500ms
4. **Retry**: 1 retry with 200ms backoff, then fallback
5. **Kafka persistence**: Order written to Kafka BEFORE any cross-service call

---

## 14. Independent Scaling Strategy

### 14.1 Horizontal Pod Autoscaler (HPA) Configuration

[Source: performance]

| Service | Scaling Metric | Min | Max | Target |
|---------|---------------|-----|-----|--------|
| Quote Service | CPU + requests/sec | 3 | 20 | 60% CPU / 5000 rps |
| Order Service | CPU + Kafka consumer lag | 3 | 15 | 60% CPU / lag < 1000 |
| Account Service | CPU | 2 | 8 | 70% CPU |
| Portfolio Service | CPU | 2 | 8 | 70% CPU |
| Streaming Gateway | WebSocket connections / memory | 3 | 12 | 8000 connections/pod |

### 14.2 Pod Resource Sizing

```yaml
# Quote Service — CPU-light, memory for cache
resources:
  requests: { cpu: "250m", memory: "512Mi" }
  limits:   { cpu: "1000m", memory: "1Gi" }

# Order Service — CPU for transaction processing
resources:
  requests: { cpu: "500m", memory: "512Mi" }
  limits:   { cpu: "2000m", memory: "1Gi" }

# Account Service — moderate
resources:
  requests: { cpu: "250m", memory: "256Mi" }
  limits:   { cpu: "1000m", memory: "512Mi" }

# Portfolio Service — memory for CQRS materialized view
resources:
  requests: { cpu: "250m", memory: "512Mi" }
  limits:   { cpu: "1000m", memory: "1Gi" }

# Streaming Gateway — memory-bound (WebSocket sessions)
resources:
  requests: { cpu: "500m", memory: "512Mi" }
  limits:   { cpu: "1000m", memory: "2Gi" }
```

### 14.3 Database Connection Pooling

[Source: performance]

PgBouncer per database in transaction-mode pooling. Max 50 connections per service database. Prevents connection exhaustion with 20+ pods scaling.

### 14.4 Scaling Bottleneck Analysis

| Bottleneck | Limit | Mitigation |
|-----------|-------|-----------|
| DB connections | PostgreSQL default 100; 20 pods = 2000 | PgBouncer transaction-mode; 50 connections per service DB |
| Kafka partitions | 50 partitions = max 50 consumer instances | Sufficient for projected load; increase if >50k orders/s |
| KEYGENEJB | Serializes writes under high concurrency | Replace with Snowflake IDs (Phase 3, early step) |
| `SELECT ... FOR UPDATE` on quotes | Row lock contention | Optimistic locking (`@Version`) or CAS-style update; last-writer-wins acceptable for prices |
| WebSocket memory | ~50KB/session × 10,000 = 500MB/pod | Enforce max per pod; scale horizontally |

---

## 15. Kubernetes & Service Mesh Configuration

### 15.1 Health Checks (Standardized)

Each service implements three endpoints:
- `/health/live` — process alive, not deadlocked (K8s liveness probe)
- `/health/ready` — can accept traffic: DB connected, Kafka producer ready, circuit breakers not all open (K8s readiness probe)
- `/health/startup` — one-time initialization complete: schema migrations, cache warm-up (K8s startup probe)

### 15.2 Canary Deployments

```yaml
apiVersion: networking.istio.io/v1beta1
kind: VirtualService
metadata:
  name: order-service
spec:
  hosts: [order-service]
  http:
  - route:
    - destination:
        host: order-service
        subset: stable
      weight: 90
    - destination:
        host: order-service
        subset: canary
      weight: 10
    retries:
      attempts: 3
      retryOn: 5xx,reset,connect-failure
```

### 15.3 Container Hardening

[Source: security]

- Pod Security Standards: `restricted` profile
- Read-only root filesystem
- Non-root containers
- No privilege escalation
- Image signing (cosign/Notary)
- Vulnerability scanning in CI/CD pipeline
- Base image pinning

---

## 16. Observability

### 16.1 Distributed Tracing (OpenTelemetry)

All services instrumented with OpenTelemetry Java agent. W3C TraceContext propagation (`traceparent`, `tracestate`).

Key trace spans:
```
TradeRequest (root span)
├── APIGateway.routeRequest
├── OrderService.createOrder
│   ├── QuoteService.getPrice (gRPC, with cache hit/miss attribute)
│   ├── AccountService.reserveFunds (gRPC)
│   ├── Kafka.publishOrderCreated
│   └── SagaOrchestrator.advanceStep
├── OrderService.completeOrder (async, linked span)
│   ├── PortfolioService.createHolding (gRPC)
│   └── AccountService.confirmDebit (gRPC)
└── TradeResponse
```

Trace sampling: 1% production, 100% staging.

### 16.2 Security Monitoring

[Source: security]

| Signal | Detection | Alert |
|--------|-----------|-------|
| Brute-force login | >5 failed logins per user per minute | Block IP, notify SOC |
| Unusual trading volume | >10x normal order rate per user | Flag for review |
| Cross-region data access | User region vs. target cluster mismatch | Block + alert |
| mTLS failure | connection_security_policy != "mutual_tls" | Alert, investigate |
| Settlement file tampering | HMAC validation failure | Block processing, alert |
| Secret access anomaly | Unexpected Vault path access | Alert SOC |
| Container privilege escalation | Falco runtime detection | Kill pod, alert |

### 16.3 Key SLIs and SLOs

[Source: reliability]

| SLI | Target SLO | Alert Threshold |
|-----|-----------|----------------|
| Quote Service availability | 99.95% | <99.9% over 5min |
| Order success rate | 99.9% | <99.5% over 5min |
| Order completion time (p99) | <5s | >8s |
| Saga compensation rate | <0.1% | >1% |
| Settlement file delivery | 100% | Any failure |
| Cross-region quote latency (p99) | <100ms | >150ms |
| GDPR erasure completion | <72 hours | >48 hours (early warning) |

### 16.4 Dashboards

```
OpenTelemetry Collector → Jaeger (traces) + Prometheus (metrics) + Grafana (dashboards)
```

Key dashboards: Service latency (p50/p95/p99 per endpoint vs baseline), Kafka health (consumer lag, throughput, replication lag), Cache performance (Redis/Caffeine hit rate), Saga completion (success rate, compensation rate, mean time), Regional streaming latency heatmap, Resource utilization per service.

---

## 17. Testing Strategy

### 17.1 Testing Pyramid

[Source: maintainability]

```
                    ╱╲
                   ╱  ╲        E2E Tests (5%)
                  ╱────╲       Cross-service flows via staging
                 ╱      ╲
                ╱────────╲     Contract Tests (15%)
               ╱          ╲    Pact consumer/provider
              ╱────────────╲
             ╱              ╲   Integration Tests (30%)
            ╱                ╲  Testcontainers (DB, Kafka)
           ╱──────────────────╲
          ╱                    ╲ Unit Tests (50%)
         ╱                      ╲ Domain logic, no framework
        ╱────────────────────────╲
```

### 17.2 Unit Testing the Domain Layer

Hexagonal architecture enables testing without frameworks:

```java
class OrderDomainServiceTest {
    private OrderRepository orderRepo = mock(OrderRepository.class);
    private QuoteServiceClient quoteClient = mock(QuoteServiceClient.class);
    private AccountServiceClient accountClient = mock(AccountServiceClient.class);
    private EventPublisher eventPublisher = mock(EventPublisher.class);
    private OrderDomainService service = new OrderDomainService(
        orderRepo, quoteClient, accountClient, eventPublisher);

    @Test
    void buy_shouldCreateOrderAndReserveBalance() {
        when(quoteClient.getQuote("AAPL")).thenReturn(new QuoteDTO("AAPL", new BigDecimal("150.00")));
        when(accountClient.reserveBalance("user1", any())).thenReturn("reservation-123");
        Order order = service.buy("user1", "AAPL", 10.0);
        assertThat(order.getOrderType()).isEqualTo("buy");
        verify(eventPublisher).publish(any(OrderSubmitted.class));
    }
}
```

**Contrast with monolith**: `TradeSLSBBean.buy()` cannot be unit tested without EJB container, JPA EntityManager, JMS Queue, and populated database.

### 17.3 Consumer-Driven Contract Tests

[Source: maintainability]

For each service-to-service dependency, the consumer writes a Pact contract:

```java
@Pact(consumer = "order-service", provider = "quote-service")
V4Pact getQuotePact(PactDslWithProvider builder) {
    return builder
        .given("quote AAPL exists")
        .uponReceiving("a request for AAPL quote")
        .path("/api/v1/quotes/AAPL")
        .method("GET")
        .willRespondWith()
        .status(200)
        .body(newJsonBody(o -> {
            o.stringType("symbol", "AAPL");
            o.decimalType("price", 150.00);
        }).build())
        .toPact(V4Pact.class);
}
```

Provider CI pipeline verifies all consumer contracts before deployment.

### 17.4 Performance Testing

[Source: performance]

| Test Type | Scope | Frequency |
|-----------|-------|-----------|
| Smoke test | 100 users, 5 min, verify no regressions >20% | Per PR/deploy |
| Load test | 5,000 concurrent users, 30 min | Weekly |
| Stress test | Ramp to 20,000 users, find breaking point | Per phase completion |
| Soak test | 5,000 users, 4 hours, monitor leaks/pool exhaustion | Per phase completion |
| Chaos test | Pod failures, network partitions, Kafka broker failures | Per phase completion |
| Cross-region latency | End-to-end streaming latency per region | Continuous |

### 17.5 Performance Gates

| Metric | Baseline (Monolith) | Target (Microservices) | Threshold |
|--------|--------------------|-----------------------|-----------|
| `getQuote` p99 | ~5ms (JPA + DB) | <3ms (Redis cache hit) | Must improve or match |
| `buy` user-facing p99 | ~20ms (single txn) | <50ms (saga sync path) | Up to 2.5x acceptable |
| `getMarketSummary` p99 | ~10ms (singleton cache) | <15ms (Redis) | Up to 1.5x acceptable |
| Quote streaming (same region) | ~50ms (WebSocket) | <15ms (Kafka + WS) | Must improve |
| Quote streaming (cross-region) | N/A | <100ms EU-West, <120ms APAC | New SLA |
| Order throughput | ~2000 orders/s | >5000 orders/s | Must improve |

---

## 18. Migration Sequencing (Strangler Fig)

### Phase 0: Foundation (Weeks 1-4)
**Goal**: Infrastructure without changing the monolith.

**Work**:
1. Deploy Kubernetes cluster with Istio in `PERMISSIVE` mTLS mode (3 regions), Kafka clusters, PostgreSQL instances
2. Deploy HashiCorp Vault; migrate all secrets from `server.xml`
3. Deploy Keycloak; migrate plaintext passwords to bcrypt **immediately** (Priority 0 security fix)
4. Set up CI/CD with contract test gates and image scanning
5. Set up OpenTelemetry, Jaeger, Prometheus, Grafana
6. Create shared libraries (`daytrader-common-types`, `daytrader-observability`)
7. Deploy API Gateway pointing 100% to monolith
8. Deploy monolith as containerized workload in K8s
9. Set up centralized audit logging infrastructure
10. **Capture baseline performance metrics** using existing JMeter scripts (`jmeter_files/` in repo): `getQuote`, `buy`, `sell`, `getMarketSummary`, `getHoldings`, `login` p50/p95/p99 latencies, DB connection pool utilization, JMS queue depth, WebSocket delivery latency. These baselines are the reference for all performance gates in subsequent phases.

**Monolith impact**: Zero code changes. All traffic still goes to monolith.

**Rollback**: Revert DNS to original Liberty server. Zero risk.

**Reliability gate**: Monolith on K8s must pass 72-hour soak test with production-equivalent load. p99 latency ≤ baseline + 10%, zero unplanned restarts.

**Security gate**: All plaintext passwords hashed; Vault operational; image scanning active.

**Note on mTLS**: Istio is deployed in `PERMISSIVE` mode during Phase 0 and Phase 1. This allows the monolith (which does not have an Istio sidecar) to communicate with extracted microservices over plain HTTP while microservices communicate with each other over mTLS. The transition to `STRICT` mode occurs in Phase 2 (see below).

---

### Phase 1: Extract Quote Service (Weeks 5-10)
**Rationale**: Lowest coupling. `QuoteDataBean` has no FK references to other tables. `publishQuotePriceChange()` already runs in `REQUIRES_NEW`. Highest read volume enables immediate caching benefit.

**Steps**:
1. Create Quote Service with PostgreSQL + Redis, seeded from `quoteejb` via Debezium CDC (database transition Phase A → B per Section 9.7)
2. Implement `getQuote`, `getAllQuotes`, `getMarketSummary` (REST external + gRPC internal)
3. Replace JMS `TradeStreamerTopic` → Kafka `quote.price.changed`
4. Deploy Streaming Gateway with WebSocket endpoints
5. Deploy in **shadow mode**: call both monolith and microservice, compare results, return monolith result
6. After 1 week of zero divergence: shift to canary (10% → 50% → 100%)
7. Dual-write validation: reconciliation job comparing row counts and checksums every 5 minutes

**Feature flag**: `QUOTE_SERVICE_ENABLED` (OFF → SHADOW → CANARY → ON)

**Rollback trigger**: Error rate >1% OR p99 >200ms OR data divergence in shadow mode.

**Rollback procedure**: Istio VirtualService → monolith weight 100% (takes effect <5s). Feature flag OFF. No data migration needed during shared-DB phase.

**Validation gates**:
- Shadow mode: 0 data divergence for 1 week
- `getQuote` p99 < 5ms; Redis cache hit rate > 95%
- Contract tests pass between Order Service (still in monolith) and Quote Service
- Penetration test: Verify Quote Service cannot access account/order data

---

### Phase 2: Extract Account Service (Weeks 11-16)
**Rationale**: Self-contained domain. Login/logout/register are stateless. Main coupling is `buy()`/`sell()` needing balance debit/credit.

**Steps**:
1. Create Account Service with regional PostgreSQL (EU-West for EU users, US-East for US)
2. Integrate with Keycloak for authentication (replaces `AccountDataBean.login()` inline logic)
3. Implement GDPR erasure endpoint + Erasure Registry Service
4. **Transition Istio from `PERMISSIVE` to `STRICT` mTLS**: All extracted services (Quote, Account) now have Istio sidecars. The monolith must also receive a sidecar or be placed behind an Istio ingress for remaining traffic. This eliminates plaintext service-to-service communication.
5. Shadow mode → canary → full cutover
6. Dual-write: Account Service writes to both its DB and legacy DB via outbox pattern

**Rollback trigger**: Auth error rate >0.5% OR GDPR data residency audit failure OR saga failures >5%.

**Rollback procedure**: Shift traffic to monolith; sync new accounts back via reconciliation script; feature flag off.

**Validation gates**:
- Login error rate <0.1%
- GDPR data residency audit passes
- Network policy verified: EU DB inaccessible from non-EU clusters
- Plaintext password storage removed from legacy database

---

### Phase 3: Extract Order Service (Weeks 17-26)
**Rationale**: Highest coupling — `OrderDataBean` references Account, Quote, and Holding. Both Account and Quote must be stable before this extraction. This is the highest-risk phase.

**Steps**:
1. Create Order Service with regional PostgreSQL
2. **Replace `KEYGENEJB` with Snowflake IDs** (critical early step)
3. Implement buy/sell saga with orchestrator, saga_state table, and outbox pattern (Section 5.3)
4. Replace JMS `TradeBrokerQueue` → Kafka `order.events`
5. Deploy Settlement Adapter (encrypted file exchange)
6. Implement audit logging for all buy/sell/cancel
7. Canary: 1% → 5% → 10% → 25% → 50% → 100% with 48-hour holds at each step
8. Automated rollback at each step if error rate exceeds threshold

**Rollback trigger**: Saga failure rate >2% OR order completion time >10s OR compensating transaction failures.

**Rollback procedure**: Stop accepting orders via Order Service (feature flag). Drain in-flight sagas (30s timeout, then force-compensate). Shift all traffic to monolith. Reconcile order DBs.

**Validation gates**:
- Saga success rate >99.9% at 100% traffic for 2 weeks
- Buy/sell user-facing p99 < 50ms
- Order throughput sustains 5,000 orders/s
- 5 successful settlement batches via adapter
- Chaos testing: pod failures, Kafka failures — no data loss, recovery <30s

---

### Phase 4: Extract Portfolio Service (Weeks 27-32)
**Rationale**: Portfolio depends on Order Service's `OrderCompleted` event. Must be extracted after Order Service.

**Steps**:
1. Create Portfolio Service consuming `order.completed` Kafka topic
2. Migrate `holdingejb` data to Portfolio Service's PostgreSQL
3. Deploy CQRS read model (Kafka Streams)
4. Implement erasure handler (holdings deletion on user erasure event)
5. Shadow mode → canary → full cutover

**Rollback procedure**: Istio weight shift + feature flag. Holdings reconciled via CDC.

**Validation gates**:
- Holdings reconciliation: 0 discrepancies
- Portfolio view p99 < 30ms
- CQRS read model staleness < 2 seconds
- Penetration test: full microservices architecture

---

### Phase 5: Decommission Monolith (Weeks 33-40)

**Do NOT decommission until:**
- All services at 100% traffic for ≥ 4 weeks
- Zero rollbacks in last 2 weeks
- Disaster recovery drill completed (rebuild from backups in new region; verify RTO)
- Settlement adapter: ≥ 20 successful daily batches
- GDPR erasure end-to-end test with DPO sign-off
- Full security assessment (OWASP API Security Top 10)
- Network policy audit: deny-by-default across all namespaces

**Steps**:
1. Remove monolith from routing
2. Keep monolith container image and DB snapshot for 90 days
3. Archive monolith codebase
4. Full benchmark suite against decomposed system

### Traffic Shifting Timeline

```
Week:    0    5    10   15   20   25   30   36   40
         |    |    |    |    |    |    |    |    |
Quotes:  [monolith 100%]→[shadow]→[canary]→[micro 100%]
Account: [monolith 100%]─────────→[shadow]→[canary]→[100%]
Orders:  [monolith 100%]──────────────────→[canary 1%→100%]
Portfl:  [monolith 100%]──────────────────────────→[canary→100%]
```

---

## 19. Disaster Recovery

### 19.1 RPO/RTO Targets

[Source: reliability]

| Service | RPO | RTO |
|---------|-----|-----|
| Account Service | 0 (sync replication) | 5 minutes |
| Order Service | 0 (Kafka + DB sync) | 5 minutes |
| Quote Service | 30 seconds (cache rebuild OK) | 2 minutes |
| Portfolio Service | 0 | 5 minutes |
| Settlement Adapter | 1 hour (batch; files stored durably) | 30 minutes |

### 19.2 Backup Strategy

- **Databases**: Continuous WAL archiving (PostgreSQL) to object storage. Point-in-time recovery.
- **Kafka**: Topic replication factor 3. Cross-region via MirrorMaker 2.
- **Configuration**: All K8s manifests, Istio configs, Helm charts in Git. IaC (Terraform/Pulumi).
- **Secrets**: HashiCorp Vault with automated backup.

### 19.3 DR Drill Schedule

- **Monthly**: Single-service failure; verify circuit breakers, fallbacks, auto-recovery
- **Quarterly**: Regional outage; verify cross-region failover for GDPR compliance
- **Annually**: Full DR drill — rebuild from backups in new region; verify RTO

---

## 20. Attack Surface Analysis

[Source: security]

| Attack Vector | Monolith | Microservices | Mitigation |
|---|---|---|---|
| Network interception | Single process | N network calls | Istio STRICT mTLS |
| API proliferation | 1 servlet | N REST APIs | API Gateway + WAF + rate limiting |
| Container escape | N/A | Container runtime vulns | Pod security restricted, read-only FS, non-root |
| Supply chain | 1 EAR | N images | cosign/Notary, vulnerability scanning, base image pinning |
| Secret sprawl | 1 `server.xml` | N services need creds | HashiCorp Vault with dynamic credentials |
| Service impersonation | N/A | Rogue service calls | Istio deny-by-default AuthorizationPolicy, SPIFFE |
| Data exfiltration via sidecar | N/A | Compromised Envoy | Istio security updates, read-only sidecar FS |

**Attack surface reduction opportunities**:
- Quote Service: publicly accessible read-only, reducing auth overhead for highest-traffic service
- Settlement Adapter: no external API, isolated namespace
- Per-service DB: compromising one service no longer exposes all entities

---

## 21. Risk Register

| # | Risk | Likelihood | Impact | Mitigation |
|---|------|-----------|--------|------------|
| R1 | Saga failures cause financial inconsistency | Medium | Critical | Extensive testing; compensating transactions; reconciliation jobs; gradual canary |
| R2 | COBOL adapter format mismatch | Medium | High | Format validator; test with historical files; dual-run for 4 weeks |
| R3 | Cross-region Kafka >100ms latency | Low | Medium | Fallback to direct API; monitor; dedicated network links |
| R4 | GDPR erasure fails to propagate | Low | Critical | Kafka durability (30-day retention); erasure tracking; monthly audit |
| R5 | CDC data loss during migration | Low | Critical | Checksums; shared-DB phase first; point-in-time recovery |
| R6 | Shadow mode detects divergence | Medium | Medium | Desired detection; fix before proceeding to canary |
| R7 | Key generation conflicts splitting KEYGENEJB | Medium | High | Service-specific ID ranges during coexistence; switch to Snowflake IDs early |
| R8 | Circuit breaker flapping | Medium | Medium | Tune sliding window; use slow-call-rate-threshold |
| R9 | Distributed monolith (tight sync coupling) | High | Critical | Enforce async-first; ArchUnit fitness functions to detect coupling |
| R10 | Contract drift between services | Medium | High | Consumer-driven contract tests as CI gate |
| R11 | Plaintext passwords exposed during migration | High | Critical | Priority 0: Hash all passwords in Phase 0 before any extraction |
| R12 | JWT token theft | Medium | High | Short-lived tokens (15 min), refresh rotation, token binding |
| R13 | Cross-region data leakage during migration | Medium | Critical | Region tagging; no cross-region DB links; network policy from day 1 |
| R14 | Log aggregation exposes PII | High | Medium | PII redaction filters; separate audit log with encryption |
| R15 | APAC streaming latency exceeds 100ms | High | Medium | Regional Kafka + Quote Service in APAC; accept 120ms p95 |

---

## 22. GDPR Compliance Checklist

[Source: security]

| GDPR Article | Requirement | Implementation |
|---|---|---|
| Art. 5(1)(f) | Integrity and confidentiality | mTLS, AES-256 at rest, Vault secrets |
| Art. 17 | Right to erasure | Erasure Registry with choreographed deletion |
| Art. 25 | Data protection by design | Regional DBs, per-service isolation, PII minimization |
| Art. 30 | Records of processing | Immutable Audit Log Service |
| Art. 32 | Security of processing | mTLS, JWT, network policies, container hardening, WAF |
| Art. 33 | Breach notification | Security monitoring, incident response runbook |
| Art. 44-49 | Cross-border transfers | Regional DB enforcement, no cross-region PII replication |

---

## 23. Summary of Key Decisions

1. **Break the `TradeServices` God Interface** into 4 domain-specific interfaces with hexagonal architecture per service.
2. **Eliminate EAGER cross-domain FK fetches** — replace with ID references and gRPC calls (internal) / REST (external).
3. **Replace BASIC auth + plaintext passwords** with Keycloak OIDC + bcrypt + JWT propagation (Priority 0).
4. **Istio mTLS** transitioning from PERMISSIVE (Phase 0-1) to STRICT (Phase 2+) with deny-by-default AuthorizationPolicy.
5. **Replace JMS with Kafka** for cross-service messaging — enables multi-region replication, replay, and consumer groups.
6. **gRPC for internal sync calls, REST for external APIs** — binary protocol reduces latency; REST for browser compatibility.
7. **Multi-layer caching** (Caffeine + Redis) for Quote Service — eliminates per-request DB access.
8. **Snowflake IDs** replace `KEYGENEJB` — eliminates write contention bottleneck.
9. **CQRS for Portfolio** read model — eliminates cross-domain joins.
10. **Orchestration-based saga** for buy/sell with balance reservation pattern and outbox pattern — maintains financial correctness without XA.
11. **Consumer-driven contract tests** as CI gate — prevents coupling regression.
12. **GDPR data residency** via regional database instances with network-level enforcement.
13. **Immutable audit log** with hash chain for non-repudiation and 7-year regulatory retention.
14. **Shadow mode validation** before any traffic cutover — every service proves correctness before receiving real traffic.
15. **Extract Quote Service first** — lowest coupling, highest caching benefit, enables immediate performance wins.
16. **Three-phase database transition** (shared DB → CDC → full ownership) with 4-week time-box and reconciliation validation.

---

## Appendix A: Comparison Analysis

### Dimension Winners

| Dimension | Weight | Winner | Justification |
|-----------|--------|--------|--------------|
| Architecture & Decomposition | 3 | Maintainability | Most detailed bounded context analysis with hexagonal template |
| Security & Compliance | 2 | Security | Comprehensive vulnerability catalog and GDPR implementation |
| Performance & Scalability | 2 | Performance | Concrete latency budgets, caching strategy, HPA configs |
| Data Migration | 1 | Reliability | CDC, dual-write, reconciliation mechanics |
| Testing & Deployment | 1 | Reliability | Per-phase rollback, shadow mode, go/no-go gates |

### Disagreement Classifications

| Disagreement | Classification | Resolution |
|---|---|---|
| Market Summary as separate service (performance) vs. within Quote Service (maintainability) | GENUINE TRADE-OFF | Keep in Quote Service initially; note extraction path if scaling demands |
| gRPC (performance) vs. REST (maintainability) | GENUINE TRADE-OFF | gRPC internal, REST external — best of both |
| Portfolio before Order (reliability) vs. Order before Portfolio (maintainability) | ARBITRARY DIVERGENCE | Order before Portfolio (maintainability reasoning stronger: Order is the highest-coupling extraction requiring Account+Quote stable first; Portfolio depends on Order events) |
| Shadow mode (reliability) vs. dual-write (maintainability) | COMPLEMENTARY | Use both: shadow mode for validation + dual-write for data consistency |
| Erasure Registry (security) vs. simple event choreography (maintainability/reliability) | COMPLEMENTARY | Include Erasure Registry as dedicated tracking service alongside event choreography |
| Orchestration saga (reliability) vs. choreography saga (performance) | GENUINE TRADE-OFF | Orchestration chosen: saga_state table centralizes tracking, simplifies debugging and compensation logic for the complex buy/sell flow |

### Unique Insights by Plan

**Maintainability-only insights (included)**:
- Hexagonal architecture template with code structure — provides concrete implementation guidance
- ArchUnit rules to detect coupling regression (`noClasses()...should().dependOnClassesThat()...`)
- Shared library anti-pattern warning (no shared `daytrader-domain`)

**Performance-only insights (included)**:
- Optimistic locking replacing `SELECT ... FOR UPDATE` for quote prices
- Caffeine + Redis multi-layer caching with hit rate estimates
- PgBouncer for connection pooling under scaling
- CQRS with Kafka Streams KTable-KTable join for portfolio
- Baseline metrics capture using existing JMeter scripts before migration

**Reliability-only insights (included)**:
- Shadow mode validation before any cutover
- 72-hour soak test gate for monolith-on-K8s
- Saga state table with retry count and JSONB context
- DR drill schedule (monthly/quarterly/annually)
- 90-day retention of monolith image post-decommission
- Three-phase database transition pattern (shared → CDC → full ownership)
- Outbox pattern for reliable event publishing in sagas

**Security-only insights (included)**:
- Password in error logs vulnerability (specific line references)
- SPIFFE identities for service-to-service auth
- Crypto-shredding for settlement files on erasure
- Hash chain in audit log for tamper detection
- Falco runtime detection for container privilege escalation
- Vault Agent Sidecar injection (not env vars) to prevent `/proc` exposure
- PERMISSIVE → STRICT mTLS transition during migration

**Excluded insights**:
- Performance plan's separate Market Summary Service — excluded because the compute is minimal and data locality with Quote Service is more valuable than independent scaling. Noted as future extraction path.
- Reliability plan's Portfolio-before-Order extraction sequence — excluded because Order extraction requires both Account and Quote stable, and Portfolio depends on OrderCompleted events, making Order-first the logical sequence.
