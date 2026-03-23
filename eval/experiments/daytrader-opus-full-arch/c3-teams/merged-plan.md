# DayTrader 7 Migration Plan — Full Architecture Teams Synthesis

---

## Tournament Results Summary

| Pair | Competitors | Winner | Score |
|------|------------|--------|-------|
| 1 | Maintainability vs Performance | **Performance** | 0.55 vs 0.45 |
| 2 | Performance vs Reliability | **Reliability** | 0.55 vs 0.45 |
| 3 | Reliability vs Security | **Reliability** | 0.60 vs 0.40 |

**Tournament Winner (Base Plan)**: Reliability

**Per-Dimension Best Sources**:
| Dimension | Weight | Best Source |
|-----------|--------|------------|
| Service decomposition quality | 0.25 | Maintainability (Pair 1) / Reliability (Pairs 2-3) |
| Data migration strategy | 0.20 | Performance (Pair 1) / Security (Pair 3) |
| Risk mitigation and rollback | 0.20 | Reliability (all pairs) |
| Deployment and operations | 0.20 | Performance (Pairs 1-2) / Security (Pair 3) |
| Feasibility and sequencing | 0.15 | Reliability (Pairs 2-3) |

---

## 1. Executive Summary

This plan addresses the migration of Apache DayTrader 7 from a monolithic Java EE 7 application to a Kubernetes-based microservices architecture. The plan synthesizes four analytical lenses (Maintainability, Performance, Reliability, Security) grounded in ISO/IEC 25010:2023, and addresses five custom constraints: real-time streaming, GDPR compliance, COBOL legacy integration, zero-downtime migration, and Kubernetes target platform.

The current monolith has tightly coupled transaction boundaries — a single `@TransactionAttribute(REQUIRED)` container-managed transaction in `TradeSLSBBean` spans account updates, order creation, holding management, and quote price updates across 4 entity types. Decomposing these into independent services requires careful saga orchestration, compensating transactions, and a disciplined strangler fig migration with per-phase reliability gates.

**Key architectural decisions**:
- **Reliability-first**: Every phase has explicit go/no-go gates, shadow validation, and sub-5-second rollback via Istio
- **Performance-optimized communication**: gRPC for synchronous inter-service calls, Kafka for async events, multi-layer caching (Caffeine + Redis)
- **Security-by-design**: OAuth2/OIDC via Keycloak, Istio STRICT mTLS, HashiCorp Vault dynamic secrets, immutable audit log
- **Maintainability-focused code structure**: Hexagonal architecture per service, consumer-driven contract tests, bounded contexts derived from actual code analysis

---

## 2. Current Architecture Analysis

### 2.1 Single Points of Failure [Source: reliability]

| Component | Failure Impact | Current Mitigation |
|-----------|---------------|-------------------|
| **Single relational database** | Total system outage — all entities share one persistence unit (`jdbc/TradeDataSource`) | None; JPA shared-cache-mode is `NONE`, no read replicas |
| **JMS TradeBrokerQueue** | Async order processing stops; orders queued but never completed | MDB (`DTBroker3MDB`) checks `getJMSRedelivered()` and discards redelivered messages — failed orders silently dropped |
| **JMS TradeStreamerTopic** | Quote price change notifications lost; WebSocket clients see stale data | `MarketSummaryWebSocket` falls back to scheduled polling every 2 seconds |
| **MarketSummarySingleton** | Market summary data goes stale (updated every 20s via `@Schedule`) | Read/write locks prevent corruption but singleton failure means no updates |
| **KeySequenceDirect / TableGenerator** | ID generation blocked; all entity creation fails | KEYGENEJB table is a single-row lock bottleneck with allocation size 1000 |
| **Liberty application server** | Complete outage | No clustering in default configuration |

### 2.2 Current Transaction Boundaries [Source: reliability]

**`TradeSLSBBean.buy()` — Single REQUIRED Transaction:**
1. Look up `AccountProfileDataBean` → get `AccountDataBean`
2. Look up `QuoteDataBean` by symbol
3. Create new `OrderDataBean` (status: open)
4. Debit account balance (price × quantity + $24.95 fee)
5. If synchronous mode: call `completeOrder()` which creates `HoldingDataBean` and updates order status
6. If async mode: queue via JMS → `DTBroker3MDB.onMessage()` → `completeOrder()` in a new transaction

**`TradeSLSBBean.sell()` — Single REQUIRED Transaction:**
1. Look up account and holding
2. Validate holding exists (if null, throw exception)
3. Create sell `OrderDataBean`
4. If synchronous: `completeOrder()` removes holding, credits account
5. If async: queue via JMS

**`publishQuotePriceChange()` — REQUIRES_NEW Transaction:**
- Intentionally separated from the parent buy/sell transaction so quote publishing doesn't rollback the trade

**Key Insight**: The buy/sell operations span 4 entity types (Account, Order, Quote, Holding) in a single transaction. In microservices, these become a distributed saga.

### 2.3 Entity Relationship Map [Source: maintainability]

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

**Critical coupling**: `OrderDataBean` has EAGER fetch on `QuoteDataBean` (`@ManyToOne(fetch = FetchType.EAGER)`), and `HoldingDataBean` similarly EAGER-fetches `QuoteDataBean`. Any query for orders or holdings always joins to the quotes table — this hard coupling must be broken during decomposition.

### 2.4 Coupling Anti-Patterns [Source: maintainability]

| Anti-Pattern | Location | Impact on Decomposition |
|---|---|---|
| God Interface | `TradeServices` (25 methods, 6 entity types) | Must be split into domain-specific interfaces |
| Shared EntityManager | `TradeSLSBBean` — single PersistenceContext for all 5 entities | Must be split into per-service databases |
| EAGER fetch across domains | `OrderDataBean.quote` and `HoldingDataBean.quote` | Requires replacing FK joins with ID references + API calls |
| Static mutable state | `TradeConfig` — global config as static fields | Must become externalized configuration per service |
| Circular dependency | `TradeSLSBBean.completeOrder()` creates `new TradeAction()` | Must be broken with events or callbacks |

### 2.5 Current Security Posture [Source: security]

| Mechanism | Location | Vulnerability |
|-----------|----------|---------------|
| HTTP BASIC auth | `web.xml` line 304 | Credentials sent base64-encoded per request |
| Application-level login | `TradeSLSBBean.login()` — `profile.getPassword().equals(password)` | Plaintext password comparison; passwords stored unencrypted |
| Session identity | `TradeAppServlet.performTask()` reads `session.getAttribute("uidBean")` | Session fixation risk; no CSRF protection |
| Password in error logs | `AccountDataBean.login()` throws `EJBException` containing password | Password disclosure in logs |
| Password logged at trace | `TradeSLSBBean.login()` line 556 | Credential leakage in trace logs |
| DB credentials | `server.xml` `password="db_password" user="db_username"` | Hardcoded plaintext in source control |

### 2.6 Performance Hot Paths [Source: performance]

**Hot Path 1 — Quote Retrieval:**
- `TradeSLSBBean.getQuote()`: Simple `entityManager.find(QuoteDataBean.class, symbol)` — PK lookup
- JPA L2 shared cache is **disabled** (`<shared-cache-mode>NONE</shared-cache-mode>`)
- Every call hits the database; quote data is ~200 bytes per symbol

**Hot Path 2 — Order Processing (Buy/Sell):**
- Single buy involves 3 entity lookups, 1 persist, 1 balance update, and potentially a JMS publish
- All within a single CMT `REQUIRED` transaction — tightest coupling in the codebase
- `updateQuotePriceVolume` uses `SELECT ... FOR UPDATE` — row-level lock during price update

---

## 3. Service Decomposition with Class-to-Service Mapping

### 3.1 Bounded Contexts and Services

#### BC1: Account Service
- **Aggregate Root**: `AccountDataBean` (with `AccountProfileDataBean` as value object)
- **Source classes**: Account-related methods from `TradeSLSBBean` (lines 500-606), `TradeServletAction.doAccount()`, `AccountDataJSF`, `LoginValidator`
- **Owns tables**: `accountejb`, `accountprofileejb`, `keygenejb` (for account ID generation)
- **Operations**: `login`, `logout`, `register`, `getAccountData`, `getAccountProfileData`, `updateAccountProfile`
- **Data classification**: CONFIDENTIAL — user profiles, credentials, credit cards [Source: security]
- **GDPR scope**: YES — primary holder of EU personal data (fullName, address, email, creditCard)
- **Scaling profile**: Low-medium; login spikes

#### BC2: Quote Service
- **Aggregate Root**: `QuoteDataBean`
- **Source classes**: Quote-related methods from `TradeSLSBBean` (lines 403-468), `MarketSummarySingleton`, `MarketSummaryWebSocket`, `DTStreamer3MDB`, `QuoteJSF`, `MarketSummaryJSF`
- **Owns tables**: `quoteejb`
- **Operations**: `getQuote`, `getAllQuotes`, `createQuote`, `updateQuotePriceVolume`, `getMarketSummary`
- **Data classification**: PUBLIC — no PII [Source: security]
- **Scaling profile**: Very high read volume; cache-fronted, horizontal scaling with read replicas

#### BC3: Order Service
- **Aggregate Root**: `OrderDataBean`
- **Source classes**: Order-related methods from `TradeSLSBBean` (lines 124-400), `DTBroker3MDB`, `CompleteOrderThread`, `OrderDataJSF`, `OrdersAlertFilter`
- **Owns tables**: `orderejb`, `keygenejb` (for order ID generation)
- **Operations**: `buy`, `sell`, `queueOrder`, `completeOrder`, `cancelOrder`, `getOrders`, `getClosedOrders`
- **Data classification**: CONFIDENTIAL — trading orders linked to accounts [Source: security]
- **Scaling profile**: High; burst-capable, partitioned by symbol or account range

#### BC4: Portfolio Service
- **Aggregate Root**: `HoldingDataBean`
- **Source classes**: Holding-related methods from `TradeSLSBBean` (lines 471-497), `PortfolioJSF`, `HoldingData`
- **Owns tables**: `holdingejb`, `keygenejb` (for holding ID generation)
- **Operations**: `getHoldings`, `getHolding`, `createHolding` (called during order completion)
- **Data classification**: CONFIDENTIAL — holdings linked to accounts [Source: security]
- **Scaling profile**: Medium read; writes correlated with order throughput

#### BC5: Market Data Service
- **No aggregate root** — read-only aggregation
- **Source classes**: `MarketSummarySingleton`, `MarketSummaryWebSocket`
- **Owns tables**: None (stateless, computes from Quote Service data)
- **Scaling profile**: High fan-out; WebSocket connections; replicated per region

#### BC6: Settlement Adapter (Anti-Corruption Layer)
- **Source classes**: New component for COBOL integration
- **Owns tables**: None (file bridge)
- **Data classification**: CONFIDENTIAL — contains account IDs [Source: security]
- **Scaling profile**: Batch; once-daily

#### BC7: API Gateway / Web BFF
- **Source classes**: `TradeAppServlet`, `TradeScenarioServlet`, `TradeServletAction`, all JSF beans
- **Owns tables**: None
- **Data classification**: TRANSIT — stateless [Source: security]
- **Role**: Request routing, JWT validation, rate limiting

### 3.2 Service Dependency Graph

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

### 3.3 Monolith Class-to-Service Mapping [Source: maintainability]

| Monolith Class | Target Service | Target Location | Transformation |
|---|---|---|---|
| `AccountDataBean` (JPA entity) | Account Service | `domain/model/Account.java` + `adapter/outbound/persistence/AccountEntity.java` | Split domain from persistence model |
| `AccountProfileDataBean` | Account Service | `domain/model/AccountProfile.java` (value object) | Stays with Account |
| `QuoteDataBean` | Quote Service | `domain/model/Quote.java` | Remove cross-service FK references |
| `OrderDataBean` | Order Service | `domain/model/Order.java` | Replace `AccountDataBean` and `QuoteDataBean` refs with `String userID` and `String symbol` |
| `HoldingDataBean` | Portfolio Service | `domain/model/Holding.java` | Replace `AccountDataBean` with `String userID`; `QuoteDataBean` with `String symbol` |
| `TradeSLSBBean` (728 lines) | **Split across 4 services** | Domain services in each | Extract methods per bounded context |
| `TradeDirect` | **Eliminated** | — | Each service gets own data access |
| `TradeAction` | API Gateway / services | Thin REST controllers | No longer a God class |
| `TradeConfig` | Each service | `config/ServiceConfiguration.java` | Externalized to ConfigMaps |
| `DTBroker3MDB` | Order Service | `adapter/inbound/messaging/OrderEventConsumer.java` | JMS → Kafka consumer |
| `DTStreamer3MDB` | Quote Service | `adapter/inbound/messaging/QuotePriceEventConsumer.java` | JMS → Kafka consumer |
| `MarketSummarySingleton` | Market Data Service | `domain/service/MarketSummaryService.java` | Materialized view from Kafka stream |
| `MarketSummaryWebSocket` | Market Data Service | `adapter/inbound/websocket/MarketSummaryEndpoint.java` | Fed by regional Kafka |

### 3.4 Hexagonal Architecture Template (Per Service) [Source: maintainability]

```
{service-name}/
├── src/main/java/com/daytrader/{service}/
│   ├── domain/                          # Pure business logic, no framework deps
│   │   ├── model/                       # Entities and value objects
│   │   ├── event/                       # Domain events
│   │   ├── port/                        # Interfaces (driven/driving ports)
│   │   │   ├── inbound/                 # Use cases
│   │   │   └── outbound/               # Repository and service interfaces
│   │   └── service/                     # Domain service implementations
│   ├── adapter/                         # Framework-specific
│   │   ├── inbound/
│   │   │   ├── rest/                    # REST/gRPC controllers
│   │   │   └── messaging/              # Kafka consumers
│   │   └── outbound/
│   │       ├── persistence/             # JPA repositories
│   │       ├── messaging/              # Kafka producers
│   │       └── client/                 # HTTP/gRPC clients to other services
│   └── config/
├── src/main/resources/
│   ├── application.yaml
│   ├── db/migration/                    # Flyway migrations
│   └── api/                            # OpenAPI spec (contract-first)
├── src/test/java/
│   ├── domain/                          # Unit tests (no framework, fast)
│   ├── adapter/                         # Integration tests
│   └── contract/                        # Consumer-driven contract tests
├── Dockerfile
└── helm/
```

### 3.5 API Specifications [Source: maintainability]

**Account Service:**
```yaml
POST   /api/v1/accounts                    # register()
POST   /api/v1/accounts/login              # login → returns JWT
POST   /api/v1/accounts/{userID}/logout    # logout()
GET    /api/v1/accounts/{userID}           # getAccountData()
GET    /api/v1/accounts/{userID}/profile   # getAccountProfileData()
PUT    /api/v1/accounts/{userID}/profile   # updateAccountProfile()
PATCH  /api/v1/accounts/{userID}/balance   # debit/credit (service-to-service)
DELETE /api/v1/accounts/{userID}           # GDPR right to erasure
```

**Quote Service:**
```yaml
GET    /api/v1/quotes/{symbol}             # getQuote()
GET    /api/v1/quotes                      # getAllQuotes() — paginated
POST   /api/v1/quotes                      # createQuote()
PATCH  /api/v1/quotes/{symbol}/price       # updateQuotePriceVolume() — internal
GET    /api/v1/market/summary              # getMarketSummary()
WS     /ws/v1/market/summary              # WebSocket for real-time streaming
```

**Order Service:**
```yaml
POST   /api/v1/orders/buy                  # buy(userID, symbol, quantity)
POST   /api/v1/orders/sell                 # sell(userID, holdingID)
GET    /api/v1/orders?userID={userID}      # getOrders()
GET    /api/v1/orders/closed?userID={userID}  # getClosedOrders()
PUT    /api/v1/orders/{orderID}/cancel     # cancelOrder()
```

**Portfolio Service:**
```yaml
GET    /api/v1/portfolios/{userID}/holdings          # getHoldings()
GET    /api/v1/portfolios/{userID}/holdings/{id}     # getHolding()
GET    /api/v1/portfolios/{userID}/valuation          # computed via Quote Service
```

### 3.6 Inter-Service Communication Strategy [Source: performance]

| Interaction | Current (Monolith) | Proposed Pattern | Justification |
|-------------|-------------------|-----------------|---------------|
| `getQuote(symbol)` | JPA PK lookup | **gRPC unary** + **Redis cache** | Sub-ms requirement; gRPC ~10x less overhead than REST JSON |
| `buy/sell` | Single JPA transaction | **Choreography-based saga** via Kafka | Cannot maintain distributed XA; eventual consistency with compensation |
| `updateQuotePriceVolume()` | JPA update + JMS topic | **Kafka topic** (`quote-price-changes`) | Enables multi-region replication |
| `getMarketSummary()` | Singleton EJB scheduled refresh | **Materialized view** from Kafka stream | Decouples compute from data ownership |
| `completeOrder()` | JMS Queue → MDB | **Kafka consumer group** | Partitioned by orderID for ordering guarantees |
| `getHoldings(userID)` | JPA criteria query | **gRPC unary** | Moderate frequency read path |

### 3.7 Async Event Contracts

| Event | Producer | Consumer(s) | Replaces |
|---|---|---|---|
| `OrderCompleted` | Order Service | Portfolio Service, Settlement Adapter | `TradeSLSBBean.completeOrder()` in-process calls |
| `QuotePriceChanged` | Quote Service | Market Data Service, Streaming infrastructure | JMS `TradeStreamerTopic` |
| `OrderSubmitted` | Order Service | Order Service (async processor) | JMS `TradeBrokerQueue` |
| `UserErasureRequested` | Account Service | All PII-holding services | New — GDPR requirement [Source: security] |

Events are published via Apache Kafka with Avro schemas registered in a Schema Registry for backward-compatible evolution. [Source: maintainability]

### 3.8 Kafka Topic Design [Source: performance]

| Topic | Partitions | Partition Key | Retention | Replication |
|-------|-----------|---------------|-----------|-------------|
| `quote-price-changes` | 100 | symbol | 1 hour | 3 |
| `order-events` | 50 | orderID | 7 days | 3 |
| `account-events` | 20 | userID | 7 days | 3 |
| `audit-events` | 10 | service | infinite | 3 |
| `erasure-events` | 5 | userID | 30 days | 3 |

---

## 4. Data Partitioning Strategy

### 4.1 Database-per-Service Decomposition

| Service | Database | Technology | Tables | Consistency Model |
|---|---|---|---|---|
| Account Service | `account_db` | PostgreSQL (EU-West primary for EU users, US-East/APAC for others) | `account`, `account_profile` | Strong (ACID for balance) |
| Quote Service | `quote_db` | PostgreSQL + Redis (read-through cache) | `quote` | Eventual (cache TTL-based) |
| Order Service | `order_db` | PostgreSQL | `order`, `saga_state` | Strong locally; eventual across services (saga) |
| Portfolio Service | `portfolio_db` | PostgreSQL | `holding` | Eventual (event-driven from Order completion) |
| Market Data Service | None | Redis (in-memory) | — | Eventual (materialized view) |

### 4.2 Breaking Cross-Service Foreign Keys [Source: maintainability + performance]

The monolith's `orderejb` table has:
- `account_accountid INTEGER` → FK to `accountejb`
- `quote_symbol VARCHAR` → FK to `quoteejb`
- `holding_holdingid INTEGER` → FK to `holdingejb`

**Decomposed Order Service schema (NO cross-service FKs):**
```sql
CREATE TABLE orders (
    order_id     BIGINT PRIMARY KEY,       -- Snowflake ID (replaces KEYGENEJB)
    order_type   VARCHAR(10) NOT NULL,      -- 'buy' or 'sell'
    order_status VARCHAR(20) NOT NULL,      -- 'open', 'processing', 'closed', 'cancelled', 'completed'
    open_date    TIMESTAMP NOT NULL,
    completion_date TIMESTAMP,
    quantity     DOUBLE PRECISION NOT NULL,
    price        DECIMAL(10,2),
    order_fee    DECIMAL(10,2),
    user_id      VARCHAR(250) NOT NULL,     -- was: FK to accountejb
    symbol       VARCHAR(250) NOT NULL,     -- was: FK to quoteejb
    holding_id   BIGINT,                    -- was: FK to holdingejb; now just ID reference
    created_at   TIMESTAMP DEFAULT NOW(),
    updated_at   TIMESTAMP DEFAULT NOW()
);
```

**ID Generation**: Replace `KEYGENEJB` table-based generation with **Snowflake IDs** (service-local, no DB contention). This eliminates the single-row lock bottleneck. [Source: performance]

### 4.3 Multi-Layer Caching Strategy (Quote Service) [Source: performance]

| Layer | Technology | TTL | Scope | Invalidation |
|-------|-----------|-----|-------|-------------|
| L1: In-process | Caffeine (JVM local) | 500ms | Per pod | Time-based expiry |
| L2: Distributed | Redis Cluster | 5s | Per region | Write-through on `updateQuotePriceVolume` |
| L3: Database | PostgreSQL | N/A | Source of truth | N/A |

**Cache hit rate**: 10,000 symbols × ~200 bytes = ~2MB fits entirely in Redis and JVM heap. With 500ms L1 TTL under 1000 req/s per pod: >99% hit rate. Effective latency: L1 = <0.1ms, L2 = ~0.5ms, L3 = ~2ms.

**Invalidation flow:**
1. UPDATE PostgreSQL (source of truth)
2. PUT Redis (write-through, same region)
3. Publish `QuotePriceChanged` to Kafka (cross-region invalidation)
4. Regional Quote Service instances consume event and update local Redis

### 4.4 CQRS for Portfolio Views [Source: performance]

The portfolio view requires holdings, current quote prices, and account balance — the most complex cross-domain query. Implementation:

```
Write Side                          Read Side
─────────                           ─────────
Order completed →   Portfolio Service                   Portfolio Read Model
                    (holding write)                     (Materialized view:
                         │                               holding + latest price)
                    HoldingUpdated event →                    ▲
                                                             │
                    Quote price changed →               Kafka Streams /
                    (from Quote Service)                KTable join
```

**Implementation**: Kafka Streams KTable-KTable foreign-key join on `symbol`. Result materialized to Redis hash: `portfolio:{userID}` → `{holdingID: {symbol, quantity, purchasePrice, currentPrice, gain}}`.

### 4.5 Database Dual-Write & Sync (Migration Phase) [Source: reliability]

1. **Phase A — Shared database**: New service reads/writes same tables. Simple but couples deployment.
2. **Phase B — CDC (Change Data Capture)**: Debezium on monolith's database streams changes to new service's database.
3. **Phase C — Full ownership**: Monolith no longer accesses extracted tables. CDC removed.

**Reliability safeguard**: During Phase B, a reconciliation job runs every 5 minutes comparing row counts and checksums between source and target databases. Drift triggers an alert.

### 4.6 Eventual Consistency Windows [Source: reliability]

| Data | Consistency Window | User Impact |
|------|-------------------|-------------|
| Account balance after trade | 2–5 seconds | Balance may show pre-trade amount briefly |
| Portfolio after buy | 2–5 seconds | New holding may not appear immediately |
| Quote volume after trade | <1 second | Negligible; volume is approximate |
| Market summary | 20 seconds (same as current `@Schedule` interval) | No degradation |

---

## 5. Data Consistency: Saga Patterns

### 5.1 The Buy Order Saga [Source: reliability]

```
Step 1: Order Service → Create order (status: PENDING)
        → Publish: OrderCreated event to Kafka

Step 2: Account Service → Reserve funds (balance -= amount, reservedBalance += amount)
        → Publish: FundsReserved event
        ✗ If insufficient funds → Publish: FundsReservationFailed
          → Order Service: Cancel order (status: CANCELLED) [compensating tx]

Step 3: Quote Service → Update volume
        → Publish: QuoteUpdated event
        ✗ If quote not found → Publish: QuoteUpdateFailed
          → Account Service: Release reserved funds [compensating tx]
          → Order Service: Cancel order [compensating tx]

Step 4: Portfolio Service → Create holding
        → Publish: HoldingCreated event
        ✗ If fails → Compensate all previous steps

Step 5: Order Service → Complete order (status: COMPLETED)
        → Account Service: Convert reserved to actual debit
        → Publish: OrderCompleted event
```

**Saga performance** [Source: performance]:
- Synchronous path (user-facing latency ~7ms):
  - Step 1: Quote Service gRPC call: ~2ms
  - Step 2: Account Service gRPC call (reserve balance): ~2ms
  - Step 3: Order Service DB persist: ~3ms
- Asynchronous path (~50ms via Kafka, invisible to user):
  - Step 4: Kafka publish OrderCreated: ~1ms
  - Step 5: Account Service debit confirmation: ~5ms
  - Step 6: Portfolio Service create holding: ~5ms
  - Step 7: Quote Service update price/volume: ~3ms
- **Improvement**: User sees order confirmation in ~7ms vs monolith's full transactional path

**Saga State Tracking** [Source: reliability]:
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

### 5.2 The Sell Order Saga [Source: reliability]

```
Step 1: Order Service → Create sell order (status: PENDING)
Step 2: Portfolio Service → Validate and lock holding (mark as PENDING_SELL)
        ✗ Holding not found → Cancel order [compensating tx]
Step 3: Quote Service → Update volume
Step 4: Portfolio Service → Remove holding
Step 5: Account Service → Credit balance (quantity × price - fee)
Step 6: Order Service → Complete order (status: COMPLETED)
```

### 5.3 Idempotency [Source: reliability]

- **Order creation**: Key = `{userId}:{symbol}:{quantity}:{clientTimestamp}` in Redis with 5-minute TTL
- **Fund reservation**: Key = `{sagaId}:{step}` — re-reserving is a no-op
- **Holding creation**: Key = `{orderId}` — prevents duplicate holdings

---

## 6. Failure Mode Analysis and Circuit Breakers

### 6.1 Per-Service Failure Modes [Source: reliability]

#### Quote Service Down
| Aspect | Detail |
|--------|--------|
| **Impact** | Users cannot view stock prices; buy/sell UI degraded |
| **Mitigation** | Redis cache with 30s TTL serves stale quotes. Circuit breaker returns last-known price with "stale data" flag. |
| **Degraded mode** | Orders accepted with last-known price; settlement reconciles at end-of-day |

#### Order Service Down
| Aspect | Detail |
|--------|--------|
| **Impact** | No new trades; in-flight orders may be incomplete |
| **Mitigation** | Orders persisted to Kafka before processing. On recovery, replay uncommitted orders. Idempotent processing prevents duplicates. |
| **Degraded mode** | Quote viewing, account management, portfolio viewing continue |

#### Account Service Down
| Aspect | Detail |
|--------|--------|
| **Impact** | No login/registration; existing JWT sessions continue |
| **Mitigation** | Order Service caches account balance with 60s TTL for authorization |
| **Degraded mode** | Authenticated users can trade; new logins blocked |

#### Portfolio Service Down
| Aspect | Detail |
|--------|--------|
| **Impact** | Cannot view holdings; sell validation degraded |
| **Mitigation** | Order Service holds local cache of active holding IDs. Sell orders accepted optimistically. |

#### Market Data Service Down
| Aspect | Detail |
|--------|--------|
| **Impact** | No real-time streaming; WebSocket clients disconnected |
| **Mitigation** | Clients reconnect with exponential backoff. Regional cache valid for 60s. Core trading unaffected. |

### 6.2 Cascading Failure Prevention [Source: reliability]

**Scenario: Quote Service overloaded → Order Service backlog → Account Service timeout**

```
Prevention chain:
  1. Bulkhead: Order Service uses separate thread pool for Quote calls (max 20 threads)
  2. Circuit breaker: Trips after 5 failures in 10s; falls back to cached price
  3. Timeout: Quote calls timeout at 500ms
  4. Retry: 1 retry with 100ms backoff, then fallback
  5. Kafka persistence: Order written to Kafka BEFORE any cross-service call
```

### 6.3 Istio-Level Resilience [Source: reliability]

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
        maxConnections: 200
      http:
        h2UpgradePolicy: UPGRADE  # Force HTTP/2 for gRPC [Source: performance]
        http1MaxPendingRequests: 100
        http2MaxRequests: 200
        maxRequestsPerConnection: 10
        maxRetries: 3
    outlierDetection:
      consecutive5xxErrors: 5
      interval: 10s
      baseEjectionTime: 30s
      maxEjectionPercent: 50
    loadBalancer:
      simple: LEAST_REQUEST  # Better for latency-sensitive services [Source: performance]
```

**Order Service — more conservative (financial transactions)** [Source: performance]:
```yaml
outlierDetection:
  consecutive5xxErrors: 2
  interval: 5s
  baseEjectionTime: 60s
  maxEjectionPercent: 20
```

**Order Service VirtualService — no automatic retries (non-idempotent writes)** [Source: performance]:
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
    timeout: 5s
    retries:
      attempts: 0  # Do NOT retry buy/sell operations — non-idempotent
```

### 6.4 Application-Level Resilience (Resilience4j) [Source: reliability]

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
        retryExceptions:
          - java.net.ConnectException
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

### 6.5 Timeout Budget [Source: reliability]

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

---

## 7. Authentication and Authorization [Source: security]

### 7.1 Replace BASIC Auth with OAuth2/OIDC

**Phase 1 — Identity Provider:**
- Deploy Keycloak as OIDC provider within K8s cluster
- Migrate credentials from `accountprofileejb.PASSWD` (plaintext) to Keycloak with bcrypt hashing
- JWT access tokens with claims: `sub` (userID), `region` (US-East/EU-West/APAC), `roles`

**Phase 2 — API Gateway Enforcement:**
```
Client → [TLS] → API Gateway (validate JWT) → [mTLS] → Services
```
- Gateway terminates TLS externally, enforces authentication before routing
- Map legacy roles (`grp1-5`, `AllAuthenticated`) to OIDC scopes

**Phase 3 — JWT Propagation:**
- JWT propagated in `Authorization: Bearer <token>` header for all inter-service calls
- Services extract `userID` from JWT `sub` claim instead of `session.getAttribute("uidBean")`

### 7.2 Service-to-Service Authentication (mTLS via Istio) [Source: security]

- **Istio PeerAuthentication**: `STRICT` mTLS for all service-to-service communication
- Each service gets SPIFFE identity: `spiffe://daytrader.io/ns/trading/sa/<service-name>`
- **Deny-by-default AuthorizationPolicy**:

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

### 7.3 Secret Management (HashiCorp Vault) [Source: security]

| Secret Type | Vault Path | Authorized Services | Rotation |
|-------------|-----------|-------------------|----------|
| Account DB credentials | `database/creds/account-service` | Account Service only | Dynamic (1-hour TTL) |
| Order DB credentials | `database/creds/order-service` | Order Service only | Dynamic (1-hour TTL) |
| Portfolio DB credentials | `database/creds/portfolio-service` | Portfolio Service only | Dynamic (1-hour TTL) |
| Quote DB credentials | `database/creds/quote-service` | Quote Service only | Dynamic (1-hour TTL) |
| OIDC client secrets | `secret/data/oidc/<service>` | Each service | 90 days |
| Settlement encryption key | `transit/keys/settlement` | Settlement Adapter only | Quarterly |
| Kafka SASL credentials | `secret/data/kafka/<service>` | Each service | 30 days |

**Injection**: Vault Agent Sidecar — secrets mounted as files in `emptyDir` volumes, never in environment variables.

---

## 8. GDPR Compliance Architecture [Source: security]

### 8.1 Data Residency Enforcement

**Regional Database Instances:**
- Account Service: 3 regional PostgreSQL instances (US-East, EU-West, APAC)
- Order Service: 3 regional instances
- Portfolio Service: 3 regional instances
- Quote Service: 1 global instance (no PII, replicated for low latency)

**Routing Enforcement:**
- API Gateway extracts `region` from JWT, routes to correct regional cluster
- Istio `VirtualService` directs traffic based on `X-User-Region` header
- **Hard enforcement**: Regional database credentials only available in corresponding cluster
- `NetworkPolicy` prevents cross-region database access
- PostgreSQL `pg_hba.conf` restricts connections to regional VPC IP ranges

### 8.1.1 Data Ownership Matrix [Source: security]

| User Data Element | Owning Service | Also Present In | Erasure Required |
|-------------------|---------------|-----------------|-----------------|
| userID | Account Service | All services (as ref) | Yes — cascade |
| password (hashed) | Account Service (Keycloak) | None | Yes |
| fullName, address, email | Account Service | None | Yes |
| creditCard | Account Service | None | Yes |
| accountID, balance | Account Service | Order, Portfolio (as ref) | Yes — cascade |
| orders (history) | Order Service | Settlement Adapter | Yes* (anonymize) |
| holdings | Portfolio Service | None | Yes |
| quotes | Quote Service | None | No (not PII) |

*Order records within regulatory retention period (MiFID II: 5 years) are anonymized rather than deleted.

### 8.2 Right to Erasure

**Architecture — Choreographed Erasure via Kafka:**

```
1. User requests erasure via Account Service API
2. Account Service publishes "UserErasureRequested" event (Kafka, durable, 30-day retention)
3. Each service processes:
   - Account Service: Delete profile, account, credentials from Keycloak
   - Order Service: Anonymize orders (replace userId with irreversible hash)
   - Portfolio Service: Delete all holdings for userID
   - Settlement Adapter: Crypto-shred pending files (destroy per-user encryption key)
4. Each service publishes "UserErasureCompleted" confirmation
5. Account Service aggregates confirmations (72-hour timeout)
6. Erasure Registry tracks completion for DPO audit
```

**Erasure Registry Service** [Source: security]:
- Tracks all erasure requests with status per downstream service
- Admin dashboard for DPO
- Retains proof of erasure (metadata only, no PII)
- Retry logic with dead-letter queue
- Weekly automated PII scan validates no orphaned data

**Reliability safeguard** [Source: reliability]: If a service is down during erasure, the event persists in Kafka (30-day retention) until the service recovers. Monthly DPO audit report compares erasure requests vs completions across all services.

### 8.3 Regulatory Retention vs Erasure [Source: security]

- **Anonymization over deletion** for Order Service records within retention period (MiFID II: 5-year retention)
- **Settlement files**: Encrypt with per-user key; on erasure, destroy key (crypto-shredding)
- **Audit log**: Erasure request itself retained (without PII) to prove compliance

---

## 9. COBOL Settlement Adapter Design

### 9.1 Architecture [Source: reliability + security]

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
- `concurrencyPolicy: Forbid`
- `startingDeadlineSeconds: 3600`
- `backoffLimit: 3`

### 9.2 Secure File Exchange [Source: security]

```
1. Generate fixed-width file from completed orders
2. Encrypt with AES-256-GCM using key from Vault
3. Generate HMAC-SHA256 signature
4. Write encrypted file + signature to SFTP staging
5. COBOL system retrieves via SFTP (key-based auth, Ed25519)
6. COBOL decrypts using shared key (rotated quarterly)
7. COBOL processes and returns encrypted + signed result file
8. Adapter validates signature, decrypts, processes results
9. Files deleted after confirmed processing (crypto-shredded if erasure pending)
```

### 9.3 Failure Modes [Source: reliability]

| Failure | Impact | Mitigation |
|---------|--------|------------|
| Adapter cannot reach Order Service | Settlement file not generated | Retry every 15min for 2 hours. Fallback: read from Order Service read replica. |
| File transfer fails | COBOL has no trades to settle | Exponential backoff (5min, 15min, 30min). Fallback to secondary path (SFTP → MQ). |
| COBOL rejects file (format error) | Trades unsettled | Pre-transfer validation mirrors COBOL parser. Hold file and alert. |
| COBOL partially processes | Inconsistent state | Per-record unique ID. Response indicates per-record status. Resubmit failed records. |
| COBOL down entirely | Full day unsettled | Settlement tolerates T+1 delay. Queue file for next business day. Two consecutive failures → P1 alert. |
| Duplicate file delivery | Double settlement | File naming with date + sequence number. COBOL rejects duplicate filenames. |

### 9.4 File Format Mapping [Source: maintainability]

```java
public class SettlementFileWriter {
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

## 10. Real-Time Streaming Architecture (3-Region)

### 10.1 Architecture [Source: reliability + performance]

```
Quote Service → Kafka (quote-price-changes topic, partitioned by symbol)
                    │
     ┌──────────────┼──────────────┐
     ▼              ▼              ▼
  US-East        EU-West         APAC
  Streaming      Streaming      Streaming
  Gateway        Gateway        Gateway
     │              │              │
  WebSocket      WebSocket     WebSocket
  Clients        Clients       Clients
```

**Kafka topic**: `quote-price-changes` — 100 partitions, partition key = symbol, 1-hour retention, replication factor 3.

**Cross-region replication**: MirrorMaker 2 (or Confluent Cluster Linking). Replication lag target: <50ms.

### 10.2 Latency Budget (<100ms total) [Source: performance]

| Segment | Technology | Target Latency |
|---------|-----------|---------------|
| Quote Service → Kafka | Producer (acks=1, linger.ms=0) | 2-5ms |
| Kafka → Regional mirror | MirrorMaker 2 | 30-60ms |
| Regional Kafka → Gateway | Consumer (fetch.min.bytes=1) | 1-5ms |
| Gateway → WebSocket client | WebSocket push | 1-3ms |
| **Total (same region)** | | **4-13ms** |
| **Total (cross-region EU)** | | **34-73ms** |
| **Total (cross-region APAC)** | | **~80-120ms** ⚠️ |

**APAC mitigation** [Source: performance]:
1. Deploy regional Quote Service write replica in APAC
2. Compressed Kafka topics for cross-region
3. Consider Confluent Cluster Linking (lower latency than MirrorMaker)
4. CRDT-style merge (last-writer-wins by timestamp) for APAC quotes

### 10.3 Streaming Gateway Pod Design [Source: performance]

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
          limits: { memory: "1Gi", cpu: "1000m" }
        env:
        - name: KAFKA_BOOTSTRAP_SERVERS
          value: "kafka-regional:9092"
        - name: MAX_WEBSOCKET_SESSIONS
          value: "10000"  # per pod
        readinessProbe:
          httpGet:
            path: /health/ready
            port: 8080
          initialDelaySeconds: 5
```

Each gateway pod handles up to 10,000 WebSocket connections. 3 pods per region = 30,000 concurrent streaming clients per region.

### 10.4 Failure Modes [Source: reliability]

| Failure | Mitigation |
|---------|------------|
| Regional Kafka down | Market Data Service switches to polling Quote Service (degraded to 2s refresh) |
| MirrorMaker lag > 100ms | Alert; auto-failover to direct cross-region Quote Service call via Istio |
| WebSocket connection storm | Rate-limit reconnections; max 10,000 connections per pod |

---

## 11. Kubernetes Deployment Specs

### 11.1 HPA Configuration [Source: performance]

| Service | Scaling Metric | Min | Max | Target |
|---------|---------------|-----|-----|--------|
| Quote Service | CPU + requests/sec | 3 | 20 | 60% CPU / 5000 rps |
| Order Service | CPU + Kafka consumer lag | 3 | 15 | 60% CPU / lag < 1000 |
| Account Service | CPU | 2 | 8 | 70% CPU |
| Portfolio Service | CPU | 2 | 8 | 70% CPU |
| Market Data Service | CPU | 2 | 4 | 60% CPU |
| Streaming Gateway | WebSocket connections / memory | 3 | 12 | 8000 connections/pod |

### 11.2 Pod Resource Sizing [Source: performance]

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

### 11.3 Health Checks (All Services) [Source: reliability]

```
/health/live    — Kubernetes liveness probe (process running)
/health/ready   — Kubernetes readiness probe
                  - Database connection pool available
                  - Kafka producer connected
                  - Dependent service circuit breakers not all open
/health/startup — Kubernetes startup probe
                  - Cache pre-warmed
                  - Connection pools initialized
```

### 11.4 Scaling Bottleneck Analysis [Source: performance]

| Bottleneck | Limit | Mitigation |
|-----------|-------|-----------|
| DB connections | PostgreSQL default 100; with 20 pods = 2000 | PgBouncer (transaction-mode), max 50 per service DB |
| Kafka partitions | 50 partitions = max 50 consumer instances | Sufficient for projected load; increase if >50K orders/s |
| `KEYGENEJB` contention | Table-based ID serializes writes | **Replace with Snowflake IDs** (critical migration step) |
| `SELECT ... FOR UPDATE` on quotes | Row lock under high volume | Optimistic locking (`@Version`) or CAS-style update |
| WebSocket memory | ~50KB × 10,000 = 500MB per pod | Max sessions per pod; scale horizontally |

---

## 12. Audit Logging and Security Monitoring [Source: security]

### 12.1 Immutable Audit Log

Every trading operation produces an audit event:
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
  "jwtFingerprint": "sha256:abc123..."
}
```

**Non-repudiation**: Each audit event includes SHA-256 fingerprint of JWT, OpenTelemetry trace ID, service private key signature, and hash chain linking to previous record.

**Retention**: 7 years for trading audit records (configurable per jurisdiction).

### 12.2 Security Monitoring

| Signal | Detection | Alert |
|--------|----------|-------|
| Brute-force login | >5 failed logins/user/minute | Block IP, notify SOC |
| Unusual trading volume | >10x normal order rate/user | Flag for review |
| Cross-region data access | User region vs target cluster mismatch | Block + alert |
| mTLS failure | Istio telemetry: security_policy != "mutual_tls" | Alert, investigate |
| Settlement file tampering | HMAC validation failure | Block processing, alert |
| Secret access anomaly | Vault audit: unexpected path access | Alert SOC |
| Container privilege escalation | Falco runtime detection | Kill pod, alert |

### 12.3 Attack Surface Analysis [Source: security]

| Attack Vector | Monolith Exposure | Microservice Exposure | Mitigation |
|---------------|-------------------|----------------------|------------|
| Network interception | Single process, no network calls | N service-to-service network calls | Istio mTLS (STRICT mode) |
| API endpoint proliferation | 1 servlet (`/app`) | N REST APIs across services | API Gateway with rate limiting, WAF |
| Container escape | N/A (bare metal/VM) | Container runtime vulnerabilities | Pod security standards (restricted), read-only root FS, non-root containers |
| Supply chain attacks | 1 EAR deployment | N container images | Image signing (cosign/Notary), vulnerability scanning in CI/CD, base image pinning |
| Secret sprawl | 1 `server.xml` | N services, each needing creds | HashiCorp Vault with K8s auth |
| Service impersonation | N/A (in-process) | Rogue service could call others | Istio AuthorizationPolicy (deny-by-default), SPIFFE identities |
| Data exfiltration via sidecar | N/A | Compromised Envoy sidecar | Istio security updates, sidecar injection policy, read-only sidecar FS |

---

## 13. Observability [Source: reliability + performance]

### 13.1 Distributed Tracing (OpenTelemetry)

```
TradeRequest (root span)
├── APIGateway.routeRequest
├── OrderService.createOrder
│   ├── QuoteService.getPrice (gRPC call, with cache hit/miss attribute)
│   ├── AccountService.reserveFunds (gRPC call)
│   ├── Kafka.publishOrderCreated
│   └── SagaOrchestrator.advanceStep
├── OrderService.completeOrder (async, linked span)
│   ├── PortfolioService.createHolding
│   └── AccountService.confirmDebit
└── TradeResponse
```

Trace sampling: 1% in production, 100% in staging. [Source: performance]

### 13.2 Key SLIs/SLOs [Source: reliability]

| SLI | Target SLO | Alert Threshold |
|-----|-----------|----------------|
| Quote Service availability | 99.95% | <99.9% over 5min |
| Order success rate | 99.9% | <99.5% over 5min |
| Order completion time (p99) | <5s | >8s |
| Saga compensation rate | <0.1% | >1% |
| Settlement file delivery | 100% | Any failure |
| Cross-region quote latency (p99) | <100ms | >150ms |
| GDPR erasure completion | <72 hours | >48 hours |

### 13.3 Observability Stack [Source: performance]

```
OpenTelemetry Collector → Jaeger (traces) + Prometheus (metrics) + Grafana (dashboards)
```

Key dashboards: Service Latency, Kafka Health, Cache Performance, Saga Completion, Regional Streaming, Resource Utilization.

---

## 14. Disaster Recovery [Source: reliability]

### 14.1 RPO/RTO Targets

| Service | RPO | RTO |
|---------|-----|-----|
| Account Service | 0 (sync replication) | 5 minutes |
| Order Service | 0 (Kafka + DB sync) | 5 minutes |
| Quote Service | 30 seconds (cache rebuild OK) | 2 minutes |
| Portfolio Service | 0 | 5 minutes |
| Market Data Service | 60 seconds | 2 minutes |
| Settlement Adapter | 1 hour (batch) | 30 minutes |

### 14.2 Backup Strategy

- **Databases**: Continuous WAL archiving (PostgreSQL) to object storage. Point-in-time recovery.
- **Kafka**: Replication factor 3 within region. Cross-region via MirrorMaker 2.
- **Configuration**: All K8s manifests, Istio configs, Helm charts in Git. IaC (Terraform/Pulumi).
- **Secrets**: HashiCorp Vault with automated backup.

### 14.3 DR Drill Schedule

- **Monthly**: Single-service failure; verify circuit breakers and auto-recovery
- **Quarterly**: Regional outage; verify cross-region failover without GDPR leakage
- **Annually**: Full rebuild from backups in new region; verify RTO

---

## 15. Migration Phases with Rollback Points

### Feature Flag Pattern (Applied to Every Extraction) [Source: reliability]

Each service extraction uses a four-mode feature flag:

| Mode | Behavior |
|------|----------|
| `OFF` | `TradeAction` delegates to monolith path (TradeSLSBBean) |
| `SHADOW` | Calls both monolith and microservice, compares results, returns monolith result. Discrepancies logged to comparison dashboard. |
| `CANARY` | Routes X% of traffic to microservice based on user hash |
| `ON` | All traffic to microservice |

Shadow mode is critical: it validates the new service produces identical results before any real traffic cut.

### Phase 0: Foundation (Weeks 1–4) — Risk: Low

**Work**: Deploy K8s cluster with Istio (all 3 regions), Kafka clusters, PostgreSQL per service, HashiCorp Vault, Keycloak, monitoring stack. Deploy monolith as containerized workload in K8s. Set up CI/CD with contract test gates.

**Security milestone** [Source: security]:
- Deploy Vault in HA mode (dedicated namespace)
- Deploy Keycloak; migrate passwords (bcrypt hash all plaintext)
- Enable Istio with `PERMISSIVE` mTLS
- Set up audit logging infrastructure
- Container image scanning in CI/CD

**Rollback**: Revert DNS to original Liberty server. Zero risk — no code changes.

**Go/no-go gate** [Source: reliability]: Monolith on K8s must pass 72-hour soak test with production-equivalent load. Key metrics: p99 latency ≤ current baseline + 10%, zero unplanned restarts.

---

### Phase 1: Extract Quote Service (Weeks 5–10) — Risk: Low

**Rationale**: Highest read volume, lowest write coupling. `QuoteDataBean` has no FK references *to* other tables (only referenced by orders and holdings). `publishQuotePriceChange()` already runs in `REQUIRES_NEW` — architecturally isolated.

**Steps**:
1. Create Quote Service with PostgreSQL + Redis (multi-layer cache)
2. Replicate `QUOTEEJB` data via CDC (Debezium)
3. Implement `getQuote`, `getAllQuotes`, `getMarketSummary` endpoints
4. Replace JMS `TradeStreamerTopic` with Kafka `quote-price-changes`
5. Deploy Streaming Gateways (replaces `MarketSummaryWebSocket`)
6. API Gateway routes `/quotes/**` and `/market/**` to new service
7. Run in shadow mode: call both monolith and service, compare results
8. Canary: 10% → 50% → 100% traffic shift

**Performance validation** [Source: performance]:
- `getQuote` p99 < 5ms (vs monolith baseline)
- Redis cache hit rate > 95%
- Cross-region streaming latency < 100ms (EU-West), < 120ms p95 (APAC)

**Security validation** [Source: security]:
- Quote Service deployed with Vault-managed credentials
- No access to PII databases (verified by NetworkPolicy)
- Market data via Kafka with TLS; no PII in quote events

**Rollback trigger** [Source: reliability]: Error rate > 1% OR p99 > 200ms OR data divergence in shadow mode.

**Rollback procedure**: Istio VirtualService → monolith weight 100% (takes effect in <5s). Feature flag `QUOTE_SERVICE_ENABLED=OFF`. During shared-DB phase, rollback is instant.

---

### Phase 2: Extract Account Service (Weeks 11–16) — Risk: Medium

**Rationale**: Self-contained domain. `AccountDataBean` and `AccountProfileDataBean` have 1:1 relationship but no direct JPA references to Quote.

**GDPR constraint**: EU user data in EU data centers.
- EU users → EU-West Account Service + EU database
- Non-EU users → US-East/APAC Account Service
- Regional database credentials only available in corresponding cluster

**Security milestones** [Source: security]:
- Keycloak integration: all authentication through OIDC
- API Gateway deployed; JWT validation on all requests
- Right to erasure endpoint with Erasure Registry
- Remove plaintext password storage from legacy database
- GDPR Article 25 compliance check

**Rollback trigger**: Auth error rate > 0.5% OR GDPR data residency audit failure OR saga failures > 5%.

**Rollback procedure**: Shift traffic to monolith via Istio. Sync new accounts back to monolith DB via reconciliation. Feature flag off.

**Risk mitigation**: Dual-write during transition via outbox pattern — Account Service writes to both its DB and legacy DB.

---

### Phase 3: Extract Portfolio Service (Weeks 17–22) — Risk: Medium

**Rationale**: `HoldingDataBean` has `@ManyToOne` to both `AccountDataBean` and `QuoteDataBean`. Both Account and Quote services must be stable first.

**Steps**:
1. Create Portfolio Service consuming `OrderCompleted` Kafka topic
2. Implement CQRS read model (Kafka Streams KTable join)
3. Denormalize `user_id` into holdings table
4. Migrate `holdingejb` data via CDC

**Performance validation** [Source: performance]: Portfolio view p99 < 30ms. CQRS staleness < 2s.

**Rollback**: Istio weight shift + feature flag. Holdings reconciled via CDC.

---

### Phase 4: Extract Order Service (Weeks 23–32) — Risk: HIGH

**Rationale**: Highest coupling. `OrderDataBean` references Account, Quote, and Holding. Buy/sell saga spans all services. This is the highest-risk phase.

**Steps**:
1. Create Order Service with PostgreSQL
2. Implement saga-based buy/sell (most complex step)
3. Replace JMS `TradeBrokerQueue` with Kafka `order-events`
4. **Replace `KEYGENEJB` with Snowflake IDs** (critical)
5. Deploy Settlement Adapter with encrypted file exchange

**Performance validation** [Source: performance]:
- Buy/sell user-facing p99 < 50ms (sync portion)
- Order completion (saga) p99 < 200ms
- Throughput: sustain 5,000 orders/second
- No lost orders under failure injection (chaos testing)

**Security milestones** [Source: security]:
- Audit logging for all buy/sell/cancel
- Settlement Adapter with AES-256-GCM encrypted file exchange
- Istio mTLS switched to `STRICT` mode
- Order anonymization pipeline tested for GDPR erasure

**Rollback trigger** [Source: reliability]: Saga failure rate > 2% OR order completion time > 10s OR compensating transaction failures.

**Rollback procedure**:
1. Stop accepting new orders via feature flag
2. Drain in-flight sagas (max 30s timeout, then force-compensate)
3. Shift all traffic to monolith
4. Reconcile: compare orders in microservice DB vs monolith DB
5. Resume trading via monolith

**Canary strategy**: 1% → 5% → 10% → 25% → 50% → 100% with automated rollback at each step.

---

### Phase 5: Market Data Service & Settlement Adapter (Weeks 33–38) — Risk: Medium

**Work**: Deploy Market Data Service as standalone aggregator. Finalize Settlement Adapter integration with COBOL system.

**Rollback**: Market Data reverts to monolith's `MarketSummarySingleton`. Settlement rollback = manual file generation from monolith DB.

**Gate**: Multi-region latency <100ms; 5+ successful settlement batches.

---

### Phase 6: Decommission Monolith (Weeks 39–44) — Risk: Low

**Do NOT decommission until** [Source: reliability]:
- All services running at 100% traffic for ≥ 4 weeks
- Zero rollbacks in last 2 weeks
- DR drill completed successfully
- Settlement adapter: ≥ 20 successful daily batches

**Final security milestones** [Source: security]:
- NetworkPolicy audit: verify deny-by-default across all namespaces
- Secret rotation procedures tested
- GDPR erasure end-to-end test with DPO sign-off
- OWASP API Security Top 10 assessment
- DR test: regional failover without cross-region PII leakage

**Rollback**: Keep monolith container image and database snapshot for 90 days.

**Total estimated timeline: 44 weeks (~11 months)**

---

## 16. Risk Register

| # | Risk | Likelihood | Impact | Mitigation | Source |
|---|------|-----------|--------|------------|--------|
| R1 | Saga failures during Order Service extraction cause financial inconsistency | Medium | Critical | Saga testing in staging; compensating txs tested; reconciliation jobs; gradual canary | reliability |
| R2 | COBOL settlement adapter format mismatch | Medium | High | Format validator mirrors COBOL parser; test with historical files; dual-run 4 weeks | reliability |
| R3 | Cross-region Kafka replication exceeds 100ms latency | Low | Medium | Fallback to direct API; consider dedicated network links; APAC 120ms p95 SLA | performance |
| R4 | GDPR erasure fails to propagate to all services | Low | Critical | Kafka durability (30-day retention); Erasure Registry; monthly audit; DPO alerting | reliability + security |
| R5 | Database migration data loss during CDC | Low | Critical | CDC validation with checksums; shared-DB phase first; point-in-time recovery | reliability |
| R6 | Shadow mode detects divergence between monolith and microservice | Medium | Medium | Desired detection mechanism; fix before canary | reliability |
| R7 | Key generation conflicts splitting from shared KEYGENEJB | Medium | High | Snowflake IDs or service-specific ID ranges before switching | reliability + performance |
| R8 | Circuit breaker flapping under variable load | Medium | Medium | Tune sliding window per service; use slow-call-rate-threshold | reliability |
| R9 | Distributed monolith: services remain tightly coupled via synchronous calls | High | Critical | Async-first communication; ArchUnit fitness functions detect coupling | maintainability |
| R10 | Contract drift: services deploy incompatible API changes | Medium | High | Consumer-driven contract tests (Pact) as CI gate | maintainability |
| R11 | Plaintext passwords exposed during migration | HIGH | Critical | Priority 0: hash all passwords before any extraction; truncate column | security |
| R12 | JWT token theft enables cross-service access | Medium | High | Short-lived tokens (15 min), refresh rotation, token binding to client cert | security |
| R13 | Cross-region data leakage during migration | Medium | Critical | Strangler fig with explicit region tagging; no cross-region DB links; NetworkPolicy from day 1 | security |
| R14 | Log aggregation exposes PII | HIGH | Medium | PII redaction filters; separate audit log with encryption | security |
| R15 | Inter-service latency exceeds budget due to serialization | Medium | High | gRPC (protobuf) not REST (JSON); binary encoding 3-10x smaller | performance |
| R16 | APAC streaming latency exceeds 100ms | High | Medium | Regional Quote Service + Kafka in APAC; accept 120ms p95 or negotiate SLA | performance |
| R17 | Database connection exhaustion with many service instances | Medium | High | PgBouncer per database; connection limits in pool config | performance |
| R18 | Istio control plane compromise | Low | Critical | Hardening guide; separate namespace; RBAC for Istio CRDs | security |

---

## 17. Implementation Sequencing Summary

| Phase | Weeks | Service | Risk | Key Gate | Effort |
|-------|-------|---------|------|----------|--------|
| 0 | 1–4 | Infrastructure + Security Foundation | Low | 72h soak test; Vault + Keycloak deployed | 4 engineers, 4 weeks |
| 1 | 5–10 | Quote Service + Streaming | Low | Shadow mode 0 divergence 1 week; cache hit >95% | 3 engineers, 6 weeks |
| 2 | 11–16 | Account Service + GDPR | Medium | GDPR audit passes; login error <0.1% | 4 engineers, 6 weeks |
| 3 | 17–22 | Portfolio Service + CQRS | Medium | Holdings reconciliation 0 discrepancies; p99 <30ms | 3 engineers, 6 weeks |
| 4 | 23–32 | Order Service (Saga) + Settlement | HIGH | Saga >99.9% at 100% traffic 2 weeks; 5K orders/s | 5 engineers, 10 weeks |
| 5 | 33–38 | Market Data Finalization | Medium | Multi-region <100ms; 5 settlement batches | 2 engineers, 6 weeks |
| 6 | 39–44 | Decommission Monolith | Low | Full DR drill; 4 weeks at 100% zero rollbacks | 2 engineers, 6 weeks |

**Total: 44 weeks (~11 months)**

Each phase has an explicit go/no-go gate reviewed by the reliability engineering team. No phase proceeds until the prior phase's gate is satisfied. Rollback playbooks are tested (dry-run) before each phase begins.

---

## 18. Performance Testing Strategy [Source: performance]

### 18.1 Post-Migration Performance Gates

| Metric | Baseline (Monolith) | Target (Microservices) | Regression Threshold |
|--------|--------------------|-----------------------|---------------------|
| `getQuote` p99 | ~5ms (JPA + DB) | <3ms (Redis cache hit) | Must improve or match |
| `buy` user-facing p99 | ~20ms (single txn) | <50ms (saga sync) | Up to 2.5x acceptable |
| `getMarketSummary` p99 | ~10ms (singleton cache) | <15ms (Redis) | Up to 1.5x acceptable |
| Quote streaming (same region) | ~50ms (WebSocket) | <15ms (Kafka + WS) | Must improve |
| Quote streaming (cross-region) | N/A | <100ms (EU), <120ms (APAC) | New SLA |
| Order throughput | ~2000 orders/s | >5000 orders/s | Must improve |

### 18.2 Test Types

1. **Smoke** (per PR): 100 users, 5 min, no regressions >20%
2. **Load** (weekly): 5,000 users, 30 min, all percentiles
3. **Stress** (per phase): Ramp to 20,000, find breaking point
4. **Soak** (per phase): 5,000 users, 4 hours, monitor leaks
5. **Chaos** (per phase): Pod failures, network partitions, Kafka failures — verify circuit breakers, no data loss
6. **Cross-region latency**: Dedicated streaming latency measurement

---

## 19. Testing Strategy [Source: maintainability]

### 19.1 Testing Pyramid Per Service

```
                    ╱╲
                   ╱  ╲        E2E Tests (5%)
                  ╱────╲       Cross-service flows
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

### 19.2 Consumer-Driven Contract Tests

For each service-to-service dependency, the consumer writes a Pact contract. The provider's CI pipeline verifies all consumer contracts before deployment. This ensures API changes never break consumers.

### 19.3 Shared Libraries [Source: maintainability]

- **`daytrader-common-types`**: Shared DTOs/events (versioned independently)
- **`daytrader-observability`**: OpenTelemetry setup, structured logging, health check bases
- **`daytrader-test-support`**: Contract test bases, fixtures, embedded Kafka/DB utilities

**Anti-pattern**: Do NOT create shared `daytrader-domain` library — recreates monolith coupling.

---

## 20. GDPR Compliance Checklist [Source: security]

| GDPR Article | Requirement | Implementation |
|--------------|-------------|----------------|
| Art. 5(1)(f) | Integrity and confidentiality | mTLS, encryption at rest (AES-256), Vault secret management |
| Art. 17 | Right to erasure | Erasure Registry with choreographed deletion |
| Art. 25 | Data protection by design | Regional databases, per-service data isolation, PII minimization |
| Art. 30 | Records of processing | Immutable Audit Log Service |
| Art. 32 | Security of processing | mTLS, JWT auth, NetworkPolicy, container hardening, WAF |
| Art. 33 | Breach notification | Security monitoring, incident response runbook |
| Art. 44-49 | Cross-border transfers | Regional DB enforcement, no cross-region PII replication |

---

## 21. Key Architectural Decisions Summary

1. **Reliability**: Every phase independently reversible via Istio traffic shifting (<5s). Shadow validation before any traffic cut. Monolith stays operational until all services proven over weeks.
2. **Performance**: gRPC over REST for inter-service calls. Multi-layer caching (Caffeine + Redis) for Quote Service. CQRS for Portfolio reads. Snowflake IDs replace KEYGENEJB.
3. **Security**: OAuth2/OIDC via Keycloak replaces BASIC auth + plaintext passwords. Istio STRICT mTLS. HashiCorp Vault with dynamic credentials. Immutable audit log with hash chain.
4. **Maintainability**: Hexagonal architecture per service. Consumer-driven contract tests as CI gate. Breaking the God Interface into bounded contexts. ArchUnit coupling detection.
5. **GDPR**: Regional database instances per PII service. Erasure Registry tracks deletion across all services. Crypto-shredding for settlement files.
6. **COBOL**: Anti-Corruption Layer pattern. Encrypted file exchange (AES-256-GCM + HMAC). CronJob with retry and validation.
7. **Streaming**: Kafka with MirrorMaker 2 for <100ms cross-region. Regional Streaming Gateways with WebSocket.
8. **Zero-downtime**: Strangler fig with feature flags, canary deployments, and per-phase go/no-go gates.
9. **Financial consistency**: Saga with compensation + reconciliation jobs + settlement audit = no trade lost or duplicated.
