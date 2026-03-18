# Plan

## DayTrader 7 Monolith-to-Microservices Migration: Maintainability & Structural Quality Assessment

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Current Architecture Analysis](#2-current-architecture-analysis)
3. [Proposed Service Decomposition](#3-proposed-service-decomposition)
4. [Data Strategy](#4-data-strategy)
5. [Strangler Fig Migration Approach](#5-strangler-fig-migration-approach)
6. [Constraint Solutions](#6-constraint-solutions)
7. [Deployment Architecture (Kubernetes + Istio)](#7-deployment-architecture-kubernetes--istio)
8. [Implementation Sequencing](#8-implementation-sequencing)
9. [Risk Mitigation](#9-risk-mitigation)
10. [Maintainability Assessment](#10-maintainability-assessment)

---

## 1. Executive Summary

This plan describes how to migrate Apache DayTrader 7 from a Java EE 7 monolith deployed on OpenLiberty to a set of independently deployable microservices running on Kubernetes with an Istio service mesh. The migration must satisfy five hard constraints: real-time market data streaming across three regional data centers with <100ms latency, GDPR compliance for EU user data with right-to-erasure, a COBOL legacy settlement adapter, zero-downtime incremental migration, and full observability (health checks, circuit breakers, OpenTelemetry distributed tracing).

The plan adopts the **Strangler Fig** pattern as its migration driver: an API gateway proxy is introduced in front of the monolith on day one, and traffic is gradually shifted to new microservices without any production downtime. Decomposition follows Domain-Driven Design (DDD) bounded contexts to produce clean, stable service boundaries.

### Guiding Principles

- **Modularity over speed**: extract one bounded context at a time; never span two domains in one service.
- **Schema-first contracts**: every inter-service API is defined and versioned in a contract registry before implementation begins.
- **Data ownership is non-negotiable**: each service owns its database schema; cross-service joins are replaced by events or read-model projections.
- **Compliance by design**: GDPR controls and data residency policies are infrastructure concerns, not application code concerns.
- **Observability from day one**: OpenTelemetry instrumentation is added to the monolith before extraction, not after.

---

## 2. Current Architecture Analysis

### 2.1 Module Inventory

| Maven Module | Role | Key Contents |
|---|---|---|
| `daytrader-ee7-ejb` | Business + persistence | Stateless session beans (`TradeDirect`, `TradeBean`), entity beans (`AccountDataBean`, `HoldingDataBean`, `OrderDataBean`, `QuoteDataBean`, `KeySequenceDataBean`), MDBs for async order completion |
| `daytrader-ee7-web` | Presentation + API | Servlets (`TradeServletAction`, `TradeConfigServlet`), JSPs, REST endpoints |
| `daytrader-ee7-wlpcfg` | Runtime config | Liberty `server.xml`, datasource definitions, JMS config |
| `daytrader-ee7` | Parent POM | Build aggregation only |
| `sample.daytrader7` | Root project | Maven wrapper |

### 2.2 Identified Domains (DDD Event Storming)

Applying event-storming to DayTrader's business flows reveals six cohesive domains:

1. **Identity & Account** — registration, login/logout, profile updates, account balance, GDPR erasure
2. **Market Data / Quotes** — stock symbol lookup, price feeds, quote publishing, price history
3. **Portfolio** — holdings inventory, portfolio valuation, position aggregation
4. **Order Processing** — buy/sell order lifecycle, order status, commission calculation
5. **Settlement** — end-of-day batch settlement, COBOL file exchange, reconciliation
6. **Benchmarking / Market Simulation** — `TradeConfig` reset, market-maker simulation, load-test scenarios

### 2.3 Current Coupling Problems

| Problem | Location | Consequence |
|---|---|---|
| God-object `TradeDirect` | `daytrader-ee7-ejb` | All domains share one class; changing order logic risks breaking quote logic. High cyclomatic complexity, hard to unit-test in isolation. |
| Shared entity beans | `daytrader-ee7-ejb` | `OrderDataBean` references `AccountDataBean` and `HoldingDataBean` by foreign key AND Java reference — cross-domain coupling in both schema and object graph. |
| JMS topics shared across domains | `daytrader-ee7-wlpcfg` | Quote price-update events and order-completion events share the same JMS infrastructure; scaling one affects the other. |
| Single database schema | `daytrader-ee7-wlpcfg` | Every domain's tables live together; a migration or index change for orders can lock quote tables. |
| `TradeServletAction` dispatches to all domains | `daytrader-ee7-web` | Presentation layer has no domain boundary; a single broken servlet blocks all user flows. |
| `KeySequenceDataBean` global ID table | `daytrader-ee7-ejb` | Sequential ID generation through a single shared table creates a write bottleneck under load. |

### 2.4 JMS Usage (Critical for Migration Sequencing)

DayTrader uses JMS for two specific purposes:
- **Async order completion** — `TradeJDBC` places a buy/sell request on a queue; an MDB (`TradeBrokerMDB`) completes it asynchronously.
- **Quote price publishing** — Price updates flow to a topic; interested consumers (portfolio revaluation, market sim) subscribe.

Both of these become **event bus interactions** in the microservices world (Apache Kafka). The JMS-to-Kafka bridge is a critical migration infrastructure component.

---

## 3. Proposed Service Decomposition

### 3.1 Service Inventory

```
┌─────────────────────────────────────────────────────────────┐
│                    API Gateway (Istio Ingress)               │
└──────────┬────────┬──────────┬───────────┬──────────────────┘
           │        │          │           │
    ┌──────▼──┐  ┌──▼──────┐ ┌▼────────┐ ┌▼──────────────┐
    │ Identity │  │  Quote  │ │Portfolio│ │    Order       │
    │ Service  │  │ Service │ │ Service │ │    Service     │
    └──────────┘  └─────────┘ └─────────┘ └───────────────┘
                       │                         │
              ┌────────▼──────────────────────────▼────────┐
              │           Apache Kafka (Event Bus)          │
              └────────┬──────────────────────────┬─────────┘
                       │                          │
              ┌────────▼────────┐      ┌──────────▼──────────┐
              │   Settlement    │      │    Market Sim /      │
              │   Service       │      │    Benchmark Svc     │
              └─────────────────┘      └─────────────────────┘
                       │
              ┌────────▼────────┐
              │  COBOL Adapter  │
              │  (File Bridge)  │
              └─────────────────┘
```

### 3.2 Service Specifications

#### 3.2.1 Identity & Account Service

**Responsibility**: User registration, authentication, profile CRUD, account balance management, GDPR right-to-erasure orchestration.

**Owned Data**: `accounts` table (user PII, balance). EU accounts stored in EU-West cluster only.

**API**:
- `POST /accounts` — register
- `POST /sessions` — login (returns JWT)
- `DELETE /sessions/{id}` — logout
- `GET /accounts/{id}` — profile
- `PUT /accounts/{id}` — update profile
- `DELETE /accounts/{id}` — GDPR erasure request (triggers erasure saga across all services)
- `GET /accounts/{id}/balance` — current cash balance

**Events Published**:
- `AccountCreated`, `AccountUpdated`, `AccountErased`, `BalanceChanged`

**Events Consumed**:
- `OrderCompleted` (to update account balance after trade)

**Maintainability Notes**:
- Single domain: no cross-domain data. Clean to test; all state is in one owned database.
- GDPR erasure is an **orchestrated saga** owned by this service (see §6.2). This is the only service that initiates cross-service erasure — a deliberate coupling point made explicit rather than hidden.
- JWT issuance belongs here; downstream services verify tokens via Istio mTLS + JWT policy, not via a call-back to this service (avoids a synchronous dependency chain).

#### 3.2.2 Market Data / Quote Service

**Responsibility**: Real-time stock price lookup, price history, price update ingestion, streaming to regional data centers.

**Owned Data**: `quotes` table (symbol, price, open, low, high, volume, change). Read-heavy, no PII.

**API**:
- `GET /quotes/{symbol}` — current price
- `GET /quotes` — all symbols (paginated)
- `GET /quotes/{symbol}/history` — OHLCV history
- `WebSocket /quotes/stream` — real-time price stream (per-region endpoint)

**Events Published**:
- `QuotePriceUpdated` (high-frequency; published to Kafka topic `quote-prices`)

**Events Consumed**:
- `MarketSimulation.PriceChanged` (from Market Sim service)

**Scalability Note**: This is the highest read-throughput service. Horizontal pod autoscaling based on request rate. Regional replicas with read-only PostgreSQL replicas. Kafka `quote-prices` topic is replicated across all three regional Kafka clusters (US-East, EU-West, APAC) using MirrorMaker 2 with topic-level replication. Quote data has no PII — it can be freely replicated without GDPR constraints.

**Maintainability Notes**:
- No write path for user data; entirely stateless in the request path (cache-backed).
- Hot path (`GET /quotes/{symbol}`) can be served from Redis without touching the database — this separation of cache from database is a maintainability asset (easy to change cache strategy independently).
- WebSocket streaming logic must be isolated in its own module within the service to avoid coupling the cache-lookup path to the streaming path.

#### 3.2.3 Portfolio Service

**Responsibility**: Holdings inventory, portfolio valuation, P&L calculation.

**Owned Data**: `holdings` table (account_id, symbol, quantity, purchase_price, purchase_date). Contains PII (account linkage).

**API**:
- `GET /portfolios/{accountId}` — all holdings with current valuation
- `GET /portfolios/{accountId}/holdings/{holdingId}` — single holding
- `GET /portfolios/{accountId}/value` — total portfolio value

**Events Consumed**:
- `OrderCompleted` — to add/remove holdings
- `QuotePriceUpdated` — to revalue holdings in the read model (CQRS projection)
- `AccountErased` — to delete all holdings for a user

**Maintainability Notes**:
- Portfolio valuation is a **read model** (CQRS): `GET /portfolios/{accountId}` queries a pre-computed projection that is updated by consuming `QuotePriceUpdated` events. This eliminates synchronous cross-service calls for every portfolio view.
- Without CQRS here, every portfolio view would require a synchronous call to Quote Service — a hidden coupling that becomes a latency and availability dependency. CQRS makes this explicit and independently evolvable.
- Risk: if the event stream is replayed, valuation projections must be idempotent. Design `ON CONFLICT DO UPDATE` upserts.

#### 3.2.4 Order Service

**Responsibility**: Buy/sell order lifecycle, order validation, commission calculation, order status queries.

**Owned Data**: `orders` table (order_id, account_id, symbol, quantity, type, status, price, commission, timestamps). Contains PII (account linkage).

**API**:
- `POST /orders` — place buy/sell order
- `GET /orders/{orderId}` — order status
- `GET /orders?accountId={id}` — order history for account
- `DELETE /orders/{orderId}` — cancel pending order

**Events Published**:
- `OrderPlaced` — triggers async processing
- `OrderCompleted` — consumed by Portfolio and Account services
- `OrderCancelled`

**Events Consumed**:
- `AccountErased` — anonymize/delete order history

**Async Processing**: The existing JMS-based async order completion (MDB pattern) is replaced by a Kafka consumer group. The `OrderService` places an `OrderPlaced` event; an internal consumer (same service, separate consumer group) processes the order asynchronously and publishes `OrderCompleted`. This preserves the existing async semantics while enabling external consumers.

**Maintainability Notes**:
- The commission calculation logic must be extracted into a pure function (no I/O), making it independently testable and replaceable.
- Order state machine transitions must be explicit (placed → processing → completed/cancelled/failed). An invalid transition should throw a typed exception, not silently corrupt state.
- **Saga coordination**: Order placement involves debiting account balance (Identity Service) and creating a holding (Portfolio Service). This is implemented as a choreography-based saga via domain events — no central orchestrator. Trade-off: harder to visualize the full saga flow, but avoids a central coordinator becoming a bottleneck. If visibility becomes a problem, migrate to orchestration-based saga (e.g., with Temporal).

#### 3.2.5 Settlement Service

**Responsibility**: End-of-day batch settlement processing, COBOL file bridge, reconciliation reporting.

**Owned Data**: `settlements` table (settlement_id, order_ids, status, batch_date, cobol_batch_id).

**API** (internal only, no public exposure):
- `POST /settlements/trigger` — admin endpoint to trigger batch (also triggered by CronJob)
- `GET /settlements/{date}` — settlement status for a given date

**Events Published**:
- `SettlementCompleted`, `SettlementFailed`

**Events Consumed**:
- `OrderCompleted` — accumulates orders for end-of-day batch

See §6.3 for COBOL adapter detail.

**Maintainability Notes**:
- This service is a **bounded adapter** — it will likely remain coupled to the COBOL system's file format for years. Design it with a clear anti-corruption layer: the internal domain model must not leak COBOL's fixed-width structures into the rest of the system.
- The COBOL file format parser/writer must be in an isolated, separately testable module with golden-file unit tests (compare actual output bytes against expected fixed-width records).

#### 3.2.6 Market Simulation / Benchmark Service

**Responsibility**: `TradeConfig` operations (populate DB, reset, run market simulation), load-test support, market-maker price movement.

**Owned Data**: `market_config` table (simulation params, run state).

**API**:
- `POST /simulation/start` — start market price simulation
- `POST /simulation/stop`
- `GET /simulation/status`
- `POST /admin/populate` — populate test data (benchmark only)
- `POST /admin/reset` — reset to clean state

**Events Published**:
- `MarketSimulation.PriceChanged` — random price walk, consumed by Quote Service

**Maintainability Notes**:
- This service must never be deployed to production with the same configuration as staging — admin endpoints must be gated behind an environment flag.
- Market simulation and benchmarking are operationally distinct concerns placed in one service to avoid over-fragmentation. However, if simulation logic grows significantly, split into `SimulationService` and `BenchmarkService`.

### 3.3 Service Boundary Anti-Patterns Avoided

| Anti-Pattern | How Avoided |
|---|---|
| Chatty microservices (synchronous call chains) | CQRS read models for portfolio valuation; events for balance updates |
| Distributed monolith (services sharing a DB) | Each service has its own schema and own connection pool; no cross-service foreign keys |
| Anemic domain model | Each service owns its business logic; no "utility service" that all others call for logic |
| Shared libraries containing domain logic | Only truly infrastructure shared libs (e.g., OpenTelemetry config, JWT verification helper); no shared domain entities |
| Over-fragmentation | Settlement + market-sim kept together initially; split when warranted by team size or change rate |

---

## 4. Data Strategy

### 4.1 Database-per-Service

Each service has its own PostgreSQL database (or schema within a cluster during early migration). Physical database-level isolation is the target state; schema-level isolation in a shared cluster is acceptable during the transition period only.

| Service | Database | Tables | PII? | Region Constraint |
|---|---|---|---|---|
| Identity | `identity_db` | `accounts`, `sessions` | Yes | EU-West for EU users |
| Quote | `quote_db` | `quotes`, `quote_history` | No | Freely replicated |
| Portfolio | `portfolio_db` | `holdings`, `portfolio_snapshot` | Yes (account linkage) | EU-West for EU users |
| Order | `order_db` | `orders` | Yes (account linkage) | EU-West for EU users |
| Settlement | `settlement_db` | `settlements`, `settlement_items` | Minimal | EU-West for EU-origin orders |
| Market Sim | `marketsim_db` | `market_config`, `price_history` | No | Any region |

### 4.2 Migration: Shared Database → Per-Service

**Phase 1** (during strangler fig): All services use separate **schemas** within the existing monolith database. Cross-schema queries are eliminated; foreign key constraints that cross schema boundaries are replaced by application-level consistency via events.

**Phase 2** (post-extraction): Each schema is migrated to its own database cluster. Use `pg_dump` of the specific schema + restore into a new cluster. Monolith continues to use the old schema until decommissioned.

**Schema Seam Pattern**: During co-existence, the monolith writes to its existing tables AND publishes domain events to Kafka (via the Outbox Pattern). New microservices consume these events and maintain their own databases. This avoids dual-write inconsistencies.

### 4.3 Outbox Pattern

To prevent dual-write inconsistency between database writes and Kafka publishes:

```
Service writes:
  BEGIN TRANSACTION
    INSERT INTO orders (...)          -- main write
    INSERT INTO outbox (event_payload, topic, status='PENDING')
  COMMIT

Separate outbox relay process (Debezium CDC):
  Reads PENDING outbox rows via PostgreSQL CDC
  Publishes to Kafka
  Marks outbox rows as PUBLISHED
```

This guarantees at-least-once delivery without distributed transactions. Services must be idempotent (use `event_id` for deduplication).

### 4.4 CQRS Read Models

Portfolio Service maintains a `portfolio_snapshot` table (the read model):

```sql
portfolio_snapshot (
  account_id UUID,
  symbol VARCHAR(10),
  quantity DECIMAL,
  purchase_price DECIMAL,
  current_price DECIMAL,        -- updated by QuotePriceUpdated events
  unrealized_pnl DECIMAL,
  updated_at TIMESTAMPTZ,
  PRIMARY KEY (account_id, symbol)
)
```

This read model is rebuilt from event replay at any time, making it resilient to bugs in projection logic (replay + fix is always available).

### 4.5 Saga Pattern for Cross-Service Transactions

**Buy Order Saga** (choreography-based):

```
1. Order Service: INSERT order (status=PENDING)
   → publishes OrderPlaced

2. Identity Service: CONSUMES OrderPlaced
   → Debit account balance (if sufficient funds)
   → publishes BalanceDebited OR InsufficientFunds

3. Order Service: CONSUMES BalanceDebited
   → Updates order status=PROCESSING
   → executes trade (sets price, commission)
   → publishes OrderCompleted

4. Portfolio Service: CONSUMES OrderCompleted
   → INSERT/UPDATE holding
   → publishes HoldingUpdated

5. On failure (InsufficientFunds):
   Order Service: CONSUMES InsufficientFunds
   → Updates order status=FAILED
   → publishes OrderFailed (no compensation needed since no DB changes committed)
```

Each step is idempotent. Event ID used as idempotency key in each consumer.

---

## 5. Strangler Fig Migration Approach

### 5.1 Overview

The Strangler Fig pattern introduces a proxy layer (Istio VirtualService + API Gateway) that sits in front of the monolith on day one. New microservices are extracted one at a time. Traffic is routed to the new service once it reaches production readiness. The monolith handles all remaining traffic until it is fully replaced.

### 5.2 Migration Proxy Configuration

**Istio VirtualService** routes by URL path prefix:

```yaml
apiVersion: networking.istio.io/v1alpha3
kind: VirtualService
metadata:
  name: daytrader-routing
spec:
  hosts:
    - daytrader.example.com
  http:
    # Routes claimed by microservices (gradually growing list)
    - match:
        - uri:
            prefix: /api/quotes
      route:
        - destination:
            host: quote-service
            port:
              number: 8080
    # All other traffic falls through to the monolith
    - route:
        - destination:
            host: daytrader-monolith
            port:
              number: 9080
```

As each microservice goes live, a new match block is prepended. The monolith's route is always the last fallback.

### 5.3 Phase-by-Phase Extraction Sequence

The extraction order is chosen to minimize risk: start with the least coupled, highest-value domain first.

#### Phase 0: Observability Foundation (Weeks 1–3)

**Before extracting anything**, establish observability in the monolith:
- Instrument `daytrader-ee7-ejb` with OpenTelemetry Java agent (zero-code instrumentation first, then manual spans for business operations).
- Deploy Kafka cluster (all three regions).
- Deploy Istio ingress + API gateway.
- Deploy Outbox Relay (Debezium) connected to monolith's database.
- Establish baseline performance metrics and error rate dashboards.

**Why first**: You cannot safely migrate what you cannot measure. Baselines enable regression detection during every subsequent phase.

#### Phase 1: Quote Service (Weeks 4–8)

**Extraction target**: `QuoteDataBean`, `TradeServices.getQuote()`, `TradeServices.getAllQuotes()`, JMS quote-price topic.

**Steps**:
1. Create `QuoteService` with its own `quote_db`.
2. Sync data: run Debezium CDC from monolith's `QUOTE` table to `quote_db`.
3. Deploy `QuoteService` behind Istio.
4. Add `/api/quotes` route to VirtualService — 5% traffic split to `QuoteService`, 95% to monolith (canary).
5. Monitor error rate, latency (compare against baseline).
6. Gradually shift to 100% over 2 weeks.
7. Disable `QuoteDataBean` writes in monolith; all quote reads now go to `QuoteService` (monolith calls `QuoteService` via HTTP for any internal quote lookups during co-existence).

**Why first**: Quote data has no PII, no write contention, and is read-heavy. Highest confidence of success with lowest risk.

#### Phase 2: Identity & Account Service (Weeks 9–14)

**Extraction target**: `AccountDataBean`, `TradeServices.register()`, `login()`, `logout()`, `getAccountData()`.

**Steps**:
1. Create `IdentityService` with `identity_db`. EU account routing is activated here (see §6.2).
2. CDC sync from monolith's `ACCOUNT` table.
3. Deploy JWT issuance; update monolith to accept JWT validation (Istio JWT policy — no monolith code change needed).
4. Canary traffic split for `/api/accounts` and `/api/sessions`.
5. GDPR erasure saga is activated once IdentityService is live (see §6.2).

#### Phase 3: Order Service (Weeks 15–20)

**Extraction target**: `OrderDataBean`, `TradeServices.buy()`, `TradeServices.sell()`, `TradeServices.getOrders()`, `TradeBrokerMDB`.

**Steps**:
1. Create `OrderService` + `order_db`.
2. Deploy Outbox relay from monolith `ORDER` table to Kafka (for history sync).
3. New orders placed via `OrderService`. Monolith still serves order history reads during transition.
4. Implement Buy/Sell saga (§4.5). Integration test against real IdentityService.
5. Canary rollout for `POST /api/orders`.

#### Phase 4: Portfolio Service (Weeks 21–26)

**Extraction target**: `HoldingDataBean`, `TradeServices.getHoldings()`.

**Steps**:
1. Build CQRS read model from `OrderCompleted` event history (replay all past events to seed holdings).
2. Deploy `PortfolioService`. Serve read traffic from CQRS model.
3. Validate holdings match monolith data (shadow comparison period: 2 weeks).
4. Cut over.

#### Phase 5: Settlement Service + COBOL Adapter (Weeks 27–34)

**Extraction target**: End-of-day batch logic. Introduce COBOL adapter (see §6.3).

#### Phase 6: Market Simulation Service (Weeks 35–38)

**Extraction target**: `TradeConfig`, market-maker logic. Lowest business risk; can be cut over without production impact.

#### Phase 7: Monolith Decommission (Weeks 39–42)

All routes removed from monolith fallback. Monolith scaled to zero. Database schemas migrated to isolated clusters. Monolith code archived.

---

## 6. Constraint Solutions

### 6.1 Real-Time Market Data Streaming (<100ms, 3 Regions)

**Architecture**:

```
[Market Sim Service] → publishes to → [Kafka Topic: quote-prices (US-East, primary)]
                                                 │
                          ┌────────────────────────────────────────────┐
                          │        Kafka MirrorMaker 2                 │
                          │  Replicates topic to EU-West and APAC      │
                          │  Async, target lag < 50ms regional          │
                          └──────────────────────────────────────────┬─┘
                                     │ EU-West Kafka               │ APAC Kafka
                                     ▼                              ▼
                             [Quote Service EU]             [Quote Service APAC]
                              WebSocket endpoints            WebSocket endpoints
```

**Latency Budget Allocation**:
- Kafka producer → regional broker: ~5ms (within-region)
- MirrorMaker 2 cross-region replication: ~30–60ms (intercontinental)
- Quote Service consumer lag: ~5ms
- WebSocket delivery to client: ~5ms
- **Total: ~45–75ms** — within 100ms budget for intra-region updates.

**Quote Service per-region deployment**:
- Each regional Kubernetes cluster runs its own `QuoteService` pod.
- Reads from local Kafka cluster (low latency).
- Maintains local Redis cache of current prices (TTL 500ms).
- WebSocket connections are sticky to regional endpoints via Istio locality load balancing.

**Why not a global synchronous API**: A global `GET /quotes/{symbol}` API call from APAC to US-East would incur 150–200ms latency alone — violating the budget. The event-driven regional replication is the only architecture that meets the constraint.

**Testability**: Latency SLO is enforced as an automated integration test (publish a price event, measure time to WebSocket receipt from each regional endpoint against a 100ms threshold).

### 6.2 GDPR Compliance

#### Data Residency

EU user accounts are routed to the EU-West cluster at login. Istio's locality-aware routing combined with a user-region attribute in the JWT claims ensures:
- EU users: Identity, Portfolio, Order databases are on EU-West PostgreSQL.
- Non-EU users: US-East PostgreSQL.
- APAC users: APAC PostgreSQL.

This is enforced at the API gateway via header injection, not application code — a clean separation of compliance from business logic.

#### Right to Erasure Saga (Orchestrated)

Erasure is the one cross-service flow complex enough to warrant an **orchestrated saga** (using a dedicated state machine in Identity Service) rather than choreography:

```
1. User submits DELETE /accounts/{id}
2. Identity Service creates ErasureRequest (status=IN_PROGRESS)
3. Orchestrator sends ErasureCommand to each PII-holding service:
   - OrderService    → anonymize orders (replace account_id with NULL, zero PII fields)
   - PortfolioService → delete holdings for account
   - SettlementService → anonymize settlement records
4. Each service replies with ErasureAck
5. Identity Service deletes account record
6. ErasureRequest updated to status=COMPLETED
7. Audit log record created (no PII, just metadata: "user X erased at time T")
```

**30-day completion target**: GDPR requires erasure within one month. The saga must complete within 30 days; if a service fails to ack, an automatic retry with exponential backoff fires. After 7 days of retries, an alert is raised for manual intervention.

**Backup handling**: GDPR regulators accept that backup archives do not require immediate destruction. Backups are tagged with a list of erased account IDs; during the next restore/rotation cycle, those records are excluded. Backup retention is set to 30 days maximum.

**Immutable audit logs**: The OpenTelemetry trace for each erasure saga is preserved (no PII in trace, only correlation IDs). Event sourcing records for erased accounts have their payload fields zeroed (tombstone event pattern) while preserving the event skeleton for ledger integrity.

**Testability**: Erasure saga is tested end-to-end in a GDPR integration test suite: create a user, generate orders/holdings, submit erasure request, assert no PII remains in any service database within the SLA window.

### 6.3 COBOL Legacy Settlement Adapter

The COBOL settlement system uses fixed-width file exchange on a batch schedule. The Settlement Service bridges this via a dedicated **Anti-Corruption Layer (ACL)**.

**Architecture**:

```
[Settlement Service]
       │
       │ (internal domain events: SettlementBatchReady)
       ▼
[COBOL Adapter Module]  ─── writes ──→  [Fixed-Width File: SETTLE_YYYYMMDD.DAT]
                                                  │
                                       [Shared Storage Volume or SFTP]
                                                  │
                                       [COBOL Settlement System]
                                                  │ (writes result file)
                                       [Fixed-Width File: SETTLE_YYYYMMDD_RESULT.DAT]
                                                  │
[COBOL Adapter Module] ←── reads ────────────────┘
       │
       │ (translates to domain events: SettlementCompleted / SettlementFailed)
       ▼
[Settlement Service] → publishes to Kafka
```

**File Format Details**:
- Input to COBOL: Fixed-width records, one per order. Fields: `ORDER_ID (18)`, `SYMBOL (8)`, `QUANTITY (12,2)`, `PRICE (12,4)`, `ORDER_TYPE (1: B/S)`, `ACCOUNT_REF (20)`, `TIMESTAMP (14: YYYYMMDDHHMMSS)`.
- Output from COBOL: Same record layout with appended `STATUS (1: C/F)` and `SETTLEMENT_AMOUNT (15,4)` fields.
- EBCDIC encoding handled by adapter (Java's `Charset.forName("IBM037")`).

**Kubernetes CronJob** triggers the adapter at market close (configurable via env var `SETTLEMENT_CRON`):

```yaml
apiVersion: batch/v1
kind: CronJob
metadata:
  name: settlement-batch
spec:
  schedule: "0 17 * * 1-5"   # 5PM weekdays (market close)
  jobTemplate:
    spec:
      template:
        spec:
          containers:
            - name: settlement-adapter
              image: daytrader/settlement-adapter:latest
              env:
                - name: COBOL_FILE_PATH
                  value: /mnt/settlement/
```

**Error handling**: If the COBOL system does not produce a result file within a configurable window (default: 4 hours), the adapter publishes a `SettlementTimedOut` event, alerting operations. Manual re-run is supported via `POST /settlements/retry/{date}`.

**Maintainability Note**: The COBOL file format spec is encoded as a **data object model** in the adapter (not scattered across parsing code), with a corresponding test fixture of known-good fixed-width records. Any format change requires updating the model and regenerating the test fixtures — a single, auditable change point.

### 6.4 Zero-Downtime Migration

**Core mechanism**: Strangler Fig + Istio traffic splitting (see §5).

**Database migration zero-downtime**:
- Schema changes to the monolith's database during the transition period use **expand-contract migrations**:
  - **Expand**: Add new column/table (backward compatible).
  - **Contract**: Remove old column/table only after all code using it is removed from production.
- Flyway manages all migrations; no manual SQL.

**Session continuity**: User sessions during monolith → IdentityService cutover are preserved by converting existing session cookies to JWTs with the same TTL. A 2-week overlap period keeps both session stores active.

**Rollback at any phase**: Istio VirtualService changes are under version control. Any phase can be rolled back by applying the previous VirtualService manifest. The monolith remains deployed until Phase 7.

### 6.5 Kubernetes + Istio Observability Stack

**Health Checks** (all services):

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
  initialDelaySeconds: 5
  periodSeconds: 5
```

`/health/ready` checks: database connectivity, Kafka consumer lag (< threshold), Redis availability (for Quote Service). If any dependency is unhealthy, readiness fails and the pod is removed from load balancing without killing it.

**Circuit Breakers** (Istio DestinationRule):

```yaml
apiVersion: networking.istio.io/v1alpha3
kind: DestinationRule
metadata:
  name: order-service-cb
spec:
  host: order-service
  trafficPolicy:
    outlierDetection:
      consecutiveGatewayErrors: 5
      interval: 30s
      baseEjectionTime: 30s
      maxEjectionPercent: 50
```

**Distributed Tracing** (OpenTelemetry):
- OpenTelemetry Java Agent injected via Kubernetes admission webhook (OTel Operator).
- Istio sidecar (Envoy) generates network-level traces; application code generates business-level spans.
- Traces correlated via W3C `traceparent` header propagation through Kafka message headers.
- Backend: Jaeger (deployed per cluster) with cross-region trace correlation via shared trace IDs.
- Business-critical spans: `OrderService.placeOrder`, `IdentityService.erasureRequest`, `QuoteService.priceUpdate`.

---

## 7. Deployment Architecture (Kubernetes + Istio)

### 7.1 Cluster Topology

```
┌─────────────────────────────────────────────────────────────────┐
│                   Global Load Balancer (GeoDNS)                  │
└──────────────────────┬────────────────────────────┬─────────────┘
                       │                            │
        ┌──────────────▼──────────────┐  ┌──────────▼──────────────────┐
        │   US-East Cluster           │  │   EU-West Cluster            │
        │   (Primary)                 │  │   (GDPR boundary)            │
        │   All services              │  │   All services + EU-only DBs │
        │   Kafka primary (quotes)    │  │   Kafka replica              │
        └──────────────┬──────────────┘  └──────────┬──────────────────┘
                       │                            │
                  ┌────▼────────────────────────────▼───┐
                  │           APAC Cluster               │
                  │   All services (read-heavy)           │
                  │   Kafka replica (quotes only)         │
                  └──────────────────────────────────────┘
```

**Data residency enforcement**:
- EU user JWT claims include `region: eu-west`.
- Istio `EnvoyFilter` inspects JWT claim and routes EU user requests to EU-West cluster services.
- EU-West PostgreSQL databases have network policies denying replication to non-EU clusters for PII tables.

### 7.2 Service Mesh (Istio) Policies

| Policy | Scope | Purpose |
|---|---|---|
| mTLS (STRICT mode) | All services | Encryption + service identity, no plaintext allowed |
| JWT authentication | All public endpoints | Identity Service issues tokens; Istio validates |
| AuthorizationPolicy | Service-to-service | Quote Service cannot call Order Service (unnecessary coupling) |
| Circuit breaker (DestinationRule) | All services | Automatic isolation of failing services |
| Rate limiting | Quote WebSocket endpoints | Prevent single client from overwhelming stream |
| Traffic mirroring | Canary phases | Mirror monolith traffic to new service (shadow mode) |

### 7.3 GitOps Deployment

All Kubernetes manifests and Istio configs are managed in a dedicated `daytrader-k8s` GitOps repository. ArgoCD watches the repository and applies changes. This means:
- Every traffic split change (VirtualService) is a pull request with review.
- Rollback = revert commit in GitOps repo.
- Audit trail of all traffic routing decisions.

---

## 8. Implementation Sequencing

### 8.1 Team Structure

Three squads working in parallel after Phase 0:
- **Squad A**: Quote Service + Market Sim (no PII, no compliance complexity, fast feedback)
- **Squad B**: Identity Service + GDPR machinery
- **Squad C**: Order Service + Portfolio Service (can start after Squad B has Identity Service API stable)

Settlement Service is owned by a dedicated **Legacy Integration** sub-team (Squad D), starting after Order Service is live (needs order data contracts).

### 8.2 Timeline (42 Weeks)

```
Weeks  1- 3: Phase 0 — Observability, Kafka, Istio proxy
Weeks  4- 8: Phase 1 — Quote Service (Squad A)
Weeks  9-14: Phase 2 — Identity Service (Squad B) [parallel with Phase 1 tail]
Weeks 15-20: Phase 3 — Order Service (Squad C)
Weeks 21-26: Phase 4 — Portfolio Service (Squad C, post-Order)
Weeks 27-34: Phase 5 — Settlement + COBOL Adapter (Squad D)
Weeks 35-38: Phase 6 — Market Sim Service (Squad A)
Weeks 39-42: Phase 7 — Monolith decommission + data migration
```

### 8.3 Definition of Done Per Phase

Each phase is considered complete when:
1. New service handles 100% of its traffic routes (no fallback to monolith for those routes).
2. Error rate ≤ monolith baseline for same operations.
3. P99 latency ≤ monolith baseline + 10ms tolerance.
4. All unit tests pass, integration tests pass.
5. OpenTelemetry traces showing end-to-end spans for all new service paths.
6. Runbook for rollback documented and rehearsed.
7. For PII services: GDPR data residency verified by automated test.

---

## 9. Risk Mitigation

### 9.1 Risk Register

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Saga compensation failures (lost orders) | Medium | High | Idempotent consumers + dead-letter queues + human-review queue for stuck sagas. All saga state persisted to DB, never in-memory only. |
| Quote latency spikes during Kafka replication | Medium | Medium | Regional Redis cache absorbs latency spikes. Stale-while-revalidate pattern. SLO alert at 80ms (before 100ms breach). |
| COBOL system format change breaks adapter | Low | High | Adapter unit tests use golden-file fixtures. Any format change fails tests immediately. Require COBOL team sign-off before deployment. |
| GDPR erasure incomplete (missed service) | Low | Critical | Erasure saga has explicit ACK from every PII-holding service. Missing ACK = saga remains IN_PROGRESS = automated alert. Quarterly erasure audit. |
| Monolith and microservice double-writes diverge | Medium | High | Shadow mode comparison (Istio mirror) before any cutover. Automated reconciliation queries compare counts + checksums. |
| Team knowledge silos (squad owns only one service) | Medium | Medium | Architecture decision records (ADRs) for all key decisions. Each squad rotates one member per quarter. |
| Over-engineering (too many services too fast) | Medium | Medium | Explicit review gate after Phase 2: re-evaluate whether proposed decomposition matches actual team velocity and operational overhead. |

### 9.2 Escape Hatches

- **Feature flags** (LaunchDarkly or Unleash): Each phase has a per-service kill switch. If `QUOTE_SERVICE_ENABLED=false`, all quote traffic routes to monolith regardless of VirtualService config.
- **Canary analysis automation**: Flagger (Istio-native canary controller) automates metric comparison between canary and monolith. Auto-rollback if error rate exceeds threshold.
- **Data reconciliation job**: A daily job compares key counts and checksums between monolith tables and microservice databases during the co-existence period. Alerts on any divergence.

---

## 10. Maintainability Assessment

This section provides the explicit structural quality review requested — covering modularity, reusability, analyzability, and testability of the proposed architecture.

### 10.1 Modularity

**Strengths**:
- Each service has a single, named bounded context. The `Quote Service` never touches order logic; the `Order Service` never touches portfolio logic. Boundaries are enforced by separate databases and separate deployable artifacts — not just packages or modules within a monolith.
- Within each service, the internal structure follows a clean layered architecture: `api/` (HTTP handlers) → `domain/` (business logic, pure functions) → `infrastructure/` (DB, Kafka, Redis). Changes to the database layer do not touch the domain layer.
- The COBOL adapter is isolated in a sub-module of Settlement Service with a stable internal API (`CobolSettlementAdapter` interface). If the COBOL system is ever replaced, only the adapter implementation changes — the Settlement Service domain logic is untouched.

**Weaknesses / Risks**:
- **Saga coupling**: The Buy Order saga ties together Identity, Order, and Portfolio services. While implemented through events (loose coupling), the business invariant "an order cannot complete without a sufficient balance" creates an implicit ordering dependency between those services. If any service's event schema changes, the saga participants must be updated in sync. This is a **hidden coupling point** — mitigated by a contract registry (AsyncAPI specs for all Kafka topics) but cannot be fully eliminated.
- **Shared infrastructure libraries**: OpenTelemetry configuration, JWT verification, and Kafka producer wrappers will likely end up in shared libraries. If these grow to include domain concerns (e.g., a shared `Account` type), they become a coupling vector. Strict governance rule: shared libraries contain ONLY infrastructure concerns, never domain types.
- **Settlement Service dual responsibility**: Settlement Service contains both domain logic (settlement calculation) and infrastructure (COBOL file I/O). Over time, if settlement logic grows, the service risks becoming a mini-monolith. Explicit module separation within the service (not just packages but independent Maven/Gradle modules) prevents this.

### 10.2 Reusability

**Strengths**:
- Quote Service's price feed is consumed by Portfolio Service (for valuation) and Market Sim Service (as input). The `QuotePriceUpdated` Kafka event is the single canonical source — no point-to-point API calls. New consumers can subscribe without any change to Quote Service.
- The CQRS read-model pattern in Portfolio Service is reusable: if a new "Account Dashboard" service needs aggregated portfolio data, it subscribes to the same events and builds its own projection — no API call to Portfolio Service required.
- The JWT-based identity model is reusable: any new service joins the mesh and Istio validates JWTs automatically. No code changes needed.

**Weaknesses / Risks**:
- **Erasure orchestration is Identity-Service-specific**: The erasure saga orchestrator lives in Identity Service. If a future service (e.g., a new "Notifications Service") also holds PII, it must register as a participant in Identity Service's erasure flow. This is a **controlled coupling point** — intentional, but it means Identity Service becomes the GDPR orchestration hub. Document this explicitly so future teams know to register new PII-holding services here.
- **No service catalog enforced**: Without a service catalog or registry enforcing "who owns what data", future teams may build new services that duplicate data already owned by another service (e.g., caching account balance in Order Service's DB). A data ownership document + automated lint rule (no foreign-key-like concepts in service APIs pointing to another service's primary key) would mitigate this.

### 10.3 Analyzability

**Strengths**:
- OpenTelemetry distributed tracing provides end-to-end request visibility. A single user action (e.g., "buy 100 shares of AAPL") produces a trace spanning Order Service, Identity Service, and Portfolio Service — visible in Jaeger as a single waterfall.
- The NDJSON-structured logging format (compatible with the existing `monitor-sessions.sh` tooling) is consistent across all services. Log aggregation (e.g., Loki, ELK) produces uniform search results.
- Each service exposes a `/metrics` endpoint (Prometheus format). Grafana dashboards are pre-built for: order throughput, quote latency distribution, portfolio revaluation lag, saga completion rate, GDPR erasure SLA compliance.
- GitOps history (ArgoCD) provides a full audit trail of every deployment and traffic routing change.

**Weaknesses / Risks**:
- **Saga observability gap**: Choreography-based sagas (like the Buy Order saga) are difficult to visualize holistically. A distributed trace shows individual spans but does not show "saga is stuck at step 3 waiting for BalanceDebited". A dedicated saga state table (persisted in Order Service DB) with a status dashboard partially addresses this.
- **Cross-region trace correlation**: Traces from APAC Quote Service and US-East Order Service share a `trace_id` but are stored in separate regional Jaeger instances. Cross-region trace stitching requires a centralized trace aggregator (e.g., Tempo with cross-cluster query). Without this, debugging a latency issue in a cross-region request requires querying multiple Jaeger instances manually.
- **Event schema versioning**: As Kafka event schemas evolve, old events in the topic become a compatibility burden. Without a schema registry (Confluent Schema Registry or AWS Glue), consumers may silently fail on schema evolution. **Required**: every Kafka topic must have a registered Avro or Protobuf schema with compatibility mode set to `BACKWARD`.

### 10.4 Testability

**Strengths**:
- Domain logic in each service is in pure functions (no I/O in the domain layer). Commission calculation, order validation, portfolio valuation — all are deterministic functions testable with plain unit tests, no database or network required.
- The COBOL adapter is testable with golden-file tests: fixed-width input byte array → expected Java domain object, and vice versa. No COBOL runtime needed in CI.
- The Outbox Pattern is testable: a unit test can verify that a `buy()` call writes both to the `orders` table and the `outbox` table in a single transaction, without needing a live Kafka cluster.
- CQRS read-model projections are testable in isolation: feed a stream of `OrderCompleted` events into the projection function; assert the resulting `portfolio_snapshot` is correct. No HTTP calls, no databases.
- The erasure saga orchestrator in Identity Service has a clearly defined state machine (IN_PROGRESS → COMPLETED / FAILED). State transitions are testable as unit tests against the state machine; integration tests verify the cross-service ack flow.

**Weaknesses / Risks**:
- **Integration test complexity**: As the number of services grows, the integration test environment must run all of them. Without a well-managed local Docker Compose or Testcontainers setup, integration tests become slow and flaky. **Recommendation**: each service's integration tests should mock all *other* services (using WireMock or similar) and test only its own interactions with its database and Kafka. True end-to-end tests are reserved for a dedicated E2E test suite run in a staging environment.
- **Saga testing is inherently complex**: Testing the full Buy Order saga requires all three services running simultaneously. Consider a contract-testing approach (Pact): each service publishes its expectations of consumed events; producers verify their events satisfy consumer contracts. This replaces full-service integration tests with lightweight contract verification.
- **Latency SLO testing requires multi-region setup**: The <100ms quote streaming SLO can only be tested in a realistic multi-region environment. In CI (single region), only the within-region latency can be validated. A periodic scheduled test against a multi-region staging environment must cover the full cross-region latency budget.

### 10.5 Summary: Highest-Risk Coupling Points

These are the decisions in this plan most likely to make future changes **disproportionately expensive**:

| Coupling Point | Risk | Recommended Guardrail |
|---|---|---|
| Saga event schema contracts between Order/Identity/Portfolio | High — schema change breaks multiple services | AsyncAPI schema registry + Pact contract tests + `BACKWARD` Kafka schema compatibility |
| Identity Service as GDPR erasure orchestrator hub | Medium — every new PII service must hook into Identity Service | Document the "GDPR service registry" as a first-class ADR; automate lint check for unregistered PII-holding services |
| Settlement Service COBOL file format coupling | Medium — format changes are out-of-band | Golden-file unit tests + mandatory COBOL team PR review for adapter changes |
| Quote Service → Portfolio Service event fan-out at scale | Medium — high-frequency price events drive portfolio revaluation at high write rate | Rate-limit portfolio snapshot updates (e.g., batch per 1-second window, not per event); configurable debounce |
| Shared infrastructure libraries | Low-Medium — risk of domain logic creeping in | Automated dependency-graph lint rule: no `daytrader-domain-*` imports in `daytrader-shared-*` |

---

## Appendix A: Technology Stack Summary

| Component | Technology | Justification |
|---|---|---|
| Service runtime | Java 21 + Spring Boot 3 | LTS, virtual threads for I/O efficiency, familiar to Java EE teams |
| Service mesh | Istio 1.22+ | mTLS, circuit breaker, traffic management, JWT validation |
| Event bus | Apache Kafka 3.7 | High-throughput, durable, replay capability for CQRS/event sourcing |
| Database | PostgreSQL 16 | ACID guarantees, JSONB for flexible schemas, strong Java ecosystem |
| Cache | Redis 7 | Low-latency quote cache, session store during transition |
| Outbox relay | Debezium 2.7 | CDC from PostgreSQL; reliable event publishing without distributed TX |
| Schema registry | Confluent Schema Registry | Avro schema versioning + compatibility enforcement for Kafka topics |
| Tracing | OpenTelemetry + Jaeger | Vendor-neutral; Istio-native integration |
| Metrics | Prometheus + Grafana | Industry standard; Istio generates metrics automatically |
| CD/GitOps | ArgoCD + Flagger | Declarative deployments; automated canary analysis + rollback |
| Secret management | HashiCorp Vault | Centralized secrets; dynamic DB credentials; no secrets in env vars |
| API gateway | Istio Ingress Gateway | Already part of stack; avoids adding another component |

---

## Appendix B: AsyncAPI Event Catalog (Excerpt)

```yaml
# quote-prices topic
asyncapi: '2.6.0'
channels:
  quote-prices:
    subscribe:
      message:
        payload:
          type: object
          required: [eventId, symbol, price, timestamp]
          properties:
            eventId:    { type: string, format: uuid }
            symbol:     { type: string, maxLength: 10 }
            price:      { type: number, format: double }
            change:     { type: number, format: double }
            volume:     { type: integer }
            timestamp:  { type: string, format: date-time }

# order-events topic
asyncapi: '2.6.0'
channels:
  order-events:
    subscribe:
      message:
        oneOf:
          - $ref: '#/components/messages/OrderPlaced'
          - $ref: '#/components/messages/OrderCompleted'
          - $ref: '#/components/messages/OrderFailed'
          - $ref: '#/components/messages/OrderCancelled'
```

All topics are registered in the Confluent Schema Registry with `BACKWARD` compatibility mode. Breaking changes (field removal, type changes) require a new topic version and a migration window.

---

*Sources consulted:*
- [DayTrader 7 GitHub (WASdev)](https://github.com/WASdev/sample.daytrader7)
- [Strangler Fig on GKE with Istio](https://oneuptime.com/blog/post/2026-02-17-how-to-implement-the-strangler-fig-pattern-to-migrate-monoliths-to-microservices-on-gke/view)
- [AWS Strangler Fig Prescriptive Guidance](https://docs.aws.amazon.com/prescriptive-guidance/latest/modernization-decomposing-monoliths/strangler-fig.html)
- [GDPR-Ready Microservices Framework (DZone)](https://dzone.com/articles/gdpr-ready-microservices-framework)
- [GDPR Article 17 Right to Erasure](https://gdpr-info.eu/art-17-gdpr/)
- [From Mainframe to Microservice: Modernizing COBOL](https://dev.to/semperfitodd/from-mainframe-to-microservice-modernizing-cobol-data-processing-blf)
- [OpenTelemetry + Istio Integration Guide](https://www.servicenow.com/community/cloud-observability-blog/guide-to-distributed-tracing-with-istio-and-opentelemetry/ba-p/2691762)
- [microservices.io: Saga Pattern](https://microservices.io/patterns/data/saga.html)
- [microservices.io: Event Sourcing](https://microservices.io/patterns/data/event-sourcing.html)
- [Enterprise Integration Patterns: File Transfer](https://www.enterpriseintegrationpatterns.com/patterns/messaging/FileTransferIntegration.html)
- [Istio Distributed Tracing with OpenTelemetry](https://istio.io/latest/docs/tasks/observability/distributed-tracing/opentelemetry/)
