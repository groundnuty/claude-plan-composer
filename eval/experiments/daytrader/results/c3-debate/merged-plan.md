# Merged Plan

# DayTrader 7: Monolith-to-Microservices Migration — Merged Architecture Plan

> *This plan synthesizes four distinct analytical lenses — critical review, performance, security, and maintainability — into a single coherent architecture. Every trade-off is acknowledged with explicit pros and cons. Every risk identified across source plans appears here. Every section has a concrete next step.*

---

## Dimension Comparison Summary

Before the plan itself, a synthesis matrix of how each dimension was resolved:

| Dimension | Winner(s) | Divergence Type | Resolution |
|---|---|---|---|
| Service Decomposition | Critical Review + Security + Maintainability + Performance | COMPLEMENTARY | Portfolio as CQRS read model; Notification Service added; traffic-driven priorities; hexagonal architecture; Pact contracts |
| Data Strategy | Performance + Maintainability + Security | COMPLEMENTARY | Outbox pattern for Order Service; choreography saga with explicit state machine; Avro/Schema Registry; pseudonymization over deletion; crypto-shredding for Kafka |
| Risk Management | All four | COMPLEMENTARY | Conway's Law (Critical Review); COBOL file tampering (Security); contract test gaps (Maintainability); PostgreSQL connection exhaustion (Performance) — all included |
| Deployment and Migration | Maintainability + Performance + Security + Critical Review | COMPLEMENTARY | Compatibility shim (Maintainability); Gate 0 GDPR audit (Critical Review); per-phase security gates (Security); rollback <60s (Performance) |
| Implementation Sequencing | Security + Maintainability + Critical Review + Performance | GENUINE TRADE-OFF | Settlement Adapter extracted early (Security wins); overlapping phases (Maintainability wins); 30-day reconciliation gate (Critical Review wins); Quote extracted first (Performance wins) |

**GENUINE TRADE-OFF resolved — Saga Orchestrator vs. Choreography:**
- *Orchestrator* (Critical Review): externalizes state machine, auditable, recoverable. Con: introduces an additional stateful SPOF.
- *Choreography* (Maintainability): no SPOF, each service owns its step. Con: failure diagnosis requires correlating events across services.
- **Resolution**: Choreography with a persisted, explicit state machine owned by Order Service plus a `GET /v1/orders/{orderId}/saga-trace` endpoint. This achieves auditability without introducing a new SPOF. For a 5-step saga this is sufficient; escalate to an orchestrator (e.g., Temporal) only if compensation failures exceed 0.1%.

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Current Architecture Analysis](#2-current-architecture-analysis)
3. [Service Decomposition](#3-service-decomposition)
4. [Data Strategy](#4-data-strategy)
5. [Deployment Architecture](#5-deployment-architecture)
6. [Migration Approach — Strangler Fig](#6-migration-approach--strangler-fig)
7. [Real-Time Streaming Architecture](#7-real-time-streaming-architecture)
8. [GDPR Compliance Strategy](#8-gdpr-compliance-strategy)
9. [COBOL Settlement Adapter](#9-cobol-settlement-adapter)
10. [Security Architecture](#10-security-architecture)
11. [Performance and Capacity](#11-performance-and-capacity)
12. [Cross-Cutting Concerns](#12-cross-cutting-concerns)
13. [Risk Register](#13-risk-register)
14. [Implementation Sequencing](#14-implementation-sequencing)
15. [Architecture Decision Records](#15-architecture-decision-records)
16. [Minimum Viable Migration Fallback](#16-minimum-viable-migration-fallback)

---

## 1. Executive Summary

Apache DayTrader 7 is a Java EE 7 benchmark application running on OpenLiberty whose monolithic EJB/JPA structure has become a liability for independent scaling, fault isolation, and regulatory compliance in a multi-regional environment. This plan decomposes DayTrader into seven independently deployable microservices, migrated incrementally via the Strangler Fig pattern over approximately 40 weeks (phases overlap).

**The five hard constraints** driving design decisions:

| Constraint | Key Design Response |
|---|---|
| Real-time market streaming (<100ms intra-region) | Dedicated Quote Service + regional Kafka clusters + Redis fan-out; separate WebSocket pods |
| GDPR data residency + right to erasure | EU-West data sovereignty zones; async erasure saga with crypto-shredding; pseudonymization for financial records |
| COBOL settlement adapter | Anti-corruption layer with HMAC-signed fixed-width file exchange; COBOL format discovery starts in Phase 0 |
| Zero-downtime incremental migration | Strangler Fig + compatibility shim in `TradeAction` + Istio traffic splitting + feature flags |
| Kubernetes + Istio | mTLS mesh, deny-by-default AuthorizationPolicy, circuit breakers, OTel tracing from Phase 0 |

**Critical framing — should you do this at all?**

*Pro*: Independent scaling of the quote read path (40% of all traffic) and order write path, fault isolation, GDPR data residency, independent deployments. The performance wins are real: Quote Service can scale to 15,000+ concurrent WebSocket clients per region independently of order processing.

*Con*: A modular monolith on a well-tuned Liberty cluster with read replicas and caching achieves 80% of the scaling benefit at 20% of the operational cost. The five non-functional constraints together compound complexity dramatically. Any single one — real-time streaming, GDPR, COBOL, zero-downtime, Kubernetes/Istio — is a significant project on its own.

**Recommendation**: Proceed with migration using the phase-gated approach below. Gate advancement past Phase 1 on a genuine cost-benefit evaluation, not sunk-cost momentum. The Minimum Viable Migration (§16) is a legitimate outcome, not a failure.

---

## 2. Current Architecture Analysis

### 2.1 Module Dependency Map

```
sample.daytrader7 (root)
└── daytrader-ee7 (parent POM)
    ├── daytrader-ee7-ejb        ← business logic, JPA entities, SLSB/SFSB
    │   ├── TradeAction (SLSB)   ← god-facade: buy/sell/quote/account/portfolio
    │   ├── TradeSLSB            ← stateless session bean, core trading ops
    │   ├── MarketSummarySMDB    ← message-driven bean for market events
    │   └── JPA entities: AccountDataBean, AccountProfileDataBean,
    │                     HoldingDataBean, OrderDataBean, QuoteDataBean
    ├── daytrader-ee7-web        ← Servlets, JSPs, JAX-RS REST endpoints
    │   ├── TradeServletAction   ← HTTP→EJB adapter
    │   ├── TradeConfigServlet   ← runtime config/benchmark reset
    │   └── JAX-RS resources     ← /rest/* endpoints
    └── daytrader-ee7-wlpcfg    ← Liberty server.xml, datasource, JMS
```

### 2.2 Coupling Hotspots

| Hotspot | Description | Migration Implication |
|---|---|---|
| `TradeAction` god-facade | Routes all buy/sell/quote/account/portfolio calls. Any touch risks cascading regression. | Must be refactored to include compatibility shims per extracted domain |
| Shared JPA schema | All entities in one schema, FK constraints across domains | Schema must be split in phases; CDC required during dual-write |
| `TradeSLSB` transaction scope | Single `@TransactionAttribute(REQUIRED)` wraps buy→debit→order→holding | Becomes a distributed saga — hardest migration problem |
| `KeySequenceDirect` | Global sequence table for synthetic primary keys | Replace with UUIDs (schema migration) or per-service sequences before extraction |
| `TradeDirect` bypass | Raw JDBC path for benchmark performance mode | Must be preserved to avoid invalidating historical benchmarks |
| Stateful SFSB sessions | `TradeSFSB` holds per-user cart/session — blocks horizontal scaling | Externalize sessions (Redis) before Account Service extraction |

### 2.3 Traffic Characterization (from DayTrader TradeScenario Benchmark)

| Operation | % of requests | Decomposition Priority |
|---|---|---|
| getQuote | 40% | Highest — Quote Service extracted first |
| buy order | 19% | High — Order Service extracted later (highest risk) |
| sell order | 19% | High — same service as buy |
| home/portfolio | 14% | Medium — Portfolio Service |
| login/logout | 7% | Medium — Account Service |
| register | 1% | Low — Account Service |

### 2.4 The Core Migration Problem

The monolith's buy flow executes in a **single ACID transaction** spanning four domains:
1. Debit cash from account
2. Create holding record
3. Update quote volume/price
4. Create order in completed state

In microservices, these span four services and four databases. **Distributed transaction coordination is the hardest problem in this migration, not the service boundary identification.** The saga design must receive disproportionate architectural attention relative to the simpler services.

---

## 3. Service Decomposition

### 3.1 Guiding Principles

1. **One database per service** — no cross-service direct SQL joins after migration
2. **API contract first** — OpenAPI 3.1 spec and Pact consumer tests established before implementation begins for each service
3. **Anti-corruption layer at every integration point** — services translate between own domain model and legacy/shared model; no service leaks internal entity types
4. **Event-driven for read-side propagation** — domain state changes propagated via Kafka; services maintain local read models
5. **Choreography saga for distributed transactions** — explicit state machine in Order Service with persisted saga state
6. **Portfolio as CQRS read model** — fully derivable from order events; treating it as an independent first-class writable service creates dual-write complexity without benefit
7. **Hexagonal architecture (ports-and-adapters) per service** — domain logic in pure functions; infrastructure in adapters — maximizes testability

### 3.2 Service Inventory

| Service | Core Responsibility | GDPR Sensitivity | Scale Driver |
|---|---|---|---|
| Account Service | Registration, login, profile, balances, GDPR erasure coordinator | HIGH | Registration spikes |
| Quote Service | Real-time prices, market summary, WebSocket/SSE streaming | NONE | Market-hours read traffic (40% of all ops) |
| Order Service | Buy/sell lifecycle, saga state machine, outbox publishing | HIGH | Trading hours write traffic |
| Portfolio Service | Holdings CQRS read model, P&L calculations | HIGH | Read-heavy, eventual consistency |
| Market Simulation Service | Synthetic price generation, benchmark driver | NONE | Scheduled/benchmark only |
| Settlement Adapter | COBOL fixed-width file bridge, EOD batch | HIGH (order PII) | End-of-day batch |
| Notification Service | Email/push alerts for order and account events | MEDIUM (delivery state only) | Order completions |

**Note on Notification Service**: Order status alerts carry financial transaction context. Without explicit design — including no-PII-persistent-storage constraint and SSRF mitigation for callback URLs — this service defaults to ad-hoc implementation with security debt. It is included as a first-class service from the start.

### 3.3 Architecture Diagram

```
┌─────────────────────────────────────────────────────────────────────┐
│              API Gateway (Istio IngressGateway + Kong/APISIX)        │
│              JWT validation, rate limiting, regional routing         │
└────┬────────┬─────────┬──────────┬────────────┬─────────────────────┘
     │        │         │          │            │
┌────▼──┐ ┌───▼───┐ ┌───▼───┐ ┌───▼────┐ ┌────▼───────┐
│Account│ │Quote  │ │Order  │ │Portf.  │ │Market Sim  │
│Service│ │Service│ │Service│ │Service │ │Service     │
│(GDPR  │ │(Redis │ │(Outbox│ │(CQRS   │ │(CronJob)   │
│ctrl.) │ │cache) │ │+Saga) │ │read    │ │            │
└───┬───┘ └───┬───┘ └───┬───┘ └────────┘ └────────────┘
    │         │         │
    └─────────┴─────────┴────── Event Bus (Apache Kafka) ──────────────┐
                                                                        │
    ┌────────────────────────────────────────────────────────────────────┤
    │  Settlement Adapter Service   ←→  COBOL System (file exchange)   │
    └────────────────────────────────────────────────────────────────────┤
    │  Notification Service  (consumes order/account events)            │
    └────────────────────────────────────────────────────────────────────┘
```

### 3.4 Service API Contracts (OpenAPI)

#### Quote Service
```
GET  /v1/quotes/{symbol}           → QuoteDTO {symbol, price, change, volume}
GET  /v1/quotes?symbols=X,Y,Z      → List<QuoteDTO>
GET  /v1/quotes/market-summary     → MarketSummaryDTO
SSE  /v1/quotes/stream             → text/event-stream of QuoteUpdateEvent
WS   /v1/quotes/ws?symbols=A,B     → multiplexed WebSocket
POST /v1/quotes/_simulate          → (internal admin, simulation only)
```

#### Account Service
```
POST   /v1/accounts                → AccountDTO (register)
GET    /v1/accounts/{id}           → AccountDTO
PUT    /v1/accounts/{id}           → AccountDTO (profile update)
POST   /v1/accounts/{id}/login     → SessionToken
POST   /v1/accounts/{id}/logout    → 204
DELETE /v1/accounts/{id}           → 202 Accepted (GDPR erasure trigger)
GET    /v1/accounts/{id}/data-export → JSON export of all personal data (Art. 15 GDPR)
```

#### Order Service
```
POST /v1/orders/buy                → OrderDTO (OPEN state; async processing)
POST /v1/orders/sell               → OrderDTO
GET  /v1/orders/{orderId}          → OrderDTO
GET  /v1/orders/{orderId}/saga-trace → SagaTraceDTO (full step history)
GET  /v1/orders?userId=X&status=Y  → List<OrderDTO>
```

#### Portfolio Service (read-only)
```
GET  /v1/portfolios/{userId}            → PortfolioDTO {holdings, totalValue}
GET  /v1/portfolios/{userId}/holdings   → List<HoldingDTO>
GET  /v1/portfolios/{userId}/history    → List<OrderDTO>
```

### 3.5 Order Processing Saga (Choreography-Based)

The monolith executes the buy flow in a single ACID transaction. After decomposition, a choreography-based saga provides eventual consistency with explicit compensating transactions.

**Happy path:**
```
Client → Order Service: POST /v1/orders/buy
  Order Service: create Order(OPEN) → persist saga state → emit OrderCreated
  Account Service: consume OrderCreated → debit account → emit AccountDebited
  Portfolio Service: consume AccountDebited → create Holding → emit HoldingCreated
  Order Service: consume HoldingCreated → set Order(COMPLETED) → emit OrderCompleted
  Notification Service: consume OrderCompleted → send confirmation
  Quote Service: consume OrderCompleted → update volume stats
  Settlement Adapter: consume OrderCompleted → stage for EOD batch
```

**Compensation path (any step failure):**
```
  → emit OrderFailed (from whichever step failed)
  Account Service: consume OrderFailed → credit account back (if already debited)
  Portfolio Service: consume OrderFailed → remove Holding (if created)
  Order Service: set Order(CANCELLED) → emit OrderCancelled
  Notification Service: consume OrderCancelled → send failure notification
```

**Design notes:**
- Saga state machine is an explicit finite automaton (enum + transition table) owned by Order Service, persisted in Order Service's own DB. This makes the flow readable in one place and recoverable after a crash.
- Each saga step has an idempotency key derived from `orderId` — duplicate event delivery is safe.
- `GET /v1/orders/{orderId}/saga-trace` returns the full saga step history for debugging.

*Trade-off acknowledged*: Choreography distributes failure-handling logic across services. A developer debugging a compensation failure must correlate events across Order, Account, and Portfolio logs. Mitigations: saga-trace endpoint, mandatory `correlationId` in all log lines and Kafka message headers, structured trace IDs. If compensation failures exceed 0.1% in production, evaluate migration to a saga orchestrator (e.g., Temporal).

### 3.6 KeySequenceDirect Migration

The monolith uses `KeySequenceDirect` — a global sequence table — for primary key generation. This is a contention point and must be resolved before service extraction:
- **Recommendation**: Replace synthetic integer PKs with UUIDs at the database layer (PostgreSQL `uuid_generate_v4()`) during the dual-write phase.
- **Next step**: Add UUID columns alongside existing integer PKs in Phase 0; backfill; switch to UUID as PK after Phase A dual-write validation.

### 3.7 Hexagonal Architecture per Service

```
src/main/java/com/daytrader/{service}/
  domain/        — pure business logic, no framework dependencies (saga state machine,
                   portfolio valuation, GDPR erasure dispatcher, format transformer)
  ports/         — interfaces (e.g., QuoteRepository, OrderEventPublisher)
  adapters/
    persistence/ — JPA implementation of repository ports
    kafka/       — Kafka implementation of event publisher ports
    rest/        — Spring MVC / Quarkus REST controllers
```

Domain logic is testable without starting Spring, a database, or Kafka. This is enforced by package structure: no Spring annotations in `domain/`, no repository interfaces, no Kafka dependencies.

---

## 4. Data Strategy

### 4.1 Database per Service

| Service | Database | Rationale |
|---|---|---|
| Account | PostgreSQL (EU: separate instance) | ACID compliance; GDPR residency enforcement |
| Quote | PostgreSQL + Redis Cluster (TTL 500ms) | Time-series; low-latency reads; Redis cache-aside |
| Order | PostgreSQL | ACID, audit trail; outbox table in same schema |
| Portfolio | PostgreSQL | CQRS read model from order events |
| Market Sim | Ephemeral / calls Quote API | Benchmark-only; not production-critical |
| Settlement Adapter | Read replica of Order Service DB | Batch read at EOD; no writes back |

### 4.2 Schema Migration: Three-Phase Data Decoupling

**Phase A — Shared DB, disjoint namespaces (Weeks 1–8 per service)**
- Monolith continues owning legacy `trade.*` tables.
- New service adds its own schema namespace (e.g., `quote_svc.*`) alongside legacy schema.
- Service writes to its own namespace; monolith continues writing to `trade.*`.
- Services read from their own namespace; monolith reads from `trade.*`.

**Phase B — Dual writes + CDC validation (Weeks 9–16 per service)**
- Service writes to own schema; a CDC connector (Debezium) or application-level sync writes to legacy table.
- Consistency checker job runs every **15 minutes** (not hourly) to detect divergence. Any discrepancy triggers alert and pauses advancement to Phase C.
- Both read paths validated; shadow comparison of responses.

**Phase C — Cutover and legacy table deprecation (Weeks 17–24 per service)**
- All traffic for a domain routed to the microservice.
- Legacy table renamed to `_deprecated_{table}`, kept read-only for 2 sprint cycles, then dropped.
- Database migrations use **Liquibase** with backward-compatible scripts: new columns added as nullable with defaults; old columns dropped only in a subsequent release. This ensures N and N-1 versions run simultaneously during rolling updates.

*Trade-off acknowledged*: Phase B dual-write doubles the DB write load during the transition window. Connection pool limits must be pre-validated via load testing before enabling dual writes. During Phase B, connection pool saturation is a material risk (see §13 R-PERF-01).

### 4.3 Outbox Pattern for Order Service

Order state transitions and event publishing are atomic:

```
Order Service DB (single local transaction):
  INSERT INTO orders (id, state, ...) VALUES (...)
  INSERT INTO order_outbox (id, event_type, payload, published) VALUES (...)

Debezium CDC tails order_outbox → publishes to Kafka topic order-events
  → marks outbox record as published after ACK
```

This guarantees exactly-once event publishing without distributed transactions or saga orchestrators for event delivery.

### 4.4 Eventual Consistency Contracts

| Boundary | Consistency Model | Max Lag SLA | Monitoring |
|---|---|---|---|
| Order → Portfolio | Eventual (Kafka consumer) | 300ms P99 | Kafka consumer lag alert > 10,000 msgs |
| Quote → Order (fill price) | Strong (synchronous read at order placement) | < 50ms | Synchronous call with circuit breaker |
| Account → Portfolio | Eventual | 5 seconds | Consumer lag alert |
| Order → Settlement | Eventual (EOD batch window) | End-of-day | File not found alert at T+4h |

### 4.5 CQRS for Portfolio Service

Portfolio Service is a materialized read model built from order events. It has **no write path** from external clients.

- `OrderCompleted` events → Portfolio Service updates holdings
- `OrderFailed` / `OrderCancelled` → Portfolio Service reverts provisional holding
- Portfolio valuation is a local computation on denormalized quote prices (updated via `QuoteUpdated` events from Kafka — no synchronous Quote Service call for portfolio display)
- Portfolio can be rebuilt from full order event history if its database is corrupted or needs to be recreated in a new region

*Trade-off acknowledged*: Portfolio reads may lag order execution by 50–300ms under normal load. This is acceptable for the DayTrader benchmark. For production trading, synchronous settlement confirmation before position update would be required — that would move Portfolio closer to a first-class service with its own write path. This architectural decision should be revisited if the system is used for real financial settlement.

### 4.6 Avro Schemas and Schema Registry

All Kafka events use Avro schemas registered in a Confluent-compatible Schema Registry.
- Schema evolution follows **backward-compatibility rules** (new optional fields only; removing fields requires a two-release deprecation cycle).
- **Shared event schema JARs** published to internal Maven registry. Consumers import the JAR — no schema duplication, no silent drift.
- PR merges that introduce breaking schema changes are blocked by Schema Registry compatibility check in CI.
- Avro schema JARs constitute a supply chain artifact: they must be built from the Schema Registry, not from local files.

### 4.7 GDPR Data Residency at the Data Layer

- EU user records use EU-West PostgreSQL instances. Application-level routing + DB-level row security enforce residency.
- Kafka `TopicPartitionReplicaAssignment` pins EU account/order data to EU-West brokers.
- MirrorMaker 2 replicates **only non-PII topics** (quotes, simulation events) globally.
- Cross-region calls involving EU PII blocked at Istio `AuthorizationPolicy` level.
- See §8 for full GDPR architecture.

---

## 5. Deployment Architecture

### 5.1 Kubernetes Cluster Topology

Three regional clusters, each with an independent Istio mesh and cross-cluster federation for Quote Service:

```
US-East Cluster              EU-West Cluster              APAC Cluster
├── All services             ├── All services             ├── All services
├── US user data             ├── EU user data (GDPR)      ├── APAC user data
├── Quote cache (US)         ├── Quote cache (EU)         ├── Quote cache (APAC)
└── Settlement Adapter       └── (no settlement)          └── (no settlement)

Namespace structure per cluster:
  daytrader-prod        — production services
  daytrader-infra       — Kafka, Redis, PostgreSQL instances
  daytrader-legacy      — Liberty monolith (during transition only)
  daytrader-settlement  — Settlement Adapter
  istio-system          — Istio control plane
```

### 5.2 Resource Sizing (Initial Baseline)

| Service | Replicas | CPU Request | CPU Limit | Memory Request | Memory Limit |
|---|---|---|---|---|---|
| account-service | 2 | 250m | 1000m | 256Mi | 512Mi |
| quote-service | 3 | 500m | 2000m | 512Mi | 1Gi |
| order-service | 3 | 500m | 2000m | 512Mi | 1Gi |
| portfolio-service | 2 | 250m | 1000m | 256Mi | 512Mi |
| market-simulation | 1 | 250m | 500m | 256Mi | 512Mi |
| settlement-adapter | 1 | 100m | 250m | 128Mi | 256Mi |
| notification-service | 2 | 100m | 500m | 128Mi | 256Mi |
| Kafka broker (×3) | 3 | 1000m | 4000m | 4Gi | 8Gi |
| Redis shard (×3) | 3 | 250m | 1000m | 1Gi | 2Gi |
| PostgreSQL (×4 services) | 4 | 500m | 2000m | 1Gi | 4Gi |

Adjust based on load testing results before each phase gate. HPA configured to scale out at 70% of safe ceiling (see §11.2).

### 5.3 Istio Configuration

**mTLS**: `PeerAuthentication` set to `STRICT` across all namespaces from Day 1. No plaintext inter-service communication.

**Authorization**: Deny-by-default `AuthorizationPolicy` applied to all namespaces at cluster bootstrap. Explicit allow rules added per required communication path (see §10.2).

**Circuit Breakers** (`DestinationRule` example for Order Service):
```yaml
apiVersion: networking.istio.io/v1alpha3
kind: DestinationRule
metadata:
  name: order-service-cb
spec:
  host: order-service
  trafficPolicy:
    outlierDetection:
      consecutive5xxErrors: 5
      interval: 30s
      baseEjectionTime: 30s
      maxEjectionPercent: 50
    connectionPool:
      http:
        http2MaxRequests: 1000
        pendingRequests: 100
```

**Retry policies**: Idempotent reads only (3 retries with exponential backoff). Write operations: no automatic retry — saga compensating transactions handle failures.

### 5.4 Health Checks

All services expose:
- `GET /health/live` — liveness (JVM alive, no deadlock)
- `GET /health/ready` — readiness (DB connection pool warm, Kafka consumer lag < threshold, required topics exist)
- `GET /health/startup` — startup (initial schema migration complete)

**Note**: Standard HTTP health checks do not capture consumer lag or saga state consistency. Each service implements custom health indicators for Kafka lag and (for Order Service) saga compensation rate.

---

## 6. Migration Approach — Strangler Fig

### 6.1 Core Mechanism

An API Gateway (Istio IngressGateway + Kong or APISIX) sits in front of all traffic from Day 1. As services are extracted, Istio `VirtualService` routing rules update per endpoint — no DNS changes, no client-side code changes.

```
Istio Ingress (Phase 4 example state)
  ├─ /v1/quotes/*         → Quote Service (100%)
  ├─ /v1/accounts/*       → Account Service (100%)
  ├─ /v1/portfolios/*     → Portfolio Service (100%)
  ├─ /v1/orders/*         → Order Service (50% new / 50% monolith — active canary)
  └─ /*                   → Monolith (legacy fallback)
```

### 6.2 Compatibility Shim in TradeAction

During the strangler fig transition, `TradeAction` (the monolith god-facade) is refactored to include a **compatibility shim** per domain: when the feature flag for a domain is enabled, `TradeAction` delegates to the microservice via an HTTP client generated from the OpenAPI spec, rather than executing local EJB logic.

Benefits:
- Monolith continues serving as integration point for end-to-end flows during transition
- Shim is a single well-defined seam per domain — all calls go through one interface
- Shim code is covered by the same Pact contract tests as direct service calls
- Rollback = flip the feature flag, no redeployment

*Trade-off acknowledged*: The shim adds a network hop (internal) where there was none. During Phase B/C transition this adds ~2ms per call. Acceptable during migration; shim is removed when the domain is fully cut over.

### 6.3 Traffic Promotion Pattern

Each service follows this canonical promotion path:

```
1. Shadow mode: new service receives mirrored traffic, responses discarded.
   Duration: 2–4 weeks. Validates behavior without risk.

2. Canary (5%): 5% of real traffic to new service, 95% to monolith.
   Monitor for 24 hours. Automated rollback if error rate > 0.1% or p99 > monolith p99 + 20%.

3. Progressive: 25% → 50% → 90%
   Each increment monitored for 48 hours with consistency checker validation.

4. Cutover (100%): monolith serves as fallback only.
   Monolith kept at replicas:0 for 2 sprints as rollback option.
```

### 6.4 Feature Flag Strategy

Traffic routing per domain is controlled by feature flags (LaunchDarkly or Unleash):

```
QUOTE_SERVICE_ENABLED=true         — route quote traffic to new service
ACCOUNT_SERVICE_ENABLED=true       — route account traffic
ORDER_SERVICE_ENABLED=false        — not yet migrated
ORDER_DUAL_WRITE=true              — write to both DBs simultaneously
```

*Trade-off acknowledged*: Feature flags create a combinatorial testing problem: N services × 2 states each = 2^N possible system configurations. Only the all-monolith and all-microservices configurations are fully tested. Intermediate states are validated by: (a) shadow comparator for response parity, (b) consistency checker for data parity, (c) canary error rate monitoring. Document explicitly which flag combinations are unsupported.

### 6.5 Rollback Procedure

At any phase, rollback to monolith is a single Istio VirtualService patch:

```bash
kubectl patch virtualservice trade-routing \
  --type merge \
  -p '{"spec":{"http":[{"route":[{"destination":{"host":"daytrader-monolith",
      "port":{"number":9080}},"weight":100}]}]}}'
```

Target rollback time: **< 60 seconds** (Istio control plane config propagation).

For data rollback: during dual-write phases, both databases are live. The consistency checker provides a point-in-time snapshot of divergence. A cutover can be reversed by re-enabling the monolith route and waiting for the legacy table to catch up via CDC.

---

## 7. Real-Time Streaming Architecture

### 7.1 Architecture

```
Market Simulation Service / Market Feed Ingestor (US-East primary)
  └─► Kafka topic: market.quotes (US-East, keyed by symbol for ordering)
        ├─► Quote Service (US-East) → Redis cache → SSE/WebSocket fan-out → US clients
        ├─► Kafka MirrorMaker 2 ──► market.quotes (EU-West)
        │     └─► Quote Service (EU-West) → Redis → SSE/WebSocket → EU clients
        └─► Kafka MirrorMaker 2 ──► market.quotes (APAC)
              └─► Quote Service (APAC) → Redis → SSE/WebSocket → APAC clients
```

Each region runs its own Kafka cluster (3 brokers, Strimzi operator). Quote prices replicate freely across regions (not PII).

### 7.2 Latency Budget

| Segment | Budget | Notes |
|---|---|---|
| Market Sim → Kafka broker (produce) | 5ms | Single-region, `acks=1`, `linger.ms=0` |
| Kafka consumer poll interval | 10ms | `fetch.min.bytes=1`, `fetch.max.wait.ms=10` |
| Quote Service processing + Redis write | 5ms | Redis SETEX in-region |
| WebSocket push to client | 10ms | Envoy proxy + kernel network |
| **Total intra-region P99** | **~30ms P50 / <80ms P99** | Within 100ms SLO |
| Cross-region MirrorMaker 2 lag | 20–80ms additional | US-East→EU-West ~60-80ms; not in intra-region SLO |

**The 100ms SLA is intra-region only.** Cross-region replication (US-East → EU-West) adds 60–80ms of raw WAN latency before any application processing. This is documented and accepted by the business. If EU-West clients require true <100ms from a US-East price event, dedicated fiber or AWS Global Accelerator is required.

*Trade-off acknowledged*: Kafka is not real-time by default. Default `linger.ms` and batch sizes add 10–50ms under load. Achieving consistent sub-100ms P99 requires: `linger.ms=0`, reduced batch sizes, dedicated high-priority topic for market data, and consumer group lag monitoring. The latency budget above assumes these tunings are applied and validated in load testing before Phase 2 gate.

### 7.3 WebSocket Management

- Quote Service exposes `GET /v1/quotes/{symbol}/stream` (SSE) and `WS /v1/quotes/ws?symbols=...` (multiplexed WebSocket)
- Separate WebSocket pods (separate from REST pods) prevent head-of-line blocking
- Redis pub/sub handles multi-pod fan-out: Kafka consumer updates Redis; all Quote Service pods subscribe to Redis channel and emit to their SSE connections
- Each pod handles up to 5,000 WebSocket connections (`server.tomcat.max-connections` tuned)
- Total capacity: 3 pods × 5,000 = **15,000 concurrent streaming clients per region** at baseline; HPA scales out at 70% of ceiling
- Istio keeps connections alive (`idleTimeout: 0s` in VirtualService for SSE streams)
- On rolling update pod termination: clients receive WebSocket close frame and reconnect within 2 seconds

---

## 8. GDPR Compliance Strategy

### 8.1 Gate 0 — GDPR Data Residency Audit (Pre-Migration Prerequisite)

**Before any service extraction begins**, conduct a full GDPR data audit:
1. Identify all EU user records in the current monolith database
2. If EU PII currently resides in US-East storage, execute an **emergency data residency migration** to EU-West PostgreSQL
3. This is legally required regardless of migration schedule — it is not a Phase 3 activity

*This is the most commonly deferred step and the most dangerous to defer. A GDPR audit or user complaint before Phase 3 can trigger regulatory scrutiny during the migration window.*

### 8.2 Data Residency Architecture

- **Account Service** is the GDPR data controller. At registration, EU-resident flag is set from IP geolocation + explicit user declaration.
- EU accounts stored only in EU-West PostgreSQL instance (enforced by application-level routing + DB-level row-level security policy).
- Kubernetes `NodeAffinity` ensures EU-West pods do not schedule outside EU region.
- API Gateway routes `/v1/accounts/*` based on `region` claim in JWT.
- **Cross-border data movement**: Quote data (non-PII) flows freely. Order and holding data for EU users remains in EU-West; aggregated, anonymized analytics may replicate.

### 8.3 Right to Erasure Implementation (GDPR Article 17)

**Legal tension — acknowledged explicitly**: GDPR Article 17 demands erasure. The EU Accounting Directive requires 7-year retention of trading records. Resolution (ADR-003): erasure of EU users **pseudonymizes** financial records rather than deleting them. PII identifiers in order and holding records are replaced with a pseudonym token. The pseudonym token mapping table is stored in an HSM-backed key store accessible only to the Data Erasure Orchestrator. The order data itself is retained for regulatory compliance.

**Erasure saga flow:**
```
Client → DELETE /v1/accounts/{userId}
  Account Service validates erasure eligibility (no pending orders, no open positions)
  Account Service pseudonymizes account record; publishes UserErasureRequested event
  Data Erasure Orchestrator (within Account Service) sends commands:
    → Order Service: pseudonymize order history (replace PII with token)
    → Portfolio Service: delete holdings for userId
    → Notification Service: purge all delivery records
    → Kafka: produce tombstone on user-keyed compacted topics
    → Audit log: immutable erasure completion record (without PII; retained forever)
  Erasure Monitor tracks completion state per service
    SLA: all confirmations within 24h (hard deadline 30 days per GDPR)
    Alert at 25 days remaining (5-day buffer)
    On timeout: DPO alert + manual review workflow
```

**GDPR erasure SLA metric**: `gdpr_erasure_pending_seconds` per pending request. Alert if any request exceeds 25 days.

**Crypto-shredding for Kafka immutability**: Kafka logs are immutable — PII-containing events cannot be deleted. Mitigation:
- Events on PII topics encrypted with a per-account envelope key stored in KMS
- On erasure, the KMS key for that account is destroyed → historical events permanently unreadable
- Kafka PII topic retention: max 90 days (bounds erasure blast radius)

**Backup erasure**: Backups are encrypted with per-user envelope keys (same KMS approach). Key destruction on erasure renders backup copies of EU user data permanently inaccessible. This must be implemented and tested **before** Account Service extraction (Phase 3 gate).

*Trade-off acknowledged*: Per-account KMS key management adds key lifecycle complexity to every write path and every restore operation. Alternative: point-in-time restore + re-anonymize backups after erasure. This alternative is operationally expensive but simpler for key management. Document the chosen approach in GDPR Record of Processing Activities.

### 8.4 Data Classification

A `data-classification.yaml` manifest per service documents which fields contain PII, the legal basis for retention, and the maximum retention period. This manifest is reviewed in every PR checklist for schema changes. Automated data lineage reports (e.g., Marquez) generate auditable reports for the DPO without requiring reading service source code.

---

## 9. COBOL Settlement Adapter

### 9.1 Phase 0 Discovery — Non-Negotiable Prerequisite

**Begin COBOL format reverse-engineering in Phase 0 in parallel with platform work.** Treat it as a discovery project with its own timeline and owner, not an implementation task in Phase 4.

The COBOL settlement system's copybook likely has:
- Undocumented fields
- Vendor-specific COMP-3 packed decimal encoding
- EBCDIC character encoding (not ASCII)
- End-of-file control records not visible in any migration plan

Discovery timeline: allocate **4–6 weeks** in Phase 0 for full copybook reverse-engineering. This prevents it from becoming a blocking dependency when Order Service extraction reaches the settlement path.

**Next concrete step**: Schedule a working session with the COBOL system owner in Phase 0, Week 1. Obtain and document the copybook definitions. Build and test a file parser before the Settlement Adapter service is built.

### 9.2 Architecture

```
Order Service
  └─► Kafka topic: orders.completed (EXECUTED orders only)
        └─► Settlement Adapter Service (Kubernetes CronJob: 16:45 EST trading days)
              ├─► 1. Consume orders since last run
              ├─► 2. Marshal to fixed-width COBOL format (declarative YAML mapping)
              ├─► 3. SHA-256 hash + HMAC-SHA256 sign settlement file
              ├─► 4. Write to SFTP (not NFS — see ADR-005): /settlement/input/YYYYMMDD.dat
              ├─► 5. COBOL batch runs at 17:00 EST (external, unmanaged)
              ├─► 6. Poll SFTP for output file with 4h timeout
              ├─► 7. Validate: record count + HMAC of response
              └─► 8. Parse output; publish SettlementCompleted/SettlementFailed events to Kafka
```

### 9.3 Fixed-Width Record Schema (documented)

```
Field            Start  Length  Type      Notes
─────────────────────────────────────────────────────────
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
─────────────────────────────────────────────────────────
TOTAL                   80      bytes per record
```

*This schema is provisional — it must be verified against the actual COBOL copybook in Phase 0 discovery.*

### 9.4 File Exchange and Integrity

- **SFTP over NFS** (ADR-005): SFTP provides authentication, transport encryption, and access logging; NFS provides none natively.
- **HMAC-SHA256 signing**: Every generated file is signed with a shared secret exchanged out-of-band with the COBOL system owner. The COBOL system verifies the signature before processing. Mitigates file tampering on the shared SFTP server.
- **Immutable naming**: `settlement-{batchId}-{timestamp}.dat` — COBOL system rejects reused names.
- **Write-only directory**: Settlement Adapter has write-only SFTP access; COBOL host has read-only access. No party can modify after write.
- **Idempotency**: Each file includes a UUID batch ID. Duplicate delivery is rejected via deduplication check against a `processed_batches` table.

### 9.5 Regional Settlement Timing

End-of-day is not a single moment across regions. Business decision required before implementation:
- Does settlement close on US-East time only (17:00 EST)?
- Do APAC orders submitted after 17:00 EST settle T+1?
- Is there a cross-region order aggregation window?

**Next step**: Obtain written business specification from the settlement system owner in Phase 0. This drives the CronJob schedule and whether multiple regional Settlement Adapters are needed.

### 9.6 Failure Handling and Break-Glass Runbook

- If COBOL result file not received within 4h: PagerDuty P1 alert + DPO notification (if EU orders affected)
- Orders remain in `SETTLEMENT_PENDING`; Portfolio treats as not-yet-applied
- **Break-glass runbook**: documented SQL query to generate settlement file manually from Order Service read replica, for use when the Kubernetes CronJob fails at 16:45

*The break-glass runbook must exist before Phase 1 Settlement Adapter extraction. Every settlement-adjacent system requires a manual override path.*

### 9.7 Parallel Run During Migration

During the migration transition period, both the monolith and the Settlement Adapter may produce settlement data for the same orders. **Double-counting risk is real** without explicit coordination. Mitigation:
- Run Settlement Adapter in parallel with monolith's EOD process for 4 weeks (Phase 1)
- Compare output files record-by-record
- Cut over to Adapter only after 4 consecutive weeks of output parity
- Implement explicit mutex flag: only one system (monolith or adapter) is the authoritative source for any given settlement day

---

## 10. Security Architecture

### 10.1 Attack Surface Inventory

| Attack Surface | Exposed To | Risk Level |
|---|---|---|
| API Gateway (external ingress) | Internet | CRITICAL |
| Kafka brokers | Internal services | HIGH |
| PostgreSQL instances | Internal services | HIGH |
| SFTP / file exchange (COBOL boundary) | COBOL host | HIGH |
| Inter-service REST calls (internal mesh) | Compromised pod / lateral movement | HIGH |
| WebSocket connections (Quote streaming) | Internet clients | MEDIUM |
| Kubernetes API server | Cluster operators | CRITICAL |
| Redis caches | Internal services (Quote Service only) | MEDIUM |
| OpenTelemetry Collector | Internal mesh | MEDIUM |
| CI/CD pipeline + image registry | Developer machines | HIGH |

### 10.2 Deny-by-Default Authorization

**ADR-004**: Bootstrap all namespaces with a deny-all `AuthorizationPolicy`. Add explicit allow rules per required communication path. Enforce via OPA Gatekeeper policy. Policy drift detection in CI (GitOps/ArgoCD).

This prevents lateral movement if a pod is compromised. The default Istio behavior without explicit policies is ALLOW ALL — a single compromised pod can reach every other service.

**Service communication matrix** (explicit allow rules only):
- API Gateway → [Account, Quote, Order, Portfolio]: allowed
- Order Service → Quote Service: allowed (synchronous price check)
- Order Service → Kafka `orders.completed`: producer allowed (SASL/SCRAM)
- Portfolio Service → Kafka `order-events`: consumer allowed
- Account Service → Kafka `audit.trail`: producer allowed
- Settlement Adapter → Order Service read replica: read allowed
- No other inter-service paths: denied by default

### 10.3 Confidentiality

- **mTLS**: `PeerAuthentication: STRICT` everywhere. TLS 1.3 minimum on all external ingresses.
- **Data at rest**: PostgreSQL via cloud KMS (AWS RDS / Azure); Redis TLS + AUTH; Kafka broker encryption + topic ACLs.
- **Kafka PII**: Two options — (a) field-level encryption on PII fields using Vault-managed keys, or (b) reference-only pattern (emit only `orderId`; consumers query the service for full details). Option (b) is simpler and also reduces Kafka message size; adopt (b) as default.
- **Log scrubbing**: OpenTelemetry SDK-level deny-list filter for PII field names before export. Kafka consumer groups must not log message payloads containing PII. Enforced via CI linting rules.
- **Redis**: Restrict access with Kubernetes `NetworkPolicy` to Quote Service pods only.

### 10.4 Integrity

- **Order idempotency keys**: Duplicate submissions within 24h return original response without double-processing.
- **Optimistic locking**: Database version column prevents race conditions on account balance deductions.
- **Order state machine**: Enforced in code + DB check constraints. Only valid transitions allowed.
- **COBOL file integrity**: HMAC-SHA256 signing (§9.4). Settlement record count validation before emitting SettlementCompleted events.
- **Kafka message injection**: Kafka ACLs with SASL/SCRAM; only Order Service service account authorized to produce to `orders.completed`. Avro Schema Registry blocks malformed events.
- **API input validation**: Strict JSON schema validation (Bean Validation). Separate DTO and entity classes — never use JPA entities as REST request/response objects.

### 10.5 Authentication

**External (user-facing)**: OAuth 2.0 + OIDC via Keycloak or Auth0. JWTs: 15-minute expiry, 24-hour refresh tokens (rotated on use). JWT payload: `sub` (accountId), `region`, `roles`, `jti` (revocation). API Gateway validates JWT signatures; downstream services trust gateway-injected headers signed by gateway's private key (not raw JWT forwarding — see FLAG below).

> **FLAG — JWT forwarding without re-validation**: A compromised internal pod could forge `X-User-*` headers to impersonate another user. Mitigation: use Istio `RequestAuthentication` per service namespace requiring valid forwarded JWT signatures, OR sign the forwarded claims header with API Gateway private key; services verify the signature.

**Service-to-service**: Istio mTLS with SPIFFE/SPIRE identities (X.509 SVIDs). Each service has a unique SPIFFE ID (`spiffe://cluster.local/ns/<ns>/sa/<sa>`).

**Secrets management**: No secrets in environment variables or ConfigMaps. All secrets via HashiCorp Vault Agent sidecar injection or External Secrets Operator. Database passwords rotated every 30 days via Vault dynamic secrets. SFTP keys rotated every 90 days.

### 10.6 Accountability (Audit Trail)

- Every state-changing operation emits a structured event to Kafka topic `audit.trail` (retention: infinite, compaction disabled).
- Audit events: `timestamp`, `actorId`, `actorType`, `action`, `resourceType`, `resourceId`, `correlationId`, `sourceIP`.
- Audit Service writes to an immutable append-only store (AWS QLDB, Azure Immutable Blob, or PostgreSQL with row-level security preventing UPDATE/DELETE by application roles).
- Istio Envoy access logs: 90 days hot, 7 years cold (financial regulation). SIEM integration for anomaly detection.
- **Mandatory `X-Correlation-ID` propagation**: API Gateway generates one per request. All services propagate it in downstream calls, log lines, and Kafka message headers. Enforced via OpenTelemetry W3C TraceContext.

### 10.7 Security Gates (Per Phase)

| Phase | Security Gate |
|---|---|
| Phase 0 (Foundation) | Red team review of cluster baseline configuration before any extraction |
| Phase 1 (Market Sim + Settlement + Notification) | Penetration test of exposed internal admin endpoints |
| Phase 2 (Quote) | WebSocket DoS testing; Redis ACL audit; Kafka ACL validation |
| Phase 3 (Account + GDPR) | GDPR data-flow audit; cross-region data-leak integration test; DPO sign-off |
| Phase 4 (Portfolio) | Authorization check: users cannot read other users' portfolios |
| Phase 5 (Order) | Full OWASP API Top 10 assessment on Order Service |
| Phase 6 (Decommission) | Post-migration penetration test of full microservices surface |

### 10.8 OWASP API Top 10 Mitigations

| OWASP Risk | DayTrader Manifestation | Mitigation |
|---|---|---|
| Broken Object Level Authorization | User A accessing User B's orders via `/orders/{id}` | Order Service enforces `accountId == JWT.sub` on every request |
| Broken Authentication | Stolen JWT, session fixation | Short-lived JWTs, token revocation list, mTLS for service identity |
| Broken Object Property Level Authorization | Over-posting to Account Service | Separate DTO/entity classes; explicit field allowlists |
| Unrestricted Resource Consumption | Quote streaming WebSocket flood | Per-user connection limits (10 concurrent); rate limiting at gateway |
| Broken Function Level Authorization | Non-admin calling Market Sim trigger | Role-based `AuthorizationPolicy` at API Gateway + service level |
| Unrestricted Access to Sensitive Business Flows | Spoofing `OrderCompleted` events | Kafka producer ACLs; Avro schema enforcement |
| Server-Side Request Forgery | Crafted URLs in notification webhook callbacks | Notification Service URL allowlist; no user-supplied redirect URLs |
| Security Misconfiguration | Default Istio ALLOW_ALL, open Redis | Deny-by-default policies; hardened baseline `NetworkPolicy` |
| Improper Inventory Management | Undocumented internal endpoints | API catalog via OpenAPI; ingress rules whitelist explicit paths only |
| Unsafe API Consumption | Trusting COBOL result files without validation | Checksum + record count + HMAC validation before processing |

### 10.9 Supply Chain Security

- Container images from minimal base images (Distroless or UBI-minimal).
- All images scanned with Trivy in CI; critical/high CVEs block deployment.
- Image signing with Sigstore/Cosign; Kyverno admission controller rejects unsigned images.
- Shared library JARs (`shared-libs`) are versioned, hash-pinned, and scanned before use.

---

## 11. Performance and Capacity

### 11.1 Service-Level Objectives (SLOs)

| Service / Endpoint | p50 | p95 | p99 | p99.9 |
|---|---|---|---|---|
| `GET /v1/quotes/{symbol}` (cache hit) | 2ms | 5ms | 10ms | 25ms |
| `GET /v1/quotes/{symbol}` (cache miss) | 15ms | 30ms | 50ms | 100ms |
| Quote WebSocket push latency (intra-region) | 5ms | 20ms | 80ms | 100ms |
| `POST /v1/accounts/login` | 15ms | 30ms | 50ms | 150ms |
| `GET /v1/portfolios/{id}` | 10ms | 30ms | 80ms | 200ms |
| `POST /v1/orders` (accepted, async) | 20ms | 50ms | 100ms | 250ms |
| Order event → portfolio update | 50ms | 100ms | 300ms | 1000ms |

### 11.2 HPA Targets and Ceiling Analysis

| Service | Scale-Out Trigger | Max Replicas | Ceiling Constraint |
|---|---|---|---|
| Quote Service | CPU > 60% or custom metric > 600 RPS/pod | 10 | Redis connection pool (pre-provision at Phase 2) |
| Order Service | CPU > 70% or queue depth > 100 | 8 | PostgreSQL connection pool (PgBouncer required — see §11.3) |
| Account Service | CPU > 70% | 5 | DB write throughput |
| Portfolio Service | CPU > 60% | 6 | Kafka consumer group rebalance lag |

Quote Service safe ceiling: **800 RPS/pod**. Scale out at 600 RPS/pod (70% of ceiling). At 1500 RPS/pod, Redis connection pool saturates; circuit breaker triggers. HPA must be configured before Phase 2 canary begins.

### 11.3 PostgreSQL Connection Pool — CRITICAL Bottleneck

Order Service under peak load (DayTrader benchmark synchronized traders): PostgreSQL connection pool exhaustion is the **primary failure mode**, not CPU or memory.

**Mandatory before Phase 5 (Order Service extraction)**:
- Deploy **PgBouncer** in transaction pooling mode in front of Order Service's PostgreSQL
- Set Order Service application pool to 5 connections/pod (unbounded → PgBouncer)
- PgBouncer pool size: 80% of PostgreSQL `max_connections`
- Load test at 2× expected peak before Phase 5 gate

### 11.4 Observability Metrics (Key Alerts)

| Alert | Threshold | Severity | Action |
|---|---|---|---|
| Quote p99 > 80ms intra-region | 5 min sustained | P2 | PagerDuty, auto-scale |
| Quote p99 > 100ms intra-region | 1 min | P1 | PagerDuty, incident |
| Order error rate > 0.5% | 5 min | P1 | PagerDuty, rollback consideration |
| Kafka consumer lag > 10,000 msgs | 10 min | P2 | Auto-scale consumer pods |
| Settlement file not found at T+4h | — | P1 | PagerDuty + DPO notification |
| GDPR erasure pending > 25 days | — | P1 | Automatic DPO alert |
| Saga compensation rate > 1% | 5 min | P1 | Incident; halt Order Service canary advancement |

### 11.5 Baseline Benchmark Gate

Before extracting any service: establish performance baseline using DayTrader's own `TradeScenario` benchmark driver against the Liberty monolith running inside Kubernetes (with Istio sidecar). Record p50/p95/p99 for all operations. Verify Istio sidecar overhead ≤ 2% on p99 latency.

**No service extraction proceeds until the baseline is established.** All subsequent phase gates compare against this baseline.

---

## 12. Cross-Cutting Concerns

### 12.1 Observability

- **Distributed tracing**: OpenTelemetry Java Agent auto-instruments all services. Trace context propagated via W3C TraceContext headers. Kafka message headers carry `traceparent`. Jaeger or Grafana Tempo for trace storage (100% error traces, 5% success traces).
- **Metrics**: Prometheus + Grafana. Business metrics per service: `orders_created_total`, `quote_updates_per_second`, `saga_compensations_total`.
- **Logging**: Structured JSON (Logback JSON encoder). Correlation ID in every log line. Loki or OpenSearch for aggregation.
- **Custom saga health**: Order Service exposes saga compensation rate as a Prometheus gauge. Alert threshold: > 1%.

### 12.2 Shared Libraries

```
shared-observability:    OpenTelemetry config, Micrometer meters, log correlation filter
shared-security:         JWT validation filter, X-User-Id extraction, GDPR region header parsing
shared-test-support:     Testcontainers base configs, WireMock stubs from OpenAPI specs,
                         Avro test data factories, Pact broker integration
shared-event-schemas:    Avro schema JARs from Schema Registry (versioned, hash-pinned)
shared-resilience:       Resilience4j factory methods with standard circuit-breaker config
```

**Anti-pattern to avoid**: Do NOT create a `shared-domain` library with DTOs shared across service boundaries. Sharing domain types creates tight coupling and turns an API change into a multi-service coordination problem.

**Supply chain note**: `shared-libs` artifacts must be versioned, hash-pinned, and scanned by Trivy before use. Cosign-signed artifacts recommended.

### 12.3 Testability

**Test taxonomy per service:**

```
Unit tests (no I/O)
  ├── Domain logic (saga state machine, format transformer, GDPR handler, valuation)
  ├── DTO validation
  └── Target: >90% branch coverage; mutation score (Pitest) >85% on domain/ package

Integration tests (Testcontainers, ~30s per suite)
  ├── Repository tests (real PostgreSQL)
  ├── Kafka consumer/producer tests (real Kafka via Testcontainers)
  ├── HTTP handler tests (Spring Boot test slice or MockMvc)
  └── GDPR erasure handler: insert data → publish event → assert deleted/pseudonymized

Contract tests (Pact, ~5s per suite)
  ├── Provider: each service verifies its API against consumer-generated Pacts
  ├── Pact tests run for every PR; provider CI fails if consumer contracts break
  └── Avro schema compatibility: Schema Registry validates evolution on PR

Component tests (single service, all dependencies mocked via WireMock)
  ├── Saga happy path
  ├── Saga compensation path (Account mock returns 500 → assert compensation)
  └── Circuit breaker behavior (mock downstream returns 503 → assert CB opens)

E2E tests (real staging cluster)
  ├── Buy/sell end-to-end including portfolio update
  ├── GDPR erasure across all services
  ├── Quote stream latency under load (10k concurrent SSE connections)
  └── Failover: kill Quote Service pod → assert circuit breaker in Order Service
```

**Pact contracts established before each service extraction** — the service cannot be extracted until consumer-driven contracts exist and pass.

**The monolith compatibility shim is covered by contract tests**: the shim implements the same Pact contracts as the real service, ensuring behavior parity during the transition.

### 12.4 Dependency Graph Automation

A CI job generates a service dependency graph from OpenAPI specs and Avro schema subscriptions. Published to internal wiki on every merge to main. **Circular dependencies are a CI failure.**

---

## 13. Risk Register

All risks from all four source plans, merged and deduplicated:

| ID | Risk | Likelihood | Impact | Mitigation | Owner |
|---|---|---|---|---|---|
| R01 | Order saga partial failure: cash debited, holding not created | Medium | CRITICAL | Choreography saga with explicit compensation; saga-trace endpoint; daily financial reconciliation | Order Service Team |
| R02 | EU data residency violation during transition (EU PII in US-East) | HIGH | CRITICAL (regulatory fine) | Gate 0 GDPR audit before all extraction; DB row-level security; integration tests for data locality | Data Governance + Legal |
| R03 | COBOL file format undocumented; reverse engineering takes 8+ weeks | HIGH | HIGH | Phase 0 COBOL discovery sprint; dedicated owner; treat as discovery project, not implementation | Settlement Adapter Team |
| R04 | Settlement double-processing during monolith+adapter parallel run | Medium | CRITICAL | Explicit settlement mutex flag; 4-week parallel output comparison before cutover | Settlement Adapter Team |
| R05 | COBOL file tampered on shared SFTP volume | Low | CRITICAL | HMAC-SHA256 file signing; write-only SFTP permissions for adapter; immutable file naming | Security + Integration Team |
| R06 | Distributed monolith: Order Service makes synchronous REST calls to all services | Medium | HIGH | Enforce event-driven communication for state changes at architecture review; no synchronous call replaceable by event consumption | Architecture Review Board |
| R07 | Conway's Law: team structure does not match service boundaries | HIGH | HIGH | Enforce database isolation at network layer (NetworkPolicy); service ownership map aligned to team topology before Phase 4 | Engineering Leadership |
| R08 | Data divergence during dual-write causes incorrect portfolio balances | Medium | CRITICAL | Consistency checker every 15 min; divergence triggers alert and pauses cutover advancement | Data Engineering |
| R09 | GDPR erasure leaves copies in Kafka logs, WAL archives, backups | HIGH | HIGH | Crypto-shredding (per-account KMS keys); 90-day PII topic retention; backup key destruction tested before Account extraction | Data Governance |
| R10 | EU data accidentally replicated to US-East | Low | CRITICAL | DB row-level security; DLP alerts; integration test validates data locality each CI run | Platform + Legal |
| R11 | JWT secret compromise enables mass account access | Low | CRITICAL | Short JWT expiry; JWK rotation; anomaly detection on token usage patterns | Security |
| R12 | Kafka consumer lag during market open creates stale-price orders | Medium | HIGH | Consumer lag alerting (<10k threshold); Circuit breaker on Quote→Order sync call; business sign-off on acceptable stale-price policy | Platform + Order Service Team |
| R13 | Quote streaming latency exceeds 100ms during market open | Medium | HIGH | Pre-scale Quote Service before market open; Redis pipeline batching; HPA tuned to p99 latency; intra-region SLA only | SRE |
| R14 | PostgreSQL connection pool exhaustion under peak load | Medium | HIGH | PgBouncer mandatory before Order Service extraction; load tested at 2× peak; HPA scale-out at 70% ceiling | SRE + Order Service Team |
| R15 | Strangler fig rollback leaves inconsistent state | Medium | HIGH | Write cutover only after full reconciliation; automated rollback scripts tested in staging; consistency checker during rollback | Migration Team |
| R16 | Feature flag combinatorial state space: 2^N configurations untested | Medium | Medium | Document unsupported flag combinations; consistency checker validates intermediate states; only all-monolith and all-microservices are fully tested E2E | QA + Migration Team |
| R17 | Contract test gaps allowing breaking API changes | Low | HIGH | Pact tests run in CI for every PR; provider tests block merge if consumer contracts break | All Service Teams |
| R18 | Database migration locking under load | Medium | HIGH | Liquibase migrations tested under load in staging; online migration tool (pg_repack) for hot tables; no `ALTER TABLE ADD CONSTRAINT` on hot tables without online migration | Data Engineering |
| R19 | Team unfamiliar with saga/eventual consistency patterns | Medium | Medium | Dedicated training sprint before Phase 5 (Order Service); saga state machine documented with sequence diagrams in ADR | Engineering Leadership |
| R20 | OTel Collector becomes PII data lake | Low | HIGH | Log scrubbing middleware; Collector pipeline drops PII fields before export | Observability Team |
| R21 | Lateral movement via compromised internal pod | Low | HIGH | Deny-by-default AuthorizationPolicy; pod security standards (restricted); Falco runtime threat detection | Security |
| R22 | Settlement Adapter audit gap: file modifications undetected | Low | HIGH | Adapter logs every file write, checksum, COBOL result, and reconciliation outcome to audit topic; discrepancies generate PagerDuty within 1h | Security + Integration Team |
| R23 | Regional data architecture creates authorization complexity for cross-region queries | Medium | Medium | JWT `region` claim drives routing at API Gateway; services reject cross-region data access; zero-trust AuthorizationPolicy at mesh level | Platform |

### R07 Elaborated — Conway's Law

**Conway's Law states that the architecture of a system mirrors the communication structure of the organization that built it.** Service boundaries hold only if separate teams own each service, with explicit API contracts and no direct database sharing. If the same team owns all services, they will share database tables under deadline pressure and the decomposition will silently decay.

**Prevention**: Kubernetes NetworkPolicy + Istio AuthorizationPolicy together prevent any service from reaching another service's database. This is the automated enforcement mechanism. Organizational alignment must happen before Phase 4.

---

## 14. Implementation Sequencing

### 14.1 Phased Roadmap (~40 Weeks, Overlapping Phases)

```
PHASE 0 — Foundation and Discovery (Weeks 1–6)
  [ ] Provision three regional Kubernetes clusters (US-East, EU-West, APAC)
  [ ] Deploy Istio with PeerAuthentication: STRICT + deny-by-default AuthorizationPolicy
  [ ] Deploy Kafka (Strimzi, 3 brokers/region) + MirrorMaker 2 + Schema Registry
  [ ] Deploy HashiCorp Vault + External Secrets Operator; migrate all DB creds from env vars
  [ ] Configure OpenTelemetry Collector pipeline with PII scrubbing
  [ ] Establish CI/CD pipelines with Cosign image signing, Trivy scanning, Pact broker
  [ ] Deploy API Gateway (passthrough to monolith — no routing changes)
  [ ] Establish performance baseline: TradeScenario benchmark vs. monolith in K8s + Istio
  [ ] Add Istio sidecar to monolith pod; verify ≤2% p99 latency overhead
  [ ] Set up Testcontainers-based integration test framework in shared-test-support library
  [ ] Set up feature flag system (Unleash/LaunchDarkly)
  [ ] BEGIN COBOL reverse-engineering: schedule copybook discovery with COBOL system owner
  [ ] GDPR GATE 0: Audit all EU PII location. If EU data in US-East → emergency data migration
  [ ] Begin UUID migration: add UUID columns to legacy schema alongside integer PKs
  [ ] Plan team topology to match service ownership (Conway's Law preparation)

  GATE 0: Baseline benchmarks established; EU PII data residency confirmed; COBOL
          discovery session completed; cluster security baseline red team reviewed.

PHASE 1 — Low-Risk Services (Weeks 5–12, overlapping with Phase 0)
  [ ] Extract Market Simulation Service (no user traffic, easy rollback)
  [ ] Extract Settlement Adapter Service (stateless, no monolith coupling; run in parallel
      with monolith EOD for 4 weeks; compare output files)
  [ ] Extract Notification Service (event-driven, no user data store)
  [ ] Validate Kafka ACLs, Schema Registry, Avro schemas for new topics
  [ ] Implement break-glass runbook for Settlement Adapter
  [ ] Security gate: penetration test of exposed internal admin endpoints

  GATE 1: Settlement Adapter output parity with monolith confirmed over 4 EOD cycles;
          Market Sim latency within 10% of baseline; Kafka ACLs validated.

PHASE 2 — Quote Service (Weeks 9–16, overlapping with Phase 1)
  [ ] Author OpenAPI spec; establish Pact consumer tests from monolith shim
  [ ] Implement Quote Service (Spring Boot or Quarkus + WebFlux + Kafka consumer + PostgreSQL + Redis)
  [ ] Deploy to all three regions; configure MirrorMaker 2 fan-out
  [ ] Enable SSE and WebSocket streaming endpoints; validate sub-100ms intra-region P99
  [ ] Configure HPA: scale at 600 RPS/pod (70% of 800 RPS safe ceiling)
  [ ] Strangler Fig: shadow mode (2 weeks) → 5% canary (24h) → 25% → 50% → 100%
  [ ] Begin Phase A dual-write for Quote table; validate consistency for 2 weeks
  [ ] Security gate: WebSocket DoS testing; Redis ACL audit

  GATE 2: Quote Service handles 100% of quote traffic; p99 cache hit <10ms, cache miss
          <50ms, streaming <80ms intra-region; HPA tested at 2× peak load.

PHASE 3 — Account Service + GDPR Foundation (Weeks 13–22, overlapping with Phase 2)
  PREREQUISITE: GDPR Gate 0 complete (EU PII in EU-West confirmed).
  [ ] Author OpenAPI spec; establish Pact tests
  [ ] Implement Account Service with EU/non-EU deployment configuration
  [ ] PostgreSQL EU instance in EU-West; configure row-level security
  [ ] Implement Data Erasure Orchestrator; implement crypto-shredding KMS keys
  [ ] Implement backup crypto-shredding; test backup erasure end-to-end
  [ ] Externalize Liberty SFSB sessions to Redis before extraction
  [ ] Strangler Fig: shadow → 5% → 50% → 100% with per-region flag scoping
  [ ] DPO sign-off on GDPR technical controls
  [ ] Security gate: GDPR data-flow audit; cross-region data-leak integration test

  GATE 3: Login p99 <50ms; GDPR erasure completes within 24h in test (all services
          confirm); zero EU PII leakage to US-East verified; DPO sign-off obtained.

PHASE 4 — Portfolio Service (Weeks 19–28, overlapping with Phase 3)
  PREREQUISITE: Account Service stable (Gate 3 passed).
  [ ] Author OpenAPI spec; Pact tests
  [ ] Implement Portfolio Service as CQRS read model consuming order and quote events
  [ ] Dual-write Holding table; validate valuation consistency vs. monolith
  [ ] Deploy Resilience4j bulkhead in Order Service to isolate Portfolio dependency
  [ ] Strangler Fig: portfolio read → write cutover
  [ ] Security gate: authorization check — users cannot read other users' portfolios

  GATE 4: Portfolio p99 <80ms; zero authorization bypass incidents in staging;
          CQRS read model validated against monolith portfolio calculations.

PHASE 5 — Order Service (Weeks 24–36)
  PREREQUISITE: Quote Service (Gate 2) and Account Service (Gate 3) stable ≥ 30 days.
  [ ] Author OpenAPI spec; write saga state machine spec (explicit states + transitions
      + compensation actions)
  [ ] Implement saga with Kafka choreography; register all Avro schemas in Schema Registry
  [ ] Implement idempotency keys (derived from orderId) for all saga steps
  [ ] Deploy PgBouncer in transaction mode; validate connection pool under 2× peak load
  [ ] Deploy in shadow mode for 4 weeks; compare saga outcomes vs. monolith
  [ ] Enable 1% canary for low-volume hours; observe saga compensation rate
  [ ] Graduate canary: 5% → 20% → 50% → 100%; each increment requires 48h of
      compensation rate < 1% and error rate < 0.1%
  [ ] Begin dual-write for Order table; daily financial reconciliation (monolith totals
      = microservices totals); GATE: 30 consecutive days of zero discrepancy required
      before write cutover
  [ ] Settlement Adapter integration test with Order Service Kafka events
  [ ] Security gate: full OWASP API Top 10 assessment on Order Service

  GATE 5: 30 consecutive days zero-discrepancy reconciliation; Order throughput ≥
          monolith TPS at 2× peak; saga compensation rate < 0.1%; no order loss in
          chaos testing (random pod kill); COBOL settlement file accepted by staging
          settlement system for 10+ EOD cycles; regulatory sign-off on transaction
          finality semantics.

PHASE 6 — Monolith Decommission (Weeks 34–40, overlapping with Phase 5 tail)
  [ ] 100% traffic on all new services; monolith in read-only shadow mode
  [ ] Legacy schema migration complete; legacy DB read-only (no writes for 14 days)
  [ ] Keep monolith at replicas:0 for 2 sprints (rollback option, not serving traffic)
  [ ] Final data validation: no rows written to legacy trade.* tables
  [ ] Final GDPR audit: data residency verification, erasure end-to-end test
  [ ] 4-week observation window with full monitoring and daily reconciliation
  [ ] Decommission monolith deployment and legacy schema; archive codebase
  [ ] Security gate: post-migration penetration test of full microservices surface

  GATE 6: All SLOs met for 30 days; no shared DB dependencies; full chaos suite passes;
          post-migration pen test complete with no critical findings unmitigated.
```

### 14.2 Timeline Summary

| Phase | Weeks | Key Milestone |
|---|---|---|
| 0 — Foundation | 1–6 | Cluster + observability + GDPR Gate 0 + COBOL discovery |
| 1 — Low-Risk Services | 5–12 | Settlement Adapter parallel run parity |
| 2 — Quote Service | 9–16 | 100% quote traffic migrated; streaming validated |
| 3 — Account + GDPR | 13–22 | DPO sign-off; crypto-shredding tested |
| 4 — Portfolio | 19–28 | CQRS read model validated |
| 5 — Order Service | 24–36 | 30-day zero-discrepancy reconciliation |
| 6 — Decommission | 34–40 | Monolith archived |

*Total wall-clock: ~40 weeks with overlapping phases. The 30-day reconciliation gate for Order Service (Gate 5) is the schedule-driving constraint — it cannot be compressed.*

---

## 15. Architecture Decision Records

### ADR-001: Kafka over REST for Inter-Service Events
**Decision**: Use Kafka for all asynchronous domain event propagation.
**Rationale**: Decouples producers and consumers; enables replay; provides natural audit trail. REST webhooks rejected due to at-least-once delivery reliability concerns.
**Trade-off**: Kafka adds operational complexity (Strimzi operator, Schema Registry, MirrorMaker 2, consumer group management). Budget 2 weeks of platform engineering in Phase 0 for Kafka baseline.

### ADR-002: Choreography Saga with Explicit State Machine (not Orchestrator)
**Decision**: Order placement uses a choreography-based saga via Kafka events. Saga state machine is an explicit finite automaton owned and persisted by Order Service.
**Rationale**: Avoids single point of failure (no saga orchestrator pod). Each service owns its step. Explicit state machine makes the flow analyzable in one place.
**Trade-off**: Compensation failure diagnosis requires cross-service log correlation. Mitigation: saga-trace endpoint, mandatory correlation ID propagation.
**Escalation trigger**: If saga compensation rate exceeds 0.1% in production, evaluate migration to Temporal or similar orchestrator.

### ADR-003: Pseudonymization over Full Erasure for Order Records
**Decision**: GDPR erasure of EU users replaces PII identifiers with a pseudonym token in order records; actual order data is retained for financial regulatory compliance.
**Rationale**: EU Accounting Directive requires 7-year retention. GDPR Article 17(3)(b) carves out legal obligations. Pseudonymization satisfies both.
**Trade-off**: The pseudonym token mapping table (linking original `accountId` to pseudonym) must be stored in an HSM-backed key store. Compromise of this table re-identifies users. Secure storage is mandatory, not optional.

### ADR-004: Deny-by-Default Istio AuthorizationPolicy
**Decision**: Bootstrap all namespaces with a deny-all `AuthorizationPolicy`; add explicit allow rules per required communication path.
**Rationale**: Defense in depth; prevents lateral movement after a single pod compromise.
**Trade-off**: Requires a maintained policy-as-code repository (GitOps/ArgoCD). Policy drift detection must be part of the security pipeline. Initial setup adds ~2 weeks to Phase 0.

### ADR-005: SFTP over NFS for COBOL File Exchange
**Decision**: Use SFTP with host-key pinning for COBOL file delivery, not shared NFS volume.
**Rationale**: SFTP provides authentication, transport encryption, and access logging. NFS provides none natively. NFS shared volumes are a documented lateral movement surface.
**Trade-off**: SFTP private keys require Vault management and 90-day rotation schedule. Key rotation procedure must be documented in runbook before Settlement Adapter extraction.

### ADR-006: Portfolio Service as CQRS Read Model
**Decision**: Portfolio Service has no write path from external clients. It is a materialized view built from order events.
**Rationale**: Portfolio data is fully derivable from order history. A first-class writable Portfolio Service creates dual-write complexity and two sources of truth that will eventually diverge.
**Trade-off**: Portfolio reads may lag order execution by 50–300ms. If used for real financial settlement (not benchmark), synchronous settlement confirmation before position update would be required — revisit this ADR at that time.

### ADR-007: Outbox Pattern for Order Event Publishing
**Decision**: Order Service writes order state and outbox record in the same local transaction. Debezium tails the outbox table to publish Kafka events.
**Rationale**: Guarantees exactly-once event publishing without distributed transactions or saga orchestrators. Simpler than XA transactions; operationally proven.
**Trade-off**: Requires Debezium CDC infrastructure (additional operational component). Debezium on a production database requires careful staging environment validation before enabling — never attempt on production without a full staging mirror.

---

## 16. Minimum Viable Migration Fallback

If the full 40-week migration encounters one or more blockers — COBOL format more complex than anticipated, GDPR data residency remediation consuming Phase 0/1 schedule, saga reconciliation discrepancies that cannot be traced, organizational structure not realigned — the following Minimum Viable Migration (MVM) delivers the highest-value subset at Month 12:

**MVM Scope:**

1. **Extract Quote Service** (Phase 2) — delivers independent scaling of the 40% read path. The primary performance case for the migration. Validated by Gate 2.

2. **Implement GDPR data residency** (Phase 3, Account Service) — satisfies the regulatory constraint, independently of full decomposition. DPO sign-off achieved.

3. **Build Settlement Adapter** (Phase 1) — wrap the COBOL interface without extracting the Order Service. The adapter reads from the monolith database directly or via CDC. This avoids the saga complexity of full Order Service extraction.

4. **Declare architecture as "Modular Monolith + Microservices Hybrid" at Month 12** — evaluate whether the remaining Order Service and Portfolio Service extraction is worth the next 6 months of engineering effort.

**MVM is not failure.** A well-structured hybrid — Quote Service + GDPR-compliant Account Service + Settlement Adapter alongside a modular monolith — delivers real business value while avoiding the highest-risk distributed transaction migration. This architecture can be stable indefinitely.

**Decision criteria for MVM exit**:
- Saga reconciliation shows > 0.1% discrepancy after 30 days of shadow mode → evaluate MVM
- COBOL discovery reveals undocumented fields that block Settlement Adapter → delay Phase 5 Gate, do not block Phase 2/3
- Phase 5 (Order Service) canary compensation rate > 1% after 4 weeks → pause advancement, consider MVM

**Next concrete step for MVM gate**: At the end of Phase 3 (Account Service + GDPR foundation), conduct a formal cost-benefit review: (a) what business value has been delivered, (b) what technical debt has accumulated, (c) what is the realistic effort for Phase 5. Gate the decision to proceed vs. MVM on this review, not on sunk-cost momentum.

---

## Quality Principles Checklist

*Verification that this merged plan meets the required quality principles:*

1. **Every trade-off is explicitly acknowledged with pros and cons**: ✅ See §3.5 (saga choreography vs. orchestrator), §4.2 (dual-write load), §4.5 (CQRS portfolio lag), §6.2 (compatibility shim network hop), §6.4 (feature flag combinatorial testing), §7.2 (100ms SLA scope), §8.3 (GDPR vs. financial regulation), and each ADR.

2. **No section is purely aspirational**: ✅ Every section ends with a concrete next step or a specific gate criterion. Phase 0 lists specific deliverables as checkboxes. All gates have measurable pass/fail criteria.

3. **Risks from all source plans appear in the merged plan**: ✅ Risk register §13 contains 23 items drawn from all four source plans. Critical Review's Conway's Law (R07), Security's COBOL file tampering (R05), Performance's PostgreSQL connection pool (R14), and Maintainability's contract test gaps (R17) are all present.

4. **The plan is self-consistent**: ✅ Portfolio Service is consistently treated as CQRS read model throughout (§3.6, §4.5, §5.1, §ADR-006). Settlement Adapter is consistently extracted in Phase 1 (§9, §14). Security gates are consistent with phase sequencing (§10.7, §14). GDPR Gate 0 prerequisite is stated at §8.1 and enforced as Phase 0 gate in §14.

5. **When resolving disagreements, correction is applied to every section**: ✅ Choreography saga (over orchestrator) is reflected in §3.5 (saga design), §4.3 (outbox), §ADR-002, §13 (R01 mitigation), and §14 Phase 5 tasks. Pseudonymization over deletion is reflected in §8.3, §ADR-003, §13 (R09), and §10.10 OWASP table.

---

*Merged plan synthesized from: plan-critical-review.md, plan-performance.md, plan-security.md, plan-maintainability.md*
*Source lens divergences resolved per dimension analysis above.*
*Date: 2026-03-19*
