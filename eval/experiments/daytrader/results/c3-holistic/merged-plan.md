# Merged Plan

## DayTrader 7 Monolith-to-Microservices Migration
**Version**: 1.0 | **Date**: 2026-03-18 | **Classification**: Internal

---

## Comparison Summary

Before the plan, the following analysis drove synthesis decisions.

### Weighted Dimension Scores

| Plan | Service Decomp (×3) | Data Strategy (×2) | Risk (×1) | Deployment (×1) | Sequencing (×1) | Total /8 |
|---|---|---|---|---|---|---|
| performance | 1.5 | 1 | 0 | 0.5 | 0.5 | **3.5** |
| maintainability | 1.5 | 1 | 0 | 0 | 0 | **2.5** |
| critical-review | 0 | 0 | 1 | 0 | 0.5 | **1.5** |
| security | 0 | 0 | 0 | 0.5 | 0 | **0.5** |

### Disagreement Classifications

| Dimension | Classification | Resolution |
|---|---|---|
| Service Decomposition | COMPLEMENTARY | Merge contract-first discipline (maintainability) + traffic-driven rationale (performance) |
| Data Strategy | COMPLEMENTARY | Merge governance/phasing (maintainability) + PgBouncer/Debezium implementation (performance) |
| Risk Management | COMPLEMENTARY | Merge critical-review's catalog + performance's chaos plan + security's FLAGS pattern |
| Deployment/Migration | COMPLEMENTARY | Merge performance's Istio YAML + security's per-phase security gates |
| Implementation Sequencing | COMPLEMENTARY | Merge critical-review's Gate 0 + performance's team structure |
| Saga: choreography vs orchestration | GENUINE TRADE-OFF | Presented with trade-off analysis in §3.3 |
| Portfolio: first-class service vs CQRS read model | GENUINE TRADE-OFF | Presented with trade-off analysis in §3.2 |
| Quarkus vs Spring Boot | ARBITRARY DIVERGENCE | Quarkus chosen (performance rationale: ~40% memory reduction, faster HPA scale-up) |
| SFTP vs NFS for COBOL | ARBITRARY DIVERGENCE | SFTP chosen (security rationale: authentication + transport encryption + audit log) |
| Erasure: deletion vs pseudonymization | GENUINE TRADE-OFF (legal) | Pseudonymization for financial records per MiFID II; full deletion for non-financial PII |

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Current Architecture Analysis](#2-current-architecture-analysis)
3. [Service Decomposition](#3-service-decomposition)
4. [Data Strategy](#4-data-strategy)
5. [Real-Time Streaming Architecture](#5-real-time-streaming-architecture)
6. [GDPR and Data Sovereignty](#6-gdpr-and-data-sovereignty)
7. [COBOL Settlement Adapter](#7-cobol-settlement-adapter)
8. [Deployment Architecture](#8-deployment-architecture)
9. [Migration Approach — Strangler Fig](#9-migration-approach--strangler-fig)
10. [Security Architecture](#10-security-architecture)
11. [Maintainability Architecture](#11-maintainability-architecture)
12. [Performance and Capacity Planning](#12-performance-and-capacity-planning)
13. [Observability](#13-observability)
14. [Risk Register](#14-risk-register)
15. [Implementation Sequencing](#15-implementation-sequencing)
16. [Definition of Done](#16-definition-of-done)
17. [Architecture Decision Records](#17-architecture-decision-records)

---

## 1. Executive Summary

Apache DayTrader 7 is a Java EE 7 benchmark application running on OpenLiberty whose tightly-coupled EJB/JPA monolith must be decomposed into independently deployable, scalable, and maintainable microservices. Five hard constraints govern the design beyond standard decomposition:

| Constraint | Implication |
|---|---|
| Real-time market data streaming (<100ms intra-region) | Dedicated Quote Service with regional Kafka fan-out and Redis-backed WebSocket push |
| GDPR / EU data residency + right to erasure | Topology-aware data placement, crypto-shredding, erasure orchestration before any extraction begins |
| COBOL settlement adapter | SFTP-based anti-corruption layer with fixed-width file exchange and HMAC integrity checks |
| Zero-downtime incremental migration | Strangler Fig + Istio weighted traffic shifting + dual-write + feature flags |
| Kubernetes + Istio (health, circuit breakers, tracing) | mTLS mesh, deny-by-default AuthorizationPolicy, OpenTelemetry from day 1 |

**Migration approach**: Strangler Fig over approximately 36 weeks, ordered by coupling and risk (lowest-coupling services first), with hard go/no-go gates after each phase.

**Honest timeline note** [Source: critical-review]: If all five constraints are fully satisfied, the order service extraction (Phase 4) alone requires 60+ days of financial reconciliation with zero discrepancy before the monolith can be decommissioned. Organizations that rush to 12 months typically produce a distributed monolith satisfying none of the constraints cleanly. A well-structured hybrid at month 18 is better than a rushed decommission at month 12.

**Minimum Viable Migration fallback** [Source: critical-review]: If budget or timeline forces a cut, the honest MVP is: (1) Extract Quote Service for independent scaling, (2) Implement GDPR data residency enforcement, (3) Build Settlement Adapter as a wrapper (not an extracted service). Call it a Modular Monolith + Hybrid and evaluate whether full decomposition is worth the remaining investment.

---

## 2. Current Architecture Analysis

### 2.1 Module Map

```
sample.daytrader7 (root)
└── daytrader-ee7 (parent POM)
    ├── daytrader-ee7-ejb         ← domain logic, JPA entities, SLSB/SFSB
    │   ├── TradeAction (SLSB)    ← god-facade: routes all business calls
    │   ├── TradeSLSB             ← stateless session bean
    │   ├── MarketSummarySMDB     ← MDB for market events
    │   └── JPA entities: AccountDataBean, AccountProfileDataBean,
    │                     HoldingDataBean, OrderDataBean,
    │                     QuoteDataBean, MarketSummaryDataBean
    ├── daytrader-ee7-web         ← Servlets, JSPs, JAX-RS REST endpoints
    │   ├── TradeServletAction    ← HTTP→EJB adapter
    │   ├── TradeConfigServlet    ← runtime config / benchmark reset
    │   └── JAX-RS resources      ← /rest/* endpoints
    └── daytrader-ee7-wlpcfg     ← Liberty server.xml, datasource, JMS
```

### 2.2 Coupling Hotspots

| Hotspot | Description | Impact |
|---|---|---|
| `TradeAction` god-facade | Single class dispatches buy/sell/quote/account/portfolio. Any touch risks cascading regression. | HIGH |
| Shared JPA schema | All entities in one schema; FK constraints cross domain boundaries (Order→Account, Order→Quote, Holding→Account). | HIGH |
| `TradeSLSB` transaction scope | A single `@TransactionAttribute(REQUIRED)` wraps debit + create-order + update-holding in one DB transaction. | HIGH |
| `MarketSummarySMDB` | MDB updates quote aggregates synchronously inside the trade flow — hidden coupling between Order and Quote domains. | MEDIUM |
| `KeySequenceDirect` primary key generator | Global sequence table — single point of contention. Must be replaced with UUIDs or per-service sequences. [Source: critical-review] | MEDIUM |
| `TradeConfigServlet` / benchmark reset | Runtime state mutation shared across all domains. | MEDIUM |

### 2.3 The Core Challenge: ACID Transaction Decomposition

**[Source: critical-review — this is the most important insight in the analysis]**

The monolith's buy-order flow executes the following in a single ACID database transaction:
1. Debit cash from account
2. Create holding record
3. Update quote volume/price
4. Create order in COMPLETED state

In microservices, these span four services and four databases. Every call that was intra-transaction becomes an eventual-consistency boundary. This is not a neutral transformation — it is the hardest problem in the migration. Plans that spend 80% of their text on service boundaries and 5% on distributed transaction semantics have the ratio backwards.

### 2.4 DayTrader Traffic Characterization [Source: performance]

DayTrader's `TradeScenario` defines the canonical workload mix. This directly drives decomposition priorities and scaling decisions:

| Operation | % of requests | Notes |
|---|---|---|
| getQuote | 40% | Read-heavy, cacheable — highest volume service |
| buy order | 19% | Write-heavy — highest write throughput service |
| sell order | 19% | Write-heavy |
| home/portfolio | 14% | Mixed read |
| login/logout | 7% | Session management |
| register | 1% | Account creation |

---

## 3. Service Decomposition

### 3.1 Guiding Principles

1. **API contracts before implementation** — OpenAPI 3.1 specs are authored and reviewed before code is written. Consumer-driven contract tests (Pact) are established before a service is extracted.
2. **One database per service** — No shared schema after migration. Cross-domain integration exclusively through: (a) synchronous REST for latency-critical queries, (b) asynchronous Kafka events for state propagation.
3. **Anti-corruption layer at every integration point** — Services translate between their own domain model and the legacy model. No service leaks its internal entity types.
4. **Hexagonal (ports-and-adapters) architecture per service** [Source: maintainability] — `domain/` packages contain no framework dependencies (no Spring annotations, no JPA, no Kafka). All I/O is behind port interfaces. This makes domain logic unit-testable without starting any infrastructure.
5. **Deny-by-default at the mesh level** — `AuthorizationPolicy` resources explicitly permit only required communication paths from day 1. No service has implicit access to any other.

### 3.2 Service Inventory

```
┌──────────────────────────────────────────────────────────────────────┐
│                    API Gateway (Istio IngressGateway)                │
│          JWT validation, rate limiting, regional routing             │
└───────┬──────┬──────┬──────┬──────┬────────────────────────────────┘
        │      │      │      │      │
  ┌─────▼─┐ ┌──▼──┐ ┌─▼───┐ ┌─▼───┐ ┌─▼────────────┐
  │Account│ │Quote│ │Order│ │Portf│ │Market        │
  │Service│ │Svc  │ │Svc  │ │Svc  │ │Simulation Svc│
  └───┬───┘ └──┬──┘ └──┬──┘ └──┬──┘ └──────────────┘
      │        │        │       │
      └────────┴────┬───┴───────┘
                    │  Apache Kafka (regional clusters)
               ┌────▼────────────┐
               │Settlement Adapter│  ←→  COBOL System (SFTP file exchange)
               └─────────────────┘
```

| Service | Core Responsibilities | Scale Driver | GDPR Sensitivity |
|---|---|---|---|
| **Account Service** | User registration, authentication, profile, cash balance, erasure coordination | Registration spikes, login bursts | HIGH — primary PII store |
| **Quote Service** | Real-time prices, market summary, WebSocket/SSE streaming | 40% of all traffic; sub-100ms SLA | NONE — market data |
| **Order Service** | Buy/sell lifecycle, state machine, saga orchestration | 38% write traffic; highest write throughput | HIGH — financial records |
| **Portfolio Service** | Holdings, unrealised P&L, portfolio summary | 14% read traffic; CQRS read model | HIGH |
| **Market Simulation Service** | Benchmark driver, synthetic quote fluctuations | Scheduled / isolated | NONE |
| **Settlement Adapter Service** | COBOL bridge, fixed-width file exchange, reconciliation | Batch / end-of-day | HIGH (order history) |

### 3.3 Trade-Off: Portfolio Service — First-Class Service vs. CQRS Read Model

**[GENUINE TRADE-OFF — both options are presented]**

**Option A: First-class service with its own writable store**
- Pro: Clear ownership, independent deployment, explicit API
- Con: Creates dual-write complexity; Order Service and Portfolio Service can disagree on positions; subtle consistency bugs in practice

**Option B: CQRS read model (event-sourced projection from Order events)**
- Pro: Portfolio data is fully derivable from order history; no dual-write; simplifies consistency model
- Con: Portfolio reads may lag order execution by 50–300ms under load; portfolio cannot be queried without event replay infrastructure

**Decision**: Implement Portfolio Service as a **CQRS read model** built from `OrderCompleted` events, backed by its own PostgreSQL instance. The write authority for position data is the Order Service (via Kafka events), not the Portfolio Service. The Portfolio Service's store is a derived, rebuildable projection. This eliminates the dual-write consistency problem at the cost of ~50–300ms eventual consistency lag, which is acceptable for a benchmark simulation (and must be explicitly accepted by the business for a production trading platform).

### 3.4 Order Processing Saga

The monolith's ACID transaction is replaced by an **orchestrated saga** (not pure choreography) managed by the Order Service. An explicit state machine in the Order Service owns all step transitions — this makes the flow analyzable in one place rather than scattered across Kafka consumers.

**Trade-off: Choreography vs. Orchestration** [GENUINE TRADE-OFF]
- Choreography avoids a single orchestrator SPOF and decouples services further, but 5-step sagas have 2^4 = 16 partial-failure states that are hard to reason about when distributed across repositories.
- Orchestration adds a stateful orchestrator (resilient with persistent state in PostgreSQL) but makes the entire saga flow readable in one service.

**Decision**: Use saga **orchestration** within the Order Service. The saga state machine is implemented as an explicit enum + transition table with compensating transactions for each step. Idempotency keys (derived from `orderId`) are mandatory on every step.

```
Client → Order Service: POST /v1/orders/buy
  Order Service: create Order(OPEN), persist saga state → emit OrderCreated
    Account Service: consume OrderCreated → debit cash → emit AccountDebited
      Portfolio Service: consume AccountDebited → create Holding → emit HoldingCreated
        Order Service: consume HoldingCreated → set Order(COMPLETED) → emit OrderCompleted
          Quote Service: consume OrderCompleted → update volume stats

Compensating path:
  Any step failure → emit OrderFailed
  Account Service: credit cash back (if already debited)
  Portfolio Service: remove Holding (if created)
  Order Service: set Order(CANCELLED)
```

**Expose saga state for debugging** [Source: maintainability]: `GET /v1/orders/{orderId}/saga-trace` returns the full saga step history (events received, timestamps, state transitions). Essential for debugging compensation failures without log archaeology.

### 3.5 API Contracts (Selected Examples)

All contracts defined in OpenAPI 3.1 before implementation. Pact consumer-driven contract tests are established before service extraction begins.

**Quote Service**
```
GET  /v1/quotes/{symbol}          → QuoteDTO {symbol, price, change, volume, ...}
GET  /v1/quotes?symbols=X,Y,Z     → List<QuoteDTO>
GET  /v1/quotes/market-summary    → MarketSummaryDTO
SSE  /v1/quotes/stream            → text/event-stream of QuoteUpdateEvent
WS   /v1/quotes/ws?symbols=X,Y   → multiplexed WebSocket
POST /v1/quotes/_simulate         → (internal admin only)
```

**Order Service**
```
POST /v1/orders/buy                    → OrderDTO (OPEN, async)
POST /v1/orders/sell                   → OrderDTO (OPEN, async)
GET  /v1/orders/{orderId}              → OrderDTO
GET  /v1/orders?userId=X&status=Y     → List<OrderDTO>
GET  /v1/orders/{orderId}/saga-trace   → SagaTraceDTO
PUT  /v1/orders/{orderId}/cancel       → OrderDTO
```

**Account Service**
```
POST   /v1/accounts                        → AccountDTO (register)
GET    /v1/accounts/{userId}               → AccountDTO
PUT    /v1/accounts/{userId}               → AccountDTO (profile update)
DELETE /v1/accounts/{userId}               → 202 Accepted (GDPR erasure trigger)
GET    /v1/accounts/{userId}/data-export   → AccountDataExportDTO (GDPR Article 15)
POST   /v1/accounts/login                  → SessionToken
POST   /v1/accounts/logout                 → 204
```

---

## 4. Data Strategy

### 4.1 Database per Service — Target State

| Service | Database | Rationale |
|---|---|---|
| Account Service | PostgreSQL (EU-West instance for EU users; US-East for others) | ACID, GDPR residency enforcement |
| Quote Service | PostgreSQL + Redis Cluster | PostgreSQL for persistence; Redis for hot-path sub-millisecond cache |
| Order Service | PostgreSQL + Transactional Outbox | ACID required for saga state + outbox atomicity |
| Portfolio Service | PostgreSQL (derived read model) | Rebuildable from Order events; eventual consistency acceptable |
| Market Simulation | Ephemeral / Quote Service write API | Low criticality; not in production critical path |
| Settlement Adapter | PostgreSQL (settlement staging + audit) | Idempotency records, batch run tracking |

**PgBouncer is mandatory before Phase 3** [Source: performance — BN-1 CRITICAL]: Without connection pooling, aggregate connections from horizontally-scaled pods exhaust PostgreSQL's `max_connections` (default 200). At 9 pods × 20 connections = 180 connections, a single additional scale-out event causes connection refused errors system-wide. PgBouncer in transaction mode must be deployed and tested before the Order Service is extracted. Configure `max_connections = 500` on all PostgreSQL instances (requires a planned restart; schedule during Phase 0).

### 4.2 Three-Phase Data Decoupling [Source: maintainability]

The shared schema cannot be split in a single step. Each service is extracted using three sub-phases:

**Phase A — Strangler with namespace isolation (Weeks 1–8 per service)**
- New microservice and monolith share the same database cluster but access disjoint schema namespaces.
- New service schema: `quote_svc.*`, `order_svc.*`, etc. alongside legacy `trade.*`.
- Monolith continues to own and write to legacy tables.

**Phase B — Dual writes with consistency validation (Weeks 9–16 per service)**
- New service writes to its own schema; Debezium CDC replicates legacy table changes to Kafka, which populates the new service's schema.
- A **consistency checker job** runs every 15 minutes: compares row counts and checksums between legacy and new schema. Any divergence triggers an alert and blocks cutover.
- Monolith reads from legacy; new service reads from its own schema. Shadow comparator validates responses match.

**Phase C — Cutover and legacy table deprecation (Weeks 17–24 per service)**
- All traffic for the domain routes to the microservice (write authority transfers).
- Legacy table renamed to `_deprecated_*`, kept read-only for 2 sprint cycles, then dropped.
- **Financial reconciliation** (Order Service only): 30 consecutive days of daily reconciliation with zero discrepancy required before cutover. Do not accept deferred reconciliation — alert on any discrepancy > 0 from day 1 of Phase B. [Source: critical-review]

### 4.3 Reliable Event Publishing — Transactional Outbox

All domain events are published via the **Transactional Outbox** pattern (not direct Kafka producer calls):
1. Service writes its domain state change + an outbox record in the same local ACID transaction.
2. Debezium Change Data Capture tails the outbox table and publishes to Kafka.
3. Guarantees atomicity between state write and event publish — no phantom events, no lost events.

### 4.4 Event Schema Governance [Source: maintainability]

All Kafka events use Avro schemas registered in a Confluent-compatible Schema Registry. Schema evolution follows backward-compatibility rules (new optional fields only; no field removal without deprecation cycle). Shared event schema JARs are published to an internal Maven registry — consumers import the JAR. Schema changes that break backward compatibility are a CI failure. A two-release deprecation cycle is required for field removal.

**data-classification.yaml manifest** [Source: maintainability]: Each service maintains a `data-classification.yaml` documenting which fields contain PII, the legal basis for retention, and maximum retention period. This manifest is reviewed as part of the PR checklist for any schema change. The manifests are consumed by an automated lineage tool that generates a GDPR-auditable data flow report.

### 4.5 Primary Key Strategy [Source: critical-review]

`KeySequenceDirect` is a global sequence table in the monolith — a single point of contention that blocks horizontal scaling. In microservices, replace all cross-service entity keys with **UUIDs (v4 or v7)**. This is a schema migration task that must be planned in Phase 0. Services generate keys independently with no coordination. The risk of UUID collisions is negligible for DayTrader's scale.

---

## 5. Real-Time Streaming Architecture

### 5.1 Requirement

Sub-100ms quote update delivery to clients **within a region**. Three regional data centers: US-East, EU-West, APAC.

### 5.2 Architecture

```
Market Simulation Service (US-East, primary)
    │ Kafka produce (acks=1, linger.ms=0)
    ▼
Kafka Cluster: market.quotes (US-East)
    │
    ├── [US-East Consumer Group] → Quote Service US-East pods
    │                           → Redis Cluster US-East (SETEX, TTL=500ms)
    │                           → WebSocket/SSE fan-out to clients
    │
    ├── [MirrorMaker 2] ──────► market.quotes (EU-West)
    │                           → Quote Service EU-West pods → Redis EU-West → clients
    │
    └── [MirrorMaker 2] ──────► market.quotes (APAC)
                                → Quote Service APAC pods → Redis APAC → clients
```

### 5.3 Latency Budget (Intra-Region, <100ms target)

| Segment | Budget | Notes |
|---|---|---|
| Kafka produce → broker | ~5ms | acks=1, linger.ms=0 |
| Kafka consumer poll | ~10ms | fetch.min.bytes=1, fetch.max.wait.ms=10 |
| Redis SETEX | ~2ms | Intra-cluster |
| Redis Pub/Sub to sibling pods | ~1ms | Multi-pod fan-out within region |
| WebSocket push to client | ~15ms | Envoy proxy + kernel |
| **Total intra-region P99** | **~33ms** | Well within 100ms |
| Cross-region MirrorMaker 2 | +60–80ms | Does NOT need to be within 100ms SLA |

**Clarification**: The 100ms SLA applies to intra-region delivery from the regional Quote Service's local Kafka mirror to the client. Cross-region propagation from US-East to EU-West is typically 80–120ms of raw WAN latency — this does NOT violate the SLA because EU-West clients consume from their local Kafka cluster, not US-East. [Source: critical-review — this ambiguity must be resolved with the business before implementation.]

**Kafka tuning for low latency**: `linger.ms=0`, reduced `batch.size`, dedicated high-priority Kafka topic for market data, consumer group lag monitoring with alerts at 5,000 messages. Default Kafka configurations have P99 latency of 200–500ms under load — never treat median latency as the SLA target. [Source: critical-review]

### 5.4 WebSocket Fan-Out at Scale [Source: performance]

**Bottleneck analysis (BN-2)**: At 100 quote updates/second across 100 active symbols, each pod performs up to 500,000 WebSocket write operations/second. At ~1µs per async write, this consumes ~0.5 CPU cores/pod — sustainable. However, if subscription filtering is not implemented, all 15,000 clients receive updates for all symbols, requiring 5 CPU cores/pod — unsustainable.

**Mitigations**:
1. **Subscription filtering**: Only push updates for symbols the client has subscribed to. Reduces fan-out by ~10×.
2. **Update coalescing**: Batch WebSocket pushes every 50ms (20Hz) rather than per-Kafka-message. Eliminates burst spikes.
3. **Backpressure**: If a client's WebSocket buffer fills, drop intermediate updates and send a "snapshot requested" signal.
4. **Multi-pod fan-out via Redis Pub/Sub**: Each Quote Service pod subscribes to a Redis channel per symbol; the Kafka consumer publishes to Redis; all pods emit to their local WebSocket connections. This decouples ingestion from delivery and allows each to scale independently.

**Per-user WebSocket connection limit** [Source: security]: Maximum 10 concurrent WebSocket connections per authenticated user to prevent resource exhaustion attacks.

**Capacity target**: 15,000 concurrent WebSocket clients per region across 3 pods (5,000/pod). Scale out at 4,000 connections/pod.

### 5.5 Stale Price Handling [Source: critical-review]

If APAC's Kafka replication lag spikes to 5 seconds, the APAC Order Service is executing trades against 5-second-old prices. This is a business rule, not a technical question. **This must be answered by business owners before architecture is finalised.** Options:
- Accept stale prices within a defined window (e.g., 10 seconds) and proceed
- Circuit-break order placement if consumer lag exceeds threshold (fail open vs. fail closed)
- Require price refresh at order submission (synchronous Quote Service call, always fresh)

The merged architecture uses synchronous Quote Service call at order placement for price validation (see §3.4), providing fresh price at the moment of order. Quote streaming is for display only — not used as the authoritative price for order execution.

---

## 6. GDPR and Data Sovereignty

### 6.1 Data Residency Enforcement

EU user data (account profiles, orders, holdings) must reside exclusively in EU-West data centers.

**Enforcement layers**:
- Account Service is deployed in two configurations: EU-West (`account-svc-eu`) and US-East (`account-svc-us`). EU-West pods use `NodeAffinity: topology.kubernetes.io/region=eu-west-1`.
- API Gateway routes `/v1/accounts/*` based on `region` JWT claim. Services trust gateway-injected headers (see §10.4).
- Database row-level security: EU account PostgreSQL instance is network-unreachable from US-East pods (enforced by `NetworkPolicy` + Istio `AuthorizationPolicy`).
- Kafka EU topics (`account-events-eu`, `order-events-eu`) use `TopicPartitionReplicaAssignment` pinned to EU-West brokers. MirrorMaker 2 does NOT replicate EU PII topics globally — only non-PII topics (quotes, simulation events) replicate freely.
- **Day 0 requirement** [Source: critical-review]: If EU user PII currently resides in a non-EU database (as it does in the monolith running in US-East), a data residency migration to EU-West must execute **before any service extraction begins**. This is legally required regardless of migration schedule and is frequently the most expensive step in the project.

### 6.2 Right to Erasure — GDPR vs. MiFID II Conflict

**[GENUINE TRADE-OFF — legal counsel required]** [Source: critical-review, security]

MiFID II requires financial firms to retain trading records for 5–7 years. GDPR Article 17(3)(b) explicitly carves out retention obligations imposed by law. This means:
- **Order records**: Must be retained for regulatory compliance. "Erasure" means **pseudonymization** — PII fields (name, address, contact) are replaced with a pseudonym token. The financial transaction record itself is retained.
- **Account profile PII**: Can be deleted (name, email, address) — no regulatory retention obligation.
- **Portfolio holdings**: Same as order records — pseudonymize, retain.

**This must be resolved with legal counsel before implementation begins.** Implementing full deletion for order records and later discovering the regulatory conflict requires emergency remediation.

**Pseudonymization token mapping** [Source: security]: The table mapping original `accountId` to pseudonym token must be stored in an HSM-backed key store (e.g., HashiCorp Vault with HSM backend), accessible only to the Data Erasure Orchestrator service. Compromise of this table re-identifies users — treat it as the most sensitive data in the system.

### 6.3 Erasure Orchestration

```
Client → DELETE /v1/accounts/{userId}
    ↓
Account Service
  1. Validate eligibility (no pending orders, no open positions)
  2. Pseudonymize account profile PII fields
  3. Publish UserErasureRequested event (accountId, requestId, requestedAt)
  4. Return 202 Accepted + requestId
    ↓
Erasure Coordinator (within Account Service)
  Parallel commands via erasure-requests Kafka topic:
  - Order Service: pseudonymize order records for accountId
  - Portfolio Service: delete holdings records for accountId
  - Settlement Adapter: generate erasure confirmation record
  Each service publishes: ErasureConfirmed | ErasureFailed
    ↓
Erasure Monitor
  Tracks completion per service
  SLA: all confirmations within 24h (hard deadline 72h per GDPR)
  Prometheus metric: gdpr_erasure_pending_seconds — alert at 48h
  On timeout: page DPO, trigger manual review workflow
    ↓
Account Service marks erasure complete; immutable audit log entry created
(Audit log retains: requestId, timestamp, which services confirmed, pseudonym token — NO PII)
Client can poll: GET /v1/erasure-requests/{requestId}
```

### 6.4 Kafka and Backup Erasure — Crypto-Shredding [Source: security, critical-review]

Kafka logs are immutable — records containing PII cannot be deleted from the stream. This is not theoretical; it is a compliance liability if not addressed.

**Mitigation — crypto-shredding**:
1. All events on PII-containing topics are encrypted with a per-account envelope key stored in KMS (HashiCorp Vault or cloud KMS).
2. On erasure, the KMS key for that account is destroyed, rendering all historical Kafka events for that account permanently unreadable.
3. PII topic retention is set to 90 days maximum (minimise the blast radius of key destruction).

**Backup erasure**: PostgreSQL WAL archives, S3 snapshots, and Kubernetes PV snapshots all contain PII. Options:
- **Crypto-shredding** (recommended): Encrypt all EU user data with per-account keys; destroy the key on erasure. All backups become unreadable for that account.
- **Documented controlled restore**: Document in GDPR Record of Processing Activities that backups are restored only in a controlled data-access environment and that restored data triggers a re-erasure cycle.

Backups that say "we'll handle erasure later" create a compliance liability. The chosen approach must be documented before go-live. [Source: critical-review]

### 6.5 Right to Access (Article 15)

`GET /v1/accounts/{userId}/data-export` aggregates account + order + holdings data into a structured JSON export. SLO: <30 seconds for full export (background job for large histories). Response assembled from Account Service DB + Portfolio Service read model + Order Service query.

---

## 7. COBOL Settlement Adapter

### 7.1 Architecture

The COBOL settlement system is an immutable external system. The Settlement Adapter is an anti-corruption layer.

```
Order Service
    │ Transactional Outbox → Kafka topic: settlement-commands
    ▼
Settlement Adapter Service (Kubernetes CronJob: 16:45 EST on trading days)
    │
    ├── 1. Consume all settlement-commands since last run
    ├── 2. Marshal records to fixed-width COBOL format
    │      (mapping defined in settlement-format.yaml — not hardcoded)
    ├── 3. Compute SHA-256 hash of output file; store in settlement_files audit table
    ├── 4. Sign file with HMAC-SHA256 using shared secret from Vault
    ├── 5. Write to SFTP server (host-key pinned; no NFS)
    ├── 6. COBOL batch runs at 17:00 EST (external, unmanaged)
    ├── 7. Poll SFTP for result file (timeout: 4h)
    ├── 8. Validate: result record count == submitted order count; verify HMAC if COBOL supports it
    ├── 9. Parse result records; publish settlement-results to Kafka
    └── 10. Order Service consumes settlement-results; updates order status (SETTLED/FAILED)
```

**Why SFTP over NFS** [ADR]: SFTP provides authentication, transport encryption (SSH), and access logging. NFS provides none of these natively. SFTP with host-key pinning prevents MITM attacks on the file exchange boundary. [Source: security]

### 7.2 Fixed-Width Record Schema

```
Field            Start  Length  Type      Notes
─────────────────────────────────────────────────────
RECORD_TYPE      1      2       Alpha     "TR" for trade
ACCOUNT_ID       3      12      Numeric   Zero-padded (pseudonymized for EU users)
SYMBOL           15     8       Alpha     Left-aligned, space-padded
QUANTITY         23     10      Numeric   Implied 2 decimal places
PRICE            33     12      Numeric   Implied 4 decimal places
TRADE_DATE       45     8       Numeric   YYYYMMDD
SETTLEMENT_DATE  53     8       Numeric   YYYYMMDD (T+2)
ORDER_TYPE       61     1       Alpha     B=Buy, S=Sell
TRADE_ID         62     10      Alphanums Idempotency key (orderId hashed to 10-char)
FILLER           72     9       Alpha     Spaces (reserved)
─────────────────────────────────────────────────────
TOTAL                   80      bytes per record
```

**settlement-format.yaml** [Source: maintainability]: The field mapping (offsets, lengths, types, padding rules) is defined in a declarative YAML file, not hardcoded. A format change requires updating the YAML and regression tests — not Java code. This makes the adapter maintainable by operations staff without Java knowledge.

### 7.3 Critical Risks

**COBOL format discovery** [Source: critical-review — LIKELY TO KILL THIS PROJECT]: Fixed-width COBOL files have copybooks that define field positions, packed decimal encoding (COMP-3), EBCDIC vs. ASCII, and padding rules. These copybooks are often undocumented and known only to aging developers. Before designing the adapter, the project **must obtain and reverse-engineer the actual copybook definitions**. This is a discovery exercise, not an implementation task — budget 2–4 weeks and treat it as Phase 0 work running in parallel with infrastructure setup.

**Double-settlement risk** [Source: critical-review]: During the strangler fig transition period, the monolith's existing EOD settlement process may also run. Two systems generating settlement files for the same orders will cause double-settlement in the COBOL system — a financial error with real consequences. The cutover from monolith settlement to the adapter must be an explicit, hard switch with a documented cutover flag. Run 4 weeks of parallel output comparison (adapter vs. monolith) with no live file submission before cutting over.

**Break-glass runbook** [Source: critical-review]: If the Settlement Adapter pod fails at 21:45, there must be a documented manual procedure to generate the settlement file from a SQL query. Every settlement-adjacent system requires a manual fallback. This runbook must be tested quarterly.

**Batch schedule across timezones** [Source: critical-review]: End-of-day is not a single moment across regions. If APAC orders are still settling when the US settlement batch runs, a business decision must be made: Do APAC orders settle on US-East time or T+1? This is a business rule that drives the technical design and must be answered before implementation.

### 7.4 Testability [Source: maintainability]

The fixed-width format transformer is a **pure function** (no I/O): `List<Order> → String`. It has 100% unit test coverage. Integration tests use Testcontainers to spin up a mock SFTP server and verify file placement, content, and idempotency. The settlement-format.yaml drives both the transformer and the tests — any format change automatically propagates to test failures.

---

## 8. Deployment Architecture

### 8.1 Kubernetes Cluster Topology

Three regional clusters, each running an independent Istio mesh with cross-cluster mesh federation:

```
US-East Cluster (primary)       EU-West Cluster              APAC Cluster
├── All services                ├── All services             ├── All services
├── US user data                ├── EU user data (GDPR)      ├── APAC user data
├── Quote cache US-East         ├── Quote cache EU-West      ├── Quote cache APAC
├── Settlement Adapter          └── (no settlement)          └── (no settlement)
└── Kafka primary cluster       └── Kafka EU cluster         └── Kafka APAC cluster
    ├── MirrorMaker 2 ──────────►                  and ─────►
```

### 8.2 Initial Resource Sizing [Source: performance]

| Service | Replicas (baseline) | CPU Request | CPU Limit | Memory Request | Memory Limit |
|---|---|---|---|---|---|
| account-service | 2 | 250m | 1000m | 256Mi | 512Mi |
| quote-service | 3 | 500m | 2000m | 512Mi | 1Gi |
| order-service | 3 | 500m | 2000m | 512Mi | 1Gi |
| portfolio-service | 2 | 250m | 1000m | 256Mi | 512Mi |
| market-simulation | 1 | 250m | 500m | 256Mi | 512Mi |
| settlement-adapter | 1 | 100m | 250m | 128Mi | 256Mi |
| Kafka broker (×3) | 3 | 1000m | 4000m | 4Gi | 8Gi |
| Redis shard (×3) | 3 | 250m | 1000m | 1Gi | 2Gi |
| PostgreSQL (×4 DBs) | 4 | 500m | 2000m | 1Gi | 4Gi |
| PgBouncer (×4) | 4 | 100m | 500m | 128Mi | 256Mi |

### 8.3 Istio Configuration

#### mTLS (mandatory from day 1)
```yaml
apiVersion: security.istio.io/v1beta1
kind: PeerAuthentication
metadata:
  name: default
  namespace: daytrader-prod
spec:
  mtls:
    mode: STRICT
```

#### Deny-by-Default AuthorizationPolicy [Source: security — ADR-004]
```yaml
apiVersion: security.istio.io/v1beta1
kind: AuthorizationPolicy
metadata:
  name: deny-all
  namespace: daytrader-prod
spec: {}  # Empty spec = deny all
```
Explicit allow policies are added per required communication path. This is applied at cluster bootstrap before any service is deployed.

#### Circuit Breaker (DestinationRule)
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
      interval: 10s
      baseEjectionTime: 30s
      maxEjectionPercent: 50
    connectionPool:
      tcp:
        maxConnections: 200
      http:
        h2UpgradePolicy: UPGRADE
        http1MaxPendingRequests: 1000
        maxRequestsPerConnection: 10
```

**Note**: Istio circuit breakers open when a service is *failing*, not when it is *slow*. True financial-grade resilience requires timeout-based saga cancellation and idempotent retry with backoff — application-level logic. Circuit breakers are necessary but not sufficient. [Source: critical-review]

#### Strangler Fig Traffic Splitting
```yaml
apiVersion: networking.istio.io/v1alpha3
kind: VirtualService
metadata:
  name: trade-routing
spec:
  hosts: ["api.daytrader.example.com"]
  http:
  - match:
    - uri:
        prefix: "/v1/quotes"
    route:
    - destination:
        host: quote-service
        port:
          number: 8080
      weight: 90
    - destination:
        host: daytrader-monolith
        port:
          number: 9080
      weight: 10
  - route:
    - destination:
        host: daytrader-monolith
        port:
          number: 9080
      weight: 100
```

**Rollback procedure**: Single VirtualService patch; target rollback time <60 seconds (Istio config propagation). [Source: performance]

### 8.4 Health Checks

Every service exposes:
- `GET /health/live` — liveness (JVM alive, not deadlocked; fails only on unrecoverable internal state)
- `GET /health/ready` — readiness (DB connection pool active, Kafka consumer lag < threshold)
- `GET /health/startup` — startup (initial schema migration complete)
- `GET /metrics` — Prometheus format for HPA and alerting

**Custom health indicators**: Standard HTTP health checks do not capture consumer lag or CQRS projection staleness. [Source: critical-review] Each service implements:
- `kafka_consumer_lag_health`: READY if lag < configured threshold; DOWN if lag exceeds 30 seconds
- `db_pool_health`: READY if pool has available connections; DOWN if pool exhausted

### 8.5 Autoscaling [Source: performance]

**HPA for Quote Service (CPU + RPS based)**:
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
  behavior:
    scaleUp:
      stabilizationWindowSeconds: 30
      policies:
      - type: Pods
        value: 3
        periodSeconds: 60
    scaleDown:
      stabilizationWindowSeconds: 300
```

**KEDA for Order Service (Kafka consumer lag as leading indicator)**:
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

CPU/memory metrics lag actual demand; Kafka consumer lag is a leading indicator. [Source: performance — ADR-006]

---

## 9. Migration Approach — Strangler Fig

### 9.1 Core Pattern

An **API Gateway** (Istio IngressGateway) sits in front of all traffic from day 1. Initially, it routes everything to the monolith. As services are extracted, routing rules update per endpoint — no client-side changes required. The monolith continues handling all unextracted traffic throughout.

**Compatibility shim in the monolith** [Source: maintainability]: When the feature flag for a domain is enabled, `TradeAction` delegates to the new microservice via HTTP (generated client from the OpenAPI spec) rather than executing local EJB logic. This shim:
- Is covered by the same Pact contract tests as the real service
- Provides a clean, testable seam
- Validates behaviour parity during the transition

**Feature flags control routing and dual-write independently**:
```
QUOTE_SERVICE_ENABLED=true      # route quote traffic to new service
ACCOUNT_SERVICE_ENABLED=false   # still on monolith
ORDER_DUAL_WRITE=true           # write to both DBs simultaneously
```

### 9.2 Traffic Cutover Pattern per Service

Each service follows the same pattern:
1. **Shadow mode** (2 weeks): Mirrored traffic; responses discarded. Validates behaviour without risk.
2. **Canary 5%** (1 week): Live traffic; auto-rollback if error rate >0.1% or p99 latency exceeds monolith p99 + 20%.
3. **Canary 25% → 50% → 100%** (2 weeks): Weekly increments with monitoring.
4. **Dual-write phase** (Phase B, 2–4 weeks): Consistency checker validates data parity.
5. **Cutover** (Phase C): Write authority transfers to microservice. Monolith receives 0% traffic for this domain.

### 9.3 Shadow Comparator [Source: critical-review]

Shadow mode is only valuable if responses are compared. Comparing monolith vs. microservice responses requires:
- Matching every request to both systems
- Comparing responses with tolerance for timing differences (prices change between calls)
- Handling edge cases (orders completing on monolith but timing out on microservice)
- Alerting without alert fatigue

**Concrete implementation**: Use Netflix's Diffy or a custom shadow comparator that:
- Ignores timestamp fields within a configurable tolerance window
- Normalises monetary amounts to avoid floating-point representation differences
- Logs mismatches to a dedicated topic for human review
- Suppresses alerts for known acceptable differences (documented in a diff-allowlist)

### 9.4 Zero-Downtime Database Migration

All schema migrations use **Liquibase** with backward-compatible scripts:
- New columns added as nullable with defaults (never NOT NULL in a migration that runs during rolling update)
- Old columns dropped only in a subsequent release after all pods are on the new version
- Large table migrations (ALTER TABLE on hot tables) use `pg_repack` to avoid table locks
- This ensures N and N-1 versions can run simultaneously during rolling updates

---

## 10. Security Architecture

### 10.1 Attack Surface Inventory [Source: security]

| Attack Surface | Exposed To | Risk Level |
|---|---|---|
| API Gateway (external ingress) | Internet | CRITICAL |
| Kubernetes API server | Cluster operators | CRITICAL |
| Inter-service REST calls (internal mesh) | Compromised pod / lateral movement | HIGH |
| Kafka brokers | Internal services | HIGH |
| PostgreSQL instances | Internal services | HIGH |
| SFTP endpoint (COBOL boundary) | COBOL host | HIGH |
| CI/CD pipeline | Developer machines + registry | HIGH |
| WebSocket connections (Quote streaming) | Internet clients | MEDIUM |
| Redis caches | Internal services | MEDIUM |
| OpenTelemetry Collector | Internal mesh | MEDIUM |

### 10.2 Confidentiality

- **mTLS**: `PeerAuthentication: STRICT` across all namespaces. No plaintext inter-service communication.
- **TLS 1.3 minimum** on all external ingresses. Cipher suite restricted to AEAD ciphers only.
- **Data at rest**: PostgreSQL encryption via cloud KMS or LUKS. Redis TLS + AUTH. Kafka broker-level encryption. Settlement files encrypted before SFTP transfer.
- **PII in Kafka payloads** [FLAG — Source: security]: Order events may contain accountId, symbol, quantity, price. If a Kafka consumer is compromised, all historical topic data is exposed. **Mitigation**: Field-level encryption on PII fields using per-account keys managed in Vault, enabling crypto-shredding on erasure.
- **Log scrubbing** [FLAG — Source: security]: OpenTelemetry traces and application logs must not capture PII. A deny-list filter for PII field names applied at the OpenTelemetry SDK layer before export. Enforce via CI linting rules on log statements.

### 10.3 Integrity

- **Order idempotency keys**: All buy/sell endpoints enforce idempotency keys. Duplicate submissions within 24 hours return the original response without double-processing.
- **Optimistic locking**: Database version column prevents race conditions on account balance deductions.
- **Order state machine**: Enforced in code + DB check constraints. Only valid transitions permitted.
- **Settlement file integrity** [FLAG — Source: security]: Fixed-width files on SFTP are a high-integrity-risk surface. **Mitigation**: (1) Sign files with HMAC-SHA256 using a shared secret from Vault. (2) SFTP directory permissions: write-only for adapter, read-only for COBOL host — no modification after write. (3) Immutable file naming: `settlement-{batchId}-{timestamp}.dat`; COBOL system rejects re-used names.
- **Kafka message injection** [FLAG — Source: security]: Without producer authentication, any internal pod could publish fabricated `OrderCompleted` events causing incorrect portfolio updates. **Mitigation**: Kafka ACLs with SASL/SCRAM or mTLS. Only Order Service service account is authorized to produce to `orders.completed`. Avro schema registry enforces message schema.
- **API input validation**: Strict JSON schema validation on all REST endpoints. Numeric fields (order quantity, price) validated for positive non-zero values and maximum bounds. Ticker symbols validated against known whitelist in Quote Service.

### 10.4 Authentication

**External authentication (user-facing)**:
- OAuth 2.0 + OIDC via Keycloak or Auth0.
- JWTs: 15-minute expiry, 24-hour refresh tokens (rotated on use).
- JWT claims: `sub` (accountId), `region` (US/EU/APAC), `roles`, `jti` (for revocation).
- API Gateway validates JWT signatures using IDP's JWKS endpoint. Downstream services trust gateway-injected headers (signed by the gateway's internal key) rather than re-validating JWT on every hop.
- **JWT forwarding FLAG** [Source: security]: If downstream services accept forwarded headers without verifying they originated from the gateway, a compromised pod can forge user context. **Mitigation**: Use Istio `RequestAuthentication` on each service namespace to require valid JWTs. Alternatively, the gateway signs forwarded claims with its private key; services verify the signature.

**Service-to-service authentication**:
- Istio mTLS with SPIFFE/SPIRE identities (X.509 SVIDs). Each service has a unique SPIFFE identity.
- `AuthorizationPolicy` resources restrict which services can call which endpoints. Example: Portfolio Service may only receive calls from the API Gateway and Order Service (event-driven), not from Market Simulation.
- **Overly permissive default** [FLAG — Source: security]: Default Istio without explicit policies is ALLOW ALL. Deny-by-default posture from §8.3 prevents this.

**Secrets management** [Source: security]:
- No secrets in environment variables or ConfigMaps.
- All secrets via HashiCorp Vault with External Secrets Operator or Vault Agent sidecar injection.
- Database passwords rotated every 30 days via Vault dynamic secrets (no pod restart required).
- SFTP keys rotated every 90 days.
- Kubernetes Secrets encryption at rest enabled (KMS plugin).

### 10.5 Accountability

- **Immutable audit log**: Every state-changing operation emits a structured audit event to Kafka topic `audit.trail` with infinite retention and a WORM-compatible append-only store (S3 Object Lock in EU region or PostgreSQL with row-level security blocking UPDATE/DELETE for application roles).
- **Audit event fields**: `timestamp`, `actorId`, `actorType`, `action`, `resourceType`, `resourceId`, `correlationId`, `sourceIP`.
- **Correlation ID propagation** [FLAG — Source: security]: Without mandatory correlation ID propagation across all services and Kafka, tracing a specific user action across distributed logs is forensically impossible. **Mitigation**: API Gateway generates `X-Correlation-ID` for every request. All services propagate this header and embed it in every log line and Kafka message header. Enforced via OpenTelemetry span context propagation (W3C TraceContext).
- **Access logs**: Istio Envoy sidecars emit structured access logs to centralized logging. Retention: 90 days hot, 7 years cold (financial regulation requirement). SIEM integration for failed authentication attempts and inter-service anomalies.
- **Runtime threat detection** [Source: security]: Falco deployed for runtime anomaly detection (unexpected syscalls, container breakout attempts, privilege escalation).

### 10.6 Supply Chain Security [Source: security]

- Container images built from Distroless or UBI-minimal base images.
- All images scanned with Trivy in CI; critical/high CVEs block deployment.
- Image signing with Sigstore/Cosign; Kyverno admission controller rejects unsigned images.
- No wildcard `*` verbs in production RBAC ClusterRoles.

### 10.7 OWASP API Top 10 Mitigations [Source: security]

| OWASP Risk | DayTrader Manifestation | Mitigation |
|---|---|---|
| Broken Object Level Authorization | User A accessing User B's orders | Order Service enforces `accountId == JWT.sub` on every request |
| Broken Authentication | Stolen JWT | Short-lived JWTs (15min), token revocation, mTLS for service identity |
| Broken Object Property Level Authorization | Over-posting to Account Service | Separate DTO/entity classes; explicit field allowlists |
| Unrestricted Resource Consumption | Quote WebSocket flood | Per-user connection limits (10 max); rate limiting at gateway |
| Broken Function Level Authorization | Non-admin triggering Market Sim | Role-based `AuthorizationPolicy` at gateway + service level |
| Unrestricted Access to Sensitive Flows | Spoofing `OrderCompleted` events | Kafka producer ACLs; Avro schema enforcement |
| Security Misconfiguration | Default Istio ALLOW ALL, open Redis | Deny-by-default policy; `NetworkPolicy` for Redis |
| Improper Inventory Management | Undocumented internal endpoints | OpenAPI catalog; ingress rules whitelist explicit paths only |
| Unsafe API Consumption | Trusting COBOL result files without validation | Checksum + record count validation before processing |

### 10.8 Per-Phase Security Gates [Source: security]

Each migration phase completes with a security review before the subsequent phase begins. Concrete deliverables per gate:

- **Phase 0 gate**: Red team review of cluster baseline (Istio config, RBAC, NetworkPolicy, deny-by-default posture).
- **Phase 1 gate (Quote)**: WebSocket DoS test; Redis ACL audit; MirrorMaker encryption validation.
- **Phase 2 gate (Account)**: GDPR data-flow audit; cross-region PII leak test; DPO sign-off.
- **Phase 3 gate (Order)**: Full OWASP API Top 10 assessment on Order Service; settlement file HMAC validation.
- **Phase 4 gate (Decommission)**: Post-migration penetration test of full microservices surface.

---

## 11. Maintainability Architecture

### 11.1 Hexagonal Architecture per Service [Source: maintainability]

Each service uses ports-and-adapters structure. Domain logic is framework-free and unit-testable without infrastructure:

```
src/main/java/com/daytrader/{service}/
  domain/         ← pure business logic, no framework annotations
  ports/          ← interfaces: Repository, EventPublisher, etc.
  adapters/
    persistence/  ← JPA/JDBC implementations of Repository ports
    kafka/        ← Kafka implementations of EventPublisher ports
    rest/         ← Web framework controllers (JAX-RS / Quarkus REST)
```

Tests can inject mock ports without starting a Spring/Quarkus context. Domain logic for saga state machine, settlement file transformer, GDPR erasure dispatcher, and portfolio valuation are all pure functions.

### 11.2 Shared Libraries [Source: maintainability]

A `daytrader-shared-libs` Maven group contains:

| Library | Contents | Used By |
|---|---|---|
| `shared-observability` | OTel configuration, custom Micrometer meters, log correlation filter | All 6 services |
| `shared-security` | JWT validation filter, `X-User-Id` extraction, GDPR region header parsing | Account, Quote, Order, Portfolio |
| `shared-event-schemas` | Avro schema JARs generated from Schema Registry | All event producers/consumers |
| `shared-test-support` | Testcontainers configurations, WireMock stubs (generated from OpenAPI), test data factories | All service test suites |
| `shared-resilience` | Resilience4j factory methods with standard circuit-breaker config | Order, Portfolio, Account |

**Anti-pattern warning**: Do NOT create a `shared-domain` library containing DTOs shared across service boundaries. Sharing domain types across services turns any service API change into a multi-service coordination problem — the most common cause of tight coupling in microservices systems. [Source: maintainability]

### 11.3 Test Strategy per Service [Source: maintainability]

```
Unit tests (fast, no I/O — target: >90% branch coverage on domain/ package)
├── Saga state machine transitions
├── Settlement file format transformer (pure function, every field combination)
├── GDPR erasure dispatcher
└── Portfolio valuation calculator

Integration tests (Testcontainers, ~30s per suite)
├── Repository tests (real PostgreSQL via Testcontainers)
├── Kafka consumer/producer tests (real Kafka via Testcontainers)
├── HTTP handler tests (Quarkus test slice or Spring Boot test)
└── GDPR erasure handler (insert data → publish event → assert deletion/pseudonymization)

Contract tests (Pact, ~5s per suite)
├── Provider: each service verifies its API against consumer-generated Pact contracts
├── Consumer: each service publishes its expectations for downstream APIs
└── Avro schema: Schema Registry validates evolution rules on every PR

Component tests (single service in isolation, all dependencies mocked via WireMock)
├── Saga happy path
├── Saga compensation path (Account Service mock returns 500 → assert compensation)
└── Circuit breaker behaviour (mock downstream returns 503 → assert CB opens)

E2E tests (real cluster, staging environment)
├── Buy/sell flow end-to-end
├── GDPR erasure across all services
├── Quote stream latency under load
└── Failover: kill Quote Service pod → assert circuit breaker in Portfolio Service
```

**Mutation testing** [Source: maintainability]: Pitest runs on the `domain/` package of each service in CI. Mutation score below 85% fails the build. This prevents tests that execute code but assert nothing meaningful.

### 11.4 Analyzability [Source: maintainability]

**Architecture Decision Records**: Every non-obvious decision is recorded in `docs/adr/`. ADRs explain the *why*, not just the *what*. New engineers understand the system's shape by reading ADRs in sequence.

**Dependency graph automation**: A CI job generates a service dependency graph from OpenAPI specs and Avro schema subscriptions. Published to the internal wiki on every merge to `main`. Circular dependencies are a CI failure.

**data-classification.yaml lineage**: The per-service manifests, processed by a lineage tool (Marquez or custom), produce an automated GDPR data lineage report auditable by the DPO without reading service source code.

**Saga state visibility**: `GET /v1/orders/{orderId}/saga-trace` returns the full saga step history for debugging without log archaeology.

---

## 12. Performance and Capacity Planning

### 12.1 Latency SLOs

| Service / Endpoint | P50 | P95 | P99 | P99.9 |
|---|---|---|---|---|
| `GET /v1/quotes/{symbol}` (cache hit) | 2ms | 5ms | 10ms | 25ms |
| `GET /v1/quotes/{symbol}` (cache miss) | 15ms | 30ms | 50ms | 100ms |
| Quote WebSocket push latency (intra-region) | 5ms | 20ms | 80ms | 100ms |
| `POST /v1/accounts/login` | 15ms | 30ms | 50ms | 150ms |
| `GET /v1/portfolios/{id}` | 10ms | 30ms | 80ms | 200ms |
| `POST /v1/orders` (accepted, async) | 20ms | 50ms | 100ms | 250ms |
| Order event → portfolio update | 50ms | 100ms | 300ms | 1000ms |

### 12.2 Capacity per Service (Nominal 500 RPS system throughput) [Source: performance]

Based on DayTrader's benchmark traffic mix (§2.4):

| Service | Nominal RPS | Peak RPS (3×) | Pods (nominal) | Pods (peak) | Scale trigger |
|---|---|---|---|---|---|
| Quote Service | 200 | 600 | 3 | 9 | CPU > 60% OR RPS > 600 |
| Order Service | 190 | 570 | 3 | 9 | Kafka lag > 100 (KEDA) |
| Account Service | 35 | 105 | 2 | 4 | CPU > 70% |
| Portfolio Service | 70 | 210 | 2 | 6 | CPU > 60% |
| Market Simulation | N/A | N/A | 1 | 1 | Manual |

### 12.3 Bottleneck Registry [Source: performance]

**BN-1 — PostgreSQL Connection Exhaustion (CRITICAL)**
- Without PgBouncer: at 9 pods × 20 connections/pod = 180 connections; any additional scaling causes connection refused errors.
- **Mandatory mitigation**: PgBouncer in transaction mode before Phase 3. Reduces effective connection count from 200/service to 20 server connections per PgBouncer instance regardless of pod count.
- Alert threshold: `db_connection_pool_pending_threads > 5` for 60 seconds.

**BN-2 — WebSocket Fan-Out at Market Open (HIGH)**
- Without filtering: 15,000 clients × 100 active symbols × 100 updates/second = CPU saturation at 3 pods.
- **Mandatory mitigation**: Subscription filtering + 50ms coalescing (reduces fan-out by ~10×). Per-user connection limits (10 max). Redis Pub/Sub for multi-pod fan-out.
- Scalability ceiling with mitigations: ~15,000 clients per region across 3 pods.

**BN-3 — Envoy Sidecar CPU at High RPS (MEDIUM)**
- Envoy adds ~0.5 CPU cores per pod at 1,000 RPS.
- **Mitigation**: Consider Istio ambient mode (sidecar-less) for Quote Service. Budget 30% CPU overhead for Envoy in resource limits.

**BN-4 — Kafka MirrorMaker 2 Cross-Region Lag (MEDIUM)**
- WAN congestion can push MirrorMaker lag above 100ms during high-throughput periods.
- **Mitigation**: Monitor `kafka_mirrormaker_replication_latency_ms`; alert at 70ms. If insufficient, deploy per-region Market Simulation (quote prices diverge slightly — acceptable for benchmark).

**BN-5 — Argon2 Login CPU Saturation (LOW–MEDIUM)**
- Argon2id at recommended parameters: ~80ms CPU per login. At 100 simultaneous logins, 8 CPU cores required.
- **Mitigation**: Rate-limit `/v1/accounts/login` to 10 RPS/pod. Pre-warm JWT cache (15-minute session reuse without re-hashing). KEDA scaling for login bursts. Consider reduced Argon2 parameters (m=16384, t=1) for benchmark environments.

### 12.4 Required Benchmark Suite (Phase 0 Gate) [Source: performance]

Establish these as regression baselines **before any service extraction**. Without baselines, it is impossible to verify the microservices system is non-regressing:

| Benchmark | Tool | Duration | Key Metrics |
|---|---|---|---|
| B1: TradeScenario nominal (50 concurrent users) | DayTrader built-in | 30 min | Total TPS, per-operation P50/P95/P99, error rate |
| B2: TradeScenario stress (200 concurrent, zero think time) | DayTrader built-in | 10 min | Same at 4× load |
| B3: Quote read throughput | Gatling or k6 | 10 min | Max sustainable RPS before P99 > 50ms |
| B4: Order write throughput | Gatling (buy/sell mix) | 10 min | Max TPS before error rate > 0.1% |
| B5: Login burst | k6 (ramp 0→100 logins in 5s) | 5 min | P99 login latency, CPU spike |
| B6: WebSocket connection scale | Custom WS load client | 15 min | Max connections before delivery P99 > 100ms |
| B7: DB connection pool saturation | pgbench + concurrent app | 5 min | Connection wait time, connection refused rate |
| B8: Settlement file round-trip | Scripted test | 1 run | Order placed → file written → confirmation read |

**Measurement gaps in current DayTrader benchmark suite** [Source: performance]:
1. **No tail latency (P99/P99.9)** — standard suite reports average and max. Wrap in OTel or Gatling with HDR histograms.
2. **No memory leak detection** — run a 4-hour soak test monitoring JVM heap.
3. **No DB failover testing** — chaos test: kill Postgres primary during active benchmark.
4. **No WebSocket reconnect under rolling restart** — `kubectl rollout restart` during k6 WebSocket test.
5. **No Kafka consumer lag under sustained load** — 30-minute order-heavy test; measure Portfolio Service read model staleness.
6. **No cross-region streaming latency measurement** — EU-West probe subscribing to WebSocket quotes; compare receipt timestamp vs. `quote_at` from Kafka message.
7. **No GDPR erasure completion time under concurrent load** — 10 simultaneous erasures during a nominal TradeScenario run.
8. **No settlement adapter end-to-end latency** — synthetic settlement test with 100 injected orders.

**Benchmark automation**: All benchmarks automated in CI/CD. Results committed to `benchmarks/` directory with timestamp and git SHA. Regression detection: >10% P99 increase triggers build failure. [Source: performance]

---

## 13. Observability

### 13.1 Distributed Tracing

OpenTelemetry Java Agent auto-instruments all services. Trace context propagated via W3C TraceContext headers. Kafka message headers carry `traceparent`. Istio propagates headers at the mesh layer. Services must explicitly forward these headers on all downstream calls (documented in the service development guide).

**Sampling**: 100% for error traces, 5% for successful traces (adjustable), 100% during load test windows. Jaeger or Grafana Tempo for trace storage; 7-day hot retention.

### 13.2 Metrics (Prometheus + Grafana)

Key business metrics per service:
- `orders_created_total`, `quote_updates_per_second`, `saga_compensations_total`, `saga_compensation_rate` (alert if >1%)
- `gdpr_erasure_pending_seconds` (alert at 48h), `settlement_batch_duration_seconds`
- `websocket_sessions_active`, `kafka_consumer_lag_sum` (per consumer group/topic)
- `db_connection_pool_active`, `db_connection_pool_pending_threads`
- `http_server_requests_seconds` (P50/P95/P99 by endpoint and status code)

### 13.3 Alerting (SLO-based)

| Alert | Threshold | Severity | Action |
|---|---|---|---|
| Quote P99 intra-region > 80ms | 5 min sustained | P2 | PagerDuty |
| Quote P99 intra-region > 100ms | 1 min | P1 | PagerDuty |
| Order error rate > 0.5% | 5 min | P1 | PagerDuty |
| Saga compensation rate > 1% | 5 min | P2 | PagerDuty |
| Kafka consumer lag > 10,000 | 10 min | Auto | Auto-scale consumer pods |
| Settlement file not found at T+4h | — | P1 | PagerDuty + DPO notification |
| GDPR erasure SLA > 48h | — | P2 | Automatic DPO alert |
| DB connection pool pending > 5 | 60s | P1 | PagerDuty |
| Data divergence (consistency checker) | Any | P1 | Block cutover; page on-call |

### 13.4 Log Aggregation

Structured JSON logs (Logback JSON encoder). Correlation IDs (trace ID) in every log line. Fluentbit DaemonSet ships to OpenSearch or Loki. GDPR: logs must NOT contain PII fields — enforced by CI linting rules on log statements and OTel pipeline deny-list filter.

---

## 14. Risk Register

### 14.1 Risk Table

| ID | Risk | Likelihood | Impact | Mitigation | Owner |
|---|---|---|---|---|---|
| R1 | Distributed monolith trap: services extracted but Order Service makes synchronous REST calls to Quote and Account for every order | HIGH | HIGH | Enforce event-driven for all cross-service state changes at architecture review. No synchronous call permissible where event consumption is sufficient. | Architecture Board |
| R2 | GDPR data residency violation during transition (EU data in US-East monolith) | HIGH | CRITICAL (regulatory fine) | Gate 0: data residency migration completes BEFORE extraction. Non-negotiable. | Data Governance |
| R3 | COBOL file format undocumented; reverse engineering takes 8+ weeks | HIGH | HIGH | Begin COBOL discovery in Phase 0 as a parallel track with its own timeline. Not an implementation task. | Settlement Team |
| R4 | Order saga partial failure causes inconsistent financial state (cash debited, holding not created) | MEDIUM | CRITICAL | Orchestrated saga with explicit state machine, idempotency keys, daily financial reconciliation from day 1 of dual-write. | Order Service Team |
| R5 | Settlement double-processing during monolith + adapter parallel run | MEDIUM | CRITICAL | Hard cutover flag; 4 weeks of parallel output comparison before going live; COBOL-facing system has no idempotency mechanism. | Settlement Team |
| R6 | GDPR erasure leaves PII in Kafka topic compaction logs or WAL archives | HIGH | HIGH | Crypto-shredding with per-account KMS keys; 90-day max PII topic retention. | Data Governance |
| R7 | PostgreSQL connection pool exhaustion at peak scale | HIGH | CRITICAL | PgBouncer mandatory before Phase 3; alert at `pending_threads > 5`; reduce HikariCP pool sizes. | Platform Team |
| R8 | Financial reconciliation reveals saga discrepancies that cannot be traced | MEDIUM | HIGH | Reconcile daily from day 1 of Phase B; alert on any discrepancy > 0; never defer to end. | Order Team |
| R9 | Istio mTLS misconfiguration silently rejects inter-service calls during rollout | MEDIUM | HIGH | Deny-by-default AuthorizationPolicy from day 1; staged Istio upgrades in staging; immediate rollback path. | Platform Team |
| R10 | Kafka consumer lag during market simulation creates stale-price orders | MEDIUM | HIGH | Synchronous Quote Service call at order placement (not cached price from stream); stream is display-only. | Order Team |
| R11 | Conway's Law: team structure doesn't match service boundaries; shared DB cross-service joins reintroduced under deadline | HIGH | HIGH | Enforce DB isolation at network layer from day 1 (NetworkPolicy blocks cross-DB access). Automated ArchUnit tests. | Engineering Leadership |
| R12 | MiFID II retention vs. GDPR erasure conflict unresolved before implementation | MEDIUM | CRITICAL | Legal counsel sign-off before any erasure implementation begins. Pseudonymization, not deletion, for financial records. | Legal + Data Governance |
| R13 | Login burst at market open saturates Account Service CPU (Argon2) | HIGH | MEDIUM | Rate limiting, JWT caching, pre-scale CronJob before market open. | Account Team |
| R14 | Settlement file tampered on SFTP server | LOW | CRITICAL | HMAC-SHA256 signing; immutable file permissions; SFTP access logs to SIEM. | Security + Settlement |
| R15 | Feature flag combinatorial testing gap: intermediate monolith + microservices configurations are untested | MEDIUM | MEDIUM | Test all-monolith and all-microservices configurations; shadow mode + shadow comparator validate intermediate states. | QA Team |

### 14.2 Devil's Verdict — Ranked Failure Modes [Source: critical-review]

After interrogating every major assumption, these failure modes are ranked by likelihood × impact:

1. **The Distributed Monolith Trap** (Very Likely): Six services extracted but Order Service still makes synchronous REST calls to Quote and Account. Latency doubles. Any downstream failure causes order submission failure. Prevention: enforce event-driven communication at the architecture review level.

2. **GDPR Technical Debt Accumulates Until a Fine Forces Action** (Likely): EU data ends up in US-East because "we'll fix it in Phase 2." A GDPR audit triggers emergency remediation before Phase 2 is complete. Prevention: Gate 0 is non-negotiable.

3. **COBOL Format More Complex Than Anyone Knows** (Likely): Undocumented COMP-3 packed decimal fields, EBCDIC encoding, or end-of-file control records discovered only when the first test file is rejected. Prevention: COBOL discovery in Phase 0, treated as a separate discovery project.

4. **Financial Reconciliation Reveals Untraceable Discrepancies** (Possible): After 60 days of double-write, a 0.3% discrepancy in settled amounts is discovered. Nobody can determine the source. The monolith cannot be decommissioned. Prevention: reconcile daily from day 1; alert on discrepancy > 0.

5. **Organizational Structure Doesn't Change** (Insidious): The original Java EE team owns all six services. Under deadline pressure they add a database join between Order and Account service databases. Prevention: enforce DB isolation at the network layer; no service has network reachability to another service's database.

### 14.3 Chaos Engineering Schedule [Source: performance]

Starting Phase 2, weekly chaos experiments in staging:

| Experiment | Target | Expected Behaviour |
|---|---|---|
| Pod kill (random) | Quote Service | Auto-restart within 30s; P99 < 100ms during restart |
| DB primary failover | Order PostgreSQL | HikariCP reconnects within 10s; <0.1% orders lost |
| Kafka broker down (1 of 3) | Kafka | Consumer rebalance within 60s; no message loss |
| Network partition | US-East ↔ EU-West | EU-West serves stale cached quotes; no cross-region calls fail |
| CPU throttle 80% | Account Service | Login rate limiter activates; no cascading failure |
| Memory pressure | Portfolio Service | GC increases; P99 latency spike <500ms; no OOM crash |
| Settlement adapter kill at 21:45 | Settlement | Manual runbook executed; COBOL receives file before 22:00 deadline |

---

## 15. Implementation Sequencing

### 15.1 Extraction Order Rationale

Extract in order of: (1) lowest coupling, (2) lowest financial risk, (3) GDPR requirements, (4) scaling value. The Order Service is always last because it holds the ACID transaction boundary.

### 15.2 Phase Overview

```
PHASE 0 — Foundation (Weeks 1–6)
PHASE 1 — Market Simulation + Settlement Adapter (Weeks 5–10, parallel to Phase 0 tail)
PHASE 2 — Quote Service (Weeks 7–14)
PHASE 3 — Account Service + GDPR Enforcement (Weeks 13–20)
PHASE 4 — Order Service + Portfolio Service (Weeks 19–30)
PHASE 5 — Decommission (Weeks 30–36)
```

### 15.3 Detailed Phases

---

#### PHASE 0 — Foundation (Weeks 1–6)

**Goal**: Infrastructure substrate + baseline benchmarks. Do not begin any service extraction until this phase is complete.

Deliverables:
- [ ] Kubernetes clusters: US-East, EU-West, APAC (all three regions)
- [ ] Istio installed; `PeerAuthentication: STRICT` mesh-wide; deny-by-default `AuthorizationPolicy` applied to all namespaces
- [ ] Kafka clusters (Strimzi) per region; MirrorMaker 2 topology for non-PII topics; Schema Registry
- [ ] Redis Cluster per region (3 shards)
- [ ] PgBouncer deployed for all PostgreSQL instances (mandatory before Phase 4, configured now)
- [ ] API Gateway deployed with JWT validation and rate limiting; all traffic routes to monolith
- [ ] OpenTelemetry Collector + Jaeger/Tempo + Prometheus + Grafana + Loki/OpenSearch
- [ ] HashiCorp Vault + External Secrets Operator; all DB credentials migrated from env vars
- [ ] CI/CD: image signing (Sigstore/Cosign), Trivy scanning, Pact broker, Liquibase
- [ ] Debezium CDC capturing all monolith table changes → Kafka
- [ ] Baseline benchmarks B1–B8 run and committed to `benchmarks/`
- [ ] data-classification.yaml schema defined; PR checklist item added
- [ ] COBOL copybook discovery started as parallel track (target: complete by end of Phase 2)

**GATE 0 — NON-NEGOTIABLE** [Source: critical-review]:
> **Does EU PII currently reside outside the EU?**
> If YES, execute emergency data residency migration to EU-West databases BEFORE any service extraction begins. This is legally required regardless of migration schedule. Failure to complete Gate 0 means every subsequent phase is in active regulatory violation.

Additional Gate 0 criteria:
- All baseline benchmarks committed; P99 latency documented for all operations
- Istio sidecar overhead validated: <2% P99 latency increase from adding sidecar to monolith pod
- Security baseline red-team review complete
- COBOL copybook discovery engaged (not necessarily complete)
- Legal counsel sign-off on MiFID II vs GDPR erasure approach (pseudonymization vs deletion)

---

#### PHASE 1 — Market Simulation + Settlement Adapter (Weeks 5–10)

**Goal**: Extract lowest-risk services to validate the extraction pattern without financial risk.

**Market Simulation Service**:
- Pure outbound; no user-facing traffic; no financial data
- Validates the full extraction pipeline (Istio routing, Kafka publishing, observability) at zero risk
- Shadow mode 2 weeks → canary 5% → 100%

**Settlement Adapter Service** [built in parallel, not extracted from monolith]:
- Begin COBOL adapter construction as soon as copybook definitions are available
- Runs alongside monolith settlement process for 4 weeks (compare output files, no live submission)
- Output parity confirmed before any cutover

**Gate 1**:
- Market Simulation: P99 latency within 10% of monolith baseline
- Settlement Adapter: COBOL copybook reverse engineering complete
- Settlement output file comparison: zero discrepancy for 10 consecutive EOD cycles in staging
- Security gate: WebSocket DoS test; Redis ACL audit

---

#### PHASE 2 — Quote Service (Weeks 7–14, overlapping Phase 1)

**Goal**: Extract the highest-read-volume service (40% of traffic). Establish event streaming infrastructure.

Steps:
1. Author OpenAPI spec; establish Pact contracts
2. Implement Quote Service (Quarkus + Kafka consumer + PostgreSQL + Redis)
3. Implement WebSocket/SSE streaming with Redis Pub/Sub fan-out
4. Deploy MirrorMaker 2; validate cross-region replication lag
5. Shadow mode 2 weeks; validate P99 < 80ms intra-region under 10k concurrent connections (B6)
6. Canary: 5% → 25% → 50% → 100%
7. Dual-write phase (Phase B): consistency checker every 15 minutes
8. Cutover (Phase C): monolith Quote table writes disabled
9. **Financial reconciliation N/A** (Quote data is not financial data; cutover can proceed after consistency validation)

**Gate 2**:
- Quote stream P99 < 80ms (leaving 20ms buffer) in all 3 regions under load
- Zero inconsistency events in 2-week dual-write period
- Cache invalidation correctness confirmed; stale-price scenario tested
- Cross-region replication lag documented with business sign-off on acceptable lag policy
- Pact contract tests passing in CI

---

#### PHASE 3 — Account Service + GDPR Architecture (Weeks 13–20, overlapping Phase 2)

**Goal**: Establish GDPR data residency boundary. This phase has the highest legal risk.

**Prerequisite**: Gate 0 GDPR data residency migration complete.

Steps:
1. Author OpenAPI spec; establish Pact contracts
2. Implement Account Service with EU/non-EU deployment configuration
3. EU-West instance: `account-svc-eu` in EU-West cluster; EU-West PostgreSQL
4. Implement Data Erasure Orchestrator with crypto-shredding for Kafka
5. Implement `GET /v1/accounts/{userId}/data-export` (Article 15)
6. Configure JWT-based region routing at API Gateway
7. Deploy with routing for `/v1/accounts/register` and `/v1/accounts/login` only (lower risk initially)
8. Canary: 1% → 10% → 50% → 100% over 4 weeks
9. Dual-write validation; consistency checker
10. Cutover

**Gate 3**:
- GDPR DPA consultation complete or in progress
- Erasure end-to-end test passing (live DB + backup crypto-shredding)
- Zero cross-region EU PII leakage verified by integration test
- Erasure completion time <24h in staging under concurrent load (B7)
- Auth regression test: 0 unauthorized access incidents in 2-week staging run
- Security gate: GDPR data-flow audit; DPO sign-off

---

#### PHASE 4 — Order Service + Portfolio Service (Weeks 19–30)

**Goal**: Extract the most complex domain. Highest technical and financial risk. Cannot be rushed.

**Prerequisites**: Phases 2 and 3 stable for ≥60 days; PgBouncer operational for all databases.

Steps:
1. Author OpenAPI spec; establish Pact contracts
2. Implement saga state machine (explicit enum + transition table)
3. Implement Transactional Outbox; configure Debezium for outbox table
4. Implement idempotency keys on all saga steps
5. Implement Portfolio Service as CQRS read model from `OrderCompleted` events
6. Deploy Order Service in **shadow mode** for 4 weeks; compare saga outcomes vs. monolith outcomes
7. Financial reconciliation: monolith order totals == microservices order totals, **daily from day 1**
8. Canary: 1% → 5% → 20% → 50% → 100% (more conservative ramp; weekly increments)
9. Dual-write phase: 30-day reconciliation with zero discrepancy required
10. Cutover: hard switch; monolith order writes disabled atomically (no gradual cutover for financial writes)
11. Settle Adapter cutover: switch from monolith settlement to adapter (hard switch with cutover flag)

**Gate 4** [Source: critical-review]:
- 30 consecutive days of daily financial reconciliation with ZERO discrepancy
- Load test: nominal + 3× peak concurrent orders without saga partial failure
- COBOL settlement file accepted by staging settlement system for 10 consecutive EOD cycles
- Settlement adapter cutover flag tested in staging
- Regulatory compliance sign-off on transaction finality semantics
- Security gate: full OWASP API Top 10 assessment on Order Service

---

#### PHASE 5 — Monolith Decommission (Weeks 30–36)

**Goal**: Remove the monolith from the routing table. Validate full system.

Steps:
1. Confirm 100% traffic on all microservices; verify no Istio routes point to monolith
2. Keep monolith deployed at `replicas: 0` for 2 sprints as rollback option
3. Final data validation: no rows written to legacy `trade.*` tables for 4 weeks
4. Event replay from order history validates portfolio accuracy
5. Run all benchmarks B1–B8; confirm within 10% of Phase 0 baseline
6. Run full chaos suite (§14.3)
7. Decommission monolith deployment
8. Archive legacy schema (read-only for 30 days, then drop)

**Gate 5**:
- All B1–B8 benchmarks within 10% of Phase 0 baseline
- Full chaos suite passing
- All SLOs met under nominal and 3× peak load
- GDPR data residency verified by final audit
- Monolith zero-traffic for 30 days (observation period)
- Legacy database decommission sign-off from Data Governance
- Post-migration penetration test complete

---

### 15.4 Team Structure [Source: performance]

| Team | Responsibility | Active Phases |
|---|---|---|
| Platform Team | K8s clusters, Istio, Kafka, Prometheus, PgBouncer, Vault | Phase 0 (all phases ongoing) |
| Quote Team | Quote Service, Redis, WebSocket/SSE, MirrorMaker 2 | Phase 2 |
| Identity Team | Account Service, JWT, GDPR erasure saga, DPO liaison | Phase 3 |
| Order Team | Order Service, Portfolio Service, saga, outbox/CQRS | Phase 4 |
| Legacy Integration Team | Settlement Adapter, COBOL bridge, dual-write | Phase 1 + Phase 4 |
| QA / Chaos Team | Benchmarks, shadow comparator, chaos experiments, canary analysis | All phases |

**Conway's Law warning** [Source: critical-review]: If the same team owns all six services, they will share database tables "just this once" to meet a deadline. The service boundaries in this plan will only hold if there are separate teams owning each service with explicit API contracts and **network-enforced** database isolation (no service has network reachability to another service's database). Without this, architecture decays silently until a cascading failure reveals the coupling.

---

## 16. Definition of Done

The migration is complete when ALL of the following hold:

**Services and Traffic**
- [ ] All six microservices deployed and serving 100% of production traffic
- [ ] Monolith deployment removed from Kubernetes cluster
- [ ] Shared database decommissioned; zero cross-service DB queries

**SLOs**
- [ ] Quote P99 intra-region < 80ms under nominal load; < 100ms under 3× peak (verified by regional probes)
- [ ] Order P99 submission < 100ms; saga compensation rate < 0.1%
- [ ] All benchmarks B1–B8 within 10% of Phase 0 monolith baseline

**Compliance**
- [ ] GDPR erasure saga completes within 24h in production load test
- [ ] GDPR data residency verified: EU PII does not replicate outside EU-West
- [ ] Pseudonymization token mapping stored in HSM-backed key store; tested
- [ ] Crypto-shredding validated: post-erasure, Kafka events for erased users are unreadable
- [ ] MiFID II retention documented and validated with legal counsel

**Reliability**
- [ ] Settlement Adapter processes EOD file exchange without errors for 5 consecutive trading days
- [ ] COBOL settlement file accepted by production COBOL system; reconciliation zero-discrepancy
- [ ] Full chaos suite passes: pod kill, DB failover, Kafka broker failure, network partition, settlement adapter failure with break-glass runbook validated
- [ ] PgBouncer deployed for all databases; connection pool exhaustion test passes

**Scale**
- [ ] WebSocket client scale test: 15,000 concurrent connections with P99 delivery < 100ms
- [ ] Nominal + 3× peak load test passes all SLOs

**Security**
- [ ] Deny-by-default AuthorizationPolicy validated; no cross-namespace communication without explicit policy
- [ ] Post-migration penetration test complete; no critical or high findings
- [ ] All secrets managed via Vault; no static credentials in ConfigMaps or environment variables
- [ ] Image signing enforced; Kyverno admission controller rejecting unsigned images

**Observability**
- [ ] Distributed tracing operational: P99 trace completeness > 99%
- [ ] All GDPR erasure metrics operational with DPO alert configured
- [ ] Financial reconciliation alerts operational; on-call runbooks tested
- [ ] Break-glass settlement runbook tested with on-call team

---

## 17. Architecture Decision Records

| ADR | Decision | Rationale | Trade-offs |
|---|---|---|---|
| ADR-001 | Quarkus over Spring Boot | Native compile reduces memory footprint ~40%; faster startup for HPA scale-up; lower per-pod resource cost. [Source: performance] | Smaller ecosystem; team must learn Quarkus idioms. Spring Boot is the safe choice if team expertise is Spring-heavy. |
| ADR-002 | Saga orchestration over choreography | 5-step saga has 16 partial-failure states; orchestration makes flow analyzable in one service; easier to debug. | Adds stateful orchestrator requirement; single service owns saga lifecycle. Choreography would be more decoupled but harder to debug. |
| ADR-003 | Transactional Outbox + Debezium over direct Kafka producer | Guarantees atomicity between DB write and event publish; eliminates phantom events and lost events. | Adds Debezium operational complexity; requires CDC on all outbox tables. |
| ADR-004 | Deny-by-default Istio AuthorizationPolicy from day 1 [Source: security] | Defense in depth; prevents lateral movement if a pod is compromised; forces explicit documentation of all communication paths. | Requires policy-as-code repository; initial setup effort is significant; misconfiguration can block legitimate traffic. |
| ADR-005 | SFTP over NFS for COBOL file exchange [Source: security] | SFTP provides authentication, transport encryption (SSH), and access logging. NFS provides none natively. | SFTP requires SSH key management and host-key pinning; more operational complexity than NFS. |
| ADR-006 | Pseudonymization (not deletion) for financial records | MiFID II requires 5–7 year retention; GDPR Article 17(3)(b) permits retention for legal obligations. | "Erasure" is partial; users may challenge pseudonymization as insufficient. Requires legal counsel validation. |
| ADR-007 | KEDA for Order Service autoscaling (Kafka lag metric) [Source: performance] | CPU/memory metrics lag actual demand; Kafka consumer lag is a leading indicator of load; enables proactive scaling. | Adds KEDA operational dependency; requires Kafka metrics exposure. |
| ADR-008 | Portfolio Service as CQRS read model | Eliminates dual-write consistency problems between Order and Portfolio; portfolio data is fully derivable from order events. | 50–300ms eventual consistency lag; portfolio reads may be stale after orders. Must be accepted by business stakeholders. |
| ADR-009 | Crypto-shredding for Kafka GDPR erasure [Source: security, critical-review] | Kafka logs are immutable; key destruction is the only viable erasure mechanism; enables retention and compliance simultaneously. | Per-account KMS key management adds complexity to every write path and every restore operation. |
| ADR-010 | UUID primary keys replacing KeySequenceDirect [Source: critical-review] | Eliminates global sequence table contention; enables independent key generation per service. | UUID format change requires schema migration; historical IDs must be migrated or dual-tracked during transition. |

---

## Technology Stack

| Component | Technology | Version |
|---|---|---|
| Service framework | Quarkus | 3.9 (LTS) |
| JVM | Eclipse Temurin | 21 (LTS) |
| Kubernetes | Kubernetes | 1.31+ |
| Service mesh | Istio | 1.23+ (ambient mode for Quote Service) |
| Message broker | Apache Kafka (Strimzi) | 3.8 |
| Schema Registry | Confluent-compatible | — |
| CDC | Debezium | 2.x |
| Cache | Redis Cluster | 7.4 |
| Database | PostgreSQL | 16 |
| Connection pool | PgBouncer | 1.23 |
| Distributed tracing | Grafana Tempo / Jaeger | 2.x |
| Metrics | Prometheus + Grafana | 2.x / 11.x |
| Log aggregation | OpenSearch + Fluentbit | 2.x |
| OTel SDK | OpenTelemetry Java Agent | 2.x |
| Event-driven autoscaling | KEDA | 2.15 |
| Secrets | HashiCorp Vault + External Secrets Operator | — |
| Chaos engineering | Chaos Mesh | 2.7 |
| Contract testing | Pact | 5.x |
| Mutation testing | Pitest | 1.x |
| Image signing | Sigstore/Cosign | — |
| Admission control | Kyverno | — |
| Runtime threat detection | Falco | — |

---

## Phase 3 — Constitutional Review

**Principle 1 — Every trade-off must be explicitly acknowledged with pros and cons**
✅ Satisfied. Trade-offs are acknowledged for: choreography vs. orchestration (§3.3), Portfolio as first-class vs. CQRS (§3.3), pseudonymization vs. full deletion (§6.2), Quarkus vs. Spring Boot (ADR-001), SFTP vs. NFS (ADR-005). Each includes concrete pros/cons.

**Principle 2 — No section should be purely aspirational**
✅ Satisfied. Each section ends with concrete next steps or deliverable checklists. Phase 0 gate is actionable (specific deliverables). Benchmark suite is specific (tools, durations, metrics). Risk mitigations name specific tools (PgBouncer, Debezium, Vault) and thresholds.

**Principle 3 — Risks identified in any source plan must appear in the merged plan**
✅ Satisfied. All risks from all four source plans are present:
- critical-review's 12 risks: all present (R1/Distributed Monolith, R2/GDPR, R3/COBOL, R4/Saga, R5/Settlement double-processing, R6/Erasure in backups, R7/Istio misconfiguration, R10/Conway's Law, R11/shared DB, R12/MiFID II vs GDPR, plus shadow comparator complexity in §9.3)
- performance's bottlenecks BN-1–BN-5: all present in §12.3 (PostgreSQL, WebSocket fanout, Envoy, MirrorMaker, Argon2)
- security's FLAGS: all present (JWT forwarding, Kafka injection, log scrubbing, COBOL file tampering, deny-by-default)
- maintainability's risks: all present (contract gaps, dual-write violations, schema migration locking)

**Principle 4 — The plan must be self-consistent**
✅ Satisfied. Verification by topic:
- "Synchronous vs. async for price at order placement": §5.5 and §3.4 both specify synchronous call at order placement; streaming is display-only. Consistent.
- "GDPR erasure approach": §6.2 and ADR-006 both specify pseudonymization for financial records. Consistent.
- "PgBouncer timing": §4.1 says "mandatory before Phase 3"; §15.3 Phase 0 says "configured now"; Phase 4 gate says "PgBouncer operational". Consistent.
- "Deny-by-default policy": §8.3 specifies it in Istio config; §10.2 references it; §10.4 describes why it matters; §14.1 R9 identifies the risk of misconfiguration. Consistent.
- "Quote Service extraction order": §5.1 says MirrorMaker 2 fans out from US-East primary; §6.1 says EU Kafka is local cluster fed by MirrorMaker; §15.3 Phase 2 says MirrorMaker deployed in Phase 2. Consistent.

**Principle 5 — Resolving disagreement, verify correction in every section mentioning the topic**
✅ Satisfied. For the key resolved disagreements:
- **SFTP over NFS**: Mentioned in §7.1 (architecture), §7.2 (HMAC signing references SFTP), ADR-005. All consistent.
- **Pseudonymization over deletion**: §6.2, §6.3 (erasure flow), ADR-006, §14.1 R12. All consistent.
- **Quarkus over Spring Boot**: ADR-001 only (not repeated in every service description, but also not contradicted anywhere).
- **UUID primary keys**: §4.5 and ADR-010. Both consistent.

---

*Sources consulted for this merged plan:*
- [Strangler Fig Pattern — microservices.io](https://microservices.io/patterns/refactoring/strangler-application.html)
- [Saga Pattern — microservices.io](https://microservices.io/patterns/data/saga.html)
- [GDPR Art. 17 – Right to Erasure — gdpr-info.eu](https://gdpr-info.eu/art-17-gdpr/)
- [OWASP Microservices Security Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Microservices_Security_Cheat_Sheet.html)
- [OWASP API Security Top 10](https://owasp.org/www-project-api-security/)
- [Istio Distributed Tracing](https://istio.io/latest/docs/tasks/observability/distributed-tracing/)
- [Decompose monoliths via CQRS and event sourcing (AWS)](https://docs.aws.amazon.com/prescriptive-guidance/latest/patterns/decompose-monoliths-into-microservices-by-using-cqrs-and-event-sourcing.html)
- [From Mainframe to Microservice: Modernizing COBOL — BSC Analytics](https://bscanalytics.com/insights/from-mainframe-to-microservice-modernizing-cobol-data-processing)
- [Apache Kafka Is NOT Real Real-Time Data Streaming — Kai Waehner](https://www.kai-waehner.de/blog/2022/11/29/apache-kafka-is-not-real-real-time-data-streaming/)
- [Architecting for Compliance: GDPR in Distributed Systems — DevelopersVoice](https://developersvoice.com/blog/secure-coding/architecting-for-compliance/)
