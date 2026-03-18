# Merged Plan

## DayTrader 7: Monolith-to-Microservices Migration — Synthesized Plan

**Version**: 1.0 | **Date**: 2026-03-18 | **Synthesis method**: Multi-perspective weighted merge
**Base plan**: maintainability (weighted score 6/8) | **Essential contributor**: critical-review (2/8)
**Supplementary**: performance (quantitative analysis, capacity planning), security (vulnerability flags, OWASP mitigations)

---

## Table of Contents

1. [Executive Summary and Trade-off Transparency](#1-executive-summary-and-trade-off-transparency)
2. [Current Architecture Analysis](#2-current-architecture-analysis)
3. [Service Decomposition](#3-service-decomposition)
4. [Data Strategy](#4-data-strategy)
5. [Deployment Architecture](#5-deployment-architecture)
6. [Strangler Fig Migration Approach](#6-strangler-fig-migration-approach)
7. [Real-Time Streaming Architecture](#7-real-time-streaming-architecture)
8. [GDPR Compliance Strategy](#8-gdpr-compliance-strategy)
9. [COBOL Settlement Integration](#9-cobol-settlement-integration)
10. [Security Architecture](#10-security-architecture)
11. [Performance, Capacity, and Bottleneck Analysis](#11-performance-capacity-and-bottleneck-analysis)
12. [Observability and Testing Strategy](#12-observability-and-testing-strategy)
13. [Risk Register](#13-risk-register)
14. [Implementation Sequencing](#14-implementation-sequencing)
15. [Minimum Viable Migration](#15-minimum-viable-migration)
16. [Architecture Decision Records](#16-architecture-decision-records)

---

## 1. Executive Summary and Trade-off Transparency

### 1.1 Migration Goal

Decompose Apache DayTrader 7 (Java EE 7 monolith on OpenLiberty) into independently deployable microservices running on Kubernetes with Istio service mesh, using the Strangler Fig pattern for zero-downtime incremental migration. Five hard constraints drive the design beyond standard decomposition:

| Constraint | Key Implication |
|---|---|
| Real-time market data streaming (<100 ms intra-region) | Dedicated Quote Streaming service, Redis fan-out, Kafka MirrorMaker 2 |
| GDPR / EU data residency + right to erasure | Regional data placement, crypto-shredding, pseudonymization for financial records |
| COBOL settlement adapter (fixed-width file exchange) | Anti-corruption layer, requires copybook reverse-engineering in Phase 0 |
| Zero-downtime migration | Strangler Fig + compatibility shim + feature flags + dual-write reconciliation |
| Kubernetes + Istio | mTLS, circuit breakers, OTEL tracing mandatory from day 1 |

### 1.2 Explicit Trade-offs Acknowledged Upfront

This plan presents the following as **genuine trade-offs where no universally correct answer exists**. Each is resolved with an explicit recommendation and documented rationale.

**T1 — Portfolio Service: independent write-capable service vs. CQRS read model**
Portfolio data is fully derivable from order history. Treating it as a CQRS read model (materialized projection from Order events) reduces write coordination complexity but introduces eventual-consistency lag. Treating it as a fully independent service with its own write path requires dual-write complexity.
**Recommendation**: Implement Portfolio as a CQRS read model. The benefits (no dual-write complexity, no saga coordination with Portfolio, rebuilability from event replay) outweigh the 50–300 ms eventual-consistency lag, which is acceptable for a portfolio view but must be disclosed to users via a "portfolio last updated" timestamp. *This must be confirmed with product owners before implementation begins.*

**T2 — GDPR right to erasure vs. MiFID II 5–7 year retention obligation**
GDPR Article 17(1) grants EU users the right to erasure. MiFID II requires financial firms to retain trading records for up to 7 years. These directly conflict. Article 17(3)(b) carves out retention obligations under law.
**Recommendation**: Erasure of EU user financial records means **pseudonymization**, not deletion. The transaction record is retained; PII fields (name, address, email) are replaced with a pseudonym token. Non-financial PII (profile, contact data) is fully deleted. The pseudonym token mapping table is stored in an HSM-backed key store accessible only to the Data Erasure Orchestrator. **This resolution must be validated with legal counsel and your DPA before implementation. Do not write code until this is resolved.** [Source: critical-review, security]

**T3 — Extraction order: start with Market Simulation (lower risk) vs. Quote Service (higher scaling value)**
Extracting Market Simulation first validates the extraction pattern without financial risk. Extracting Quote Service first captures immediate scaling benefit (40% of all traffic).
**Recommendation**: Extract Quote Service first, but run it in **shadow mode for 4 weeks** before any live traffic routing, preserving the risk mitigation benefit of the lower-risk-first approach.

**T4 — Realistic timeline: 36 weeks (optimistic) vs. 24 months (realistic)**
Plans that assume 9–12 months for this migration systematically underestimate COBOL copybook reverse-engineering (typically 4–8 weeks), GDPR data residency remediation (may need to precede all extraction), Order Service saga complexity, and organizational readiness.
**Recommendation**: Plan for 24 months. Gate advancement between phases on measurable criteria, not calendar dates. An MVP fallback (Section 15) is documented if organizational or budget constraints require scope reduction.

**T5 — Microservices vs. Modular Monolith**
This trade-off is usually not evaluated in migration plans and its absence is a red flag. A modular monolith with clean package boundaries, read replicas, and Redis caching would deliver 80% of the scaling benefit of full decomposition at 20% of the operational cost and risk.
**Recommendation**: Proceed with full decomposition **only if** at least two of the following apply: (a) teams require independent deployment cycles; (b) services have substantially different scaling profiles; (c) GDPR residency requires physical data separation that cannot be achieved in a single deployment unit. If organizational commitment is uncertain, start with the MVP path (Section 15) and re-evaluate after Phase 2. [Source: critical-review]

---

## 2. Current Architecture Analysis

### 2.1 Module Structure

```
sample.daytrader7 (root)
└── daytrader-ee7 (parent POM)
    ├── daytrader-ee7-ejb       ← business logic, JPA entities, SLSB/SFSB
    │   ├── TradeAction (SLSB)  ← single god-facade: buy/sell/quote/account/portfolio
    │   ├── TradeSLSB / TradeSFSB
    │   ├── MarketSummaryMDB    ← MDB: updates quote aggregates inside trade flow
    │   ├── AccountDataBean / AccountProfileDataBean
    │   ├── HoldingDataBean / PortfolioDataBean
    │   ├── QuoteDataBean
    │   ├── OrderDataBean
    │   └── KeySequenceDirect   ← global sequence table (⚠ see §3.5)
    ├── daytrader-ee7-web       ← Servlets, JSPs, JAX-RS REST endpoints
    │   ├── TradeServletAction  ← HTTP→EJB adapter
    │   ├── TradeConfigServlet  ← runtime config/benchmark reset
    │   └── JAX-RS resources    ← /trading/*, /quotes/*
    └── daytrader-ee7-wlpcfg    ← Liberty server.xml, datasource, JMS config
```

### 2.2 Coupling Hotspots

| Hotspot | Description | Migration Risk |
|---------|-------------|----------------|
| `TradeAction` god-facade | Single class dispatches buy/sell/quote/account/portfolio. Any touch risks cascading regression. | HIGH — must be decomposed via compatibility shim |
| Shared JPA schema | All entities in one schema; FK constraints cross domains (Order→Account, Holding→Account). | HIGH — schema extraction requires coordinated migration |
| `TradeSLSB` transaction boundary | A single `@TransactionAttribute(REQUIRED)` wraps buy→debit→create-order→update-holding in one DB transaction. | **CRITICAL** — replacing with distributed saga is the hardest step in the migration |
| `MarketSummaryMDB` | MDB updates quote aggregates synchronously inside the trade flow. | MEDIUM — hidden coupling between Order and Quote domains |
| `KeySequenceDirect` | Global primary key sequence table shared across all entities. | MEDIUM — must be replaced with per-service sequences or UUIDs (see §3.5) |
| `TradeConfigServlet` / benchmark reset | Runtime state mutation shared across all domains. | MEDIUM — breaks independent deployment during transition |

### 2.3 The Core Problem: The ACID Transaction Boundary

The monolith's central value is its **ACID transaction boundary**. A buy order executes the following in a single database transaction:
1. Debit cash from account
2. Create holding record
3. Update quote volume/price
4. Create order record in COMPLETED state

In microservices, these span four services and four databases. The migration must confront distributed transaction semantics directly. **This is not a neutral transformation and is the highest-risk aspect of the migration.**

### 2.4 Traffic Characterization (Benchmark Baseline)

DayTrader's `TradeScenario` driver defines this canonical workload mix, used as the basis for capacity planning: [Source: performance]

| Operation | % of Requests | Primary Service | Scale Driver |
|---|---|---|---|
| getQuote | 40% | Quote Service | Read throughput, cache efficiency |
| buy/sell order | 38% | Order Service | Write throughput, saga correctness |
| home/portfolio | 14% | Portfolio Service | Read throughput |
| login/logout | 7% | Account Service | Argon2 CPU |
| register | 1% | Account Service | Low frequency |

---

## 3. Service Decomposition

### 3.1 Guiding Principles

1. **One database per service** — no shared schema after migration; no cross-service direct SQL joins
2. **API contracts first** — OpenAPI 3.1 specs authored and Pact consumer contracts established before implementation begins for each service
3. **Anti-corruption layer (ACL) at every integration point** — services translate between their own domain model and any external/legacy model
4. **Event-driven for read-side propagation** — quote prices, portfolio valuations, order status updates propagate via Kafka; services maintain their own read models
5. **Saga pattern for distributed transactions** — the buy/sell flow becomes an orchestrator-based saga with explicit compensating transactions
6. **Hexagonal (ports-and-adapters) architecture** — each service has a `domain/` package containing pure business logic with no framework dependencies; infrastructure adapters implement `ports/` interfaces. This maximizes unit testability. [Source: maintainability]
7. **Organizational alignment** — service boundaries must map to team ownership boundaries. Teams sharing ownership of multiple services will violate database isolation under deadline pressure. Conway's Law is not optional. [Source: critical-review]

### 3.2 Service Inventory

| Service | Core Responsibilities | Data Owned | GDPR Sensitivity |
|---|---|---|---|
| Account Service | User registration, auth, profile, account balances, GDPR erasure coordination | AccountDataBean, AccountProfileDataBean | **CRITICAL** |
| Quote Service | Real-time and historical quotes, market summary, WebSocket/SSE streaming | QuoteDataBean + Redis cache + TimescaleDB | None |
| Order Service | Buy/sell order lifecycle, saga orchestration, outbox event publishing | OrderDataBean | HIGH |
| Portfolio Service | Holdings read model (CQRS projection from Order events), P&L | HoldingDataBean (derived) | HIGH |
| Market Simulation Service | Synthetic quote price simulation, benchmark orchestration | Ephemeral / stateless | None |
| Settlement Adapter Service | COBOL fixed-width file bridge, end-of-day batch export | Settlement records, reconciliation log | MEDIUM |
| Notification Service *(optional)* | Email/push on order status changes | Transient delivery state only | LOW |

**Note on Portfolio Service (Trade-off T1):** Portfolio is implemented as a **CQRS read model**. It maintains a `holdings` table updated exclusively by consuming `OrderCompleted` Kafka events from the Order Service. It exposes no write API. This means: (a) no dual-write complexity; (b) Portfolio can be rebuilt at any time from event replay; (c) there is a 50–300 ms eventual-consistency lag between order execution and portfolio display. The UI must indicate the portfolio's `last_updated_at` timestamp.

### 3.3 Service API Contracts

#### Quote Service
```
GET  /v1/quotes/{symbol}               → QuoteDTO
GET  /v1/quotes?symbols=X,Y,Z          → List<QuoteDTO>
GET  /v1/quotes/market-summary         → MarketSummaryDTO
SSE  /v1/quotes/{symbol}/stream        → text/event-stream of QuoteUpdateEvent
WS   /v1/quotes/stream?symbols=X,Y    → multiplexed WebSocket
POST /v1/quotes/_simulate (internal)   → (admin-only)
```

#### Account Service
```
POST /v1/accounts                      → AccountDTO
GET  /v1/accounts/{id}                 → AccountDTO
PUT  /v1/accounts/{id}                 → AccountDTO
POST /v1/accounts/{id}/login           → { token, refreshToken }
POST /v1/accounts/{id}/logout          → 204
DELETE /v1/accounts/{id}               → 202 + { erasureRequestId }
GET  /v1/accounts/{id}/erasure/{reqId} → ErasureStatusDTO
GET  /v1/accounts/{id}/data-export     → DataExportDTO (GDPR Art. 15)
```

#### Order Service
```
POST /v1/orders/buy                    → OrderDTO (OPEN; async completion)
POST /v1/orders/sell                   → OrderDTO (OPEN; async completion)
GET  /v1/orders/{id}                   → OrderDTO
GET  /v1/orders/{id}/saga-trace        → SagaTraceDTO (full step history)
GET  /v1/orders?accountId=X&status=Y  → List<OrderDTO>
PUT  /v1/orders/{id}/cancel            → OrderDTO (CANCELLED)
```

#### Portfolio Service
```
GET  /v1/portfolios/{accountId}           → PortfolioDTO { holdings, totalValue, lastUpdatedAt }
GET  /v1/portfolios/{accountId}/holdings  → List<HoldingDTO>
GET  /v1/portfolios/{accountId}/history   → List<TransactionSummaryDTO>
```

#### Settlement Adapter (internal only)
```
POST /v1/settlement/trigger (internal)    → BatchRunDTO
GET  /v1/settlement/status               → BatchRunDTO
GET  /v1/settlement/reconciliation/{date} → ReconciliationReportDTO
```

### 3.4 Order Processing Saga (Choreography-Orchestrated Hybrid)

The monolith's ACID buy transaction becomes an **orchestrator-based saga** owned by the Order Service. The Order Service maintains explicit saga state and drives compensating transactions deterministically. This avoids the "choreography spaghetti" failure mode where saga steps are scattered across consumer groups and no single location shows the full flow. [Source: critical-review — warns against over-distributed choreography; maintainability — saga as explicit state machine]

```
Client → Order Service: POST /v1/orders/buy (with idempotency key)
  │
  Order Service: Validate request (symbol, quantity, account balance check via sync call)
  Order Service: CREATE Order(OPEN) + create saga record in local DB (same transaction)
  Order Service: publish SagaStep("DEBIT_ACCOUNT") to Account Service via Kafka
    │
    Account Service: Debit account balance
    Account Service: publish SagaStepResult("DEBIT_ACCOUNT", SUCCESS) + { debitedAmount }
    │
  Order Service: receive SUCCESS → advance saga to step RECORD_HOLDING
  Order Service: publish SagaStep("RECORD_HOLDING") to Portfolio projection (Kafka event: OrderFilled)
    │
    Portfolio Service: Create holding record
    │
  Order Service: SET Order(COMPLETED) → publish OrderCompleted event
  Quote Service: consume OrderCompleted → update volume stats
  Settlement Adapter: consume OrderCompleted → stage for EOD batch

COMPENSATING PATH (any step failure or timeout):
  Account Service reports DEBIT_FAILED → Order Service sets Order(CANCELLED), no further steps
  Portfolio update unavailable → Order Service triggers CREDIT_ACCOUNT compensation
    → Account Service receives compensation command → credits balance → Order(CANCELLED)
```

**Critical financial-correctness note:** The balance debit and order creation in the Account Service must be idempotent (keyed on `orderId`). A duplicate `SagaStep("DEBIT_ACCOUNT")` due to a Kafka retry must not debit twice. [Source: critical-review — temporal anomalies; security — idempotency keys]

**Temporal anomaly mitigation:** Concurrent buy orders for the last available shares (e.g., two users simultaneously buying the last 10 shares) are handled via **optimistic locking** on the account balance in the Account Service. The second concurrent debit attempt fails at the DB level; the saga compensates cleanly. [Source: critical-review]

The `GET /v1/orders/{id}/saga-trace` endpoint returns the full step history for debugging partial failures without tracing across multiple service logs. [Source: maintainability]

### 3.5 KeySequenceDirect: Primary Key Migration

`KeySequenceDirect` is a global sequence table in the monolith used for synthetic primary keys across all entities. In a microservices system, this becomes either a shared single point of failure or a coordination problem.

**Resolution**: Replace all synthetic keys with **UUID v7** (time-ordered, compatible with PostgreSQL index locality) during schema migration for each extracted service. UUID generation is local to each service, eliminating the coordination requirement. Monolith-era integer IDs are preserved as a `legacy_id` column for migration reconciliation, then dropped post-decommission. [Source: critical-review]

---

## 4. Data Strategy

### 4.1 Database per Service

Each service owns its schema and database instance. No cross-service SQL joins. Integration exclusively through:
1. Synchronous REST calls for latency-critical data at request time (e.g., quote price at order placement)
2. Asynchronous Kafka events for all state propagation

| Service | Database | Rationale |
|---|---|---|
| Account | PostgreSQL (EU-West + US-East separate instances) | ACID for financial data; GDPR requires physical separation for EU |
| Quote | TimescaleDB + Redis Cluster | Time-series historical quotes; sub-millisecond reads via Redis |
| Order | PostgreSQL | ACID, audit trail, outbox pattern |
| Portfolio | PostgreSQL (CQRS projection) | Read-only projection; can be rebuilt from Order events |
| Market Simulation | Ephemeral / PostgreSQL (dev only) | Low criticality; benchmark-only |
| Settlement Adapter | PostgreSQL (settlement records) | Reconciliation log; idempotency tracking |

### 4.2 Data Migration: Three-Phase Decoupling

Schema extraction cannot happen in a single step. The migration uses three phases per service:

**Phase A — Strangler with shared schema (service co-exists with monolith)**
- New service and monolith share the physical database but operate on disjoint table namespaces
- New service adds its own schema (e.g., `quote_svc.*`) alongside legacy `trade.*`
- Monolith retains write authority

**Phase B — Dual writes with reconciliation**
- New service writes to its own schema; application-level or CDC-based sync writes to legacy tables
- Consistency checker job runs every 15 minutes; alerts on divergence; **reconciliation is a first-class monitoring concern, not an afterthought** [Source: critical-review]
- Monolith reads from legacy; new service reads from its own schema

**Phase C — Cutover and legacy table deprecation**
- New service receives 100% write authority
- Legacy tables renamed `_deprecated_*`, kept read-only for 2 sprint cycles, then dropped after final reconciliation

**Backward-compatible migrations**: All schema changes use **Liquibase** with backward-compatible scripts: new columns are nullable with defaults; constraints added in subsequent releases; no `ALTER TABLE ADD CONSTRAINT` on hot tables without online migration (pg_repack). This ensures N and N-1 versions can run simultaneously during rolling updates. [Source: maintainability]

### 4.3 Event Schema Registry

All Kafka events use **Avro schemas** registered in a Confluent-compatible Schema Registry. Evolution follows backward-compatibility rules (new optional fields only). **Schema Registry compatibility checks block merges that introduce breaking schema changes** — this is enforced in CI, not just documented. [Source: maintainability]

Shared event schema JARs are published to an internal Maven registry and imported by consumers. No schema duplication across service repositories. [Source: maintainability]

### 4.4 Outbox Pattern for Reliable Event Publishing

The Order Service (and Account Service for erasure events) uses the **Transactional Outbox Pattern**:
1. State transition written to the primary table + `*_outbox` table in the same local transaction (atomic)
2. Kafka Connect (Debezium) tails the outbox table and publishes to Kafka
3. Outbox records deleted after confirmed Kafka delivery

This eliminates the dual-write problem between the database and the event bus without distributed transactions. [Source: maintainability, performance]

### 4.5 Data Classification Manifest

Each service maintains a `data-classification.yaml` file documenting which fields contain PII, the legal basis for retention, and the maximum retention period. This manifest is reviewed as part of the PR checklist for any schema change.

```yaml
# example: account-service/data-classification.yaml
fields:
  - name: email
    classification: PII
    legal_basis: Contract (Art. 6(1)(b))
    retention_days: null  # retained while account active
    erasure_action: DELETE
  - name: account_id
    classification: Pseudonym
    legal_basis: Legitimate interest
    retention_days: 2555  # 7 years (MiFID II)
    erasure_action: RETAIN_AS_PSEUDONYM
  - name: full_name
    classification: PII
    legal_basis: Contract
    retention_days: null
    erasure_action: DELETE
```

This manifest, combined with a lineage tool (e.g., Marquez or a custom script), produces an automated data lineage report auditable by the DPO without reading service source code. [Source: maintainability]

### 4.6 GDPR Erasure vs. Financial Retention (Trade-off T2 Resolution)

**The conflict**: GDPR Article 17(1) grants the right to erasure. MiFID II requires financial records to be retained for 5–7 years. These are directly in conflict for order and holding records.

**Resolution** (must be validated with legal counsel before implementation):
- **Non-financial PII** (account profile, contact data, authentication credentials): **full deletion** on erasure request
- **Financial records** (orders, holdings): **pseudonymization** — PII fields replaced with a pseudonym token; the transaction record itself is retained per MiFID II obligation (Article 17(3)(b))
- **Pseudonym token mapping table**: stored in an HSM-backed key store, accessible only to the Data Erasure Orchestrator service. Compromise of this table re-identifies users. [Source: security]
- **Backup crypto-shredding**: All backups for EU accounts are encrypted with per-account envelope keys stored in KMS. On erasure, the KMS key for that account is destroyed, rendering historical Kafka events and DB backups permanently unreadable without requiring physical deletion. [Source: performance, critical-review]
- **Kafka PII topics**: Retention set to 90 days maximum. PII fields in Kafka messages are encrypted with per-account envelope keys (field-level encryption), not stored in plaintext. [Source: security]

**Erasure SLA monitoring**: A Prometheus metric `gdpr_erasure_pending_seconds` tracks open erasure requests. Alert fires if any request exceeds 25 days (5-day buffer before the 30-day GDPR deadline). [Source: maintainability]

### 4.7 Regional Data Partitioning

EU user data (accounts, orders, portfolios) must reside exclusively in the EU-West Kubernetes cluster. Enforcement layers:
- **Application layer**: Account Service routes EU accounts to EU-West PostgreSQL based on `region` JWT claim
- **Database layer**: Row-level security policy prevents EU records from being visible to non-EU service accounts
- **Network layer**: Istio `AuthorizationPolicy` blocks cross-region calls involving EU PII endpoints
- **Integration test**: CI includes a test asserting that an EU account creation request is routed to the EU-region service and that EU data does not appear in US-East or APAC databases

---

## 5. Deployment Architecture

### 5.1 Kubernetes Cluster Topology

Three regional clusters, each with an independent Istio mesh and cross-cluster federation for non-PII traffic:

```
US-East Cluster          EU-West Cluster          APAC Cluster
├── All services         ├── All services          ├── All services
├── US user data         ├── EU user data (GDPR)   ├── APAC user data
├── Quote cache (US)     ├── Quote cache (EU)      ├── Quote cache (APAC)
└── Settlement Adapter   └── (no settlement)       └── (no settlement)
```

Quote data (non-PII) replicates freely across regions via Kafka MirrorMaker 2. EU user PII does not replicate cross-region under any circumstances.

### 5.2 Namespace Layout (per cluster)

```
Namespace: daytrader-prod
  account-service, quote-service, order-service, portfolio-service, market-simulation

Namespace: daytrader-infra
  kafka (Strimzi operator, 3 brokers), redis-cluster (3 shards)
  postgres-account, postgres-quote, postgres-order, postgres-portfolio (CloudNativePG)

Namespace: daytrader-legacy   ← exists only during migration transition
  daytrader-monolith (Liberty EAR)

Namespace: daytrader-settlement
  settlement-adapter (Kubernetes CronJob)

Namespace: istio-system
  Istio control plane
```

### 5.3 Istio Configuration

**mTLS**: `PeerAuthentication` set to `STRICT` across all namespaces. No plaintext inter-service communication.

**Deny-by-default authorization**: All namespaces bootstrapped with a catch-all deny `AuthorizationPolicy`. Explicit allow rules are added per required communication path. This is ADR-004 (see §16). Enforced via OPA Gatekeeper policy so drift is detected in CI. [Source: security]

**Circuit Breakers** (`DestinationRule`):
```yaml
# Order Service example
trafficPolicy:
  outlierDetection:
    consecutiveGatewayErrors: 5
    interval: 10s
    baseEjectionTime: 30s
    maxEjectionPercent: 50
  connectionPool:
    http:
      http2MaxRequests: 1000
      pendingRequests: 100
```

**Important limitation of Istio circuit breakers**: These protect against *failing* downstream services. A *slow* Account Service under load will not trip the circuit breaker but will increase Order Service latency. True resilience requires application-level timeout-based saga cancellation — infrastructure-level circuit breakers are necessary but insufficient. [Source: critical-review]

**Distributed Tracing**: Envoy sidecars emit OTLP spans to a regional OpenTelemetry Collector. W3C TraceContext headers propagated via Kafka message headers and all HTTP calls. Services must explicitly forward these headers — this is not automatic and requires instrumentation effort. [Source: critical-review]

**Istio ambient mode for Quote Service**: At high RPS (>800/pod), Envoy sidecar CPU overhead becomes significant (~0.5 CPU cores at 1000 RPS). Quote Service should use Istio ambient mode (available in Istio 1.22+) to reduce sidecar overhead by ~30%. [Source: performance]

### 5.4 Health Checks

Every service exposes:
- `/health/live` — liveness: JVM alive, no unrecoverable internal state. **Never fails due to downstream service unavailability.**
- `/health/ready` — readiness: DB connection pool warm, Kafka consumer lag below threshold
- `/health/startup` — startup: initial schema migration complete

**Custom health indicators required**: Standard HTTP health checks do not capture Kafka consumer lag, event replay completeness, or saga state consistency. Each service must implement custom readiness indicators that reflect its actual operational state, not just "HTTP server is running." [Source: critical-review]

### 5.5 Resource Sizing (Initial — see §11 for HPA details)

| Service | Replicas | CPU Request | CPU Limit | Memory Request | Memory Limit |
|---|---|---|---|---|---|
| account-service | 2 | 250m | 1000m | 256Mi | 512Mi |
| quote-service | 3 | 500m | 2000m | 512Mi | 1Gi |
| order-service | 3 | 500m | 2000m | 512Mi | 1Gi |
| portfolio-service | 2 | 250m | 1000m | 256Mi | 512Mi |
| market-simulation | 1 | 250m | 500m | 256Mi | 512Mi |
| settlement-adapter | 1 | 100m | 250m | 128Mi | 256Mi |
| Kafka broker (×3) | 3 | 1000m | 4000m | 4Gi | 8Gi |
| Redis shard (×3) | 3 | 250m | 1000m | 1Gi | 2Gi |
| PostgreSQL (×4) | 4 | 500m | 2000m | 1Gi | 4Gi |

---

## 6. Strangler Fig Migration Approach

### 6.1 Compatibility Shim Pattern

During the transition period, `TradeAction` in the monolith is refactored to include a **compatibility shim** for each extracted domain. When the feature flag for a domain is enabled, `TradeAction` delegates to the microservice via an auto-generated HTTP client (from the service's OpenAPI spec) rather than executing local EJB logic. [Source: maintainability]

```java
// In monolith TradeAction (example)
public QuoteDTO getQuote(String symbol) {
    if (featureFlags.isEnabled("USE_QUOTE_SERVICE")) {
        return quoteServiceClient.getQuote(symbol);   // generated from OpenAPI spec
    }
    return legacyGetQuote(symbol);   // original EJB logic
}
```

Key properties of this shim:
- One shim class per domain (bounded, visible)
- All shim calls go through one interface; no scattered delegation
- The shim implements the same Pact contracts as the real service (tested in CI)
- The shim is the only place the monolith "knows" about microservice URLs

**Operational cost of the transition period**: Running both monolith and microservices simultaneously doubles operational complexity for 12–18+ months. Every production incident requires debugging across two systems. Operations teams must understand both architectures. Budget explicitly for this overhead. [Source: critical-review]

### 6.2 Traffic Routing via Istio VirtualService

```yaml
# Phase B: 10% canary to new Quote Service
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
      weight: 10
    - destination:
        host: daytrader-monolith
      weight: 90
  - route:
    - destination:
        host: daytrader-monolith
      weight: 100
```

Traffic shift progression: 0% (shadow) → 5% (canary) → 25% → 50% → 100%

**Rollback**: Single `kubectl patch virtualservice` targeting 100% monolith. Target rollback time: <60 seconds.

**Gate criteria for each step up**: error rate < 0.1% AND p99 latency ≤ monolith p99 + 20% AND zero data divergence in shadow comparison.

### 6.3 Shadow Mode and Dual-Write Comparator

Before any live traffic routing, the new service runs in **shadow mode**: receives mirrored traffic but responses are discarded. This validates behavior without user impact.

**Shadow comparator complexity warning**: Comparing monolith and microservice responses in real-time requires matching every request, comparing responses with tolerance for timing differences (prices change between calls), handling edge cases (orders completing on one but not the other), and alerting without alert fatigue. This is a significant engineering investment — not a weekend task. Reference Netflix's Diffy tool as a starting point; expect 2–3 weeks of calibration before the comparator produces actionable signal. [Source: critical-review]

### 6.4 Write-Path Cutover Safety

**The write cutover for financial services cannot be safely made gradual.** During Phase 4 (Order Service), there is no safe intermediate state where both the monolith and Order Service write orders simultaneously without reconciliation guarantees. A liberty EJB retry after the cutover timestamp creates orphan records.

**Safe cutover procedure for Order Service**:
1. Schedule a low-traffic maintenance window (e.g., Sunday 02:00–04:00 UTC)
2. Drain in-flight orders: wait until zero orders in `OPEN` or `PROCESSING` state
3. Flip feature flag atomically: `USE_ORDER_SERVICE=true`
4. Verify first 100 orders through new service against expected behavior
5. Automated rollback trigger: if error rate > 0.5% in first 5 minutes, auto-revert flag

For quote and account services (less write-critical), gradual cutover without a maintenance window is acceptable. [Source: critical-review]

### 6.5 Feature Flag Strategy

Flags control per-domain routing independently:
```
USE_QUOTE_SERVICE=true     # route quote traffic to new service
USE_ACCOUNT_SERVICE=true
USE_ORDER_SERVICE=false    # not yet migrated
ORDER_DUAL_WRITE=true      # write to both DBs simultaneously (Phase B)
```

**Combinatorial testing caution**: With N services each having a flag, you have 2^N system configurations. In practice, only the all-monolith and all-microservices configurations are fully tested. Intermediate states should be time-limited. Do not let a domain linger in a half-migrated state for more than one migration phase. [Source: critical-review]

---

## 7. Real-Time Streaming Architecture

### 7.1 Quote Update Pipeline

```
Market Simulation Service (US-East)
  └─► Kafka topic: market.quotes (US-East, partitioned by symbol)
        ├─► Quote Service (US-East) → Redis Pub/Sub → WebSocket pods → clients
        ├─► Kafka MirrorMaker 2 ──► market.quotes (EU-West)
        │     └─► Quote Service (EU-West) → Redis Pub/Sub → WebSocket pods → clients
        └─► Kafka MirrorMaker 2 ──► market.quotes (APAC)
              └─► Quote Service (APAC) → Redis Pub/Sub → WebSocket pods → clients
```

### 7.2 Latency Budget (Intra-Region Target: <100 ms P99)

The 100 ms SLA applies **within a region only**. Cross-region replication (US-East → EU-West) adds 60–100 ms of WAN latency, making sub-100 ms cross-region delivery technically impossible over standard internet. This must be communicated to stakeholders as an architectural constraint, not a delivery failure. [Source: critical-review]

| Segment | Budget (P99) | Notes |
|---|---|---|
| Market Sim → Kafka broker (produce) | 5 ms | `acks=1`, `linger.ms=0` |
| Kafka consumer poll interval | 10 ms | `fetch.min.bytes=1`, `fetch.max.wait.ms=10` |
| Quote Service processing + Redis write | 5 ms | Hot path, in-memory cache |
| Redis Pub/Sub to WebSocket pods | 1 ms | Intra-cluster |
| WebSocket push to client | 10 ms | Envoy proxy + kernel |
| **Total intra-region P99** | **~31 ms** | Well within 100 ms budget |
| Cross-region (US-East → EU-West) | +60–100 ms | WAN; outside the SLA |

**Kafka is not real-time by default.** Default `batch.size` and `linger.ms` settings add 10–50 ms of latency. The above budget requires explicit tuning: `linger.ms=0`, `fetch.min.bytes=1`, dedicated high-priority partitions for market data. Never present median latency as the SLA target; measure P99 under peak load. [Source: critical-review, performance]

### 7.3 WebSocket Fan-Out at Scale

**The hidden bottleneck**: With 15,000 concurrent WebSocket clients and 100 quote updates/second across 100 active symbols, each Quote Service pod performs up to 500,000 WebSocket write operations/second. At ~1 µs per async write, this consumes ~0.5 CPU cores — manageable but requires careful tuning. [Source: performance]

**Architecture**: WebSocket/SSE connections are handled by **dedicated WebSocket pods** (separate Deployment from the REST API pods). This prevents WebSocket connections from consuming HTTP thread pool resources. Redis Pub/Sub provides multi-pod fan-out: the Kafka consumer (one pod) writes to Redis; all WebSocket pods subscribe to the Redis channel and push to their open connections.

**Mitigations for WebSocket fan-out load** [Source: performance]:
1. **Subscription filtering**: push only symbols the client has subscribed to (reduces fan-out by ~10×)
2. **Update coalescing**: batch pushes every 50 ms (20 Hz) rather than per-Kafka-message; slight latency increase but significant CPU reduction
3. **Backpressure**: if a client WebSocket buffer fills, drop updates and send a "snapshot requested" signal instead of blocking the writer

**Connection capacity**: 3 WebSocket pods × 5,000 connections/pod = 15,000 concurrent streaming clients per region. Scale WebSocket pods independently from REST API pods.

### 7.4 SSE and WebSocket Endpoints

- `GET /v1/quotes/{symbol}/stream` (SSE) — REST-friendly clients
- `WS /v1/quotes/stream?symbols=IBM,AAPL` — multiplexed WebSocket

Istio `VirtualService` `idleTimeout: 0s` prevents proxy from closing long-lived SSE/WebSocket connections.

---

## 8. GDPR Compliance Strategy

### 8.1 Data Residency Enforcement

**Gate 0 prerequisite**: Before any service extraction begins, conduct a complete audit of EU PII location in the monolith's current database. If EU user data currently resides outside the EU (common for existing single-region deployments), execute a **data residency migration as a standalone project before Phase 1**. This is a legal requirement under GDPR Article 44–49, not an optional optimization. [Source: critical-review]

Enforcement layers:
- Account Service `eu_resident` flag set at registration from JWT claim + explicit user declaration
- EU accounts stored only in EU-West PostgreSQL (application routing + DB row-level security)
- Kubernetes `NodeAffinity` enforces EU-West pod placement for EU-scoped deployments
- Integration test in CI: EU account creation asserts data is only visible in EU-West DB

### 8.2 Right to Erasure Orchestration

The Account Service acts as the GDPR Data Erasure Coordinator. `DELETE /v1/accounts/{id}` initiates the following saga:

```
Account Service:
  1. Validate erasure eligibility (legal holds, pending orders)
  2. Pseudonymize profile PII fields → replace with pseudonym token
  3. Publish UserErasureRequested event to Kafka (contains: { accountId, pseudonymToken, requestId })
  4. Return 202 Accepted + { erasureRequestId }

Each PII-holding service subscribes to UserErasureRequested:
  Order Service:     pseudonymize PII fields in order records (retain for MiFID II)
  Portfolio Service: delete holdings (not subject to financial retention)
  Notification Svc:  purge all delivery records
  Each publishes:    UserErasureConfirmed or UserErasureFailed

Account Service tracks confirmations; emits completion event when all confirmed.
Erasure completion record written to WORM-compatible log store (without PII).
Immutable Kafka audit tombstone on user-keyed compacted topics.
```

**Erasure is saga-orchestrated** with compensating transactions if any service fails. The erasure saga coordinator retries failed steps with exponential backoff up to 25 days; at 25 days, an alert fires to the DPO. [Source: security]

**Backup erasure**: Per §4.6, backups use per-account KMS envelope keys. Key destruction on erasure renders all historical data for that user cryptographically inaccessible without physical deletion of backups. [Source: critical-review, security]

**Settlement Adapter note**: Settlement files transmitted to the COBOL system cannot be recalled. The GDPR erasure obligation for DayTrader covers its own data stores; the data in the COBOL system is a **cross-system GDPR obligation** that must be addressed in a separate agreement with the COBOL system operator. Document this in your Records of Processing Activities (ROPA). [Source: critical-review]

### 8.3 Right to Access (Article 15)

`GET /v1/accounts/{id}/data-export` assembles: account profile, order history (pseudonymized if erased), holdings from Portfolio Service, and metadata about data processing. Response assembled asynchronously for large histories; client polls status endpoint. SLO: complete within 30 seconds for typical accounts.

---

## 9. COBOL Settlement Integration

### 9.1 Architecture

The COBOL settlement system is treated as an **immutable external system**. The Settlement Adapter Service is an anti-corruption layer:

```
Order Service
  └─► Kafka topic: orders.completed
        └─► Settlement Adapter (Kubernetes CronJob: 16:45 UTC on trading days)
              ├─► Aggregate completed orders since last run
              ├─► Generate fixed-width file per settlement-format.yaml
              ├─► Write to SFTP endpoint (host-key pinning; see §10.2.4)
              ├─► Write sentinel .done file (COBOL polls for this)
              └─► Poll for COBOL result file (timeout: 4h)
                    └─► Parse confirmations → publish SettlementCompleted/Failed events
                          └─► Order Service updates status
```

### 9.2 COBOL Reverse Engineering (Phase 0 Critical Path)

**The most underestimated risk in COBOL integration**: Fixed-width COBOL copybooks are frequently undocumented, use vendor-specific packed decimal (COMP-3) encoding, EBCDIC character sets, and may have undocumented control records. The copybook discovery exercise typically takes 4–8 weeks and always surfaces surprises.

**Phase 0 action (non-negotiable)**: Assign at least one engineer to COBOL copybook reverse engineering from Day 1. Treat it as a discovery project with its own timeline, not an implementation task in Phase 3. Run the Settlement Adapter file output against the staging COBOL system as early as possible to validate the format interpretation. [Source: critical-review]

### 9.3 settlement-format.yaml

The fixed-width field mapping is externalized to a declarative YAML manifest — not hardcoded in Java. A format change requires updating the YAML and its integration tests, not modifying service code. This makes the adapter maintainable by operations staff without Java knowledge. [Source: maintainability]

```yaml
# settlement-format.yaml
record_length: 80
record_type: "TR"
fields:
  - name: record_type
    start: 1
    length: 2
    type: ALPHA
  - name: account_id
    start: 3
    length: 12
    type: NUMERIC_ZEROPAD
  - name: symbol
    start: 15
    length: 8
    type: ALPHA_SPACE_PAD
  - name: quantity
    start: 23
    length: 10
    type: NUMERIC
    implied_decimals: 2
  - name: price
    start: 33
    length: 12
    type: NUMERIC
    implied_decimals: 4
  - name: trade_date
    start: 45
    length: 8
    type: YYYYMMDD
  - name: settlement_date
    start: 53
    length: 8
    type: YYYYMMDD
  - name: order_type
    start: 61
    length: 1
    type: ALPHA   # B=Buy, S=Sell
  - name: trade_id
    start: 62
    length: 10
    type: ALPHANUM  # idempotency key
  - name: filler
    start: 72
    length: 9
    type: SPACES
```

### 9.4 Idempotency and Double-Settlement Prevention

Each settlement file carries a UUID batch ID. Duplicate file delivery is rejected via a `processed_batches` idempotency table. Every record carries a `trade_id` (UUID-derived, 10-char) that the COBOL system uses for deduplication. The Settlement Adapter verifies that the result file's confirmed record count matches submitted orders before emitting `SettlementCompleted` events.

**Critical**: During the monolith-to-microservice transition in Phase 3, **both** the monolith EOD process and the Settlement Adapter must not generate files for the same orders. Implement an exclusive lock flag (`SETTLEMENT_OWNER=MONOLITH|ADAPTER`) that is flipped atomically at EOD cutover. The pre-cutover validation checklist must include confirmation that only one settlement process ran for the day. [Source: critical-review]

### 9.5 Break-Glass Runbook

**Every settlement-adjacent system needs a break-glass runbook.** If the Settlement Adapter pod fails at 16:40, there must be a documented manual procedure to generate the settlement file from a direct SQL query against the Order Service database.

The runbook must be:
- Written, tested, and in the operations wiki before the Settlement Adapter goes to production
- Executable in under 30 minutes by any on-call engineer
- Re-validated quarterly

[Source: critical-review]

### 9.6 Failure Handling

- Result file not produced within 4 hours: alert + dead-letter pending settlement commands; human intervention via runbook
- Partial failures (some records FAILED): Order Service saga compensation credits account balance; Portfolio Service removes the corresponding holding
- Daily end-of-day reconciliation: submitted orders vs. settlement confirmations vs. Portfolio Service holdings must all agree. Any discrepancy generates a PagerDuty P1 alert.

---

## 10. Security Architecture

### 10.1 Attack Surface Inventory

| Surface | Exposed To | Risk Level |
|---|---|---|
| API Gateway (external ingress) | Internet | CRITICAL |
| Inter-service REST (internal mesh) | Compromised pod / lateral movement | HIGH |
| Kafka brokers | Internal services | HIGH |
| PostgreSQL instances | Internal services | HIGH |
| SFTP / COBOL file exchange | COBOL host | HIGH |
| WebSocket connections (Quote streaming) | Internet clients | MEDIUM |
| Kubernetes API server | Cluster operators | CRITICAL |
| Redis caches | Internal services | MEDIUM |
| OpenTelemetry Collector | Internal mesh | MEDIUM |
| CI/CD pipeline | Developer machines + registry | HIGH |

### 10.2 Confidentiality

#### 10.2.1 Data in Transit
- mTLS mandatory (`PeerAuthentication: STRICT`) across all Istio-meshed services
- TLS 1.3 minimum on all external-facing ingresses; AEAD ciphers only
- WebSocket: `wss://` only; TLS enforced at Istio sidecar
- SFTP over SSH with host-key pinning for COBOL file exchange (SFTP preferred over shared NFS: SFTP provides authentication, transport encryption, and access logging; NFS provides none of these) [Source: security]

#### 10.2.2 Data at Rest
- PostgreSQL: encryption via cloud provider KMS or LUKS
- Redis: TLS + AUTH; per-key encryption for session tokens
- Kafka: broker-level encryption at rest; topic-level ACLs; per-account envelope key encryption for PII fields (field-level encryption) [Source: security]

#### 10.2.3 Sensitive Data Flags

> **FLAG — PII in Kafka payloads**: Order events may contain `accountId`, symbol, quantity, and price. A compromised Kafka consumer exposes all historical topic data. **Mitigation**: Apply field-level encryption (FLE) on PII fields using per-account envelope keys managed via HashiCorp Vault. Alternatively, emit only `orderId`; consumers query Order Service for full details. [Source: security]

> **FLAG — Log scrubbing**: OTel traces and application logs must not capture PII. **Mitigation**: Structured logging with a deny-list filter for PII field names applied at the OTel SDK layer before export. Enforce via CI linting rule. [Source: security]

> **FLAG — Redis access**: A misconfigured Redis ACL allows any pod to read/write quote data, enabling market manipulation. **Mitigation**: `NetworkPolicy` restricts Redis access to Quote Service pods only. [Source: security]

### 10.3 Integrity

- Order Service enforces **idempotency keys** on all buy/sell endpoints; duplicates within 24 hours return the original response
- **Optimistic locking** (DB version column) prevents race conditions on account balance deductions
- Order state machine enforced in code + DB check constraints: only valid transitions allowed

> **FLAG — COBOL file tampering**: Fixed-width files on SFTP are high-integrity-risk. **Mitigation**: (1) Sign files with HMAC-SHA256 using a shared secret. (2) SFTP directory permissions: write-only for adapter, read-only for COBOL host. (3) Immutable file naming: `settlement-{batchId}-{timestamp}.dat`. [Source: security]

> **FLAG — Kafka message injection**: Without producer authentication, any pod could publish fabricated `OrderCompleted` events. **Mitigation**: Kafka ACLs with SASL/SCRAM or mTLS; only Order Service's service account is authorized to produce to `orders.completed`. Schema Registry with Avro blocks malformed events. [Source: security]

> **FLAG — Mass assignment / over-posting**: ORM entities used directly as REST DTOs allow attackers to persist arbitrary fields. **Mitigation**: Separate DTO and entity classes; never expose JPA entities as REST request/response objects. [Source: security]

### 10.4 Authentication

#### 10.4.1 External Authentication
- OAuth 2.0 + OIDC via Keycloak or Auth0
- JWTs: 15-minute expiry, refresh tokens 24 hours (rotated on use)
- JWT claims: `sub` (accountId), `region`, `roles`, `jti` (for revocation)
- API Gateway validates JWT signatures; downstream services trust gateway-injected headers

> **FLAG — JWT header spoofing**: Downstream services accepting `X-User-*` headers without verifying origin are vulnerable to spoofing by a compromised internal pod. **Mitigation**: Istio `RequestAuthentication` on each service namespace requires forwarded JWTs to be valid. [Source: security]

#### 10.4.2 Service-to-Service Authentication
- Istio mTLS with SPIFFE/SPIRE identities (X.509 SVIDs)
- `AuthorizationPolicy` restricts which services can call which endpoints

> **FLAG — Overly permissive AuthorizationPolicy**: Default Istio without explicit policies is ALLOW ALL. **Mitigation**: Deny-by-default posture (ADR-004); catch-all deny applied at bootstrap; OPA Gatekeeper enforces this in CI. [Source: security]

#### 10.4.3 Secrets Management
- No secrets in environment variables or ConfigMaps
- All secrets via Vault Agent sidecar or External Secrets Operator from cloud KMS
- SFTP credentials in Vault; rotated on 90-day schedule [Source: security]
- Kubernetes Secrets encryption at rest enabled (KMS plugin)

### 10.5 Accountability (Audit Trail)

- Every state-changing operation emits a structured audit event to Kafka topic `audit.trail` (retention: infinite, compaction disabled)
- Audit events: `timestamp`, `actorId`, `actorType`, `action`, `resourceType`, `resourceId`, `correlationId`, `sourceIP`
- Audit topic consumed by an Audit Service writing to an immutable append-only store (QLDB, S3 Object Lock, or PostgreSQL with row-level security blocking UPDATE/DELETE by application roles)
- Access logs retained 90 days hot, 7 years cold (financial regulation requirement)

> **FLAG — Correlation ID propagation**: Without mandatory correlation ID propagation, tracing a user action across distributed logs is forensically impossible. **Mitigation**: API Gateway generates `X-Correlation-ID` per request; all services embed it in logs and Kafka message headers. Enforced via OTel span context (W3C TraceContext). [Source: security]

### 10.6 Supply Chain Security [Source: security]

- Container images built from Distroless or UBI-minimal base images
- All images scanned with Trivy in CI; critical/high CVEs block deployment
- Images signed with Sigstore/Cosign; Kyverno admission controller rejects unsigned images

### 10.7 OWASP API Top 10 Mitigations [Source: security]

| OWASP Risk | DayTrader Manifestation | Mitigation |
|---|---|---|
| Broken Object Level Authorization | User A reads User B's orders via `/orders/{id}` | Order Service enforces `accountId == JWT.sub` on every request |
| Broken Authentication | Stolen JWT, session fixation | Short-lived JWTs, revocation list, mTLS for service identity |
| Broken Object Property Level Authorization | Over-posting to Account Service | Separate DTO/entity classes; explicit field allowlists |
| Unrestricted Resource Consumption | Quote WebSocket flood | Per-user connection limits; rate limiting at gateway |
| Broken Function Level Authorization | Non-admin calling Market Sim trigger | Role-based `AuthorizationPolicy` at gateway + service level |
| Unrestricted Access to Sensitive Flows | Spoofing `OrderCompleted` events | Kafka producer ACLs; Schema Registry schema enforcement |
| Server-Side Request Forgery | Crafted callback URLs in notifications | Notification Service URL allowlist |
| Security Misconfiguration | Default Istio ALLOW_ALL, open Redis | Deny-by-default policies; hardened baseline NetworkPolicy |
| Improper Inventory Management | Undocumented internal endpoints | OpenAPI catalog; ingress rules whitelist explicit paths only |
| Unsafe API Consumption | Trusting COBOL result files without validation | Checksum + record count validation before processing |

---

## 11. Performance, Capacity, and Bottleneck Analysis

### 11.1 Request Latency Targets (SLOs)

| Endpoint | P50 | P95 | P99 | P99.9 |
|---|---|---|---|---|
| `GET /quotes/{symbol}` (cache hit) | 2 ms | 5 ms | 10 ms | 25 ms |
| `GET /quotes/{symbol}` (cache miss) | 15 ms | 30 ms | 50 ms | 100 ms |
| Quote WebSocket push latency (intra-region) | 5 ms | 20 ms | 80 ms | 100 ms |
| `POST /accounts/login` | 15 ms | 30 ms | 50 ms | 150 ms |
| `GET /portfolios/{id}` | 10 ms | 30 ms | 80 ms | 200 ms |
| `POST /orders/buy` (accepted, async) | 20 ms | 50 ms | 100 ms | 250 ms |
| Order event → portfolio update (eventual) | 50 ms | 100 ms | 300 ms | 1000 ms |

### 11.2 Identified Bottlenecks (Ranked by Impact) [Source: performance]

#### BN-1: PostgreSQL Connection Exhaustion (CRITICAL — Phase 3 Blocker)

**Description**: PostgreSQL defaults to `max_connections=200`. At peak, Order Service at 9 pods × 20 connections/pod = 180 connections — already at 90% capacity before any emergency pod scale-out.

**Impact**: At 10+ pods, connection attempts are rejected. Cascading timeouts affect all services sharing the DB instance.

**Mitigation**:
1. Deploy **PgBouncer** in transaction mode before Phase 3 (mandatory; this is a hard gate)
2. PgBouncer multiplexes 1000+ application connections onto 20 server connections; adds ~0.5 ms per query
3. Set `max_connections=500` on PostgreSQL (requires restart; schedule in Phase 0)
4. Tune HikariCP: `maximumPoolSize=10` per pod with PgBouncer; accept slightly higher query wait time

**Scalability ceiling without mitigation**: ~9 pods per service
**Scalability ceiling with PgBouncer**: effectively unlimited

#### BN-2: Quote WebSocket Fan-out at Market Open (HIGH)

**Description**: 15,000 WebSocket clients × 100 active symbols × 20 updates/second (with coalescing) = 1M pushes/pod/second. Requires ~5 CPU cores per WebSocket pod at full capacity.

**Mitigation**: Subscription filtering (10× reduction) + 50 ms coalescing + backpressure on buffer fill. Expected sustainable capacity after mitigations: ~15,000 clients per pod. Without mitigations: ~3,000 clients per pod.

#### BN-3: Envoy Sidecar CPU Overhead at High RPS (MEDIUM)

**Description**: Envoy sidecar consumes ~0.5 CPU cores at 1,000 RPS/pod. At 3 pods × 3 high-traffic services = 4.5 CPU cores cluster-wide of sidecar overhead at peak.

**Mitigation**: Istio ambient mode for Quote Service (ADR-005); disable mTLS for intra-namespace calls where all pods are in the same trust domain.

#### BN-4: Argon2 Login CPU Saturation at Market Open (LOW–MEDIUM)

**Description**: Argon2id at `m=65536, t=2, p=1` requires ~80 ms of CPU per login. At 100 simultaneous logins and 1 CPU core per pod, login queue depth becomes 8 seconds — catastrophically over the 50 ms SLO.

**Mitigation** [Source: performance]:
1. Rate-limit `/accounts/login` to 10 RPS per pod with `Retry-After` headers
2. Cache JWT: after login, cache JWT for 15 minutes so within-session re-validation skips re-hashing
3. Pre-scale Account Service pods before market open using a Kubernetes CronJob + KEDA
4. Reduce Argon2 parameters in benchmark/test environments only

#### BN-5: Kafka MirrorMaker 2 Cross-Region Lag (MEDIUM)

**Description**: US-East → EU-West replication via MirrorMaker 2 introduces ~60–100 ms of WAN latency. Intra-region SLO (100 ms) is met; but EU-West cache refresh is delayed by WAN transit time.

**Mitigation**: Monitor `kafka_mirrormaker_replication_latency_ms` per region; alert at 70 ms. If WAN quality is consistently poor, deploy a secondary Market Simulation instance in EU-West (quotes diverge slightly — acceptable for benchmark purposes).

### 11.3 Capacity Planning per Service [Source: performance]

Based on DayTrader's TradeScenario mix at 500 RPS nominal system throughput:

| Service | Nominal RPS | Peak RPS (3×) | Pods (nominal) | Pods (peak) | HPA Trigger |
|---|---|---|---|---|---|
| Quote Service | 200 | 600 | 3 | 9 | CPU > 60% OR RPS > 600 |
| Order Service | 190 | 570 | 3 | 9 | Kafka consumer lag > 100 |
| Account Service | 35 | 105 | 2 | 4 | CPU > 70% |
| Portfolio Service | 70 | 210 | 2 | 6 | CPU > 60% |

**HPA for Quote Service** (CPU-based):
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
      stabilizationWindowSeconds: 30    # fast scale-up for trading spikes
    scaleDown:
      stabilizationWindowSeconds: 300   # slow scale-down to avoid flapping
```

**KEDA for Order Service** (Kafka-lag-based — leading indicator of load) [Source: performance]:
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

### 11.4 Required Benchmark Suite (B1–B8) [Source: performance]

These benchmarks must be established in Phase 0 as regression baselines. Without them, no phase gate can be validated.

| Benchmark | Tool | Duration | Key Metrics |
|---|---|---|---|
| **B1**: DayTrader TradeScenario (nominal, 50 users) | DayTrader built-in | 30 min | TPS, p50/p95/p99 per operation, error rate |
| **B2**: DayTrader TradeScenario (stress, 200 users) | DayTrader built-in | 10 min | Same at 4× load |
| **B3**: Quote read throughput | k6 (read-only scenario) | 10 min | Max RPS before p99 > 50 ms |
| **B4**: Order write throughput | k6 (buy/sell mix) | 10 min | Max TPS before error rate > 0.1% |
| **B5**: Login burst (0→100 logins in 5 s) | k6 | 5 min | p99 login latency, CPU spike |
| **B6**: WebSocket connection scale | Custom WS load client | 15 min | Max connections before message delivery drops |
| **B7**: DB connection pool saturation | pgbench + app concurrent | 5 min | Connection wait time, connection refused rate |
| **B8**: Settlement file round-trip | Scripted test | 1 run | Order placed → file written → COBOL confirmation |

**Benchmark automation**: B1, B3, B4 run in CI on every merge to `main` at reduced scale. Results committed to `benchmarks/` with timestamp and git SHA. Automated regression: >10% p99 increase triggers build failure. [Source: performance]

**Measurement gaps in the existing DayTrader benchmark** that must be filled before migration:
- **P99/P99.9 tail latency**: DayTrader reports average + max only. Use Gatling with HDR histogram reporting.
- **Memory leak detection**: Run a 4-hour soak test; monitor JVM heap growth.
- **DB failover behavior**: Kill Postgres primary during active benchmark; measure reconnection time.
- **WebSocket reconnection during pod restart**: k6 WebSocket test + `kubectl rollout restart` during test run.
- **Kafka consumer lag under sustained load**: 30-minute order-heavy load test; measure Portfolio read model staleness.
- **GDPR erasure performance under load**: 10 concurrent erasure requests during nominal load; measure completion time.

---

## 12. Observability and Testing Strategy

### 12.1 Shared Libraries [Source: maintainability]

All services import from internal Maven packages:
- `shared-observability`: OTel configuration, custom Micrometer meters, log correlation filter
- `shared-security`: JWT validation filter, `X-User-Id` extraction, GDPR region header parsing
- `shared-test-support`: Testcontainers base configs, WireMock stubs generated from OpenAPI specs, Avro test data factories
- `shared-event-schemas`: Avro schema JARs from Schema Registry
- `shared-resilience`: Resilience4j factory methods with project-standard circuit-breaker configuration

**Anti-pattern**: Do NOT create a `shared-domain` library with DTOs shared across service boundaries. Sharing domain types creates the same tight coupling as a shared database — a service API change becomes a multi-service coordination problem.

### 12.2 Hexagonal Architecture per Service [Source: maintainability]

```
src/main/java/com/daytrader/<service>/
  domain/          ← pure business logic (no Spring/Quarkus annotations)
  ports/           ← interfaces (QuoteRepository, QuoteEventPublisher)
  adapters/
    persistence/   ← JPA implementation of ports
    kafka/         ← Kafka implementation of event publisher
    rest/          ← Spring MVC / Quarkus REST controllers
```

`domain/` packages contain no framework annotations. Unit tests inject mock ports without starting the application container. This is enforced via ArchUnit rules in CI:
```java
// ArchUnit rule: domain packages must not import Spring/Quarkus
noClasses()
  .that().resideInAPackage("..domain..")
  .should().dependOnClassesThat().resideInAnyPackage("org.springframework..", "io.quarkus..")
```

### 12.3 Test Taxonomy per Service [Source: maintainability]

```
Unit tests (fast, no I/O, target >90% branch coverage on domain/):
  Domain logic: saga state machine transitions, format transformer (pure function),
                GDPR erasure handler, portfolio valuation calculator
  DTO validation: Bean Validation / OpenAPI schema enforcement
  Mutation testing: Pitest runs on domain/ in CI; score < 85% fails the build

Integration tests (Testcontainers, ~30 s per suite):
  Repository tests (real PostgreSQL)
  Kafka consumer/producer tests (real Kafka via Testcontainers)
  HTTP handler tests (MockMvc / Quarkus test slice)
  GDPR erasure handler: insert data → publish event → assert deletion/pseudonymization

Contract tests (Pact, ~5 s per suite):
  Provider: each service verifies its API against consumer-generated Pact files
  Avro schema: Schema Registry validates evolution rules on every PR
  Monolith shim: implements same Pact contracts as the real service

Component tests (single service in isolation, all dependencies mocked via WireMock):
  Full saga happy path
  Saga compensation path (Account Service mock returns 500 → assert compensation fires)
  Circuit breaker behavior (downstream mock returns 503 → assert CB opens)

E2E tests (real staging cluster):
  Buy/sell flow end-to-end
  GDPR erasure across all services
  Quote stream latency under load
  Failover: kill Quote Service pod → assert Portfolio circuit breaker activates
  Settlement file round-trip (B8)
```

**Test data factories**: `shared-test-support` provides `QuoteTestData.aQuote()` and similar builders. Tests never construct domain objects by hand. Schema changes automatically break tests that don't update the factory — change propagation is instant.

**Consumer-driven contract test ownership**: The consumer service owns the Pact contract file. The provider's CI verifies its API against consumer contracts. Breaking API changes are caught before deployment. [Source: maintainability]

### 12.4 Observability

**Distributed tracing**: OpenTelemetry Java Agent auto-instruments all services. Trace context propagated via W3C TraceContext headers in HTTP calls and Kafka message headers. Sampling: 100% for errors, 5% for successful calls, 100% during load test windows.

**Metrics** (Prometheus + Grafana):
- `http_server_requests_seconds` (p50/p95/p99 by endpoint and status)
- `kafka_consumer_lag_sum` per consumer group per topic
- `db_connection_pool_active` / `db_connection_pool_timeout_total`
- `cache_hit_ratio` (Redis, Quote Service)
- `saga_compensation_total` (Order Service — alert if rate > 1%)
- `gdpr_erasure_pending_seconds`
- `websocket_sessions_active`

**Alerting**:

| Alert | Threshold | Response |
|---|---|---|
| Quote P99 (intra-region) > 80 ms | 5 min sustained | PagerDuty P2 |
| Quote P99 > 100 ms | 1 min | PagerDuty P1 |
| Order error rate > 0.5% | 5 min | PagerDuty P1 |
| Saga compensation rate > 1% | 5 min | PagerDuty P2 |
| Kafka consumer lag > 10,000 msgs | 10 min | Auto-scale + alert |
| GDPR erasure pending > 25 days | — | DPO alert |
| Settlement file not found at T+4h | — | PagerDuty P1 + DPO |
| DB connection pool pending threads > 50 | 5 min | PagerDuty P2 |

**Chaos engineering schedule** (weekly from Phase 2): [Source: performance]

| Experiment | Target | Expected Behavior |
|---|---|---|
| Pod kill (random) | Quote Service | Auto-restart <30 s; P99 < 100 ms during restart |
| DB primary failover | Order PostgreSQL | HikariCP reconnects <10 s; <0.1% orders lost |
| Kafka broker down (1 of 3) | Kafka | Consumer rebalance <60 s; no message loss |
| Network partition | US-East ↔ EU-West | EU-West serves cached quotes; no cross-region calls fail |
| CPU throttle (80%) | Account Service | Login rate limiter activates; no cascading failure |
| Memory pressure | Portfolio Service | GC latency spike <500 ms; no OOM |

**Dependency graph automation**: A CI job generates a service dependency graph from OpenAPI specs and Avro schema subscriptions. Published to the internal wiki on every merge. Circular dependencies are a CI failure. [Source: maintainability]

---

## 13. Risk Register

| ID | Risk | Likelihood | Impact | Mitigation | Owner |
|---|---|---|---|---|---|
| R1 | **Distributed monolith emerges**: services extracted but sharing synchronous call chains or shared DB tables | HIGH | HIGH | Enforce database isolation via NetworkPolicy from day 1; ArchUnit rules block cross-service imports; no shared-domain library | Architecture Board |
| R2 | **GDPR data residency violation during transition** (EU data in US-East monolith) | HIGH | **CRITICAL** | Gate 0 mandatory: audit and migrate EU data before any extraction | Data Governance |
| R3 | **COBOL copybook format undocumented**; reverse engineering takes 4–8 weeks longer than planned | HIGH | HIGH | Begin COBOL discovery in Phase 0 as a separate workstream; parallel with infrastructure setup | Settlement Team |
| R4 | **Order saga partial failure** leads to inconsistent financial state (cash debited, holding not created) | MEDIUM | **CRITICAL** | Orchestrator-based saga with compensating transactions; idempotency keys on every step; daily financial reconciliation | Order Service Team |
| R5 | **Financial reconciliation reveals saga inconsistencies** that cannot be traced | MEDIUM | **CRITICAL** | Reconciliation from Day 1 of dual-write; daily automated comparison; investigate immediately on any divergence | Data Engineering |
| R6 | **Conway's Law violation**: team structure does not match service boundaries; teams share DB access under pressure | HIGH | HIGH | Separate teams per service domain; NetworkPolicy enforces DB isolation at infrastructure level | Engineering Leadership |
| R7 | **GDPR erasure leaves copies in Kafka logs or WAL archives** | HIGH | HIGH | Per-account envelope key encryption; crypto-shredding on erasure; 90-day Kafka PII topic retention | Data Governance |
| R8 | **Settlement double-processing** during monolith + adapter parallel run | MEDIUM | **CRITICAL** | Exclusive lock flag `SETTLEMENT_OWNER`; pre-cutover validation checklist; break-glass runbook | Settlement + Security |
| R9 | **Kafka consumer lag under market simulation** creates stale-price orders (temporal anomaly) | MEDIUM | HIGH | Optimistic locking on account balance; price captured synchronously at order placement; max lag alert | Order Service Team |
| R10 | **Istio mTLS misconfiguration** silently rejects service calls during rollout | MEDIUM | HIGH | Deny-by-default policy from bootstrap; phased mTLS rollout with shadow mode validation first | Platform Team |
| R11 | **PostgreSQL connection pool exhaustion** before PgBouncer deployment | HIGH | HIGH | PgBouncer mandatory before Phase 3 (hard gate); connection count monitoring alerts at 80% capacity | Platform Team |
| R12 | **Quote streaming latency SLA violated** (>100 ms intra-region) at market open | MEDIUM | HIGH | Pre-scale Quote pods at market open (CronJob); Redis pipeline batching; HPA tuned for P99 latency | SRE |
| R13 | **Argon2 login CPU saturation** during synchronized login spike | HIGH | MEDIUM | Rate limiting; JWT cache; pre-scale Account Service pods | Account Service Team |
| R14 | **Project stagnation**: hybrid half-monolith state never advanced to full microservices | LOW | HIGH | Phase gates with measurable criteria; MVP alternative (§15) documented upfront; time-box phases | Program Management |
| R15 | **Strangler fig 18+ month dual operation** causes team burnout and knowledge fragmentation | MEDIUM | MEDIUM | Explicit operational cost budgeted; clear decommission timeline; new engineers assigned to microservices only | Engineering Leadership |

---

## 14. Implementation Sequencing

### 14.1 Realistic Timeline

The **recommended timeline is 24 months** for an organization executing this migration for the first time with all five constraints active. Teams with existing Kubernetes/Kafka/Istio operations experience may compress to 18 months. Plans that assume less than 18 months are underestimating at least one of: COBOL reverse-engineering discovery, GDPR data residency remediation, Order Service saga complexity, or organizational change management. [Source: critical-review]

Gate advancement is on **measurable criteria**, not calendar dates.

### 14.2 Phase 0 — Platform Foundation and GDPR Audit (Months 1–3)

**Goal**: Build infrastructure substrate; resolve GDPR data residency before any service extraction.

Deliverables:
- [ ] US-East, EU-West, APAC Kubernetes clusters with Istio; deny-by-default `AuthorizationPolicy`
- [ ] Kafka (Strimzi) + MirrorMaker 2 + Schema Registry; `PeerAuthentication: STRICT`
- [ ] API Gateway in passthrough mode (all traffic to monolith; no routing changes)
- [ ] OTel Collector + Jaeger/Tempo + Prometheus + Grafana + Loki
- [ ] Debezium CDC capturing monolith events to Kafka
- [ ] CI/CD pipelines: image signing (Sigstore/Cosign), Trivy scanning, Kyverno admission
- [ ] Vault + External Secrets Operator; migrate DB credentials from environment variables
- [ ] PgBouncer deployed for all DB instances (prerequisite for Phase 3)
- [ ] Feature flag infrastructure (Unleash or LaunchDarkly) with environment targeting
- [ ] Pact contract test broker
- [ ] Shared libraries (`shared-observability`, `shared-security`, `shared-test-support`) published
- [ ] **Baseline benchmarks B1–B8** established against the monolith running in K8s
- [ ] **GDPR data residency audit**: locate all EU PII in the monolith's current database
- [ ] **COBOL discovery workstream begins**: obtain and reverse-engineer copybooks; run first test file against staging COBOL system
- [ ] **Legal sign-off**: GDPR erasure vs. MiFID II resolution (pseudonymization approach) confirmed with counsel

**GATE 0** (hard; no Phase 1 without these):
- [ ] Baseline benchmarks P99 unchanged within 5% (Istio sidecar overhead verified acceptable)
- [ ] EU PII is either already in EU-West, OR a data migration plan to EU-West is complete and validated
- [ ] GDPR erasure approach validated with legal counsel and DPA consultation initiated
- [ ] COBOL copybook structure documented; at least one test file accepted by staging COBOL system

### 14.3 Phase 1 — Quote Service Extraction (Months 4–8)

**Goal**: Extract the highest-read-volume service (40% of all traffic); establish the extraction pattern; deploy real-time streaming.

Steps:
1. Author OpenAPI spec; establish Pact consumer contracts from monolith shim
2. Implement Quote Service (hexagonal architecture; TimescaleDB + Redis; Kafka consumer; WebSocket/SSE)
3. Configure Kafka MirrorMaker 2 replication across all three regions
4. Deploy in **shadow mode** (mirrored traffic; responses discarded) for 4 weeks
5. Enable canary: 5% → 25% → 50% → 100% traffic shift over 4 weeks
6. Phase B dual-write for Quote table; consistency checker validates for 2 weeks
7. Phase C cutover; deprecate monolith Quote table ownership
8. Validate B3 (quote read throughput) and WebSocket scale test (B6)

**GATE 1**:
- [ ] Quote stream P99 < 80 ms intra-region under 10,000 concurrent SSE connections
- [ ] Zero inconsistency events in dual-write validation
- [ ] Pact contract tests passing in CI
- [ ] MirrorMaker 2 replication lag < 70 ms P99 (all three regions)
- [ ] Redis hit rate > 95% for top 100 symbols

### 14.4 Phase 2 — Account Service Extraction (Months 7–12, overlapping with Phase 1)

**Goal**: Establish GDPR data residency boundary; extract authentication domain.

Prerequisites: Gate 0 complete (GDPR data residency and legal sign-off).

Steps:
1. Author OpenAPI spec; Pact contracts from monolith shim
2. Implement Account Service with EU/non-EU configuration; EU-West PostgreSQL instance
3. Implement Data Erasure Coordinator; `UserErasureRequested` event and confirmation tracking
4. Externalize session management to Redis (required before extraction of stateful session beans)
5. Deploy with initial routing for login/logout only (lowest risk); 4-week shadow mode
6. Implement `data-classification.yaml` for Account Service; DPO review
7. Canary: 1% → 10% → 50% → 100% over 6 weeks (slower due to GDPR sensitivity)
8. Phase B/C: Account table migration
9. Validate: GDPR erasure end-to-end test (including backup crypto-shredding)

**GATE 2**:
- [ ] Login P99 < 50 ms; zero unauthorized access incidents in 2-week staging run
- [ ] GDPR erasure request completes within 24 h in load test
- [ ] Zero EU PII visible in US-East or APAC databases (validated by integration test)
- [ ] DPO sign-off on GDPR technical controls implementation

### 14.5 Phase 3 — Portfolio Service Extraction (Months 11–16)

**Goal**: Extract Portfolio as CQRS read model from Order events; reduces Order Service extraction complexity.

Prerequisites: Quote Service (Phase 1) and Account Service (Phase 2) production-stable for ≥60 days. **PgBouncer operational** (from Phase 0; required before this phase goes to high load).

Steps:
1. Implement Portfolio Service as pure CQRS read model: consumes `OrderCompleted` events, maintains `holdings` projection
2. Denormalize quote prices from Kafka events into holding valuations (no synchronous Quote Service call for portfolio view)
3. Implement event replay: Portfolio can be rebuilt from full order event history
4. Deploy as read-only shadow (UI shows both monolith and microservice portfolio views for 2 weeks; compare)
5. Dual-write validation against monolith portfolio calculations; reconciliation job every 15 minutes
6. Canary: 10% → 100%
7. `lastUpdatedAt` timestamp exposed in portfolio view to communicate eventual-consistency lag to users

**GATE 3**:
- [ ] Portfolio P99 < 80 ms
- [ ] Portfolio valuation matches monolith within 0.01% discrepancy for all accounts in validation period
- [ ] Event replay successfully rebuilds portfolio from order history (tested in staging)
- [ ] Portfolio `lastUpdatedAt` lag < 300 ms P99 under nominal load

### 14.6 Phase 4 — Order Service Extraction (Months 15–22)

**Goal**: Extract the most complex, highest-risk service; the critical path of the entire migration.

Prerequisites: Portfolio Service (Phase 3) stable for ≥60 days. COBOL copybook fully documented. Settlement Adapter tested in staging.

Steps:
1. Author OpenAPI spec; implement saga state machine (explicit enum states; one class, readable in isolation)
2. Implement Transactional Outbox; Avro schemas for all saga events registered in Schema Registry
3. Implement Settlement Adapter with `settlement-format.yaml`; test against staging COBOL for 10 EOD cycles
4. Implement `GET /orders/{id}/saga-trace` endpoint
5. Deploy Order Service in **shadow mode only for 6 weeks**; compare saga outcomes vs. monolith
6. Enable 1% canary for low-volume off-peak hours; observe saga compensation rate
7. Coordinate write-path cutover: maintenance window, drain in-flight orders, atomic flag flip (§6.4)
8. Run daily financial reconciliation from cutover date; zero tolerance for discrepancy
9. Settlement Adapter EOD cutover: flip `SETTLEMENT_OWNER=ADAPTER`
10. Validate B4 (order write throughput) and B8 (settlement round-trip)

**GATE 4** (most stringent gate):
- [ ] 30 consecutive days of daily financial reconciliation with **zero discrepancy**
- [ ] Saga compensation rate < 0.1% in production
- [ ] Order write throughput ≥ monolith baseline (B4 benchmark within 10%)
- [ ] Settlement Adapter successfully processes EOD for 10 consecutive trading days
- [ ] Regulatory compliance sign-off on transaction finality semantics
- [ ] Break-glass settlement runbook tested by on-call team

### 14.7 Phase 5 — Market Simulation Service and Monolith Decommission (Months 21–24)

**Goal**: Extract final service; decommission monolith.

Steps:
1. Extract Market Simulation Service from `TradeConfigServlet` benchmark logic
2. Confirm 100% traffic on all microservices; zero routes to monolith in VirtualService
3. 4-week observation window with full monitoring
4. Scale monolith to `replicas: 0` for 2 sprints (rollback available without redeployment)
5. Legacy schema final validation: no rows written to `trade.*` tables
6. Final GDPR audit: confirm all EU PII located only in EU-West; final erasure end-to-end test
7. Post-migration penetration test of full microservices surface
8. Decommission monolith deployment; archive codebase

**GATE 5**:
- [ ] All SLOs met under nominal and 3× peak load
- [ ] Full chaos suite passes (all experiments from §12.4)
- [ ] All benchmarks B1–B8 within 10% of monolith baseline
- [ ] GDPR data residency verified; DPO sign-off on final configuration
- [ ] Zero shared DB dependencies
- [ ] All team runbooks tested with on-call team

---

## 15. Minimum Viable Migration

If organizational commitment, budget, or timeline constraints require scope reduction, the following MVP delivers the most regulatory value with the least operational risk. [Source: critical-review]

**MVP Scope**: Phase 1 (Quote Service) + Phase 2 (Account Service + GDPR) + Settlement Adapter (as adapter, not strangler)

**What this achieves**:
- Independent scaling of quote reads (40% of traffic) ✅
- GDPR data residency compliance for EU users ✅
- COBOL settlement decoupled from application code ✅
- 70% of the migration complexity avoided (Order Service saga deferred) ✅

**What this defers**:
- Independent scaling of order processing
- Full data decomposition for Order and Portfolio
- Monolith decommission

**Decision point**: Evaluate at the end of Phase 2. If the modular-hybrid state (Quote + Account microservices + monolith for orders) is meeting SLOs and GDPR requirements, re-examine whether full Order Service extraction delivers enough additional value to justify its risk and cost. **Do not let sunk-cost momentum drive Phase 3–5 if the MVP is sufficient.**

---

## 16. Architecture Decision Records

### ADR-001: Choreography-Orchestrated Hybrid Saga (Not Pure Choreography)
**Decision**: Order Service acts as the saga orchestrator; compensating transactions driven centrally.
**Rationale**: Pure choreography distributes saga logic across consumer groups, making the flow impossible to read in one place. An explicit orchestrator makes the saga state machine auditable and debuggable via the `/saga-trace` endpoint.
**Trade-off**: The Order Service is now a more complex component; it is the single point of saga failure, requiring higher resilience investment (circuit breakers, retries).
**Alternative rejected**: Pure choreography — produces "saga spaghetti" under partial failure. Temporal/Conductor as orchestrator — adds operational complexity of a stateful external system; unnecessary for a 5-step saga.

### ADR-002: Portfolio as CQRS Read Model
**Decision**: Portfolio Service is a materialized projection of Order events; no write API.
**Rationale**: Portfolio data is fully derivable from order history. A write-capable Portfolio Service creates dual-write complexity with Order Service and potential consistency bugs.
**Trade-off**: 50–300 ms eventual-consistency lag; UI must display `lastUpdatedAt`.
**Alternative rejected**: Independent write-capable Portfolio Service — introduces saga step for holding creation, increasing complexity and failure surface.

### ADR-003: Avro + Schema Registry for Event Contracts
**Decision**: All Kafka events use Avro schemas registered in Confluent-compatible Schema Registry with backward-compatibility enforcement.
**Rationale**: Schema drift between producer and consumers is the #1 source of runtime failures in event-driven systems. Registry enforcement catches breaking changes in CI, not in production.
**Alternative rejected**: JSON schema — no registry enforcement; Protobuf — more tooling overhead.

### ADR-004: Deny-by-Default Istio AuthorizationPolicy
**Decision**: All namespaces bootstrapped with catch-all deny policy; explicit allow rules added per required communication path.
**Rationale**: Defense in depth; prevents lateral movement if a pod is compromised. Default Istio behavior (ALLOW ALL) without explicit policies is a security anti-pattern for financial systems.
**Security implication**: Maintained as policy-as-code in Git (GitOps/ArgoCD). Policy drift detection in CI (OPA Gatekeeper).

### ADR-005: Istio Ambient Mode for Quote Service
**Decision**: Quote Service uses Istio ambient mode (sidecarless) rather than standard Envoy sidecar injection.
**Rationale**: At >800 RPS per pod, Envoy sidecar consumes ~0.5 CPU cores — non-trivial for a high-throughput service. Ambient mode reduces this overhead by ~30%.
**Trade-off**: Ambient mode is newer (available Istio 1.22+); less operational experience in the field. Validate in staging before production rollout.

### ADR-006: PgBouncer Mandatory Before Phase 3
**Decision**: PgBouncer in transaction mode is deployed for all databases in Phase 0 and is a hard gate before Phase 3.
**Rationale**: PostgreSQL connection exhaustion is a hard scalability ceiling at 10+ pods. PgBouncer removes this ceiling and enables horizontal scale-out without DB reconfiguration.
**Consequence**: All services must be tested with PgBouncer in the path; adds ~0.5 ms per query.

### ADR-007: SFTP over NFS for COBOL File Exchange
**Decision**: SFTP with host-key pinning is used for COBOL file exchange rather than a shared NFS volume.
**Rationale**: SFTP provides authentication, transport encryption, and access logging. NFS provides none of these natively. File integrity is protected via HMAC-SHA256 signing before transmission.
**Alternative rejected**: Shared NFS — no authentication, no encryption, no access logging; trivial for an attacker to modify settlement files.

### ADR-008: UUID v7 for Primary Keys
**Decision**: All extracted services use UUID v7 (time-ordered) as primary keys, replacing `KeySequenceDirect` integer sequences.
**Rationale**: UUID v7 eliminates the shared sequence table single point of failure; time-ordering maintains index locality (comparable to auto-increment for write performance); `legacy_id` column preserves migration reconciliation.
**Trade-off**: UUIDs are larger (16 bytes vs. 8 bytes); minor index storage overhead, acceptable.

### ADR-009: Pseudonymization for Financial Record Erasure
**Decision**: GDPR erasure of EU financial records means pseudonymization of PII fields, not deletion of order/holding records.
**Rationale**: MiFID II requires 5–7 year retention of financial records. GDPR Article 17(3)(b) permits retention under legal obligation. The pseudonym token mapping (enabling re-identification) is stored in an HSM-backed key store accessible only to the Data Erasure Orchestrator.
**Legal validation required**: This ADR must be reviewed and approved by legal counsel and the Data Protection Officer before implementation.

---

## Appendix: Technology Version Matrix

| Component | Technology | Version |
|---|---|---|
| Service framework | Spring Boot or Quarkus (team decision; Quarkus preferred for memory efficiency — see ADR note) | 3.x (Spring Boot) / 3.9 LTS (Quarkus) |
| JVM | Eclipse Temurin | 21 LTS |
| Kubernetes | Kubernetes | 1.31+ |
| Service mesh | Istio | 1.23+ (ambient mode support) |
| Message broker | Apache Kafka (Strimzi operator) | 3.8 |
| Schema Registry | Confluent-compatible | 7.x |
| Cache | Redis Cluster | 7.4 |
| Database | PostgreSQL | 16 |
| Connection pooler | PgBouncer | 1.23 |
| Schema migrations | Liquibase | 4.x |
| Tracing | Grafana Tempo / Jaeger | 2.x |
| Metrics | Prometheus + Grafana | 2.x / 11.x |
| Log aggregation | OpenSearch + Fluentbit | 2.x |
| OTel SDK | OpenTelemetry Java Agent | 2.x |
| Autoscaling | KEDA | 2.15 |
| Chaos engineering | Chaos Mesh | 2.7 |
| Contract testing | Pact | 4.x |
| Image signing | Sigstore/Cosign | 2.x |
| Admission control | Kyverno | 1.12 |
| Secrets | HashiCorp Vault | 1.17 |

**Note on Quarkus vs. Spring Boot**: Quarkus native compilation reduces memory footprint by ~40% and reduces HPA scale-up latency (faster startup). This is the recommended choice for new services if the team has Quarkus experience. If the team is Spring Boot-only, Spring Boot 3.x with GraalVM native is a viable alternative. Do not mix frameworks across services — operational consistency is more valuable than framework-specific optimizations.

---

## Sources Consulted Across All Plans

- [How to Use the Strangler Fig Pattern to Migrate Monoliths to Microservices (oneuptime.com)](https://oneuptime.com/blog/post/2026-02-17-how-to-implement-the-strangler-fig-pattern-to-migrate-monoliths-to-microservices-on-gke/view)
- [Strangler Fig Pattern: Modernizing It Without Losing It (Swimm)](https://swimm.io/learn/legacy-code/strangler-fig-pattern-modernizing-it-without-losing-it)
- [How to break a Monolith into Microservices (Martin Fowler)](https://martinfowler.com/articles/break-monolith-into-microservices.html)
- [Microservices Antipattern: The Distributed Monolith (Medium)](https://mehmetozkaya.medium.com/microservices-antipattern-the-distributed-monolith-%EF%B8%8F-46d12281b3c2)
- [Saga Pattern (microservices.io)](https://microservices.io/patterns/data/saga.html)
- [Decompose monoliths via CQRS and event sourcing (AWS)](https://docs.aws.amazon.com/prescriptive-guidance/latest/patterns/decompose-monoliths-into-microservices-by-using-cqrs-and-event-sourcing.html)
- [GDPR Art. 17 — Right to Erasure (gdpr-info.eu)](https://gdpr-info.eu/art-17-gdpr/)
- [EDPB Report on Right to Erasure Challenges (2026)](https://www.edpb.europa.eu/news/news/2026/edpb-identifies-challenges-hindering-full-implementation-right-erasure_en)
- [Architecting for Compliance: GDPR, CCPA, and Data Sovereignty in Distributed Systems (DevelopersVoice)](https://developersvoice.com/blog/secure-coding/architecting-for-compliance/)
- [GDPR-Ready Microservices Framework (DZone)](https://dzone.com/articles/gdpr-ready-microservices-framework)
- [From Mainframe to Microservice: Modernizing COBOL Data Processing (BSC Analytics)](https://bscanalytics.com/insights/from-mainframe-to-microservice-modernizing-cobol-data-processing)
- [OWASP Microservices Security Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Microservices_Security_Cheat_Sheet.html)
- [OWASP API Security Top 10](https://owasp.org/www-project-api-security/)
- [Apache Kafka Is NOT Real Real-Time Data Streaming (Kai Waehner)](https://www.kai-waehner.de/blog/2022/11/29/apache-kafka-is-not-real-real-time-data-streaming/)
- [Istio Distributed Tracing](https://istio.io/latest/docs/tasks/observability/distributed-tracing/)
- [File Transfer — Enterprise Integration Patterns](https://www.enterpriseintegrationpatterns.com/patterns/messaging/FileTransferIntegration.html)
- [Kubernetes Microservices Monitoring with OpenTelemetry (uptrace.dev)](https://uptrace.dev/blog/kubernetes-microservices-monitoring)
- [Resilient Java Microservices with Istio (IBM GitHub)](https://github.com/IBM/resilient-java-microservices-with-istio)
- [5 big microservices pitfalls to avoid during migration (TechTarget)](https://www.techtarget.com/searchapparchitecture/tip/5-big-microservices-pitfalls-to-avoid-during-migration)

---

*End of Merged Plan*
*Synthesized from: security, maintainability, performance, critical-review plans*
*Synthesis date: 2026-03-18*
