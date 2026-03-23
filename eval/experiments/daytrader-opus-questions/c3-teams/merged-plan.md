# Merged Plan

## DayTrader 7 Monolith-to-Microservices Migration — Comprehensive Plan

---

## 1. Executive Summary

This plan addresses the complete migration of Apache DayTrader 7 from a monolithic Java EE 7 application (deployed on WebSphere Liberty) to a Kubernetes-based microservices architecture. It synthesizes four specialized perspectives — maintainability, performance, reliability, and security — into a single actionable plan.

The current monolith has significant architectural constraints: a single God Interface (`TradeServices` with 25 methods), tightly coupled JPA entities with EAGER cross-domain fetches, plaintext password storage, hardcoded database credentials, a single relational database serving all entities, and JMS-based messaging limited to a single region. The migration addresses all of these while introducing proper security controls, fault tolerance, performance optimization, and clean architectural boundaries.

**Key migration principles:**
1. **Strangler Fig pattern** — incremental extraction with zero-downtime cutover via Istio traffic management
2. **Database-per-service** — break the shared persistence unit into independently owned datastores
3. **Saga-based transactions** — replace single-JTA transactions spanning 4 entity types with choreography-based sagas and compensating transactions
4. **Security-first** — replace plaintext passwords, implement OAuth2/OIDC, mTLS, and GDPR compliance from day one
5. **Performance preservation** — gRPC for synchronous inter-service calls, multi-layer caching, CQRS for complex read paths

**Total estimated timeline: 44 weeks (~11 months)** across 7 phases with explicit go/no-go reliability gates.

---

## 2. Current Architecture Analysis

### 2.1 Entity Relationship Map (from JPA Annotations) [Source: maintainability]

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

**Critical coupling**: `OrderDataBean` and `HoldingDataBean` both have `@ManyToOne(fetch = FetchType.EAGER)` on `QuoteDataBean`, meaning any query for orders or holdings always joins to the quotes table — a hard coupling that must be broken during decomposition. [Source: maintainability]

### 2.2 Business Logic Coupling Anti-Patterns [Source: maintainability]

| Anti-Pattern | Location | Impact on Decomposition |
|---|---|---|
| God Interface | `TradeServices` (25 methods, 6 entity types) | Must be split into domain-specific interfaces |
| Shared EntityManager | `TradeSLSBBean` — single PersistenceContext for all 5 entities | Must be split into per-service databases |
| EAGER fetch across domains | `OrderDataBean.quote` and `HoldingDataBean.quote` | Requires replacing FK joins with ID references + API calls |
| Static mutable state | `TradeConfig` — global config as static fields | Must become externalized configuration per service |
| Circular dependency | `TradeSLSBBean.completeOrder()` creates `new TradeAction()` | Must be broken with events or callbacks |
| `TradeAction.buy()` side-effect | After buy/sell, calls `updateQuotePriceVolume()` | Must become an async event |

### 2.3 Single Points of Failure [Source: reliability]

| Component | Failure Impact | Current Mitigation |
|-----------|---------------|-------------------|
| **Single relational database** | Total system outage — all entities share one persistence unit (`jdbc/TradeDataSource`) | None; JPA shared-cache-mode is `NONE`, no read replicas |
| **JMS TradeBrokerQueue** | Async order processing stops; orders queued but never completed | MDB (`DTBroker3MDB`) checks `getJMSRedelivered()` and discards redelivered messages — failed orders silently dropped |
| **JMS TradeStreamerTopic** | Quote price change notifications lost; WebSocket clients see stale data | `MarketSummaryWebSocket` falls back to scheduled polling every 2 seconds |
| **MarketSummarySingleton** | Market summary data goes stale (updated every 20s via `@Schedule`) | Read/write locks prevent corruption but singleton failure means no updates |
| **KeySequenceDirect / TableGenerator** | ID generation blocked; all entity creation fails | KEYGENEJB table is a single-row lock bottleneck with allocation size 1000 |
| **Liberty application server** | Complete outage | No clustering in default configuration |

### 2.4 Current Security Posture [Source: security]

| Mechanism | Location | Vulnerability |
|-----------|----------|---------------|
| HTTP BASIC auth | `web.xml` line 304 | Credentials sent base64-encoded (not encrypted) per request |
| Application-level login | `TradeSLSBBean.login()` | Plaintext password comparison; passwords stored unencrypted in DB |
| Session identity | `TradeAppServlet.performTask()` reads `session.getAttribute("uidBean")` | Session fixation risk; no CSRF protection |
| Password in error logs | `AccountDataBean.login()` throws `EJBException` containing password | Password disclosure in logs |
| Password logged at trace level | `TradeSLSBBean.login()` line 556 | Credential leakage in trace logs |
| DB credentials | `server.xml` | Hardcoded plaintext: `password="db_password" user="db_username"` |

### 2.5 Current Transaction Boundaries [Source: reliability]

**`TradeSLSBBean.buy()` — Single REQUIRED Transaction:**
1. Look up `AccountProfileDataBean` → get `AccountDataBean`
2. Look up `QuoteDataBean` by symbol
3. Create new `OrderDataBean` (status: open)
4. Debit account balance (price x quantity + $24.95 fee)
5. If synchronous mode: call `completeOrder()` which creates `HoldingDataBean` and updates order status
6. If async mode: queue via JMS → `DTBroker3MDB.onMessage()` → `completeOrder()` in a new transaction

**Key Insight**: The buy/sell operations span 4 entity types (Account, Order, Quote, Holding) in a single transaction. In microservices, these become a distributed saga.

### 2.6 Performance-Critical Hot Paths [Source: performance]

**Hot Path 1: Quote Retrieval** — `entityManager.find(QuoteDataBean.class, symbol)` — simple PK lookup, but JPA L2 cache is **disabled** (`<shared-cache-mode>NONE</shared-cache-mode>`). Every `getQuote()` call hits the database.

**Hot Path 2: Order Processing** — A single buy involves 3 entity lookups, 1 persist, 1 balance update, and potentially a JMS publish — all in a single CMT `REQUIRED` transaction.

**Database Schema Performance**:
- `KEYGENEJB` is a contention bottleneck — the `@TableGenerator` with `allocationSize=1000` mitigates partially, but under high concurrency table-based ID generation serializes writes [Source: performance]
- `updateQuotePriceVolume` uses `SELECT ... FOR UPDATE` — row-level lock during price update [Source: performance]

---

## 3. Target Service Decomposition

### 3.1 Bounded Contexts and Service Definitions

| Service | Aggregate Root | Entities Owned | Source Code Origin | Scaling Profile | Data Classification |
|---------|---------------|----------------|-------------------|-----------------|-------------------|
| **Account Service** | `AccountDataBean` (with `AccountProfileDataBean` as value object) | `accountejb`, `accountprofileejb` | `TradeSLSBBean` (login, logout, register, getAccountData, updateAccountProfile) | Low-medium; login spikes | CONFIDENTIAL — EU PII |
| **Quote Service** | `QuoteDataBean` | `quoteejb` | `TradeSLSBBean` (getQuote, getAllQuotes, updateQuotePriceVolume, createQuote), `MarketSummarySingleton` | Very high read; cache-fronted | PUBLIC — no PII |
| **Order Service** | `OrderDataBean` | `orderejb` | `TradeSLSBBean` (buy, sell, completeOrder, cancelOrder, getOrders) | High; burst-capable | CONFIDENTIAL |
| **Portfolio Service** | `HoldingDataBean` | `holdingejb` | `TradeSLSBBean` (getHoldings, getHolding) | Medium read; writes from order completion | CONFIDENTIAL |
| **Market Data Service** | None (read-only aggregation) | None | `MarketSummarySingleton`, `MarketSummaryWebSocket` | High fan-out; WebSocket connections | PUBLIC |
| **Settlement Adapter** | None (Anti-Corruption Layer) | None | New component for COBOL integration | Batch; once-daily | CONFIDENTIAL |
| **API Gateway** | None | None | `TradeAppServlet` routing logic | All external traffic | TRANSIT |
| **Erasure Registry** | None | Erasure tracking metadata | New component for GDPR | Low; event-driven | METADATA |

### 3.2 Domain-Driven Rationale for Boundaries

**Why separate Quote Service first?** [Source: maintainability + performance]
- `QuoteDataBean` has no FK references *to* other tables (only *referenced by* orders and holdings)
- `publishQuotePriceChange()` already runs in `REQUIRES_NEW` — architecturally isolated
- Highest-frequency read operation, cache-friendly, natural cache key (symbol)
- Separation enables aggressive caching without invalidation complexity from account/order writes

**Why separate Order from Account?** [Source: performance]
- Order creation is the write-hot-path; account balance updates are a side effect
- Separation allows Order Service to scale independently under load spikes
- Account balance update can be done via async event (eventual consistency acceptable for display)

**Why Portfolio last among core services?** [Source: reliability]
- `HoldingDataBean` has `@ManyToOne` to both `AccountDataBean` and `QuoteDataBean`
- Both Account and Quote services must be stable before extracting Portfolio
- Portfolio depends on Order Service's `OrderCompleted` event to create/remove holdings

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

**Key dependency rules** to minimize coupling [Source: maintainability]:
1. Order Service calls Quote Service to get current price at order time (sync, gRPC)
2. Order Service calls Account Service to validate user and reserve/release balance (sync, gRPC)
3. Order Service emits `OrderCompleted` event → Portfolio Service creates/removes holdings (async, Kafka)
4. Quote Service emits `QuotePriceChanged` event → consumed by streaming infrastructure (async, Kafka)
5. Portfolio Service calls Quote Service for current valuation (sync, gRPC, cacheable)
6. Settlement Adapter reads from Order Service (batch, Kafka consumer)

---

## 4. Authentication and Authorization Architecture [Source: security]

### 4.1 Replace BASIC Auth with OAuth2/OIDC

**Phase 1 — Identity Provider Setup:**
- Deploy Keycloak as the Identity Service within the Kubernetes cluster
- Migrate user credentials from `accountprofileejb.PASSWD` (plaintext) to Keycloak with bcrypt hashing
- Issue JWT access tokens with claims: `sub` (userID), `region` (US-East/EU-West/APAC), `roles`

**Phase 2 — API Gateway as Security Enforcement Point:**
- API Gateway validates JWT tokens on every request
- Gateway terminates TLS externally and enforces authentication before routing
- Map current security roles (`grp1-5`, `AllAuthenticated`) to OIDC scopes/roles

**Phase 3 — JWT Propagation Between Services:**
```
Client --> [TLS] --> API Gateway (validate JWT) --> [mTLS] --> Account Service
                                                --> [mTLS] --> Order Service
                                                --> [mTLS] --> Quote Service
```

- JWT tokens propagated in `Authorization: Bearer <token>` header for all inter-service calls
- Services extract `userID` from JWT `sub` claim instead of `session.getAttribute("uidBean")`
- Short-lived tokens (15 min), refresh token rotation, token binding to client certificate

### 4.2 Service-to-Service Authentication (mTLS via Istio) [Source: security]

- **Istio PeerAuthentication** policy: `STRICT` mTLS for all service-to-service communication
- Each service gets a unique SPIFFE identity: `spiffe://daytrader.io/ns/trading/sa/<service-name>`
- **Deny-by-default AuthorizationPolicy** — no service can communicate with another unless explicitly permitted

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

**Allowed communication paths:**
- Order Service → Quote Service (read quotes for pricing)
- Order Service → Account Service (debit/credit balances)
- Order Service → Portfolio Service (create/remove holdings)
- Order Service → Settlement Adapter (end-of-day batch)
- Portfolio Service → Quote Service (current prices for valuation)
- Settlement Adapter → Order Service (mark orders as settled)

### 4.3 Current Vulnerability Remediation [Source: security]

| Current Issue | Remediation | Migration Phase |
|---------------|-------------|-----------------|
| Plaintext passwords in DB | Bcrypt hashing via Keycloak; drop `PASSWD` column | Phase 0 |
| Password in error messages (`AccountDataBean.login()`) | Remove; authentication handled by Keycloak | Phase 0 |
| Password in trace logs (`TradeSLSBBean.login()` line 556) | Remove; no passwords flow through services | Phase 0 |
| Session fixation (`TradeAppServlet`) | Stateless JWT tokens; no server-side sessions | Phase 1 |
| No CSRF protection | API Gateway adds CSRF tokens for browser clients | Phase 1 |
| Hardcoded DB credentials (`server.xml`) | Kubernetes Secrets + HashiCorp Vault | Phase 0 |

---

## 5. Secret Management [Source: security]

### 5.1 HashiCorp Vault Architecture

- Vault deployed in HA mode within Kubernetes (dedicated namespace `vault-system`)
- Kubernetes authentication method: each service's ServiceAccount authenticates to Vault
- **Dynamic secrets** for databases: Vault generates short-lived PostgreSQL credentials per service

**Secret Categories and Policies:**

| Secret Type | Vault Path | Authorized Services | Rotation |
|-------------|-----------|-------------------|----------|
| Account DB credentials | `database/creds/account-service` | Account Service only | Dynamic (1-hour TTL) |
| Order DB credentials | `database/creds/order-service` | Order Service only | Dynamic (1-hour TTL) |
| Portfolio DB credentials | `database/creds/portfolio-service` | Portfolio Service only | Dynamic (1-hour TTL) |
| Quote DB credentials | `database/creds/quote-service` | Quote Service only | Dynamic (1-hour TTL) |
| OIDC client secrets | `secret/data/oidc/<service>` | Each service, own secret | 90 days |
| Settlement encryption key | `transit/keys/settlement` | Settlement Adapter only | Quarterly |
| Kafka SASL credentials | `secret/data/kafka/<service>` | Each service | 30 days |

**Injection Method**: Vault Agent Sidecar — secrets mounted as files in `emptyDir` volumes, never in environment variables (prevents exposure via `/proc`).

---

## 6. Inter-Service Communication Strategy [Source: performance]

### 6.1 Communication Pattern Decision Matrix

| Interaction | Current (Monolith) | Proposed Pattern | Justification |
|-------------|-------------------|-----------------|---------------|
| `getQuote(symbol)` | JPA PK lookup | **gRPC unary** (service-to-service) / **Redis cache** (API gateway) | Sub-millisecond requirement; gRPC binary protocol ~10x less overhead than REST JSON |
| `buy(userID, symbol, quantity)` | Single JPA transaction | **Choreography-based saga** via Kafka events | Cannot maintain distributed XA transaction; eventual consistency with compensation |
| `updateQuotePriceVolume()` | JPA update + JMS topic publish | **Kafka topic** (`quote-price-changes`) | Natural event; replaces JMS `TradeStreamerTopic`; enables multi-region replication |
| `getMarketSummary()` | Singleton EJB with scheduled refresh | **Dedicated service** polling Quote Service + in-memory aggregation | Decouples compute from data ownership |
| `completeOrder()` | JMS Queue → MDB | **Kafka consumer group** | Replaces `TradeBrokerQueue`; partitioned by orderID for ordering guarantees |
| `getHoldings(userID)` | JPA criteria query | **gRPC unary** (Portfolio Service) | Read path; moderate frequency |

### 6.2 Why gRPC Over REST [Source: performance]

For all synchronous inter-service communication:
- Protobuf encoding is 3-10x smaller than JSON
- HTTP/2 multiplexing eliminates head-of-line blocking
- ~50% less latency than JSON/REST for small payloads
- Native streaming support for market data

**Exception**: External client-facing APIs remain REST/JSON via the API Gateway (browser compatibility). WebSocket remains for client-facing streaming (browsers cannot use gRPC natively).

### 6.3 Kafka Topic Design [Source: performance]

```
Topic: quote-price-changes
  Partitions: 100 (aligned with "top 100 quotes" for market summary)
  Partition key: symbol
  Retention: 1 hour (streaming data, not audit log)
  Replication factor: 3 (within region)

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
  Partition key: service
  Retention: infinite
  Replication factor: 3
```

---

## 7. Contract-First API Design [Source: maintainability]

### 7.1 Principles

Each service exposes an OpenAPI 3.0 specification as the single source of truth. Contracts are:
- **Versioned** via URL path (`/api/v1/...`) with semantic versioning
- **Backward compatible** — new fields are always additive; removed fields are deprecated first
- **Consumer-driven contract tested** using Pact

### 7.2 Service API Specifications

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
GET    /api/v1/orders/{orderID}            # getOrder() — used by settlement adapter
```

#### Portfolio Service API
```yaml
GET    /api/v1/portfolios/{userID}/holdings          # getHoldings()
GET    /api/v1/portfolios/{userID}/holdings/{id}     # getHolding()
GET    /api/v1/portfolios/{userID}/valuation          # computed via Quote Service
```

### 7.3 Async Event Contracts [Source: maintainability]

Events replace the monolith's JMS messages and in-process method calls:

| Event | Producer | Consumer(s) | Replaces |
|---|---|---|---|
| `OrderCompleted` | Order Service | Portfolio Service, Settlement Adapter | `TradeSLSBBean.completeOrder()` calling `createHolding()`/`remove(holding)` |
| `QuotePriceChanged` | Quote Service | Streaming infrastructure, Market Summary cache | `TradeSLSBBean.publishQuotePriceChange()` via JMS Topic |
| `UserErasureRequested` | Account Service | Order, Portfolio, Settlement | New — GDPR requirement |
| `OrderSubmitted` | Order Service | Order Service (async processor) | `TradeSLSBBean.queueOrder()` via JMS Queue |

Events are published via Apache Kafka with Avro schemas registered in a Schema Registry for backward-compatible evolution.

---

## 8. Data Consistency — Saga Patterns

### 8.1 The Buy Order Saga [Source: reliability + performance]

The current monolith executes `buy()` in a single ACID transaction across Account, Order, Quote, and Holding tables. In microservices, this becomes an orchestrated saga:

**Performance-optimized flow** [Source: performance]:
```
Client → API Gateway → Order Service
  [1] Order Service: validate request, call Quote Service (gRPC, ~2ms) to get current price
  [2] Order Service: call Account Service (gRPC, ~2ms) to reserve balance
  [3] Order Service: persist order as "open" in local DB (~3ms)
  [4] Order Service: publish OrderCreated event to Kafka (~1ms async)
  → User sees order confirmation in ~7ms (synchronous path)

Account Service (consumer):
  [5] Confirm debit, publish BalanceUpdated event (~5ms)

Portfolio Service (consumer):
  [6] Create holding, publish HoldingCreated event (~5ms)

Quote Service (consumer):
  [7] Update price/volume, publish QuotePriceChanged event (~3ms)
  [8] Stream to regional Kafka topics for WebSocket fan-out
```

**Compensating transactions** [Source: reliability]:
```
Step 2 fails (insufficient funds):
  → Publish FundsReservationFailed
  → Order Service: Cancel order (status: CANCELLED)

Step 6 fails (holding creation):
  → Account Service: Release reserved funds
  → Order Service: Cancel order

Any step fails:
  → All preceding steps are compensated in reverse order
```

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

### 8.2 The Sell Order Saga [Source: reliability]

```
Step 1: Order Service → Create sell order (status: PENDING)
Step 2: Portfolio Service → Validate and lock holding (mark as PENDING_SELL)
        ✗ Holding not found → Cancel order [compensating tx]
Step 3: Quote Service → Update volume
Step 4: Portfolio Service → Remove holding
Step 5: Account Service → Credit balance (quantity × price - fee)
Step 6: Order Service → Complete order (status: COMPLETED)
```

### 8.3 Idempotency [Source: reliability]

Every service operation must be idempotent to handle retries safely:
- **Order creation**: Idempotency key = `{userId}:{symbol}:{quantity}:{clientTimestamp}` stored in Redis with 5-minute TTL
- **Fund reservation**: Idempotency key = `{sagaId}:{step}` — re-reserving with same saga ID is a no-op
- **Holding creation**: Idempotency key = `{orderId}` — same order cannot create duplicate holdings

### 8.4 Eventual Consistency Windows [Source: reliability]

| Data | Consistency Window | User Impact |
|------|-------------------|-------------|
| Account balance after trade | 2-5 seconds | Balance may show pre-trade amount briefly |
| Portfolio after buy | 2-5 seconds | New holding may not appear immediately |
| Quote volume after trade | <1 second | Negligible; volume is approximate anyway |
| Market summary | 20 seconds (same as current `@Schedule` interval) | No degradation from current behavior |

---

## 9. Code Organization — Hexagonal Architecture [Source: maintainability]

### 9.1 Standard Service Template

Each microservice follows a consistent internal structure to maximize maintainability:

```
{service-name}/
├── src/main/java/com/daytrader/{service}/
│   ├── domain/                          # Pure business logic, no framework deps
│   │   ├── model/                       # Entities and value objects
│   │   │   └── {AggregateRoot}.java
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
│   │   │   ├── rest/                    # REST controllers (external) + gRPC (internal)
│   │   │   └── messaging/              # Kafka consumers
│   │   └── outbound/
│   │       ├── persistence/             # JPA repositories
│   │       │   ├── OrderJpaRepository.java
│   │       │   └── OrderEntity.java     # JPA entity (separate from domain model)
│   │       ├── messaging/              # Kafka producers
│   │       └── client/                 # gRPC clients to other services
│   └── config/                          # Spring/Quarkus configuration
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
├── helm/                                # Kubernetes deployment
└── pom.xml
```

### 9.2 Mapping Monolith Classes to Microservice Locations [Source: maintainability]

| Monolith Class | Target Service | Target Location | Transformation Required |
|---|---|---|---|
| `AccountDataBean` | Account Service | `domain/model/Account.java` + `adapter/outbound/persistence/AccountEntity.java` | Split domain model from persistence model |
| `AccountProfileDataBean` | Account Service | `domain/model/AccountProfile.java` (value object) | Stays within Account aggregate |
| `QuoteDataBean` | Quote Service | `domain/model/Quote.java` | Remove cross-service FK references |
| `OrderDataBean` | Order Service | `domain/model/Order.java` | Replace `AccountDataBean` and `QuoteDataBean` refs with `String userID` and `String symbol` |
| `HoldingDataBean` | Portfolio Service | `domain/model/Holding.java` | Replace `AccountDataBean` with `userID`; replace `QuoteDataBean` with `symbol` |
| `TradeSLSBBean` (728 lines) | **Split across 4 services** | Domain services in each | Extract methods per bounded context |
| `TradeDirect` | **Eliminated** | — | Each service gets its own data access layer |
| `TradeAction` | API Gateway / each service | Thin REST controllers | No longer a God class |
| `DTBroker3MDB` | Order Service | `adapter/inbound/messaging/OrderEventConsumer.java` | JMS → Kafka consumer |
| `DTStreamer3MDB` | Quote Service | `adapter/inbound/messaging/QuotePriceEventConsumer.java` | JMS → Kafka consumer |
| `MarketSummarySingleton` | Market Data Service | `domain/service/MarketSummaryService.java` | Periodic computation as materialized view from Kafka stream |

### 9.3 Shared Libraries Strategy [Source: maintainability]

Extract as versioned Maven artifacts:
- **`daytrader-common-types`**: Shared DTOs/events used in API contracts (e.g., `OrderCompletedEvent`, `QuotePriceDTO`). Versioned independently.
- **`daytrader-observability`**: OpenTelemetry instrumentation setup, structured logging configuration, health check base classes.
- **`daytrader-test-support`**: Contract test base classes, test fixtures, embedded Kafka/DB utilities.

**Anti-pattern to avoid**: Do NOT create a shared `daytrader-domain` library — this recreates the monolith's `TradeServices` coupling.

---

## 10. Database-per-Service Strategy

### 10.1 Database Decomposition [Source: maintainability + performance]

| Service | Database | Technology | Rationale |
|---------|----------|-----------|-----------|
| Account Service | `account_db` | PostgreSQL (EU-West primary; regional instances for data residency) | ACID for balance updates; regional for GDPR |
| Quote Service | `quote_db` | PostgreSQL + Redis (read-through cache) | Read-heavy; Redis provides sub-ms reads |
| Order Service | `order_db` | PostgreSQL | Write-heavy, transactional, ACID for order state machine |
| Portfolio Service | `portfolio_db` | PostgreSQL | Moderate load; read replicas for portfolio views |
| Market Data Service | None (stateless) | Redis | Computed from Quote Service data; cached |

### 10.2 Breaking Cross-Service Foreign Keys [Source: maintainability]

The monolith's `orderejb` table has FKs to `accountejb`, `quoteejb`, and `holdingejb`. In the decomposed system:

```sql
-- Order Service's order table (NO cross-service FKs)
CREATE TABLE orders (
    order_id     BIGINT PRIMARY KEY,   -- Snowflake ID (replaces KEYGENEJB)
    order_type   VARCHAR(10) NOT NULL,
    order_status VARCHAR(20) NOT NULL,
    open_date    TIMESTAMP NOT NULL,
    completion_date TIMESTAMP,
    quantity     DOUBLE PRECISION NOT NULL,
    price        DECIMAL(10,2),
    order_fee    DECIMAL(10,2),
    user_id      VARCHAR(250) NOT NULL,   -- was: FK to accountejb
    symbol       VARCHAR(250) NOT NULL,   -- was: FK to quoteejb
    holding_id   BIGINT,                  -- was: FK to holdingejb; now just an ID
    created_at   TIMESTAMP DEFAULT NOW(),
    updated_at   TIMESTAMP DEFAULT NOW()
);
```

**Replace KEYGENEJB with Snowflake IDs** [Source: performance] — eliminates the table-based ID generation contention bottleneck. Each service generates IDs locally with no DB round-trip.

**Replace `SELECT ... FOR UPDATE` on quotes** [Source: performance] — use optimistic locking (`@Version` column) or CAS-style update; last-writer-wins is acceptable for quote prices.

### 10.3 CQRS for Portfolio Views [Source: performance]

The portfolio view requires holdings + current quote prices + account balance. In the monolith, this is assembled via JPA relationship traversal which creates an **N+1 query pattern** — fetching each holding triggers a separate query for its quote price via the EAGER `@ManyToOne` fetch. With 100 holdings, this means 101 database queries for a single portfolio view.

**CQRS approach**: Kafka Streams application joins `holding-events` with `quote-price-changes` topics using KTable-KTable foreign-key join on `symbol`. Result materialized to Redis hash: `portfolio:{userID}` → `{holdingID: {symbol, quantity, purchasePrice, currentPrice, gain}}`.

This eliminates the expensive cross-domain joins and serves portfolio views in <5ms from Redis.

### 10.4 Quote Service Multi-Layer Caching [Source: performance]

| Layer | Technology | TTL | Scope | Invalidation |
|-------|-----------|-----|-------|-------------|
| L1: In-process | Caffeine (JVM local) | 500ms | Per pod | Time-based expiry |
| L2: Distributed | Redis Cluster | 5s | Per region | Write-through on `updateQuotePriceVolume` |
| L3: Database | PostgreSQL with connection pool | N/A | Source of truth | N/A |

**Cache hit rate**: 10,000 symbols x ~200 bytes = ~2MB total quote data. Fits entirely in Redis and JVM heap. With 500ms L1 TTL at 1000 req/s per pod: >99% hit rate.

**Effective latency**: L1 hit = <0.1ms, L2 hit (Redis) = ~0.5ms, L3 miss (PostgreSQL) = ~2ms.

### 10.5 Database Schema Migration [Source: maintainability]

Schema migrations use Flyway with **expand/contract pattern**:
- **Expand**: New columns added first (e.g., `user_id VARCHAR` denormalized into `orderejb`)
- **Migrate**: Backfill data, update application code
- **Contract**: Old columns removed only after all code is migrated

### 10.6 Database Transition Strategy (Per-Service Extraction) [Source: reliability]

Each service extraction follows a three-phase database transition:

**Phase A — Shared Database**: New microservice reads/writes the same tables as the monolith. Simple but couples deployment. Used during initial shadow mode validation.

**Phase B — CDC (Change Data Capture)**: Use Debezium on the monolith's database to stream changes to the new service's database. The new service owns writes; the monolith gets a read-only sync. A **reconciliation job runs every 5 minutes** comparing row counts and checksums between source and target databases. Drift triggers an alert and automatic rollback to Phase A.

**Phase C — Full Ownership**: Monolith no longer accesses the extracted tables. CDC connector is removed. The microservice is the sole owner of its data.

**Time-box**: Each service's dual-write phase (Phase B) is limited to a maximum of 4 weeks. If reconciliation shows persistent drift, the extraction is paused and root cause investigated before proceeding.

---

## 11. GDPR Compliance Architecture [Source: security]

### 11.1 Data Residency Enforcement

**Regional Database Instances:**
- Account Service: 3 regional PostgreSQL instances (US-East, EU-West, APAC)
- Order Service: 3 regional instances
- Portfolio Service: 3 regional instances
- Quote Service: 1 global instance (no PII, replicated globally for low latency)

**Routing Enforcement:**
1. API Gateway extracts `region` from JWT and routes to correct regional cluster
2. Istio `VirtualService` rules direct traffic based on `X-User-Region` header
3. **Hard enforcement**: Regional database credentials only available in corresponding regional cluster
4. **Network policies** prevent EU database pods from being accessible outside EU-West cluster
5. Database-level: PostgreSQL `pg_hba.conf` restricts connections to regional VPC IP ranges

### 11.2 Right to Erasure Implementation [Source: security]

```
1. User requests erasure via Account Service API
2. Account Service publishes "UserErasureRequested" event to Kafka (durable)
3. Each service processes:
   - Account Service: Delete profile, account, credentials from Keycloak
   - Order Service: Anonymize orders (replace userId with irreversible hash)
   - Portfolio Service: Delete all holdings for userID
   - Settlement Adapter: Crypto-shred (destroy per-user encryption key)
4. Each service publishes "UserErasureCompleted" event
5. Erasure Registry aggregates confirmations (72-hour timeout)
6. Audit log records erasure request and completion (metadata only, no PII)
```

**Erasure Registry Service** [Source: security]:
- Tracks all erasure requests with status per downstream service
- Provides admin dashboard for DPO (Data Protection Officer)
- Retains proof of erasure (metadata only) for regulatory audits
- Implements retry logic with dead-letter queue
- Every service registers its PII data catalog: `{service, table, userID_column, pii_columns[], retention_policy}`
- Automated weekly scan validates no orphaned PII exists

**Kafka reliability for erasure**: The `user-erasure-events` Kafka topic has a retention period of **30 days** — far exceeding GDPR's "without undue delay" guideline. This ensures that if a service is down during an erasure request, the event persists in Kafka until the service recovers and processes it. Erasure events use `replication.factor: 3` and `min.insync.replicas: 2` for durability.

### 11.3 Regulatory Retention vs. Right to Erasure [Source: security]

Trading records may be subject to MiFID II (5-year retention). Resolution:
- **Anonymization over deletion** for orders within retention period
- **Crypto-shredding** for settlement files: encrypt with per-user key; on erasure, destroy the key
- **Audit log**: Erasure request itself is retained (without PII) to prove compliance

### 11.4 Data Minimization [Source: security]

- **Order Service**: After settlement is confirmed, anonymize `user_id` in settled orders — replace with irreversible hash. Retain order data for regulatory compliance but sever the link to the user identity.
- **Quote Service**: Already contains no PII — no changes needed.
- **Structured logging**: All services use PII redaction filters in the logging pipeline. `userID` is logged as `uid:***` in production logs. Full user identifiers are only written to the secure audit log (Section 15) which has separate access controls and encryption.
- **Log retention**: Production logs retained for 30 days. Audit logs retained for 7 years per regulatory requirements.

---

## 12. Failure Mode Analysis and Resilience [Source: reliability]

### 12.1 Per-Service Failure Modes

#### Quote Service Down
| Aspect | Detail |
|--------|--------|
| **Impact** | Users cannot view stock prices; buy/sell UI degraded |
| **Mitigation** | Redis cache with 30s TTL serves stale quotes. Circuit breaker in Order Service returns last-known price with "stale data" flag. |
| **Degraded mode** | Orders accepted with last-known price; settlement reconciles actual price at end-of-day |

#### Order Service Down
| Aspect | Detail |
|--------|--------|
| **Impact** | No new trades; existing orders in flight may be incomplete |
| **Mitigation** | Orders persisted to durable Kafka topic before processing. On recovery, replays uncommitted orders. Circuit breaker returns "service temporarily unavailable" within 500ms. |
| **Degraded mode** | Quote viewing, account management, portfolio viewing all continue normally |

#### Account Service Down
| Aspect | Detail |
|--------|--------|
| **Impact** | No login, registration, or profile updates; existing sessions continue (JWT-based) |
| **Mitigation** | JWT tokens allow continued operation for authenticated users. Order Service caches account balance with 60s TTL. |
| **Degraded mode** | Authenticated users can trade; new logins blocked |

#### Portfolio Service Down
| Aspect | Detail |
|--------|--------|
| **Impact** | Users cannot view holdings; sell validation degraded |
| **Mitigation** | Order Service holds local cache of active holding IDs per user. Sell orders accepted optimistically; validation deferred to completion. |
| **Degraded mode** | Buy orders unaffected; sell orders accepted but completion delayed |

### 12.2 Cascading Failure Prevention [Source: reliability]

**Scenario: Quote Service overloaded → Order Service backlog → Account Service timeout**

Prevention chain:
1. **Bulkhead**: Order Service uses separate thread pool for Quote calls (max 20 threads)
2. **Circuit breaker**: Trips after 5 failures in 10s; falls back to cached price
3. **Timeout**: Quote calls timeout at 500ms
4. **Retry**: 1 retry with 100ms backoff, then fallback
5. **Kafka persistence**: Order written to Kafka BEFORE any cross-service call

### 12.3 Circuit Breakers, Retries, Timeouts, and Bulkheads [Source: reliability]

**Istio-Level Resilience:**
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
        h2UpgradePolicy: UPGRADE  # Force HTTP/2 for gRPC [Source: performance]
        http1MaxPendingRequests: 100
        http2MaxRequests: 200
        maxRequestsPerConnection: 100
        maxRetries: 3
    outlierDetection:
      consecutive5xxErrors: 5
      interval: 10s
      baseEjectionTime: 30s
      maxEjectionPercent: 50
    loadBalancer:
      simple: LEAST_REQUEST  # Better for latency-sensitive services [Source: performance]
```

**Order Service — No automatic retries for write operations** [Source: performance]:
```yaml
apiVersion: networking.istio.io/v1beta1
kind: VirtualService
metadata:
  name: order-service
spec:
  hosts:
  - order-service
  http:
  - route:
    - destination:
        host: order-service
    timeout: 5s
    retries:
      attempts: 0  # CRITICAL: Do NOT retry buy/sell (non-idempotent writes)
```

**Safety rule**: Buy and sell operations are non-idempotent at the Istio level. Retries are handled exclusively by the saga orchestrator with idempotency keys, not by the service mesh.

**Application-Level Resilience (Resilience4j):** [Source: reliability]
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

### 12.4 Timeout Budget [Source: reliability]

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

## 13. Real-Time Market Data Streaming Architecture

### 13.1 Multi-Region Streaming [Source: performance + reliability]

```
Quote Service (US-East) → Kafka (quote-price-changes, partitioned by symbol)
                               │
              ┌────────────────┼────────────────┐
              ▼                ▼                 ▼
         US-East          EU-West             APAC
    Kafka MirrorMaker  Kafka MirrorMaker  Kafka MirrorMaker
              │                │                 │
         Streaming        Streaming         Streaming
         Gateway          Gateway           Gateway
         (WebSocket)      (WebSocket)       (WebSocket)
              │                │                 │
         Clients          Clients           Clients
```

### 13.2 Latency Budget Breakdown [Source: performance]

**Total budget: <100ms from price change to client within a region**

| Segment | Technology | Target Latency |
|---------|-----------|---------------|
| Quote Service → Kafka | Kafka producer (acks=1, linger.ms=0) | 2-5ms |
| Kafka → Regional mirror | MirrorMaker 2 / Cluster Linking | 30-60ms |
| Regional Kafka → Streaming Gateway | Kafka consumer (fetch.min.bytes=1) | 1-5ms |
| Streaming Gateway → WebSocket client | WebSocket push | 1-3ms |
| **Total (same region)** | | **4-13ms** |
| **Total (cross-region, EU-West)** | | **34-73ms** |
| **Total (cross-region, APAC)** | | **~80-120ms** |

**APAC mitigation**: Deploy regional Quote Service instance applying price changes locally via last-writer-wins merge (safe for quote prices). [Source: performance]

### 13.3 Streaming Gateway Design [Source: performance]

Each gateway pod handles up to 10,000 WebSocket connections. With 3 pods per region = 30,000 concurrent streaming clients per region.

### 13.4 Failure Modes [Source: reliability]

| Failure | Mitigation |
|---------|------------|
| Regional Kafka down | Market Data Service switches to polling Quote Service directly (degraded to 2s refresh) |
| MirrorMaker lag > 100ms | Alert; auto-failover to direct cross-region Quote Service call via Istio locality-aware routing |
| WebSocket connection storm | Rate-limit reconnections; connection pooling with max 10,000 concurrent WebSockets per pod |

---

## 14. COBOL Settlement System Integration

### 14.1 Anti-Corruption Layer Design [Source: maintainability]

The Settlement Adapter is a standalone microservice encapsulating all knowledge of the COBOL file format, insulating the rest of the system from legacy concerns.

```
Order Service → Kafka topic: order.completed
  → Settlement Adapter Service
    ├── Accumulate orders until EOD batch window
    ├── Generate fixed-width file per COBOL spec
    ├── Validate format (mirrors COBOL parser) [Source: reliability]
    ├── Encrypt with AES-256-GCM (key from Vault) [Source: security]
    ├── Generate HMAC-SHA256 signature [Source: security]
    ├── Transfer via SFTP (Ed25519 host keys) [Source: security]
    ├── Monitor for response files
    └── Emit SettlementConfirmed events
```

### 14.2 Failure Modes [Source: reliability]

| Failure | Impact | Mitigation |
|---------|--------|------------|
| Adapter cannot reach Order Service | Settlement file not generated | Retry every 15 min for 2 hours. Fallback to read replica. Alert on-call. |
| File transfer fails | COBOL system has no trades | Retry with exponential backoff (5min, 15min, 30min). Fallback to secondary path (SFTP → MQ). |
| COBOL rejects file (format error) | Trades unsettled | Validation step before transfer; hold file and alert on validation failure. |
| COBOL partially processes | Inconsistent state | Per-record unique ID in response file; resubmit failed records in next batch. |
| Duplicate file delivery | Double settlement | File naming includes date + sequence number; COBOL rejects duplicate filenames. |

### 14.3 Security Controls [Source: security]

- **Encryption at rest**: AES-256-GCM for all settlement files; keys managed by Vault
- **Encryption in transit**: SFTP with Ed25519 host keys; TLS 1.3 for adapter-to-Kafka
- **Integrity**: HMAC-SHA256 signature accompanies every data file
- **Access control**: Dedicated ServiceAccount with RBAC restricting Vault access to settlement keys only
- **File lifecycle**: Automated cleanup after 24 hours; monitoring alerts on files older than 48 hours
- **Crypto-shredding**: On GDPR erasure, destroy per-user encryption key [Source: security]

### 14.4 Kubernetes Implementation [Source: reliability]

Implemented as a **Kubernetes CronJob** (not long-running) to minimize resource usage:
- `concurrencyPolicy: Forbid` (prevent overlapping runs)
- `startingDeadlineSeconds: 3600` (skip if >1 hour late; alert instead)
- `backoffLimit: 3` (retry up to 3 times on failure)

### 14.5 Settlement Adapter Architecture [Source: reliability]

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

**Audit trail**: Every file generated, transferred, and response received is logged to an audit table with checksums. A **monthly reconciliation report** compares orders marked COMPLETED in the Order Service against orders marked SETTLED in the settlement system, flagging any discrepancies for manual review.

---

## 15. Audit Logging and Non-Repudiation [Source: security]

### 15.1 Immutable Audit Log Service

Dedicated microservice backed by append-only storage (e.g., Amazon QLDB or PostgreSQL with write-only role). Every trading operation produces an audit event:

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

**Non-repudiation controls:**
- SHA-256 fingerprint of the JWT used, binding action to authenticated identity
- OpenTelemetry trace ID links audit event to full distributed trace
- Audit events signed with service's private key (from Vault)
- Hash chain: each record includes hash of previous record (tamper detection)
- Kafka topic `audit-events` with infinite retention; consumers write to immutable store

**Retention**: 7 years for trading audit records (configurable per regulatory jurisdiction).

---

## 16. Attack Surface Analysis [Source: security]

| Attack Vector | Monolith Exposure | Microservice Exposure | Mitigation |
|---------------|-------------------|----------------------|------------|
| Network interception | Single process, no network calls | N service-to-service network calls | Istio mTLS (STRICT mode) |
| API endpoint proliferation | 1 servlet (`/app`) | N REST APIs across services | API Gateway with rate limiting, WAF |
| Container escape | N/A (bare metal/VM) | Container runtime vulnerabilities | Pod security standards (restricted), read-only root filesystem, non-root containers |
| Supply chain attacks | 1 EAR deployment | N container images | Image signing (cosign/Notary), vulnerability scanning in CI/CD, base image pinning |
| Secret sprawl | 1 `server.xml` with credentials | N services needing creds | HashiCorp Vault with Kubernetes auth |
| Service impersonation | N/A (in-process) | Rogue service could call other services | Istio AuthorizationPolicy (deny-by-default), SPIFFE identities |
| DNS poisoning | N/A (no service discovery) | Kubernetes DNS manipulation could redirect service calls | CoreDNS security hardening, Istio service entries for external services only |
| Data exfiltration via sidecar | N/A | Compromised Envoy sidecar could intercept all pod traffic | Istio security updates, sidecar injection policy, read-only sidecar filesystem |

**Attack surface reduction opportunities:**
- Quote Service exposed publicly with read-only access (reduces auth overhead for highest-traffic service)
- Settlement Adapter: no external API — only internal Kafka consumption; isolated namespace
- Per-service database: compromising one no longer exposes all entities

---

## 17. Observability Stack

### 17.1 Distributed Tracing (OpenTelemetry) [Source: reliability + performance]

All services instrumented with OpenTelemetry SDK. Key trace spans:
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

Trace sampling: 1% in production, 100% in staging. [Source: performance]

### 17.2 Key SLIs and SLOs [Source: reliability]

| SLI | Target SLO | Alerting Threshold |
|-----|-----------|-------------------|
| Quote Service availability | 99.95% | <99.9% over 5min window |
| Order success rate | 99.9% | <99.5% over 5min window |
| Order completion time (p99) | <5s | >8s |
| Saga compensation rate | <0.1% | >1% |
| Settlement file delivery success | 100% | Any failure |
| Cross-region quote latency (p99) | <100ms | >150ms |
| GDPR erasure completion | <72 hours | >48 hours (early warning) |

### 17.3 Health Checks [Source: reliability + maintainability]

Each service implements three health endpoints:
```
/health/live    — Process is running (Kubernetes liveness probe)
/health/ready   — Can accept traffic (DB connected, Kafka producer connected,
                  dependent service circuit breakers not all open)
/health/startup — Initial warmup complete (cache pre-warmed, connection pools initialized)
```

### 17.4 Security Monitoring [Source: security]

| Signal | Detection Method | Alert |
|--------|-----------------|-------|
| Brute-force login | >5 failed logins per userID per minute | Block IP, notify SOC |
| Unusual trading volume | >10x normal order rate per user | Flag for review |
| Cross-region data access attempt | User region vs. target cluster mismatch | Block + alert |
| mTLS failure | connection_security_policy != "mutual_tls" | Alert, investigate |
| Settlement file tampering | HMAC validation failure | Block processing, alert |
| Secret access anomaly | Unexpected Vault secret path access | Alert SOC |
| Container privilege escalation | Falco runtime detection | Kill pod, alert |

### 17.5 Key Dashboards [Source: performance]

- **Service Latency**: p50/p95/p99 per service per endpoint, with comparison to baseline
- **Kafka Health**: Consumer lag, partition throughput, replication lag
- **Cache Performance**: Redis hit rate, Caffeine hit rate, eviction rate
- **Saga Completion**: Success rate, compensation rate, mean completion time
- **Regional Streaming**: Per-region end-to-end latency heatmap
- **Resource Utilization**: CPU/memory per service, HPA scaling events

---

## 18. Independent Scaling Strategy [Source: performance]

### 18.1 Horizontal Pod Autoscaler Configuration

| Service | Scaling Metric | Min Replicas | Max Replicas | Target |
|---------|---------------|-------------|-------------|--------|
| Quote Service | CPU + custom: requests/sec | 3 | 20 | 60% CPU / 5000 rps |
| Order Service | CPU + Kafka consumer lag | 3 | 15 | 60% CPU / lag < 1000 |
| Account Service | CPU utilization | 2 | 8 | 70% CPU |
| Portfolio Service | CPU utilization | 2 | 8 | 70% CPU |
| Market Data Service | CPU utilization | 2 | 4 | 60% CPU |
| Streaming Gateway | WebSocket connections / memory | 3 | 12 | 8000 connections/pod |

### 18.2 Pod Resource Sizing [Source: performance]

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
```

### 18.3 Scaling Bottlenecks [Source: performance]

| Bottleneck | Limit | Mitigation |
|-----------|-------|-----------|
| Database connections | PostgreSQL default 100; with 20 pods = 2000 connections | **PgBouncer** connection pooler (transaction-mode pooling) |
| Kafka partition count | 50 partitions = max 50 consumer instances | Sufficient for projected load; increase if >50,000 orders/s |
| `KEYGENEJB` contention | Table-based ID serializes under high write load | **Snowflake IDs** (service-local, no DB contention) |
| `SELECT ... FOR UPDATE` on quotes | Row lock contention under high trade volume | **Optimistic locking** (`@Version`) or CAS-style update |
| WebSocket session memory | ~50KB per session x 10,000 = 500MB per pod | Enforce max sessions; scale horizontally |

---

## 19. Testing Strategy

### 19.1 Testing Pyramid Per Service [Source: maintainability]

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

### 19.2 Consumer-Driven Contract Tests [Source: maintainability]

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

The Quote Service's CI pipeline verifies it satisfies all consumer contracts before deployment. No service can deploy unless all consumer contracts pass.

### 19.3 Unit Testing Domain Logic [Source: maintainability]

The hexagonal architecture enables testing domain logic without any framework:

```java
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

### 19.4 Performance Testing Strategy [Source: performance]

| Test Type | Frequency | Users | Duration | Purpose |
|-----------|-----------|-------|----------|---------|
| Smoke test | Per PR/deploy | 100 | 5 min | Verify no regressions >20% |
| Load test | Weekly | 5,000 | 30 min | Measure all latency percentiles |
| Stress test | Per phase | Ramp to 20,000 | Until break | Find breaking point |
| Soak test | Per phase | 5,000 | 4 hours | Memory leaks, connection pool exhaustion |
| Chaos test | Per phase | 5,000 | 30 min | Pod failures, network partitions, Kafka failures |
| Cross-region latency | Per phase | N/A | Continuous | Quote streaming end-to-end latency |

**Post-Migration Performance Gates:**

| Metric | Target (Microservices) | Regression Threshold |
|--------|----------------------|---------------------|
| `getQuote` p99 | <3ms (Redis cache hit) | Must improve or match |
| `buy` user-facing p99 | <50ms (saga sync path) | Up to 2.5x acceptable |
| `getMarketSummary` p99 | <15ms (Redis) | Up to 1.5x acceptable |
| Quote streaming (same region) | <15ms | Must improve |
| Quote streaming (cross-region) | <100ms EU-West, <120ms APAC | New SLA |
| Order throughput | >5000 orders/s | Must improve |

---

## 20. Disaster Recovery [Source: reliability]

### 20.1 RPO/RTO Targets

| Service | RPO | RTO |
|---------|-----|-----|
| Account Service | 0 (synchronous replication) | 5 minutes |
| Order Service | 0 (Kafka + DB sync replication) | 5 minutes |
| Quote Service | 30 seconds (cache rebuild acceptable) | 2 minutes |
| Portfolio Service | 0 | 5 minutes |
| Market Data Service | 60 seconds | 2 minutes |
| Settlement Adapter | 1 hour (batch; files stored durably) | 30 minutes |

### 20.2 Backup Strategy

- **Databases**: Continuous WAL archiving (PostgreSQL) to object storage. Point-in-time recovery capability.
- **Kafka**: Topic data replicated across 3 brokers (replication factor 3). Cross-region via MirrorMaker 2.
- **Configuration**: All K8s manifests, Istio configs, and Helm charts in Git. Infrastructure as Code (Terraform/Pulumi).
- **Secrets**: Stored in HashiCorp Vault with automated backup.

### 20.3 DR Drill Schedule

- **Monthly**: Simulate single-service failure; verify circuit breakers, fallbacks, auto-recovery
- **Quarterly**: Simulate regional outage; verify cross-region failover for EU/GDPR compliance
- **Annually**: Full DR drill — rebuild from backups in new region; verify RTO

---

## 21. Zero-Downtime Migration Sequencing (Strangler Fig)

### Phase 0: Foundation (Weeks 1-4) — Low Risk

**Work:**
- Deploy Kubernetes cluster with Istio in all 3 regions
- Deploy HashiCorp Vault and Keycloak [Source: security]
- Migrate plaintext passwords to bcrypt hashes in Keycloak [Source: security — PRIORITY 0]
- Set up Kafka clusters (replacing Liberty JMS)
- Set up PostgreSQL instances per service
- Set up CI/CD pipelines with contract test gates [Source: maintainability]
- Create shared libraries (`daytrader-common-types`, `daytrader-observability`)
- Set up centralized audit logging infrastructure [Source: security]
- Establish container image scanning in CI/CD [Source: security]
- Deploy API Gateway with routes pointing 100% to monolith
- Enable Istio with `PERMISSIVE` mTLS [Source: security]

**Monolith impact**: Zero. All traffic still goes to the monolith.

**Rollback**: Revert DNS to point at original Liberty server. Zero risk — no code changes. [Source: reliability]

**Reliability gate**: Monolith on K8s must pass 72-hour soak test with production-equivalent load. Key metrics: p99 latency <= baseline + 10%, zero unplanned restarts. [Source: reliability]

---

### Phase 1: Extract Quote Service (Weeks 5-10) — Low Risk

**Rationale**: Lowest coupling, highest read volume, no cross-domain FKs. `publishQuotePriceChange()` already runs in `REQUIRES_NEW`.

**Steps:**
1. Create Quote Service with PostgreSQL + Redis + Caffeine caching [Source: performance]
2. Replicate `quoteejb` data via Debezium CDC [Source: reliability]
3. Implement `getQuote`, `getAllQuotes`, `getMarketSummary` endpoints
4. Replace `DTStreamer3MDB` JMS topic → Kafka `quote-price-changes` [Source: maintainability]
5. Deploy with Vault-managed database credentials [Source: security]
6. Verify Quote Service cannot access PII databases (network policy) [Source: security]
7. API Gateway routes `/quotes/**` and `/market/**` to new service
8. **Shadow mode**: Run both monolith and microservice, compare results [Source: reliability]
9. Canary: 10% → 50% → 100% traffic shift via Istio VirtualService

**Feature Flag:**
```
QUOTE_SERVICE_ENABLED
  OFF: TradeAction delegates to TradeSLSBBean (monolith path)
  SHADOW: Calls both, compares results, returns monolith result
  CANARY: Routes X% based on user hash
  ON: All traffic to microservice
```

**Rollback trigger**: Error rate > 1% OR p99 > 200ms OR data divergence in shadow mode. [Source: reliability]

**Rollback procedure**: Istio VirtualService set monolith weight to 100% (<5s). Feature flag OFF. [Source: reliability]

**Performance validation** [Source: performance]:
- `getQuote` p99 < 5ms (vs. monolith baseline)
- Redis cache hit rate > 95%
- Load test with existing JMeter scripts

---

### Phase 2: Deploy Market Data Streaming (Weeks 11-14) — Low Risk

**Steps:**
1. Deploy Kafka clusters in all 3 regions
2. Replace JMS `TradeStreamerTopic` with Kafka `quote-price-changes`
3. Deploy Streaming Gateway (replaces `MarketSummaryWebSocket`)
4. Deploy Market Data Service (replaces `MarketSummarySingleton`)
5. Route `updateQuotePriceVolume` writes to Quote Service

**Performance validation** [Source: performance]:
- End-to-end streaming latency: <100ms p99 for US-East and EU-West
- Kafka consumer lag < 100 messages under peak load

---

### Phase 3: Extract Account Service (Weeks 15-20) — Medium Risk

**Rationale**: Self-contained domain. Login/logout/register are self-contained.

**Steps:**
1. Create Account Service with regional PostgreSQL (EU-West primary for EU users) [Source: security]
2. Keycloak integration: all authentication routed through OIDC [Source: security]
3. API Gateway deployed with JWT validation on all requests [Source: security]
4. Implement GDPR erasure endpoint with Erasure Registry [Source: security]
5. Data residency enforcement: network policies prevent cross-region DB access [Source: security]
6. Remove plaintext password storage from legacy database [Source: security]
7. Dual-write during transition via outbox pattern [Source: reliability]

**GDPR constraint**: EU user data in EU data centers. Regional database instances with hard network enforcement. [Source: security]

**Rollback trigger**: Auth error rate > 0.5% OR GDPR audit failure OR saga failures > 5%. [Source: reliability]

**Rollback procedure**: Shift traffic via Istio; sync new accounts back to monolith DB via reconciliation script. [Source: reliability]

---

### Phase 4: Extract Portfolio Service (Weeks 21-26) — Medium Risk

**Rationale**: `HoldingDataBean` has `@ManyToOne` to both Account and Quote. Both must be stable first. [Source: reliability]

**Note on sequencing**: Portfolio is extracted before Order because (a) it has lower coupling risk — Portfolio only needs to consume OrderCompleted events which the monolith's existing JMS-based async pipeline already produces, and (b) having Portfolio Service operational before the Order Service extraction means the buy/sell saga can publish to a real Portfolio Service rather than needing a temporary adapter. During this phase, the monolith still handles all order processing and emits OrderCompleted events via JMS; these are bridged to Kafka for the new Portfolio Service via a JMS-to-Kafka connector deployed in Phase 2.

**Steps:**
1. Create Portfolio Service consuming `order.completed` Kafka topic
2. Implement CQRS read model with Kafka Streams [Source: performance]
3. Denormalize `user_id` into holdings table [Source: performance]
4. Migrate `holdingejb` data to Portfolio Service's PostgreSQL
5. Implement erasure handler: holdings deletion on user erasure event [Source: security]
6. Full distributed tracing operational across all services [Source: security]

**Performance validation**: Portfolio view p99 < 30ms; CQRS staleness < 2 seconds. [Source: performance]

---

### Phase 5: Extract Order Service (Weeks 27-36) — High Risk

**Rationale**: Highest coupling. `OrderDataBean` references Account, Quote, and Holding. Buy/sell saga spans all services. This is the highest-risk phase.

**Steps:**
1. Create Order Service with own PostgreSQL
2. **Replace KEYGENEJB with Snowflake IDs** [Source: performance]
3. Implement saga-based buy/sell with saga_state table [Source: reliability]
4. Replace JMS `TradeBrokerQueue` with Kafka `order-events` [Source: maintainability]
5. Implement audit logging for all buy/sell/cancel operations [Source: security]
6. Deploy Settlement Adapter with encrypted file exchange [Source: security]
7. Switch Istio mTLS to `STRICT` mode [Source: security]

**Canary strategy**: 1% → 5% → 10% → 25% → 50% → 100% over 48-hour increments with automated rollback at each step. [Source: reliability]

**Rollback trigger**: Saga failure rate > 2% OR order completion > 10s OR compensating transaction failures. [Source: reliability]

**Rollback procedure** [Source: reliability]:
1. Stop accepting new orders via Order Service (feature flag)
2. Drain in-flight sagas (max 30s timeout, then force-compensate)
3. Shift all traffic to monolith
4. Reconcile orders between microservice and monolith DB
5. Resume trading via monolith

**Performance validation** [Source: performance]:
- Buy/sell user-facing p99 < 50ms (synchronous portion)
- Order completion (saga) p99 < 200ms
- Throughput: sustain 5,000 orders/second
- No lost orders under chaos testing

---

### Phase 6: Market Data Service & Settlement Hardening (Weeks 37-40)

**Steps:**
- Network policy audit: verify deny-by-default across all namespaces [Source: security]
- Settlement adapter dual-run (monolith + adapter) for 4 weeks [Source: reliability]
- Secret rotation procedures tested and documented [Source: security]
- GDPR erasure end-to-end test with DPO sign-off [Source: security]
- Penetration test: Full microservices architecture (OWASP API Security Top 10) [Source: security]

---

### Phase 7: Decommission Monolith (Weeks 41-44) — Low Risk

**Do NOT decommission until** [Source: reliability]:
- All services running at 100% traffic for >= 4 weeks
- Zero rollbacks in the last 2 weeks
- Disaster recovery drill completed successfully
- Settlement adapter has processed >= 20 successful daily batches
- Full security assessment passed [Source: security]

**Rollback**: Keep monolith container image and database snapshot for 90 days post-decommission. Re-deployment playbook documented and tested. [Source: reliability]

**Final performance validation**: Full benchmark suite against decomposed system. [Source: performance]

---

## 22. Compliance Checklist [Source: security]

| GDPR Article | Requirement | Implementation |
|--------------|-------------|----------------|
| Art. 5(1)(f) | Integrity and confidentiality | mTLS, encryption at rest (AES-256), Vault secret management |
| Art. 17 | Right to erasure | Erasure Registry Service with choreographed deletion across all services |
| Art. 25 | Data protection by design | Regional databases, per-service data isolation, PII minimization |
| Art. 30 | Records of processing | Audit Log Service with immutable storage |
| Art. 32 | Security of processing | mTLS, JWT auth, network policies, container hardening, WAF |
| Art. 33 | Breach notification | Security monitoring, incident response runbook |
| Art. 44-49 | Cross-border transfers | Regional database enforcement, no cross-region PII replication |

---

## 23. Comprehensive Risk Register

| # | Risk | Likelihood | Impact | Mitigation | Source |
|---|------|-----------|--------|------------|--------|
| R1 | Saga failures during Order Service extraction cause financial inconsistency | Medium | Critical | Extensive saga testing; compensating transactions; reconciliation jobs; gradual canary | reliability |
| R2 | COBOL settlement adapter format mismatch | Medium | High | Format validator mirrors COBOL parser; test with historical files; dual-run for 4 weeks | reliability |
| R3 | Plaintext passwords exposed during migration | High | Critical | **Priority 0**: Hash all passwords before any service extraction; truncate plaintext column | security |
| R4 | JWT token theft enables cross-service access | Medium | High | Short-lived tokens (15 min), refresh rotation, token binding to client cert | security |
| R5 | GDPR erasure misses a service | Medium | High | Erasure Registry with service catalog; automated PII scan; DPO audit trail | security |
| R6 | Inter-service latency exceeds budget due to serialization | Medium | High | gRPC (protobuf) not REST (JSON); binary encoding 3-10x smaller | performance |
| R7 | APAC streaming latency exceeds 100ms | High | Medium | Regional Quote Service + Kafka in APAC; accept 120ms p95 SLA or negotiate | performance |
| R8 | `KEYGENEJB` contention during migration | High | Medium | Migrate to Snowflake IDs early; partition ID ranges during coexistence | performance |
| R9 | Distributed monolith: services tightly coupled via sync calls | High | Critical | Enforce async-first; sync only for queries; ArchUnit fitness functions to detect coupling | maintainability |
| R10 | Contract drift: incompatible API changes | Medium | High | Consumer-driven contract tests as CI gate | maintainability |
| R11 | Cross-region Kafka replication exceeds latency budget | Low | Medium | Fallback to direct API call; dedicated network links | reliability |
| R12 | Database connection exhaustion with many pods | Medium | High | PgBouncer per database; connection limits per service | performance |
| R13 | Cross-region data leakage during migration | Medium | Critical | Strangler fig with explicit region tagging; network policy enforcement from day 1 | security |
| R14 | Log aggregation exposes PII | High | Medium | PII redaction filters; separate audit log with encryption | security |
| R15 | Circuit breaker flapping under variable load | Medium | Medium | Tune sliding window per service; use slow-call-rate-threshold | reliability |

---

## 24. Comparison Table: Winner Per Dimension

| Dimension | Weight | Winner | Justification |
|-----------|--------|--------|---------------|
| **Architecture & Service Decomposition** | 3 | Maintainability | Most rigorous domain analysis (God Interface, EAGER fetch, bounded contexts, hexagonal architecture, class-to-service mapping). Performance adds gRPC and CQRS. Reliability adds SPOF analysis. All three COMPLEMENTARY. |
| **Security & Compliance** | 2 | Security | Only plan with comprehensive auth architecture (Keycloak, mTLS, SPIFFE), Vault integration, attack surface analysis, GDPR erasure registry, audit logging with hash chain. No contest. |
| **Performance & Scalability** | 2 | Performance | Only plan with multi-layer caching, gRPC justification, HPA sizing, CQRS, Snowflake IDs, PgBouncer, and performance testing strategy. Reliability adds timeout budgets. COMPLEMENTARY. |
| **Data Migration & Persistence** | 1 | Reliability + Maintainability | Reliability provides CDC with reconciliation, dual-write strategy, and database sync phases. Maintainability provides Flyway expand/contract and FK elimination. Security adds data residency. COMPLEMENTARY. |
| **Testing & Deployment** | 1 | Maintainability + Performance | Maintainability owns the testing pyramid, contract tests, and hexagonal testability. Performance owns performance testing (smoke/load/stress/soak/chaos). COMPLEMENTARY. |

---

## 25. Key Architectural Decisions Summary

1. **Break the `TradeServices` God Interface** into 4 domain-specific interfaces, each owned by one service [Source: maintainability]
2. **Eliminate EAGER cross-domain FK fetches** — replace with ID references and gRPC/API calls [Source: maintainability]
3. **gRPC over REST** for synchronous inter-service communication; REST for external APIs [Source: performance]
4. **Kafka over JMS** for all async messaging — enables multi-region replication, consumer groups, replay [Source: performance + maintainability]
5. **Multi-layer caching** (Caffeine L1 + Redis L2 + PostgreSQL L3) for Quote Service [Source: performance]
6. **Snowflake IDs** to replace KEYGENEJB table-based generation [Source: performance]
7. **CQRS for Portfolio** read model using Kafka Streams [Source: performance]
8. **Saga with balance reservation** for buy/sell — financial correctness without distributed XA [Source: reliability + performance]
9. **OAuth2/OIDC with Keycloak** replacing BASIC auth + plaintext passwords [Source: security]
10. **Istio STRICT mTLS** with deny-by-default AuthorizationPolicy [Source: security]
11. **HashiCorp Vault** with dynamic database credentials [Source: security]
12. **Immutable audit log** with hash chain for non-repudiation [Source: security]
13. **Hexagonal architecture** within each service — domain logic testable without frameworks [Source: maintainability]
14. **Consumer-driven contract tests** as CI gate to prevent coupling regression [Source: maintainability]
15. **Shadow mode validation** before any traffic cutover [Source: reliability]
16. **Every phase independently reversible** via Istio traffic shifting (<5s rollback) [Source: reliability]
17. **Regional database instances** with hard network enforcement for GDPR data residency [Source: security]
18. **Erasure Registry Service** for reliable cross-service GDPR deletion [Source: security]
19. **Crypto-shredding** for settlement files on GDPR erasure [Source: security]
20. **PgBouncer** connection pooling per database for horizontal scaling [Source: performance]
