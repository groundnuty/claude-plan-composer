# Plan

## DayTrader 7 Monolith-to-Microservices Migration Plan
### Maintainability Lens: Modularity, Reusability, Analyzability, Testability

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Current Architecture Analysis](#2-current-architecture-analysis)
3. [Service Decomposition Strategy](#3-service-decomposition-strategy)
4. [Data Strategy](#4-data-strategy)
5. [Real-Time Streaming Architecture](#5-real-time-streaming-architecture)
6. [GDPR Compliance Design](#6-gdpr-compliance-design)
7. [Legacy COBOL Integration Layer](#7-legacy-cobol-integration-layer)
8. [Zero-Downtime Migration: Strangler Fig Execution](#8-zero-downtime-migration-strangler-fig-execution)
9. [Kubernetes + Istio Deployment Architecture](#9-kubernetes--istio-deployment-architecture)
10. [Implementation Sequencing](#10-implementation-sequencing)
11. [Risk Mitigation](#11-risk-mitigation)
12. [Maintainability Assessment](#12-maintainability-assessment)
13. [Appendix: Decision Record](#13-appendix-decision-record)

---

## 1. Executive Summary

Apache DayTrader 7 is a Java EE 7 benchmark application with well-understood business domains but significant coupling in its current monolithic form. This plan decomposes the system into **six bounded-context microservices**, introduces an **event-driven backbone** for market data streaming and settlement, and executes a **strangler fig migration** that keeps the trading platform online throughout the transition.

The five non-functional constraints — regional real-time streaming, GDPR, COBOL settlement integration, zero downtime, and Kubernetes/Istio targeting — significantly shape every architectural decision and are treated as first-class design drivers rather than afterthoughts.

**Maintainability is the primary evaluation lens.** Every section includes explicit analysis of modularity, reusability, analyzability, and testability trade-offs. Tightly coupled components and decisions that will make future changes disproportionately expensive are called out explicitly.

**Recommended target state:** Six microservices on Kubernetes/Istio, event-driven via Apache Kafka, with per-service databases, an Istio-managed traffic split for gradual cutover, and a dedicated settlement adapter for the COBOL boundary.

---

## 2. Current Architecture Analysis

### 2.1 Module Inventory and Responsibilities

| Module | Primary Responsibility | Coupling Risk |
|--------|----------------------|---------------|
| `daytrader-ee7-ejb` | EJB session beans (TradeSLSBBean, TradeJPADirect, TradeJDBCDirect), entity beans (AccountDataBean, HoldingDataBean, OrderDataBean, QuoteDataBean), trade operations | **HIGH** — monolithic transaction boundary spans all domains |
| `daytrader-ee7-web` | Servlets (TradeServletAction), JSPs, REST endpoints (`/trade/`), WebSockets (broadcast) | **MEDIUM** — UI and REST mixed; REST is the natural seam for extraction |
| `daytrader-ee7-wlpcfg` | OpenLiberty `server.xml`, datasource config, JVM tuning | **LOW** standalone, but encodes runtime assumptions |
| `daytrader-ee7` | Maven parent POM, shared dependency management | **LOW** |
| `sample.daytrader7` | Root aggregator, integration test wiring | **MEDIUM** — integration tests cross module boundaries |

### 2.2 Business Domain Map

Drawing from the codebase's entity and service naming:

```
┌─────────────────────────────────────────────────────────────────┐
│                        DayTrader Monolith                       │
│                                                                 │
│  ┌─────────────┐  ┌─────────────┐  ┌──────────────────────┐   │
│  │  Account     │  │  Portfolio  │  │   Order Processing   │   │
│  │  Management  │  │  Tracking   │  │   (Buy / Sell)       │   │
│  └──────┬──────┘  └──────┬──────┘  └──────────┬───────────┘   │
│         │                │                      │               │
│  ┌──────▼──────────────────────────────────────▼──────────┐   │
│  │              Shared Relational Database                  │   │
│  │  (ACCOUNT, ACCOUNTPROFILE, HOLDING, ORDERS, QUOTE)       │   │
│  └──────────────────────────────────────────────────────────┘   │
│         │                                                        │
│  ┌──────▼──────┐  ┌─────────────┐                              │
│  │  Quote /     │  │  Market     │                              │
│  │  Market Data │  │  Simulation │                              │
│  └─────────────┘  └─────────────┘                              │
└─────────────────────────────────────────────────────────────────┘
```

### 2.3 Coupling Hot-Spots

1. **Cross-domain transactions**: `TradeSLSBBean.buy()` and `sell()` touch `ORDERS`, `HOLDING`, and `ACCOUNT` tables in a single JTA transaction. This is the most expensive coupling to break — it requires eventual consistency design.
2. **Shared `TradeConfig` static state**: Global configuration (number of users, quotes, publish frequency) is read from static fields shared across all EJBs. Any service extraction must replicate or externalize this config.
3. **Quote price update → account valuation cascade**: `QuoteDataBean.price` changes drive `HoldingDataBean.purchasePrice` comparisons; this implicit dependency is not modelled as an explicit event.
4. **WebSocket broadcast in `TradeWebSocketServlet`**: The broadcast server depends on an in-memory `BroadcastList` that grows unboundedly — it does not scale beyond a single JVM without a pub-sub backbone.
5. **Benchmark mode entanglement**: `TradeServletAction.runModeSpecific()` and the market-simulation paths are interleaved with production logic, making it hard to isolate and test business logic independently.

---

## 3. Service Decomposition Strategy

### 3.1 Bounded Context to Service Mapping

Six services are identified. The split follows Domain-Driven Design bounded contexts, prioritizes independent deployability, and reflects the independent scaling goals stated in the requirements.

```
┌──────────────────────────────────────────────────────────────────────┐
│                        Target Microservices                          │
│                                                                      │
│  account-service     portfolio-service     order-service            │
│  quote-service       market-sim-service    settlement-adapter        │
│                                                                      │
│  All services communicate via:                                       │
│    - Synchronous: REST/gRPC (query, command)                        │
│    - Asynchronous: Kafka topics (events, market data)               │
└──────────────────────────────────────────────────────────────────────┘
```

### 3.2 Service Specifications

#### 3.2.1 `account-service`

**Responsibility**: User registration, authentication, profile management, account balance.

**Source mapping**: `AccountDataBean`, `AccountProfileDataBean`, account-related methods in `TradeSLSBBean` (`register()`, `getAccountData()`, `getAccountProfileData()`, `updateAccountProfile()`).

**API surface**:
- `POST /accounts` — register
- `GET /accounts/{userId}` — profile + balance
- `PUT /accounts/{userId}/profile` — update profile
- `POST /accounts/{userId}/login` + `POST /accounts/{userId}/logout`

**Data owned**: `ACCOUNT`, `ACCOUNTPROFILE` tables (migrated to dedicated schema).

**GDPR note**: This service is the primary controller for EU user data; it must be deployed in the EU-West region and must implement the right-to-erasure API.

**Scaling profile**: Moderate. Login traffic spikes at market open; read-heavy otherwise.

**Emits events**: `AccountRegistered`, `AccountDeleted`, `ProfileUpdated`

**Consumes events**: `OrderSettled` (to update balance after settlement)

---

#### 3.2.2 `portfolio-service`

**Responsibility**: Holdings management — what a user owns, at what purchase price, and current market value.

**Source mapping**: `HoldingDataBean`, `getHoldings()`, `getHolding()` in `TradeSLSBBean`.

**API surface**:
- `GET /portfolios/{userId}/holdings` — list holdings
- `GET /portfolios/{userId}/holdings/{holdingId}` — single holding
- `GET /portfolios/{userId}/summary` — aggregate value (calls quote-service for current prices)

**Data owned**: `HOLDING` table.

**GDPR note**: Holds trading history for EU users — must support erasure. Erasure anonymises rather than hard-deletes for audit trail integrity (pseudonymisation).

**Scaling profile**: Read-heavy; high fan-out on market-open dashboard loads.

**Emits events**: (none directly; updated by order-service events)

**Consumes events**: `OrderCompleted` (create/update holding), `AccountDeleted` (GDPR erasure)

---

#### 3.2.3 `order-service`

**Responsibility**: Order lifecycle — place buy/sell, track order status, confirm completion.

**Source mapping**: `OrderDataBean`, `buy()`, `sell()`, `completeOrder()`, `cancelOrder()`, `getOrders()` in `TradeSLSBBean`.

**API surface**:
- `POST /orders` — place order (buy/sell)
- `GET /orders/{orderId}` — order status
- `GET /orders?userId={id}` — order history

**Data owned**: `ORDERS` table.

**GDPR note**: Order history for EU users. Subject to erasure (anonymisation after 7-year regulatory hold period).

**Scaling profile**: **Highest write throughput**; this is the primary scaling target. Must be independently scalable.

**Critical design decision — eventual consistency**: The original `buy()` method deducted balance, created an order record, and updated holdings atomically. After decomposition, this must use a **saga pattern** (choreography-based):
1. `order-service` creates order (status=OPEN), publishes `OrderPlaced`
2. `account-service` consumes `OrderPlaced`, reserves funds, publishes `FundsReserved` or `InsufficientFunds`
3. On `FundsReserved`: `order-service` marks order COMPLETE, publishes `OrderCompleted`
4. `portfolio-service` consumes `OrderCompleted`, creates/updates holding
5. On `InsufficientFunds`: `order-service` marks order CANCELLED, publishes `OrderCancelled`; `account-service` releases reservation

**Emits events**: `OrderPlaced`, `OrderCompleted`, `OrderCancelled`

**Consumes events**: `FundsReserved`, `InsufficientFunds`, `OrderSettled`

---

#### 3.2.4 `quote-service`

**Responsibility**: Stock quote data — current prices, price history, price updates.

**Source mapping**: `QuoteDataBean`, `getQuote()`, `getMarketSummary()`, `updateQuotePriceVolume()` in `TradeSLSBBean`.

**API surface**:
- `GET /quotes/{symbol}` — current quote
- `GET /quotes` — bulk quotes (for market summary)
- `PUT /quotes/{symbol}/price` — internal price update (from market-sim)
- `GET /quotes/{symbol}/stream` — SSE endpoint for real-time streaming

**Data owned**: `QUOTE` table (replicated across regions for read performance).

**Real-time constraint**: This service must satisfy the <100ms regional latency budget for quote updates. See Section 5.

**Scaling profile**: **Highest read throughput**; must be independently scalable. Quote reads dominate DayTrader benchmark traffic.

**Emits events**: `QuoteUpdated` (Kafka topic `market-data`, partitioned by symbol)

**Consumes events**: `PriceChangeSimulated` (from market-sim-service)

---

#### 3.2.5 `market-sim-service`

**Responsibility**: Market simulation — drives automated buy/sell activity, price fluctuations for benchmarking.

**Source mapping**: `TradeBuildDB`, `MarketSummaryDataBean`, `TradeConfig.publishQuotePriceChange()`, simulation-mode logic in `TradeServletAction`.

**API surface**:
- `POST /simulation/start` — start simulation run
- `POST /simulation/stop`
- `GET /simulation/status`

**Notes**: This service is only used in benchmark/test mode. It should be deployable as an optional component (feature-flagged at deploy time). It must not be deployed in production EU regions handling real user data.

**Emits events**: `PriceChangeSimulated`

**Consumes events**: (none)

---

#### 3.2.6 `settlement-adapter`

**Responsibility**: Bridge between the microservices world and the COBOL settlement system. See Section 7.

---

### 3.3 API Gateway

An API gateway (Kong or Istio `VirtualService`/`Gateway` CRD) sits in front of all services and handles:
- Authentication token validation (JWT)
- Rate limiting
- Request routing to the appropriate service
- Backwards-compatible URL rewriting during strangler fig transition (old `/trade/*` URLs routed to appropriate new services)

---

## 4. Data Strategy

### 4.1 Database-per-Service

Each service owns its data exclusively. No service may query another service's database directly.

| Service | Owned Tables | Recommended DB |
|---------|-------------|----------------|
| account-service | ACCOUNT, ACCOUNTPROFILE | PostgreSQL (ACID, EU-only replica for GDPR) |
| portfolio-service | HOLDING | PostgreSQL |
| order-service | ORDERS | PostgreSQL (write-heavy; consider CockroachDB for horizontal scale) |
| quote-service | QUOTE | PostgreSQL primary + Redis cache for read path; read replicas per region |
| market-sim-service | (in-memory sim state only) | — |
| settlement-adapter | SETTLEMENT_STAGING | PostgreSQL |

### 4.2 Data Migration Approach

The strangler fig requires that during transition, the monolith and extracted services temporarily share data — or the monolith is updated to call the new services. **The preferred approach is the latter** (API-based integration during transition), because it avoids dual-write complexity. Steps:

1. Extract service and stand it up with its own database (populated from a one-time snapshot + CDC catch-up).
2. Update the monolith to call the new service's API for that domain instead of querying the database directly.
3. Once all monolith code paths use the API, the monolith's direct DB access for that table is removed.
4. Repeat for the next service.

**Change Data Capture (CDC)**: Use Debezium with the monolith's PostgreSQL to publish table changes to Kafka during the transition window. New services consume this stream to keep their databases in sync until cutover is complete.

### 4.3 The Cross-Domain Transaction Problem

The most expensive data strategy decision is eliminating the single JTA transaction that spans account + order + holding. The saga pattern described in Section 3.2.3 is the chosen mechanism.

**Maintainability implication**: Sagas are operationally harder to reason about than ACID transactions. A **saga orchestrator** (lightweight state machine in `order-service`) is preferred over choreography alone, because orchestration makes the saga state explicit and observable — critical for debugging production incidents and writing deterministic tests. Pure choreography via events is more modular but harder to trace.

### 4.4 Event Schema Registry

All Kafka events must be registered in a **schema registry** (Confluent Schema Registry or Apicurio). Events use Avro or Protobuf. This is non-negotiable for maintainability: without a schema registry, event contract drift between producer and consumer services becomes invisible until runtime.

---

## 5. Real-Time Streaming Architecture

### 5.1 Requirement Recap

Market data (quote price updates) must reach 3 regional data centers (US-East, EU-West, APAC) with <100ms end-to-end latency within a region.

### 5.2 Architecture

```
market-sim-service / external feed
        │
        ▼
 Kafka topic: market-data
 (partitioned by symbol, 64 partitions)
        │
   ┌────▼────────────────────────────────┐
   │  MirrorMaker 2 (Kafka replication)  │
   │  US-East ←→ EU-West ←→ APAC        │
   └─────────────────────────────────────┘
        │
        ▼ (per region)
 quote-service (regional replicas)
        │
        ▼
 Redis Pub/Sub (in-region, for SSE fan-out)
        │
        ▼
 Client SSE connections (<100ms budget)
```

**Latency budget breakdown** (within a region):
- Kafka consumer lag target: <20ms
- Redis pub/sub: <5ms
- SSE delivery: <10ms
- Network within region: <10ms
- **Total: ~45ms** — comfortable margin against 100ms budget

**Cross-region replication**: Kafka MirrorMaker 2 replicates the `market-data` topic across regions. Cross-region latency (US-East to EU-West ~80ms, to APAC ~160ms) means the 100ms guarantee applies **within a region only** — which is consistent with the stated requirement.

### 5.3 Quote Service Read Path

The hot path for quote reads uses Redis as a read-aside cache per region:
1. `quote-service` consumer writes each `QuoteUpdated` event to Redis (key: symbol).
2. `GET /quotes/{symbol}` reads from Redis first; falls back to PostgreSQL on cache miss.
3. SSE endpoint subscribes to Redis Pub/Sub channel per symbol.

**Maintainability note**: The Redis cache introduces a second source of truth. Cache invalidation logic must be owned exclusively by `quote-service` — no other service should write to the quote cache. This ownership boundary must be enforced by policy and documented explicitly.

---

## 6. GDPR Compliance Design

### 6.1 EU Data Residency

Services holding EU user data must be deployed exclusively in the EU-West region:
- `account-service` (EU deployment)
- `portfolio-service` (EU deployment)
- `order-service` (EU deployment)

These services may only write to EU-West databases. The Kubernetes `NodeAffinity` and `PodAntiAffinity` rules enforce this at the platform level.

### 6.2 Right to Erasure

Erasure is implemented as a saga triggered by `AccountDeleted` event:

1. `account-service` receives `DELETE /accounts/{userId}` request.
2. Validates regulatory hold: if user has open orders or unsettled trades, erasure is deferred (returns 202 Accepted + `Retry-After`).
3. On validation pass: anonymises `ACCOUNT` and `ACCOUNTPROFILE` rows (replaces PII with pseudonymous tokens), publishes `AccountDeleted` event.
4. `portfolio-service` consumes `AccountDeleted`: anonymises `HOLDING` rows for that user.
5. `order-service` consumes `AccountDeleted`: anonymises `ORDERS` rows (subject to 7-year regulatory hold — these rows are pseudonymised, not deleted).
6. Each service publishes a `DataErasureConfirmed` event with a timestamp and list of tables touched.
7. A **GDPR audit log** service (simple append-only table) records each `DataErasureConfirmed` for compliance reporting.

**Cross-region cleanup**: `AccountDeleted` is replicated across all Kafka clusters via MirrorMaker 2, ensuring APAC and US-East replicas of quote service (which holds no user PII) need no action; but if any non-EU region ever holds user data (a configuration error), the Kafka consumer in that region will also process the erasure.

### 6.3 Data Classification Tags

Every Kafka schema field must carry a classification tag (`pii=true|false`). The schema registry enforces this as a mandatory annotation. This enables automated PII scanning in CI pipelines.

---

## 7. Legacy COBOL Integration Layer

### 7.1 Settlement System Context

The COBOL settlement system:
- Runs on a mainframe on a batch schedule (end of day)
- Exchanges data via fixed-width flat files on a shared filesystem or SFTP
- Expects a specific file format: one record per completed order, fixed field widths

### 7.2 Settlement Adapter Design

```
order-service
     │
     │ publishes OrderCompleted events
     ▼
 Kafka topic: orders-completed
     │
     ▼
settlement-adapter
     │
     ├─ Consumes OrderCompleted events
     ├─ Batches events by settlement window (e.g., 16:00 ET cutoff)
     ├─ Writes fixed-width settlement file (COBOL format)
     ├─ Transfers file to SFTP endpoint / shared mount
     ├─ Polls for COBOL-produced settlement confirmation file
     ├─ Parses confirmation, publishes OrderSettled events back to Kafka
     └─ account-service / portfolio-service consume OrderSettled
```

**Settlement file format** (example fixed-width record):
```
Field         Start  Length  Type
ORDER_ID        1      12    CHAR
USER_ID        13      10    CHAR
SYMBOL         23       8    CHAR
QUANTITY       31       8    NUMERIC (zoned decimal)
PRICE          39      10    NUMERIC (implied 2 decimal places)
ORDER_TYPE     49       1    CHAR (B/S)
TRADE_DATE     50       8    CHAR (YYYYMMDD)
```

**Adapter implementation language**: Java (Spring Batch) is recommended for the adapter, since Spring Batch's chunk-oriented processing model is a natural fit for fixed-width file exchange and provides built-in retry, skip, and restart semantics.

### 7.3 Idempotency

The adapter must be idempotent: if a file is generated but the transfer fails, or if the adapter crashes after file generation but before acknowledgement, the same file must be regeneratable without duplicate records in the COBOL system. This is achieved by:
- Storing the settlement batch state in a `SETTLEMENT_STAGING` table (with idempotency key = settlement date + batch number)
- Only marking a batch COMPLETE after receiving the COBOL confirmation file

### 7.4 Maintainability of the Adapter Boundary

The COBOL format is a **fixed contract** — changes to it require coordinating with the mainframe team. This boundary is the most brittle in the entire system.

**Recommendation**: Define the fixed-width format as a versioned schema in a separate configuration file (YAML or JSON), not as hardcoded field positions in Java code. A `FieldLayout` configuration object drives both serialisation and deserialisation. When the COBOL team changes the format, only the configuration file needs updating — not the adapter logic itself.

---

## 8. Zero-Downtime Migration: Strangler Fig Execution

### 8.1 Traffic Routing Strategy

Istio `VirtualService` provides weighted routing. During migration, traffic to the old `/trade/*` URLs is split between the monolith and the new services:

```yaml
# Example: gradually shift /trade/quotes/* to quote-service
apiVersion: networking.istio.io/v1alpha3
kind: VirtualService
metadata:
  name: daytrader-routing
spec:
  hosts: ["daytrader.example.com"]
  http:
  - match:
    - uri:
        prefix: /trade/quotes/
    route:
    - destination:
        host: quote-service
        port:
          number: 8080
      weight: 10       # 10% to new service
    - destination:
        host: daytrader-monolith
        port:
          number: 9080
      weight: 90       # 90% still to monolith
```

Weights are adjusted incrementally (10% → 25% → 50% → 100%) with validation at each step.

### 8.2 Migration Phases

#### Phase 0: Foundation (Weeks 1-4)

Objective: Establish infrastructure without touching business logic.

- Deploy Kubernetes cluster with Istio
- Deploy Kafka cluster (3-broker minimum per region) with MirrorMaker 2
- Deploy schema registry
- Containerise existing DayTrader monolith; run it on Kubernetes
- Add OpenTelemetry instrumentation to the monolith (zero business logic change)
- Establish baseline performance metrics (p50, p99 latency; throughput; error rate)
- Set up CI/CD pipelines for all new services

**Validation gate**: Monolith on Kubernetes performs within 5% of baseline.

---

#### Phase 1: Extract Quote Service (Weeks 5-10)

Quote service is extracted first because:
- It has the clearest read-only contract (queries dominate)
- It satisfies the highest-priority non-functional requirement (real-time streaming)
- It has minimal write-path coupling (price updates are only from market-sim)

Steps:
1. Stand up `quote-service` with its own PostgreSQL + Redis
2. Populate via CDC from monolith's `QUOTE` table
3. Deploy Kafka `market-data` topic and connect market-sim path
4. Start Istio traffic split at 10% for quote reads
5. Compare response bodies between monolith and new service (shadow comparison)
6. Ramp to 100% over 2 weeks
7. Remove quote read paths from monolith

**Validation gate**: Quote service at 100% traffic; p99 latency ≤ monolith baseline; zero data divergence in shadow comparison.

---

#### Phase 2: Extract Account Service (Weeks 11-18)

Account service is extracted second because:
- It is GDPR-critical (must move to EU-only deployment)
- It has moderate coupling — balance updates arrive from order completion, but can be handled via events

Steps:
1. Stand up `account-service` with EU-West PostgreSQL (GDPR-compliant)
2. Populate via CDC; monolith updated to call `account-service` API for reads
3. Implement GDPR erasure saga
4. Istio traffic split for account endpoints
5. Ramp to 100%

**Validation gate**: GDPR erasure smoke test passes; account data confirmed in EU-only storage.

---

#### Phase 3: Extract Order Service (Weeks 19-28)

Order service is the most complex extraction due to the cross-domain saga.

Steps:
1. Stand up `order-service` with its own `ORDERS` table
2. Implement buy/sell saga (orchestrated, with `account-service` for fund reservation)
3. Implement `settlement-adapter` in parallel (Settlement can continue operating against monolith until cutover)
4. Deploy settlement adapter; validate against COBOL system in test environment
5. Istio traffic split for order placement; shadow compare order outcomes
6. Ramp to 100%

**Validation gate**: Saga correctness verified by chaos injection tests (kill `account-service` mid-saga; verify compensating transaction executes); settlement adapter produces correct files for a full day's simulated orders.

---

#### Phase 4: Extract Portfolio Service (Weeks 29-34)

Portfolio service is straightforward once order service is live (holdings are created/updated by `OrderCompleted` events).

Steps:
1. Stand up `portfolio-service`
2. Populate holdings via CDC catch-up
3. Portfolio service subscribes to `OrderCompleted` events
4. Istio traffic split; ramp to 100%

**Validation gate**: Portfolio values match across monolith and new service for 48 hours of parallel operation.

---

#### Phase 5: Extract Market Simulation (Weeks 35-38)

Market-sim is the lowest-risk extraction — it only affects benchmark mode.

Steps:
1. Stand up `market-sim-service`
2. Wire to `market-data` Kafka topic
3. Decommission monolith market-sim paths

---

#### Phase 6: Monolith Decommission (Weeks 39-42)

- Remove all remaining monolith Istio route weights
- Decommission monolith deployment
- Remove CDC Debezium connectors
- Archive monolith codebase

### 8.3 Rollback Policy

At every Istio traffic split step:
- Rollback = revert weight to 0% for new service, 100% for monolith
- Rollback is triggered automatically by Argo Rollouts if error rate exceeds 1% or p99 latency exceeds 150% of baseline for 5 minutes

---

## 9. Kubernetes + Istio Deployment Architecture

### 9.1 Namespace Layout

```
daytrader-system/          — Istio gateway, shared infrastructure
daytrader-account/         — account-service (EU-West only)
daytrader-portfolio/       — portfolio-service (EU-West only)
daytrader-order/           — order-service (EU-West only)
daytrader-quote/           — quote-service (all regions)
daytrader-market-sim/      — market-sim-service (non-prod only)
daytrader-settlement/      — settlement-adapter
daytrader-monolith/        — existing monolith (during transition)
```

### 9.2 Health Checks

Every service exposes:
- `GET /actuator/health/liveness` — JVM alive (Kubernetes `livenessProbe`)
- `GET /actuator/health/readiness` — DB + Kafka connection ready (Kubernetes `readinessProbe`)
- `GET /actuator/health` — full health including downstream dependencies (for Istio health checks)

### 9.3 Circuit Breakers

Istio `DestinationRule` with outlier detection provides circuit breaking at the mesh level:

```yaml
apiVersion: networking.istio.io/v1alpha3
kind: DestinationRule
metadata:
  name: order-service
spec:
  host: order-service
  trafficPolicy:
    outlierDetection:
      consecutive5xxErrors: 5
      interval: 10s
      baseEjectionTime: 30s
      maxEjectionPercent: 50
```

Application-level circuit breakers (Resilience4j) are added for Kafka producer paths, since Istio does not manage Kafka traffic.

### 9.4 Distributed Tracing (OpenTelemetry)

All services instrument with the OpenTelemetry Java Agent (zero-code instrumentation for HTTP and Kafka). Traces export to Jaeger (or Tempo). Trace context is propagated via W3C `traceparent` headers.

**Kafka tracing**: OpenTelemetry Kafka instrumentation propagates trace context in Kafka message headers, enabling end-to-end traces that span HTTP → Kafka → downstream service.

### 9.5 Resource Configuration

| Service | CPU Request | CPU Limit | Memory Request | Replicas (min/max) |
|---------|------------|-----------|---------------|-------------------|
| account-service | 250m | 1000m | 256Mi | 2/8 |
| portfolio-service | 250m | 1000m | 256Mi | 2/8 |
| order-service | 500m | 2000m | 512Mi | 3/20 |
| quote-service | 500m | 2000m | 512Mi | 3/20 |
| market-sim-service | 250m | 1000m | 256Mi | 1/2 |
| settlement-adapter | 250m | 500m | 256Mi | 1/1 (singleton) |

---

## 10. Implementation Sequencing

### Summary Timeline

```
Week  1- 4: Phase 0 — Foundation (infra, observability, containerise monolith)
Week  5-10: Phase 1 — Extract quote-service + real-time streaming
Week 11-18: Phase 2 — Extract account-service + GDPR compliance
Week 19-28: Phase 3 — Extract order-service + settlement-adapter + saga
Week 29-34: Phase 4 — Extract portfolio-service
Week 35-38: Phase 5 — Extract market-sim-service
Week 39-42: Phase 6 — Monolith decommission
```

**Total estimated duration**: 42 weeks (~10 months)

### Team Structure

- **Platform team**: Kubernetes/Istio, Kafka, CI/CD (2-3 engineers; owns Phases 0, 9)
- **Domain teams** (one per service): 2-3 engineers each; own extraction phases
- **GDPR team** (cross-cutting): 1 engineer; embedded into account/portfolio/order teams during Phase 2-4
- **Integration team**: 1-2 engineers; owns settlement-adapter (Phase 3 parallel track)

---

## 11. Risk Mitigation

| Risk | Probability | Impact | Mitigation |
|------|-------------|--------|-----------|
| Saga failure causes double-debit or missed order | Medium | High | Idempotency keys on all Kafka consumers; compensating transaction tests; saga state machine with explicit states |
| COBOL format change breaks settlement | Medium | High | Field layout driven by configuration, not hardcode; integration test with COBOL team on every change |
| Kafka MirrorMaker lag exceeds 100ms budget | Low | High | Monitor consumer lag with alerting at 50ms; autoscale quote-service consumers; pre-test with production-equivalent load |
| EU data accidentally replicated outside EU | Low | Critical | NodeAffinity enforced in Kubernetes; network policies block cross-region DB replication; automated compliance scans in CI |
| CDC Debezium falls behind during high-write periods | Medium | Medium | Debezium runs on dedicated nodes; CDC lag monitored; cutover not permitted if lag > 60s |
| Istio traffic split causes session affinity issues (user mid-transaction during split) | Medium | Medium | Sticky sessions via `consistentHash` on user ID during transition; saga idempotency handles duplicates |
| Performance regression in new services | Medium | Medium | Load test each service before Istio ramp begins; Argo Rollouts auto-rollback on latency regression |
| Team knowledge silos slow cross-service debugging | High | Medium | Mandatory distributed tracing from Phase 0; runbooks for each service; shared on-call rotation |

---

## 12. Maintainability Assessment

This section is the primary deliverable of the maintainability lens. It evaluates the proposed design — and the existing monolith — against four dimensions: **modularity**, **reusability**, **analyzability**, and **testability**. For each dimension, tight-coupling hot-spots and decisions that will make future changes disproportionately expensive are identified.

---

### 12.1 Modularity

**Definition**: The degree to which the system is composed of discrete, independently changeable components with well-defined boundaries.

#### Strengths of the proposed design

- **Database-per-service** is the single most important modularity decision. It eliminates the shared-database anti-pattern that currently allows any service to query any other service's data, making schema changes a cross-team coordination problem.
- **Event-driven integration** between services (rather than synchronous point-to-point calls) means services do not need to know each other's deployment addresses or API versions. A new consumer of `OrderCompleted` can be added without modifying `order-service`.
- **`market-sim-service` isolation** is a modularity win: the simulation concern is cleanly separated from production business logic. The current monolith's benchmark-mode paths are interleaved with production code, making it impossible to change one without risking the other.

#### Modularity risks and anti-patterns to avoid

1. **Shared library creep** (HIGH RISK): As teams extract services, there will be pressure to create a `daytrader-common` library for shared DTOs, utilities, and event schemas. This is a modularity trap — a common library becomes a hidden coupling mechanism. Changes to `daytrader-common` force recompilation and redeployment of all dependent services. **Mitigation**: Only share event schema definitions (via schema registry, not a JAR), and keep each service's model objects independent. Accept duplication of simple value objects.

2. **API versioning discipline**: If `account-service` changes its `GET /accounts/{userId}` response shape, all callers break. **Mitigation**: Adopt a versioning strategy from day one (URL versioning: `/v1/accounts/{userId}`). Enforce backwards-compatibility rules in CI using a consumer-driven contract testing tool (Pact).

3. **Saga state leakage**: The buy/sell saga involves three services. If the saga state machine is distributed across event handlers in all three services (choreography), the "what is the current state of this order?" question has no single answer. **Mitigation**: Centralise saga state in `order-service` (orchestrator pattern). The saga orchestrator is a module boundary: it owns the business rule "what should happen after `FundsReserved`?" Changes to the order fulfilment flow require changing one service, not three.

4. **`TradeConfig` static state**: The current `TradeConfig` class uses public static fields. In a microservices context, equivalent configuration must become explicit environment variables or a config service (e.g., Kubernetes ConfigMaps). Carrying `TradeConfig`-style static state into any new service would reintroduce implicit coupling. **Decision**: Externalise all configuration; ban static mutable state in new services (enforced by ArchUnit rule in CI).

---

### 12.2 Reusability

**Definition**: The degree to which components, logic, or data can be leveraged across the system without duplication or re-implementation.

#### Opportunities for genuine reuse

1. **Event schema library** (appropriate reuse): Avro/Protobuf schema definitions for `OrderPlaced`, `QuoteUpdated`, etc., should live in a single versioned schema registry and be generated as typed stubs for each language. This is reuse at the right level — schema definitions, not business logic.

2. **GDPR erasure framework** (appropriate reuse): The pattern of "receive `AccountDeleted`, anonymise rows, emit `DataErasureConfirmed`" is identical across `account-service`, `portfolio-service`, and `order-service`. A lightweight framework (abstract base class or interface) that codifies this pattern is appropriate. **Warning**: Keep this framework thin — it should define the erasure lifecycle callback, not business rules.

3. **OpenTelemetry instrumentation** (appropriate reuse): A shared Spring Boot autoconfiguration for OTEL setup, Kafka consumer/producer wiring, and health check endpoints saves boilerplate across services. Acceptable as a build-time BOM (bill of materials), not a runtime shared library.

#### Anti-patterns to reject

1. **Shared `TradeSLSBBean` logic**: There will be temptation to extract the `TradeSLSBBean` into a shared library so all services can "reuse" its methods. This must be rejected — `TradeSLSBBean` is a god object that spans all domain boundaries. Each service must own its slice of the logic, even if this means apparent duplication of helper methods.

2. **Cross-service method calls disguised as reuse**: Calling `account-service` from `portfolio-service` synchronously for every portfolio request is not reuse — it is a distributed monolith. The portfolio summary (`GET /portfolios/{userId}/summary`) may call `quote-service` for current prices, but must handle `quote-service` unavailability gracefully (return last-known price with a staleness indicator), not fail the entire portfolio request.

3. **"Utils" packages**: Common utility classes (date formatting, currency arithmetic) are acceptable as private utilities within each service. They must NOT be extracted to a shared module. The risk of a shared utility module is that a bug fix or enhancement in a utility requires coordinated release of all services that depend on it.

---

### 12.3 Analyzability

**Definition**: The degree to which it is possible to assess the impact of changes, diagnose failures, and understand system behaviour from its observable state.

This is where microservices architectures most frequently fail. A distributed system that is harder to understand than the monolith it replaced has negative ROI.

#### Proposed analyzability investments

1. **Distributed tracing from Phase 0** (mandatory): OpenTelemetry traces that span HTTP and Kafka boundaries make it possible to answer "why did this order take 800ms?" without manually correlating logs across six services. Without this, incident triage time grows super-linearly with service count.

2. **Saga state as observable table**: The order-service saga orchestrator must persist saga state to a queryable table (`ORDER_SAGA_STATE`). Columns: `order_id`, `current_state`, `last_event`, `last_updated`. This table is the single source of truth for "where is this order in its lifecycle?" and is directly queryable by support engineers. A system where saga state is only reconstructible by replaying Kafka event logs is unanalyzable in practice.

3. **Structured logging with correlation IDs**: Every service must log in JSON format, include `trace_id`, `span_id`, `user_id`, and `order_id` (where applicable) in every log line. Correlation IDs must flow through HTTP headers (`X-Correlation-ID`) and Kafka message headers.

4. **Health check depth**: The `/actuator/health` endpoint must report the health of downstream dependencies (Kafka, Redis, PostgreSQL). A `quote-service` instance that has lost its Redis connection but is reporting `UP` is a silent failure mode that is undetectable without deep health checks.

#### Analyzability risks

1. **Kafka event replay as the only debug tool**: If the only way to understand why a portfolio is wrong is to replay the Kafka topic from the beginning, the system is unanalyzable at production scale. **Mitigation**: Materialise current state in queryable databases (which the database-per-service approach already does). Kafka is the changelog; the service database is the current view.

2. **Async saga makes causality invisible**: When `account-service` rejects a `FundsReserved` because the balance is wrong, and the order-service subsequently marks the order `CANCELLED`, the causal chain is distributed across two services' logs and two Kafka topics. Without trace propagation through Kafka headers (OTEL Kafka instrumentation), this chain is invisible. **This is a hard requirement, not optional.**

3. **Too many services → too many dashboards**: Six services will produce six sets of dashboards. Engineers on call will not monitor all six effectively. **Mitigation**: A single **business-level dashboard** (orders placed per minute, settlement lag, quote update latency by region) is more analyzable than per-service infrastructure dashboards alone. Both are needed; neither alone is sufficient.

4. **The COBOL boundary is a black box**: The settlement adapter can confirm that it wrote a file and received a confirmation, but what happens inside the COBOL system is opaque. **Mitigation**: The adapter should log the full content of every settlement file (redacting any PII) at TRACE level, with retention sufficient to reconstruct what was sent on any given day. The confirmation file parse result must also be logged with full detail. This makes the COBOL boundary analyzable from the adapter's side even if the COBOL system itself is not.

---

### 12.4 Testability

**Definition**: The degree to which the system (and its components) can be tested effectively — with fast, isolated, deterministic tests — at every level of the test pyramid.

#### Test strategy per layer

**Unit tests (fast, no I/O)**:
- Each service's domain logic (saga state machine transitions, erasure validation, price update rules) must be testable with pure functions or simple JUnit 5 tests with no Kafka, no database.
- The settlement adapter's fixed-width serialiser/deserialiser must have 100% coverage with parameterised unit tests over known input/output pairs. This is the contract with the COBOL system — it must not regress.

**Integration tests (service + its own database)**:
- Testcontainers provides ephemeral PostgreSQL + Redis + Kafka per test suite run.
- Each service has a `@SpringBootTest` integration test suite that exercises its full API against a real (ephemeral) database and event broker.
- Target: these tests run in < 3 minutes per service.

**Contract tests (service pair)**:
- Pact consumer-driven contract tests verify that each service's Kafka consumer can process events produced by the upstream service.
- This catches the most common distributed systems regression: the producer changes an event schema without telling the consumer.
- Pact broker is added to CI; contract verification runs on every PR.

**Saga integration tests**:
- The buy/sell saga is the most critical behavioural path. It requires a multi-service test environment.
- A dedicated `order-saga-test` suite uses Testcontainers to stand up `order-service`, `account-service`, and Kafka together, then exercises the happy path and all failure modes (InsufficientFunds, account-service down mid-saga, Kafka partition failure during saga).
- These tests are slower (minutes) but must run in CI on every merge to main.

**End-to-end tests**:
- Minimal E2E test suite (Gatling or k6) that exercises a full user journey: register → buy stock → check portfolio → sell stock → verify order history.
- Runs against a staging environment with all services deployed, as a pre-production gate.

#### Testability risks

1. **Shared database makes unit testing hard**: The current monolith's tests likely require a real database because the business logic and SQL are entangled. New services must enforce the repository pattern (business logic depends on an interface, not a concrete JPA repository), making it possible to unit-test business logic with mock repositories.

2. **Non-deterministic market simulation pollutes tests**: If `market-sim-service` is running during integration tests, it introduces random price changes that invalidate portfolio value assertions. **Mitigation**: Market simulation must be disabled in all test environments by default. Tests that need price changes must drive them explicitly via the `PUT /quotes/{symbol}/price` internal API.

3. **Kafka consumer tests are notoriously flakey**: Consumer tests that depend on message delivery timing fail intermittently under CI resource pressure. **Mitigation**: Use `@EmbeddedKafka` (Spring Kafka Test) for fast unit-level consumer tests, and Testcontainers with deterministic poll waits for integration tests. Never use `Thread.sleep()` to wait for Kafka delivery in tests.

4. **COBOL adapter is hard to integration-test**: The COBOL system is not available in most test environments. **Mitigation**: Define the COBOL exchange format as a formal spec (field layout YAML, sample files for both input and output). The adapter integration test uses this spec to generate mock confirmation files and verify that the adapter correctly parses them. The spec file is the test oracle — when the COBOL team changes the format, they update the spec, and the adapter tests fail immediately.

5. **GDPR erasure is hard to test in isolation**: Verifying that erasure propagated correctly across all services requires checking state in multiple databases. **Mitigation**: Define a `ErasureVerifier` test fixture that, given a `userId`, queries all service databases and asserts that no PII exists for that user. Run this fixture as part of the GDPR smoke test suite in CI.

---

### 12.5 Tightly Coupled Components and Future-Change Costs

The following elements are the highest-risk coupling points. They are called out explicitly because they are the places where future changes will be disproportionately expensive if not addressed during the initial migration.

| Coupling Point | Current Form | Risk | Recommended Mitigation |
|---------------|-------------|------|------------------------|
| **Buy/sell saga cross-service** | JTA transaction in `TradeSLSBBean` | Any change to the order fulfilment flow touches 3 services | Saga orchestrator in `order-service`; event schema versioning; Pact contracts |
| **COBOL file format** | Hardcoded in adapter | A COBOL format change requires code changes and redeployment | Field layout YAML config; no hardcoded offsets |
| **Quote price driving account valuation** | Implicit (portfolio service reads quote price to compute value) | If `quote-service` API changes, `portfolio-service` breaks silently | Consumer-driven contracts; version the quote response schema |
| **`TradeConfig` static state** | Static fields in EJB | Carried into microservices, static state breaks horizontal scaling | Externalise to environment variables + ConfigMaps; ArchUnit rule banning static mutable state |
| **Shared event schema via JAR** (if introduced) | Hypothetical `daytrader-common` | All services coupled at build time; any schema change forces mass redeployment | Use schema registry; generate stubs from Avro/Protobuf definitions; never share DTOs as a JAR |
| **Settlement timing assumption** | Daily batch, fixed cut-off time | If settlement schedule changes, adapter and `order-service` both need changes | Externalise settlement window as configuration; `order-service` does not know about settlement timing |
| **EU data residency via naming convention** | Namespace naming | A misconfigured deployment could write EU user data to a non-EU cluster | Node affinity + admission webhooks that reject EU-labelled pods in non-EU regions |

---

### 12.6 Modularity/Reusability/Analyzability/Testability Summary Scorecard

| Dimension | Current Monolith | Proposed Microservices (if done right) | Proposed Microservices (if done wrong) |
|-----------|-----------------|----------------------------------------|----------------------------------------|
| Modularity | ★★☆☆☆ (shared DB, god EJB) | ★★★★☆ (bounded contexts, DB-per-svc) | ★★☆☆☆ (distributed monolith with shared common lib) |
| Reusability | ★★☆☆☆ (reuse = copy+paste from EJB) | ★★★☆☆ (event schemas, GDPR framework) | ★☆☆☆☆ (inappropriate sharing via common JAR) |
| Analyzability | ★★★☆☆ (single JVM, easy log correlation) | ★★★★☆ (OTEL tracing, structured logs, saga table) | ★☆☆☆☆ (no tracing, async spaghetti) |
| Testability | ★★☆☆☆ (integration tests require full stack) | ★★★★☆ (Testcontainers, Pact, saga test suite) | ★★☆☆☆ (if business logic entangled with infrastructure) |

The "done wrong" column is not hypothetical — it describes the most common failure mode of microservices migrations. The mitigations in each section of this plan are designed to steer toward the "done right" column.

---

## 13. Appendix: Decision Record

### ADR-001: Saga Orchestration over Choreography

**Decision**: Use orchestrated sagas (state machine in `order-service`) for the buy/sell flow.

**Rationale**: Choreography is more loosely coupled, but the buy/sell flow has complex failure modes (insufficient funds, partial failures) that require explicit state tracking. An orchestrator makes state observable (queryable table) and testable (direct state machine tests). The cost of tighter coupling within `order-service` is accepted in exchange for analyzability and testability gains.

**Alternatives considered**: Pure choreography (rejected — saga state invisible), two-phase commit (rejected — requires XA transaction manager, not compatible with independent services).

---

### ADR-002: Kafka for Event Backbone

**Decision**: Apache Kafka for all asynchronous service integration.

**Rationale**: Kafka's durable log model supports both event streaming (market data) and event sourcing (order saga). MirrorMaker 2 provides cross-region replication. Kafka is the industry standard for high-throughput financial event streams.

**Alternatives considered**: RabbitMQ (rejected — no native multi-region replication, not designed for replay), AWS EventBridge (rejected — vendor lock-in, not self-hosted).

---

### ADR-003: Schema Registry Mandatory for All Kafka Events

**Decision**: Every Kafka topic schema must be registered in a schema registry. No unstructured JSON messages.

**Rationale**: Without a schema registry, event schema evolution is invisible and contract drift causes silent failures at runtime. Schema registry enforces compatibility rules at publish time.

---

### ADR-004: Field Layout Configuration for COBOL Adapter

**Decision**: Settlement file field positions defined in YAML configuration, not code.

**Rationale**: The COBOL team controls the format. Hardcoding positions in Java makes every format change a code change + redeployment. Configuration-driven layout allows format updates with a config change only, and makes the format testable by diffing YAML against the COBOL team's specification document.

---

### ADR-005: Pact Consumer-Driven Contract Testing

**Decision**: Pact is the mandatory contract testing framework for all HTTP and Kafka service interactions.

**Rationale**: In a distributed system, the most common regression is a producer changing a response schema or event shape that breaks a consumer. Pact detects this at CI time, before deployment. Without contract testing, the only discovery mechanism is end-to-end tests in staging — too slow and too late.

---

*Plan generated: 2026-03-18 | DayTrader 7 Monolith-to-Microservices Migration | Maintainability Lens*
