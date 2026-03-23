# DayTrader 7 Migration Plan — Multi-Round Debate Synthesis

## Debate Comparison Table

| Dimension (Weight) | Winner | Justification |
|---|---|---|
| **Service Decomposition Quality** (0.25) | Maintainability | Most rigorous codebase analysis with exact JPA annotations, line numbers, and coupling anti-patterns. Hexagonal architecture template and class-to-service mapping provide actionable structure. Performance's gRPC and Market Summary separation adopted as complement. |
| **Data Migration Strategy** (0.20) | Performance + Maintainability (tie) | Performance contributes CQRS read model (Kafka Streams KTable join), multi-layer caching (Caffeine L1 + Redis L2), and Snowflake IDs. Maintainability contributes detailed FK breakage SQL and schema transformation. Reliability's CDC 3-phase approach and reconciliation adopted. |
| **Risk Mitigation and Rollback** (0.20) | Reliability | Comprehensive failure mode analysis per service, cascading failure scenarios, saga orchestration with concrete `saga_state` table, dual-layer circuit breakers (Istio + Resilience4j), per-service rollback thresholds, and shadow mode validation. Security's crypto-shredding and audit hash chain adopted. |
| **Deployment and Operations** (0.20) | Performance + Security (tie) | Performance provides exact pod sizing, HPA configs, and latency budgets. Security provides Vault integration, mTLS enforcement, container hardening, and Falco runtime monitoring. Reliability's SLI/SLO table and 3-tier health checks adopted. |
| **Feasibility and Sequencing** (0.15) | Reliability + Performance (tie) | Reliability's phase-gating and validation gates prevent premature progression. Performance's parallel development pattern compresses timeline. Consensus: ~38 weeks with parallel dev / sequential deploy. Security's Phase 0 foundation (Vault + Keycloak) is non-negotiable. |

---

## 1. Executive Summary

This plan migrates Apache DayTrader 7 from a monolithic Java EE 7 application to a Kubernetes-based microservices architecture. The migration addresses 5 constraints: real-time multi-region streaming (<100ms), GDPR compliance with data residency, COBOL legacy settlement integration, zero-downtime migration via strangler fig, and Kubernetes as the target platform.

The current monolith has critical architectural limitations: a God Interface (`TradeServices` — 25 methods spanning 6 entity types), EAGER cross-domain JPA fetches, single-transaction buy/sell operations spanning 4 entity types (`TradeSLSBBean.buy()` with `@TransactionAttribute(REQUIRED)`), plaintext password storage, hardcoded credentials, and a single shared database (`jdbc/TradeDataSource`). [Source: maintainability, security]

**Key decisions from debate synthesis:**
- 7 microservices with hexagonal architecture, gRPC internal / REST external dual-stack
- CDC-first data migration via Debezium with reconciliation checksums
- Saga orchestration with `saga_state` table for buy/sell operations
- Dual-layer circuit breakers (Istio + Resilience4j)
- HashiCorp Vault with dynamic credentials, OAuth2/OIDC via Keycloak
- Multi-layer GDPR enforcement (routing + network + credential isolation)
- ~38 weeks total with parallel development / sequential deployment

**Estimated team**: 14–16 engineers across 4 squads + shared platform/security resources.

---

## 2. Current Architecture Analysis

### 2.1 Entity Relationship Map [Source: maintainability]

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

**Critical coupling**: `OrderDataBean` and `HoldingDataBean` both have `@ManyToOne(fetch = FetchType.EAGER)` on `QuoteDataBean` — every query for orders or holdings joins to the quotes table. This EAGER cross-domain FK is the single most impactful coupling to break. [Source: maintainability]

### 2.2 Business Logic Coupling [Source: maintainability]

The `TradeServices` interface (25 methods) is the God Interface bundling all domain operations. `TradeSLSBBean` implements all logic in 728 lines with a single `PersistenceContext` for all 5 entities. `TradeAction` acts as a facade delegating to either `TradeSLSBBean` (EJB3 mode) or `TradeDirect` (JDBC mode).

| Anti-Pattern | Location | Impact on Decomposition |
|---|---|---|
| God Interface | `TradeServices` (25 methods, 6 entity types) | Must split into domain-specific interfaces |
| Shared EntityManager | `TradeSLSBBean` — single PersistenceContext for all 5 entities | Must split into per-service databases |
| EAGER fetch across domains | `OrderDataBean.quote` and `HoldingDataBean.quote` | Replace FK joins with ID references + API calls |
| Static mutable state | `TradeConfig` — global config as static fields | Externalize to per-service ConfigMaps |
| Circular dependency | `TradeSLSBBean.completeOrder()` creates `new TradeAction()` | Break with events or callbacks |
| `TradeAction.buy()` side-effect | After buy/sell, calls `updateQuotePriceVolume()` | Must become an async event |

### 2.3 Current Transaction Boundaries [Source: reliability]

**`TradeSLSBBean.buy()` — Single REQUIRED Transaction:**
1. Look up `AccountProfileDataBean` → get `AccountDataBean`
2. Look up `QuoteDataBean` by symbol
3. Create new `OrderDataBean` (status: open)
4. Debit account balance (price × quantity + $24.95 fee)
5. If synchronous mode: call `completeOrder()` which creates `HoldingDataBean` and updates order status
6. If async mode: queue via JMS → `DTBroker3MDB.onMessage()` → `completeOrder()` in a new transaction

**`publishQuotePriceChange()` — REQUIRES_NEW Transaction**: Intentionally separated from parent buy/sell so quote publishing doesn't rollback the trade. [Source: reliability]

### 2.4 Single Points of Failure [Source: reliability]

| Component | Failure Impact | Current Mitigation |
|---|---|---|
| Single relational database | Total system outage — all entities share `jdbc/TradeDataSource` | None; JPA shared-cache-mode is `NONE`, no read replicas |
| JMS TradeBrokerQueue | Async order processing stops; `DTBroker3MDB` checks `getJMSRedelivered()` and discards — failed orders silently dropped | MDB redelivery check |
| `KeySequenceDirect` / `TableGenerator` | ID generation blocked; all entity creation fails; KEYGENEJB table is single-row lock bottleneck with allocationSize=1000 | Batch allocation |
| Liberty application server | Complete outage | No clustering in default config |

### 2.5 Current Security Posture [Source: security]

| Mechanism | Location | Vulnerability |
|---|---|---|
| HTTP BASIC auth | `web.xml` line 304 | Credentials sent base64-encoded per request |
| Plaintext password comparison | `TradeSLSBBean.login()` — `profile.getPassword().equals(password)` | Unencrypted passwords in DB |
| Password in error logs | `AccountDataBean.login()` throws `EJBException` containing password | Credential disclosure |
| Password in trace logs | `TradeSLSBBean.login()` line 556: `Log.trace("...login(" + userID + "," + password + ")")` | Credential leakage |
| Hardcoded DB credentials | `server.xml` — `password="db_password" user="db_username"` | Secrets in source control |
| Session identity | `TradeAppServlet.performTask()` reads `session.getAttribute("uidBean")` | Session fixation risk; no CSRF |

### 2.6 Hot Path Analysis [Source: performance]

**Quote Retrieval** (`TradeSLSBBean.getQuote`):
- Simple `entityManager.find(QuoteDataBean.class, symbol)` — PK lookup
- JPA L2 shared cache is **disabled** (`<shared-cache-mode>NONE</shared-cache-mode>`)
- Every call hits the database; quote data: 8 fields, ~200 bytes

**`updateQuotePriceVolume`**:
- Uses `SELECT * FROM quoteejb q WHERE q.symbol=? FOR UPDATE` — row-level lock during price update
- Called on every buy/sell; publishes to JMS topic

**Market Summary** (`MarketSummarySingleton`):
- `@Schedule(second = "*/20")` — refreshes every 20 seconds
- Fetches ALL quotes ordered by change, computes TSIA index, top 5 gainers/losers
- `@Lock(LockType.READ)` for reads, `@Lock(LockType.WRITE)` for updates

**`KEYGENEJB` contention**: Table-based ID generation with `@TableGenerator(allocationSize=1000)` — bottleneck under high concurrency. [Source: performance]

---

## 3. Service Decomposition with Class-to-Service Mapping

### 3.1 Proposed Services (7 services + API Gateway)

| Service | Entities Owned | Source Code Origin | Scaling Profile | Data Classification |
|---|---|---|---|---|
| **Account Service** | `AccountDataBean`, `AccountProfileDataBean` | `TradeSLSBBean` (login, logout, register, getAccountData, updateAccountProfile), lines 500-606 | Low-medium; login spikes | CONFIDENTIAL — EU PII |
| **Quote Service** | `QuoteDataBean` | `TradeSLSBBean` (getQuote, getAllQuotes, updateQuotePriceVolume, createQuote), lines 403-468; `MarketSummarySingleton` | Very high read; cache-fronted | PUBLIC — no PII |
| **Order Service** | `OrderDataBean` | `TradeSLSBBean` (buy, sell, completeOrder, cancelOrder, getOrders), lines 124-400; `DTBroker3MDB`, `CompleteOrderThread` | High; burst-capable | CONFIDENTIAL |
| **Portfolio Service** | `HoldingDataBean` | `TradeSLSBBean` (getHoldings, getHolding), lines 471-497 | Medium read; writes from order completion | CONFIDENTIAL |
| **Market Data / Streaming Gateway** | None (aggregation + streaming) | `MarketSummaryWebSocket`, `DTStreamer3MDB` | High fan-out; WebSocket connections | PUBLIC |
| **Settlement Adapter** | None (file bridge) | New component for COBOL integration | Batch; K8s CronJob | CONFIDENTIAL |
| **API Gateway** | None | `TradeAppServlet` routing logic | All external traffic | TRANSIT |

### 3.2 Detailed Class-to-Service Mapping [Source: maintainability]

| Monolith Class | Target Service | Target Location | Transformation |
|---|---|---|---|
| `AccountDataBean` (JPA) | Account Service | `domain/model/Account.java` + `adapter/outbound/persistence/AccountEntity.java` | Split domain from persistence model |
| `AccountProfileDataBean` | Account Service | `domain/model/AccountProfile.java` (value object within Account aggregate) | Stays with Account |
| `QuoteDataBean` | Quote Service | `domain/model/Quote.java` | Remove cross-service FK references |
| `OrderDataBean` | Order Service | `domain/model/Order.java` | Replace `AccountDataBean account` and `QuoteDataBean quote` with `String userID` and `String symbol` |
| `HoldingDataBean` | Portfolio Service | `domain/model/Holding.java` | Replace `AccountDataBean account` with `String userID`; replace `QuoteDataBean quote` with `String symbol` |
| `TradeSLSBBean` (728 lines) | **Split across 4 services** | Domain services in each | Extract methods per bounded context |
| `TradeDirect` | **Eliminated** | — | Each service gets own data access layer |
| `TradeAction` | API Gateway / each service | Thin REST/gRPC controllers | No longer a God class |
| `TradeConfig` | Each service | `config/ServiceConfiguration.java` | Externalized to ConfigMaps |
| `DTBroker3MDB` | Order Service | `adapter/inbound/messaging/OrderEventConsumer.java` | JMS → Kafka consumer |
| `DTStreamer3MDB` | Market Data Service | `adapter/inbound/messaging/QuotePriceEventConsumer.java` | JMS → Kafka consumer |
| `MarketSummarySingleton` | Quote Service | `domain/service/MarketSummaryService.java` | Materialized view from Kafka stream |
| `MarketSummaryWebSocket` | Streaming Gateway | `adapter/inbound/websocket/MarketSummaryEndpoint.java` | WebSocket fed by Kafka |
| `TradeServletAction` | API Gateway | — | Replaced by gateway routing |

### 3.3 Service Internal Architecture (Hexagonal) [Source: maintainability]

Each microservice follows consistent hexagonal architecture:

```
{service-name}/
├── src/main/java/com/daytrader/{service}/
│   ├── domain/                          # Pure business logic, no framework deps
│   │   ├── model/                       # Entities and value objects
│   │   │   └── {AggregateRoot}.java
│   │   ├── event/                       # Domain events
│   │   ├── port/
│   │   │   ├── inbound/                 # Use cases / application services
│   │   │   └── outbound/               # Repository and external service interfaces
│   │   └── service/                     # Domain service implementations
│   ├── adapter/
│   │   ├── inbound/
│   │   │   ├── rest/                    # REST controllers (external API)
│   │   │   ├── grpc/                    # gRPC services (internal API)
│   │   │   └── messaging/              # Kafka consumers
│   │   └── outbound/
│   │       ├── persistence/             # JPA repositories
│   │       ├── messaging/              # Kafka producers
│   │       └── client/                 # gRPC/HTTP clients to other services
│   └── config/
├── src/main/resources/
│   ├── application.yaml
│   ├── db/migration/                    # Flyway migrations
│   └── api/
│       ├── {service}-api.yaml           # OpenAPI spec (external)
│       └── {service}.proto              # Protobuf (internal)
├── src/test/java/
│   ├── domain/                          # Unit tests (no framework, fast)
│   ├── adapter/                         # Integration tests
│   └── contract/                        # Consumer-driven contract tests
├── Dockerfile
└── helm/
```

### 3.4 Service Dependency Graph

```
                    ┌─────────────────┐
                    │   API Gateway    │
                    │  (REST external) │
                    └──┬──┬──┬──┬─────┘
                       │  │  │  │
              ┌────────┘  │  │  └────────┐
              ▼           ▼  ▼           ▼
        ┌──────────┐ ┌──────────┐ ┌──────────────┐
        │ Account  │ │  Quote   │ │  Portfolio   │
        │ Service  │ │  Service │ │   Service    │
        └──────────┘ └────┬─────┘ └──────┬───────┘
              ▲           │              │
              │      ┌────┴────┐    reads quote
         owns user   │ Market  │    prices for
         identity    │  Data / │    valuation
              │      │Streaming│         │
              │      │ Gateway │         │
              │      └─────────┘         │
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

**Dependency rules** (enforced by Istio AuthorizationPolicy, deny-by-default) [Source: security]:
- Order Service → Quote Service (gRPC: get price), Account Service (gRPC: reserve/debit balance), Portfolio Service (gRPC: create/remove holding)
- Portfolio Service → Quote Service (gRPC: current valuation, cacheable)
- Market Data Service → Quote Service (Kafka: quote-price-changes topic)
- Settlement Adapter → Order Service (Kafka: completed-orders topic)
- API Gateway → All services (REST: external routing)

### 3.5 API Specifications [Source: maintainability]

**Communication Protocol** (debate consensus): gRPC (protobuf) for internal service-to-service sync calls (~50% less latency than REST JSON); REST (OpenAPI 3.0) for external-facing API Gateway endpoints. Both specs maintained per service.

#### Account Service API
```yaml
# REST (external)
POST   /api/v1/accounts                    # register()
POST   /api/v1/accounts/login              # login → returns JWT via Keycloak
POST   /api/v1/accounts/{userID}/logout    # logout()
GET    /api/v1/accounts/{userID}           # getAccountData()
GET    /api/v1/accounts/{userID}/profile   # getAccountProfileData()
PUT    /api/v1/accounts/{userID}/profile   # updateAccountProfile()
PATCH  /api/v1/accounts/{userID}/balance   # debit/credit (internal gRPC preferred)
DELETE /api/v1/accounts/{userID}           # GDPR right to erasure
```

#### Quote Service API
```yaml
GET    /api/v1/quotes/{symbol}             # getQuote()
GET    /api/v1/quotes                      # getAllQuotes() — paginated
POST   /api/v1/quotes                      # createQuote()
PATCH  /api/v1/quotes/{symbol}/price       # updateQuotePriceVolume() — internal gRPC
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
GET    /api/v1/portfolios/{userID}/valuation          # CQRS read model
```

### 3.6 Async Event Contracts [Source: maintainability]

Events replace JMS messages and in-process method calls. Published via Apache Kafka with Avro schemas in Schema Registry:

| Event | Producer | Consumer(s) | Replaces |
|---|---|---|---|
| `OrderCreated` | Order Service | Saga Orchestrator | `TradeSLSBBean.buy()` single transaction |
| `OrderCompleted` | Order Service | Portfolio Service, Settlement Adapter | `completeOrder()` direct call |
| `QuotePriceChanged` | Quote Service | Streaming Gateway, Market Summary cache | `publishQuotePriceChange()` via JMS Topic |
| `UserErasureRequested` | Account Service | Order Service, Portfolio Service, Settlement Adapter | New — GDPR |
| `UserErasureCompleted` | Each service | Account Service (Erasure Registry module) | New — GDPR |
| `FundsReserved` / `FundsReservationFailed` | Account Service | Order Saga Orchestrator | New — saga step |
| `HoldingCreated` / `HoldingRemoved` | Portfolio Service | Order Saga Orchestrator, CQRS read model | New — saga step |

### 3.7 Shared Libraries Strategy [Source: maintainability]

Versioned Maven artifacts to avoid duplication without tight coupling:
- **`daytrader-common-types`**: Shared DTOs/events (e.g., `OrderCompletedEvent`, `QuotePriceDTO`), Protobuf definitions
- **`daytrader-observability`**: OpenTelemetry setup, structured logging, health check base classes
- **`daytrader-test-support`**: Contract test bases, test fixtures, embedded Kafka/DB utilities

**Anti-pattern to avoid**: Do NOT create a shared `daytrader-domain` library — this recreates the monolith's `TradeServices` coupling.

---

## 4. Data Partitioning Strategy with Consistency Model

### 4.1 Database-per-Service [Source: maintainability, performance]

| Service | Database | Technology | Tables | Consistency Model |
|---|---|---|---|---|
| Account Service | `account_db` | PostgreSQL (EU-West primary, regional instances) | `account`, `account_profile` | Strong consistency (ACID for balance) |
| Quote Service | `quote_db` | PostgreSQL + Redis (read-through cache) | `quote` | Eventual (500ms cache TTL acceptable) |
| Order Service | `order_db` | PostgreSQL | `orders`, `saga_state`, `key_gen` | Strong consistency (ACID for order state) |
| Portfolio Service | `portfolio_db` | PostgreSQL + Redis (CQRS read model) | `holding` | Eventual (2-5s for CQRS view update) |
| Market Data Service | None | Redis (in-memory) | — | Eventual (same as current 20s refresh) |

### 4.2 Breaking Cross-Service Foreign Keys [Source: maintainability]

The monolith's `orderejb` table has: `account_accountid INTEGER` → FK to `accountejb`, `quote_symbol VARCHAR` → FK to `quoteejb`, `holding_holdingid INTEGER` → FK to `holdingejb`.

In the decomposed system:
```sql
-- Order Service's order table (NO cross-service FKs)
CREATE TABLE orders (
    order_id     BIGINT PRIMARY KEY,      -- Snowflake ID (was: KEYGENEJB TableGenerator)
    order_type   VARCHAR(10) NOT NULL,     -- 'buy' or 'sell'
    order_status VARCHAR(20) NOT NULL,     -- 'open', 'processing', 'closed', 'cancelled', 'completed'
    open_date    TIMESTAMP NOT NULL,
    completion_date TIMESTAMP,
    quantity     DOUBLE PRECISION NOT NULL,
    price        DECIMAL(10,2),
    order_fee    DECIMAL(10,2),
    user_id      VARCHAR(250) NOT NULL,    -- was: FK to accountejb via account_accountid
    symbol       VARCHAR(250) NOT NULL,    -- was: FK to quoteejb via quote_symbol
    holding_id   BIGINT,                   -- was: FK to holdingejb; now just ID reference
    created_at   TIMESTAMP DEFAULT NOW(),
    updated_at   TIMESTAMP DEFAULT NOW()
);
```

Referential integrity across services enforced via:
1. **API validation**: Order Service validates `userID` exists by calling Account Service (gRPC) before creating an order
2. **Eventual consistency**: `UserErasureRequested` event triggers order anonymization
3. **Idempotency keys**: All cross-service writes use idempotency keys for safe retries [Source: reliability]

### 4.3 ID Generation: Snowflake IDs [Source: performance]

Replace `KEYGENEJB` table-based generation (contention bottleneck) with Snowflake IDs:
- **Format**: 64-bit integer = timestamp (41 bits) + service ID (10 bits) + sequence (13 bits)
- **COBOL compatibility**: int64 fits in COBOL `PIC 9(18)` field — no format change needed for settlement files
- **Advantages**: Service-local generation (no DB contention), monotonically increasing (B-tree friendly), globally unique
- **Migration**: During coexistence, monolith continues using KEYGENEJB with allocationSize=1000; new services use Snowflake IDs in a non-overlapping range (Snowflake IDs start above 2^53)

### 4.4 Quote Service Multi-Layer Caching [Source: performance]

| Layer | Technology | TTL | Scope | Invalidation |
|---|---|---|---|---|
| L1: In-process | Caffeine (JVM local) | 500ms | Per pod | Time-based expiry |
| L2: Distributed | Redis Cluster | 5s | Per region | Write-through on `updateQuotePriceVolume` |
| L3: Database | PostgreSQL | N/A | Source of truth | N/A |

**Cache hit rate estimation**: 10,000 symbols × ~200 bytes = ~2MB total. Fits entirely in Redis and JVM heap. With 500ms L1 TTL under 1000 req/s per pod: >99% hit rate. Effective latency: L1 hit = <0.1ms, L2 (Redis) = ~0.5ms, L3 (PostgreSQL) = ~2ms.

**Invalidation on price update**:
1. UPDATE PostgreSQL (source of truth)
2. PUT Redis (write-through, same region)
3. Publish `QuotePriceChanged` to Kafka (cross-region invalidation)
4. Regional Quote Service instances consume event and update their local Redis

### 4.5 CQRS for Portfolio Views [Source: performance]

The portfolio view is the most complex cross-domain query — it requires holdings, current quote prices, and account balance.

**Current monolith problem** [Source: performance]: `getHoldings()` uses `criteriaBuilder.equal(holdings.get("account").get("profile").get("userID"), ...)` — a query that joins Holding → Account → Profile. In microservices, this becomes an N+1 problem: fetch holdings, then for each holding call Quote Service for current price.

**Kafka Streams implementation**: KTable-KTable foreign-key join on `symbol` between `holding-events` and `quote-price-changes` topics. Result materialized to Redis hash: `portfolio:{userID}` → `{holdingID: {symbol, quantity, purchasePrice, currentPrice, gain}}`.

This eliminates the N+1 query pattern of fetching each holding's quote price individually.

### 4.6 Database Migration Strategy: CDC-First [Source: reliability, performance]

**3-Phase approach per service extraction:**

1. **Phase A — Shared database**: New service reads/writes the same tables. Simple but couples deployment. Used only as fallback.
2. **Phase B — CDC (Debezium)**: Debezium connector on monolith's database streams changes to new service's database. New service owns writes; monolith gets read-only sync.
3. **Phase C — Full ownership**: Monolith no longer accesses extracted tables. CDC connector removed.

**Reconciliation safeguard** [Source: reliability]: During Phase B, a reconciliation job runs every 5 minutes comparing row counts and checksums between source and target databases. Drift triggers alert.

**Pre-warm strategy** [Source: performance]: Before routing traffic, pre-warm Redis cache from monolith DB via CDC. Prevents cache miss storm at cutover.

**Schema migration pattern** [Source: maintainability]: All schema changes use Flyway with the expand/contract pattern for zero-downtime compatibility:
1. **Expand**: Add new columns/tables (e.g., `user_id VARCHAR` on `orders` table) — both old and new code work
2. **Migrate**: Backfill data, update code to use new columns
3. **Contract**: Remove old columns (e.g., drop `ACCOUNT_ACCOUNTID` FK) — only after all code is migrated

This ensures the monolith and microservice can coexist during each phase without schema conflicts.

### 4.7 GDPR Data Residency — Multi-Layer Enforcement [Source: security]

**Requirement**: EU user data must reside in EU data centers.

**Layer 1 — Routing** [Source: performance]:
- API Gateway extracts `region` from JWT token and sets `X-User-Region` header
- Istio VirtualService routes to regional service instance based on header

**Layer 2 — Network** [Source: security]:
- Kubernetes `NetworkPolicy` prevents EU database pods from being accessible outside EU-West cluster
- PostgreSQL `pg_hba.conf` restricts connections to IP ranges within regional VPC

**Layer 3 — Credential isolation** [Source: security]:
- Regional database credentials only available in corresponding regional cluster via Vault
- Even if routing fails, a misrouted request cannot access the wrong region's database

**Regional deployment per PII service**:
```
EU-West Region:
  ├── Account Service DB (EU users' PII)
  ├── Order Service DB (EU users' orders)
  └── Portfolio Service DB (EU users' holdings)

US-East / APAC Regions:
  ├── Account Service DB (non-EU users only)
  ├── Quote Service DB (replicated globally — no PII)
  └── Order/Portfolio DBs (non-EU users)
```

**Quote Service is region-agnostic** — quote data is not PII, replicated globally without GDPR constraints. This means the hottest read path has zero data residency overhead. [Source: performance]

---

## 5. Authentication and Authorization Architecture [Source: security]

### 5.1 Replace BASIC Auth with OAuth2/OIDC

**Phase 1 — Identity Provider Setup:**
- Deploy Keycloak as OIDC provider within Kubernetes cluster
- Migrate credentials from `accountprofileejb.PASSWD` (plaintext!) to Keycloak with bcrypt hashing
- Issue JWT access tokens with claims: `sub` (userID), `region` (US-East/EU-West/APAC), `roles`
- Short-lived tokens (15 min), refresh token rotation, token binding to client certificate [Source: security]

**Phase 2 — API Gateway as Security Enforcement Point:**
- API Gateway validates JWT tokens on every request
- Terminates TLS externally, enforces authentication before routing
- Maps current roles (`grp1-5`, `AllAuthenticated`) to OIDC scopes

**Phase 3 — JWT Propagation:**
```
Client → [TLS] → API Gateway (validate JWT) → [mTLS] → Services
```
- Services extract `userID` from JWT `sub` claim instead of `session.getAttribute("uidBean")`
- Quote Service accepts unauthenticated requests (public market data)

### 5.2 Service-to-Service Authentication (mTLS via Istio) [Source: security]

- **Istio PeerAuthentication**: `STRICT` mTLS for all service-to-service communication
- SPIFFE identities: `spiffe://daytrader.io/ns/trading/sa/<service-name>`
- **Deny-by-default AuthorizationPolicy**:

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

### 5.3 Current Vulnerability Remediation [Source: security]

| Current Issue | Remediation | Phase |
|---|---|---|
| Plaintext passwords in DB (`accountprofileejb.PASSWD`) | Bcrypt hashing via Keycloak; drop column | Phase 0 |
| Password in error messages (`AccountDataBean.login()` line 247) | Remove; auth handled by Keycloak | Phase 0 |
| Password in trace logs (`TradeSLSBBean.login()` line 556) | Remove; no passwords flow through services | Phase 0 |
| Session fixation (`TradeAppServlet`) | Stateless JWT tokens; no server-side sessions | Phase 1 |
| No CSRF protection | API Gateway adds CSRF for browsers; APIs use Bearer | Phase 1 |
| Hardcoded DB credentials (`server.xml`) | Kubernetes Secrets + HashiCorp Vault | Phase 0 |

### 5.4 Secret Management: HashiCorp Vault [Source: security]

Vault deployed in HA mode within Kubernetes (dedicated `vault-system` namespace). Kubernetes authentication method per service.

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

**Injection**: Vault Agent Sidecar — secrets mounted as files in `emptyDir` volumes, never in environment variables (prevents exposure via `/proc`).

---

## 6. GDPR Compliance Architecture [Source: security]

### 6.1 Data Ownership for GDPR

```
User Data Element         Owning Service      Also Present In        Erasure Required
─────────────────────     ─────────────────   ─────────────────────  ────────────────
userID                    Account Service     All services (as ref)  Yes - cascade
password (hashed)         Account Service     None                   Yes
fullName, address, email  Account Service     None                   Yes
creditCard                Account Service     None                   Yes
accountID, balance        Account Service     Order, Portfolio       Yes - cascade
orders (history)          Order Service       Settlement Adapter     Yes*
holdings                  Portfolio Service    None                   Yes
quotes                    Quote Service       None                   No (not PII)

* Settlement files subject to regulatory retention (see 6.4)
```

### 6.2 Right to Erasure — Choreographed via Events [Source: security, reliability]

```
1. User requests erasure via Account Service API
2. Account Service publishes "UserErasureRequested" event to Kafka (durable, 30-day retention)
3. Each service processes:
   - Account Service: Delete/anonymize account + profile, delete from Keycloak
   - Order Service: Anonymize orders (userID → irreversible hash)
   - Portfolio Service: Delete all holdings
   - Settlement Adapter: Flag pending records; crypto-shred completed files
4. Each service publishes "UserErasureCompleted" event
5. Account Service (Erasure Registry module): Aggregates confirmations (72-hour timeout)
   → If any service doesn't confirm: alert DPO, retry, escalate
   → Once all confirmed: mark erasure as COMPLETED
```

**Erasure Registry** (module within Account Service):
- Tracks all requests with per-service status
- DPO admin dashboard
- Retains proof of erasure (metadata only, no PII)
- Automated weekly PII scan validates no orphaned data
- Schema per service: `{service, table, userID_column, pii_columns[], retention_policy}` [Source: security]

### 6.3 Data Minimization [Source: security]

- Order Service: After settlement, anonymize `user_id` — replace with irreversible hash
- Logs: Structured logging with PII redaction filters; `userID` logged as `uid:***` in production
- Full IDs only in secure audit log with encryption

### 6.4 Regulatory Retention vs. Right to Erasure [Source: security]

Trading records may require 5-year retention (MiFID II). Resolution:
- **Anonymization over deletion** for orders within retention period
- **Settlement files**: Encrypt with per-user key; upon erasure, destroy key (**crypto-shredding**)
- **Audit log**: Erasure request retained (without PII) as compliance proof
- Retention: 7 years for trading audit records (configurable per jurisdiction)

### 6.5 GDPR Compliance Checklist [Source: security]

| GDPR Article | Requirement | Implementation |
|---|---|---|
| Art. 5(1)(f) | Integrity and confidentiality | mTLS, AES-256 at rest, Vault |
| Art. 17 | Right to erasure | Erasure Registry + choreographed deletion |
| Art. 25 | Data protection by design | Regional DBs, per-service isolation, PII minimization |
| Art. 30 | Records of processing | Immutable Audit Log |
| Art. 32 | Security of processing | mTLS, JWT, network policies, container hardening, WAF |
| Art. 33 | Breach notification | Security monitoring, Falco, incident response runbook |
| Art. 44-49 | Cross-border transfers | Regional DB enforcement, no cross-region PII replication |

---

## 7. COBOL Settlement Adapter Design [Source: reliability, security]

### 7.1 Architecture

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

### 7.2 Secure File Exchange [Source: security]

```
1. Generate fixed-width file from completed-orders Kafka events
2. Encrypt with AES-256-GCM using key from Vault
3. Generate HMAC-SHA256 signature
4. Write encrypted file + signature to SFTP staging directory
5. COBOL system retrieves via SFTP (Ed25519 key-based auth)
6. COBOL system decrypts using shared key (rotated quarterly via Vault)
7. COBOL returns encrypted + signed result file
8. Adapter validates signature, decrypts, processes results
9. Files deleted after confirmed processing (crypto-shredded if erasure pending)
```

### 7.3 File Format Mapping [Source: maintainability]

```java
// SettlementFileWriter.java — Anti-Corruption Layer pattern
public class SettlementFileWriter {
    public String formatRecord(OrderCompletedEvent event) {
        return String.format("%-10s%-10s%-8s%015.2f%010.4f%-8s",
            event.getOrderId(),       // Snowflake ID fits in PIC 9(18)
            event.getSymbol(),
            event.getOrderType(),
            event.getPrice().doubleValue(),
            event.getQuantity(),
            formatDate(event.getCompletionDate())
        );
    }
}
```

### 7.4 Failure Modes [Source: reliability]

| Failure | Impact | Mitigation |
|---|---|---|
| Adapter cannot reach Order Service | Settlement file not generated | Retry every 15 min for 2 hours; fallback to read replica; alert on-call |
| File transfer fails | COBOL has no trades | Retry with exponential backoff (5min, 15min, 30min); fallback SFTP → MQ |
| COBOL rejects file (format error) | Trades unsettled | Pre-transfer validation mirrors COBOL parser; hold file and alert |
| COBOL partially processes | Inconsistent state | Per-record unique ID; response indicates per-record status; resubmit failures |
| COBOL down entirely | Full day unsettled | T+1 tolerance; queue file; two consecutive failures trigger P1 |
| Duplicate delivery | Double settlement | File naming: `{date}_{sequence}.dat`; COBOL rejects duplicate filenames |

### 7.5 Settlement Audit Trail [Source: reliability, security]

Every file exchange logged with timestamp, file hash, record count, and processing status. Monthly reconciliation report compares orders marked COMPLETED vs SETTLED. File lifecycle: automated cleanup after 24 hours; monitoring alerts on files >48 hours old.

---

## 8. Real-Time Streaming Architecture [Source: performance]

### 8.1 Multi-Region Architecture

```
Quote Service (US-East) → Kafka (quote-price-changes, partitioned by symbol)
                              │
              ┌───────────────┼───────────────┐
              ▼               ▼               ▼
           US-East         EU-West           APAC
         Kafka Cluster    Kafka Cluster    Kafka Cluster
         (local)          (MirrorMaker 2)  (MirrorMaker 2)
              │               │               │
              ▼               ▼               ▼
         Streaming        Streaming        Streaming
         Gateway          Gateway          Gateway
         (WebSocket)      (WebSocket)      (WebSocket)
              │               │               │
           Clients         Clients         Clients
```

### 8.2 Latency Budget (<100ms total) [Source: performance]

| Segment | Technology | Target Latency |
|---|---|---|
| Quote Service → Kafka | Producer (acks=1, linger.ms=0) | 2-5ms |
| Kafka → Regional mirror | MirrorMaker 2 / Cluster Linking | 30-60ms |
| Regional Kafka → Streaming Gateway | Consumer (fetch.min.bytes=1) | 1-5ms |
| Streaming Gateway → WebSocket | Push | 1-3ms |
| **Total (same region)** | | **4-13ms** |
| **Total (EU-West cross-region)** | | **34-73ms** ✓ |
| **Total (APAC cross-region)** | | **~80-120ms** ⚠ |

**APAC mitigation**: Deploy regional Quote Service write replicas; use Confluent Cluster Linking (lower latency than MirrorMaker); CRDT-style last-writer-wins merge safe for quote prices.

### 8.3 Kafka Topic Design [Source: performance]

```
Topic: quote-price-changes
  Partitions: 100 (aligned with top 100 quotes for market summary)
  Partition key: symbol
  Retention: 1 hour (streaming, not audit)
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
  Partition key: eventId
  Retention: infinite (immutable audit)
  Replication factor: 3
```

### 8.4 Streaming Gateway Pod Design [Source: performance]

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
          requests: { cpu: "500m", memory: "612Mi" }   # +100MB for Vault sidecar
          limits:   { cpu: "1000m", memory: "2.1Gi" }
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
        livenessProbe:
          httpGet:
            path: /health/live
            port: 8080
```

Each gateway pod handles 10,000 WebSocket connections. 3 pods/region = 30,000 concurrent clients/region.

### 8.5 Replacing MarketSummarySingleton [Source: maintainability, performance]

The `MarketSummarySingleton` (`@Schedule(second = "*/20")` querying all quotes) becomes a materialized view within Quote Service, computed from `quote-price-changes` Kafka stream. Alternative: Redis ZSET keyed by change value, updated by consuming quote change events — eliminates expensive full-table-scan query. [Source: performance]

---

## 9. Data Consistency Patterns

### 9.1 The Buy Order Saga — Orchestration Pattern [Source: reliability]

```
Step 1: Order Service → Create order (status: PENDING)
        → Saga Orchestrator records step in saga_state table

Step 2: Account Service → Reserve funds (balance -= amount, reservedBalance += amount)
        → Publish: FundsReserved event
        ✗ If insufficient funds → Publish: FundsReservationFailed
          → Order Service: Cancel order (status: CANCELLED) [compensating tx]

Step 3: Quote Service → Update volume
        → Publish: QuoteUpdated event
        ✗ If quote not found → Account Service: Release funds [compensating tx]
          → Order Service: Cancel order [compensating tx]

Step 4: Portfolio Service → Create holding
        → Publish: HoldingCreated event
        ✗ If fails → Compensate all previous steps

Step 5: Order Service → Complete order (status: COMPLETED)
        → Account Service: Convert reserved to actual debit
        → Publish: OrderCompleted event
```

**Saga State Table** [Source: reliability]:
```sql
CREATE TABLE saga_state (
    saga_id UUID PRIMARY KEY,
    order_id BIGINT NOT NULL,       -- Snowflake ID
    current_step VARCHAR(50),
    status VARCHAR(20),              -- STARTED, COMPENSATING, COMPLETED, FAILED
    created_at TIMESTAMP,
    updated_at TIMESTAMP,
    retry_count INTEGER DEFAULT 0,
    context JSONB                    -- serialized saga data
);
```

### 9.2 The Sell Order Saga [Source: reliability]

```
Step 1: Order Service → Create sell order (status: PENDING)
Step 2: Portfolio Service → Validate and lock holding (mark as PENDING_SELL)
        ✗ Holding not found → Cancel order [compensating tx]
Step 3: Quote Service → Update volume
Step 4: Portfolio Service → Remove holding
Step 5: Account Service → Credit balance (quantity × price - $24.95 fee)
Step 6: Order Service → Complete order (status: COMPLETED)
```

### 9.3 Saga Performance [Source: performance]

- Synchronous path (steps 1-2: validate + reserve): ~7ms via 2 gRPC calls + 1 DB write — **user-facing latency**
- Asynchronous path (steps 3-5: complete): ~50ms via Kafka — invisible to user
- **Trade-off**: Monolith debits atomically; microservices use reservation pattern. Financial correctness maintained via reservation + confirm/release.

### 9.4 Idempotency [Source: reliability]

| Operation | Idempotency Key | Storage | TTL |
|---|---|---|---|
| Order creation | `{userId}:{symbol}:{quantity}:{clientTimestamp}` | Redis | 5 minutes |
| Fund reservation | `{sagaId}:{step}` | Local DB | Saga lifetime |
| Holding creation | `{orderId}` | Local DB | Permanent |

### 9.5 Eventual Consistency Windows [Source: reliability]

| Data | Consistency Window | User Impact |
|---|---|---|
| Account balance after trade | 2-5 seconds | Balance may show pre-trade briefly |
| Portfolio after buy | 2-5 seconds | New holding may not appear immediately |
| Quote volume after trade | <1 second | Negligible |
| Market summary | 20 seconds (same as current `@Schedule`) | No degradation |

---

## 10. Migration Phases with Rollback Points

### Phase 0: Foundation (Weeks 1–5)

**Work streams (parallel)**:
1. **Infrastructure**: Deploy K8s cluster (3 regions) + Istio mesh (PERMISSIVE mTLS) + Kafka clusters
2. **Security foundation**: Deploy Vault (HA), Keycloak (user migration pipeline — bcrypt all plaintext passwords), centralized audit logging
3. **Platform**: CI/CD pipelines with contract test gates, shared libraries (`daytrader-common-types`, `daytrader-observability`), container image scanning
4. **COBOL prototype**: Settlement Adapter file format prototype; begin COBOL team integration testing
5. **Containerize monolith**: Deploy monolith as K8s workload; deploy API Gateway routing 100% to monolith

**Rollback**: Revert DNS to original Liberty server. Zero risk — no code changes.

**Reliability gate**: Monolith on K8s must pass **72-hour soak test** with production-equivalent load. Key metrics: p99 latency ≤ baseline + 10%, zero unplanned restarts. [Source: reliability]

**Security gate**: All plaintext passwords hashed in Keycloak; `PASSWD` column truncated. [Source: security]

---

### Phase 1: Extract Quote Service (Weeks 6–11)

**Why first**: Highest read volume, lowest coupling. `QuoteDataBean` has no JPA relationships to other entities (no `@OneToMany`/`@ManyToOne` back-references). `publishQuotePriceChange()` already runs in `REQUIRES_NEW` — architecturally isolated. [Source: reliability]

**Steps**:
1. Create Quote Service with PostgreSQL + Redis (Caffeine L1 + Redis L2 caching)
2. Implement endpoints: `getQuote`, `getAllQuotes`, `getMarketSummary`, `updateQuotePriceVolume`
3. CDC via Debezium: replicate `quoteejb` data to Quote Service DB
4. Deploy Market Summary as materialized view within Quote Service
5. API Gateway routes `/quotes/**` and `/market/**` to new service
6. Shadow mode: 1 week comparing monolith vs microservice responses
7. Canary: 5% → 25% → 50% → 100%

**Feature flag state machine** [Source: reliability]:
Each service extraction uses a feature flag to control routing:
```
Flag: QUOTE_SERVICE_ENABLED
  - OFF: TradeAction delegates to TradeSLSBBean (monolith path)
  - SHADOW: Calls both monolith and microservice, compares results, returns monolith result
  - CANARY: Routes X% to microservice based on Istio weight
  - ON: All traffic to microservice
```

**Istio VirtualService for canary** [Source: reliability]:
```yaml
apiVersion: networking.istio.io/v1beta1
kind: VirtualService
metadata:
  name: daytrader-routing
spec:
  hosts:
  - daytrader.example.com
  http:
  - match:
    - uri:
        prefix: /api/quotes
      headers:
        x-canary:
          exact: "true"
    route:
    - destination:
        host: quote-service
        port:
          number: 8080
      weight: 100
  - match:
    - uri:
        prefix: /api/quotes
    route:
    - destination:
        host: quote-service
        port:
          number: 8080
      weight: 10    # 10% canary
    - destination:
        host: monolith
        port:
          number: 9080
      weight: 90
  - route:
    - destination:
        host: monolith
        port:
          number: 9080
```

**Rollback trigger**: Error rate >1% OR p99 >200ms OR shadow data divergence detected [Source: reliability]

**Rollback procedure**: Istio VirtualService set monolith weight to 100% (<5s). Feature flag OFF. Monolith resumes from shared database. [Source: reliability]

**Performance validation** [Source: performance]:
- `getQuote` p99 < 5ms (target: <3ms with Redis hit)
- Redis cache hit rate > 95%
- Load test with existing JMeter scripts

---

### Phase 2: Extract Market Data Streaming (Weeks 10–14, overlapping dev with Phase 1 canary)

**Steps**:
1. Deploy Kafka `quote-price-changes` topic (100 partitions, keyed by symbol)
2. Replace JMS `TradeStreamerTopic` with Kafka producer in Quote Service
3. Deploy Streaming Gateway (3 pods/region, 10K WebSocket connections/pod)
4. Deploy MirrorMaker 2 for cross-region replication
5. Route WebSocket clients to Streaming Gateway

**Rollback**: Revert to monolith's `MarketSummaryWebSocket` + JMS topic

**Performance validation** [Source: performance]:
- End-to-end streaming latency: <15ms same-region, <100ms EU-West, <120ms APAC p95
- Kafka consumer lag < 100 messages under peak load

---

### Phase 3: Extract Account Service (Weeks 13–19, overlapping dev)

**Steps**:
1. Create Account Service with regional PostgreSQL (EU-West primary for EU users)
2. Integrate Keycloak: all authentication via OIDC
3. Deploy API Gateway JWT validation
4. Implement GDPR erasure endpoint + Erasure Registry module
5. Network policies: prevent cross-region DB access
6. Shadow mode: 1 week
7. Canary: 5% → 25% → 50% → 100%

**GDPR gate**: Data residency audit pass; Erasure Registry end-to-end test [Source: security]

**Rollback trigger**: Auth error rate >0.5% OR GDPR data residency audit failure OR saga failures >5% [Source: reliability]

**Rollback procedure**: Shift traffic to monolith via Istio. Sync new accounts back via reconciliation script. Dual-write via outbox pattern during transition. [Source: reliability]

---

### Phase 4: Extract Portfolio Service (Weeks 18–24, overlapping dev)

**Why before Order**: `HoldingDataBean` has `@ManyToOne` to both `AccountDataBean` and `QuoteDataBean`. Both Account and Quote must be stable first. Portfolio is simpler than Order and validates the cross-service event flow. [Source: reliability]

**Steps**:
1. Create Portfolio Service with PostgreSQL
2. Implement CQRS read model (Kafka Streams KTable join)
3. Denormalize `user_id` into holdings table
4. Consume `OrderCompleted` events from Kafka — **Note**: During Portfolio extraction, the Order Service has NOT been extracted yet. The monolith publishes OrderCompleted events to Kafka via a CDC-based bridge (Debezium connector on the monolith's `orderejb` table publishes order status changes). This bridge is set up as part of Phase 4 infrastructure work.
5. Canary: 5% → 25% → 50% → 100%

**Rollback**: Istio weight shift + feature flag. Holdings reconciled via CDC. [Source: reliability]

**Performance validation**: Portfolio view p99 < 30ms; CQRS staleness < 2 seconds [Source: performance]

---

### Phase 5: Extract Order Service (Weeks 23–33)

**Why last among core services**: Highest coupling. `OrderDataBean` references Account, Quote, and Holding. Buy/sell saga spans all services. Highest-risk phase. [Source: reliability]

**Steps**:
1. Create Order Service with PostgreSQL
2. Implement saga orchestrator with `saga_state` table
3. Replace `KEYGENEJB` with Snowflake ID generation
4. Replace `DTBroker3MDB` JMS queue with Kafka `order-events`
5. Deploy Settlement Adapter (goes live — COBOL integration tested since Phase 0)
6. Shadow mode: 2 weeks (mandatory for financial operations)
7. Canary: 1% (48h) → 5% (48h) → 10% (24h) → 25% (24h) → 50% (24h) → 100%

**Rollback trigger**: Saga failure rate >2% OR completion time >10s OR compensating transaction failures [Source: reliability]

**Rollback procedure** [Source: reliability]:
1. Stop accepting new orders via Order Service (feature flag)
2. Drain in-flight sagas (max 30s timeout, then force-compensate)
3. Shift all traffic to monolith
4. Reconcile: compare orders in microservice DB vs monolith DB
5. Resume trading via monolith

**Performance validation** [Source: performance]:
- Buy/sell user-facing p99 < 50ms (sync portion)
- Saga completion p99 < 200ms
- Throughput: sustain 5,000 orders/second
- No lost orders under chaos testing

**Security gate**: Istio mTLS switched to `STRICT` mode (all plaintext rejected). Full audit logging operational. [Source: security]

---

### Phase 6: Harden and Decommission Monolith (Weeks 34–38)

**Do NOT decommission until** [Source: reliability]:
- All services running at 100% traffic for ≥ 4 weeks
- Zero rollbacks in last 2 weeks
- DR drill completed successfully
- Settlement adapter: ≥ 20 successful daily batches
- Full penetration test passed (OWASP API Security Top 10) [Source: security]
- GDPR erasure end-to-end test with DPO sign-off [Source: security]

**Steps**:
1. Remove monolith from routing
2. Network policy audit: verify deny-by-default across all namespaces
3. Secret rotation procedures tested
4. Full benchmark suite against decomposed system
5. Archive monolith codebase

**Rollback**: Keep monolith container image and database snapshot for 90 days post-decommission. Re-deployment playbook documented and tested. [Source: reliability]

---

## 11. Kubernetes Deployment Specifications

### 11.1 Pod Sizing [Source: performance, adjusted for security overhead]

```yaml
# Quote Service — CPU-light, memory for cache + Vault sidecar
resources:
  requests: { cpu: "250m", memory: "612Mi" }    # 512Mi + 100Mi Vault sidecar
  limits:   { cpu: "1000m", memory: "1.1Gi" }

# Order Service — CPU for saga processing + Vault sidecar
resources:
  requests: { cpu: "500m", memory: "612Mi" }
  limits:   { cpu: "2000m", memory: "1.1Gi" }

# Account Service — moderate + Vault sidecar + Keycloak client overhead
resources:
  requests: { cpu: "300m", memory: "356Mi" }
  limits:   { cpu: "1000m", memory: "612Mi" }

# Portfolio Service — CQRS materialized view + Vault sidecar
resources:
  requests: { cpu: "250m", memory: "612Mi" }
  limits:   { cpu: "1000m", memory: "1.1Gi" }

# Streaming Gateway — WebSocket memory + Vault sidecar
resources:
  requests: { cpu: "500m", memory: "612Mi" }
  limits:   { cpu: "1000m", memory: "2.1Gi" }

# Settlement Adapter (CronJob) — minimal
resources:
  requests: { cpu: "250m", memory: "356Mi" }
  limits:   { cpu: "500m", memory: "512Mi" }
```

### 11.2 Horizontal Pod Autoscaler (HPA) [Source: performance]

| Service | Scaling Metric | Min Replicas | Max Replicas | Target | Scale-Up Trigger |
|---|---|---|---|---|---|
| Quote Service | CPU + custom: requests/sec | 3 | 20 | 60% CPU / 5000 rps | >70% CPU for 30s |
| Order Service | CPU + Kafka consumer lag + saga failure rate | 3 | 15 | 60% CPU / lag <1000 | Lag >5000 for 60s |
| Account Service | CPU | 2 | 8 | 70% CPU | >80% CPU for 60s |
| Portfolio Service | CPU | 2 | 8 | 70% CPU | >80% CPU for 60s |
| Streaming Gateway | WebSocket connections / memory | 3 | 12 | 8000 connections/pod | >9000 connections/pod |
| Market Summary | CPU | 2 | 4 | 60% CPU | Rarely scales |

### 11.3 Health Checks (3-Tier) [Source: reliability]

Each service implements:

```
/health/live    — Process is running (K8s liveness probe)
/health/ready   — Can accept traffic (K8s readiness probe)
                  - Database connection pool available
                  - Kafka producer connected
                  - Dependent service circuit breakers not all open
/health/startup — Initial warmup complete (K8s startup probe)
                  - Cache pre-warmed
                  - Connection pools initialized
                  - Vault secrets loaded (startup check, not readiness)
```

### 11.4 Container Hardening [Source: security]

- Pod Security Standards: `restricted` profile
- Read-only root filesystem
- Non-root containers (runAsNonRoot: true)
- No privilege escalation (allowPrivilegeEscalation: false)
- Image signing (cosign/Notary) + vulnerability scanning in CI/CD
- Base image pinning to specific SHA digests

### 11.5 Scaling Limits and Bottleneck Analysis [Source: performance]

| Bottleneck | Component | Limit | Mitigation |
|---|---|---|---|
| Database connections | All services | PostgreSQL default 100; with 20 pods = 2000 | PgBouncer (transaction-mode), max 50 per service DB |
| Kafka partitions | Order events topic | 50 partitions = max 50 consumers | Sufficient for projected load |
| `SELECT ... FOR UPDATE` on quotes | Quote Service | Row lock contention | Replace with optimistic locking (`@Version` column) |
| WebSocket sessions | Streaming Gateway | ~50KB × 10,000 = 500MB per pod | Enforce max; scale horizontally |
| `KEYGENEJB` coexistence | Order/Account/Portfolio | Table-based ID generation serializes under concurrent monolith + microservice writes | Migrate to Snowflake IDs early (Phase 5 step 3); partition ID ranges during coexistence |

---

## 12. Circuit Breakers, Retries, Timeouts, and Bulkheads

### 12.1 Dual-Layer Resilience (Debate Consensus)

**Istio layer** — network-level protection:
```yaml
# Quote Service DestinationRule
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

```yaml
# Order Service VirtualService — NO automatic retries for buy/sell (non-idempotent writes)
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
      attempts: 0  # Do NOT retry buy/sell operations — non-idempotent writes
```

**CRITICAL**: Non-idempotent financial write operations must never be automatically retried at the mesh level. [Source: performance]

**Application layer** — business-logic-aware (Resilience4j) [Source: reliability]:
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

### 12.2 Timeout Budget [Source: reliability]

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

### 12.3 Cascading Failure Prevention [Source: reliability]

**Scenario: Quote Service overloaded → Order Service backlog → Account Service timeout**

Prevention chain:
1. **Bulkhead**: Order Service uses separate thread pool for Quote calls (max 50 threads)
2. **Circuit breaker**: Trips after 50% failure rate in window of 20; falls back to cached price
3. **Timeout**: Quote calls timeout at 500ms
4. **Retry**: 1 retry with 200ms backoff, then fallback
5. **Kafka persistence**: Order written to Kafka BEFORE any cross-service call

---

## 13. Per-Service Failure Modes [Source: reliability]

### Quote Service Down
- **Impact**: Users cannot view stock prices; buy/sell UI degraded
- **Mitigation**: Redis cache with 5s TTL serves stale quotes. Circuit breaker in Order Service returns last-known price with "stale data" flag.
- **Degraded mode**: Orders accepted with last-known price; settlement reconciles at end-of-day

### Order Service Down
- **Impact**: No new trades; in-flight orders may be incomplete
- **Mitigation**: Orders persisted to Kafka before processing. On recovery, replay uncommitted. Idempotent processing prevents duplicates.
- **Degraded mode**: Quote viewing, account management, portfolio viewing continue normally

### Account Service Down
- **Impact**: No login/registration; existing JWT sessions continue
- **Mitigation**: JWT tokens allow continued operation. Order Service caches balance with 60s TTL.
- **Degraded mode**: Authenticated users trade; new logins blocked

### Portfolio Service Down
- **Impact**: Cannot view holdings; sell validation degraded
- **Mitigation**: Order Service holds local cache of active holding IDs. Sell orders accepted optimistically; validation deferred.

### Market Data Service Down
- **Impact**: No real-time streaming; WebSocket clients disconnected
- **Mitigation**: Clients reconnect with exponential backoff. Regional cache valid 60s.
- **Degraded mode**: Slightly stale market summary; core trading unaffected

### Settlement Adapter Down
- **Impact**: EOD files not generated; COBOL system has no data
- **Mitigation**: T+1 tolerance; retry next business day. Two consecutive failures trigger P1 alert.

---

## 14. Observability Stack (Unified)

### 14.1 Distributed Tracing (OpenTelemetry) [Source: reliability, performance]

All services instrumented with OpenTelemetry SDK. Key trace spans:

```
TradeRequest (root span)
├── APIGateway.routeRequest
│   └── JWT.validate [Source: security]
├── OrderService.createOrder
│   ├── QuoteService.getPrice (gRPC, cache hit/miss attribute)
│   ├── AccountService.reserveFunds (gRPC)
│   ├── Kafka.publishOrderCreated
│   └── SagaOrchestrator.advanceStep
├── OrderService.completeOrder (async, linked span)
│   ├── PortfolioService.createHolding (gRPC)
│   └── AccountService.confirmDebit (gRPC)
└── TradeResponse
```

Trace sampling: 1% production, 100% staging [Source: performance]

### 14.2 SLI/SLO Targets [Source: reliability]

| SLI | Target SLO | Alerting Threshold |
|---|---|---|
| Quote Service availability | 99.95% | <99.9% over 5min |
| Order success rate | 99.9% | <99.5% over 5min |
| Order completion time (p99) | <5s | >8s |
| Saga compensation rate | <0.1% | >1% |
| Settlement file delivery success | 100% | Any failure |
| Cross-region quote latency (p99) | <100ms | >150ms |
| GDPR erasure completion | <72 hours | >48 hours (early warning) |

### 14.3 Security Monitoring [Source: security]

| Signal | Detection | Alert |
|---|---|---|
| Brute-force login | >5 failed logins/min per userID (Keycloak) | Block IP, notify SOC |
| Unusual trading volume | >10x normal order rate per user | Flag for review |
| Cross-region data access | User region vs target cluster mismatch | Block + alert |
| mTLS failure | `connection_security_policy != "mutual_tls"` | Alert, investigate |
| Settlement file tampering | HMAC validation failure | Block processing, alert |
| Secret access anomaly | Vault audit log: unexpected path access | Alert SOC |
| Container privilege escalation | Falco runtime detection | Kill pod, alert |

### 14.4 Dashboards [Source: performance]

- **Service Latency**: p50/p95/p99 per endpoint, with baseline comparison
- **Kafka Health**: Consumer lag, partition throughput, replication lag
- **Cache Performance**: Redis hit rate, Caffeine hit rate, eviction rate
- **Saga Completion**: Success rate, compensation rate, mean completion time
- **Regional Streaming**: Per-region end-to-end latency heatmap
- **Resource Utilization**: CPU/memory per service, HPA events
- **Security**: Auth failures, mTLS status, Vault access patterns

### 14.5 Audit Logging [Source: security]

**Immutable Audit Log** backed by append-only storage:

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

**Non-repudiation**: Each event includes JWT SHA-256 fingerprint + service private key signature + hash chain (each record includes hash of previous for tamper detection). [Source: security]

---

## 15. Disaster Recovery & Backup [Source: reliability]

### 15.1 RPO/RTO Targets

| Service | RPO | RTO |
|---|---|---|
| Account Service | 0 (synchronous replication) | 5 minutes |
| Order Service | 0 (Kafka + DB sync replication) | 5 minutes |
| Quote Service | 30 seconds (cache rebuild acceptable) | 2 minutes |
| Portfolio Service | 0 | 5 minutes |
| Market Data Service | 60 seconds | 2 minutes |
| Settlement Adapter | 1 hour (batch) | 30 minutes |

### 15.2 Backup Strategy

- **Databases**: Continuous WAL archiving (PostgreSQL) to object storage (S3/GCS). Point-in-time recovery.
- **Kafka**: Replication factor 3 within region. Cross-region via MirrorMaker 2.
- **Configuration**: All K8s manifests, Istio configs, Helm charts in Git. IaC (Terraform/Pulumi).
- **Secrets**: Vault with automated backup.

### 15.3 DR Drill Schedule

- **Monthly**: Single-service failure; verify circuit breakers, fallbacks, auto-recovery
- **Quarterly**: Regional outage; verify cross-region failover without GDPR data leakage
- **Annually**: Full DR drill — rebuild from backups in new region; verify RTO

---

## 16. Testing Strategy [Source: maintainability, performance]

### 16.1 Testing Pyramid Per Service [Source: maintainability]

```
                    ╱╲
                   ╱  ╲        E2E Tests (5%)
                  ╱────╲       Cross-service flows via staging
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

### 16.2 Consumer-Driven Contract Tests [Source: maintainability]

For each service dependency, the consumer writes a Pact contract:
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

Quote Service CI verifies all consumer contracts before deployment.

### 16.3 Unit Testing the Domain Layer [Source: maintainability]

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
        when(quoteClient.getQuote("AAPL")).thenReturn(new QuoteDTO("AAPL", new BigDecimal("150.00")));
        when(accountClient.reserveBalance("user1", any())).thenReturn("reservation-123");

        Order order = service.buy("user1", "AAPL", 10.0);

        assertThat(order.getOrderType()).isEqualTo("buy");
        assertThat(order.getOrderStatus()).isEqualTo("open");
        verify(eventPublisher).publish(any(OrderSubmitted.class));
    }
}
```

**Contrast with monolith**: `TradeSLSBBean.buy()` cannot be unit tested without EJB container, JPA EntityManager, JMS Queue, and a populated database. The decomposed domain service is testable with simple mocks.

### 16.4 Performance Test Types [Source: performance]

1. **Smoke** (per deploy): 100 users, 5 min, verify no >20% regression
2. **Load** (weekly): 5,000 users, 30 min, all percentiles
3. **Stress** (per phase): Ramp to 20,000 users, find breaking point
4. **Soak** (per phase): 5,000 users, 4 hours, monitor leaks/pool exhaustion
5. **Chaos** (per phase): Pod failures, network partitions, Kafka broker failures — verify breakers, no data loss, recovery <30s
6. **Cross-region latency**: Dedicated streaming end-to-end test

### 16.5 Performance Gates [Source: performance]

| Metric | Baseline (Monolith) | Target (Microservices) | Regression Threshold |
|---|---|---|---|
| `getQuote` p99 | ~5ms | <3ms (Redis cache) | Must improve |
| `buy` user-facing p99 | ~20ms | <50ms (saga sync) | Up to 2.5x acceptable |
| `getMarketSummary` p99 | ~10ms | <15ms (Redis) | Up to 1.5x acceptable |
| Streaming (same region) | ~50ms | <15ms (Kafka + WS) | Must improve |
| Streaming (cross-region) | N/A | <100ms EU, <120ms APAC | New SLA |
| Order throughput | ~2000/s | >5000/s | Must improve |

---

## 17. Attack Surface Analysis [Source: security]

| Attack Vector | Monolith Exposure | Microservice Exposure | Mitigation |
|---|---|---|---|
| Network interception | Single process | N service-to-service calls | Istio mTLS (STRICT) |
| API endpoint proliferation | 1 servlet | N REST APIs | API Gateway + rate limiting + WAF |
| Container escape | N/A (VM) | Container runtime vulns | Pod security restricted, RO filesystem, non-root |
| Supply chain attacks | 1 EAR | N images | cosign signing, vulnerability scanning, base image pinning |
| Secret sprawl | 1 server.xml | N services needing creds | Vault with K8s auth, dynamic credentials |
| Service impersonation | N/A (in-process) | Rogue service calls | Istio AuthorizationPolicy, SPIFFE, deny-by-default |
| DNS poisoning | N/A | K8s DNS manipulation | CoreDNS security, Istio service entries |
| Data exfiltration via sidecar | N/A | Compromised Envoy sidecar intercepts traffic | Istio security updates, sidecar injection policy, read-only sidecar filesystem |

---

## 18. Risk Register

| # | Risk | Likelihood | Impact | Mitigation | Source |
|---|---|---|---|---|---|
| R1 | Saga failures during Order extraction cause financial inconsistency | Medium | Critical | Saga orchestrator with state table; compensating transactions; reconciliation jobs; gradual canary (1% → 100%) | reliability |
| R2 | COBOL settlement format mismatch | Medium | High | Validator mirrors COBOL parser; test with historical files; dual-run 4 weeks | reliability |
| R3 | Cross-region Kafka replication >100ms (APAC) | High | Medium | Regional Kafka + Quote Service in APAC; Cluster Linking; accept 120ms p95 | performance |
| R4 | GDPR erasure fails to propagate | Low | Critical | Kafka 30-day retention; Erasure Registry; monthly audit; DPO alerting | security, reliability |
| R5 | Database migration data loss during CDC | Low | Critical | Reconciliation checksums every 5 min; shared-DB fallback; PITR capability | reliability |
| R6 | Plaintext passwords exposed during migration | High | Critical | Priority 0: Hash all passwords before any extraction; truncate column | security |
| R7 | Distributed monolith via synchronous coupling | High | Critical | Async-first communication; ArchUnit fitness functions; sync only for queries | maintainability |
| R8 | Contract drift between services | Medium | High | Consumer-driven contract tests (Pact) as CI gate | maintainability |
| R9 | JWT token theft enables cross-service access | Medium | High | 15-min expiry; refresh rotation; client certificate binding | security |
| R10 | `KEYGENEJB` contention during coexistence | High | Medium | Migrate to Snowflake IDs early; non-overlapping ranges | performance |
| R11 | Database connection exhaustion (many pods) | Medium | High | PgBouncer per database; connection limits per service | performance |
| R12 | Log aggregation exposes PII | High | Medium | PII redaction filters; separate encrypted audit log | security |
| R13 | Circuit breaker flapping under variable load | Medium | Medium | Tune sliding window per service; slow-call-rate-threshold | reliability |
| R14 | Cross-region data leakage during migration | Medium | Critical | Strangler fig with region tagging; no cross-region DB links; network policy from day 1 | security |
| R15 | Istio control plane compromise | Low | Critical | Separate namespace; RBAC for CRDs; hardening guide | security |
| R16 | Shared database during migration creates coupling | High | High | Time-box to 4 weeks max; CDC preferred | maintainability |

---

## 19. Implementation Sequencing Summary

| Phase | Weeks | Work | Risk | Key Gate | Team Focus |
|---|---|---|---|---|---|
| 0 | 1–5 | Infrastructure + Security Foundation + COBOL Prototype | Low | Monolith on K8s: 72h soak test; passwords hashed | Platform + Security |
| 1 | 6–11 | Quote Service extraction | Low | Shadow mode: 0 divergence 1 week; p99 <5ms | Quote squad |
| 2 | 10–14 | Market Data Streaming | Low | Streaming latency <100ms EU; <120ms APAC | Streaming squad |
| 3 | 13–19 | Account Service extraction | Medium | GDPR audit pass; auth error <0.1% | Account squad |
| 4 | 18–24 | Portfolio Service extraction | Medium | Holdings reconciliation: 0 discrepancies; CQRS <2s stale | Portfolio squad |
| 5 | 23–33 | Order Service extraction + Settlement Adapter live | High | Saga success >99.9% at 100% for 2 weeks; 5 settlement batches | Order squad |
| 6 | 34–38 | Harden + Decommission Monolith | Low | Full DR drill; pen test; 4 weeks at 100% zero rollbacks | All squads |

**Total: ~38 weeks (~9.5 months)**

### Team Composition (Debate Consensus)

| Role | Count | Responsibility |
|---|---|---|
| Platform/Infrastructure | 2 | K8s, Istio, Kafka, Vault, CI/CD |
| Service Squad Engineers | 8 (2 per squad) | Quote+Streaming, Account, Portfolio, Order |
| Security Engineer | 1 | GDPR, Vault, AuthZ policies, pen testing |
| SRE / Reliability | 1 | Monitoring, SLOs, chaos testing, DR drills |
| Performance Engineer | 1 | Load testing, profiling, caching tuning |
| Tech Lead | 1 | Architecture decisions, cross-squad coordination |
| **Total** | **14** | |

Each phase has an explicit **go/no-go gate** reviewed by the tech lead, SRE, and security engineer. No phase proceeds until the prior phase's gate is satisfied. Rollback playbooks tested (dry-run) before each phase begins. [Source: reliability]

---

## 20. Key Architectural Decisions Summary

1. **Break `TradeServices` God Interface** into 4 domain-specific interfaces, each owned by one service [Source: maintainability]
2. **Eliminate EAGER cross-domain FK fetches** — replace with ID references + gRPC/API calls [Source: maintainability]
3. **gRPC internal + REST external** — protobuf binary for <50% latency on hot paths; REST for browser/external clients [Source: performance, maintainability]
4. **Kafka over JMS** — replaces `TradeBrokerQueue` and `TradeStreamerTopic`; enables multi-region replication, consumer groups [Source: performance]
5. **Redis + Caffeine multi-layer caching** for Quote Service — eliminates per-request DB access [Source: performance]
6. **Snowflake IDs** to replace `KEYGENEJB` — eliminates write contention bottleneck [Source: performance]
7. **CQRS for Portfolio** — Kafka Streams KTable join eliminates N+1 cross-domain queries [Source: performance]
8. **Saga orchestration** with `saga_state` table for buy/sell — maintains financial correctness [Source: reliability]
9. **Dual-layer circuit breakers** (Istio + Resilience4j) — network and business logic protection [Source: reliability]
10. **OAuth2/OIDC via Keycloak** — replaces plaintext BASIC auth [Source: security]
11. **HashiCorp Vault** with dynamic 1-hour credentials — replaces hardcoded `server.xml` secrets [Source: security]
12. **Immutable audit log** with hash chain — non-repudiation for trading operations [Source: security]
13. **Multi-layer GDPR enforcement** — routing + network + credential isolation [Source: security]
14. **Crypto-shredding** for settlement files — enables erasure compliance with regulatory retention [Source: security]
15. **Hexagonal architecture** per service — testable domain logic, replaceable adapters [Source: maintainability]
16. **Consumer-driven contract tests** (Pact) as CI gate — prevents coupling regression [Source: maintainability]
17. **Shadow mode** before canary for Account + Order services — validates correctness before real traffic [Source: reliability]
