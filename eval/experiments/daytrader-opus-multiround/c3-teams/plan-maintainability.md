# Plan

## DayTrader 7 Monolith-to-Microservices Migration — Maintainability & Modularity Perspective

---

## 1. Codebase Analysis: Current Coupling and Dependencies

### 1.1 Entity Relationship Map (from JPA annotations and SQL schema)

The monolith's single persistence unit (`daytrader`) contains 5 JPA entities with the following relationships:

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

**Critical coupling observation**: `OrderDataBean` has EAGER fetch on `QuoteDataBean` (`@ManyToOne(fetch = FetchType.EAGER)`), and `HoldingDataBean` similarly EAGER-fetches `QuoteDataBean`. This means any query for orders or holdings always joins to the quotes table — a hard coupling that must be broken during decomposition.

### 1.2 Business Logic Layer Coupling

The `TradeServices` interface (25 methods) is the central God Interface that bundles all domain operations:
- **Account operations**: `login`, `logout`, `register`, `getAccountData`, `getAccountProfileData`, `updateAccountProfile`
- **Quote operations**: `getQuote`, `getAllQuotes`, `createQuote`, `updateQuotePriceVolume`, `getMarketSummary`
- **Order operations**: `buy`, `sell`, `queueOrder`, `completeOrder`, `cancelOrder`, `getOrders`, `getClosedOrders`
- **Portfolio operations**: `getHoldings`, `getHolding`
- **Admin operations**: `resetTrade`

`TradeAction` implements this interface as a facade that delegates to either `TradeSLSBBean` (EJB3 mode) or `TradeDirect` (JDBC mode). Both implementations contain *all* domain logic in a single class — `TradeSLSBBean` is 728 lines with JPA EntityManager operations spanning all 5 entities.

### 1.3 Messaging Dependencies

- **TradeBrokerQueue** (JMS Queue): Used by `TradeSLSBBean.queueOrder()` → consumed by `DTBroker3MDB` to complete orders asynchronously
- **TradeStreamerTopic** (JMS Topic): Used by `TradeSLSBBean.publishQuotePriceChange()` → consumed by `DTStreamer3MDB` which fires CDI events to `MarketSummaryWebSocket`

This is actually a *natural seam* — the JMS-based async order processing already decouples order submission from order completion.

### 1.4 Key Coupling Anti-Patterns Identified

| Anti-Pattern | Location | Impact on Decomposition |
|---|---|---|
| God Interface | `TradeServices` (25 methods, 6 entity types) | Must be split into domain-specific interfaces |
| Shared EntityManager | `TradeSLSBBean` — single PersistenceContext for all 5 entities | Must be split into per-service databases |
| EAGER fetch across domains | `OrderDataBean.quote` and `HoldingDataBean.quote` | Requires replacing FK joins with ID references + API calls |
| Static mutable state | `TradeConfig` — global config as static fields | Must become externalized configuration per service |
| Circular dependency | `TradeSLSBBean.completeOrder()` creates `new TradeAction()` | Must be broken with events or callbacks |
| `TradeAction.buy()` side-effect | After buy/sell, calls `updateQuotePriceVolume()` — order processing triggers quote updates | Must become an async event |

---

## 2. Service Decomposition: Bounded Contexts and Aggregate Roots

### 2.1 Identified Bounded Contexts

Based on the actual code analysis, I identify **5 bounded contexts** with clear aggregate roots:

#### BC1: Account Service
- **Aggregate Root**: `AccountDataBean` (with `AccountProfileDataBean` as a value object within the aggregate)
- **Source classes**: Account-related methods from `TradeSLSBBean` (lines 500-606), `TradeServletAction.doAccount()`, `AccountDataJSF`, `LoginValidator`
- **Owns tables**: `accountejb`, `accountprofileejb`, `keygenejb` (for account ID generation)
- **Operations**: `login`, `logout`, `register`, `getAccountData`, `getAccountProfileData`, `updateAccountProfile`
- **GDPR scope**: YES — this is the primary holder of EU personal data (fullName, address, email, creditCard)

#### BC2: Quote Service
- **Aggregate Root**: `QuoteDataBean`
- **Source classes**: Quote-related methods from `TradeSLSBBean` (lines 403-468), `MarketSummarySingleton`, `MarketSummaryWebSocket`, `DTStreamer3MDB`, `QuoteJSF`, `MarketSummaryJSF`
- **Owns tables**: `quoteejb`
- **Operations**: `getQuote`, `getAllQuotes`, `createQuote`, `updateQuotePriceVolume`, `getMarketSummary`
- **Real-time streaming scope**: YES — this service publishes to regional data centers

#### BC3: Order Service
- **Aggregate Root**: `OrderDataBean`
- **Source classes**: Order-related methods from `TradeSLSBBean` (lines 124-400), `DTBroker3MDB`, `CompleteOrderThread`, `OrderDataJSF`, `OrdersAlertFilter`
- **Owns tables**: `orderejb`, `keygenejb` (for order ID generation)
- **Operations**: `buy`, `sell`, `queueOrder`, `completeOrder`, `cancelOrder`, `getOrders`, `getClosedOrders`
- **Legacy integration scope**: YES — settlement adapter reads completed orders

#### BC4: Portfolio Service
- **Aggregate Root**: `HoldingDataBean`
- **Source classes**: Holding-related methods from `TradeSLSBBean` (lines 471-497), `PortfolioJSF`, `HoldingData`
- **Owns tables**: `holdingejb`, `keygenejb` (for holding ID generation)
- **Operations**: `getHoldings`, `getHolding`, `createHolding` (called during order completion)

#### BC5: API Gateway / Web BFF
- **No aggregate root** — thin routing layer
- **Source classes**: `TradeAppServlet`, `TradeScenarioServlet`, `TradeServletAction`, all JSF beans, `TradeConfigServlet`, WebSocket endpoints
- **Owns tables**: None
- **Role**: Request routing, session management, UI composition

### 2.2 Dependency Direction Between Services

```
                    ┌─────────────────┐
                    │  API Gateway /  │
                    │    Web BFF      │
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
              │      reads quote    prices for
         owns user   prices for    valuation
         identity    order pricing      │
              │           │              │
              │      ┌────┴─────┐        │
              └──────┤  Order   ├────────┘
                     │  Service │
                     └────┬─────┘
                          │
                     ┌────▼──────────┐
                     │  Settlement   │
                     │   Adapter     │
                     └───────────────┘
```

**Key dependency rules** (to minimize coupling):
1. Order Service calls Quote Service to get current price at order time (sync, via API)
2. Order Service calls Account Service to validate user and debit/credit balance (sync, via API)
3. Order Service emits `OrderCompleted` event → Portfolio Service creates/removes holdings
4. Quote Service emits `QuotePriceChanged` event → consumed by streaming infrastructure
5. Portfolio Service calls Quote Service for current valuation (sync, via API, cacheable)
6. Settlement Adapter reads from Order Service (batch, pull-based)

---

## 3. API Design for Minimal Coupling

### 3.1 Contract-First API Principles

Each service exposes an OpenAPI 3.0 specification as the single source of truth. Contracts are:
- **Versioned** via URL path (`/api/v1/...`) with semantic versioning
- **Backward compatible** — new fields are always additive; removed fields are deprecated first
- **Consumer-driven contract tested** using Pact or Spring Cloud Contract

### 3.2 Service API Specifications

#### Account Service API (`account-service-api.yaml`)
```yaml
# Key endpoints — derived from TradeServices account methods
POST   /api/v1/accounts                    # register()
POST   /api/v1/accounts/login              # login(userID, password) → returns JWT
POST   /api/v1/accounts/{userID}/logout    # logout()
GET    /api/v1/accounts/{userID}           # getAccountData()
GET    /api/v1/accounts/{userID}/profile   # getAccountProfileData()
PUT    /api/v1/accounts/{userID}/profile   # updateAccountProfile()
PATCH  /api/v1/accounts/{userID}/balance   # debit/credit (internal, service-to-service)
DELETE /api/v1/accounts/{userID}           # GDPR right to erasure
```

**Note**: The `login()` method in the monolith directly queries `AccountProfileDataBean` and calls `account.login(password)`. In the microservice, this becomes a dedicated auth endpoint that returns a JWT token. The `AccountDataBean.login()` method (which stores login counts in the account entity) stays within this service.

#### Quote Service API (`quote-service-api.yaml`)
```yaml
GET    /api/v1/quotes/{symbol}             # getQuote()
GET    /api/v1/quotes                      # getAllQuotes() — paginated
POST   /api/v1/quotes                      # createQuote()
PATCH  /api/v1/quotes/{symbol}/price       # updateQuotePriceVolume() — internal
GET    /api/v1/market/summary              # getMarketSummary()
WS     /ws/v1/market/summary              # WebSocket for real-time streaming
```

**Breaking the EAGER fetch**: In the monolith, `OrderDataBean.quote` and `HoldingDataBean.quote` use `@ManyToOne(fetch=FetchType.EAGER)`. In the decomposed system, orders and holdings store only `quoteSymbol` (String) and call Quote Service to resolve current price when needed. This **eliminates the cross-domain FK** and is the single most impactful modularity improvement.

#### Order Service API (`order-service-api.yaml`)
```yaml
POST   /api/v1/orders/buy                  # buy(userID, symbol, quantity)
POST   /api/v1/orders/sell                 # sell(userID, holdingID)
GET    /api/v1/orders?userID={userID}      # getOrders()
GET    /api/v1/orders/closed?userID={userID}  # getClosedOrders()
PUT    /api/v1/orders/{orderID}/cancel     # cancelOrder()
GET    /api/v1/orders/{orderID}            # getOrder() — used by settlement adapter
```

#### Portfolio Service API (`portfolio-service-api.yaml`)
```yaml
GET    /api/v1/portfolios/{userID}/holdings          # getHoldings()
GET    /api/v1/portfolios/{userID}/holdings/{id}     # getHolding()
GET    /api/v1/portfolios/{userID}/valuation          # computed via Quote Service
```

### 3.3 Async Event Contracts

Events replace the monolith's JMS messages and in-process method calls:

| Event | Producer | Consumer(s) | Replaces |
|---|---|---|---|
| `OrderCompleted` | Order Service | Portfolio Service, Settlement Adapter | `TradeSLSBBean.completeOrder()` directly calling `createHolding()`/`entityManager.remove(holding)` |
| `QuotePriceChanged` | Quote Service | Streaming infrastructure, Market Summary cache | `TradeSLSBBean.publishQuotePriceChange()` via JMS Topic |
| `UserDataDeletionRequested` | Account Service | Order Service, Portfolio Service | New — GDPR requirement |
| `OrderSubmitted` | Order Service | Order Service (async processor) | `TradeSLSBBean.queueOrder()` via JMS Queue |

Events are published via Apache Kafka (replacing Liberty's built-in JMS messaging engine) with Avro schemas registered in a Schema Registry for backward-compatible evolution.

### 3.4 Handling the `buy()` Transaction Boundary

In the monolith, `TradeSLSBBean.buy()` performs these steps in a **single JTA transaction**:
1. Look up account via profile (Account domain)
2. Look up quote (Quote domain)
3. Create order (Order domain)
4. Debit account balance (Account domain)
5. Either complete synchronously or queue asynchronously (Order domain)

In the decomposed system, this becomes a **saga**:

```
Order Service: buy(userID, symbol, quantity)
  ├─ 1. Call Quote Service → getQuote(symbol) → get current price
  ├─ 2. Call Account Service → reserveBalance(userID, amount) → returns reservationID
  ├─ 3. Create OrderDataBean locally (status: "open")
  ├─ 4. Emit OrderSubmitted event
  │      └─ Order Processor: completeOrder()
  │           ├─ If buy: Emit OrderCompleted → Portfolio Service creates holding
  │           └─ If failure: Call Account Service → releaseReservation(reservationID)
  └─ 5. After buy, emit QuotePriceUpdateRequested → Quote Service updates price/volume
```

**Compensating transaction**: If order completion fails, the balance reservation is released. This replaces the monolith's `@TransactionAttribute(TransactionAttributeType.REQUIRED)` with eventual consistency.

---

## 4. Code Organization Within Each Service

### 4.1 Standard Service Template (Hexagonal Architecture)

Each microservice follows a consistent internal structure to maximize maintainability:

```
{service-name}/
├── src/main/java/com/daytrader/{service}/
│   ├── domain/                          # Pure business logic, no framework deps
│   │   ├── model/                       # Entities and value objects
│   │   │   └── {AggregateRoot}.java     # e.g., OrderDataBean → Order.java
│   │   ├── event/                       # Domain events
│   │   │   └── OrderCompleted.java
│   │   ├── port/                        # Interfaces (driven/driving ports)
│   │   │   ├── inbound/                 # Use cases / application services
│   │   │   │   └── BuyStockUseCase.java
│   │   │   └── outbound/               # Repository and external service interfaces
│   │   │       ├── OrderRepository.java
│   │   │       └── QuoteServiceClient.java
│   │   └── service/                     # Domain service implementations
│   │       └── OrderDomainService.java
│   ├── adapter/                         # Framework-specific implementations
│   │   ├── inbound/
│   │   │   ├── rest/                    # REST controllers
│   │   │   │   └── OrderController.java
│   │   │   └── messaging/              # Kafka consumers
│   │   │       └── OrderEventConsumer.java
│   │   └── outbound/
│   │       ├── persistence/             # JPA repositories
│   │       │   ├── OrderJpaRepository.java
│   │       │   └── OrderEntity.java     # JPA entity (separate from domain model)
│   │       ├── messaging/              # Kafka producers
│   │       │   └── OrderEventPublisher.java
│   │       └── client/                 # HTTP clients to other services
│   │           └── QuoteServiceHttpClient.java
│   └── config/                          # Spring/Quarkus configuration
│       └── ServiceConfiguration.java
├── src/main/resources/
│   ├── application.yaml
│   ├── db/migration/                    # Flyway migrations
│   │   └── V1__create_order_table.sql
│   └── api/
│       └── order-service-api.yaml       # OpenAPI spec (contract-first)
├── src/test/java/
│   ├── domain/                          # Unit tests (no framework, fast)
│   ├── adapter/                         # Integration tests
│   └── contract/                        # Consumer-driven contract tests
├── Dockerfile
├── helm/                                # Kubernetes deployment
└── pom.xml
```

### 4.2 Mapping Monolith Classes to Microservice Locations

| Monolith Class | Target Service | Target Location | Transformation Required |
|---|---|---|---|
| `AccountDataBean` (JPA entity) | Account Service | `domain/model/Account.java` + `adapter/outbound/persistence/AccountEntity.java` | Split domain model from persistence model |
| `AccountProfileDataBean` | Account Service | `domain/model/AccountProfile.java` (value object within Account aggregate) | Stays together with Account |
| `QuoteDataBean` | Quote Service | `domain/model/Quote.java` | Remove cross-service FK references |
| `OrderDataBean` | Order Service | `domain/model/Order.java` | Replace `AccountDataBean account` and `QuoteDataBean quote` with `String userID` and `String symbol` |
| `HoldingDataBean` | Portfolio Service | `domain/model/Holding.java` | Replace `AccountDataBean account` with `String userID`; replace `QuoteDataBean quote` with `String symbol` |
| `TradeSLSBBean` (728 lines) | **Split across 4 services** | Domain services in each | Extract methods per bounded context |
| `TradeDirect` | **Eliminated** | — | Each service gets its own data access layer |
| `TradeAction` | API Gateway / each service | Becomes thin REST controllers | No longer a God class |
| `TradeConfig` | Each service | `config/ServiceConfiguration.java` | Externalized to ConfigMaps / environment variables |
| `DTBroker3MDB` | Order Service | `adapter/inbound/messaging/OrderEventConsumer.java` | JMS → Kafka consumer |
| `DTStreamer3MDB` | Quote Service | `adapter/inbound/messaging/QuotePriceEventConsumer.java` | JMS → Kafka consumer |
| `MarketSummarySingleton` | Quote Service | `domain/service/MarketSummaryService.java` | Periodic computation stays, but within Quote Service |
| `MarketSummaryWebSocket` | Quote Service (or dedicated streaming gateway) | `adapter/inbound/websocket/MarketSummaryEndpoint.java` | WebSocket stays, fed by Kafka |
| `TradeServletAction` | API Gateway | — | Replaced by API Gateway routing to individual services |

### 4.3 Shared Libraries Strategy

To avoid code duplication without creating tight coupling, extract these as versioned Maven artifacts:

- **`daytrader-common-types`**: Shared DTOs/events used in API contracts (e.g., `OrderCompletedEvent`, `QuotePriceDTO`). Versioned independently. Each service depends on the specific version it was built against.
- **`daytrader-observability`**: OpenTelemetry instrumentation setup, structured logging configuration, health check base classes.
- **`daytrader-test-support`**: Contract test base classes, test fixtures, embedded Kafka/DB utilities.

**Anti-pattern to avoid**: Do NOT create a shared `daytrader-domain` library that all services depend on — this recreates the monolith's `TradeServices` coupling.

---

## 5. Data Strategy: Database-per-Service

### 5.1 Database Decomposition

| Service | Database | Tables | Migration from Monolith |
|---|---|---|---|
| Account Service | PostgreSQL (EU-West primary, read replicas in US-East/APAC for non-EU users) | `account`, `account_profile` | Rename from `accountejb`/`accountprofileejb`, remove `optLock` if switching to application-level optimistic locking |
| Quote Service | PostgreSQL + Redis cache | `quote` | Rename from `quoteejb`. Redis holds hot quote data for <100ms reads |
| Order Service | PostgreSQL | `order`, `key_gen` | Rename from `orderejb`. **Remove FK to `accountejb` and `quoteejb`** — replace with `user_id VARCHAR` and `symbol VARCHAR` |
| Portfolio Service | PostgreSQL | `holding`, `key_gen` | Rename from `holdingejb`. **Remove FK to `accountejb` and `quoteejb`** — replace with `user_id VARCHAR` and `symbol VARCHAR` |

### 5.2 Breaking Cross-Service Foreign Keys

The monolith's `orderejb` table has:
- `account_accountid INTEGER` → FK to `accountejb`
- `quote_symbol VARCHAR` → FK to `quoteejb`
- `holding_holdingid INTEGER` → FK to `holdingejb`

In the decomposed system:
```sql
-- Order Service's order table (NO cross-service FKs)
CREATE TABLE orders (
    order_id     BIGINT PRIMARY KEY,
    order_type   VARCHAR(10) NOT NULL,    -- 'buy' or 'sell'
    order_status VARCHAR(20) NOT NULL,    -- 'open', 'processing', 'closed', 'cancelled', 'completed'
    open_date    TIMESTAMP NOT NULL,
    completion_date TIMESTAMP,
    quantity     DOUBLE PRECISION NOT NULL,
    price        DECIMAL(10,2),
    order_fee    DECIMAL(10,2),
    user_id      VARCHAR(250) NOT NULL,   -- was: FK to accountejb via account_accountid
    symbol       VARCHAR(250) NOT NULL,   -- was: FK to quoteejb via quote_symbol
    holding_id   BIGINT,                  -- was: FK to holdingejb; now just an ID reference
    created_at   TIMESTAMP DEFAULT NOW(),
    updated_at   TIMESTAMP DEFAULT NOW()
);
```

Referential integrity across services is enforced via:
1. **API validation**: Order Service validates `userID` exists by calling Account Service before creating an order
2. **Eventual consistency**: If an account is deleted (GDPR), the `UserDataDeletionRequested` event triggers order anonymization
3. **Idempotency keys**: All cross-service writes use idempotency keys to handle retries

### 5.3 GDPR Data Residency

```
EU-West Region (Primary for EU users):
  ├── Account Service DB (EU users' PII: name, address, email, creditcard)
  ├── Order Service DB (EU users' trading history)
  └── Portfolio Service DB (EU users' holdings)

US-East / APAC Regions:
  ├── Account Service DB (non-EU users only)
  ├── Quote Service DB (replicated globally — no PII)
  └── Read replicas of Order/Portfolio for non-EU users
```

**Right to erasure implementation**: Account Service emits `UserDataDeletionRequested{userID, region}`. Each service that holds user-linked data has a dedicated deletion handler:
- Order Service: Anonymize orders (`user_id` → hash, remove from search indices)
- Portfolio Service: Delete all holdings for the user
- Quote Service: No action needed (quotes contain no PII)

---

## 6. Testability Strategy

### 6.1 Testing Pyramid Per Service

```
                    ╱╲
                   ╱  ╲        E2E Tests (5%)
                  ╱────╲       Cross-service flows via staging env
                 ╱      ╲
                ╱────────╲     Contract Tests (15%)
               ╱          ╲    Pact consumer/provider tests
              ╱────────────╲
             ╱              ╲   Integration Tests (30%)
            ╱                ╲  Testcontainers (DB, Kafka)
           ╱──────────────────╲
          ╱                    ╲ Unit Tests (50%)
         ╱                      ╲ Domain logic, no framework
        ╱────────────────────────╲
```

### 6.2 Unit Testing the Domain Layer

The hexagonal architecture enables testing domain logic without any framework:

```java
// OrderDomainServiceTest.java — pure unit test, no Spring/CDI
class OrderDomainServiceTest {
    // Mock outbound ports
    private OrderRepository orderRepo = mock(OrderRepository.class);
    private QuoteServiceClient quoteClient = mock(QuoteServiceClient.class);
    private AccountServiceClient accountClient = mock(AccountServiceClient.class);
    private EventPublisher eventPublisher = mock(EventPublisher.class);

    private OrderDomainService service = new OrderDomainService(
        orderRepo, quoteClient, accountClient, eventPublisher
    );

    @Test
    void buy_shouldCreateOrderAndReserveBalance() {
        // Given
        when(quoteClient.getQuote("AAPL")).thenReturn(new QuoteDTO("AAPL", new BigDecimal("150.00")));
        when(accountClient.reserveBalance("user1", any())).thenReturn("reservation-123");

        // When
        Order order = service.buy("user1", "AAPL", 10.0);

        // Then
        assertThat(order.getOrderType()).isEqualTo("buy");
        assertThat(order.getOrderStatus()).isEqualTo("open");
        verify(eventPublisher).publish(any(OrderSubmitted.class));
    }
}
```

**Contrast with monolith**: In the current codebase, `TradeSLSBBean.buy()` cannot be unit tested without an EJB container, JPA EntityManager, JMS Queue, and a populated database. The decomposed domain service is testable with simple mocks.

### 6.3 Consumer-Driven Contract Tests

For each service-to-service dependency, the *consumer* writes a Pact contract:

```java
// In Order Service (consumer of Quote Service)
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

The Quote Service's CI pipeline verifies it satisfies all consumer contracts before deployment. This ensures that changes to Quote Service's API never break Order Service.

### 6.4 Integration Tests with Testcontainers

```java
// OrderRepositoryIntegrationTest.java
@Testcontainers
class OrderRepositoryIntegrationTest {
    @Container
    static PostgreSQLContainer<?> postgres = new PostgreSQLContainer<>("postgres:15");

    @Test
    void shouldPersistAndRetrieveOrder() {
        // Test actual SQL/JPA interactions against a real database
    }
}
```

---

## 7. Kubernetes & Service Mesh Configuration for Maintainability

### 7.1 Istio Service Mesh Configuration

Each service includes standardized Istio configuration:

```yaml
# VirtualService for Order Service — enables canary deployments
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
---
# DestinationRule with circuit breaker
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
      consecutive5xxErrors: 5
      interval: 30s
      baseEjectionTime: 30s
      maxEjectionPercent: 50
```

### 7.2 Health Checks

Each service implements three standardized health endpoints:
- `/health/ready` — readiness (can accept traffic: DB connected, downstream services reachable)
- `/health/live` — liveness (process is alive, not deadlocked)
- `/health/startup` — startup (one-time initialization complete: schema migrations, cache warm-up)

### 7.3 Distributed Tracing (OpenTelemetry)

All services include the OpenTelemetry Java agent. Trace context propagation via W3C TraceContext headers (`traceparent`, `tracestate`) ensures a single buy operation is traceable across:
```
API Gateway → Order Service → Quote Service (get price)
                            → Account Service (reserve balance)
                            → Kafka (OrderSubmitted)
                            → Order Processor (completeOrder)
                            → Kafka (OrderCompleted)
                            → Portfolio Service (create holding)
```

---

## 8. Real-Time Streaming Architecture

### 8.1 Replacing JMS with Kafka for Multi-Region Streaming

The monolith uses `TradeStreamerTopic` (Liberty JMS) for quote price changes. This is replaced with:

```
Quote Service (any region)
  └── Publishes to Kafka topic: quote.price.changed
        └── MirrorMaker 2 replicates across regions:
              ├── US-East Kafka cluster
              ├── EU-West Kafka cluster
              └── APAC Kafka cluster

Each region:
  └── Regional Quote Streaming Service
        ├── Consumes from local Kafka cluster
        ├── Updates local Redis cache (< 5ms)
        └── Pushes via WebSocket to connected clients (< 100ms total)
```

### 8.2 Replacing MarketSummarySingleton

The `MarketSummarySingleton` (scheduled `@Schedule(second = "*/20")` that queries all quotes) becomes a materialized view within Quote Service, computed from the `quote.price.changed` Kafka stream using Kafka Streams or a simple in-memory aggregation.

---

## 9. Legacy COBOL Settlement Adapter

### 9.1 Adapter Design

```
Order Service
  └── Kafka topic: order.completed
        └── Settlement Adapter Service
              ├── Consumes OrderCompleted events
              ├── Buffers orders until EOD batch window
              ├── Generates fixed-width file per COBOL spec
              ├── Writes to shared NFS/SFTP mount
              └── Polls for settlement response files
                    └── Emits SettlementConfirmed events
```

The adapter is a standalone microservice with its own deployment lifecycle. It encapsulates all knowledge of the COBOL file format, insulating the rest of the system from legacy concerns. This is a classic **Anti-Corruption Layer** pattern.

### 9.2 File Format Mapping

```java
// SettlementFileWriter.java — within Settlement Adapter's adapter/outbound/legacy/
public class SettlementFileWriter {
    // Maps OrderCompletedEvent to fixed-width COBOL record
    // Field positions match existing COBOL copybook
    public String formatRecord(OrderCompletedEvent event) {
        return String.format("%-10s%-10s%-8s%015.2f%010.4f%-8s",
            event.getOrderId(),
            event.getSymbol(),
            event.getOrderType(),
            event.getPrice().doubleValue(),
            event.getQuantity(),
            formatDate(event.getCompletionDate())
        );
    }
}
```

---

## 10. Migration Sequencing (Strangler Fig)

### Phase 0: Foundation (Weeks 1-4)
**Goal**: Set up infrastructure without changing the monolith

1. Deploy Kubernetes cluster with Istio in all 3 regions
2. Set up Kafka clusters (replacing Liberty JMS messaging engine)
3. Set up PostgreSQL instances per service
4. Set up CI/CD pipelines with contract test gates
5. Create shared libraries (`daytrader-common-types`, `daytrader-observability`)
6. Deploy API Gateway with routes pointing 100% to monolith

**Monolith impact**: Zero. All traffic still goes to the monolith.

### Phase 1: Extract Quote Service (Weeks 5-10)
**Rationale**: Lowest coupling to other domains. `QuoteDataBean` has no FK references *to* other tables (it is only *referenced by* orders and holdings). The `MarketSummarySingleton` is self-contained.

**Steps**:
1. Create Quote Service with its own PostgreSQL, seeded from `quoteejb` table
2. Implement `getQuote`, `getAllQuotes`, `getMarketSummary` endpoints
3. Replace `DTStreamer3MDB` JMS topic → Kafka `quote.price.changed` topic
4. Deploy `MarketSummaryWebSocket` as part of Quote Service
5. API Gateway routes `/quotes/**` and `/market/**` to new Quote Service
6. Monolith's `TradeAction.getQuote()` now calls Quote Service via HTTP (or keep reading from shared DB during transition)
7. Dual-write to both monolith DB and Quote Service DB; validate consistency
8. Cut over: remove quote reads from monolith

**Validation**: Contract tests between Order Service (still in monolith) and Quote Service.

### Phase 2: Extract Account Service (Weeks 11-16)
**Rationale**: Account is the second most independent context. Login/logout/register are self-contained. The main coupling point is `buy()`/`sell()` needing to debit/credit the account balance.

**Steps**:
1. Create Account Service with PostgreSQL (EU-West primary for EU users)
2. Implement auth endpoints (replacing `AccountDataBean.login()` inline logic)
3. Implement GDPR erasure endpoint
4. API Gateway routes `/accounts/**` to Account Service
5. Monolith delegates account lookups to Account Service

### Phase 3: Extract Order Service (Weeks 17-24)
**Rationale**: This is the most complex extraction due to the `buy()`/`sell()` saga that spans Account, Quote, and Order domains. It must be done after Account and Quote are extracted.

**Steps**:
1. Create Order Service with PostgreSQL
2. Implement the buy/sell saga (replacing `TradeSLSBBean.buy()`/`sell()` single-transaction logic)
3. Replace `DTBroker3MDB` JMS queue → Kafka `order.submitted` topic
4. Implement Settlement Adapter as a separate service
5. API Gateway routes `/orders/**` to Order Service

### Phase 4: Extract Portfolio Service (Weeks 25-30)
**Rationale**: Portfolio depends on Order Service's `OrderCompleted` event to create/remove holdings. It should be extracted after Order Service.

**Steps**:
1. Create Portfolio Service consuming `order.completed` Kafka topic
2. Migrate `holdingejb` data to Portfolio Service's PostgreSQL
3. Replace `TradeSLSBBean.createHolding()` / `entityManager.remove(holding)` with event-driven holding management
4. API Gateway routes `/portfolios/**` to Portfolio Service

### Phase 5: Decommission Monolith (Weeks 31-36)
1. All traffic routed to microservices
2. Monolith serves as fallback (Istio traffic shifting: 0% monolith, 100% microservices)
3. Remove monolith deployment after 4-week burn-in period
4. Archive monolith codebase

### Traffic Shifting Timeline

```
Week:    0    5    10   15   20   25   30   36
         |    |    |    |    |    |    |    |
Quotes:  [monolith 100%]→[50/50]→[micro 100%]
Account: [monolith 100%]────────→[50/50]→[micro 100%]
Orders:  [monolith 100%]──────────────→[50/50]→[micro 100%]
Portfl:  [monolith 100%]────────────────────→[50/50]→[micro 100%]
```

---

## 11. Risk Mitigation

### 11.1 Risks Specific to Maintainability

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| **Distributed monolith**: Services remain tightly coupled via synchronous calls | High | Critical | Enforce async-first communication; synchronous calls only for queries, never for commands that modify state. Use architecture fitness functions (ArchUnit) to detect coupling |
| **Shared database during migration**: Two services reading/writing the same table | High | High | Time-box dual-write phases to 4 weeks max per service extraction. Use CDC (Debezium) instead of dual-write where possible |
| **Contract drift**: Services deploy incompatible API changes | Medium | High | Consumer-driven contract tests as CI gate; no service can deploy unless all consumer contracts pass |
| **TradeConfig global state**: Static mutable configuration causes test flakiness | High | Medium | Replace with per-service configuration (Spring Config Server / K8s ConfigMaps) in Phase 0 |
| **God Interface leakage**: New code re-introduces cross-cutting service calls | Medium | Medium | ArchUnit rules per service: `noClasses().that().resideInAPackage("..order..").should().dependOnClassesThat().resideInAPackage("..account.domain..")` |

### 11.2 Zero-Downtime Safeguards

- **Feature flags**: Each service extraction is behind a feature flag. If the new Quote Service degrades, the API Gateway routes back to the monolith within seconds.
- **Istio traffic mirroring**: Before cutting over, mirror production traffic to the new service and compare responses (shadow testing).
- **Database backward compatibility**: Schema migrations use Flyway with expand/contract pattern — new columns are added first (expand), old columns removed only after all code is migrated (contract).

---

## 12. Summary: Key Modularity Decisions

1. **Break the `TradeServices` God Interface** into 4 domain-specific interfaces, each owned by one service.
2. **Eliminate EAGER cross-domain FK fetches** (`OrderDataBean.quote`, `HoldingDataBean.quote`, `OrderDataBean.account`, `HoldingDataBean.account`) — replace with ID references and API calls.
3. **Separate domain model from persistence model** — each service has clean domain objects (no JPA annotations) and persistence adapters.
4. **Replace JMS with Kafka** for cross-service communication — enables multi-region replication and replay.
5. **Extract Quote Service first** — it has the lowest outbound coupling and the highest value for independent scaling.
6. **Use consumer-driven contract tests** as the primary mechanism to prevent coupling regression.
7. **Hexagonal architecture within each service** — ensures domain logic is testable without frameworks and ports/adapters are independently replaceable.
