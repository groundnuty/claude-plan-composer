# Plan

## DayTrader 7 Monolith-to-Microservices Migration Plan
### With Performance, Capacity, and Scalability Analysis

**Date**: 2026-03-18
**System**: Apache DayTrader 7 on OpenLiberty
**Target Platform**: Kubernetes + Istio service mesh
**Migration Strategy**: Strangler Fig (incremental, zero-downtime)

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Current Architecture Analysis](#2-current-architecture-analysis)
3. [Target Service Decomposition](#3-target-service-decomposition)
4. [Data Strategy](#4-data-strategy)
5. [Deployment Architecture](#5-deployment-architecture)
6. [Strangler Fig Migration Approach](#6-strangler-fig-migration-approach)
7. [Real-Time Market Data Streaming](#7-real-time-market-data-streaming)
8. [GDPR Compliance Architecture](#8-gdpr-compliance-architecture)
9. [COBOL Settlement Adapter](#9-cobol-settlement-adapter)
10. [Observability Stack](#10-observability-stack)
11. [Performance Analysis: Time Behavior & Resource Utilization](#11-performance-analysis-time-behavior--resource-utilization)
12. [Capacity Planning](#12-capacity-planning)
13. [Bottlenecks and Scalability Ceilings](#13-bottlenecks-and-scalability-ceilings)
14. [Missing Benchmarks and Measurement Gaps](#14-missing-benchmarks-and-measurement-gaps)
15. [Risk Mitigation](#15-risk-mitigation)
16. [Implementation Sequencing](#16-implementation-sequencing)
17. [Definition of Done](#17-definition-of-done)

---

## 1. Executive Summary

Apache DayTrader 7 is a well-established Java EE 7 benchmark application whose monolithic EJB/JPA structure has become a liability for independent scaling, fault isolation, and compliance in a multi-regional, regulated environment. This plan decomposes DayTrader into six domain-aligned microservices, migrated incrementally via the Strangler Fig pattern over four phases spanning approximately 36 weeks.

The plan directly addresses five hard constraints:

| Constraint | Approach |
|---|---|
| Real-time market streaming (<100ms intra-region) | Kafka-based event bus + WebSocket push, region-local consumers |
| GDPR data residency + right to erasure | Data sovereignty zones, async erasure saga, pseudonymization |
| COBOL settlement adapter | File-watcher sidecar + async queue bridge, dual-write during transition |
| Zero-downtime incremental migration | Istio weighted traffic shifting, feature flags, dual-write |
| Kubernetes + Istio (health, circuit breakers, tracing) | DestinationRule/VirtualService per service, OTel SDK instrumentation |

The performance and capacity analysis (§11–14) identifies the **Order Processing service** and the **Quote streaming fanout** as the two highest-risk bottlenecks under peak load, and prescribes benchmark suites, HPA/KEDA configurations, and circuit-breaker thresholds for each.

---

## 2. Current Architecture Analysis

### 2.1 Module Map

```
sample.daytrader7 (root)
└── daytrader-ee7 (parent POM)
    ├── daytrader-ee7-ejb       ← business logic, JPA entities, SLSB/SFSB
    │   ├── TradeAction (SLSB)  ← order placement, quote lookup, portfolio ops
    │   ├── MarketSummary       ← aggregated quote data
    │   ├── AccountData         ← user profile + balance
    │   ├── OrderData           ← buy/sell order state machine
    │   ├── HoldingData         ← portfolio positions
    │   └── QuoteData           ← stock price, volume
    ├── daytrader-ee7-web       ← Servlets, JSPs, JAX-RS endpoints
    │   ├── TradeServlet        ← HTML UI
    │   ├── TradeConfigServlet  ← benchmark control
    │   └── TradeWebServices    ← REST /trading/*, /quotes/*
    └── daytrader-ee7-wlpcfg    ← Liberty server.xml, datasource, JMS
```

### 2.2 Shared State and Coupling Points

- **Single RDBMS**: all entities share one schema; JPA relationships cross domain boundaries (`Order` → `AccountData`, `HoldingData` → `QuoteData`)
- **In-VM JMS**: Liberty embedded JMS for async order processing — tight coupling, no external broker
- **Stateful sessions (SFSB)**: `TradeSFSB` holds a cart/session per user — horizontal scaling is blocked without session externalization
- **ClassLoader-level coupling**: EJB module packaged inside the EAR; web module accesses EJBs via local interface — refactoring requires explicit API surface design
- **Direct JDBC fallback paths**: `TradeDirect` bypasses EJB for raw-performance benchmark mode — must be preserved in migration to avoid invalidating historical benchmarks

### 2.3 Traffic Characterization (Baseline Assumptions)

DayTrader's own benchmark driver (`TradeScenario`) defines a canonical workload mix used as baseline for capacity analysis:

| Operation | % of requests | Notes |
|---|---|---|
| getQuote | 40% | Read-heavy, cacheable |
| login/logout | 7% | Session mgmt |
| register | 1% | Account creation |
| home/portfolio | 14% | Mixed read |
| buy order | 19% | Write-heavy |
| sell order | 19% | Write-heavy |

This distribution drives the decomposition priorities (Quote service gets the highest read optimization, Order service gets the highest write throughput investment).

---

## 3. Target Service Decomposition

### 3.1 Domain Boundaries

```
┌──────────────────────────────────────────────────────────────────────┐
│                         API Gateway / Ingress                        │
│                    (Istio IngressGateway + VirtualService)           │
└───────────┬───────────┬──────────┬──────────┬──────────┬────────────┘
            │           │          │          │          │
    ┌───────▼───┐ ┌─────▼───┐ ┌───▼────┐ ┌──▼─────┐ ┌──▼──────────┐
    │  Account  │ │  Quote  │ │ Order  │ │Portfolio│ │  Market-    │
    │  Service  │ │ Service │ │Service │ │ Service │ │  Simulation │
    │           │ │         │ │        │ │         │ │  Service    │
    └───────────┘ └─────────┘ └────────┘ └─────────┘ └─────────────┘
          │             │           │          │              │
    ┌─────▼─────────────▼───────────▼──────────▼──────────────▼─────┐
    │                     Event Bus (Apache Kafka)                    │
    │   Topics: quote-updates, order-events, account-events,         │
    │           settlement-commands, erasure-requests                 │
    └─────────────────────────────────────────────────────────────────┘
          │
    ┌─────▼──────────┐
    │ Settlement     │
    │ Adapter        │
    │ (COBOL bridge) │
    └────────────────┘
```

### 3.2 Service Definitions

#### Account Service
- **Responsibility**: User registration, authentication, profile management, account balance (buying power)
- **API**: `POST /accounts`, `GET /accounts/{id}`, `PUT /accounts/{id}`, `DELETE /accounts/{id}` (GDPR erasure trigger), `POST /accounts/login`, `POST /accounts/logout`
- **Data**: `ACCOUNTPROFILE`, `ACCOUNT` tables (owned schema)
- **Key patterns**: JWT issuance, Argon2 password hashing, GDPR erasure saga coordinator
- **SLO**: p99 < 50ms login, p99 < 30ms profile read

#### Quote Service
- **Responsibility**: Real-time stock price serving, market summary, WebSocket streaming
- **API**: `GET /quotes/{symbol}`, `GET /quotes?symbols=...`, `WebSocket /ws/quotes`
- **Data**: `QUOTE` table (owned schema) + Redis read-through cache
- **Key patterns**: Cache-aside with TTL (500ms for hot quotes), SSE/WebSocket fan-out, region-local consumer groups
- **SLO**: p99 < 10ms cached read, p99 < 50ms cache miss, <100ms streaming latency within region

#### Order Service
- **Responsibility**: Buy/sell order lifecycle — validation, execution, state transitions, notification
- **API**: `POST /orders`, `GET /orders/{id}`, `GET /orders?account={id}`, `PUT /orders/{id}/cancel`
- **Data**: `ORDERS` table (owned schema), publishes `order-events` to Kafka
- **Key patterns**: Outbox pattern for reliable event publishing, idempotency keys, saga orchestration for multi-step order completion
- **SLO**: p99 < 100ms order submission, p99 < 500ms order completion (async)

#### Portfolio Service
- **Responsibility**: Portfolio positions (holdings), unrealized P&L, transaction history per account
- **API**: `GET /portfolios/{accountId}`, `GET /portfolios/{accountId}/holdings`, `GET /portfolios/{accountId}/history`
- **Data**: `HOLDING` table (owned schema), subscribes to `order-events`
- **Key patterns**: CQRS read model (denormalized portfolio view updated from Kafka), eventual consistency with compensating transactions
- **SLO**: p99 < 100ms portfolio read

#### Market Simulation Service
- **Responsibility**: Benchmark driver, automated trading scenarios, quote price simulation (wraps the original TradeScenario workload generator)
- **API**: `POST /simulation/start`, `POST /simulation/stop`, `GET /simulation/status`
- **Data**: Stateless — drives other services via HTTP/Kafka
- **Key patterns**: Scheduled jobs (Kubernetes CronJob), rate limiting, load test isolation namespace

#### Settlement Adapter Service
- **Responsibility**: Bridge between Kafka `settlement-commands` and the COBOL batch settlement system via fixed-width file exchange
- **API**: Internal only (no external HTTP); consumes from Kafka, writes files, polls for COBOL response files
- **Data**: Transient staging DB + S3/NFS for file exchange
- **Key patterns**: File watcher, fixed-width record marshalling, dead-letter queue for failed settlements, idempotent retry

### 3.3 Communication Matrix

| Consumer → | Account | Quote | Order | Portfolio | Settlement |
|---|---|---|---|---|---|
| **Account** | — | — | — | — | — |
| **Quote** | — | — | — | — | — |
| **Order** | JWT validation (sync) | Quote price check (sync) | — | Kafka event | Kafka command |
| **Portfolio** | — | Kafka quote snapshot | Kafka event | — | — |
| **Market Sim** | HTTP (create accounts) | HTTP (read quotes) | HTTP (place orders) | — | — |

**Sync calls**: only for latency-critical path (price validation at order placement)
**Async events**: all state change propagation, GDPR erasure, settlement

---

## 4. Data Strategy

### 4.1 Database Decomposition

**Current state**: single Liberty-managed RDBMS (DB2 or Derby in benchmark mode) with JPA-managed cross-entity relationships.

**Target state**: each service owns its schema; services do NOT share a database connection pool.

#### Migration approach per entity group

| Entity | Current table | Target service | Migration method |
|---|---|---|---|
| `ACCOUNTPROFILE` | `accountprofile` | Account Service | Schema copy + dual-write |
| `ACCOUNT` | `account` | Account Service | Schema copy + dual-write |
| `QUOTE` | `quote` | Quote Service | Schema copy + CDC (Debezium) |
| `ORDERS` | `orders` | Order Service | Schema copy + dual-write |
| `HOLDING` | `holding` | Portfolio Service | Derived from Order events (CQRS) |
| `KEYGEANTABLE` | `keygeantable` | Each service owns its own sequence | Sharded counters |

#### Dual-write phase (during strangler fig transition)

The monolith and new services write to both the old shared DB and the new service-owned DB simultaneously. A reconciliation job runs hourly to detect divergence. The shared DB is deprecated per service as traffic shifts to 100%.

#### Eventual consistency contracts

- Portfolio positions are eventually consistent with orders (acceptable for a benchmark simulation; for production trading this would require synchronous settlement confirmation before position update)
- Quote cache staleness is bounded by TTL (500ms) + Kafka consumer lag (target <50ms)
- GDPR erasure propagation is asynchronous but must complete within 72 hours per Article 17 GDPR timelines

### 4.2 Event Sourcing and CQRS

**Order Service** uses the outbox pattern:
1. Order state transition written to `orders` table + `order_outbox` table in same local transaction
2. Kafka Connect (Debezium) tails `order_outbox` and publishes to `order-events` topic
3. Portfolio Service maintains a denormalized `holdings` read model, updated by consuming `order-events`

This avoids distributed transactions while guaranteeing exactly-once delivery semantics via Kafka transactional producers.

**CQRS split for Portfolio**:
- Command side: Order Service (writes orders, publishes events)
- Query side: Portfolio Service (materialized view of holdings, updated from events)
- Trade-off: portfolio reads may lag order execution by 50–200ms under normal load; this is acceptable for the DayTrader benchmark use case

### 4.3 GDPR Data Residency

See §8 for full GDPR architecture. Data residency constraints:
- EU-region services use dedicated node pools labeled `region=eu-west`
- `TopicPartitionReplicaAssignment` in Kafka pins EU account/order data to EU-West brokers
- Cross-region replication (MirrorMaker 2) is configured to replicate only non-PII topics (quotes, simulation events) globally

---

## 5. Deployment Architecture

### 5.1 Kubernetes Cluster Layout

```
Kubernetes Cluster (per region: us-east-1, eu-west-1, ap-northeast-1)
├── Namespace: daytrader-prod
│   ├── account-service          (Deployment + HPA)
│   ├── quote-service            (Deployment + HPA)
│   ├── order-service            (Deployment + HPA)
│   ├── portfolio-service        (Deployment + HPA)
│   └── market-simulation        (CronJob + Deployment)
├── Namespace: daytrader-infra
│   ├── kafka (Strimzi operator, 3 brokers per region)
│   ├── redis-cluster (quote cache, 3 shards)
│   ├── postgres-account (CloudNativePG operator)
│   ├── postgres-quote
│   ├── postgres-order
│   └── postgres-portfolio
├── Namespace: daytrader-legacy (during transition only)
│   └── daytrader-monolith        (existing Liberty EAR)
├── Namespace: daytrader-settlement
│   └── settlement-adapter        (consumes Kafka, writes NFS files)
└── Namespace: istio-system
    └── Istio control plane
```

### 5.2 Istio Configuration

#### VirtualService for Strangler Fig traffic splitting

```yaml
apiVersion: networking.istio.io/v1alpha3
kind: VirtualService
metadata:
  name: trade-routing
spec:
  hosts: ["api.daytrader.example.com"]
  http:
  # Phase 2: Quote endpoints migrated first
  - match:
    - uri:
        prefix: "/quotes"
    route:
    - destination:
        host: quote-service
        port: 8080
      weight: 90
    - destination:
        host: daytrader-monolith
        port: 9080
      weight: 10
  # All other traffic still goes to monolith
  - route:
    - destination:
        host: daytrader-monolith
        port: 9080
      weight: 100
```

Weight percentages are updated per migration phase without redeployment.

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
      interval: 30s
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

### 5.3 Health Checks

Each service exposes:
- `GET /health/live` — liveness (JVM alive, not deadlocked)
- `GET /health/ready` — readiness (DB connection pool OK, Kafka consumer lag < threshold)
- `GET /health/startup` — startup (initial schema migration complete)

### 5.4 Resource Requests and Limits (Initial Sizing)

| Service | Replicas (baseline) | CPU Request | CPU Limit | Memory Request | Memory Limit |
|---|---|---|---|---|---|
| account-service | 2 | 250m | 1000m | 256Mi | 512Mi |
| quote-service | 3 | 500m | 2000m | 512Mi | 1Gi |
| order-service | 3 | 500m | 2000m | 512Mi | 1Gi |
| portfolio-service | 2 | 250m | 1000m | 256Mi | 512Mi |
| market-simulation | 1 | 250m | 500m | 256Mi | 512Mi |
| settlement-adapter | 1 | 100m | 250m | 128Mi | 256Mi |
| Kafka broker (x3) | 3 | 1000m | 4000m | 4Gi | 8Gi |
| Redis shard (x3) | 3 | 250m | 1000m | 1Gi | 2Gi |
| PostgreSQL (x4) | 4 | 500m | 2000m | 1Gi | 4Gi |

These are starting points; §12 provides HPA scaling targets and ceiling analysis.

---

## 6. Strangler Fig Migration Approach

### 6.1 Four-Phase Plan

#### Phase 0: Foundation (Weeks 1–6)
**Goal**: Build infrastructure without changing any business logic

- Deploy Kubernetes cluster (all three regions) with Istio installed
- Deploy Kafka (Strimzi), Redis, monitoring stack (Prometheus, Grafana, Jaeger, OTel Collector)
- Deploy Liberty monolith as-is inside `daytrader-legacy` namespace — confirm it behaves identically to pre-K8s baseline
- Establish baseline benchmarks using DayTrader's own `TradeScenario` driver (§14)
- Add Istio sidecar to monolith pod; verify zero overhead impact within SLO (target <2% p99 latency increase from sidecar)
- Configure OTel auto-instrumentation agent on monolith JVM
- **Gate**: All baseline benchmarks pass; monolith p99 unchanged within 5% tolerance

#### Phase 1: Quote Service Extraction (Weeks 7–14)
**Goal**: Extract the highest-volume read service (40% of traffic) first to validate the pattern

- Implement `quote-service` (Spring Boot 3 / Quarkus): REST endpoints + WebSocket streaming + Redis cache
- Create `QUOTE` schema migration in new PostgreSQL instance; backfill via ETL from monolith DB
- Implement Debezium CDC connector to stream quote updates from monolith DB → Kafka `quote-updates` topic → new `quote-service` DB
- Configure Istio VirtualService: 5% → 25% → 50% → 90% → 100% traffic shift over 2-week ramp
- Canary analysis: automatic rollback if p99 quote latency > 50ms or error rate > 0.1%
- Disable quote logic in monolith (feature flag) once at 100%
- **Gate**: Quote service handles 100% of quote traffic; p99 read < 10ms (cached), <50ms (cache miss); streaming latency <100ms within region

#### Phase 2: Account Service Extraction (Weeks 15–20)
**Goal**: Extract account/auth domain to enable GDPR data residency isolation

- Implement `account-service`: REST CRUD + JWT issuance + GDPR erasure saga coordinator
- Configure EU-West node affinity for EU accounts (§8)
- Dual-write account mutations; reconciliation job validates consistency
- Migrate authentication: monolith delegates JWT validation to account-service via Istio mTLS
- Traffic shift: 10% → 50% → 100%
- **Gate**: Login p99 < 50ms; GDPR erasure request completes within 72h in test; zero cross-region PII leakage verified

#### Phase 3: Order + Portfolio Service Extraction (Weeks 21–30)
**Goal**: Migrate write-critical path; highest technical risk phase

- Implement `order-service` with outbox + Kafka event publishing
- Implement `portfolio-service` as CQRS read model
- Implement Settlement Adapter (§9)
- Run dual-write: orders written to both monolith DB and new `order-service` DB; reconciliation validates
- Introduce saga orchestration for order → holding → settlement pipeline
- Traffic shift for order endpoints: 1% → 5% → 20% → 50% → 100% (more conservative ramp due to financial write risk)
- **Gate**: Order throughput ≥ monolith baseline TPS; no order loss in chaos testing (random pod kill); settlement file exchange validates end-to-end

#### Phase 4: Decommission Monolith (Weeks 31–36)
**Goal**: Remove legacy application and shared database

- Verify 100% traffic on all services; no monolith routes remain in VirtualService
- Final reconciliation pass across all schemas; address any divergence
- Disable dual-write; decommission shared database
- Decommission `daytrader-legacy` namespace and Liberty monolith deployment
- Market Simulation service extracted from monolith benchmark servlets
- Performance regression suite run against fully-decomposed system
- **Gate**: All SLOs met; no shared DB dependencies; full chaos suite passes

### 6.2 Feature Flag Strategy

Feature flags control dual-write and traffic cut-over independently:

```
QUOTE_SERVICE_ENABLED=true         # route quote traffic to new service
ACCOUNT_SERVICE_ENABLED=true       # route account traffic
ORDER_SERVICE_ENABLED=false        # not yet migrated
ORDER_DUAL_WRITE=true              # write to both DBs simultaneously
```

Flags are managed via ConfigMap per namespace; changes are hot-reloaded without restart.

### 6.3 Rollback Procedure

At any phase, rollback to monolith is a single Istio VirtualService patch:
```bash
kubectl patch virtualservice trade-routing \
  --type merge \
  -p '{"spec":{"http":[{"route":[{"destination":{"host":"daytrader-monolith","port":{"number":9080}},"weight":100}]}]}}'
```
Target rollback time: < 60 seconds (Istio config propagation).

---

## 7. Real-Time Market Data Streaming

### 7.1 Architecture

```
Market Simulation Service
    │ publishes quote price updates
    ▼
Kafka Topic: quote-updates
    │ partition by symbol (ensures ordering per symbol)
    │
    ├── [US-East Consumer Group] → Quote Service US-East → Redis US-East → WebSocket clients
    ├── [EU-West Consumer Group] → Quote Service EU-West → Redis EU-West → WebSocket clients
    └── [APAC Consumer Group]   → Quote Service APAC   → Redis APAC   → WebSocket clients
```

### 7.2 Regional Topology

- Each region runs its own Kafka cluster (3 brokers)
- Kafka MirrorMaker 2 replicates `quote-updates` topic from the source region (US-East as primary) to EU-West and APAC with heartbeat monitoring
- Quote Service instances in each region are the sole consumers of their local `quote-updates` topic partition group
- Redis Cluster in each region is populated by the local Quote Service consumer

### 7.3 Latency Budget Breakdown (< 100ms intra-region target)

| Segment | Budget | Notes |
|---|---|---|
| Market Sim → Kafka broker (produce) | 5ms | Single-region, async produce with acks=1 |
| Kafka replication lag (cross-region MirrorMaker) | 20ms | P95 target; WAN link dependent |
| Kafka consumer poll interval | 10ms | `fetch.min.bytes=1`, `fetch.max.wait.ms=10` |
| Quote Service processing (cache write) | 5ms | Redis SETEX, in-region |
| WebSocket push to client | 10ms | Envoy proxy + kernel network stack |
| **Total intra-region** | **~30ms p50 / <80ms p99** | Within 100ms budget |
| **Cross-region (worst case)** | **~120ms p99** | Acceptable; not in SLO |

### 7.4 WebSocket Connection Management

- Each Quote Service pod handles up to 5,000 WebSocket connections (tuned via `server.tomcat.max-connections`)
- Subscriptions are stored in-memory per pod (not shared); the API gateway (Istio + sticky sessions by client IP) routes reconnects to the same pod within a session
- On pod termination (rolling update), clients receive a WebSocket close frame and reconnect within 2s
- Total connection capacity: 3 pods × 5,000 = 15,000 concurrent streaming clients per region

---

## 8. GDPR Compliance Architecture

### 8.1 Data Residency

EU user data (account profiles, trading history, holdings) must reside in EU-West data centers.

**Implementation**:
- Account Service pods in EU-West run on node pool labeled `topology.kubernetes.io/region=eu-west-1`
- NodeAffinity rules enforce EU pod placement for `account-service` and `portfolio-service` deployments tagged `gdpr-zone: eu`
- Kafka topic `account-events-eu` uses a dedicated partition assignment pinned to EU-West brokers via `TopicPartitionReplicaAssignment`
- PostgreSQL for EU accounts runs on EU-West nodes with storage encrypted at rest (AES-256) and backup retention in EU-West S3 only
- Cross-region calls involving EU PII are blocked at Istio AuthorizationPolicy level; only pseudonymized identifiers (account IDs) cross regional boundaries

### 8.2 Right to Erasure (Article 17 GDPR)

**Erasure Saga Flow**:

```
Client → DELETE /accounts/{id}
    │
    ▼
Account Service
  1. Validates erasure eligibility (no pending orders, no open positions)
  2. Pseudonymizes account record (replaces PII with hash)
  3. Publishes erasure-request event to Kafka: { accountId, requestedAt, requestId }
  4. Returns 202 Accepted with requestId
    │
    ▼
Erasure Coordinator (within Account Service)
  Sends commands to each service via erasure-request topic:
  - Order Service: anonymize order history for accountId
  - Portfolio Service: delete holdings for accountId
  - Market Simulation: remove any account references
  Each service publishes erasure-confirmed or erasure-failed to erasure-results topic
    │
    ▼
Erasure Monitor
  Tracks completion state per service
  SLA: all confirmations within 24h (hard deadline 72h per GDPR)
  On timeout: alerts DPO, triggers manual review workflow
    │
    ▼
Account Service marks erasure complete; audit log entry created
Client can poll GET /erasure-requests/{requestId} for status
```

**Immutable log challenge**: Kafka logs are immutable; records containing PII cannot be deleted from the stream. Mitigation:
- Events on PII-containing topics are encrypted with a per-account envelope key stored in a Key Management Service (KMS)
- On erasure, the KMS key for that account is destroyed, rendering historical events in Kafka permanently unreadable ("crypto-shredding")
- Kafka topic retention for PII topics set to 90 days maximum (minimize erasure blast radius)

### 8.3 Right to Access (Article 15 GDPR)

- `GET /accounts/{id}/data-export` aggregates account + order + holdings data and returns a structured JSON export
- Response assembled synchronously from Account Service DB and via Kafka read-replay of order/portfolio events for that account ID
- SLO: < 30 seconds for full export (background job for large histories)

---

## 9. COBOL Settlement Adapter

### 9.1 Existing Interface

The COBOL settlement system processes end-of-day trades via fixed-width flat files:
- **Input**: Settlement instruction file, one record per trade, fields at fixed byte positions (account, symbol, quantity, price, trade_date, settlement_date)
- **Output**: Settlement confirmation file, fixed-width, one record per trade (status: SETTLED, FAILED, PENDING)
- **Schedule**: Batch runs at 17:00 EST; files exchanged via shared NFS mount

### 9.2 Adapter Architecture

```
Order Service
    │ publishes: order-events (EXECUTED orders only)
    ▼
Kafka Topic: settlement-commands
    │
    ▼
Settlement Adapter Service (Kubernetes CronJob: 16:45 EST daily)
    │
    ├── 1. Consume all settlement-commands since last run
    ├── 2. Marshal records to fixed-width format (Java FixedFormatLibrary)
    ├── 3. Write input file to NFS: /settlement/input/YYYYMMDD.dat
    ├── 4. COBOL batch job runs at 17:00 (external, unmanaged)
    ├── 5. Poll NFS for output file: /settlement/output/YYYYMMDD.dat (timeout: 4h)
    ├── 6. Parse output records; publish settlement-results to Kafka
    └── 7. Order Service consumes settlement-results; updates order status (SETTLED/FAILED)
```

### 9.3 Error Handling and Resilience

- **File not produced by COBOL within 4h**: alert + dead-letter the pending settlement commands; human intervention required for manual settlement reconciliation
- **Partial failures** (some records FAILED): Order Service publishes compensation events; account balance adjustments reversed via saga compensating transactions
- **Duplicate detection**: each settlement record carries a `trade_id` (order UUID hashed to 10-char alphanumeric for COBOL fixed-width); idempotency key prevents double-settlement
- **Dual-write during migration**: Phase 3 runs old monolith settlement path in parallel with adapter; results are reconciled to detect discrepancies before full cut-over

### 9.4 Fixed-Width Record Schema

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
TRADE_ID         62     10      Alphanums Idempotency key
FILLER           72     9       Alpha     Spaces (reserved)
─────────────────────────────────────────────────────
TOTAL                   80      bytes per record
```

---

## 10. Observability Stack

### 10.1 Metrics

- **Prometheus** scrapes all services via Istio sidecar `/metrics` + application `/actuator/prometheus`
- **Key metrics per service**:
  - `http_server_requests_seconds` (p50/p95/p99, by endpoint and status code)
  - `kafka_consumer_lag_sum` (per consumer group, per topic)
  - `db_connection_pool_active` / `db_connection_pool_timeout_total`
  - `cache_hit_ratio` (Redis, Quote Service)
  - `order_processing_duration_seconds`
  - `websocket_sessions_active`

### 10.2 Distributed Tracing

- **OpenTelemetry SDK** instrumented in each service (Java agent for Spring Boot, native for Quarkus)
- **Istio** propagates `x-b3-traceid` / `traceparent` headers automatically via Envoy
- Services must **forward these headers** on any downstream call (documented in service development guide)
- **Jaeger** (or Grafana Tempo) stores traces; retention 7 days
- **Sampling**: 100% for error traces, 1% for success traces, 100% during load test windows

### 10.3 Log Aggregation

- Structured JSON logs (Logback JSON encoder) shipped via Fluentbit DaemonSet to Elasticsearch/OpenSearch
- Correlation ID (`trace_id`) included in every log line for cross-service correlation
- GDPR note: logs must NOT contain PII fields; account IDs (opaque UUIDs) are acceptable

### 10.4 Alerting

| Alert | Threshold | Action |
|---|---|---|
| Quote p99 > 80ms (intra-region) | 5 min sustained | PagerDuty P2 |
| Quote p99 > 100ms | 1 min | PagerDuty P1 |
| Order error rate > 0.5% | 5 min | PagerDuty P1 |
| Kafka consumer lag > 10,000 | 10 min | Auto-scale consumer pods |
| Settlement file not found at T+4h | — | PagerDuty P1 + DPO notification |
| GDPR erasure SLA > 48h | — | Automatic DPO alert |

---

## 11. Performance Analysis: Time Behavior & Resource Utilization

### 11.1 Request Latency Targets (SLOs)

| Service / Endpoint | p50 target | p95 target | p99 target | p99.9 target |
|---|---|---|---|---|
| `GET /quotes/{symbol}` (cache hit) | 2ms | 5ms | 10ms | 25ms |
| `GET /quotes/{symbol}` (cache miss) | 15ms | 30ms | 50ms | 100ms |
| Quote WebSocket push latency | 5ms | 20ms | 80ms | 100ms |
| `POST /accounts/login` | 15ms | 30ms | 50ms | 150ms |
| `GET /portfolios/{id}` | 10ms | 30ms | 80ms | 200ms |
| `POST /orders` (accepted, async) | 20ms | 50ms | 100ms | 250ms |
| Order event → portfolio update | 50ms | 100ms | 300ms | 1000ms |

### 11.2 Time Behavior Under Load

#### Quote Service

The Quote Service is the most latency-sensitive component. Its time behavior can be modeled as:

```
T_quote = T_redis_lookup + T_network_proxy

T_redis_lookup:
  - Cache hit rate target: 95%+ for hot symbols (top 100 by volume)
  - Redis RTT: ~0.5ms (intra-cluster)
  - Cache miss: Postgres query ~5ms + Redis SET ~0.5ms

T_network_proxy (Istio Envoy sidecar):
  - Adds ~0.5–1ms per hop under normal load
  - Increases to 2–5ms under high concurrency (>500 RPS per pod) due to Envoy listener queue

Degradation pattern under sustained overload:
  - At 800 RPS/pod: p99 climbs to ~15ms (still within SLO)
  - At 1200 RPS/pod: Redis connection pool saturation; p99 climbs to 50–80ms
  - At 1500 RPS/pod: Circuit breaker triggers; 50% of requests return 503 (acceptable — fail fast)
```

**Recommendation**: Scale out at 600 RPS/pod (70% of the 800 RPS safe ceiling), triggered by HPA.

#### Order Service

Order placement involves multiple synchronous steps, each with latency cost:

```
T_order = T_auth_validation + T_quote_lookup + T_db_write + T_outbox_write + T_response

Component latencies (p99 estimates):
  T_auth_validation:  5ms   (JWT decode, local key cache)
  T_quote_lookup:    10ms   (synchronous call to Quote Service; within cluster)
  T_db_write:        15ms   (Postgres write; includes index update on ORDERS table)
  T_outbox_write:     5ms   (same transaction as order write)
  T_response:         2ms   (serialization + Envoy)
  ─────────────────────────
  Total p99 sync:    37ms   (well within 100ms SLO)

Async path (order event → portfolio update):
  T_kafka_publish:   10ms   (acks=1)
  T_consumer_poll:   10ms   (fetch interval)
  T_portfolio_db:    10ms
  ─────────────────────────
  Total async p99:   ~80ms  (within 300ms target)
```

Under bursty load (DayTrader benchmark: synchronized traders all placing orders simultaneously):
- PostgreSQL connection pool exhaustion is the primary failure mode (see §13)
- Kafka producer backpressure is the secondary failure mode

#### Account Service

Login involves Argon2 password verification:
- Argon2id (m=65536, t=2, p=1): ~80ms on a modern CPU core
- This is intentionally slow for security; it means CPU is the primary scaling constraint for login
- At 50 concurrent logins/pod: 50 × 80ms = 4 CPU-seconds/second = 4 CPU cores needed for login alone
- **Sizing implication**: Account Service must be CPU-provisioned for peak login rate, not request rate

**Recommendation**: Separate login endpoint pods from profile read pods (via Kubernetes Deployment split) if login RPS is consistently > 10/pod.

### 11.3 Resource Utilization Profiles

#### CPU Utilization Patterns

| Service | Idle CPU | Baseline Load CPU | Peak Load CPU | CPU Bottleneck |
|---|---|---|---|---|
| Quote Service | 2% | 15% | 60% | Envoy proxy contention at >1000 RPS |
| Order Service | 3% | 20% | 70% | DB connection wait (blocking threads) |
| Account Service | 2% | 10% | 80%+ | Argon2 hashing (CPU-bound) |
| Portfolio Service | 1% | 8% | 40% | Kafka consumer deserialization |
| Kafka broker | 5% | 25% | 70% | Page cache misses on large consumer lag |

#### Memory Utilization Patterns

| Service | JVM Heap | Off-Heap | Key Memory Consumer |
|---|---|---|---|
| Quote Service | 256–512Mi | 128Mi (Redis client) | Quote object cache in JVM heap |
| Order Service | 256–512Mi | 64Mi | In-flight order maps |
| Account Service | 128–256Mi | 32Mi | JWT key cache |
| Kafka broker | 2–6Gi | OS page cache (4–8Gi) | Log segment page cache — critical |

**Critical Redis memory sizing**:
- 10,000 stock symbols × ~200 bytes per Quote object = ~2Mi (trivially small)
- WebSocket subscription maps: 15,000 connections × ~500 bytes = ~7.5Mi per pod
- Redis memory limit (2Gi) is ample; key risk is eviction policy — set `maxmemory-policy allkeys-lru`

---

## 12. Capacity Planning

### 12.1 DayTrader Benchmark Workload Profile

DayTrader's benchmark driver (`TradeScenario`) simulates:
- **Nominal**: 50 concurrent users, random think time 0–1s
- **Stress**: 200 concurrent users, zero think time
- **Spike**: 500 concurrent users, burst for 60 seconds

For production extrapolation, the following assumptions are used:
- Market open (09:30–10:00 EST): 3x nominal RPS (trading rush)
- Market close (15:45–16:00 EST): 2x nominal RPS
- Off-hours: 0.1x nominal (account access, portfolio review)

### 12.2 RPS Sizing per Service

Based on the traffic mix from §2.3 and a nominal 500 RPS total system throughput:

| Service | Nominal RPS | Peak RPS (3x) | Pods (nominal) | Pods (peak) | HPA trigger |
|---|---|---|---|---|---|
| Quote Service | 200 | 600 | 3 | 9 | CPU > 60% OR RPS > 600 |
| Order Service | 190 | 570 | 3 | 9 | CPU > 60% OR pending_orders > 500 |
| Account Service | 35 | 105 | 2 | 4 | CPU > 70% |
| Portfolio Service | 70 | 210 | 2 | 6 | CPU > 60% |
| Market Simulation | N/A | N/A | 1 | 1 (isolated) | Manual |

### 12.3 Kafka Throughput Capacity

Each Kafka broker can sustain approximately:
- 50–100 MB/s write throughput (network + disk bound)
- `quote-updates` topic: 10,000 symbols × 1 update/100ms = 100 msgs/s = ~20 KB/s (trivially small)
- `order-events` topic: 570 orders/s peak × 500 bytes/event = ~285 KB/s per region
- Total Kafka load per broker: well under 1 MB/s — **Kafka is not a bottleneck at this scale**

The Kafka cluster would need re-sizing at ~50,000 RPS system-wide (500× current assumed peak), making it a non-concern for DayTrader's scale.

### 12.4 Database Connection Pool Sizing

This is the primary scaling constraint for Order and Account services.

**PostgreSQL max connections**: 200 (default Liberty/PgBouncer recommendation)

**Per-pod connection pool (HikariCP)**:
- Order Service: min=5, max=20 connections/pod
- At 9 pods peak: 9 × 20 = 180 connections (within 200 limit with 10% headroom)
- **Risk**: at 10+ pods, connection limit is exceeded → use PgBouncer (connection pooler) in transaction mode

**PgBouncer sizing** (recommended for all services):
- Deploy as sidecar or dedicated pod per DB
- PgBouncer can multiplex 1000+ application connections onto 20 server connections
- Adds ~0.5ms latency per query (connection hand-off)

### 12.5 HPA Configuration (Quote Service Example)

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
        averageValue: "600"
  behavior:
    scaleUp:
      stabilizationWindowSeconds: 30   # scale up fast (trading spikes)
      policies:
      - type: Pods
        value: 3
        periodSeconds: 60
    scaleDown:
      stabilizationWindowSeconds: 300  # scale down slowly (avoid flapping)
```

KEDA (Kubernetes Event Driven Autoscaler) should be used for Order Service with Kafka lag as the scaling metric:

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

---

## 13. Bottlenecks and Scalability Ceilings

### 13.1 Identified Bottlenecks (Ranked by Impact)

#### BN-1: PostgreSQL Connection Exhaustion (CRITICAL)

**Description**: Under peak load with horizontal pod scaling, the aggregate connection count from all service pods can exceed PostgreSQL's `max_connections`. This is a hard ceiling that causes connection timeouts across ALL services sharing a DB instance.

**Impact**: Order Service at 10 pods × 20 connections = 200 connections = exactly at the limit. Any additional scaling is impossible without connection pooling infrastructure.

**Mitigation**:
1. Deploy PgBouncer in transaction mode per database (mandatory before Phase 3)
2. Set `max_connections = 500` on PostgreSQL (requires restart; plan during Phase 0)
3. Tune HikariCP: reduce `maximumPoolSize` to 10 per pod; accept slightly higher query wait time
4. Monitor `db_connection_pool_pending_threads` — alert before saturation

**Scalability ceiling without mitigation**: ~9 pods per service
**Scalability ceiling with PgBouncer**: effectively unlimited (PgBouncer can handle 10,000+ client connections)

#### BN-2: Quote WebSocket Fanout at Market Open (HIGH)

**Description**: At market open, thousands of active WebSocket clients all request real-time quote streaming simultaneously. The Quote Service must fan out each Kafka message to all interested subscribers. With 15,000 concurrent connections across 3 pods, each quote update triggers 5,000 WebSocket write operations per pod.

**Impact**: At 100 quote updates/second (10ms update interval per symbol, 100 active symbols), each pod performs 500,000 WebSocket write operations/second. At ~1µs per async write, this is 500ms of CPU per second — CPU saturation.

**Mitigation**:
1. Coalesce updates: batch WebSocket pushes every 50ms (20 Hz) rather than per-Kafka-message
2. Use subscription filtering: only push updates for symbols the client has subscribed to (reduces fanout by ~10×)
3. Implement backpressure: if client WebSocket buffer fills, drop updates and send a "snapshot requested" signal
4. Target: 15,000 connections × 10 active symbols per client × 20 updates/sec = 3M pushes/sec across 3 pods = 1M pushes/pod/sec → requires ~5 CPU cores per pod for pure I/O

**Scalability ceiling without mitigation**: ~3,000 WebSocket clients per pod
**Scalability ceiling with coalescing + filtering**: ~15,000 clients per pod

#### BN-3: Envoy Sidecar CPU Overhead at High RPS (MEDIUM)

**Description**: Each Istio Envoy sidecar adds CPU overhead. At 1,000 RPS per pod, Envoy consumes ~0.5 CPU cores for mTLS + header manipulation + metrics collection.

**Impact**: At 3 pods × 3 services, Envoy overhead = ~4.5 CPU cores cluster-wide at peak. This is non-trivial in tight resource budgets.

**Mitigation**:
1. Use Istio ambient mode (sidecar-less) for high-throughput services (available in Istio 1.22+)
2. Disable mTLS for intra-service calls where all pods are in the same namespace (trust-on-namespace policy)
3. Sample metrics collection: reduce Prometheus scrape interval to 30s for high-cardinality services

**Scalability ceiling**: Envoy does not hard-cap RPS; it linearly consumes CPU. Plan CPU limits with 30% Envoy overhead budget.

#### BN-4: Kafka MirrorMaker 2 Cross-Region Lag (MEDIUM)

**Description**: Cross-region replication of `quote-updates` via MirrorMaker 2 introduces variable lag depending on WAN link quality. At peak throughput (100 messages/second), WAN congestion can push MirrorMaker lag above the 100ms streaming SLO.

**Impact**: EU-West and APAC regions receive stale quote data, violating the <100ms intra-region streaming requirement. (Note: the SLO is intra-region; cross-region lag does not directly violate it, but delays in regional cache refresh do.)

**Mitigation**:
1. Pin Market Simulation (quote price generator) in US-East; EU-West and APAC quote services consume from their local MirrorMaker replicas
2. Monitor `kafka_mirrormaker_replication_latency_ms` per region; alert at 70ms (70% of budget)
3. If WAN link quality is insufficient, deploy a separate Market Simulation instance per region (quote prices diverge slightly — acceptable for benchmark purposes)

#### BN-5: Argon2 Login CPU Saturation at Market Open (LOW–MEDIUM)

**Description**: DayTrader benchmark simulates all traders logging in at start of a benchmark run — a synchronized login spike. Argon2id at the recommended parameters requires ~80ms CPU time per login on a modern core.

**Impact**: At 100 simultaneous logins, Account Service needs 8 CPU cores dedicated to hashing for that burst. With a CPU limit of 1000m (1 core) per pod, logins queue up with p99 latency of 100 × 80ms / 1 core = 8 seconds — catastrophically over the 50ms SLO.

**Mitigation**:
1. Rate-limit `/accounts/login` to 10 RPS per pod (with appropriate retry-after headers)
2. Pre-warm login cache: after successful login, cache the JWT for 15 minutes (client re-login within session reuses cached JWT without re-hashing)
3. Scale Account Service pods specifically for benchmark login bursts (event-driven via KEDA + custom metric from Prometheus)
4. Consider reducing Argon2 parameters (m=16384, t=1) for benchmark/test environments while keeping strong parameters for production

---

## 14. Missing Benchmarks and Measurement Gaps

Before migration begins, the following benchmarks must be established as regression baselines. Without these, it is impossible to verify that the microservices system is non-regressing.

### 14.1 Required Pre-Migration Benchmarks (Phase 0 Gate)

| Benchmark | Tool | Duration | Key Metrics to Capture |
|---|---|---|---|
| **B1: DayTrader TradeScenario (nominal)** | DayTrader built-in benchmark driver | 30 min | Total TPS, per-operation p50/p95/p99 latency, error rate |
| **B2: DayTrader TradeScenario (stress)** | DayTrader built-in | 10 min | Same as B1 at 4x load |
| **B3: Quote read throughput** | Gatling/k6 (read-only scenario) | 10 min | Max sustainable RPS before p99 > 50ms |
| **B4: Order write throughput** | Gatling (buy/sell mix) | 10 min | Max TPS before error rate > 0.1% |
| **B5: Login burst** | k6 (ramp 0→100 logins in 5s) | 5 min | p99 login latency, CPU spike |
| **B6: WebSocket connection scale** | custom WS load client | 15 min | Max connections before message delivery drops |
| **B7: DB connection pool saturation** | pgbench + app concurrent | 5 min | Connection wait time, connection refused rate |
| **B8: Settlement file round-trip** | manual/scripted test | 1 run | End-to-end latency: order placed → settlement file written → confirmation read |

### 14.2 Measurement Gaps in Current DayTrader Benchmark Suite

The standard DayTrader benchmark (`TradeScenario`) measures **throughput only** (transactions per second). It does NOT measure:

1. **Tail latency (p99/p99.9)**: The benchmark reports average latency and max, but not percentiles. This means slow outlier requests (e.g., GC pauses, lock contention) are invisible. **Gap mitigation**: Wrap benchmark driver in OTel or use Gatling with HDR histogram reporting.

2. **Memory leak detection**: The benchmark runs for short durations (< 30 min). JVM heap growth over hours is not measured. **Gap mitigation**: Run a 4-hour soak test and monitor JVM heap with `process_resident_memory_bytes` Prometheus metric.

3. **Connection pool behavior under database failover**: DayTrader does not test DB primary failover. **Gap mitigation**: Add chaos test: kill Postgres primary during active benchmark; measure reconnection time and request error rate.

4. **WebSocket behavior under pod rolling restart**: No existing test for WebSocket client reconnection during pod rotation. **Gap mitigation**: k6 websocket test + `kubectl rollout restart deployment/quote-service` during test run; measure reconnect time distribution.

5. **Kafka consumer lag under sustained load**: The benchmark does not exercise the async event pipeline. **Gap mitigation**: Order-heavy load test (100% buy/sell mix) for 30 minutes; measure Portfolio Service read model staleness via `portfolio_last_event_ts` vs `order_created_ts`.

6. **Cross-region streaming latency**: No existing measurement of US-East → EU-West quote propagation latency. **Gap mitigation**: Deploy a probe in EU-West that subscribes to WebSocket quotes and records receipt timestamp vs. the embedded `quote_at` timestamp from Kafka message; alert P99 > 80ms.

7. **GDPR erasure completion time under load**: Erasure saga performance under concurrent normal traffic not tested. **Gap mitigation**: Run 10 concurrent erasure requests during a nominal TradeScenario run; measure time-to-completion for each.

8. **Settlement adapter end-to-end latency**: Fixed-width file exchange timing has never been measured in the new architecture. **Gap mitigation**: Synthetic settlement test: inject 100 orders into Kafka, trigger adapter manually, measure file-write-to-confirmation latency.

### 14.3 Benchmark Automation

All benchmarks must be:
- **Automated**: run in CI/CD on every merge to `main` (B1, B3, B4 at reduced scale)
- **Stored**: results committed to `benchmarks/` directory with timestamp and git SHA
- **Compared**: automated regression detection (> 10% p99 increase triggers build failure)
- **Integrated with OTel**: benchmark runs tagged with `benchmark=true` label; traces/metrics queryable post-run

---

## 15. Risk Mitigation

### 15.1 Risk Register

| Risk | Probability | Impact | Mitigation |
|---|---|---|---|
| R1: Data divergence during dual-write | Medium | Critical | Hourly reconciliation job; automated alerts on divergence; dual-write read-back validation |
| R2: Kafka consumer lag exceeds SLO during migration | Medium | High | Dedicated consumer groups per phase; lag monitoring with auto-scale |
| R3: COBOL system unavailable on settlement day | Low | Critical | Dead-letter queue with manual settlement fallback; DBA runbook |
| R4: GDPR erasure saga partial failure | Medium | High | Compensating retry with exponential backoff; DPO alert on 48h+ pending erasures |
| R5: Istio sidecar upgrade breaks services | Medium | Medium | Canary Istio upgrades in staging; immediate rollback path via feature flag |
| R6: Login latency SLO breach at market open | High | Medium | Pre-warm JWT cache; rate limiting; scale Account Service pre-market via CronJob |
| R7: Cross-region streaming latency exceeds 100ms | Medium | Medium | Per-region simulation instances as fallback; MirrorMaker SLA monitoring |
| R8: PostgreSQL connection pool exhaustion | High | Critical | PgBouncer mandatory before Phase 3; connection count alerting |
| R9: Settlement adapter double-settlement | Low | Critical | Idempotency keys; reconciliation with COBOL output file; automated audit |
| R10: Phase 3 order data loss during cut-over | Low | Critical | Extended dual-write period (4 weeks); reconciliation before cut-over; automated rollback trigger |

### 15.2 Chaos Engineering Plan

Starting Phase 2, a weekly chaos experiment schedule is run in a dedicated staging cluster:

| Experiment | Target | Expected Behavior |
|---|---|---|
| Pod kill (random) | Quote Service | Auto-restart within 30s; p99 < 100ms during restart |
| DB primary failover | Order PostgreSQL | HikariCP reconnects within 10s; < 0.1% orders lost |
| Kafka broker down (1 of 3) | Kafka | Consumer rebalance within 60s; no message loss |
| Network partition (region) | US-East ↔ EU-West | EU-West serves stale quotes (cached); no cross-region calls fail |
| CPU throttle (80%) | Account Service | Login p99 increases; login rate limiter activates; no cascading failure |
| Memory pressure | Portfolio Service | JVM GC increases; p99 latency spike < 500ms; no OOM crash |

---

## 16. Implementation Sequencing

### 16.1 Timeline Summary

```
Week  1- 6:  Phase 0 — Infrastructure foundation + baseline benchmarks
Week  7-14:  Phase 1 — Quote Service extraction + regional streaming
Week 15-20:  Phase 2 — Account Service extraction + GDPR architecture
Week 21-30:  Phase 3 — Order + Portfolio + Settlement Adapter
Week 31-36:  Phase 4 — Monolith decommission + final performance validation
```

### 16.2 Critical Path

The critical path is:

**Phase 0 (benchmarks)** → **Phase 1 (Quote)** → **Phase 2 (Account)** → **Phase 3 (Order + Settlement)** → **Phase 4 (decommission)**

Phase 3 is the highest-risk gate. Order Service extraction cannot begin until:
- PgBouncer is deployed and tested (BN-1 mitigation)
- Settlement Adapter is tested end-to-end in staging (R3 mitigation)
- GDPR erasure saga is functional (prerequisite for order history erasure)

### 16.3 Team Structure Recommendation

| Team | Responsibility | Phase |
|---|---|---|
| Platform Team | K8s cluster, Istio, Kafka, Prometheus, PgBouncer | Phase 0 (all phases ongoing) |
| Quote Team | Quote Service, Redis, WebSocket streaming, MirrorMaker | Phase 1 |
| Identity Team | Account Service, JWT, GDPR erasure saga | Phase 2 |
| Order Team | Order Service, Portfolio Service, outbox/CQRS | Phase 3 |
| Legacy Integration Team | Settlement Adapter, COBOL bridge, dual-write | Phase 3 |
| QA / Chaos Team | Benchmarks, chaos experiments, canary analysis | All phases |

---

## 17. Definition of Done

The migration is complete when ALL of the following hold:

- [ ] All six microservices deployed and serving 100% of production traffic
- [ ] Monolith deployment removed from Kubernetes cluster
- [ ] Shared database decommissioned; no cross-service DB queries
- [ ] All SLOs met under nominal and 3x peak load (verified by automated benchmark suite)
- [ ] Quote streaming latency < 100ms intra-region (verified by regional probes)
- [ ] GDPR erasure saga completes within 24h in production load test
- [ ] Settlement Adapter processes end-of-day file exchange without errors for 5 consecutive trading days
- [ ] PgBouncer deployed for all databases; connection pool exhaustion test passes
- [ ] WebSocket client scale test: 15,000 concurrent connections with < 100ms p99 delivery
- [ ] Chaos suite passes: pod kill, DB failover, Kafka broker failure, network partition
- [ ] All benchmarks (B1–B8) within 10% of monolith baseline
- [ ] Distributed tracing operational (p99 trace completeness > 99%)
- [ ] GDPR data residency verified (EU PII does not replicate outside EU-West)
- [ ] OTel metrics, alerts, and runbooks in place and tested with on-call team

---

## Appendix A: Technology Version Matrix

| Component | Technology | Version |
|---|---|---|
| Service framework | Quarkus | 3.9 (LTS) |
| JVM | Eclipse Temurin | 21 (LTS) |
| Container runtime | containerd | 1.7+ |
| Kubernetes | Kubernetes | 1.31+ |
| Service mesh | Istio | 1.23+ |
| Message broker | Apache Kafka (Strimzi) | 3.8 |
| Cache | Redis | 7.4 |
| Database | PostgreSQL | 16 |
| Connection pool | PgBouncer | 1.23 |
| Tracing | Jaeger / Grafana Tempo | 2.x |
| Metrics | Prometheus + Grafana | 2.x / 11.x |
| Log aggregation | OpenSearch + Fluentbit | 2.x |
| OTel SDK | OpenTelemetry Java Agent | 2.x |
| Autoscaling | KEDA | 2.15 |
| Chaos engineering | Chaos Mesh | 2.7 |

---

## Appendix B: Key Architectural Decisions

| ADR | Decision | Rationale |
|---|---|---|
| ADR-001 | Quarkus over Spring Boot | Native compile reduces memory footprint by ~40%; faster startup for HPA scale-up |
| ADR-002 | Outbox pattern over 2PC | Eliminates distributed transactions; Kafka guarantees at-least-once; idempotency keys handle duplicates |
| ADR-003 | Crypto-shredding for Kafka GDPR | Kafka logs are immutable; key destruction is the only viable erasure mechanism |
| ADR-004 | PgBouncer mandatory before Phase 3 | Connection pool exhaustion is a hard scalability ceiling; must be resolved before high-write-load migration |
| ADR-005 | Istio ambient mode for Quote Service | Sidecar overhead at 1000+ RPS is significant; ambient mode reduces CPU cost by ~30% |
| ADR-006 | KEDA for Order Service scaling | CPU/memory metrics lag actual demand; Kafka consumer lag is a leading indicator of load |
| ADR-007 | MirrorMaker 2 over cross-cluster consumers | MirrorMaker 2 provides offset translation, allowing consumer groups to fail over across regions |

---

*Sources consulted:*
- [IBM Mono2Micro: Transform monolithic Java applications into microservices](https://developer.ibm.com/tutorials/transform-monolithic-java-applications-into-microservices-with-the-power-of-ai/)
- [Strangler Fig Pattern on Kubernetes (oneuptime.com)](https://oneuptime.com/blog/post/2026-02-17-how-to-implement-the-strangler-fig-pattern-to-migrate-monoliths-to-microservices-on-gke/view)
- [Decompose monoliths into microservices using CQRS and event sourcing (AWS)](https://docs.aws.amazon.com/prescriptive-guidance/latest/patterns/decompose-monoliths-into-microservices-by-using-cqrs-and-event-sourcing.html)
- [Event Sourcing, CQRS and Micro Services: Real FinTech Example](https://dev.to/lukasniessen/event-sourcing-cqrs-and-micro-services-real-fintech-example-from-my-consulting-career-1j9b)
- [GDPR Article 17 – Right to Erasure](https://gdpr-info.eu/art-17-gdpr/)
- [Architecting for Compliance: GDPR in Distributed Systems](https://developersvoice.com/blog/secure-coding/architecting-for-compliance/)
- [EDPB Report on Right to Erasure Challenges (2026)](https://www.edpb.europa.eu/news/news/2026/edpb-identifies-challenges-hindering-full-implementation-right-erasure_en)
- [From Mainframe to Microservice: Modernizing COBOL Data Processing](https://dev.to/semperfitodd/from-mainframe-to-microservice-modernizing-cobol-data-processing-blf)
- [Istio Distributed Tracing](https://istio.io/latest/docs/tasks/observability/distributed-tracing/)
- [Kubernetes Microservices Monitoring with OpenTelemetry](https://uptrace.dev/blog/kubernetes-microservices-monitoring)
