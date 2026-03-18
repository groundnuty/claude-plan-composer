# Merged Plan

## DayTrader 7: Monolith-to-Microservices Migration

**Produced by**: Multi-advocate debate merge (critical-review × maintainability × performance × security lenses)
**Date**: 2026-03-19
**System**: Apache DayTrader 7 on OpenLiberty → Kubernetes + Istio
**Strategy**: Strangler Fig — incremental, zero-downtime

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Debate Summary: Comparison Table](#2-debate-summary-comparison-table)
3. [Current Architecture Analysis](#3-current-architecture-analysis)
4. [Service Decomposition](#4-service-decomposition)
5. [Data Strategy](#5-data-strategy)
6. [Deployment Architecture](#6-deployment-architecture)
7. [Migration Approach — Strangler Fig](#7-migration-approach--strangler-fig)
8. [Real-Time Streaming Architecture](#8-real-time-streaming-architecture)
9. [GDPR Compliance Strategy](#9-gdpr-compliance-strategy)
10. [COBOL Settlement Integration](#10-cobol-settlement-integration)
11. [Security Architecture](#11-security-architecture)
12. [Observability and Maintainability](#12-observability-and-maintainability)
13. [Performance, Capacity, and Scalability](#13-performance-capacity-and-scalability)
14. [Risk Register](#14-risk-register)
15. [Implementation Sequencing](#15-implementation-sequencing)
16. [Architecture Decision Log](#16-architecture-decision-log)
17. [Definition of Done](#17-definition-of-done)

---

## 1. Executive Summary

Apache DayTrader 7 is a Java EE 7 benchmark trading application whose monolithic EJB/JPA architecture creates barriers to independent scaling, fault isolation, and regulatory compliance. This plan decomposes DayTrader 7 into seven domain-aligned microservices, migrated incrementally via the Strangler Fig pattern over five phases spanning approximately 36–40 weeks.

### Why Migrate (and Why to Be Cautious)

**The scaling argument is strongest for Quote Service** (40% of requests, per DayTrader's own `TradeScenario` benchmark distribution). Real-time streaming, GDPR data residency enforcement, and COBOL settlement bridging all benefit from isolation. However, a **modular monolith** with read replicas and caching would achieve 80% of the scaling benefit at 20% of the operational cost — this alternative should be explicitly evaluated before committing. Proceed with migration only after confirming the business value of full decomposition outweighs the 36-month dual-system maintenance burden. [Source: critical-review]

### Five Driving Constraints

| Constraint | Key Decision |
|---|---|
| Real-time market streaming (<100ms intra-region) | Kafka + Redis + SSE/WebSocket with region-local consumers |
| GDPR data residency + right to erasure | EU-only data zones; crypto-shredding for Kafka; pseudonymization for financial records |
| COBOL settlement adapter | Anti-corruption layer with fixed-width file exchange; COBOL copybook reverse-engineering starts Phase 0 |
| Zero-downtime migration | Strangler Fig + Istio traffic splitting + feature flags + compatibility shim |
| Kubernetes + Istio | mTLS STRICT mesh from day 1; deny-by-default AuthorizationPolicy; OTel tracing |

### Core Finding: The Transaction Boundary Is the Hardest Problem

The monolith's `buy` flow executes account debit → holding creation → quote volume update → order completion in a **single ACID transaction**. After decomposition, these span four services and four databases. Most migration plans spend 80% of their text on service boundaries and 5% on distributed transaction semantics — **this ratio should be inverted.** [Source: critical-review]

**Trade-off acknowledged**: The saga pattern provides eventual consistency with compensation but sacrifices serializability. Under concurrent buy orders for the same stock, both orders can be accepted before the Holding Service detects the conflict — a violation of the monolith's serializable semantics. This must be explicitly accepted by business stakeholders and regulatory counsel before implementation begins.

---

## 2. Debate Summary: Comparison Table

The following table summarizes how each source plan addressed each weighted dimension and the merged decision.

| Dimension | Weight | critical-review | maintainability | performance | security | **Merged Decision** | Disagreement Type |
|---|---|---|---|---|---|---|---|
| **Service Decomposition** | 3 | 6 services; warns against over-granulation; KeySequenceDirect → UUID | 7 services; API-contract-first (OpenAPI+Pact) before code; hexagonal arch | 6 services; traffic-driven priority (Quote=40%); communication matrix | 7 services + Notification; attack surface table | **7 services + Notification; API-contracts-first; UUID migration; communication matrix** | COMPLEMENTARY |
| Extraction order | 3 | Market Sim → Quote → Account → Order → Portfolio (24 mo) | Quote → Account → Portfolio → Order → Settlement | Quote → Account → Order+Portfolio together | Market Sim → Quote → Account → Portfolio → Order | **Market Sim → Quote → Account → Portfolio → Order (36-40 wk)** | GENUINE TRADE-OFF |
| **Data Strategy** | 2 | Saga orchestration; CDC invasive warning; crypto-shredding for GDPR | Choreography saga as explicit state machine; three-phase data decoupling | Outbox + Debezium CDC; CQRS for Portfolio; PgBouncer mandatory | Choreography; crypto-shredding; pseudonymization ADR | **Saga orchestration with transactional outbox; Debezium CDC; CQRS Portfolio; crypto-shredding** | GENUINE TRADE-OFF (saga type) |
| Quote DB | 2 | Redis hot + TimescaleDB historical | PostgreSQL + Redis | PostgreSQL + Redis | TimescaleDB + Redis | **TimescaleDB + Redis** (time-series quotes benefit from TimescaleDB) | ARBITRARY DIVERGENCE → pick TimescaleDB |
| **Risk Management** | 1 | Most comprehensive; Conway's Law; temporal anomalies; COBOL copybook | Contract test gaps; saga training | PgBouncer exhaustion; WebSocket fanout; Argon2 spike | JWT forgery; settlement tampering; Kafka injection; PII in traces | **ALL risks merged into unified register** | COMPLEMENTARY |
| **Deployment Approach** | 1 | Shadow comparator is hard (Diffy); feature flag 2^N problem | Compatibility shim in TradeAction; shadow → canary | VirtualService YAML; 60-second rollback; concrete percentages | Security gates at each phase | **Compatibility shim + VirtualService YAML + security gates + shadow mode** | COMPLEMENTARY |
| **Implementation Sequencing** | 1 | 24 months; strictest gates | ~40 weeks | 36 weeks | 30 weeks | **36-40 weeks; critical-review gate criteria + security gates + performance benchmarks** | GENUINE TRADE-OFF (timeline) |

### Key Resolved Disagreements

**GENUINE TRADE-OFF — Saga Orchestration vs. Choreography**
- *Choreography* (maintainability, security): no single point of failure; each service owns its step; simpler infrastructure
- *Orchestration* (critical-review, performance): explicit state machine in one place; easier to debug partial failures; essential for financial-grade traceability
- **Decision: Orchestration wins for the buy/sell saga.** In a financial trading system, the ability to audit saga state deterministically outweighs the operational simplicity of choreography. A saga orchestrator (lightweight, embedded in Order Service as a state machine module — not a separate Temporal-style service) owns the saga state. Compensating transactions are triggered by the orchestrator, not by cascading Kafka events across services. [Source: critical-review + performance]

**GENUINE TRADE-OFF — Extraction Order (Quote first vs. Market Sim first)**
- *Quote first* (maintainability, performance): highest business value (40% of traffic); validates streaming pattern early
- *Market Sim first* (critical-review, security): lowest risk; purely synthetic; no financial data; validates the extraction pattern safely
- **Decision: Market Simulation first (2-week exercise) then Quote Service.** Market Simulation extraction is a 2-week parallel track that validates the Kubernetes/Istio/Kafka platform pattern at zero financial risk. Quote Service extraction begins in parallel during Market Sim validation. [Source: security + critical-review]

**GENUINE TRADE-OFF — 36-week vs. 24-month timeline**
- *24 months* (critical-review): accurate for a heavily regulated production trading system with full GDPR/COBOL compliance
- *36 weeks* (performance, security): achievable for a benchmark application with dedicated teams and existing infrastructure
- **Decision: 36-40 weeks with explicit go/no-go gates.** DayTrader 7 is primarily a benchmark application. The 36-week timeline is achievable if platform work runs in parallel with service extraction. Critical-review's 24-month estimate is correct for a full production trading platform — the gate criteria from critical-review are adopted to ensure no phase is rushed. [Source: performance; gate criteria from critical-review]

**ARBITRARY DIVERGENCE — TimescaleDB vs. PostgreSQL for Quote Service**
- Three plans suggest PostgreSQL + Redis; two suggest TimescaleDB + Redis for the Quote Service
- **Decision: TimescaleDB + Redis.** TimescaleDB provides native time-series query optimization for quote history and market aggregations with zero added operational complexity (it is a PostgreSQL extension). The Redis hot-tier design is identical in both approaches. [Source: critical-review + security]

---

## 3. Current Architecture Analysis

### 3.1 Module Map

```
sample.daytrader7 (root)
└── daytrader-ee7 (parent POM)
    ├── daytrader-ee7-ejb         ← domain logic, JPA entities, SLSB/SFSB
    │   ├── TradeAction (SLSB)    ← god facade: routes all buy/sell/quote/account calls
    │   ├── TradeSLSB             ← stateless session bean; ACID transaction boundary
    │   ├── MarketSummarySMDB     ← message-driven bean for market events
    │   ├── TradeJEEDirect        ← raw JDBC performance mode (must be preserved)
    │   └── JPA entities: AccountDataBean, HoldingDataBean,
    │                     OrderDataBean, QuoteDataBean
    ├── daytrader-ee7-web         ← UI + REST + servlet dispatch
    │   ├── TradeServletAction    ← HTTP→EJB adapter
    │   ├── TradeConfigServlet    ← runtime config / benchmark reset
    │   ├── JAX-RS resources      ← /rest/* endpoints
    │   └── JSP views
    └── daytrader-ee7-wlpcfg     ← Liberty server.xml, datasource, JMS config
```

### 3.2 Coupling Hotspots

| Hotspot | Description | Migration Impact |
|---|---|---|
| `TradeAction` god-facade | Dispatches buy/sell/quote/account/portfolio in one class | HIGH — single seam must be split carefully |
| `TradeSLSB` ACID boundary | Single `@TransactionAttribute(REQUIRED)` wraps debit+holding+order | CRITICAL — replaced by distributed saga |
| Shared JPA schema | FK constraints cross all domain boundaries | HIGH — three-phase data decoupling required |
| `MarketSummarySMDB` | Updates quote aggregates synchronously inside trade flow | MEDIUM — extract to event-driven pattern |
| `KeySequenceDirect` | Global synthetic key sequence table | HIGH — must replace with UUIDs across all services before extraction [Source: critical-review] |
| `TradeSFSB` stateful sessions | Per-user cart/session state blocks horizontal scaling | HIGH — must externalize to Redis session store |
| `TradeJEEDirect` JDBC path | Raw JDBC benchmark mode bypasses EJB | MEDIUM — must remain functional to preserve benchmark comparability [Source: performance] |

### 3.3 Traffic Characterization

DayTrader's `TradeScenario` benchmark driver defines the canonical workload mix, which drives decomposition priorities: [Source: performance]

| Operation | % of Requests | Service Target | Priority |
|---|---|---|---|
| `getQuote` | 40% | Quote Service | Highest — extract first |
| `buy` / `sell` | 38% combined | Order Service | Highest risk — extract last |
| `home/portfolio` | 14% | Portfolio Service | Medium |
| `login/logout` | 7% | Account Service | Medium |
| `register` | 1% | Account Service | Low |

### 3.4 The Core Problem: Every Arrow Is a Same-Transaction Call

```
AccountService ←→ OrderService   (cash balance check + debit)
OrderService   ←→ QuoteService   (price lookup + volume update)
OrderService   ←→ HoldingService (create/update position)
AccountService ←→ HoldingService (portfolio view)
All services   ←→ MarketSimulator (read/write quote prices)
```

Every arrow above is an in-process EJB call within a single ACID transaction in the monolith. Every arrow becomes an eventual-consistency boundary in microservices. **This is not a neutral transformation.** [Source: critical-review]

---

## 4. Service Decomposition

### 4.1 Guiding Principles

1. **UUID-first**: Replace `KeySequenceDirect` with UUID primary keys across all extracted services before extraction begins. This is a blocking prerequisite. [Source: critical-review]
2. **API contracts before code**: OpenAPI 3.1 specs and Pact consumer-driven contract tests are authored and reviewed before any service implementation begins. [Source: maintainability]
3. **One database per service**: No shared schema after migration. FKs replaced by eventual consistency contracts or synchronous API calls where strong consistency is required.
4. **Anti-corruption layer at every integration point**: Services translate between domain models. No service leaks its internal entity types.
5. **Communication matrix defines sync vs. async**: Synchronous calls only on the critical latency path (price validation at order placement). All state-change propagation is async via Kafka.
6. **Do not over-granulate**: The initial 7 services are the upper bound. Any proposal to split further requires explicit architectural review with a written rationale. [Source: critical-review]

### 4.2 Service Inventory

```
┌─────────────────────────────────────────────────────────────────────┐
│           API Gateway (Istio IngressGateway + Kong/APISIX)          │
└─────┬──────────┬──────────┬──────────┬──────────┬────────┬──────────┘
      │          │          │          │          │        │
 ┌────▼──┐ ┌────▼──┐ ┌─────▼─┐ ┌─────▼─┐ ┌──────▼─┐ ┌──▼──────────┐
 │Account│ │Quote  │ │Order  │ │Portf. │ │Market  │ │Notification│
 │Service│ │Service│ │Service│ │Service│ │Sim Svc │ │Service     │
 └───┬───┘ └───┬───┘ └───┬───┘ └───┬───┘ └────────┘ └────────────┘
     │         │          │         │
     └─────────┴──────┬───┴─────────┘
                      │   Event Bus (Apache Kafka)
               ┌──────▼────────┐
               │Settlement     │  ←→  COBOL System (file exchange)
               │Adapter Service│
               └───────────────┘
```

### 4.3 Service Responsibilities and SLOs

**Account Service**
- **Owns**: User credentials (Argon2id hashed), contact data, account balances, GDPR controller
- **API**: `POST /v1/accounts`, `GET /v1/accounts/{id}`, `PUT /v1/accounts/{id}`, `DELETE /v1/accounts/{id}` (GDPR erasure trigger), `POST /v1/accounts/{id}/login`, `POST /v1/accounts/{id}/logout`
- **Emits**: `AccountCreated`, `AccountUpdated`, `AccountClosed`, `UserErasureRequested`
- **SLO**: p99 login < 50ms, p99 profile read < 30ms
- **GDPR**: Primary PII store; EU and non-EU deployment configurations

**Quote Service**
- **Owns**: Current price, volume, market cap per ticker
- **API**: `GET /v1/quotes/{symbol}`, `GET /v1/quotes?symbols=...`, `GET /v1/quotes/market-summary`, `SSE /v1/quotes/stream`, `WS /v1/quotes/ws`
- **DB**: TimescaleDB (historical time-series) + Redis Cluster (hot-tier cache, TTL 500ms)
- **Emits**: `QuoteUpdated` to `market.quotes` topic
- **SLO**: p99 < 10ms (cache hit), p99 < 50ms (cache miss), streaming latency <100ms intra-region
- **GDPR**: No PII stored

**Order Service**
- **Owns**: Order lifecycle — OPEN → PROCESSING → COMPLETED/CANCELLED
- **API**: `POST /v1/orders/buy`, `POST /v1/orders/sell`, `GET /v1/orders/{id}`, `GET /v1/orders?userId=X`, `PUT /v1/orders/{id}/cancel`, `GET /v1/orders/{id}/saga-trace` [Source: maintainability]
- **Key patterns**: Transactional Outbox, saga orchestration, idempotency keys
- **Emits**: `OrderPlaced`, `OrderCompleted`, `OrderCancelled`, `OrderFailed`
- **SLO**: p99 < 100ms order submission (sync acknowledgment), p99 < 500ms order completion (async)
- **GDPR**: Order history is personal financial data — pseudonymization on erasure (not deletion; see §9)

**Portfolio Service**
- **Owns**: `HoldingDataBean` records — CQRS read model rebuilt from Order events
- **API**: `GET /v1/portfolios/{userId}`, `GET /v1/portfolios/{userId}/holdings`, `GET /v1/portfolios/{userId}/history`, `GET /v1/accounts/{userId}/data-export` (GDPR Article 15) [Source: performance]
- **Consumes**: `OrderCompleted` to update holdings; `QuoteUpdated` for local valuation
- **SLO**: p99 < 100ms portfolio read
- **Note**: Portfolio data is fully derivable from order history. Treat as a CQRS projection, not an independent write store. [Source: critical-review]

**Market Simulation Service**
- **Owns**: Synthetic price movement and volume simulation (benchmark-only, not production trading)
- **API**: `POST /v1/simulation/start`, `POST /v1/simulation/stop`, `GET /v1/simulation/status`
- **Data**: Stateless; drives other services via HTTP/Kafka
- **Note**: First service to extract (lowest financial risk, validates platform pattern)

**Settlement Adapter Service**
- **Owns**: EOD batch export to COBOL settlement system via fixed-width file exchange
- **API**: Internal-only Kubernetes (no external HTTP exposure)
- **Consumes**: `orders.completed` Kafka topic
- **Key patterns**: Kubernetes CronJob, idempotent file generation, HMAC-signed files [Source: security]
- **See §10 for full COBOL integration design**

**Notification Service** [Source: security]
- **Owns**: Email/push notification delivery for order status changes
- **Consumes**: Domain events (`OrderCompleted`, `OrderCancelled`)
- **No persistent PII storage** beyond transient delivery state
- **Note**: Event-driven; no blocking dependencies; can be built in parallel at any phase

### 4.4 Communication Matrix

| Consumer → | Account | Quote | Order | Portfolio | Settlement | Notification |
|---|---|---|---|---|---|---|
| **Order** | JWT validation (sync) | Price check (sync) | — | Kafka event | Kafka command | — |
| **Portfolio** | — | Kafka quote snapshot | Kafka event | — | — | — |
| **Market Sim** | HTTP (create accounts) | HTTP (read quotes) | HTTP (place orders) | — | — | — |
| **Notification** | — | — | Kafka event | — | — | — |

**Rule**: Synchronous REST calls only on the latency-critical path. All state-change propagation is async Kafka. [Source: performance]

### 4.5 Hexagonal Architecture Per Service [Source: maintainability]

Every service follows ports-and-adapters (hexagonal) structure:

```
src/main/java/com/daytrader/{service}/
  domain/        — pure business logic (no framework dependencies)
  ports/         — interfaces (e.g., QuoteRepository, QuoteEventPublisher)
  adapters/
    persistence/  — JPA/TimescaleDB/Redis implementation of ports
    kafka/        — Kafka implementation of event publisher ports
    rest/         — Spring MVC / Quarkus REST controllers
```

**Why this matters**: Domain logic is testable without starting any infrastructure. The saga state machine, the settlement file transformer, the portfolio valuation calculator — all are pure functions in `domain/`. Unit tests run in milliseconds. [Source: maintainability]

---

## 5. Data Strategy

### 5.1 Database Per Service

| Service | Database | Notes |
|---|---|---|
| Account | PostgreSQL (EU: separate instance) | GDPR residency enforcement; ACID for financial data |
| Quote | TimescaleDB + Redis Cluster | Time-series quotes; sub-millisecond hot reads |
| Order | PostgreSQL | ACID; audit trail mandatory; saga state |
| Portfolio | PostgreSQL | CQRS read model; derived from Order events |
| Settlement Adapter | No persistent store | File-based + Kafka offset tracking |
| Market Simulation | Ephemeral / writes via Quote API | Benchmark-only |

### 5.2 Three-Phase Data Decoupling [Source: maintainability + critical-review]

The shared monolith schema cannot be split in a single cutover. Migration uses three phases per service:

**Phase A — Strangler with shared DB (service-specific, typically weeks 1–8 per service)**
- New service and monolith share the same database instance, but access disjoint table sets
- New service adds its own schema namespace (e.g., `quote_svc.*`) alongside legacy `trade.*`
- Debezium CDC streams changes from legacy tables to new service's Kafka topics [Source: performance]

**Phase B — Dual writes (service-specific, typically weeks 9–16 per service)**
- Service writes to its own schema; a consistency checker validates dual-write agreement every 15 minutes
- Monolith reads from legacy; new service reads from its own schema
- Alert on any discrepancy immediately — do not allow divergence to accumulate [Source: critical-review]

**Phase C — Cutover and legacy table deprecation (service-specific, weeks 17–24 per service)**
- Monolith traffic fully routed to the microservice
- Legacy table renamed `_deprecated_*`, kept read-only for 2 sprint cycles, then dropped
- Only cut over after consistency checker shows zero divergence for ≥ 14 consecutive days

> **TRADE-OFF**: Phase B (dual-write) requires the shared database to absorb double the write load. Connection pool limits and database WAL volume must be pre-validated via load test before enabling dual writes. [Source: maintainability]

### 5.3 Saga Pattern for Distributed Transactions

**Decision: Saga orchestration (not choreography)** for the buy/sell flow.

> **TRADE-OFF ACKNOWLEDGED**:
> - *Choreography* (no central orchestrator; each service reacts to events): simpler infrastructure, no single point of failure, but partial failures are hard to trace and compensate.
> - *Orchestration* (saga state machine in Order Service orchestrates the flow): full visibility into saga state, deterministic compensation, auditable — at the cost of Order Service becoming a coordination bottleneck.
> - **For a financial trading system where partial-failure traceability is a regulatory requirement, orchestration is the correct choice.** [Source: critical-review + performance]

**Buy Order Saga (orchestrated by Order Service):**

```
Client → Order Service: POST /v1/orders/buy
  1. Order Service: validate idempotency key; create Order(OPEN); write to outbox
  2. Order Service (orchestrator): call Account Service → debit cash
     → on failure: Order Service cancels Order(CANCELLED), notifies client
  3. Order Service (orchestrator): call Portfolio Service → create Holding
     → on failure: Order Service calls Account Service to credit cash back;
       Order(CANCELLED)
  4. Order Service: mark Order(COMPLETED); publish OrderCompleted event
  5. Quote Service: consume OrderCompleted → update volume stats
  6. Settlement Adapter: consume OrderCompleted → stage for EOD batch
  7. Notification Service: consume OrderCompleted → send confirmation
```

**Saga state is owned by Order Service** and persisted in its own DB (`order_saga_state` table). Recovery after pod restart is deterministic. [Source: maintainability]

**Saga trace endpoint** — `GET /v1/orders/{orderId}/saga-trace` returns the full saga step history: which steps were attempted, when, what state transitions occurred. Essential for debugging compensation failures in production. [Source: maintainability]

> **RISK ACKNOWLEDGED**: Two concurrent buy orders for the last 10 shares of a stock can both be accepted under eventual consistency — a violation of the monolith's serializable semantics. Mitigation: optimistic locking (version column) on account balance deductions, enforced by Order Service orchestrator before creating the Holding. If the optimistic lock fails, the saga compensates. This is not equivalent to full ACID serializability and must be accepted by business and regulatory stakeholders before Phase 4 begins. [Source: critical-review]

### 5.4 Transactional Outbox Pattern [Source: performance]

Order Service uses the Outbox pattern to guarantee exactly-once event publishing:

1. Order state transition written to `orders` table + `order_outbox` table in the **same local database transaction**
2. Debezium CDC connector tails `order_outbox` → publishes to Kafka `order-events` topic
3. On successful Kafka delivery, Debezium marks the outbox row as published

This eliminates the dual-write problem between database and message broker without 2PC.

### 5.5 CQRS for Portfolio Service [Source: performance + critical-review]

Portfolio data is fully derivable from order history. The Portfolio Service is a **CQRS read model**:
- **Command side**: Order Service (writes orders, publishes events)
- **Query side**: Portfolio Service (maintains a denormalized `holdings` read model updated from `order-events` Kafka topic)
- **Trade-off**: Portfolio reads may lag order execution by 50–200ms under normal load. This is acceptable for DayTrader's benchmark use case. For production trading, synchronous settlement confirmation before position update would be required.

### 5.6 GDPR Data Strategy — Crypto-Shredding [Source: critical-review + performance]

Standard erasure from live databases is insufficient for GDPR compliance. Kafka logs, PostgreSQL WAL archives, and S3 snapshots all retain PII after live-DB deletion.

**Approach: Crypto-shredding**
- PII fields in Kafka messages are encrypted with a per-account envelope key stored in HashiCorp Vault (KMS-backed)
- On GDPR erasure, the Vault KMS key for that account is destroyed. Historical Kafka events containing PII become permanently unreadable without re-encryption
- Kafka topic retention for PII topics: maximum 90 days (minimize erasure blast radius)
- Database backups: EU accounts use dedicated backup encryption keys; key destruction on erasure renders backup-restored PII unreadable

> **TRADE-OFF**: Crypto-shredding adds key management complexity to every write path and every restore operation. The alternative (crypto-shredded backups are a separate, controlled restore environment) reduces complexity but creates a compliance grey area. Crypto-shredding is the adopted approach. [Source: critical-review]

### 5.7 Pseudonymization for Order Records [Source: security — ADR-003]

**GDPR erasure of EU users replaces PII identifiers in order records with a pseudonym token** — actual order data is retained for financial regulatory compliance.

**Legal basis**: EU Accounting Directive and MiFID II require 7-year retention of trading records. GDPR Article 17(3)(b) explicitly carves out retention obligations under applicable law. "Erasure" for financial records means pseudonymization, not deletion. **This must be confirmed with legal counsel before implementation.** [Source: critical-review + security]

**Pseudonym token mapping table** (linking original `accountId` to pseudonym) is stored in an HSM-backed key store accessible only to the Data Erasure Orchestrator. Compromise of this table re-identifies users — treat it as a Tier 1 security asset. [Source: security]

### 5.8 Event Schema Registry [Source: maintainability]

All Kafka events use Avro schemas registered in a Confluent-compatible Schema Registry. Schema evolution follows backward-compatibility rules (new optional fields only). Contract tests block merges that introduce breaking schema changes. Shared event schema JARs are published to the internal Maven registry — consumers import the JAR, not a copy of the schema.

---

## 6. Deployment Architecture

### 6.1 Kubernetes Cluster Topology

Three regional clusters, each an independent Istio mesh:

```
US-East Cluster          EU-West Cluster          APAC Cluster
├── All services         ├── All services          ├── All services
├── US user data         ├── EU user data (GDPR)   ├── APAC user data
├── Quote cache (US)     ├── Quote cache (EU)      ├── Quote cache (APAC)
└── Settlement Adapter   └── (no settlement)       └── (no settlement)
```

### 6.2 Namespace Layout

```
Kubernetes Cluster (per region)
├── Namespace: daytrader-prod
│   ├── account-service       (Deployment + HPA)
│   ├── quote-service         (Deployment + HPA)
│   ├── order-service         (Deployment + HPA + KEDA)
│   ├── portfolio-service     (Deployment + HPA)
│   ├── notification-service  (Deployment)
│   └── market-simulation     (CronJob + Deployment)
├── Namespace: daytrader-infra
│   ├── kafka (Strimzi operator, 3 brokers)
│   ├── redis-cluster (3 shards, quote cache)
│   ├── postgres-account, postgres-quote (TimescaleDB), postgres-order, postgres-portfolio
│   └── pgbouncer-* (transaction-mode pooler per DB)
├── Namespace: daytrader-legacy (during transition only)
│   └── daytrader-monolith  (existing Liberty EAR)
├── Namespace: daytrader-settlement
│   └── settlement-adapter  (CronJob + Kafka consumer)
└── Namespace: istio-system
    └── Istio control plane
```

### 6.3 Resource Sizing [Source: performance]

| Service | Replicas (baseline) | CPU Request | CPU Limit | Memory Request | Memory Limit |
|---|---|---|---|---|---|
| account-service | 2 | 250m | 1000m | 256Mi | 512Mi |
| quote-service | 3 | 500m | 2000m | 512Mi | 1Gi |
| order-service | 3 | 500m | 2000m | 512Mi | 1Gi |
| portfolio-service | 2 | 250m | 1000m | 256Mi | 512Mi |
| notification-service | 2 | 100m | 500m | 128Mi | 256Mi |
| market-simulation | 1 | 250m | 500m | 256Mi | 512Mi |
| settlement-adapter | 1 | 100m | 250m | 128Mi | 256Mi |
| Kafka broker (×3) | 3 | 1000m | 4000m | 4Gi | 8Gi |
| Redis shard (×3) | 3 | 250m | 1000m | 1Gi | 2Gi |
| PostgreSQL/TimescaleDB | 4 | 500m | 2000m | 1Gi | 4Gi |
| PgBouncer (per DB) | 1 | 100m | 500m | 64Mi | 128Mi |

### 6.4 Istio Configuration

**mTLS**: `PeerAuthentication` set to `STRICT` across all namespaces. Any pod without a sidecar is blocked by `NetworkPolicy`.

**Deny-by-Default Authorization**: [Source: security]
```yaml
# Applied to every namespace at cluster bootstrap
apiVersion: security.istio.io/v1beta1
kind: AuthorizationPolicy
metadata:
  name: deny-all
  namespace: daytrader-prod
spec: {}  # empty spec = deny all
```
Explicit allow rules are added per required communication path only.

**Circuit Breaker (DestinationRule):**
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
    connectionPool:
      http:
        h2UpgradePolicy: UPGRADE
        http1MaxPendingRequests: 1000
        maxRequestsPerConnection: 10
```

**Health Checks**: Every service exposes:
- `GET /health/live` — liveness (JVM alive, not deadlocked)
- `GET /health/ready` — readiness (DB connection pool warm, Kafka consumer lag < threshold)
- `GET /health/startup` — startup (initial schema migration complete)
- **Note**: Liveness must NOT fail due to downstream service unavailability — that is a readiness concern. [Source: maintainability]

---

## 7. Migration Approach — Strangler Fig

### 7.1 Traffic Routing via Istio VirtualService

API Gateway + Istio `VirtualService` handle traffic splitting from day 1. The monolith runs in the `daytrader-legacy` namespace during transition.

```yaml
# Example: Phase 1 — Quote Service at 90%, monolith at 10%
apiVersion: networking.istio.io/v1alpha3
kind: VirtualService
metadata:
  name: trade-routing
spec:
  hosts: ["api.daytrader.example.com"]
  http:
  - match:
    - uri:
        prefix: "/rest/quotes"
    route:
    - destination: {host: quote-service, port: {number: 8080}}
      weight: 90
    - destination: {host: daytrader-monolith, port: {number: 9080}}
      weight: 10
  - route:
    - destination: {host: daytrader-monolith, port: {number: 9080}}
      weight: 100
```

**Rollback procedure** (target: <60 seconds): [Source: performance]
```bash
kubectl patch virtualservice trade-routing \
  --type merge \
  -p '{"spec":{"http":[{"route":[{"destination":{"host":"daytrader-monolith","port":{"number":9080}},"weight":100}]}]}}'
```

### 7.2 Compatibility Shim in the Monolith [Source: maintainability]

During coexistence, the monolith's `TradeAction` is refactored to include a **compatibility shim**: when a feature flag for a domain is enabled, `TradeAction` delegates to the microservice via HTTP (generated client from OpenAPI spec) rather than executing local EJB logic.

- The shim is a single, well-defined class per domain — all shim calls go through one interface
- Shim code is covered by the same Pact contract tests as direct service calls
- This approach allows the monolith to continue serving as integration point for end-to-end flows during transition

> **Trade-off**: The compatibility shim adds complexity to the monolith codebase and requires Liberty → microservice HTTP calls, adding latency. This is preferable to maintaining parallel codebases without a clear handover point.

### 7.3 Feature Flags and Shadow Mode

Feature flags control per-domain traffic routing:
```
USE_QUOTE_SERVICE=true          # route quote endpoints to new service
USE_ACCOUNT_SERVICE=false       # not yet migrated
ORDER_DUAL_WRITE=true           # write to both DBs simultaneously
```

Flags are environment-specific (staging enables before production). Rollback = flip the flag; no redeployment needed.

**Shadow mode before canary**: New services run in shadow mode first — receiving mirrored traffic but discarding responses. This validates behavior without user risk.

> **Warning on shadow comparators**: The shadow comparator for Order Service (comparing monolith vs. saga outcomes for mirrored traffic) requires dedicated tooling (Netflix's Diffy-like framework). Tolerance must be configured for timing differences (prices change between calls). Do not enter shadow mode for Order Service without a validated comparator infrastructure. [Source: critical-review]

**Transition gates per domain** (minimum requirements before live traffic):
- Error rate < 0.1% on new service
- p99 latency ≤ monolith p99 + 20%
- Zero data divergence in shadow comparison period (minimum 2 weeks) [Source: performance]

### 7.4 Feature Flag Combinatorial Risk [Source: critical-review]

With N services each with a feature flag, there are 2^N possible system configurations. Only the all-monolith and all-microservices states are comprehensively tested. Intermediate states rely on service isolation and compatibility shim behavior.

**Mitigation**: The compatibility shim enforces that monolith → microservice delegation is covered by contract tests. Any intermediate flag combination that affects a financial flow must be explicitly tested in staging before production enablement.

### 7.5 Canary Rollout Percentages

| Phase | Initial Canary | Intermediate | Full Cutover |
|---|---|---|---|
| Market Simulation | 100% (no user traffic) | — | Week 1 |
| Quote Service | 5% (2 days) | 25% → 50% → 90% | After 2-week shadow + 2-week canary |
| Account Service | 1% → 10% | 50% → 100% | After GDPR DPA sign-off |
| Portfolio Service | 5% | 50% | After Account cutover + 14-day consistency |
| Order Service | 1% (off-peak only) | 5% → 20% → 50% | Strictest gate — 30 days zero-discrepancy reconciliation |

---

## 8. Real-Time Streaming Architecture

### 8.1 Quote Update Pipeline

```
Market Simulation Service (US-East primary)
    ↓ produces
Kafka Topic: market.quotes (US-East, keyed by symbol)
    │
    ├─ [US-East Consumer Group]
    │       → Quote Service US-East
    │       → Redis Cluster US-East  ← SSE/WebSocket fan-out → US clients
    │
    ├─ Kafka MirrorMaker 2 ──────► market.quotes (EU-West)
    │                                  → Quote Service EU-West
    │                                  → Redis Cluster EU-West ← EU clients
    │
    └─ Kafka MirrorMaker 2 ──────► market.quotes (APAC)
                                       → Quote Service APAC
                                       → Redis Cluster APAC   ← APAC clients
```

### 8.2 Latency Budget Breakdown [Source: performance + critical-review]

| Segment | Budget | Notes |
|---|---|---|
| Market Sim → Kafka broker (produce) | 5ms | acks=1, async produce |
| Kafka consumer poll interval | 5–10ms | `fetch.min.bytes=1`, `fetch.max.wait.ms=10` |
| Quote Service processing + Redis write | 2–5ms | In-memory cache write; Redis SETEX |
| Redis pub/sub fan-out (multi-pod) | 1ms | Intra-cluster |
| SSE/WebSocket push to client | 5–20ms | Envoy + kernel network stack |
| **Total intra-region p99** | **~30–80ms** | Within 100ms SLO |
| Cross-region MirrorMaker 2 lag | +20–80ms additional | WAN-dependent; not in SLO |

**SLA Clarification** [Source: critical-review]: The <100ms latency constraint applies to **intra-region client delivery from a local replica**, not to end-to-end propagation from US-East origin. Inter-region propagation (US-East → EU-West) is subject to physical WAN latency (~80–120ms transatlantic). This must be explicitly documented and signed off by business stakeholders.

### 8.3 WebSocket Connection Management [Source: performance + critical-review]

- Quote Service exposes both `SSE /v1/quotes/stream` (REST-friendly) and `WS /v1/quotes/ws?symbols=IBM,AAPL` (multiplexed WebSocket)
- Each Quote Service pod handles up to 5,000 concurrent WebSocket connections
- Total capacity: 3 pods × 5,000 = 15,000 concurrent streaming clients per region
- **Update coalescing**: Batch WebSocket pushes every 50ms (20 Hz) rather than per-Kafka-message — reduces CPU fanout by ~5×. [Source: performance]
- **Subscription filtering**: Push only symbols the client subscribed to — reduces fanout by ~10×. [Source: performance]
- **On pod termination**: clients receive WebSocket close frame and reconnect within 2 seconds

> **WebSocket fanout capacity warning**: At 15,000 clients × 10 active symbols × 20 updates/second = 3M WebSocket pushes/second across 3 pods. Without coalescing and filtering, this saturates CPU at ~3,000 clients per pod. Coalescing + filtering raises the ceiling to ~15,000 clients per pod. Monitor `websocket_sessions_active` and trigger HPA at 4,000 connections per pod (80% of safe ceiling). [Source: performance]

### 8.4 Kafka Tuning for Low Latency [Source: critical-review]

Kafka is not real-time by default. Achieving consistent sub-100ms delivery requires:
- `linger.ms=0` on market data producer (no batching delay)
- `fetch.min.bytes=1` on consumer (return immediately when any data available)
- `fetch.max.wait.ms=10` on consumer (maximum wait before empty poll)
- Dedicated Kafka topic `market.quotes.priority` for market data (separate from operational topics)
- MirrorMaker 2 heartbeat monitoring: alert when cross-region lag exceeds 70ms (70% of intra-region SLO budget)

### 8.5 Behavior During Market Data Partition [Source: critical-review]

If APAC's Kafka replication lag spikes, the APAC Order Service may execute trades against stale prices. **This is a business rule, not a technical question**: must be answered by business owners before the architecture is finalised. The options are:
1. Reject orders when local quote lag exceeds a threshold (strict consistency, user-visible errors)
2. Accept orders against cached price with staleness disclosure in the response (eventual consistency)
3. Fall back to synchronous cross-region price lookup (defeats the purpose of regional replicas)

---

## 9. GDPR Compliance Strategy

### 9.1 Data Residency Architecture

EU user data (accounts, orders, portfolios) resides **exclusively** in EU-West cluster.

**Enforcement layers** (defense in depth):
1. **API Gateway routing**: Routes `POST /v1/accounts` to EU-West service based on `X-User-Region` header or JWT `region` claim
2. **Account Service config**: EU and non-EU deployment configurations with region-specific DB connections
3. **Database-level row security**: PostgreSQL row-level security policies prevent cross-region access at the DB layer [Source: security]
4. **Kubernetes NodeAffinity**: EU account pods run exclusively on nodes labeled `topology.kubernetes.io/region=eu-west-1`
5. **Istio AuthorizationPolicy**: Cross-region calls involving EU PII are blocked at the mesh layer; only pseudonymized identifiers cross regional boundaries

> **CRITICAL — Day 0 Action Required**: If the current monolith's database is in US-East, EU user data is in violation of GDPR data residency requirements today. The migration plan must include a **Day 0 EU data residency remediation step** — migrate EU user data to an EU-West database BEFORE any service extraction begins. This is often the most expensive and risky step in the entire project and must not be deferred. [Source: critical-review]

### 9.2 Right to Erasure — Implementation

A **Data Erasure Orchestrator** (embedded in Account Service, not a separate deployed service) handles GDPR Article 17 requests:

```
DELETE /v1/accounts/{userId}
  1. Account Service validates erasure eligibility (no pending orders, no open positions)
  2. Account Service pseudonymizes account record (replaces PII with hash token)
  3. Publishes UserErasureRequested event to Kafka (requestId, accountId, requestedAt)
  4. Returns 202 Accepted + erasure requestId

Kafka consumers:
  - Order Service:      replace user identifiers with pseudonym token; retain order data
  - Portfolio Service:  delete holdings records (no regulatory retention required)
  - Notification Service: purge delivery records
  - Kafka (via crypto-shredding): destroy per-account KMS key → historical events unreadable

Erasure Monitor:
  - Tracks confirmation events from each service
  - SLA: all confirmations within 24h; hard deadline 72h per GDPR Article 17
  - On timeout: alert DPO; trigger manual review workflow
  - Stores immutable erasure completion record (without PII) for legal accountability
```

**Metrics**: `gdpr_erasure_pending_seconds` — alert if any erasure request exceeds 25 days (5-day buffer before 30-day SLA). [Source: maintainability]

**Backup compliance**: EU user backups use dedicated encryption keys managed in Vault. On erasure, key is destroyed, rendering backup-restored PII permanently unreadable (crypto-shredding).

**Testability** [Source: maintainability]: Each service's erasure handler has a dedicated integration test: (a) insert test data, (b) publish `UserErasureRequested`, (c) assert data is gone or anonymized. Tests run against real embedded PostgreSQL via Testcontainers in CI.

### 9.3 GDPR and Financial Regulation — The Conflict

> **TRADE-OFF**: MiFID II and EU Accounting Directive require 7-year retention of trading records. GDPR Article 17(3)(b) explicitly permits retention for legal obligations. The practical resolution is **pseudonymization, not deletion** for order records. However, this carve-out has limits that must be confirmed with legal counsel. Specifically: the pseudonym token mapping table (linking `accountId` to pseudonym) itself may be subject to erasure requests. Store this mapping in an HSM-backed key store and treat its erasure as a second phase of the erasure saga. [Source: critical-review + security]

### 9.4 Data Classification per Service [Source: maintainability]

A `data-classification.yaml` manifest per service documents:
- Which fields contain PII
- Legal basis for retention
- Maximum retention period
- Erasure handler reference

This manifest is reviewed as part of the PR checklist for any schema change. A data lineage tool (Marquez or custom script) generates an automated audit report from these manifests, readable by the DPO without accessing service source code.

### 9.5 Article 15 — Right to Access

- `GET /v1/accounts/{id}/data-export` aggregates account + order history + holdings data
- Response assembled from Account DB + Kafka read-replay of order/portfolio events for that account
- SLO: <30 seconds for full export; background job for large histories [Source: performance]

---

## 10. COBOL Settlement Integration

### 10.1 Context and Anti-Corruption Layer

The COBOL settlement system is treated as an **immutable external system**. The Settlement Adapter is a strict anti-corruption layer with no COBOL-specific logic leaking into any other service.

```
Order Service
    ↓ Kafka topic: orders.completed
Settlement Adapter Service (CronJob: 16:45 EST weekdays)
    ├── 1. Consume all settlement-commands since last run
    ├── 2. Marshal to fixed-width COBOL format (from settlement-format.yaml)
    ├── 3. SHA-256 hash the file; store in settlement_files audit table
    ├── 4. Sign file with HMAC-SHA256 (shared secret from Vault) [Source: security]
    ├── 5. Write to SFTP endpoint (with host-key pinning) [Source: security]
    ├── 6. Write sentinel .done file; COBOL system polls for this
    ├── 7. Poll for COBOL response file (timeout: 4h)
    ├── 8. Validate: SHA-256 hash + expected record count match [Source: security]
    ├── 9. Parse response; publish settlement-results to Kafka
    └── 10. Order Service consumes settlement-results; updates Order(SETTLED/FAILED)
```

### 10.2 Fixed-Width Record Schema [Source: performance]

```
Field            Start  Length  Type      Notes
─────────────────────────────────────────────────────
RECORD_TYPE      1      2       Alpha     "TR" for trade
ACCOUNT_ID       3      12      Numeric   Zero-padded
SYMBOL           15     8       Alpha     Left-aligned, space-padded
QUANTITY         23     10      Numeric   Implied 2 decimal places
PRICE            33     12      Numeric   Implied 4 decimal places
TRADE_DATE       45     8       Numeric   YYYYMMDD
SETTLEMENT_DATE  53     8       Numeric   YYYYMMDD (T+2)
ORDER_TYPE       61     1       Alpha     B=Buy, S=Sell
TRADE_ID         62     10      Alphanums Idempotency key (orderId hash)
FILLER           72     9       Alpha     Spaces (reserved)
─────────────────────────────────────────────────────
TOTAL                   80      bytes per record
```

**Format mapping is externalized to `settlement-format.yaml`** — a format change does not require code changes, only schema file and test updates. This makes the adapter maintainable by operations staff without Java knowledge. [Source: maintainability]

### 10.3 Critical Risks and Mitigations

**COBOL Copybook Discovery — Phase 0 Prerequisite** [Source: critical-review]
> The COBOL system's copybook may have undocumented fields, COMP-3 packed decimal encoding, and vendor-specific padding rules. This discovery exercise typically takes 2–4 weeks and always surfaces surprises. **Begin COBOL reverse-engineering in Phase 0 as a parallel discovery project**, not an implementation task in Phase 3. The schema above is a starting hypothesis only.

**Settlement Double-Processing During Parallel Run** [Source: critical-review]
> During the migration transition, the monolith and the Settlement Adapter must not both generate settlement files for the same orders. This is near-certain without explicit cutover coordination.
> - **Mitigation**: Add a `SETTLEMENT_LOCK` flag to the monolith configuration (set by the migration team); when `true`, the monolith's EOD process is disabled. The Settlement Adapter activates only after this flag is set. Never run both simultaneously.

**Exactly-Once File Delivery**
- Each settlement file includes a UUID `batchId`; duplicate files are rejected by a deduplication check against `processed_batches` table
- Idempotent retry: same `batchId` → same file content; COBOL system rejects re-used names with immutable file naming `settlement-{batchId}-{date}.dat`
- Audit every file write, checksum, COBOL result ingestion, and reconciliation outcome to `audit.trail` Kafka topic [Source: security]

**Break-Glass Manual Override** [Source: critical-review]
> Settlement failure has direct regulatory and financial consequences. A documented runbook must exist for manually generating the settlement file from a SQL query on the Order Service database, if the Settlement Adapter pod fails at 16:45. This runbook must be tested in staging quarterly. Never deploy a settlement-adjacent system without a tested break-glass procedure.

**SFTP Security** [Source: security]
- SFTP over SSH with host-key pinning (not NFS, which provides no authentication or encryption)
- SFTP credentials stored in HashiCorp Vault; injected via Vault Agent sidecar; rotated every 90 days
- SFTP directory permissions: write-only for adapter pod, read-only for COBOL host — no modification after write

---

## 11. Security Architecture

### 11.1 Attack Surface Inventory [Source: security]

| Attack Surface | Exposed To | Risk Level |
|---|---|---|
| API Gateway (external ingress) | Internet | CRITICAL |
| Inter-service REST (internal mesh) | Compromised pod / lateral movement | HIGH |
| Kafka brokers | Internal services | HIGH |
| PostgreSQL/TimescaleDB | Internal services | HIGH |
| SFTP / file exchange (COBOL boundary) | COBOL host | HIGH |
| WebSocket connections (Quote streaming) | Internet clients | MEDIUM |
| Kubernetes API server | Cluster operators | CRITICAL |
| Redis caches | Internal services | MEDIUM |
| CI/CD pipeline | Developer machines + registry | HIGH |
| OpenTelemetry Collector | Internal mesh | MEDIUM |

### 11.2 Authentication

**External (user-facing)**: OAuth 2.0 + OIDC via Keycloak or Auth0.
- JWTs: 15-minute expiry + 24-hour refresh tokens (rotated on use)
- JWT claims: `sub` (accountId), `region` (US/EU/APAC), `roles` (trader, admin, readonly), `jti` (for revocation)
- API Gateway validates JWT signature against IDP JWKS endpoint on every request

> **FLAG — JWT Forwarding Without Re-validation**: If downstream services accept `X-User-*` headers from the gateway without verifying they originated from the gateway (not a spoofed internal caller), a compromised pod could forge user context. **Mitigation**: Use Istio `RequestAuthentication` on each service namespace to require forwarded JWTs are valid. Or sign the forwarded claims header with the gateway's private key and have services verify the signature. [Source: security]

**Service-to-service**: Istio mTLS with SPIFFE/SPIRE identities (X.509 SVIDs). Each service has a unique SPIFFE identity (`spiffe://cluster.local/ns/<namespace>/sa/<serviceaccount>`).

**Admin operations**: Short-lived credentials via SSO (no shared static kubeconfig). Market Simulation admin endpoint requires `admin` role claim + MFA.

### 11.3 Confidentiality

- **mTLS STRICT** across all services (Istio `PeerAuthentication`)
- **TLS 1.3 minimum** on all external ingresses; AEAD ciphers only
- **Data at rest**: PostgreSQL via KMS; Redis TLS + AUTH; Kafka at-rest encryption with ACLs

> **FLAG — PII in Kafka Payloads**: Order events may contain accountId, symbol, quantity, price. If a Kafka consumer is compromised, all historical topic data is exposed. **Mitigation**: Apply per-account field-level encryption (FLE) on PII fields in Kafka messages using Vault KMS. Alternatively, use a reference-only pattern (emit only `orderId`; consumers query Order Service for full details). [Source: security]

> **FLAG — Log Scrubbing**: OpenTelemetry traces and application logs must not capture PII. **Mitigation**: Structured logging policy with a PII field deny-list filter applied at the OpenTelemetry SDK layer before export. Enforce via CI lint rules on Kafka consumer implementations. [Source: security]

### 11.4 Integrity

- **Order idempotency keys**: All buy/sell endpoints enforce 24-hour idempotency window. Duplicate submissions return the original response without double-processing.
- **Optimistic locking**: Version column on account balance prevents concurrent overdraft.
- **Order state machine** enforced in code + DB check constraints: only valid transitions allowed (e.g., `OPEN → PROCESSING → COMPLETED`; no direct `OPEN → COMPLETED`).
- **Settlement file integrity**: HMAC-SHA256 signing; write-only SFTP permissions; record count validation before processing COBOL response. [Source: security]

> **FLAG — Kafka Message Injection**: Without producer authentication, any internal pod could publish fabricated `OrderCompleted` events causing Portfolio Service to incorrectly record holdings. **Mitigation**: Kafka ACLs with SASL/SCRAM or mTLS; only the Order Service pod's service account is authorized to produce to `orders.completed`. Schema Registry with Avro enforces message schema. [Source: security]

### 11.5 Accountability

- **Immutable audit log**: Every state-changing operation emits to `audit.trail` Kafka topic (retention = infinite; compaction disabled). Audit events: `timestamp`, `actorId`, `actorType`, `action`, `resourceType`, `resourceId`, `correlationId`, `sourceIP`.
- Audit topic consumed by Audit Service writing to an append-only store (AWS QLDB, Azure Immutable Blob, or PostgreSQL with row-level security preventing UPDATE/DELETE by application roles). [Source: security]
- **Access logging**: Istio Envoy sidecars emit access logs (source identity, destination, status, latency) to ELK/Loki. Retention: 90 days hot, 7 years cold (financial regulation). [Source: security]

### 11.6 Supply Chain and Secrets [Source: security]

- Container images from minimal base (Distroless or UBI-minimal); Trivy scanning in CI; critical CVEs block deployment
- Image signing with Sigstore/Cosign; Kyverno admission controller rejects unsigned images
- **No secrets in environment variables or ConfigMaps** — all secrets via Vault Agent sidecar injection or External Secrets Operator synced from cloud KMS. Rotation: DB passwords every 30 days via Vault dynamic secrets (no pod restart required).

### 11.7 OWASP API Top 10 Mitigations [Source: security]

| OWASP Risk | DayTrader Manifestation | Mitigation |
|---|---|---|
| Broken Object Level Authorization | User A accessing User B's orders via `/orders/{id}` | Order Service enforces `accountId == JWT.sub` on every request |
| Broken Authentication | Stolen JWT | Short-lived JWTs (15 min); JWK rotation; anomaly detection |
| Broken Object Property Level Authorization | Over-posting to Account Service | Separate DTO and entity classes; explicit field allowlists |
| Unrestricted Resource Consumption | Quote WebSocket flood | 10 concurrent WS connections per user; rate limiting at gateway |
| Broken Function Level Authorization | Non-admin calling Market Sim trigger | Role-based `AuthorizationPolicy` at gateway + service level |
| Unrestricted Access to Sensitive Business Flows | Spoofed `OrderCompleted` events | Kafka producer ACLs; Avro schema enforcement |
| Server-Side Request Forgery | Crafted URLs in notification callbacks | Notification Service URL allowlist; no user-supplied redirect URLs |
| Security Misconfiguration | Default Istio ALLOW_ALL, open Redis | Deny-by-default policies; hardened `NetworkPolicy` |
| Improper Inventory Management | Undocumented internal endpoints | OpenAPI catalog; ingress whitelist of explicit paths only |
| Unsafe API Consumption | Trusting COBOL response files | Checksum + record count validation before processing |

### 11.8 Rate Limiting [Source: security]

- API Gateway: 100 req/min per user for trading endpoints; 1,000 req/min for quote reads
- WebSocket: max 10 concurrent connections per authenticated user
- Circuit breakers at Istio layer protect downstream from traffic floods

---

## 12. Observability and Maintainability

### 12.1 Distributed Tracing [Source: maintainability + performance]

- OpenTelemetry Java Agent auto-instruments all services
- Trace context propagated via W3C TraceContext headers on HTTP calls and Kafka message headers
- Istio propagates `traceparent` at the mesh layer
- Every log line, every Kafka message header, every database record written by an async consumer includes the originating `trace_id`
- **Sampling**: 100% for errors; 5% for successful calls (adjustable during load tests to 100%)

### 12.2 Metrics [Source: performance]

Micrometer with Prometheus. Key metrics per service:

- `http_server_requests_seconds{p50,p95,p99}` by endpoint and status code
- `kafka_consumer_lag_sum` per consumer group per topic
- `orders_created_total`, `saga_compensations_total`, `quote_updates_per_second`
- `cache_hit_ratio` (Redis, Quote Service)
- `websocket_sessions_active`
- `gdpr_erasure_pending_seconds` (alert at 25 days)
- `db_connection_pool_active` / `db_connection_pool_timeout_total`

**Alerting rules** (SLO-based):
| Alert | Threshold | Action |
|---|---|---|
| Quote stream p99 > 80ms | 5 min sustained | PagerDuty P2 |
| Quote stream p99 > 100ms | 1 min | PagerDuty P1 |
| Order error rate > 0.5% | 5 min | PagerDuty P1 |
| Kafka consumer lag > 10,000 msgs | 10 min | Auto-scale consumer pods |
| Saga compensation rate > 1% | — | Alert (unusual failure rate) |
| Settlement file not found at T+4h | — | PagerDuty P1 + DPO notification |
| GDPR erasure SLA > 25 days | — | Automatic DPO alert |

### 12.3 Logging [Source: performance + maintainability]

- Structured JSON logs (Logback JSON encoder); trace ID in every log line
- Fluentbit DaemonSet → Elasticsearch/OpenSearch
- Log scrubbing: PII deny-list filter at OTel SDK layer before export [Source: security]
- Retention: 90 days hot, 7 years cold (financial regulation)

### 12.4 Test Taxonomy Per Service [Source: maintainability]

```
Unit tests (fast, no I/O) — target >90% branch coverage on domain/ packages
├── Domain logic (saga state machine transitions, format transformer, GDPR handler)
├── DTO validation
└── Mutation testing: Pitest on domain/ package; build fails if score < 85% [Source: maintainability]

Integration tests (Testcontainers, ~30s per suite)
├── Repository tests (real PostgreSQL/TimescaleDB)
├── Kafka consumer/producer tests (real Kafka via Testcontainers)
├── HTTP handler tests (MockMvc / Quarkus test slice)
└── GDPR erasure handler (insert data → publish event → assert deletion)

Contract tests (Pact, ~5s per suite)
├── Provider: each service verifies API against consumer-generated Pacts
└── Avro schema compatibility: Schema Registry validates evolution on PR

Component tests (single service, all dependencies mocked via WireMock)
├── Full saga happy path with WireMock stubs for Account/Quote Services
├── Saga compensation path (Account Service returns 500 → assert compensation)
└── Circuit breaker behavior (downstream returns 503 → assert CB opens)

E2E tests (real cluster, staging)
├── Buy/sell flow end-to-end
├── GDPR erasure across all services
├── Quote stream latency under load
└── Failover: kill pod → assert circuit breaker in dependent service
```

### 12.5 Architecture Decision Records [Source: maintainability]

Every non-obvious decision is recorded in `docs/adr/`. New engineers can understand the system's shape by reading ADRs in order. ADRs explain the *why*, not just the *what*.

A CI job generates a **service dependency graph** from OpenAPI specs and Avro schema subscriptions. The graph is published to the internal wiki on every merge to main. **Circular dependencies are a CI failure.**

### 12.6 Shared Libraries [Source: maintainability]

| Library | Contents | Consumers |
|---|---|---|
| `shared-observability` | OpenTelemetry config, custom Micrometer meters, log correlation filter | All services |
| `shared-security` | JWT validation, `X-User-Id` extraction, GDPR region header parsing | Account, Portfolio, Order, Quote |
| `shared-test-support` | Testcontainers configs, WireMock stubs (generated from OpenAPI), Avro test data factories | All service test suites |
| `shared-event-schemas` | Avro schema JARs from Schema Registry | All consumers |
| `shared-resilience` | Resilience4j factory methods with project-standard circuit-breaker config | All services |

**Anti-pattern to avoid**: Do NOT create a `shared-domain` library with DTOs shared across service boundaries. Each service must own its own data types. Sharing domain types across services turns an API change into a multi-service coordination problem. [Source: maintainability]

---

## 13. Performance, Capacity, and Scalability

### 13.1 Request Latency SLOs [Source: performance]

| Endpoint | p50 | p95 | p99 | p99.9 |
|---|---|---|---|---|
| `GET /v1/quotes/{symbol}` (cache hit) | 2ms | 5ms | 10ms | 25ms |
| `GET /v1/quotes/{symbol}` (cache miss) | 15ms | 30ms | 50ms | 100ms |
| Quote WebSocket push latency | 5ms | 20ms | 80ms | 100ms |
| `POST /accounts/{id}/login` | 15ms | 30ms | 50ms | 150ms |
| `GET /portfolios/{id}` | 10ms | 30ms | 80ms | 200ms |
| `POST /v1/orders/buy` (accepted) | 20ms | 50ms | 100ms | 250ms |
| Order event → portfolio update | 50ms | 100ms | 300ms | 1000ms |

### 13.2 HPA Configuration [Source: performance]

Quote Service HPA (example):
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
  maxReplicas: 15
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
        averageValue: "600"   # scale before 800 RPS ceiling
  behavior:
    scaleUp:
      stabilizationWindowSeconds: 30    # fast scale-up for trading spikes
      policies:
      - type: Pods
        value: 3
        periodSeconds: 60
    scaleDown:
      stabilizationWindowSeconds: 300   # slow scale-down to avoid flapping
```

**KEDA for Order Service** (event-driven scaling on Kafka lag): [Source: performance]
```yaml
apiVersion: keda.sh/v1alpha1
kind: ScaledObject
metadata:
  name: order-service-keda
spec:
  scaleTargetRef:
    name: order-service
  minReplicaCount: 3
  maxReplicaCount: 12
  triggers:
  - type: kafka
    metadata:
      bootstrapServers: kafka.daytrader-infra:9092
      consumerGroup: order-service
      topic: order-commands
      lagThreshold: "100"
```

### 13.3 Critical Bottlenecks [Source: performance]

**BN-1 — PostgreSQL Connection Exhaustion (CRITICAL)**
- At 9+ pods: 9 × 20 connections = 180 (approaching PostgreSQL's 200 default limit)
- **Mitigation: PgBouncer in transaction mode is MANDATORY before Phase 3 (Order Service extraction)**
- PgBouncer multiplexes 1000+ app connections onto 20 server connections; adds ~0.5ms latency per query
- Set `max_connections=500` on PostgreSQL during Phase 0 maintenance window

**BN-2 — WebSocket Fanout CPU Saturation at Market Open (HIGH)**
- Without mitigation: CPU saturation at ~3,000 clients per pod
- With coalescing (50ms batch) + subscription filtering: ceiling raised to ~15,000 clients per pod
- HPA trigger at 4,000 active connections per pod (80% of ceiling)

**BN-3 — Argon2 Login CPU Spike at Benchmark Start (MEDIUM)** [Source: performance]
- 100 simultaneous logins at Argon2id (m=65536, t=2) = 8 CPU-seconds/burst
- At 1-core pod limit: p99 login latency = ~8 seconds during synchronized login spike
- **Mitigation**: Rate-limit `/accounts/login` at 10 RPS/pod; JWT cache for session reuse; pre-warm pods via KEDA before known benchmark start time

**BN-4 — Istio Sidecar Overhead at High RPS (MEDIUM)**
- Envoy adds ~0.5–1ms per hop and ~0.5 CPU cores per 1,000 RPS per pod
- Across 3 services × 3 pods: ~4.5 CPU cores cluster-wide at peak
- **Mitigation**: Consider Istio ambient mode (sidecar-less) for Quote Service at >1,000 RPS sustained [Source: performance]

### 13.4 Pre-Migration Benchmark Requirements [Source: performance]

Before Phase 0 completes, the following baselines must be established. Without them, it is impossible to verify non-regression:

| Benchmark | Tool | Key Metrics |
|---|---|---|
| DayTrader TradeScenario (nominal, 50 users) | DayTrader built-in | TPS, p50/p95/p99 per operation, error rate |
| DayTrader TradeScenario (stress, 200 users) | DayTrader built-in | Same at 4× load |
| Quote read throughput | Gatling/k6 | Max RPS before p99 > 50ms |
| Order write throughput | Gatling | Max TPS before error rate > 0.1% |
| Login burst (0→100 logins in 5s) | k6 | p99 login latency, CPU spike |
| WebSocket connection scale | Custom WS client | Max connections before delivery drops |
| DB connection pool saturation | pgbench + app | Connection wait time, refused rate |
| Settlement file round-trip | Manual/scripted | End-to-end: order placed → file written → confirmation |

**All benchmarks automated in CI**: run on every merge to `main` (at reduced scale); results committed to `benchmarks/` with git SHA; >10% p99 regression triggers build failure. [Source: performance]

### 13.5 Chaos Engineering Plan [Source: performance]

Starting Phase 2, weekly chaos experiments in a dedicated staging cluster:

| Experiment | Target | Expected Behavior |
|---|---|---|
| Pod kill (random) | Quote Service | Auto-restart within 30s; p99 < 100ms during restart |
| DB primary failover | Order PostgreSQL | HikariCP reconnects within 10s; <0.1% orders lost |
| Kafka broker down (1 of 3) | Kafka | Consumer rebalance within 60s; no message loss |
| Network partition | US-East ↔ EU-West | EU-West serves cached quotes; no cross-region failures |
| CPU throttle 80% | Account Service | Rate limiter activates; no cascading failure |
| Memory pressure | Portfolio Service | GC spike <500ms p99; no OOM crash |

---

## 14. Risk Register

Combined from all four source plans — all identified risks are included.

| ID | Risk | Likelihood | Impact | Mitigation | Source |
|---|---|---|---|---|---|
| R1 | **Order Saga partial failure: inconsistent financial state** (cash debited, holding not created) | Medium | CRITICAL | Saga orchestrator with explicit state machine; Transactional Outbox; idempotency keys at every step; saga compensation rate SLO alert | critical-review + performance |
| R2 | **Distributed monolith trap**: services extracted but with synchronous call chains replicating EJB coupling | Medium | HIGH | Enforce event-driven communication for all cross-service state changes; ArchUnit tests to ban synchronous calls replaceable by events | critical-review |
| R3 | **GDPR data in US-East before Day 0 remediation** | HIGH | CRITICAL (regulatory fine) | Day 0 GDPR audit + EU PII migration is non-negotiable Gate 0; Gate 0 must pass before any service extraction begins | critical-review |
| R4 | **COBOL copybook undocumented**; reverse-engineering takes longer than planned | HIGH | HIGH | Begin COBOL reverse-engineering in Phase 0 as a discovery project, not a Phase 3 implementation task | critical-review |
| R5 | **Temporal anomaly in order processing**: two concurrent orders for same stock both accepted | Medium | HIGH | Optimistic locking on account balance; explicit business + regulatory sign-off on eventual consistency semantics | critical-review |
| R6 | **Saga compensation leaves orphaned state**: reconciliation finds 0.3% discrepancy, source unknown | Medium | HIGH | Reconciliation from day 1 of Phase 4 shadow mode; alert on ANY discrepancy >0; investigate immediately (not at cutover) | critical-review |
| R7 | **Conway's Law**: team doesn't reorganize; developers add shared DB joins under deadline pressure | HIGH | MEDIUM | Enforce DB isolation at network layer (NetworkPolicy + AuthorizationPolicy) from day 1; no DB-to-DB network reachability | critical-review |
| R8 | **Settlement double-processing** during monolith/adapter parallel run | Medium | CRITICAL | `SETTLEMENT_LOCK` flag in monolith config; adapter activates only after flag set; never run both simultaneously | critical-review |
| R9 | **PgBouncer not deployed before Phase 3**: PostgreSQL connection exhaustion at 10+ pods | HIGH | CRITICAL | PgBouncer is a Phase 0 deliverable; hard gate before Phase 3 begins | performance |
| R10 | **Argon2 login CPU saturation** at benchmark start spike | HIGH | MEDIUM | Rate limiting at 10 RPS/pod; JWT session cache; pre-scale Account Service before known benchmark windows | performance |
| R11 | **Kafka MirrorMaker 2 lag** spikes above 100ms during peak quote volume | Medium | HIGH | Load-test with peak quote volume before Phase 1 cutover; Redis local cache absorbs transient lag; alert at 70ms | performance + maintainability |
| R12 | **JWT forwarding forgery**: compromised pod injects `X-User-*` headers | Low | HIGH | Istio `RequestAuthentication` per namespace; or gateway signature on forwarded claims | security |
| R13 | **Settlement file tampering** on shared SFTP/NFS volume | Low | CRITICAL | HMAC-SHA256 file signing; write-only SFTP permissions; record count validation before COBOL processing | security |
| R14 | **Kafka message injection**: forged `OrderCompleted` events corrupting portfolio | Low | HIGH | Kafka ACLs; SASL/SCRAM authentication; Avro Schema Registry enforcing schema | security |
| R15 | **PII in OTel traces/logs**: account numbers, names in distributed traces | Medium | HIGH | PII deny-list filter at OTel SDK layer before export; CI lint rules on Kafka consumer implementations | security |
| R16 | **GDPR erasure leaves copies in Kafka/WAL**: backup compliance failure | HIGH | HIGH | Crypto-shredding: per-account KMS keys in Vault; key destruction on erasure | critical-review + performance |
| R17 | **Dual-write consistency violation**: data diverges before cutover | Medium | HIGH | 15-minute consistency checker job during Phase B; alert on discrepancy; never cut over with open divergence | maintainability |
| R18 | **Contract test gaps**: breaking API changes reach production | Low | HIGH | Pact consumer-driven contract tests run in CI for every PR; provider tests block merge if contracts break | maintainability |
| R19 | **Team unfamiliar with saga/eventual consistency**: incorrect compensating transactions | Medium | MEDIUM | Dedicated training sprint before Phase 4; saga state machine documented with sequence diagrams in ADR | maintainability |
| R20 | **WebSocket fanout CPU saturation** at market open | Medium | HIGH | Update coalescing (50ms batch); subscription filtering; HPA at 4,000 connections/pod | performance |

---

## 15. Implementation Sequencing

### 15.1 Timeline Overview

```
Weeks  1–6:   Phase 0 — Foundation + pre-migration benchmarks + GDPR Day 0 audit
Weeks  3–8:   Phase 0b — COBOL copybook discovery (parallel track)
Weeks  7–12:  Phase 1 — Market Simulation extraction + Quote Service extraction
Weeks 13–18:  Phase 2 — Account Service + GDPR residency architecture
Weeks 19–26:  Phase 3 — Portfolio Service
Weeks 21–32:  Phase 4 — Order Service (overlaps Phase 3 preparation; extraction begins Phase 3 end)
Weeks 32–38:  Phase 5 — Settlement Adapter integration + Monolith decommission
```

**Timeline note**: This 36-40 week timeline is achievable for a dedicated team on a benchmark application. For a fully regulated production trading platform with new team members, legal review processes, and external GDPR/MiFID II audit requirements, budget 18–24 months. The gate criteria below must be passed regardless of timeline pressure. [Source: critical-review]

### 15.2 Phase 0 — Foundation (Weeks 1–6)

**Goal**: Infrastructure substrate. No business logic changes.

Deliverables:
- [ ] Kubernetes clusters (US-East, EU-West, APAC) with Istio installed; deny-by-default `AuthorizationPolicy`
- [ ] Kafka with MirrorMaker 2, Schema Registry, Strimzi operator
- [ ] API Gateway with passthrough routing to monolith (zero functional change)
- [ ] OTel Collector + Jaeger/Tempo + Prometheus + Grafana + Loki
- [ ] Testcontainers-based integration test framework in `shared-test-support`
- [ ] Pact contract test broker
- [ ] CI/CD pipeline with image signing (Cosign) + Trivy scanning
- [ ] Feature flag system (Unleash/LaunchDarkly)
- [ ] HashiCorp Vault + External Secrets Operator; DB credentials migrated from environment variables
- [ ] `data-classification.yaml` schema and PR checklist item
- [ ] **PgBouncer deployed per DB** (mandatory before Phase 3 but deploy now)
- [ ] Baseline benchmarks B1–B8 established and committed to `benchmarks/`
- [ ] **Security gate**: Red team review of cluster baseline configuration
- [ ] GDPR Day 0 audit: locate all EU PII in current monolith database

> **GATE 0**: Does EU PII reside outside EU-West? If YES, execute EU data residency migration BEFORE advancing to Phase 1. This is legally required regardless of project schedule. [Source: critical-review]
> **GATE 0b**: COBOL copybook discovery project underway. File format schema agreed with COBOL system owners. `settlement-format.yaml` first version committed. [Source: critical-review]

### 15.3 Phase 1 — Market Simulation + Quote Service (Weeks 7–12)

**Goal**: Validate the extraction pattern (via Market Simulation) and deliver the highest-read-volume service (Quote Service).

**Phase 1a — Market Simulation (Weeks 7–8)**
- Extract Market Simulation Service (no user traffic, no financial data, easy rollback)
- Validate Kubernetes/Istio/Kafka platform patterns at zero financial risk
- Shadow mode for 1 week; 100% cutover; monolith simulation disabled

**Phase 1b — Quote Service (Weeks 7–12, in parallel)**
- Author OpenAPI spec; establish Pact consumer tests from monolith compatibility shim
- Implement Quote Service (Quarkus + TimescaleDB + Redis + Kafka consumer)
- Deploy Debezium CDC connector from monolith `QUOTE` table → `market.quotes` topic → new Quote DB
- Deploy in shadow mode; validate <100ms P99 cross-region streaming
- Configure Istio VirtualService: 5% → 25% → 50% → 90% → 100% over 2-week ramp
- Begin Phase A/B data decoupling for Quote table

Acceptance criteria:
- Quote stream P99 < 80ms in all 3 regions under 10k concurrent SSE connections
- Zero inconsistency events in dual-write validation period (minimum 14 days)
- Pact contract tests passing in CI
- All pre-migration benchmarks within 10% of monolith baseline

> **GATE 1**: Latency SLA validated; cache invalidation correctness confirmed; stale-price scenario tested; cross-region lag documented with business sign-off on acceptable lag policy. [Source: critical-review]
> **Security gate**: WebSocket DoS testing; Redis ACL audit. [Source: security]

### 15.4 Phase 2 — Account Service + GDPR Architecture (Weeks 13–18)

**Goal**: Establish GDPR data residency boundary. Prerequisite: Gate 0 (GDPR Day 0) must be complete.

Steps:
- Author OpenAPI spec; implement Pact tests; deploy compatibility shim in `TradeAction`
- Implement Account Service with EU/non-EU deployment configurations; PostgreSQL EU instance in EU-West
- Implement Data Erasure Orchestrator with crypto-shredding; erasure SLA monitoring
- Configure DB row-level security for EU data locality
- Implement JWT issuance; externalize Liberty session management to Redis session store
- Deploy Notification Service (event-driven; no blocking dependencies; can run in parallel)
- Feature flag rollout: 1% → 10% → 50% → 100% over 4 weeks
- DPO sign-off on GDPR technical controls

> **GATE 2**: GDPR erasure end-to-end test passing (live DB + backup crypto-shredding confirmed). Zero cross-region PII leakage verified via integration test. Login p99 < 50ms. Auth regression: zero unauthorized access incidents in 2-week staging run. [Source: critical-review]
> **Security gate**: GDPR data-flow audit; cross-region data-leak test. [Source: security]

### 15.5 Phase 3 — Portfolio Service (Weeks 19–26)

**Goal**: Extract portfolio/holdings as CQRS read model.

Dependencies: Account Service (Phase 2) must be production-stable (Portfolio needs account-existence validation via API, not FK).

Steps:
- Author OpenAPI spec; implement Kafka consumer for `OrderCompleted` and `QuoteUpdated` events
- Extract `HoldingDataBean` to Portfolio Service DB as CQRS projection
- Implement portfolio valuation as local computation on denormalized quote prices (no synchronous Quote calls)
- Dual-write `HOLDING` table; validate valuation consistency
- Canary to 100%; Phase C cutover of Holding table

> **GATE 3**: Dual-write consistency checker shows zero divergence for 14 consecutive days. Portfolio staleness < 300ms P99 under nominal load. Security gate: users cannot read other users' portfolios. [Source: security]

### 15.6 Phase 4 — Order Service (Weeks 24–32, preparation from Phase 3 end)

**Goal**: Extract the most complex domain — the transaction-critical buy/sell flow with distributed saga.

**Prerequisites**: PgBouncer deployed and tested (Gate); COBOL file format reverse-engineered (COBOL copybook); GDPR erasure saga functional; Quote Service and Account Service stable for ≥ 60 days.

Steps:
1. Author OpenAPI spec; write saga state machine spec (explicit states + transitions + compensation actions + ADR)
2. Implement saga orchestrator in Order Service with Transactional Outbox
3. Implement event schemas (`OrderPlaced`, `OrderCompleted`, `OrderCancelled`, `OrderFailed`) in Avro; register in Schema Registry
4. Deploy saga trace endpoint: `GET /v1/orders/{orderId}/saga-trace`
5. Deploy in **shadow mode only** for 4 weeks; compare saga outcomes vs. monolith for mirrored traffic (requires shadow comparator infrastructure — implement in Phase 3 preparation)
6. Enable 1% canary for low-volume off-peak hours; observe saga compensation rate
7. Dual-write Order table; financial reconciliation (monolith totals = microservices totals) daily from day 1
8. Graduate canary to 100% only after 30 consecutive days of zero reconciliation discrepancy
9. Phase C Order table cutover

> **TRADE-OFF acknowledged**: Saga compensations are visible to end users (order appears briefly as OPEN before CANCELLED). Compensations are expected to be rare (<0.1%); UI shows "processing" state during saga execution.

> **GATE 4**: 30 consecutive days of daily reconciliation with zero discrepancy. Load test: 10,000 concurrent orders without saga partial failure (chaos test). COBOL settlement file accepted by staging COBOL system for 10 EOD cycles. Regulatory compliance sign-off on transaction finality semantics. [Source: critical-review + performance]
> **Security gate**: Full OWASP API Top 10 assessment on Order Service. [Source: security]

### 15.7 Phase 5 — Settlement Adapter + Monolith Decommission (Weeks 32–38)

**Goal**: Complete COBOL integration and remove the monolith.

Steps:
1. Implement Settlement Adapter (pure functions for format transformer; CronJob deployment)
2. Run in **parallel with monolith's existing EOD process** for 4 weeks; compare output files byte-for-byte
3. Enable `SETTLEMENT_LOCK` flag in monolith; adapter becomes sole EOD process
4. Monolith: confirm all routing rules point to microservices (zero traffic)
5. Keep monolith deployed with `replicas: 0` for 2 sprints as rollback option
6. Final data validation: no rows written to legacy `trade.*` tables
7. Remove monolith deployment; archive codebase
8. Performance regression suite: all SLOs met under 3× peak load

> **GATE 5**: All SLOs met under nominal and 3× peak load. Monolith routing removed. Shared DB decommissioned. Settlement Adapter: 10 consecutive successful EOD cycles. Post-migration penetration test complete. GDPR data residency final verification. [Source: security]

### 15.8 Team Structure [Source: performance]

| Team | Responsibility | Active During |
|---|---|---|
| Platform Team | K8s, Istio, Kafka, Prometheus, PgBouncer, Vault | All phases |
| Quote Team | Quote Service, Redis, WebSocket streaming, MirrorMaker | Phase 1 |
| Identity Team | Account Service, JWT, GDPR erasure, Notification Service | Phase 2 |
| Order Team | Order Service, Portfolio Service, outbox/CQRS/saga | Phase 3–4 |
| Legacy Integration Team | Settlement Adapter, COBOL bridge, dual-write reconciliation | Phase 0b + Phase 5 |
| QA / Chaos Team | Benchmarks, chaos experiments, canary analysis, security gates | All phases |

---

## 16. Architecture Decision Log

| ADR | Decision | Rationale | Alternative Considered | Why Rejected |
|---|---|---|---|---|
| ADR-001 | **Saga orchestration** (not choreography) for buy/sell flow | Financial-grade traceability requires deterministic saga state; compensations must be auditable | Choreography (each service reacts to events) | Partial failures are hard to trace across services; regulatory sign-off on eventual consistency requires deterministic state |
| ADR-002 | **Transactional Outbox** + Debezium CDC for event publishing | Guarantees exactly-once Kafka delivery without 2PC; eliminates dual-write between DB and broker | Direct Kafka publish inside DB transaction | Dual-write between DB and Kafka is not atomic; network failure after DB commit but before Kafka publish loses events |
| ADR-003 | **Pseudonymization** (not deletion) for order records on GDPR erasure | MiFID II + EU Accounting Directive require 7-year retention of trading records; GDPR Article 17(3)(b) carve-out | Full deletion of order records | Illegal under financial regulation; must be confirmed with legal counsel |
| ADR-004 | **Pseudonym token mapping in HSM-backed key store** | Re-identification risk is Tier 1; compromise of mapping table re-identifies all pseudonymized users | Store in application DB | Application DB is accessible to more services; HSM provides hardware-backed access control |
| ADR-005 | **Crypto-shredding** for GDPR Kafka compliance | Kafka logs are immutable; per-account key destruction is the only viable erasure mechanism | Delete events from Kafka (impossible) or accept non-compliance | Kafka log compaction does not delete events containing PII; regulatory risk is unacceptable |
| ADR-006 | **TimescaleDB** for Quote Service (not plain PostgreSQL) | Native time-series optimization for market data; no additional operational complexity (PostgreSQL extension) | Plain PostgreSQL + Redis | TimescaleDB provides better query performance for time-range quote aggregations at no extra ops cost |
| ADR-007 | **Deny-by-default Istio AuthorizationPolicy** from cluster bootstrap | Defense in depth; prevents lateral movement if a pod is compromised | Default ALLOW_ALL | Default ALLOW_ALL means any compromised pod can reach any other service; financial systems require zero-trust internals |
| ADR-008 | **Hexagonal architecture** (ports-and-adapters) per service | Domain logic testable without any infrastructure; pure functions for saga, formatter, valuation | Layered (controller → service → repository) | Layered architecture makes domain logic testing require Spring context startup |
| ADR-009 | **SFTP with host-key pinning** for COBOL file exchange (not NFS) | SFTP provides authentication, transport encryption, and access logging; NFS provides none natively | Shared NFS volume | NFS has no built-in access control; shared volume is a high-integrity-risk surface |
| ADR-010 | **PgBouncer mandatory** before Phase 3 | PostgreSQL connection pool exhaustion is a hard scalability ceiling at 9+ pods; must be resolved before high-write-load phases | Accept connection limit as a ceiling | Order Service requires 9–12 pods at peak; without PgBouncer, DB connection exhaustion blocks scaling |
| ADR-011 | **KEDA** for Order Service scaling | CPU/memory metrics lag actual demand; Kafka consumer lag is a leading indicator of load | HPA on CPU only | CPU-based HPA reacts after queuing has already occurred; KEDA scales before service becomes saturated |
| ADR-012 | **UUID primary keys** replacing KeySequenceDirect | Global sequence table is a contention bottleneck and a shared-state dependency across all extracting services | Keep KeySequenceDirect as a shared microservice | A shared sequence service is a single point of failure and couples all services at startup |

---

## 17. Definition of Done

The migration is complete when ALL of the following hold:

**Functional completeness**:
- [ ] All 7 microservices deployed and serving 100% of production traffic
- [ ] Monolith deployment removed from Kubernetes cluster
- [ ] Shared database decommissioned; no cross-service DB queries

**Performance SLOs** (verified by automated benchmark suite under 3× peak load):
- [ ] Quote cache hit p99 < 10ms; cache miss p99 < 50ms
- [ ] Quote streaming latency < 100ms intra-region (verified by regional probes)
- [ ] Order submission p99 < 100ms
- [ ] Login p99 < 50ms
- [ ] All benchmarks B1–B8 within 10% of pre-migration monolith baseline

**Compliance**:
- [ ] GDPR erasure saga completes within 24h in production load test
- [ ] GDPR data residency verified: EU PII does not replicate outside EU-West
- [ ] Pseudonymization end-to-end test: erasure request → order records pseudonymized → no PII recoverable without HSM key
- [ ] DPO sign-off on GDPR technical controls

**Settlement**:
- [ ] Settlement Adapter processes 5 consecutive EOD cycles without errors
- [ ] Settlement file HMAC verification passing

**Resilience**:
- [ ] Chaos suite passes: pod kill, DB failover (reconnect <10s), Kafka broker failure, network partition
- [ ] WebSocket client scale test: 15,000 concurrent connections with < 100ms p99 delivery
- [ ] PgBouncer deployed; connection pool exhaustion test passes

**Observability**:
- [ ] Distributed tracing operational (p99 trace completeness > 99%)
- [ ] All alerts and runbooks in place and tested with on-call team
- [ ] Saga trace endpoint functional for all order IDs

**Security**:
- [ ] Post-migration penetration test complete; no critical/high findings open
- [ ] Deny-by-default AuthorizationPolicy enforced across all namespaces
- [ ] Kafka producer ACLs enforced; only authorized service accounts produce to sensitive topics

---

## Appendix A: Technology Version Matrix [Source: performance]

| Component | Technology | Version |
|---|---|---|
| Service framework | Quarkus | 3.9 (LTS) |
| JVM | Eclipse Temurin | 21 (LTS) |
| Kubernetes | Kubernetes | 1.31+ |
| Service mesh | Istio | 1.23+ |
| Message broker | Apache Kafka (Strimzi) | 3.8 |
| Cache | Redis Cluster | 7.4 |
| Database | PostgreSQL 16 / TimescaleDB 2.x | Latest stable |
| Connection pool | PgBouncer | 1.23 |
| CDC | Debezium | 2.x |
| Tracing | Jaeger / Grafana Tempo | 2.x |
| Metrics | Prometheus + Grafana | 2.x / 11.x |
| Log aggregation | OpenSearch + Fluentbit | 2.x |
| OTel SDK | OpenTelemetry Java Agent | 2.x |
| Autoscaling | KEDA | 2.15 |
| Chaos engineering | Chaos Mesh | 2.7 |
| Secrets | HashiCorp Vault | 1.16+ |
| Contract testing | Pact | 4.x |
| Schema registry | Confluent Schema Registry (or Apicurio) | Latest |

---

## Appendix B: Unique Insights from Source Plans

### From plan-critical-review
- **UUID migration prerequisite**: `KeySequenceDirect` global sequence table creates a shared-state dependency; replace with UUID primary keys before any service extraction
- **Temporal anomaly risk**: Two concurrent buy orders for the last 10 shares of a stock can both succeed under eventual consistency — a real regulatory concern
- **Conway's Law risk**: Architecture mirrors organizational structure; service boundaries will only hold if separate teams own separate services
- **COBOL copybook as discovery project**: Start in Phase 0, not Phase 3; typically takes 2–4 weeks with surprises
- **Settlement double-processing**: During parallel run, monolith and adapter must be explicitly locked out from running simultaneously
- **GDPR Day 0 remediation**: If EU data is currently in US-East, this is already a violation; must be remediated before service extraction
- **Minimum viable migration**: Quote Service + GDPR residency + Settlement Adapter wrapper = viable 12-month stopping point if full decomposition ROI is unclear
- **Break-glass settlement runbook**: Manual SQL-based settlement file generation must be tested quarterly
- **Feature flag 2^N combinatorial risk**: Only all-monolith and all-microservices states are fully tested; intermediate states rely on shim correctness

### From plan-maintainability
- **Compatibility shim in TradeAction**: Explicit, testable seam between monolith and microservices; covered by Pact contract tests
- **Saga state machine as first-class module**: Finite automaton with explicit states and transitions (not scattered event handlers); readable in one place
- **Saga trace endpoint**: `GET /v1/orders/{orderId}/saga-trace` returns full saga step history — essential for production debugging
- **Mutation testing with Pitest**: `domain/` packages require >85% mutation score; prevents tests that execute code but assert nothing
- **Routing manifest YAML**: Gateway config generated from declarative manifest — no manual gateway edits
- **Dependency graph automation**: CI job generates service dependency graph; circular dependencies are a CI failure
- **GDPR data lineage**: `data-classification.yaml` + lineage tool generates DPO-auditable data flow report without reading source code
- **Anti-pattern warning**: Do NOT create a `shared-domain` library with DTOs shared across service boundaries

### From plan-performance
- **Traffic characterization from TradeScenario**: 40% quotes, 19% buy, 19% sell — drives decomposition priorities
- **Concrete resource sizing table**: Starting CPU/memory requests and limits for all services
- **HPA YAML examples**: Including Quote Service HPA and KEDA for Order Service with Kafka lag trigger
- **PgBouncer is MANDATORY before Phase 3**: Not optional — connection pool exhaustion is a hard ceiling
- **WebSocket fanout math**: 15,000 clients × 10 symbols × 20 updates/sec = 3M pushes/sec; requires coalescing + filtering
- **Argon2 login CPU spike**: Synchronized login burst at benchmark start = 8 CPU-seconds/burst at 100 concurrent logins
- **8 benchmark suites required pre-migration**: Including WebSocket scale test, settlement round-trip, and DB connection saturation
- **GDPR erasure performance test under load**: 10 concurrent erasures during nominal TradeScenario run; measure time-to-completion
- **KEDA for Order Service**: CPU/memory HPA lags demand; Kafka lag is the correct scaling signal

### From plan-security
- **Notification Service**: Explicit 7th microservice; event-driven; no blocking dependencies; build in parallel
- **OWASP API Top 10 mitigation table**: Concrete mapping from each OWASP risk to DayTrader-specific manifestation and mitigation
- **PII field-level encryption in Kafka**: Field-level encryption via Vault KMS on PII fields in Kafka messages — or use reference-only pattern (emit orderId, not PII)
- **Settlement file HMAC signing**: HMAC-SHA256 on settlement files using shared secret from Vault; write-only SFTP permissions
- **Pseudonym token mapping in HSM**: HSM-backed key store for pseudonym → accountId mapping; treat as Tier 1 security asset
- **JWT forwarding without re-validation**: Downstream services accepting gateway-injected headers without verification are vulnerable to internal spoofing
- **Kafka producer ACLs**: Without ACLs, any pod can inject `OrderCompleted` events to corrupt portfolio balances
- **Log scrubbing middleware**: OTel SDK layer deny-list filter for PII field names before export to traces/logs
- **Security gates at each migration phase**: Explicit security review checkpoints embedded in the migration timeline
- **Deny-by-default AuthorizationPolicy from cluster bootstrap**: Applied before any service is deployed; explicit allows added per communication path

---

*Plan generated: 2026-03-19*
*Method: Multi-advocate debate merge — critical-review × maintainability × performance × security*
*Scope: Apache DayTrader 7 monolith-to-microservices migration*
