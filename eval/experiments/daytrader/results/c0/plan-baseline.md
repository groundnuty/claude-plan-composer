# Plan

## DayTrader 7 — Monolith-to-Microservices Migration Plan

**Version**: 1.0 (Baseline)
**Date**: 2026-03-18
**Classification**: Architecture / Migration

---

## Table of Contents

1. [Executive Summary](#executive-summary)
2. [Current Architecture Analysis](#current-architecture-analysis)
3. [Target Architecture: Service Decomposition](#target-architecture-service-decomposition)
4. [Data Strategy](#data-strategy)
5. [Real-Time Market Data Streaming](#real-time-market-data-streaming)
6. [GDPR Compliance Architecture](#gdpr-compliance-architecture)
7. [COBOL Settlement Adapter Layer](#cobol-settlement-adapter-layer)
8. [Deployment Platform: Kubernetes + Istio](#deployment-platform-kubernetes--istio)
9. [Zero-Downtime Migration Strategy (Strangler Fig)](#zero-downtime-migration-strategy-strangler-fig)
10. [Observability Stack](#observability-stack)
11. [Implementation Sequencing (Phases)](#implementation-sequencing-phases)
12. [Risk Register and Mitigation](#risk-register-and-mitigation)
13. [Success Metrics and Exit Criteria](#success-metrics-and-exit-criteria)

---

## Executive Summary

Apache DayTrader 7 is a Java EE 7 online stock-trading benchmark application running on OpenLiberty. Its current architecture is a tightly coupled EAR composed of EJBs, JPA entities, JMS message-driven beans, JAX-RS endpoints, and JSPs — all sharing a single relational database.

This plan decomposes the monolith into **six independently deployable microservices** using Domain-Driven Design (DDD) bounded contexts as the decomposition unit, delivered via the **Strangler Fig pattern** to ensure zero trading downtime throughout the transition. The plan additionally addresses four hard constraints that go beyond standard decomposition:

- **Sub-100 ms real-time market-data streaming** to three regional data centers (US-East, EU-West, APAC)
- **GDPR data residency + right-to-erasure** for EU accounts
- **COBOL settlement adapter** bridging a fixed-width batch file exchange
- **Full Kubernetes + Istio** target with circuit breakers, distributed tracing (OpenTelemetry), and health checks

Migration is structured in **five sequential phases** spanning approximately 18 months, with clear roll-back checkpoints at each phase boundary.

---

## Current Architecture Analysis

### Module Inventory

| Module | Role | Key Technologies |
|---|---|---|
| `daytrader-ee7-ejb` | Core business logic, entity beans, trade operations | EJB 3.2, JPA 2.1, JMS/MDB, CMT transactions |
| `daytrader-ee7-web` | Presentation + REST API | Servlets, JSPs, JAX-RS, WebSockets, CDI |
| `daytrader-ee7-wlpcfg` | Server configuration | OpenLiberty server.xml, datasource config |
| `daytrader-ee7` | Parent build orchestration | Maven EAR aggregator |
| `sample.daytrader7` | Root project / entry point | Maven wrapper |

### Business Domains (Bounded Contexts)

The EJB module contains six identifiable bounded contexts, currently tangled through direct Java method calls and shared JPA `EntityManager`:

1. **Account** — user registration, login, profile management, balance
2. **Portfolio** — holding positions, P&L tracking per account
3. **Quote** — real-time stock price data, market data feeds
4. **Order** — buy/sell order lifecycle (OPEN → PROCESSING → COMPLETED/CANCELLED)
5. **Market Simulation** — auto-generates trades for benchmarking
6. **Benchmarking / Admin** — database population, performance measurement, reset

### Shared Database Schema (Key Tables)

```
ACCOUNTPROFILE (profile_userid PK, address, email, ...)
ACCOUNT       (accountid PK, profile_userid FK, balance, ...)
HOLDING       (holdingid PK, account_accountid FK, quote_symbol FK, ...)
QUOTE         (symbol PK, price, volume, change, ...)
ORDERS        (orderid PK, account_accountid FK, holding_holdingid FK, ...)
```

### Current Pain Points

- **Deployment coupling**: any change requires full EAR rebuild and redeploy
- **Scaling limitation**: quote reads (very high frequency) share resources with order writes
- **Database contention**: QUOTE table hot-spot under high read + write load
- **Fault propagation**: a buggy order processing EJB can saturate all threads, denying service to quote lookups
- **Regulatory risk**: EU user data co-mingled with US data in a single DB instance

---

## Target Architecture: Service Decomposition

### Six Microservices

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                          API Gateway / Ingress (Istio)                       │
└────────────┬──────────────┬──────────────┬──────────────┬───────────────────┘
             │              │              │              │
    ┌────────▼─────┐ ┌──────▼──────┐ ┌────▼──────┐ ┌────▼──────────┐
    │  Account     │ │  Portfolio  │ │   Quote   │ │    Order      │
    │  Service     │ │  Service    │ │  Service  │ │  Processing   │
    │              │ │             │ │           │ │  Service      │
    │ - register   │ │ - holdings  │ │ - prices  │ │ - buy/sell    │
    │ - login      │ │ - P&L       │ │ - history │ │ - lifecycle   │
    │ - profile    │ │ - positions │ │ - stream  │ │ - settlement  │
    │ - balance    │ │             │ │           │ │   interface   │
    └──────────────┘ └─────────────┘ └───────────┘ └───────────────┘
             │              │              │              │
    ┌────────▼──────────────────────────────────────────▼──────────┐
    │                   Event Bus (Apache Kafka)                     │
    │    topics: account.*, portfolio.*, quote.*, order.*            │
    └───────────────────────────────────────────────────────────────┘
             │
    ┌────────▼─────┐ ┌──────────────────────┐
    │  Market Sim  │ │  Settlement Adapter   │
    │  Service     │ │  (COBOL bridge)       │
    │              │ │                       │
    │ - benchmarks │ │ - file watcher        │
    │ - auto-trade │ │ - fixed-width parser  │
    │              │ │ - batch scheduler     │
    └──────────────┘ └──────────────────────┘
```

### Service Contracts

#### Account Service
- **Owns**: `ACCOUNT`, `ACCOUNTPROFILE` tables (per-region DB)
- **API**: `POST /accounts`, `POST /login`, `GET /accounts/{id}`, `PUT /accounts/{id}`, `DELETE /accounts/{id}` (GDPR erasure)
- **Events published**: `account.created`, `account.updated`, `account.deleted`
- **Events consumed**: `order.completed` (to update balance)
- **GDPR scope**: EU user data lives exclusively in EU-West region DB

#### Portfolio Service
- **Owns**: `HOLDING` table
- **API**: `GET /portfolios/{accountId}`, `GET /portfolios/{accountId}/holdings`
- **Events published**: `portfolio.holding.created`, `portfolio.holding.updated`, `portfolio.holding.deleted`
- **Events consumed**: `order.completed` (to update holdings), `account.deleted` (cascade erasure)
- **GDPR scope**: holding records for EU users purged on `account.deleted` event

#### Quote Service
- **Owns**: `QUOTE` table (replicated read-replicas per region)
- **API**: `GET /quotes/{symbol}`, `GET /quotes` (batch), `WS /quotes/stream`
- **Events published**: `quote.updated` (broadcast to all regions)
- **Read path**: served from regional read-replica cache (Redis)
- **Scalability**: horizontally scaled; stateless

#### Order Processing Service
- **Owns**: `ORDERS` table
- **API**: `POST /orders` (buy/sell), `GET /orders/{id}`, `GET /orders?accountId=`
- **Events published**: `order.created`, `order.completed`, `order.cancelled`
- **Events consumed**: `quote.updated` (for limit order evaluation)
- **Saga**: orchestrates multi-step buy flow (reserve balance → create holding → confirm)
- **Settlement interface**: publishes completed orders to COBOL adapter topic

#### Market Simulation Service
- **Owns**: No persistent state beyond runtime counters
- **API**: `POST /simulate/start`, `POST /simulate/stop`, `GET /simulate/status`
- **Function**: drives synthetic trading load; publishes quote updates and order requests
- **Deploy env**: non-production namespaces or isolated benchmark namespace

#### Settlement Adapter Service
- **Owns**: `SETTLEMENT_BATCH` audit table
- **Function**: reads `order.completed` Kafka events, writes fixed-width settlement files for COBOL system; reads COBOL acknowledgement files, emits `settlement.confirmed` events
- **Schedule**: batch file production at end-of-day window; file polling every 5 minutes

---

## Data Strategy

### Principle: Database-per-Service

Each service owns its schema exclusively. No service reads or writes another service's database directly. Cross-service data access is via API calls (synchronous, low-latency) or event consumption (asynchronous, eventual consistency).

### Per-Service Database Technology

| Service | Database | Rationale |
|---|---|---|
| Account | PostgreSQL (per-region) | ACID, GDPR residency enforcement |
| Portfolio | PostgreSQL | Relational, transactional holding updates |
| Quote | PostgreSQL primary + Redis cache | Time-series-friendly; Redis for sub-ms quote lookups |
| Order | PostgreSQL | Complex lifecycle queries, ACID order saga |
| Settlement Adapter | PostgreSQL (audit/idempotency) | Idempotency keys, batch audit trail |
| Market Sim | In-memory (no persistence) | Ephemeral benchmark data |

### Event-Driven Integration (Kafka)

Apache Kafka serves as the backbone event bus. Key design decisions:

- **Topic naming**: `{domain}.{entity}.{event}` (e.g., `order.order.completed`)
- **Partitioning**: by `accountId` to preserve per-account event ordering
- **Retention**: 7 days default; `quote.updated` compacted (latest-per-symbol)
- **Schema registry**: Confluent Schema Registry with Avro for strong typing
- **Cross-region replication**: MirrorMaker 2 (or Confluent Replicator) replicates `quote.updated` topic to EU-West and APAC clusters

### Saga Pattern for Order Processing

Buy-order saga (orchestration-based via Order Service as coordinator):

```
1. Order Service:    Reserve balance     → publishes ReserveBalanceCommand to Account
2. Account Service:  Balance reserved    → publishes BalanceReservedEvent
3. Order Service:    Create holding      → publishes CreateHoldingCommand to Portfolio
4. Portfolio Service: Holding created   → publishes HoldingCreatedEvent
5. Order Service:    Mark order complete → publishes OrderCompletedEvent
6. Account Service:  Deduct balance     (consuming OrderCompleted)
Compensating flows handle any failure at steps 2-5 (release reserve, delete holding)
```

### Schema Migration Strategy

- **Tool**: Flyway (per-service migration scripts in `src/main/resources/db/migration/`)
- **Order**: additive-only migrations during coexistence period; no destructive schema changes until monolith decommission
- **Shared schema phase**: during Strangler Fig coexistence, both monolith and new services read the same database. New services get dedicated schema namespaces (`account_svc`, `portfolio_svc`, etc.) that are populated via **dual-write** and **change-data-capture (Debezium)** from the legacy schema until cutover.

### Dual-Write + CDC Transition

```
Phase 1-3 (coexistence):
  Legacy DB (monolith writes) → Debezium CDC → Kafka → each microservice DB

Phase 4+ (cutover):
  Traffic routed to microservices → each service writes its own DB
  Legacy DB becomes read-only
  Debezium removed after validation
```

---

## Real-Time Market Data Streaming

### Requirement
Quote updates must reach all three regions (US-East, EU-West, APAC) within **<100 ms** end-to-end. Intra-region delivery from Quote Service to client WebSocket connections must be ≤20 ms P99.

### Architecture

```
                    ┌────────────────────┐
  Market data feed  │   Quote Service    │ (US-East primary)
  / Market Sim  ──► │   (Kafka producer) │
                    └─────────┬──────────┘
                              │  quote.updated topic (US-East Kafka)
                              │
                    ┌─────────▼────────────────────────────────────┐
                    │    MirrorMaker 2 / Kafka Cross-Region Repl.   │
                    └───────┬─────────────────────────┬────────────┘
                            │                         │
              ┌─────────────▼──────┐    ┌─────────────▼──────┐
              │  EU-West Kafka     │    │  APAC Kafka         │
              │  quote.updated     │    │  quote.updated      │
              └─────────┬──────────┘    └─────────┬───────────┘
                        │                         │
              ┌─────────▼──────────┐   ┌──────────▼──────────┐
              │  Quote Service     │   │  Quote Service       │
              │  (EU-West replica) │   │  (APAC replica)      │
              │  Redis + WS push   │   │  Redis + WS push     │
              └────────────────────┘   └─────────────────────┘
```

### Latency Budget Analysis

- US-East → Kafka broker publish: ~2 ms
- Kafka internal replication (inter-broker): ~3 ms
- MirrorMaker 2 cross-region transit (fiber latency US-East → EU-West ~80 ms one-way): **this is the dominant factor**
- EU-West Kafka consumer → Redis write → WebSocket push: ~5 ms
- **Total US-East → EU-West end-to-end: ~90 ms** (within 100 ms budget)
- US-East → APAC (longer fiber path): **borderline**; deploy a regional Kafka primary in Singapore to reduce hops

### Mitigation for APAC Latency

Deploy a **regional Quote Service primary** in APAC that receives MirrorMaker-replicated quotes. Batch quote updates into micro-batches of 10 ms to amortize cross-region RTT. For absolute worst-case quotes (single symbol, single update), consider a dedicated APAC Kafka producer driven by the market simulation that mirrors US-East pricing within the latency budget.

### Redis Caching Layer (Per Region)

- Quote Service maintains a Redis hash: `quotes:{symbol}` → `{price, volume, change, timestamp}`
- Cache TTL: 500 ms (auto-expiry forces re-read from Kafka consumer on cache miss)
- REST `GET /quotes/{symbol}` reads Redis first (P99 <1 ms intra-region)
- WebSocket `/quotes/stream` pushes on every Kafka consumer event (no polling)

### WebSocket Design

- Clients connect to regional Quote Service WebSocket endpoint
- Subscription model: `{"action": "subscribe", "symbols": ["GOOG", "AAPL"]}`
- Server pushes `{"symbol": "GOOG", "price": 142.30, "ts": "..."}` on each quote update
- Istio VirtualService routes `/quotes/stream` to Quote Service pods; connection stickiness via consistent hash on session cookie

---

## GDPR Compliance Architecture

### Data Residency

EU user data (accounts, trading history, holdings) must reside exclusively in EU-West data centers. This is enforced at three levels:

1. **Account Service routing**: at registration, if `countryCode` is an EU member state, the Account Service instance in EU-West handles creation. An Istio `VirtualService` routes `/accounts` POST requests with EU country codes to the `account-svc-eu` service.

2. **Database isolation**: Account Service in EU-West uses a dedicated PostgreSQL instance running in EU-West Kubernetes cluster. No EU account data is replicated to US-East or APAC databases.

3. **Event bus**: EU account events remain on the EU-West Kafka cluster. Cross-region MirrorMaker replication explicitly **excludes** `account.*` and `portfolio.*` topics.

### Right to Erasure Implementation

GDPR Article 17 requires erasure to be propagatable across all services that hold the data subject's personal data.

#### Erasure Flow

```
User requests erasure
        │
        ▼
Account Service (EU-West)
  - pseudonymize ACCOUNTPROFILE (replace PII with UUID token)
  - mark account as PENDING_ERASURE
  - publish account.erasure.requested {accountId, erasureToken, timestamp}
        │
   ┌────▼────────────────────────────────────────────────────┐
   │   Erasure Orchestrator (saga coordinator)               │
   │   Subscribes to account.erasure.requested               │
   │   Sends erasure commands to each service:               │
   │     - Portfolio: anonymize holding records              │
   │     - Order: anonymize order history                    │
   │     - Settlement Adapter: anonymize batch audit records │
   │   Collects acknowledgements                             │
   │   Publishes account.erasure.completed when all ACKed    │
   └─────────────────────────────────────────────────────────┘
        │
        ▼
Account Service: mark account ERASED, schedule hard delete after 30 days
(allows regulatory audit window before permanent deletion)
```

#### Pseudonymization Strategy

- PII fields (name, email, address, SSN) replaced with `ERASED-{sha256(accountId+salt)}`
- Financial data (balance, order amounts) retained for 7-year audit obligation under MiFID II/tax law, but unlinked from personal identity
- Kafka event payloads containing PII are erased via **Kafka Streams compaction + tombstone records**

#### Data Inventory (GDPR Article 30)

Maintain a per-service data map:

| Service | PII Fields | Legal Basis | Retention |
|---|---|---|---|
| Account | name, email, address, DOB | Contract | Active + 30 days post-erasure |
| Portfolio | accountId (pseudonymous after erasure) | Contract | 7 years (financial records) |
| Order | accountId (pseudonymous), order amounts | Contract + Legal | 7 years |
| Settlement Adapter | accountId (pseudonymous), trade amounts | Legal | 7 years |
| Quote | None (market data, not personal) | N/A | 30 days rolling |

#### Right-to-Erasure SLA

Target: erasure propagation fully completed within **30 days** of request (GDPR Art. 17 requires "without undue delay"; 30 days is a common practical interpretation).

#### Backup Handling

GDPR regulators accept that immutable backup archives need not be immediately purged; the standard requires that backed-up personal data be put "beyond use" and overwritten during normal backup retention cycles. Backup TTL: 90 days. Erasure requests are logged; compliance attestation confirms erasure on next backup rotation.

---

## COBOL Settlement Adapter Layer

### Overview

A legacy COBOL-based settlement system processes end-of-day (EOD) trade settlement via fixed-width flat-file exchange. The adapter layer bridges this system with the microservices event bus without modifying the COBOL system.

### File Exchange Protocol

- **Outbound (microservices → COBOL)**: Settlement Adapter writes a fixed-width file (`SETTLE_YYYYMMDD.dat`) at EOD cutoff (e.g., 21:00 UTC) to a shared NFS volume (or SFTP drop zone)
- **Inbound (COBOL → microservices)**: COBOL writes an acknowledgement file (`ACK_YYYYMMDD.dat`) after processing; Adapter polls this location every 5 minutes
- **File format**: Fixed-width EBCDIC-compatible ASCII fields, 200-byte records:

```
Positions  Field           Type
001-010    TradeDate       YYYYMMDDTT (date + trading session)
011-020    AccountID       Alphanumeric, right-padded with spaces
021-030    OrderID         Numeric, zero-padded
031-040    Symbol          Alphanumeric, right-padded
041-050    Quantity        Numeric, 8 digits + 2 decimal, zero-padded
051-065    TradePrice      Numeric, 12 digits + 2 decimal
066-075    SettleAmount    Numeric, 12 digits + 2 decimal
076-076    Side            B (buy) or S (sell)
077-080    Status          CMPLT / FAIL_ / PRTL_
081-200    Reserved        Spaces
```

### Adapter Architecture

```
┌──────────────────────────────────────────────────────────────────┐
│                   Settlement Adapter Service                      │
│                                                                   │
│  ┌───────────────┐    ┌──────────────────┐    ┌──────────────┐   │
│  │ Kafka Consumer│───►│ Order Aggregator │───►│ File Writer  │   │
│  │ order.order.  │    │ (buffer by EOD   │    │ (fixed-width │   │
│  │   completed   │    │  batch window)   │    │  formatter)  │   │
│  └───────────────┘    └──────────────────┘    └──────┬───────┘   │
│                                                       │           │
│  ┌───────────────┐    ┌──────────────────┐    ┌──────▼───────┐   │
│  │ Kafka Producer│◄───│ ACK Parser       │◄───│ File Watcher │   │
│  │ settlement.   │    │ (fixed-width     │    │ (NFS/SFTP    │   │
│  │   confirmed   │    │  deserializer)   │    │  poller)     │   │
│  └───────────────┘    └──────────────────┘    └──────────────┘   │
│                                                                   │
│  ┌───────────────────────────────────────────────────────────┐   │
│  │  Idempotency Store (PostgreSQL)                            │   │
│  │  - settlement_batch (batchId, date, status, recordCount)  │   │
│  │  - settlement_record (orderId, status, processedAt)       │   │
│  └───────────────────────────────────────────────────────────┘   │
└──────────────────────────────────────────────────────────────────┘
```

### Batch Processing Schedule

```
21:00 UTC  EOD cutoff — Order Service stops accepting new orders
21:05 UTC  Settlement Adapter aggregates all COMPLETED orders for the day
21:10 UTC  Adapter writes SETTLE_YYYYMMDD.dat to shared volume
21:15 UTC  COBOL system picks up file (scheduled job on mainframe/server)
~23:00 UTC COBOL writes ACK_YYYYMMDD.dat (processing typically ~2h)
23:05 UTC  Adapter detects ACK file, parses, emits settlement.confirmed events
23:10 UTC  Order Service updates orders with settlement status
06:00 UTC  Order Service re-opens for next trading day
```

### Failure Handling

- **Missing ACK file**: Adapter retries polling for up to 6 hours; if no ACK by 05:00 UTC, raises `settlement.failed` alert and pages on-call
- **Partial failures**: COBOL ACK can mark individual records as FAIL or PRTL (partial); adapter emits `settlement.failed_record` per record for manual review
- **Duplicate file delivery**: Idempotency store prevents duplicate batch processing (batchId = SHA-256 of file content)
- **File format drift**: Adapter validates record length and known field positions; schema version field (added at position 195-200) allows future format evolution

### Kubernetes Deployment

- Deployed as a `CronJob` for the file writer (runs at 21:05 UTC)
- `Deployment` for the file watcher/ACK poller (long-running, polls every 5 min)
- NFS PersistentVolume for shared file mount (or ExternalSecret referencing SFTP credentials)
- Istio sidecar disabled on file-poller pod (outbound TCP/SFTP not HTTP; configure ServiceEntry for SFTP endpoint)

---

## Deployment Platform: Kubernetes + Istio

### Cluster Topology

```
Three Kubernetes clusters (one per region):
  - us-east-1 (primary, production)
  - eu-west-1 (EU data-sovereign cluster, GDPR-compliant)
  - ap-southeast-1 (APAC)

Each cluster:
  - Istio service mesh (latest stable)
  - Namespaces: daytrader-prod, daytrader-staging, daytrader-migration (coexistence)
  - Separate namespace: daytrader-legacy (monolith during transition)
```

### Per-Service Kubernetes Resources

Each microservice is deployed with:

```yaml
# Example: Quote Service
apiVersion: apps/v1
kind: Deployment
metadata:
  name: quote-svc
  namespace: daytrader-prod
spec:
  replicas: 3  # HPA-managed, min 3 max 20
  template:
    spec:
      containers:
      - name: quote-svc
        image: registry/daytrader/quote-svc:1.0.0
        ports:
        - containerPort: 8080
        - containerPort: 8443
        readinessProbe:
          httpGet:
            path: /health/ready
            port: 9090    # management port
          initialDelaySeconds: 10
          periodSeconds: 5
        livenessProbe:
          httpGet:
            path: /health/live
            port: 9090
          initialDelaySeconds: 30
          periodSeconds: 10
        resources:
          requests: { cpu: "100m", memory: "256Mi" }
          limits:   { cpu: "500m", memory: "512Mi" }
```

### Health Check Endpoints (All Services)

| Endpoint | Purpose | Response |
|---|---|---|
| `GET /health/live` | Liveness — is the process alive? | 200 OK or 503 |
| `GET /health/ready` | Readiness — is the service ready to receive traffic? | 200 OK or 503 |
| `GET /health/startup` | Startup probe — has initial startup completed? | 200 OK or 503 |
| `GET /metrics` | Prometheus scrape endpoint | text/plain |

### Istio Circuit Breakers

DestinationRule configured per service:

```yaml
apiVersion: networking.istio.io/v1alpha3
kind: DestinationRule
metadata:
  name: order-svc-circuit-breaker
spec:
  host: order-svc.daytrader-prod.svc.cluster.local
  trafficPolicy:
    outlierDetection:
      consecutive5xxErrors: 5
      interval: 10s
      baseEjectionTime: 30s
      maxEjectionPercent: 50
    connectionPool:
      tcp:
        maxConnections: 100
      http:
        http1MaxPendingRequests: 50
        maxRequestsPerConnection: 10
```

### Istio Traffic Management (Strangler Fig)

VirtualService for incremental traffic shifting:

```yaml
apiVersion: networking.istio.io/v1alpha3
kind: VirtualService
metadata:
  name: quote-routing
spec:
  hosts: ["api.daytrader.example.com"]
  http:
  - match:
    - uri: { prefix: "/quotes" }
    route:
    - destination:
        host: quote-svc.daytrader-prod.svc.cluster.local
        port: { number: 8080 }
      weight: 80    # increase from 0→25→50→75→100 across phases
    - destination:
        host: monolith.daytrader-legacy.svc.cluster.local
        port: { number: 9080 }
      weight: 20
```

### Horizontal Pod Autoscaler

Quote Service and Order Processing Service are the primary scaling targets:

```yaml
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: quote-svc-hpa
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: quote-svc
  minReplicas: 3
  maxReplicas: 20
  metrics:
  - type: Resource
    resource:
      name: cpu
      target: { type: Utilization, averageUtilization: 60 }
  - type: Pods
    pods:
      metric: { name: kafka_consumer_lag }
      target: { type: AverageValue, averageValue: "100" }
```

---

## Zero-Downtime Migration Strategy (Strangler Fig)

### Core Principle

An **API Gateway / Istio Ingress** sits in front of all traffic. Initially, 100% of traffic routes to the monolith. As each microservice is extracted and validated, Istio VirtualService weights shift traffic incrementally to the new service. The monolith remains live and handles any traffic not yet migrated.

### Coexistence Architecture

```
  Internet
      │
      ▼
  Istio Ingress Gateway
  (api.daytrader.example.com)
      │
      ├── /quotes/*     → [weight%] quote-svc | [1-weight%] monolith
      ├── /accounts/*   → [weight%] account-svc | [1-weight%] monolith
      ├── /orders/*     → [weight%] order-svc | [1-weight%] monolith
      ├── /portfolios/* → [weight%] portfolio-svc | [1-weight%] monolith
      └── /*            → monolith (fallback for unextracted paths)
```

### Data Synchronization During Coexistence

- **Phase A (CDC shadow writes)**: Debezium CDC captures monolith DB changes and writes to each microservice's DB. Microservices accept no writes yet — read-only shadow.
- **Phase B (dual writes)**: New service writes go to both its own DB AND the monolith DB (via an internal compatibility shim). Ensures rollback capability.
- **Phase C (cutover)**: Writes go to microservice DB only. Monolith DB for this domain becomes read-only. CDC removed.

### Roll-Back Protocol

At each phase, a feature flag controls whether traffic is shifted. If error rates or latency exceed thresholds:

1. Istio VirtualService weight snapped back to 0% (microservice) / 100% (monolith) in <1 minute
2. Microservice DB writes halt; Debezium CDC resumes backfilling from monolith
3. Post-mortem conducted before re-attempting cutover

---

## Observability Stack

### Distributed Tracing: OpenTelemetry + Jaeger/Tempo

All microservices instrument using the OpenTelemetry Java SDK (`opentelemetry-java`). Istio Envoy sidecars propagate `traceparent` headers automatically, providing mesh-level traces without code changes. Application-level spans added for:

- Kafka producer/consumer operations
- Database queries (JDBC instrumentation)
- External calls (SFTP, COBOL adapter)

Traces exported to Jaeger (or Grafana Tempo) in each region.

```java
// Example OpenTelemetry span in Order Service
Span span = tracer.spanBuilder("processOrder")
    .setAttribute("order.id", orderId)
    .setAttribute("account.id", accountId)
    .setAttribute("order.side", side)
    .startSpan();
try (Scope scope = span.makeCurrent()) {
    // order processing logic
} catch (Exception e) {
    span.recordException(e);
    span.setStatus(StatusCode.ERROR);
    throw e;
} finally {
    span.end();
}
```

### Metrics: Prometheus + Grafana

Key metrics per service:

| Metric | Type | Alert Threshold |
|---|---|---|
| `http_request_duration_seconds` | Histogram | P99 > 500 ms |
| `http_requests_total{status=~"5.."}` | Counter | Error rate > 1% |
| `kafka_consumer_lag` | Gauge | > 10,000 records |
| `quote_update_latency_ms` | Histogram | P99 > 80 ms (intra-region) |
| `order_saga_duration_seconds` | Histogram | P99 > 5 s |
| `circuit_breaker_open` | Gauge | Any = 1 triggers alert |
| `settlement_batch_status` | Gauge | 0=OK, 1=WARN, 2=FAIL |

### Logging: Structured JSON + Loki

All services emit structured JSON logs:

```json
{
  "timestamp": "2026-03-18T10:51:25.123Z",
  "level": "INFO",
  "service": "order-svc",
  "traceId": "abc123...",
  "spanId": "def456...",
  "accountId": "ACC-001",
  "orderId": "ORD-9921",
  "message": "Order completed successfully",
  "durationMs": 142
}
```

Aggregated by Grafana Loki; correlated with traces via `traceId`.

### Alerting

PagerDuty integration via Alertmanager:
- **P1** (immediate): circuit breaker open on Order or Account service; settlement batch failure; any service completely down
- **P2** (15-min response): error rate > 1% sustained for 5 min; Kafka consumer lag > 10k for >10 min
- **P3** (business hours): quote latency P99 > 80 ms; any HPA at maxReplicas

---

## Implementation Sequencing (Phases)

### Phase 0: Foundation (Months 1–2)

**Goal**: Establish platform and tooling without changing production behavior.

- [ ] Provision three Kubernetes clusters (US-East, EU-West, APAC) with Istio
- [ ] Deploy Kafka clusters per region; configure MirrorMaker 2 for quote topic replication
- [ ] Set up Confluent Schema Registry
- [ ] Deploy Prometheus, Grafana, Jaeger, Loki observability stack
- [ ] Deploy monolith into `daytrader-legacy` namespace on US-East cluster behind Istio Ingress (100% traffic to monolith)
- [ ] Establish CI/CD pipelines (one pipeline per future microservice repo)
- [ ] Deploy Debezium CDC connector against monolith database; validate CDC events in Kafka (read-only shadow mode)
- [ ] Define Avro schemas for all domain events in Schema Registry
- [ ] Establish GDPR data inventory documentation
- [ ] Load and performance baseline: establish P50/P99 latency, throughput, error rate benchmarks against monolith

**Exit criteria**: Monolith running on Kubernetes behind Istio; CDC events flowing; baseline metrics captured.

---

### Phase 1: Quote Service Extraction (Months 3–4)

**Goal**: Extract the highest-value scaling target with lowest data entanglement.

**Rationale**: Quote Service is the most independent domain (no write dependencies on other services during reads; market sim drives writes), highest read volume, and ideal for demonstrating the pattern.

- [ ] Implement Quote Service (Spring Boot / Quarkus) with:
  - REST endpoints: `GET /quotes/{symbol}`, `GET /quotes`
  - WebSocket endpoint: `/quotes/stream`
  - Redis cache layer
  - Kafka consumer for `quote.updated` topic
  - OpenTelemetry instrumentation
  - Health check endpoints
  - Prometheus metrics
- [ ] Deploy Quote Service in `daytrader-prod` namespace (EU-West and APAC clusters too)
- [ ] Configure MirrorMaker 2 replication for `quote.updated` topic to EU-West and APAC
- [ ] Shadow test: route 0% production traffic to Quote Service; compare responses against monolith for 1 week
- [ ] Canary: shift 5% of `GET /quotes/*` traffic to Quote Service; monitor for 48 hours
- [ ] Gradual rollout: 25% → 50% → 75% → 100% over 2 weeks (step up only when P99 < 50 ms and error rate < 0.1%)
- [ ] Validate <100 ms quote propagation to EU-West and APAC
- [ ] Market Simulation Service reads quotes from Quote Service (not monolith DB) after 100% cutover

**Exit criteria**: 100% of quote traffic served by Quote Service; cross-region latency validated; monolith Quote domain no longer serving production traffic.

---

### Phase 2: Account Service Extraction + GDPR Infrastructure (Months 5–7)

**Goal**: Establish EU data residency, GDPR compliance mechanisms, and account service.

**Rationale**: GDPR compliance is a regulatory requirement. Account Service is a prerequisite for Portfolio and Order services (both reference accountId).

- [ ] Implement Account Service with:
  - Registration, login, profile management
  - Per-region PostgreSQL (EU-West instance isolated to EU cluster)
  - GDPR erasure endpoint `DELETE /accounts/{id}`
  - Erasure Orchestrator (saga coordinator)
  - Kafka events: `account.created`, `account.updated`, `account.deleted`, `account.erasure.requested`, `account.erasure.completed`
- [ ] Implement Erasure Orchestrator:
  - Subscribes to `account.erasure.requested`
  - Sends pseudonymization commands to Portfolio, Order, Settlement Adapter
  - Collects confirmations, publishes `account.erasure.completed`
- [ ] Deploy Account Service to EU-West cluster with EU-isolated PostgreSQL
- [ ] Implement Istio routing rule: EU country code headers → `account-svc-eu`; US/APAC → `account-svc-us`
- [ ] Shadow test + canary rollout for Account Service (same 5%→25%→50%→75%→100% pattern)
- [ ] GDPR data audit: verify no EU PII in US-East or APAC databases
- [ ] Test erasure flow end-to-end; verify cross-service propagation

**Exit criteria**: Account Service at 100% traffic; EU data residency verified by compliance audit; erasure flow tested; monolith login/registration paths decommissioned.

---

### Phase 3: Portfolio Service + Order Processing Service (Months 8–12)

**Goal**: Extract the core trading domain — the most complex phase due to the buy/sell saga and distributed transactions.

**Order of extraction**: Portfolio first (read-heavy, simpler), then Order (write-heavy, saga).

#### Phase 3a: Portfolio Service (Months 8–9)

- [ ] Implement Portfolio Service:
  - Holdings CRUD with PostgreSQL
  - Kafka consumer: `order.completed` → update holdings
  - Kafka consumer: `account.deleted` → cascade anonymize holdings
  - REST: `GET /portfolios/{accountId}/holdings`
- [ ] Canary → full cutover for portfolio read traffic
- [ ] Validate that Portfolio Service holdings stay consistent with monolith (Debezium CDC backfill)

#### Phase 3b: Order Processing Service (Months 10–12)

- [ ] Implement Order Service:
  - Buy/sell REST endpoints
  - Saga orchestrator (reserve balance → create holding → confirm)
  - Compensating transactions for saga failures
  - Kafka events: `order.created`, `order.completed`, `order.cancelled`
  - Integration with Settlement Adapter topic
- [ ] Implement Settlement Adapter Service (see COBOL section above)
- [ ] **Critical**: dual-write period — Order Service writes to both its own DB AND monolith DB
- [ ] Run parallel EOD settlement batches from both monolith and adapter for 2 weeks; compare outputs
- [ ] Canary rollout for order writes (5% → 25% → 50% → 75% → 100%)
- [ ] Stop monolith settlement file generation after 100% Order Service cutover
- [ ] Validate saga compensating flows under chaos engineering conditions (kill Portfolio Service mid-saga, verify rollback)

**Exit criteria**: Order processing fully via Order Service; Settlement Adapter confirmed correct against COBOL ACK files; all saga paths tested; portfolio holdings accurate.

---

### Phase 4: Market Simulation Service + Benchmarking Migration (Month 13)

**Goal**: Migrate the market simulation and benchmarking tools.

- [ ] Implement Market Simulation Service:
  - Configurable trade generator
  - Calls Quote Service, Account Service, Order Service APIs (no monolith calls)
  - Deploys in isolated `daytrader-benchmark` namespace
- [ ] Run DayTrader benchmark suite against microservices-only stack; compare performance to monolith baseline
- [ ] Validate no performance regression under full benchmark load

---

### Phase 5: Monolith Decommission (Months 14–18)

**Goal**: Safely remove the monolith and legacy infrastructure.

- [ ] Audit: confirm 0% traffic routing to monolith across all services
- [ ] Freeze monolith DB writes; all services writing to their own DBs
- [ ] Run 30-day observation period with monolith alive but receiving 0% traffic (warm standby for emergency rollback)
- [ ] Remove Debezium CDC connectors
- [ ] Decommission `daytrader-legacy` namespace
- [ ] Remove monolith DB (archive dump to cold storage)
- [ ] Decommission `daytrader-migration` namespace and dual-write shims
- [ ] Finalize per-service DB schemas (remove legacy compatibility columns)
- [ ] Final GDPR compliance audit
- [ ] Document architecture as operational baseline

---

## Risk Register and Mitigation

| ID | Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|---|
| R1 | Saga distributed transactions lose consistency under partial failure | Medium | High | Implement idempotency keys on all Kafka consumers; chaos testing (Chaos Mesh) of saga paths; dead-letter queues for unprocessable events; manual reconciliation runbook |
| R2 | Cross-region quote latency exceeds 100 ms for APAC | High | Medium | Deploy regional Kafka primary in APAC; test latency budget before phase 1 cutover; set up continuous latency monitoring alert at 80 ms (warn before breach) |
| R3 | GDPR erasure incomplete — PII leaked to non-EU regions | Low | Critical | Block `account.*` topic replication in MirrorMaker config; automated compliance scanner runs nightly; monthly erasure drill with test accounts |
| R4 | COBOL ACK file format changes without notice | Medium | High | Adapter validates record length and sentinel fields; schema version field at pos 195-200; alert on parse failure; COBOL team change-control notification required for file format changes |
| R5 | Monolith + microservice data divergence during coexistence | Medium | High | Automated reconciliation job runs hourly: compares row counts + hash of key fields across monolith DB and microservice DBs; alerts on divergence > 0.01% |
| R6 | Istio VirtualService misconfiguration causes traffic black hole | Low | Critical | Automated smoke test after every VirtualService change; canary weights enforced via admission webhook (no jump from <10% to >50% in single change); rollback runbook takes <5 min |
| R7 | EU data accidentally written to US-East database | Low | Critical | Database firewall rules (AWS Security Groups / GCP VPC firewall): EU-West DB only reachable from EU-West K8s nodes; integration tests verify routing in CI |
| R8 | Order Service saga leaves orders in PROCESSING state (zombie orders) | Medium | High | Saga timeout: any order in PROCESSING > 30 seconds triggers compensating transaction automatically; monitoring dashboard for zombie orders; daily reconciliation job |
| R9 | Settlement Adapter fails silently; COBOL system misses orders | Low | Critical | Batch checksum: record count in file header; COBOL returns ACK with count; mismatch triggers P1 alert; every order has settlement status tracked in Order DB |
| R10 | Team knowledge gap on Kafka/Istio/OpenTelemetry | High | Medium | Training sprints before Phase 0 cutover; pair programming during Phase 1; runbooks for all operational procedures; consider short-term platform engineering consultancy |

---

## Success Metrics and Exit Criteria

### Performance Targets (Post-Migration)

| Metric | Monolith Baseline | Target |
|---|---|---|
| Quote GET P99 latency (intra-region) | ~50 ms | <20 ms (Redis cache) |
| Quote update propagation (cross-region) | N/A | <100 ms |
| Order submission P99 latency | ~200 ms | <150 ms |
| Orders per second (sustained) | ~500 TPS | >2,000 TPS (horizontal scale) |
| System availability (monthly) | ~99.5% | >99.95% |
| Fault isolation: order outage affects quote availability | Yes (shared threads) | No (independent services) |

### Compliance Targets

| Requirement | Target |
|---|---|
| EU PII data in non-EU region | 0 records |
| GDPR erasure SLA | <30 days for full propagation |
| Right-to-erasure test coverage | 100% of services with user data |
| Settlement file accuracy | 100% record-level match with COBOL ACK |

### Operational Targets

| Metric | Target |
|---|---|
| Independent service deployment (no coordination required) | Yes |
| Mean Time to Deploy (per service) | <30 minutes |
| Mean Time to Recovery (MTTR) | <15 minutes |
| Services with full observability (traces + metrics + logs) | 100% |

---

## Appendix: Technology Decisions Summary

| Concern | Technology Choice | Rationale |
|---|---|---|
| Service framework | Quarkus (or Spring Boot 3) | Native compilation for fast startup; K8s-native; Liberty backward-compat if needed |
| API style | REST (JAX-RS) + WebSocket (JSR-356) | Preserves DayTrader7 API contracts for clients |
| Event bus | Apache Kafka | Battle-tested for high-throughput, durable, cross-region replication |
| Schema management | Confluent Schema Registry (Avro) | Strong typing, evolution, compatibility enforcement |
| Databases | PostgreSQL | ACID, mature, excellent K8s operators (CloudNativePG) |
| Caching | Redis | Sub-ms quote lookups; Pub/Sub for WebSocket push |
| Service mesh | Istio | Traffic splitting (strangler fig), circuit breaking, mTLS, distributed tracing |
| Observability | OpenTelemetry + Prometheus + Grafana + Jaeger | CNCF standard stack; vendor-neutral |
| CDC | Debezium | Postgres WAL-based; used during coexistence for data sync |
| Secrets | Kubernetes Secrets + External Secrets Operator | Vault or AWS Secrets Manager backend |
| CI/CD | GitLab CI / GitHub Actions + ArgoCD | GitOps-based deployment to K8s |
| Chaos testing | Chaos Mesh | K8s-native fault injection for resilience validation |

---

*This plan was generated on 2026-03-18. It should be reviewed and refined with input from domain experts in financial systems compliance (GDPR/MiFID II), mainframe/COBOL operations, and the DayTrader development team before implementation begins.*

---

**Sources consulted during research**:
- [DayTrader 7 GitHub (WASdev)](https://github.com/WASdev/sample.daytrader7)
- [IBM Mono2Micro: Transform monolithic Java applications into microservices](https://developer.ibm.com/tutorials/transform-monolithic-java-applications-into-microservices-with-the-power-of-ai/)
- [Strangler Fig Pattern — AWS Prescriptive Guidance](https://docs.aws.amazon.com/prescriptive-guidance/latest/modernization-decomposing-monoliths/strangler-fig.html)
- [Strangler Fig with Kubernetes and Istio](https://oneuptime.com/blog/post/2026-02-17-how-to-implement-the-strangler-fig-pattern-to-migrate-monoliths-to-microservices-on-gke/view)
- [GDPR-Ready Microservices Framework — DZone](https://dzone.com/articles/gdpr-ready-microservices-framework)
- [GDPR Article 17: Right to Erasure](https://gdpr-info.eu/art-17-gdpr/)
- [From Mainframe to Microservice: Modernizing COBOL Data Processing](https://dev.to/semperfitodd/from-mainframe-to-microservice-modernizing-cobol-data-processing-blf)
- [Enterprise Integration Patterns: File Transfer](https://www.enterpriseintegrationpatterns.com/patterns/messaging/FileTransferIntegration.html)
- [Istio Circuit Breaking](https://istio.io/latest/docs/tasks/traffic-management/circuit-breaking/)
- [Istio Distributed Tracing](https://istio.io/latest/docs/tasks/observability/distributed-tracing/)
- [Microservices Pattern: Saga](https://microservices.io/patterns/data/saga.html)
- [Microservices Pattern: Event Sourcing](https://microservices.io/patterns/data/event-sourcing.html)
- [Apache Kafka Latency Numbers](https://dev.to/david_kjerrumgaard_d31d7e/latency-numbers-every-data-streaming-engineer-should-know-h91)
- [Architecting for GDPR Compliance in Distributed Systems](https://developersvoice.com/blog/secure-coding/architecting-for-compliance/)
