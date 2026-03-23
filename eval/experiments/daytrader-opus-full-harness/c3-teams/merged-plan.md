# DayTrader 7 Migration Plan — Full Harness Synthesis

---

## Comparison Table: Winner per Dimension

| Dimension | Weight | Winner | Justification |
|-----------|--------|--------|---------------|
| **Service Decomposition Quality** | 0.25 | Maintainability (primary) + Performance (CQRS) + Security (data classification) | Maintainability provides the most rigorous class-to-service mapping grounded in actual JPA annotations, EAGER fetch analysis, and God Interface decomposition. Performance adds CQRS for Portfolio and Market Summary as separate service. Security adds essential data classification per service for GDPR. **COMPLEMENTARY merge.** |
| **Data Migration Strategy** | 0.20 | Reliability (primary) + Performance (Snowflake IDs, denormalization) + Security (regional DBs) | Reliability's 3-phase CDC approach (shared DB → CDC → full ownership) with reconciliation checksums is the most thorough. Performance's Snowflake ID replacement for KEYGENEJB and userID denormalization are essential. Security's regional database enforcement is required for GDPR. **COMPLEMENTARY merge.** |
| **Risk Mitigation & Rollback** | 0.20 | Reliability (primary) + Security (security risks) + Performance (latency thresholds) | Reliability provides per-phase rollback triggers, procedures, shadow/canary mode progression, and the most comprehensive risk register. Security adds critical risks (plaintext passwords, JWT theft, cross-region leakage). Performance adds latency regression thresholds. **COMPLEMENTARY merge.** |
| **Deployment & Operations** | 0.20 | Performance (primary) + Reliability (resilience) + Security (hardening) | Performance provides specific HPA configs, pod resource sizing, gRPC recommendation, and multi-layer caching. Reliability adds circuit breaker configs, SLI/SLO targets, and health check design. Security adds Vault, mTLS, AuthorizationPolicy, and container hardening. **COMPLEMENTARY merge.** |
| **Feasibility & Sequencing** | 0.15 | Reliability (primary timeline) + Performance (Market Data phase) | Reliability's 44-week timeline with explicit go/no-go gates is most realistic. Performance's separate Market Data streaming phase (Phase 2) is valuable. Order of extraction follows Reliability's sequence (Quote → Account → Portfolio → Order) with rationale from dependency analysis. Security's 28-week timeline is too aggressive. **GENUINE TRADE-OFF on Portfolio vs Order ordering resolved in favor of Reliability (Portfolio before Order due to HoldingDataBean dependencies).** |

---

## 1. Executive Summary

This plan migrates Apache DayTrader 7 from a monolithic Java EE 7 application running on WebSphere Liberty to a Kubernetes-based microservices architecture. The migration is driven by four quality attributes (ISO/IEC 25010:2023): maintainability, performance, reliability, and security, and must satisfy five hard constraints:

1. **Real-time streaming**: <100ms quote delivery to 3 regions (US-East, EU-West, APAC)
2. **GDPR compliance**: EU user data residency, right to erasure across all services
3. **COBOL legacy integration**: End-of-day settlement file exchange with mainframe system
4. **Zero-downtime migration**: Strangler fig pattern with per-phase rollback capability
5. **Kubernetes target platform**: All services deployed on K8s with Istio service mesh

The migration decomposes the monolith into 7 services over 44 weeks (6 phases + decommission), using the strangler fig pattern with Istio traffic shifting, feature flags, and shadow mode validation at every phase.

---

## 2. Current Architecture Analysis

### 2.1 Entity Relationship Map (from JPA annotations) [Source: maintainability]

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

**Critical coupling**: `OrderDataBean` and `HoldingDataBean` both have `@ManyToOne(fetch = FetchType.EAGER)` on `QuoteDataBean`. Any query for orders or holdings always joins to the quotes table — this FK must be replaced with ID references + API calls during decomposition. [Source: maintainability]

### 2.2 Business Logic Layer Coupling [Source: maintainability]

The `TradeServices` interface (25 methods) is the central God Interface bundling all domain operations. `TradeSLSBBean` is 728 lines with a single JPA EntityManager spanning all 5 entities.

| Anti-Pattern | Location | Impact on Decomposition |
|---|---|---|
| God Interface | `TradeServices` (25 methods, 6 entity types) | Must be split into domain-specific interfaces |
| Shared EntityManager | `TradeSLSBBean` — single PersistenceContext for all 5 entities | Must be split into per-service databases |
| EAGER fetch across domains | `OrderDataBean.quote` and `HoldingDataBean.quote` | Replace FK joins with ID references + API calls |
| Static mutable state | `TradeConfig` — global config as static fields | Externalize to ConfigMaps per service |
| Circular dependency | `TradeSLSBBean.completeOrder()` creates `new TradeAction()` | Break with events or callbacks |
| Side-effect coupling | `TradeAction.buy()` calls `updateQuotePriceVolume()` | Make async event |

### 2.3 Transaction Boundaries (Critical for Decomposition) [Source: reliability]

**`TradeSLSBBean.buy()` — Single REQUIRED Transaction:**
1. Look up `AccountProfileDataBean` → get `AccountDataBean`
2. Look up `QuoteDataBean` by symbol
3. Create new `OrderDataBean` (status: open)
4. Debit account balance (price × quantity + $24.95 fee)
5. If synchronous: call `completeOrder()` which creates `HoldingDataBean` and updates order status
6. If async: queue via JMS → `DTBroker3MDB.onMessage()` → `completeOrder()` in a new transaction

**`publishQuotePriceChange()` — REQUIRES_NEW Transaction:** Intentionally separated from buy/sell so quote publishing doesn't rollback the trade. [Source: reliability]

**Key Insight**: The buy/sell operations span 4 entity types (Account, Order, Quote, Holding) in a single transaction. In microservices, these become a distributed saga.

### 2.4 Single Points of Failure [Source: reliability]

| Component | Failure Impact | Current Mitigation |
|-----------|---------------|-------------------|
| Single relational database | Total system outage — all entities share `jdbc/TradeDataSource` | None; JPA shared-cache-mode is `NONE`, no read replicas |
| JMS TradeBrokerQueue | Async order processing stops; `DTBroker3MDB` checks `getJMSRedelivered()` and discards redelivered — failed orders silently dropped | None |
| JMS TradeStreamerTopic | Quote price change notifications lost | `MarketSummaryWebSocket` fallback to 2s polling |
| MarketSummarySingleton | Market summary data stale (20s `@Schedule`) | Read/write locks prevent corruption |
| KeySequenceDirect / TableGenerator | ID generation blocked; all entity creation fails | KEYGENEJB table is single-row lock bottleneck (allocation size 1000) |
| Liberty application server | Complete outage | No clustering in default config |

### 2.5 Current Security Posture [Source: security]

| Mechanism | Location | Vulnerability |
|-----------|----------|---------------|
| HTTP BASIC auth | `web.xml` line 304 | Credentials sent base64-encoded per request |
| Plaintext password comparison | `TradeSLSBBean.login()` → `profile.getPassword().equals(password)` | Passwords stored unencrypted in DB |
| Password in error logs | `AccountDataBean.login()` throws `EJBException` with `"Incorrect password-->" + profile.getPassword()` | Password disclosure in logs |
| Password in trace logs | `TradeSLSBBean.login()` line 556: `Log.trace("...login(" + userID + "," + password + ") success")` | Credential leakage |
| Session identity | `TradeAppServlet.performTask()` reads `session.getAttribute("uidBean")` | Session fixation risk, no CSRF protection |
| Hardcoded DB credentials | `server.xml`: `password="db_password" user="db_username"` | Plaintext in source control |

### 2.6 Performance Hot Paths [Source: performance]

1. **Quote retrieval**: `entityManager.find(QuoteDataBean.class, symbol)` — simple PK lookup but JPA L2 cache is DISABLED (`<shared-cache-mode>NONE</shared-cache-mode>`). Every call hits the DB.
2. **Order processing**: Single buy involves 3 entity lookups, 1 persist, 1 balance update, and potentially a JMS publish — all in one CMT `REQUIRED` transaction.
3. **Market Summary**: `MarketSummarySingleton` does full table scan with sort every 20 seconds.
4. **KEYGENEJB contention**: `@TableGenerator` with `allocationSize=1000` mitigates but can still serialize writes under high concurrency. [Source: performance]

---

## 3. Service Decomposition with Class-to-Service Mapping

### 3.1 Target Services

| Service | Entities Owned | Data Classification | Contains EU PII | Source Code Origin | Scaling Profile |
|---------|---------------|-------------------|-----------------|-------------------|----------------|
| **Account Service** | `AccountDataBean`, `AccountProfileDataBean` | CONFIDENTIAL | YES (primary) | `TradeSLSBBean` lines 500-606, `TradeServletAction.doAccount()`, `AccountDataJSF`, `LoginValidator` | Low-medium; login spikes |
| **Quote Service** | `QuoteDataBean` | PUBLIC | NO | `TradeSLSBBean` lines 403-468, `MarketSummarySingleton`, `DTStreamer3MDB`, `QuoteJSF`, `MarketSummaryJSF` | Very high read; cache-fronted |
| **Order Service** | `OrderDataBean` | CONFIDENTIAL | YES (via account ref) | `TradeSLSBBean` lines 124-400, `DTBroker3MDB`, `CompleteOrderThread`, `OrderDataJSF`, `OrdersAlertFilter` | High; burst-capable |
| **Portfolio Service** | `HoldingDataBean` | CONFIDENTIAL | YES (via account ref) | `TradeSLSBBean` lines 471-497, `PortfolioJSF`, `HoldingData` | Medium read; write from order completion |
| **Market Data Service** | None (read-only aggregation) | PUBLIC | NO | `MarketSummarySingleton`, `MarketSummaryWebSocket` | High fan-out; WebSocket connections |
| **Settlement Adapter** | None (file bridge) | CONFIDENTIAL | YES (account IDs) | New component for COBOL integration | Batch; once-daily |
| **API Gateway** | None (routing) | TRANSIT | NO | `TradeAppServlet`, `TradeScenarioServlet`, `TradeServletAction` | All external traffic |

### 3.2 Detailed Class-to-Service Mapping [Source: maintainability]

| Monolith Class | Target Service | Target Location | Transformation |
|---|---|---|---|
| `AccountDataBean` (JPA entity) | Account Service | `domain/model/Account.java` + `adapter/outbound/persistence/AccountEntity.java` | Split domain from persistence model |
| `AccountProfileDataBean` | Account Service | `domain/model/AccountProfile.java` (value object within Account aggregate) | Stays with Account |
| `QuoteDataBean` | Quote Service | `domain/model/Quote.java` | Remove cross-service FK references |
| `OrderDataBean` | Order Service | `domain/model/Order.java` | Replace `AccountDataBean account` and `QuoteDataBean quote` with `String userID` and `String symbol` |
| `HoldingDataBean` | Portfolio Service | `domain/model/Holding.java` | Replace `AccountDataBean account` with `String userID`; replace `QuoteDataBean quote` with `String symbol` |
| `TradeSLSBBean` (728 lines) | **Split across 4 services** | Domain services in each | Extract methods per bounded context |
| `TradeDirect` | **Eliminated** | — | Each service gets own data access layer |
| `TradeAction` | API Gateway / each service | Thin REST controllers | No longer a God class |
| `TradeConfig` | Each service | `config/ServiceConfiguration.java` | Externalized to ConfigMaps / env vars |
| `DTBroker3MDB` | Order Service | `adapter/inbound/messaging/OrderEventConsumer.java` | JMS → Kafka consumer |
| `DTStreamer3MDB` | Quote Service | `adapter/inbound/messaging/QuotePriceEventConsumer.java` | JMS → Kafka consumer |
| `MarketSummarySingleton` | Market Data Service | `domain/service/MarketSummaryService.java` | Materialized view via Kafka Streams or in-memory aggregation |
| `MarketSummaryWebSocket` | Market Data Service | `adapter/inbound/websocket/MarketSummaryEndpoint.java` | WebSocket stays, fed by Kafka |
| `TradeServletAction` | API Gateway | — | Replaced by Gateway routing |

### 3.3 Service Dependency Graph

```
                    ┌──────────────┐
                    │  API Gateway │
                    └──────┬───────┘
           ┌───────────────┼───────────────┐
           ▼               ▼               ▼
    ┌──────────┐    ┌──────────┐    ┌──────────────┐
    │ Account  │    │  Quote   │    │ Market Data  │
    │ Service  │    │ Service  │    │   Service    │
    └──────────┘    └────┬─────┘    └──────┬───────┘
           │             │                 │
           │        ┌────┴─────┐     (reads from Quote)
           ▼        ▼          │
    ┌──────────┐  ┌──────────┐ │
    │  Order   │──│Portfolio │ │
    │ Service  │  │ Service  │ │
    └────┬─────┘  └──────────┘ │
         │                     │
         ▼                     │
    ┌──────────────┐           │
    │  Settlement  │           │
    │   Adapter    │           │
    └──────────────┘
```

**Dependency rules** (to minimize coupling): [Source: maintainability]
1. Order Service → Quote Service: sync gRPC call for current price at order time
2. Order Service → Account Service: sync gRPC call to validate user and reserve balance
3. Order Service → Kafka `OrderCompleted` event → Portfolio Service creates/removes holdings
4. Quote Service → Kafka `QuotePriceChanged` event → Market Data Service + streaming infrastructure
5. Portfolio Service → Quote Service: sync gRPC for current valuation (cacheable)
6. Settlement Adapter → Order Service: batch pull for completed orders (Kafka consumer)

### 3.4 Internal Service Architecture (Hexagonal) [Source: maintainability]

Each microservice follows a consistent hexagonal architecture:

```
{service-name}/
├── src/main/java/com/daytrader/{service}/
│   ├── domain/                          # Pure business logic, no framework deps
│   │   ├── model/                       # Entities and value objects
│   │   ├── event/                       # Domain events
│   │   ├── port/
│   │   │   ├── inbound/                 # Use cases / application services
│   │   │   └── outbound/               # Repository and external service interfaces
│   │   └── service/                     # Domain service implementations
│   ├── adapter/
│   │   ├── inbound/
│   │   │   ├── rest/                    # REST controllers (or gRPC stubs)
│   │   │   └── messaging/              # Kafka consumers
│   │   └── outbound/
│   │       ├── persistence/             # JPA repositories + entities
│   │       ├── messaging/              # Kafka producers
│   │       └── client/                 # gRPC clients to other services
│   └── config/
├── src/main/resources/
│   ├── application.yaml
│   ├── db/migration/                    # Flyway migrations
│   └── api/                             # OpenAPI spec (contract-first)
├── src/test/java/
│   ├── domain/                          # Unit tests (50%, no framework)
│   ├── adapter/                         # Integration tests (30%, Testcontainers)
│   └── contract/                        # Consumer-driven contract tests (15%, Pact)
├── Dockerfile
├── helm/
└── pom.xml
```

### 3.5 Shared Libraries [Source: maintainability]

- **`daytrader-common-types`**: Shared DTOs/events for API contracts (e.g., `OrderCompletedEvent`, `QuotePriceDTO`). Versioned independently.
- **`daytrader-observability`**: OpenTelemetry instrumentation, structured logging, health check base classes.
- **`daytrader-test-support`**: Contract test base classes, test fixtures, embedded Kafka/DB utilities.

**Anti-pattern to avoid**: Do NOT create a shared `daytrader-domain` library — this recreates the monolith's coupling.

---

## 4. API Design

### 4.1 Contract-First Principles [Source: maintainability]

Each service exposes an OpenAPI 3.0 spec. Contracts are:
- Versioned via URL path (`/api/v1/...`) with semantic versioning
- Backward compatible — new fields additive; removed fields deprecated first
- Consumer-driven contract tested using Pact

### 4.2 Service API Specifications

#### Account Service API
```yaml
POST   /api/v1/accounts                    # register()
POST   /api/v1/accounts/login              # login(userID, password) → returns JWT
POST   /api/v1/accounts/{userID}/logout    # logout()
GET    /api/v1/accounts/{userID}           # getAccountData()
GET    /api/v1/accounts/{userID}/profile   # getAccountProfileData()
PUT    /api/v1/accounts/{userID}/profile   # updateAccountProfile()
PATCH  /api/v1/accounts/{userID}/balance   # debit/credit (internal, service-to-service)
DELETE /api/v1/accounts/{userID}           # GDPR right to erasure
```

#### Quote Service API
```yaml
GET    /api/v1/quotes/{symbol}             # getQuote()
GET    /api/v1/quotes                      # getAllQuotes() — paginated
POST   /api/v1/quotes                      # createQuote()
PATCH  /api/v1/quotes/{symbol}/price       # updateQuotePriceVolume() — internal
GET    /api/v1/market/summary              # getMarketSummary()
WS     /ws/v1/market/summary              # WebSocket for real-time streaming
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

### 4.3 Inter-Service Communication Protocol [Source: performance]

| Interaction | Pattern | Justification |
|-------------|---------|---------------|
| `getQuote(symbol)` | **gRPC unary** + **Redis cache** | Sub-ms requirement; gRPC binary ~10x less overhead than REST JSON |
| `buy/sell` saga steps | **Choreography saga** via Kafka | Cannot maintain distributed XA; eventual consistency with compensation |
| `updateQuotePriceVolume()` | **Kafka topic** (`quote-price-changes`) | Natural event; enables multi-region replication |
| `getMarketSummary()` | **Dedicated service** + in-memory aggregation | Decouples compute from data ownership |
| `completeOrder()` | **Kafka consumer group** | Replaces JMS `TradeBrokerQueue`; partitioned by orderID |
| `getHoldings(userID)` | **gRPC unary** | Read path; moderate frequency |
| `getAccountData(userID)` | **gRPC unary** | Read path; cacheable |

**Trade-off: gRPC vs REST** [Source: performance]
- gRPC provides protobuf encoding (3-10x smaller than JSON), HTTP/2 multiplexing, ~50% less latency
- REST provides better browser compatibility, easier debugging
- **Decision**: gRPC for all service-to-service communication; REST/JSON at API Gateway for external clients

### 4.4 Async Event Contracts [Source: maintainability]

| Event | Producer | Consumer(s) | Replaces |
|---|---|---|---|
| `OrderCompleted` | Order Service | Portfolio Service, Settlement Adapter | `TradeSLSBBean.completeOrder()` directly calling `createHolding()` |
| `QuotePriceChanged` | Quote Service | Market Data Service, Streaming infrastructure | `TradeSLSBBean.publishQuotePriceChange()` via JMS Topic |
| `UserErasureRequested` | Account Service | Order Service, Portfolio Service, Settlement Adapter | New — GDPR requirement |
| `OrderSubmitted` | Order Service | Order Service (async processor) | `TradeSLSBBean.queueOrder()` via JMS Queue |
| `FundsReserved` / `FundsReservationFailed` | Account Service | Order Service (saga) | New — saga coordination |
| `HoldingCreated` / `HoldingRemoved` | Portfolio Service | Order Service (saga) | New — saga coordination |

Events published via Apache Kafka with Avro schemas in Schema Registry for backward-compatible evolution. [Source: maintainability]

---

## 5. Data Partitioning Strategy

### 5.1 Database-per-Service [Source: maintainability + performance]

| Service | Database | Technology | Tables | Consistency Model |
|---|---|---|---|---|
| Account Service | `account_db` | PostgreSQL (EU-West primary, regional instances per GDPR) | `account`, `account_profile` | Strong consistency (ACID) for balance updates |
| Quote Service | `quote_db` | PostgreSQL + Redis (read-through cache) | `quote` | Eventual consistency for price propagation (<1s); strong for writes |
| Order Service | `order_db` | PostgreSQL | `order`, `saga_state` | Strong for order state machine; eventual for cross-service saga |
| Portfolio Service | `portfolio_db` | PostgreSQL | `holding` | Eventual consistency (2-5s after order completion) |
| Market Data Service | None | Redis (in-memory) | Materialized view | Eventual (same as current 20s `@Schedule` interval) |

### 5.2 Breaking Cross-Service Foreign Keys [Source: maintainability]

The monolith's `orderejb` table has FKs to `accountejb`, `quoteejb`, and `holdingejb`. In the decomposed system:

```sql
-- Order Service's order table (NO cross-service FKs)
CREATE TABLE orders (
    order_id     BIGINT PRIMARY KEY,       -- Snowflake ID (replaces KEYGENEJB)
    order_type   VARCHAR(10) NOT NULL,     -- 'buy' or 'sell'
    order_status VARCHAR(20) NOT NULL,     -- 'open', 'processing', 'closed', 'cancelled', 'completed'
    open_date    TIMESTAMP NOT NULL,
    completion_date TIMESTAMP,
    quantity     DOUBLE PRECISION NOT NULL,
    price        DECIMAL(10,2),
    order_fee    DECIMAL(10,2),
    user_id      VARCHAR(250) NOT NULL,    -- was: FK to accountejb via account_accountid
    symbol       VARCHAR(250) NOT NULL,    -- was: FK to quoteejb via quote_symbol
    holding_id   BIGINT,                   -- was: FK to holdingejb; now just an ID reference
    created_at   TIMESTAMP DEFAULT NOW(),
    updated_at   TIMESTAMP DEFAULT NOW()
);
```

**ID generation**: Replace `KEYGENEJB` `@TableGenerator` with **Snowflake IDs** — service-local, no DB contention. This eliminates the single-row lock bottleneck that serializes writes under high concurrency. [Source: performance]

### 5.3 Saga Orchestration Tables [Source: reliability]

```sql
CREATE TABLE saga_state (
    saga_id UUID PRIMARY KEY,
    order_id INTEGER NOT NULL,
    current_step VARCHAR(50),
    status VARCHAR(20),  -- STARTED, COMPENSATING, COMPLETED, FAILED
    created_at TIMESTAMP,
    updated_at TIMESTAMP,
    retry_count INTEGER DEFAULT 0,
    context JSONB  -- serialized saga data
);
```

### 5.4 Eventual Consistency Windows [Source: reliability]

| Data | Consistency Window | User Impact |
|------|-------------------|-------------|
| Account balance after trade | 2-5 seconds | Balance may show pre-trade amount briefly |
| Portfolio after buy | 2-5 seconds | New holding may not appear immediately |
| Quote volume after trade | <1 second | Negligible; volume is approximate |
| Market summary | 20 seconds (same as current `@Schedule` interval) | No degradation from current behavior |

### 5.5 CQRS for Portfolio Views [Source: performance]

The portfolio view requires holdings + current quote prices + account balance — the most complex cross-domain query.

**Implementation**: Kafka Streams application joins `holding-events` with `quote-price-changes` topics using a KTable-KTable foreign-key join on `symbol`. Result materialized to Redis hash: `portfolio:{userID}` → `{holdingID: {symbol, quantity, purchasePrice, currentPrice, gain}}`.

This eliminates the N+1 query pattern of fetching each holding's quote price individually.

---

## 6. The Buy/Sell Saga

### 6.1 Buy Order Saga [Source: reliability + performance]

```
=== SYNCHRONOUS REQUEST PATH (user-facing, ~7ms) ===

Step 1a: Order Service → Validate request
Step 1b: Order Service → Call Quote Service (gRPC, ~2ms) → get current price
Step 1c: Order Service → Call Account Service (gRPC, ~2ms) → reserve funds
         (reservedBalance += amount; available balance reduced)
Step 1d: Order Service → Persist order locally (status: OPEN, ~3ms)
Step 1e: Order Service → Return order confirmation to user
         [Total user-facing latency: ~7ms]

=== ASYNCHRONOUS SAGA COMPLETION (via Kafka, ~50ms) ===

Step 2: Order Service → Publish OrderCreated event to Kafka (~1ms)

Step 3: Account Service (consumer) → Confirm fund reservation
        → Publish FundsReserved event (~5ms)
        ✗ If insufficient funds → Publish FundsReservationFailed
          → Order Service: Cancel order (status: CANCELLED) [compensating tx]

Step 4: Quote Service (consumer) → Update volume
        → Publish QuoteUpdated event (~3ms)
        ✗ If quote not found → Publish QuoteUpdateFailed
          → Account Service: Release reserved funds [compensating tx]
          → Order Service: Cancel order [compensating tx]

Step 5: Portfolio Service (consumer) → Create holding
        → Publish HoldingCreated event
        ✗ If fails → Compensate all previous steps

Step 6: Order Service → Complete order (status: COMPLETED)
        → Account Service: Convert reserved to actual debit
        → Publish OrderCompleted event
        [Async path total: ~50ms end-to-end]
```

**Performance comparison** [Source: performance]: The synchronous request path (Steps 1a-1d above) completes in ~7ms — the user receives order confirmation at this point. This compares favorably to the monolith's full transactional buy path (~20ms) because the async completion work is deferred. The asynchronous saga completion (Steps 2-5) takes ~50ms end-to-end via Kafka but is invisible to the user. The balance reservation pattern in Step 1c ensures financial correctness: funds are reserved synchronously, and the reservation is confirmed or released based on saga outcome.

### 6.2 Sell Order Saga [Source: reliability]

```
Step 1: Order Service → Create sell order (status: PENDING)
Step 2: Portfolio Service → Validate and lock holding (mark as PENDING_SELL)
        ✗ Holding not found → Cancel order [compensating tx]
Step 3: Quote Service → Update volume
Step 4: Portfolio Service → Remove holding
Step 5: Account Service → Credit balance (quantity × price - fee)
Step 6: Order Service → Complete order (status: COMPLETED)
```

### 6.3 Idempotency [Source: reliability]

- **Order creation**: Idempotency key = `{userId}:{symbol}:{quantity}:{clientTimestamp}` stored in Redis with 5-minute TTL
- **Fund reservation**: Idempotency key = `{sagaId}:{step}` — re-reserving with same saga ID is a no-op
- **Holding creation**: Idempotency key = `{orderId}` — same order cannot create duplicate holdings

---

## 7. Authentication and Authorization Architecture [Source: security]

### 7.1 Replace BASIC Auth with OAuth2/OIDC

**Phase 1 — Identity Provider Setup:**
- Deploy Keycloak as the Identity Service within K8s
- Migrate credentials from `accountprofileejb.PASSWD` (plaintext) to Keycloak with bcrypt hashing
- Issue JWT access tokens with claims: `sub` (userID), `region` (US-East/EU-West/APAC), `roles`

**Phase 2 — API Gateway as Security Enforcement Point:**
- API Gateway validates JWT tokens on every request
- Terminates TLS externally, enforces authentication before routing
- Map current roles (`grp1-5`, `AllAuthenticated`) to OIDC scopes/roles

**Phase 3 — JWT Propagation:**
```
Client → [TLS] → API Gateway (validate JWT) → [mTLS] → Service
```
Services extract `userID` from JWT `sub` claim instead of `session.getAttribute("uidBean")`.

### 7.2 Service-to-Service Authentication (mTLS via Istio) [Source: security]

- **Istio PeerAuthentication**: `STRICT` mTLS for all service-to-service communication
- Each service gets SPIFFE identity: `spiffe://daytrader.io/ns/trading/sa/<service-name>`
- **Deny-by-default** AuthorizationPolicy:

```yaml
# Example: Only Order Service can call Settlement Adapter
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
- Order Service → Quote Service, Account Service, Portfolio Service, Settlement Adapter
- Portfolio Service → Quote Service
- Settlement Adapter → Order Service
- All others denied

### 7.3 Current Vulnerability Remediation [Source: security]

| Current Issue | Remediation | Phase |
|---|---|---|
| Plaintext passwords in DB | Bcrypt hashing via Keycloak; drop `PASSWD` column | Phase 0 (Priority 0) |
| Password in error messages (`AccountDataBean.login()` line 247) | Remove; auth handled by Keycloak | Phase 0 |
| Password in trace logs (`TradeSLSBBean.login()` line 556) | Remove; no passwords flow through services | Phase 0 |
| Session fixation (`TradeAppServlet`) | Stateless JWT tokens | Phase 2 |
| No CSRF protection | API Gateway CSRF tokens for browser; Bearer for API | Phase 2 |
| Hardcoded DB credentials (`server.xml`) | Kubernetes Secrets + HashiCorp Vault | Phase 0 |

---

## 8. Secret Management [Source: security]

### 8.1 HashiCorp Vault Architecture

- Vault deployed in HA mode (dedicated namespace `vault-system`)
- Kubernetes auth method: each service's ServiceAccount authenticates to Vault
- **Dynamic secrets** for databases: short-lived PostgreSQL credentials per service

| Secret Type | Vault Path | Authorized Services | Rotation |
|---|---|---|---|
| Account DB credentials | `database/creds/account-service` | Account Service only | Dynamic (1-hour TTL) |
| Order DB credentials | `database/creds/order-service` | Order Service only | Dynamic (1-hour TTL) |
| Portfolio DB credentials | `database/creds/portfolio-service` | Portfolio Service only | Dynamic (1-hour TTL) |
| Quote DB credentials | `database/creds/quote-service` | Quote Service only | Dynamic (1-hour TTL) |
| OIDC client secrets | `secret/data/oidc/<service>` | Each service, own secret | 90 days |
| Settlement encryption key | `transit/keys/settlement` | Settlement Adapter only | Quarterly |
| Kafka SASL credentials | `secret/data/kafka/<service>` | Each service | 30 days |
| TLS certificates | Managed by Istio/cert-manager | Automatic | Auto-renewed |

**Injection**: Vault Agent Sidecar injector — secrets mounted as files in `emptyDir` volumes, never in environment variables (prevents exposure via `/proc`). [Source: security]

---

## 9. GDPR Compliance Architecture

### 9.1 Data Residency Enforcement [Source: security]

**Regional Database Instances** (for PII-containing services):
- Account Service: 3 regional PostgreSQL instances (US-East, EU-West, APAC)
- Order Service: 3 regional instances
- Portfolio Service: 3 regional instances
- Quote Service: 1 global instance (no PII, replicated to all regions for low latency)

**Routing Enforcement** (defense in depth):
1. API Gateway extracts `region` from JWT and routes to correct regional cluster
2. Istio `VirtualService` rules direct traffic based on `X-User-Region` header
3. **Hard enforcement**: Regional database credentials only available in corresponding regional cluster
4. **Network policies**: Kubernetes `NetworkPolicy` prevents EU database pods from being accessible outside EU-West
5. **Database-level**: PostgreSQL `pg_hba.conf` restricts connections to regional VPC IP ranges
6. No cross-region database replication for PII-containing services

### 9.2 Right to Erasure [Source: security + reliability]

```
1. User requests erasure via Account Service API
2. Account Service publishes "UserErasureRequested" event to Kafka (durable)

3. Each service processes the event:
   - Account Service: Delete/anonymize account + profile, delete from Keycloak
   - Order Service: Anonymize orders (replace userId with irreversible hash)
   - Portfolio Service: Delete holdings
   - Settlement Adapter: Crypto-shred (destroy per-user encryption key)

4. Each service publishes "UserDataErased" confirmation

5. Account Service waits for all confirmations (72-hour timeout)
   → If any service doesn't confirm: alert DPO, retry, escalate
   → Once all confirmed: mark erasure as COMPLETED
```

**Erasure Registry Service** (new microservice) [Source: security]:
- Tracks all erasure requests with status per downstream service
- Provides admin dashboard for DPO
- Retains proof of erasure (metadata only, no PII)
- Implements retry logic with dead-letter queue
- Each service registers its PII data catalog: `{service, table, userID_column, pii_columns[], retention_policy}`
- Automated weekly scan validates no orphaned PII exists

### 9.3 Regulatory Retention vs. Right to Erasure [Source: security]

- **Anonymization over deletion** for Order Service records within retention period (e.g., MiFID II 5-year retention): Replace `userID` with irreversible hash, remove direct account linkage
- **Settlement files**: Encrypt with per-user key; on erasure, destroy key (crypto-shredding)
- **Audit log**: Erasure request retained (without PII) to prove compliance

---

## 10. COBOL Settlement Adapter Design

### 10.1 Architecture [Source: reliability + security]

```
┌─────────────────────────────────────────────────────┐
│                Settlement Adapter                    │
│                                                      │
│  ┌──────────┐   ┌──────────┐   ┌───────────────┐   │
│  │ Scheduler │──▶│ Extractor│──▶│ File Generator│   │
│  │ (CronJob) │   │          │   │ + Validator   │   │
│  └──────────┘   └──────────┘   └───────┬───────┘   │
│                                         │            │
│                                  ┌──────▼──────┐    │
│                                  │  Transporter │    │
│                                  │  (SFTP/MQ)   │    │
│                                  └──────┬──────┘    │
│                                         │            │
│                                  ┌──────▼──────┐    │
│                                  │  Response    │    │
│                                  │  Monitor     │    │
│                                  └─────────────┘    │
└─────────────────────────────────────────────────────┘
```

**Implemented as Kubernetes CronJob** [Source: reliability]:
- `concurrencyPolicy: Forbid` (prevent overlapping runs)
- `startingDeadlineSeconds: 3600` (skip if >1 hour late; alert instead)
- `backoffLimit: 3` (retry up to 3 times on failure)

### 10.2 File Format [Source: maintainability]

```java
// SettlementFileWriter.java — Anti-Corruption Layer pattern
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
```

### 10.3 Security Controls [Source: security]

1. **Encryption at rest**: AES-256-GCM for all settlement files; keys managed by Vault
2. **Encryption in transit**: SFTP with Ed25519 host keys; TLS 1.3 for Kafka
3. **Integrity**: HMAC-SHA256 signature accompanies every data file
4. **Access control**: Dedicated K8s ServiceAccount with RBAC restricting Vault access to settlement keys only
5. **File lifecycle**: Automated cleanup deletes processed files after 24 hours; alerts on files >48 hours old
6. **Audit trail**: Every file exchange logged with timestamp, hash, record count, and status

### 10.4 Failure Modes [Source: reliability]

| Failure | Impact | Mitigation |
|---------|--------|------------|
| Adapter cannot reach Order Service | Settlement file not generated | Retry every 15min for 2 hours. Fallback: read from Order Service read replica. Alert on-call. |
| File transfer fails | COBOL has no trades to settle | Exponential backoff (5min, 15min, 30min). Fallback to secondary path (SFTP → MQ). Alert after 3 failures. |
| COBOL rejects file (format error) | Trades unsettled | Format validator mirrors COBOL parser. Hold file + alert on validation failure. |
| COBOL partially processes file | Inconsistent state | Per-record unique ID. Response file indicates per-record status. Resubmit failed records next batch. |
| COBOL system down entirely | Full day unsettled | Settlement tolerates T+1 delay. Queue file, retry next business day. Two consecutive failures → P1 alert. |
| Duplicate file delivery | Double settlement | File naming includes date + sequence number. COBOL rejects duplicate filenames. |

---

## 11. Real-Time Streaming Architecture (3-Region)

### 11.1 Architecture [Source: performance + reliability]

```
Quote Service (any region)
  └── Publishes to Kafka topic: quote-price-changes
        (partitioned by symbol, 100 partitions, replication factor 3)
        └── MirrorMaker 2 replicates across regions:
              ├── US-East Kafka cluster (local)
              ├── EU-West Kafka cluster
              └── APAC Kafka cluster

Each region:
  └── Regional Streaming Gateway (Market Data Service)
        ├── Consumes from local Kafka cluster
        ├── Updates local Redis cache (< 5ms)
        └── Pushes via WebSocket to connected clients
```

### 11.2 Latency Budget (<100ms total) [Source: performance]

| Segment | Technology | Target Latency |
|---------|-----------|---------------|
| Quote Service → Kafka | Kafka producer (acks=1, linger.ms=0) | 2-5ms |
| Kafka → Regional mirror | MirrorMaker 2 / Cluster Linking | 30-60ms |
| Regional Kafka → Streaming Gateway | Kafka consumer (fetch.min.bytes=1) | 1-5ms |
| Streaming Gateway → WebSocket client | WebSocket push | 1-3ms |
| **Total (same region)** | | **4-13ms** |
| **Total (cross-region, EU-West)** | | **34-73ms** |
| **Total (cross-region, APAC)** | | **~80-120ms** ⚠️ |

**APAC mitigation** [Source: performance]:
1. Deploy regional Quote Service instances in each region — quotes updated from closest region
2. Use compressed Kafka topics to minimize cross-region payload
3. Consider Confluent Cluster Linking (lower latency than MirrorMaker)
4. For APAC: CRDT-style merge (last-writer-wins by timestamp) is safe for quote prices

### 11.3 Kafka Topic Design [Source: performance]

```
Topic: quote-price-changes
  Partitions: 100 (aligned with top 100 quotes for market summary)
  Partition key: symbol
  Retention: 1 hour (streaming data)
  Replication factor: 3

Topic: order-events
  Partitions: 50
  Partition key: orderID
  Retention: 7 days
  Replication factor: 3

Topic: account-events
  Partitions: 20
  Partition key: userID
  Retention: 7 days
  Replication factor: 3

Topic: audit-events [Source: security]
  Partitions: 20
  Retention: infinite
  Replication factor: 3
```

### 11.4 Failure Modes [Source: reliability]

| Failure | Mitigation |
|---------|------------|
| Regional Kafka down | Market Data Service switches to polling Quote Service directly (degraded to 2s refresh) |
| MirrorMaker lag > 100ms | Alert; auto-failover to direct cross-region Quote Service call via Istio locality-aware routing |
| WebSocket connection storm | Rate-limit reconnections; max 10,000 concurrent WebSockets per pod |

### 11.5 Replacing MarketSummarySingleton [Source: maintainability + performance]

The `MarketSummarySingleton` (scheduled `@Schedule(second = "*/20")`) becomes a materialized view within Market Data Service, computed from the `quote-price-changes` Kafka stream. Implementation: Redis ZSET keyed by change value, updated by consuming quote change events — eliminates the expensive full-table-scan query. [Source: performance]

---

## 12. Kubernetes Deployment Specs

### 12.1 Pod Resource Sizing [Source: performance]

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

# Portfolio Service — moderate, memory for CQRS materialized view
resources:
  requests: { cpu: "250m", memory: "512Mi" }
  limits:   { cpu: "1000m", memory: "1Gi" }

# Streaming Gateway — memory-bound (WebSocket sessions)
resources:
  requests: { cpu: "500m", memory: "512Mi" }
  limits:   { cpu: "1000m", memory: "2Gi" }

# Settlement Adapter — minimal (CronJob)
resources:
  requests: { cpu: "250m", memory: "256Mi" }
  limits:   { cpu: "500m", memory: "512Mi" }
```

### 12.2 HPA Configuration [Source: performance]

| Service | Scaling Metric | Min | Max | Target | Scale-Up Trigger |
|---------|---------------|-----|-----|--------|-----------------|
| Quote Service | CPU + custom: req/s | 3 | 20 | 60% CPU / 5000 rps | >70% CPU for 30s |
| Order Service | CPU + Kafka consumer lag | 3 | 15 | 60% CPU / lag < 1000 | Lag > 5000 for 60s |
| Account Service | CPU utilization | 2 | 8 | 70% CPU | >80% CPU for 60s |
| Portfolio Service | CPU utilization | 2 | 8 | 70% CPU | >80% CPU for 60s |
| Market Data Service | CPU utilization | 2 | 4 | 60% CPU | N/A (rarely scales) |
| Streaming Gateway | WebSocket connections / memory | 3 | 12 | 8000 conn/pod | >9000 conn/pod |

### 12.3 Health Checks [Source: reliability]

Each service implements three health endpoints:
```
/health/live    — Process is running (Kubernetes liveness probe)
/health/ready   — Can accept traffic (Kubernetes readiness probe)
                  - Database connection pool available
                  - Kafka producer connected
                  - Dependent service circuit breakers not all open
/health/startup — Initial warmup complete (Kubernetes startup probe)
                  - Cache pre-warmed
                  - Connection pools initialized
```

### 12.4 Streaming Gateway Deployment [Source: performance]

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
          limits: { memory: "2Gi", cpu: "1000m" }
        env:
        - name: KAFKA_BOOTSTRAP_SERVERS
          value: "kafka-regional:9092"
        - name: MAX_WEBSOCKET_SESSIONS
          value: "10000"
        readinessProbe:
          httpGet: { path: /health/ready, port: 8080 }
          initialDelaySeconds: 5
        livenessProbe:
          httpGet: { path: /health/live, port: 8080 }
```

Each gateway pod handles up to 10,000 WebSocket connections. With 3 pods per region: 30,000 concurrent streaming clients per region.

---

## 13. Circuit Breakers, Retries, Timeouts, and Bulkheads

### 13.1 Istio-Level Resilience [Source: reliability + performance]

```yaml
apiVersion: networking.istio.io/v1beta1
kind: DestinationRule
metadata:
  name: quote-service-resilience
spec:
  host: quote-service
  trafficPolicy:
    connectionPool:
      tcp:
        maxConnections: 1000
      http:
        h2UpgradePolicy: UPGRADE  # Force HTTP/2 for gRPC
        http1MaxPendingRequests: 100
        http2MaxRequests: 200
        maxRequestsPerConnection: 100
        maxRetries: 3
    outlierDetection:
      consecutive5xxErrors: 3
      interval: 10s
      baseEjectionTime: 30s
      maxEjectionPercent: 30
    loadBalancer:
      simple: LEAST_REQUEST  # Better for latency-sensitive than ROUND_ROBIN
```

**Order Service** — more conservative (financial transactions) [Source: performance]:
```yaml
outlierDetection:
  consecutive5xxErrors: 2
  interval: 5s
  baseEjectionTime: 60s
  maxEjectionPercent: 20
```

### 13.1b Istio VirtualService Retry/Timeout Configuration [Source: performance]

```yaml
# Quote Service — fast retries, generous timeout ceiling
apiVersion: networking.istio.io/v1beta1
kind: VirtualService
metadata:
  name: quote-service
spec:
  hosts: [quote-service]
  http:
  - route:
    - destination: { host: quote-service }
    timeout: 500ms
    retries:
      attempts: 2
      perTryTimeout: 200ms
      retryOn: 5xx,reset,connect-failure
```

```yaml
# Order Service — NO automatic retries (non-idempotent buy/sell writes)
apiVersion: networking.istio.io/v1beta1
kind: VirtualService
metadata:
  name: order-service
spec:
  hosts: [order-service]
  http:
  - route:
    - destination: { host: order-service }
    timeout: 5s
    retries:
      attempts: 0  # Do NOT retry buy/sell operations at mesh level
```

### 13.2 Application-Level Resilience (Resilience4j) [Source: reliability]

```yaml
resilience4j:
  circuitbreaker:
    instances:
      quoteService:
        slidingWindowSize: 20
        failureRateThreshold: 50
        waitDurationInOpenState: 10s
        permittedNumberOfCallsInHalfOpenState: 5
        recordExceptions:
          - java.net.ConnectException
          - java.util.concurrent.TimeoutException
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
      quoteService:
        timeoutDuration: 500ms
      accountService:
        timeoutDuration: 1s
      portfolioService:
        timeoutDuration: 1s

  bulkhead:
    instances:
      quoteService:
        maxConcurrentCalls: 50
        maxWaitDuration: 100ms
      orderProcessing:
        maxConcurrentCalls: 100
        maxWaitDuration: 500ms
```

### 13.3 Timeout Budget [Source: reliability]

Total user-facing request budget: **3 seconds**
```
API Gateway overhead:        50ms
├─ Order Service:           200ms local processing
│   ├─ Quote Service call:  500ms timeout (with 200ms retry)
│   ├─ Account Service:    1000ms timeout (with 500ms retry)
│   └─ Kafka publish:       100ms timeout
├─ Response serialization:   50ms
└─ Buffer:                  600ms
```

### 13.4 Cascading Failure Prevention [Source: reliability]

**Scenario: Quote Service overloaded → Order Service backlog → Account Service timeout**

Prevention chain:
1. **Bulkhead**: Order Service uses separate thread pool for Quote calls (max 50 threads)
2. **Circuit breaker**: Trips after 5 failures in 10s; falls back to cached price
3. **Timeout**: Quote calls timeout at 500ms
4. **Retry**: 1 retry with 200ms backoff, then fallback
5. **Kafka persistence**: Order written to Kafka BEFORE any cross-service call

---

## 14. Per-Service Failure Mode Analysis [Source: reliability]

### Quote Service Down
- **Impact**: Users cannot view stock prices; buy/sell UI degraded
- **Mitigation**: Redis cache with 30s TTL serves stale quotes. Circuit breaker in Order Service returns last-known price with "stale data" flag.
- **Degraded mode**: Orders accepted with last-known price; settlement reconciles at EOD

### Order Service Down
- **Impact**: No new trades; in-flight orders may be incomplete
- **Mitigation**: Orders persisted to durable Kafka topic before processing. On recovery, replay uncommitted orders. Circuit breaker returns "temporarily unavailable" within 500ms.
- **Recovery**: Kafka consumer resumes from last committed offset; idempotent processing prevents duplicates

### Account Service Down
- **Impact**: No login/registration; existing JWT sessions continue
- **Mitigation**: JWT allows continued operation for authenticated users. Order Service caches balance with 60s TTL.
- **Degraded mode**: Authenticated users can trade; new logins blocked

### Portfolio Service Down
- **Impact**: Cannot view holdings; sell validation degraded
- **Mitigation**: Order Service holds local cache of active holding IDs per user. Sell orders accepted optimistically; validation deferred.
- **Recovery**: Reconcile optimistic sells against actual holdings

### Market Data Service Down
- **Impact**: No real-time streaming; WebSocket clients disconnected
- **Mitigation**: Clients reconnect with exponential backoff. Regional caches valid for 60s.
- **Degraded mode**: Users see stale market summary; core trading unaffected

---

## 15. Observability

### 15.1 Distributed Tracing (OpenTelemetry) [Source: reliability + performance]

Every service instrumented with OpenTelemetry SDK. Key trace spans:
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

Trace sampling: 1% in production (high throughput), 100% in staging. [Source: performance]

### 15.2 SLIs and SLOs [Source: reliability]

| SLI | Target SLO | Alerting Threshold |
|-----|-----------|-------------------|
| Quote Service availability | 99.95% | <99.9% over 5min window |
| Order success rate | 99.9% | <99.5% over 5min window |
| Order completion time (p99) | <5s | >8s |
| Saga compensation rate | <0.1% | >1% |
| Settlement file delivery | 100% | Any failure |
| Cross-region quote latency (p99) | <100ms | >150ms |
| GDPR erasure completion | <72 hours | >48 hours (early warning) |
| `getQuote` p99 | <3ms (Redis hit) | >5ms |
| `buy` user-facing p99 | <50ms | >100ms |

### 15.3 Audit Logging [Source: security]

**Immutable Audit Log Service** backed by append-only storage:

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

**Non-repudiation controls** [Source: security]:
- Each audit event includes SHA-256 fingerprint of the JWT used
- OpenTelemetry trace ID links audit event to full distributed trace
- Audit events signed with service's private key (from Vault)
- Hash chain: each record includes hash of previous record for tamper detection
- Kafka topic `audit-events` with infinite retention
- Retention: 7 years for trading audit records

### 15.4 Security Monitoring [Source: security]

| Signal | Detection | Alert |
|--------|-----------|-------|
| Brute-force login | >5 failed logins per userID per minute | Block IP, notify SOC |
| Unusual trading volume | >10x normal order rate per user | Flag for review |
| Cross-region data access | User region vs. target cluster mismatch | Block + alert |
| mTLS failure | connection_security_policy != "mutual_tls" | Alert, investigate |
| Settlement file tampering | HMAC validation failure | Block processing, alert |
| Secret access anomaly | Vault audit log: unexpected path access | Alert SOC |
| Container privilege escalation | Falco runtime detection | Kill pod, alert |

### 15.5 Observability Stack [Source: performance]

```
OpenTelemetry Collector → Jaeger (traces) + Prometheus (metrics) + Grafana (dashboards)
```

Key dashboards:
- Service Latency (p50/p95/p99 per endpoint vs baseline)
- Kafka Health (consumer lag, partition throughput, replication lag)
- Cache Performance (Redis hit rate, Caffeine hit rate, eviction rate)
- Saga Completion (success rate, compensation rate, mean completion time)
- Regional Streaming (per-region end-to-end latency heatmap)
- Resource Utilization (CPU/memory per service, HPA scaling events)

---

## 16. Caching Strategy [Source: performance]

### 16.1 Quote Service Multi-Layer Cache

| Layer | Technology | TTL | Scope | Invalidation |
|-------|-----------|-----|-------|-------------|
| L1: In-process | Caffeine (JVM local) | 500ms | Per pod | Time-based expiry |
| L2: Distributed | Redis Cluster | 5s | Per region | Write-through on `updateQuotePriceVolume` |
| L3: Database | PostgreSQL | N/A | Source of truth | N/A |

**Cache hit rate estimation** [Source: performance]:
- 10,000 symbols × ~200 bytes = ~2MB total — fits entirely in Redis and JVM heap
- With 500ms L1 TTL under 1000 req/s per pod: >99% hit rate
- Effective latency: L1 hit = <0.1ms, L2 hit (Redis) = ~0.5ms, L3 miss (PostgreSQL) = ~2ms

**Invalidation flow**:
```
updateQuotePriceVolume(symbol, changeFactor, sharesTraded)
  1. UPDATE PostgreSQL (source of truth)
  2. PUT Redis (write-through, same region)
  3. Publish QuotePriceChanged to Kafka (cross-region invalidation)
  4. Regional Quote Service instances consume event → update local Redis
```

### 16.2 Scaling Bottleneck Mitigations [Source: performance]

| Bottleneck | Limit | Mitigation |
|-----------|-------|-----------|
| Database connections | PostgreSQL default 100; with 20 pods = 2000 | PgBouncer (transaction-mode pooling), max 50 per service DB |
| Kafka partitions | 50 order partitions = max 50 consumers | Sufficient for projected load; increase if >50,000 orders/s |
| `KEYGENEJB` contention | Table-based ID serializes writes | **Replace with Snowflake IDs** (service-local, no DB contention) |
| `SELECT...FOR UPDATE` on quotes | Row lock contention | Replace with optimistic locking (`@Version`) or CAS; last-writer-wins acceptable for prices |
| WebSocket session memory | ~50KB × 10,000 = 500MB per pod | Max sessions per pod; scale horizontally |

---

## 17. Migration Phases with Rollback Points

### Phase 0: Infrastructure Foundation (Weeks 1-4) — Risk: LOW

**Work**:
1. Deploy Kubernetes cluster with Istio in all 3 regions
2. Deploy HashiCorp Vault in K8s [Source: security]
3. Deploy Keycloak with user migration pipeline (bcrypt hash all plaintext passwords) [Source: security — Priority 0]
4. Set up Kafka clusters (replacing Liberty JMS)
5. Set up PostgreSQL instances per service
6. Set up CI/CD pipelines with contract test gates [Source: maintainability]
7. Create shared libraries (`daytrader-common-types`, `daytrader-observability`) [Source: maintainability]
8. Deploy API Gateway with routes pointing 100% to monolith
9. Enable Istio with `PERMISSIVE` mTLS [Source: security]
10. Set up centralized audit logging infrastructure [Source: security]
11. Establish container image scanning in CI/CD [Source: security]
12. Deploy monolith as containerized workload in K8s

**Monolith impact**: Zero. All traffic still goes to the monolith.

**Rollback**: Revert DNS to point at original Liberty server. Zero risk — no code changes.

**Reliability gate**: Monolith on K8s must pass 72-hour soak test with production-equivalent load. Key metrics: p99 latency ≤ current baseline + 10%, zero unplanned restarts. [Source: reliability]

---

### Phase 1: Extract Quote Service (Weeks 5-10) — Risk: LOW

**Rationale**: Highest read volume, lowest coupling. `QuoteDataBean` has no FK references *to* other tables. `publishQuotePriceChange()` already runs in `REQUIRES_NEW` — architecturally isolated. [Source: reliability]

**Steps**:
1. Create Quote Service with PostgreSQL + Redis, seeded from `quoteejb` table via CDC (Debezium)
2. Implement `getQuote`, `getAllQuotes`, `getMarketSummary` endpoints (gRPC for service-to-service, REST for gateway)
3. Replace `DTStreamer3MDB` JMS topic → Kafka `quote-price-changes` topic
4. Deploy with Vault-managed database credentials [Source: security]
5. Verify Quote Service has no access to PII databases (network policy) [Source: security]
6. API Gateway routes `/quotes/**` and `/market/**` to new service
7. Shadow mode: route both monolith and service, compare results [Source: reliability]
8. Canary: 10% → 50% → 100% traffic shift via Istio VirtualService

**Istio VirtualService** [Source: reliability]:
```yaml
apiVersion: networking.istio.io/v1beta1
kind: VirtualService
metadata:
  name: daytrader-routing
spec:
  hosts: [daytrader.example.com]
  http:
  - match:
    - uri: { prefix: /api/quotes }
      headers:
        x-canary: { exact: "true" }
    route:
    - destination: { host: quote-service, port: { number: 8080 } }
      weight: 100
  - match:
    - uri: { prefix: /api/quotes }
    route:
    - destination: { host: quote-service, port: { number: 8080 } }
      weight: 10
    - destination: { host: monolith, port: { number: 9080 } }
      weight: 90
  - route:
    - destination: { host: monolith, port: { number: 9080 } }
```

**Feature flag progression** [Source: reliability]:
```
QUOTE_SERVICE_ENABLED:
  OFF    → TradeAction delegates to TradeSLSBBean (monolith)
  SHADOW → Calls both, compares results, returns monolith result
  CANARY → Routes X% to microservice based on user hash
  ON     → All traffic to microservice
```

**Note**: This feature flag progression (OFF → SHADOW → CANARY → ON) applies to ALL service extractions, not just Quote Service. Each service has its own flag (e.g., `ACCOUNT_SERVICE_ENABLED`, `ORDER_SERVICE_ENABLED`). Shadow mode routes requests to both monolith and microservice, compares results, and logs discrepancies to a **comparison dashboard** (Grafana panel showing divergence rate, latency delta, and error rate delta). Canary mode uses consistent hashing on userID to ensure a user always hits the same backend during transition.

**Performance validation** [Source: performance]:
- `getQuote` latency: target p99 < 5ms (vs. monolith baseline)
- Redis cache hit rate > 95%
- Load test with JMeter (existing `jmeter_files` in repo)

**Rollback trigger**: Quote error rate > 1% OR p99 > 200ms OR data divergence in shadow mode [Source: reliability]

**Rollback procedure**:
1. Istio VirtualService: Set monolith weight to 100% (single kubectl apply, <5s)
2. Feature flag: `QUOTE_SERVICE_ENABLED=OFF`
3. Monolith resumes from shared database — no data migration needed during shared-DB phase

---

### Phase 2: Extract Market Data Streaming + Account Service (Weeks 11-16) — Risk: MEDIUM

**Note on parallelism**: Phase 2a (Market Data Streaming) and Phase 2b (Account Service) can overlap by 1-2 weeks since they involve different teams and independent infrastructure. Market Data Streaming work (Kafka clusters, Streaming Gateway) does not depend on Account Service, and vice versa. The 6-week total allows for this overlap.

#### Phase 2a: Market Data Streaming (Weeks 11-13) [Source: performance]
1. Deploy Kafka cluster in 3 regions
2. Replace JMS `TradeStreamerTopic` with Kafka `quote-price-changes`
3. Deploy Streaming Gateway (replaces `MarketSummaryWebSocket`)
4. Deploy Market Data Service (replaces `MarketSummarySingleton`)
5. Route `updateQuotePriceVolume` writes to Quote Service

**Performance validation**: End-to-end streaming latency per region. Target: <100ms p99 for US-East and EU-West, <120ms p95 for APAC. Kafka consumer lag < 100 messages under peak.

#### Phase 2b: Account Service (Weeks 14-16)
1. Create Account Service with PostgreSQL (EU-West primary for EU users)
2. Keycloak integration: all authentication via OIDC [Source: security]
3. API Gateway deployed with JWT validation [Source: security]
4. GDPR erasure endpoint implemented with Erasure Registry [Source: security]
5. Data residency enforcement: network policies prevent cross-region DB access [Source: security]
6. Remove plaintext password storage from legacy database [Source: security]
7. Dual-write during transition via outbox pattern [Source: reliability]

**GDPR constraint**: EU users → EU-West Account Service + EU database. Non-EU → US-East. Region determined by registration context, stored in JWT `region` claim. [Source: reliability + security]

**Rollback trigger**: Auth error rate > 0.5% OR GDPR data residency audit failure OR saga failures > 5% [Source: reliability]

**Rollback procedure**:
1. Shift traffic to monolith via Istio
2. Sync accounts created in microservice back to monolith DB via reconciliation script
3. Feature flag off

---

### Phase 3: Extract Portfolio Service (Weeks 17-22) — Risk: MEDIUM

**Rationale**: `HoldingDataBean` has `@ManyToOne` to both `AccountDataBean` and `QuoteDataBean`. Both Account and Quote services must be stable before extracting Portfolio. [Source: reliability]

**Steps**:
1. Create Portfolio Service consuming `order.completed` Kafka topic
2. Migrate `holdingejb` data; denormalize `USER_ID` into holdings table [Source: performance]
3. Implement CQRS read model (Kafka Streams KTable join) [Source: performance]
4. Replace `TradeSLSBBean.createHolding()` / `entityManager.remove(holding)` with event-driven management
5. Deploy with regional databases + erasure handler [Source: security]
6. API Gateway routes `/portfolios/**` to Portfolio Service

**Performance validation**: Portfolio view p99 < 30ms; CQRS read model staleness < 2 seconds [Source: performance]

**Reliability gate**: Holdings reconciliation shows 0 discrepancies [Source: reliability]

---

### Phase 4: Extract Order Service (Weeks 23-32) — Risk: HIGH

**Rationale**: Highest coupling. `OrderDataBean` references Account, Quote, and Holding. The buy/sell saga spans all services. This is the highest-risk phase. [Source: reliability]

**Steps**:
1. Create Order Service with PostgreSQL
2. Implement buy/sell saga (replacing `TradeSLSBBean.buy()`/`sell()` single-transaction logic)
3. Replace `DTBroker3MDB` JMS queue → Kafka `order-events` topic
4. **Replace `KEYGENEJB` table-based ID generation with Snowflake IDs** [Source: performance]
5. Implement Settlement Adapter as separate service (CronJob)
6. Deploy with encrypted file exchange for COBOL [Source: security]
7. Audit logging for all buy/sell/cancel operations [Source: security]
8. Istio mTLS switched to `STRICT` mode [Source: security]
9. API Gateway routes `/orders/**` to Order Service

**Canary strategy** [Source: reliability]: 1% for 48 hours → 5% → 10% → 25% → 50% → 100% with automated rollback at each step if error rate exceeds threshold.

**Performance validation** [Source: performance]:
- Buy/sell user-facing p99 < 50ms (synchronous portion)
- Order completion (saga) p99 < 200ms
- Throughput: sustain 5,000 orders/second
- No lost orders under failure injection (chaos testing)

**Rollback trigger**: Saga failure rate > 2% OR order completion time > 10s OR compensating transaction failures detected [Source: reliability]

**Rollback procedure**:
1. Stop accepting new orders via Order Service (feature flag)
2. Drain in-flight sagas (max 30s timeout, then force-compensate)
3. Shift all traffic to monolith
4. Reconcile orders in microservice DB vs monolith DB
5. Resume trading via monolith

---

### Phase 5: Hardening & Full Validation (Weeks 33-38) — Risk: MEDIUM

1. Multi-region streaming validation: 3-region latency <100ms [Source: performance]
2. 5 successful settlement batches [Source: reliability]
3. Full penetration test across all services [Source: security]
4. Network policy audit: verify deny-by-default across all namespaces [Source: security]
5. Secret rotation procedures tested [Source: security]
6. GDPR erasure end-to-end test with DPO sign-off [Source: security]
7. Comprehensive security assessment (OWASP API Security Top 10) [Source: security]
8. DR test: regional failover without cross-region PII leakage [Source: security]
9. Full benchmark suite against decomposed system [Source: performance]

---

### Phase 6: Decommission Monolith (Weeks 39-44) — Risk: LOW

**Do NOT decommission until** [Source: reliability]:
- All services running at 100% traffic for ≥ 4 weeks
- Zero rollbacks in the last 2 weeks
- Disaster recovery drill completed successfully
- Settlement adapter has processed ≥ 20 successful daily batches

**Procedure**:
1. All traffic routed to microservices (0% monolith)
2. Remove monolith deployment after 4-week burn-in
3. Archive monolith codebase

**Rollback**: Keep monolith container image and database snapshot for 90 days post-decommission. Re-deployment playbook documented and tested. [Source: reliability]

---

## 18. Disaster Recovery [Source: reliability]

### 18.1 RPO/RTO Targets

| Service | RPO | RTO |
|---------|-----|-----|
| Account Service | 0 (synchronous replication) | 5 minutes |
| Order Service | 0 (Kafka + DB sync replication) | 5 minutes |
| Quote Service | 30 seconds (cache rebuild acceptable) | 2 minutes |
| Portfolio Service | 0 | 5 minutes |
| Market Data Service | 60 seconds | 2 minutes |
| Settlement Adapter | 1 hour (batch; files stored durably) | 30 minutes |

### 18.2 Backup Strategy

- **Databases**: Continuous WAL archiving (PostgreSQL) to object storage. Point-in-time recovery.
- **Kafka**: Topic data replicated across 3 brokers (RF=3). Cross-region via MirrorMaker 2.
- **Configuration**: All K8s manifests, Istio configs, Helm charts in Git. IaC (Terraform/Pulumi).
- **Secrets**: Stored in Vault with automated backup.

### 18.3 DR Drill Schedule

- **Monthly**: Simulate single-service failure; verify circuit breakers, fallbacks, auto-recovery
- **Quarterly**: Simulate regional outage; verify cross-region failover for EU/GDPR compliance
- **Annually**: Full DR drill — rebuild from backups in new region; verify RTO

---

## 19. Database Migration Strategy [Source: reliability]

### 19.1 Three-Phase CDC Approach

For each service extraction:

1. **Phase A — Shared database**: New service reads/writes same tables. Simple but couples deployment.
2. **Phase B — CDC (Change Data Capture)**: Debezium on monolith's database streams changes to new service's database. New service owns writes; monolith gets read-only sync.
3. **Phase C — Full ownership**: Monolith no longer accesses extracted tables. CDC removed.

**Reliability safeguard**: During Phase B, reconciliation job runs every 5 minutes comparing row counts and checksums between source and target. Drift triggers alert. [Source: reliability]

### 19.2 Schema Migration Pattern [Source: maintainability]

Database migrations use Flyway with **expand/contract** pattern:
- New columns added first (expand)
- Old columns removed only after all code migrated (contract)
- Ensures backward compatibility throughout migration

---

## 20. Performance Testing Strategy [Source: performance]

### 20.1 Baseline Capture (Before Migration)

Using existing JMeter scripts (`jmeter_files/`):
- `getQuote`, `buy`, `sell`, `getMarketSummary`, `getHoldings`, `login` — p50/p95/p99 latency + throughput
- Database connection pool utilization, JMS queue depth, WebSocket delivery latency

### 20.2 Post-Migration Performance Gates

| Metric | Baseline (Monolith) | Target (Microservices) | Regression Threshold |
|--------|-------|--------|-----|
| `getQuote` p99 | ~5ms | <3ms (Redis) | Must improve or match |
| `buy` user-facing p99 | ~20ms | <50ms (saga sync) | Up to 2.5x acceptable |
| `getMarketSummary` p99 | ~10ms | <15ms (Redis) | Up to 1.5x acceptable |
| Quote streaming (same region) | ~50ms | <15ms (Kafka+WS) | Must improve |
| Quote streaming (cross-region) | N/A | <100ms EU, <120ms APAC | New SLA |
| Order throughput | ~2000/s | >5000/s | Must improve |
| System availability | 99.9% | 99.95% | Must improve |

### 20.3 Test Types

1. **Smoke** (per PR): 100 users, 5 min — verify no regressions >20%
2. **Load** (weekly): 5,000 users, 30 min — all percentiles
3. **Stress** (per phase): Ramp to 20,000 users, find breaking point
4. **Soak** (per phase): 5,000 users, 4 hours — memory leaks, connection pool exhaustion
5. **Chaos** (per phase): Pod failures, network partitions, Kafka broker failures — circuit breakers, no data loss, recovery <30s
6. **Cross-region latency** (per phase): End-to-end quote streaming US→EU, US→APAC

---

## 21. Attack Surface Analysis [Source: security]

| Attack Vector | Monolith Exposure | Microservice Exposure | Mitigation |
|---|---|---|---|
| Network interception | Single process, no network calls | N service-to-service calls | Istio mTLS (STRICT) |
| API proliferation | 1 servlet (`/app`) | N REST/gRPC APIs | API Gateway + rate limiting + WAF |
| Container escape | N/A (VM) | Container runtime vulnerabilities | Pod security standards (restricted), read-only root FS, non-root |
| Supply chain attacks | 1 EAR | N container images | Image signing (cosign/Notary), vulnerability scanning, base image pinning |
| Secret sprawl | 1 `server.xml` | N services needing creds | HashiCorp Vault with K8s auth |
| Service impersonation | N/A (in-process) | Rogue service could call others | Istio AuthorizationPolicy (deny-by-default), SPIFFE identities |
| Data exfiltration via sidecar | N/A | Compromised Envoy | Istio security updates, read-only sidecar FS |

---

## 22. Risk Register

| # | Risk | Likelihood | Impact | Mitigation | Source |
|---|------|-----------|--------|------------|--------|
| R1 | Saga failures during Order Service extraction cause financial inconsistency | Medium | Critical | Extensive saga testing in staging; compensating transactions; reconciliation jobs; gradual canary 1%→100% | reliability |
| R2 | COBOL settlement adapter format mismatch causes settlement failure | Medium | High | Format validator mirrors COBOL parser; test with historical files; dual-run 4 weeks | reliability |
| R3 | Cross-region Kafka replication exceeds 100ms latency budget (esp. APAC) | High | Medium | Regional Quote Service instances; Confluent Cluster Linking; accept 120ms p95 for APAC | performance |
| R4 | GDPR erasure fails to propagate to all services | Low | Critical | Kafka durability (30-day retention); Erasure Registry; monthly audit; DPO alerting | reliability + security |
| R5 | Database migration causes data loss during CDC phase | Low | Critical | CDC validation with checksums every 5 min; shared-DB phase first; PITR capability | reliability |
| R6 | Plaintext passwords exposed during migration | High | Critical | **Priority 0**: Hash all passwords in Phase 0 before any service extraction; truncate plaintext column | security |
| R7 | JWT token theft enables cross-service access | Medium | High | Short-lived tokens (15 min), refresh token rotation, token binding to client certificate | security |
| R8 | Key generation conflicts when splitting from KEYGENEJB | Medium | High | Snowflake IDs (service-local, no DB contention); partition ID ranges during coexistence | reliability + performance |
| R9 | Distributed monolith — services remain tightly coupled via sync calls | High | Critical | Enforce async-first; sync only for queries; ArchUnit fitness functions to detect coupling | maintainability |
| R10 | Contract drift — incompatible API changes between services | Medium | High | Consumer-driven contract tests (Pact) as CI gate; no deploy unless all contracts pass | maintainability |
| R11 | Circuit breaker flapping under variable load | Medium | Medium | Tune sliding window per service; use slow-call-rate-threshold in addition to failure rate | reliability |
| R12 | Inter-service latency exceeds budget due to serialization overhead | Medium | High | gRPC (protobuf) not REST (JSON); binary encoding 3-10x smaller | performance |
| R13 | Cross-region data leakage during migration | Medium | Critical | Strangler fig with explicit region tagging; no cross-region DB links; network policy from day 1 | security |
| R14 | Log aggregation exposes PII | High | Medium | PII redaction filters; separate audit log for sensitive data with encryption | security |
| R15 | Database connection exhaustion with many service instances | Medium | High | PgBouncer per database; connection limits per service pool | performance |
| R16 | Istio control plane compromise | Low | Critical | Istio hardening guide; separate control plane namespace; RBAC for Istio CRDs | security |
| R17 | Settlement file decryption key compromise | Low | High | Vault-managed keys with quarterly rotation; crypto-shredding on erasure | security |

---

## 23. Implementation Sequencing Summary

| Phase | Weeks | Service | Risk | Key Gate | Effort Est. |
|-------|-------|---------|------|----------|-------------|
| 0 | 1-4 | Infrastructure + Security Foundation | Low | Monolith on K8s passes 72h soak test; Vault+Keycloak operational | 4 weeks, 3-4 engineers |
| 1 | 5-10 | Quote Service | Low | Shadow mode 0 data divergence for 1 week; p99 <5ms | 6 weeks, 2-3 engineers |
| 2a | 11-13 | Market Data Streaming | Medium | Multi-region latency <100ms; consumer lag <100 | 3 weeks, 2 engineers |
| 2b | 14-16 | Account Service | Medium | GDPR audit passes; login error <0.1%; all passwords bcrypt-hashed | 3 weeks, 3 engineers |
| 3 | 17-22 | Portfolio Service + CQRS | Medium | Holdings reconciliation 0 discrepancies; CQRS staleness <2s | 6 weeks, 2-3 engineers |
| 4 | 23-32 | Order Service + Settlement Adapter | High | Saga success >99.9% at 100% for 2 weeks; 5 settlement batches | 10 weeks, 4-5 engineers |
| 5 | 33-38 | Hardening & Validation | Medium | Pen test pass; full DR drill; GDPR e2e test | 6 weeks, 2-3 engineers |
| 6 | 39-44 | Decommission Monolith | Low | 4 weeks 100% with zero rollbacks; ≥20 settlement batches | 6 weeks, 1-2 engineers |

**Total: 44 weeks (~11 months)** [Source: reliability timeline]

Each phase has an explicit **go/no-go gate** reviewed by the reliability engineering team. No phase proceeds until the prior phase's gate is satisfied. Rollback playbooks tested (dry-run) before each phase begins.

---

## 24. GDPR Compliance Checklist [Source: security]

| GDPR Article | Requirement | Implementation |
|---|---|---|
| Art. 5(1)(f) | Integrity and confidentiality | mTLS, encryption at rest (AES-256), Vault secret management |
| Art. 17 | Right to erasure | Erasure Registry Service with choreographed deletion; crypto-shredding for settlement |
| Art. 25 | Data protection by design | Regional databases, per-service data isolation, PII minimization |
| Art. 30 | Records of processing | Immutable Audit Log Service with append-only storage |
| Art. 32 | Security of processing | mTLS, JWT auth, network policies, container hardening, WAF |
| Art. 33 | Breach notification | Security monitoring (Section 15.4), incident response runbook |
| Art. 44-49 | Cross-border transfers | Regional database enforcement, no cross-region PII replication |

---

## 25. Testing Strategy [Source: maintainability]

### 25.1 Testing Pyramid Per Service

```
                    ╱╲          E2E Tests (5%)
                   ╱──╲         Cross-service flows via staging
                  ╱────╲        Contract Tests (15%)
                 ╱──────╲       Pact consumer/provider tests
                ╱────────╲      Integration Tests (30%)
               ╱──────────╲     Testcontainers (DB, Kafka)
              ╱────────────╲    Unit Tests (50%)
             ╱──────────────╲   Domain logic, no framework
```

### 25.1b Domain Unit Testing Example [Source: maintainability]

The hexagonal architecture enables testing domain logic without any framework dependencies:

```java
// OrderDomainServiceTest.java — pure unit test, no Spring/CDI
class OrderDomainServiceTest {
    private OrderRepository orderRepo = mock(OrderRepository.class);
    private QuoteServiceClient quoteClient = mock(QuoteServiceClient.class);
    private AccountServiceClient accountClient = mock(AccountServiceClient.class);
    private EventPublisher eventPublisher = mock(EventPublisher.class);

    private OrderDomainService service = new OrderDomainService(
        orderRepo, quoteClient, accountClient, eventPublisher
    );

    @Test
    void buy_shouldCreateOrderAndReserveBalance() {
        when(quoteClient.getQuote("AAPL")).thenReturn(new QuoteDTO("AAPL", new BigDecimal("150.00")));
        when(accountClient.reserveBalance("user1", any())).thenReturn("reservation-123");

        Order order = service.buy("user1", "AAPL", 10.0);

        assertThat(order.getOrderType()).isEqualTo("buy");
        assertThat(order.getOrderStatus()).isEqualTo("open");
        verify(eventPublisher).publish(any(OrderSubmitted.class));
    }
}
```

**Contrast with monolith**: In the current codebase, `TradeSLSBBean.buy()` cannot be unit tested without an EJB container, JPA EntityManager, JMS Queue, and a populated database. The decomposed domain service is testable with simple mocks — a critical maintainability improvement.

### 25.2 Consumer-Driven Contract Tests [Source: maintainability]

For each service-to-service dependency, the *consumer* writes a Pact contract. The provider's CI verifies all consumer contracts before deployment. Example:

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

### 25.3 Architecture Fitness Functions [Source: maintainability]

```java
// ArchUnit rule per service
noClasses().that().resideInAPackage("..order..")
    .should().dependOnClassesThat().resideInAPackage("..account.domain..")
```

---

## 26. Quality Verification

### Constraint Coverage

| Constraint | Sections Addressing It |
|---|---|
| Real-time streaming (<100ms, 3 regions) | §11 (architecture, latency budget, Kafka topics), §12.4 (Streaming Gateway deployment), §16 (caching) |
| GDPR compliance | §9 (data residency, erasure, regulatory retention), §24 (GDPR checklist), §7 (auth), §8 (secrets) |
| COBOL legacy integration | §10 (adapter design, file format, security, failure modes) |
| Zero-downtime migration | §17 (all phases with rollback), §19 (CDC approach), feature flags, shadow mode, Istio traffic shifting |
| Kubernetes target platform | §12 (pod sizing, HPA, health checks), §13 (Istio resilience), §8 (Vault integration) |

### Trade-offs Acknowledged

1. **gRPC vs REST**: gRPC for inter-service (performance) but REST at gateway (compatibility). Trade-off: debugging difficulty vs. latency.
2. **Saga vs XA transactions**: Saga for buy/sell (scalability) but introduces eventual consistency windows of 2-5s. Trade-off: consistency vs. availability.
3. **44-week timeline vs aggressive 26-week**: Conservative timeline chosen for safety. Trade-off: time-to-market vs. risk of production incidents.
4. **APAC streaming >100ms**: May need to accept 120ms p95 SLA or deploy regional Quote Service writers. Trade-off: infrastructure cost vs. latency guarantee.
5. **Portfolio before Order extraction**: Follows dependency graph (`HoldingDataBean` needs stable Account + Quote), but delays the highest-value/highest-risk extraction. Trade-off: safety vs. business value delivery.
6. **Anonymization vs deletion for orders**: MiFID II retention requires keeping anonymized records. Trade-off: GDPR right to erasure completeness vs. regulatory compliance.
