# Plan

## DayTrader 7 — Monolith-to-Microservices Migration Plan
### Performance, Capacity, and Scalability Edition

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Current State Assessment](#2-current-state-assessment)
3. [Service Decomposition](#3-service-decomposition)
4. [Data Strategy](#4-data-strategy)
5. [Real-Time Streaming Architecture](#5-real-time-streaming-architecture)
6. [GDPR & Data Residency](#6-gdpr--data-residency)
7. [COBOL Settlement Adapter](#7-cobol-settlement-adapter)
8. [Deployment Architecture (Kubernetes + Istio)](#8-deployment-architecture-kubernetes--istio)
9. [Zero-Downtime Migration (Strangler Fig)](#9-zero-downtime-migration-strangler-fig)
10. [Observability Stack](#10-observability-stack)
11. [Performance Analysis & Capacity Planning](#11-performance-analysis--capacity-planning)
12. [Risk Register & Mitigation](#12-risk-register--mitigation)
13. [Implementation Sequencing](#13-implementation-sequencing)
14. [Missing Benchmarks & Open Questions](#14-missing-benchmarks--open-questions)

---

## 1. Executive Summary

Apache DayTrader 7 is a Java EE 7 benchmark application running on OpenLiberty that simulates an online stock-trading platform. The proposed migration decomposes it into **six domain-aligned microservices** using the Strangler Fig pattern across an estimated **18-month runway**, targeting zero production downtime throughout.

**Guiding constraints and their architectural drivers:**

| Constraint | Primary Architectural Driver |
|---|---|
| Real-time streaming, <100 ms intra-region | Kafka + Redis Pub/Sub; regional fan-out topology |
| GDPR data residency, right to erasure | Per-region clusters; Deletion Coordinator saga |
| COBOL settlement adapter | Anti-Corruption Layer (ACL) with file-queue bridge |
| Zero-downtime migration | Istio weighted traffic routing; database dual-write phase |
| Kubernetes + Istio | Service mesh circuit breakers, mTLS, distributed tracing |

**Key performance targets:**

| Metric | Target |
|---|---|
| Quote update intra-region p99 latency | < 100 ms |
| Order submission p99 latency | < 500 ms |
| Account read p99 latency | < 200 ms |
| Throughput (order processing) | ≥ 5,000 orders/sec per region at peak |
| Availability | 99.9% (≤ 8.7 h downtime/year) |
| Settlement batch completion | Within nightly 4-hour window |

---

## 2. Current State Assessment

### 2.1 Module Inventory

| Module | Responsibility | Key Classes / EJBs |
|---|---|---|
| `daytrader-ee7-ejb` | Business logic, entity beans, persistence | `TradeSLSBBean`, `TradeJEEDirect`, entity beans (Account, Order, Quote, Holding) |
| `daytrader-ee7-web` | Servlets, JSPs, REST endpoints | `TradeServletAction`, `TradeAppServlet`, JAX-RS resources |
| `daytrader-ee7-wlpcfg` | Liberty server configuration | `server.xml`, feature pack declarations |
| `daytrader-ee7` | Parent build / EAR assembly | — |
| `sample.daytrader7` | Root aggregator | — |

### 2.2 Domain Coupling Analysis

The monolith exhibits **high coupling** in these dimension:

- **Database**: Single relational schema shared across all business functions — biggest migration risk.
- **Transaction boundary**: EJB container-managed transactions span Account + Order + Quote in a single XA transaction. Decomposition requires saga-based compensation.
- **Session state**: HTTP session holds authenticated user context (`AccountDataBean`); must be externalized.
- **In-process calls**: EJBs call each other in-process; cross-service calls add network latency.

### 2.3 Performance Baseline (Monolith)

Before beginning migration, establish these baselines with JMeter or Gatling against the current Liberty deployment:

| Scenario | Baseline Metric | Measurement Tool |
|---|---|---|
| Quote lookup (concurrent 1000) | p50 / p95 / p99 latency | JMeter + InfluxDB |
| Order submit (buy/sell) throughput | orders/sec @ steady state | JMeter |
| Login/logout round-trip | p99 latency | JMeter |
| Database connection pool saturation | Pool wait time, % exhaustion | Liberty metrics endpoint |
| JVM heap @ peak load | GC pause, heap utilization | JVM Flight Recorder |
| Servlet thread pool utilization | % occupied @ peak | Liberty metrics |

> **Critical note**: These baselines MUST be captured before any migration work. No architectural decision should be made without data. Missing baselines are the single largest risk to the migration schedule (see §14).

---

## 3. Service Decomposition

### 3.1 Bounded Context Map

Research on automated decomposition of DayTrader yields between 6 and 23 microservices depending on the algorithm's granularity bias. We adopt a **pragmatic 6-service split** aligned to business capability and data ownership:

```
┌─────────────────────────────────────────────────────────────┐
│                     API Gateway (Istio + Kong)              │
└───┬─────────┬─────────┬──────────┬──────────┬──────────────┘
    │         │         │          │          │
    ▼         ▼         ▼          ▼          ▼
┌───────┐ ┌──────┐ ┌────────┐ ┌────────┐ ┌──────────────────┐
│Account│ │Quote │ │ Order  │ │Portfolio│ │  Market Sim /    │
│Service│ │Service│ │Service │ │Service │ │  Benchmark Svc   │
└───────┘ └──────┘ └────────┘ └────────┘ └──────────────────┘
                        │
                        ▼
              ┌──────────────────┐
              │ Settlement       │
              │ Adapter (ACL)    │
              └──────────────────┘
```

### 3.2 Service Specifications

#### 3.2.1 Account Service
- **Responsibility**: Registration, authentication, profile management, GDPR erasure orchestration.
- **Owns**: `accountid`, `profile`, `logincount`, `logoutcount`, `openbalance`, `balance`.
- **APIs**: `POST /accounts`, `POST /login`, `DELETE /accounts/{id}` (erasure trigger), `GET /accounts/{id}`.
- **GDPR scope**: This service is the **erasure coordinator**. A `DELETE /accounts/{id}` triggers a distributed erasure saga across Order, Portfolio, and (if applicable) Quote services.
- **Data store**: PostgreSQL (regional — EU users MUST be in the EU-West cluster).
- **Session storage**: Redis (regional, TTL 30 min).
- **Performance target**: p99 login < 150 ms; p99 profile read < 50 ms.

#### 3.2.2 Quote Service
- **Responsibility**: Real-time stock price retrieval, price feed ingestion, market data broadcasting.
- **Owns**: `quotedata` (symbol, price, open, low, high, volume, change, changepercent).
- **APIs**: `GET /quotes/{symbol}`, `GET /quotes?symbols=...` (batch), WebSocket `/quotes/stream`.
- **Data store**: Redis (hot path, < 1 ms reads) + TimescaleDB (historical OHLC).
- **Fan-out**: Publishes `quote.updated` events to Kafka; each regional Redis instance subscribes via Kafka consumer group.
- **Performance target**: p99 quote read < 20 ms (cache hit); p99 stream delivery intra-region < 100 ms.
- **Scaling ceiling**: Redis single-shard can sustain ~100K ops/sec. Cluster mode needed above that.

#### 3.2.3 Order Service
- **Responsibility**: Buy/sell order submission, execution, status tracking.
- **Owns**: `orderdata` (orderid, ordertype, orderstatus, opendate, completiondate, quantity, price, orderfee, accountid, quoteid).
- **APIs**: `POST /orders` (buy/sell), `GET /orders/{id}`, `GET /orders?account={id}`.
- **Consistency**: Orchestration-based Saga (Account balance debit → Order record → Holding update → Settlement queue).
- **Data store**: PostgreSQL per region. Write-heavy; read replica for status queries (CQRS).
- **Event bridge**: Publishes `order.completed` events to Kafka → Settlement Adapter.
- **Performance target**: p99 order submit < 500 ms; throughput ≥ 5,000 orders/sec per region.
- **Scaling ceiling**: PostgreSQL write throughput ~10,000 TPS per primary; partition orders by account range if exceeded.

#### 3.2.4 Portfolio Service
- **Responsibility**: Holding management, portfolio valuation, P&L computation.
- **Owns**: `holdingdata` (holdingid, purchaseprice, quantity, purchasedate, accountid, quoteid).
- **APIs**: `GET /portfolios/{accountId}`, `GET /portfolios/{accountId}/holdings`.
- **Data store**: PostgreSQL. Materialized view updated on `order.completed` event.
- **CQRS**: Separate read model refreshed asynchronously from Kafka events. Portfolio reads do NOT block order writes.
- **Performance target**: p99 portfolio read < 200 ms; p99 valuation (all holdings with live prices) < 300 ms.

#### 3.2.5 Market Simulation / Benchmark Service
- **Responsibility**: Market data simulation (price fluctuation), load-testing workload generation, admin/config operations.
- **APIs**: `POST /market/simulate`, `GET /market/status`, `POST /benchmark/run`.
- **Data store**: Stateless; drives Quote Service via Kafka events.
- **Performance target**: Can generate ≥ 10,000 quote update events/sec for load testing.

#### 3.2.6 Settlement Adapter (Anti-Corruption Layer)
- **Responsibility**: Translate `order.completed` Kafka events into COBOL-compatible fixed-width file records; poll for settlement confirmations; update order status.
- **See §7** for full design.

---

## 4. Data Strategy

### 4.1 Database-per-Service

Each service owns its schema. No cross-service joins. Cross-service data needs are satisfied by:
1. **Event-driven replication** (Kafka): eventual consistency for portfolio, quote cache.
2. **API composition** (in API Gateway or BFF): synchronous aggregation for UI pages needing multiple domains.
3. **Saga choreography / orchestration**: distributed transactions across services.

### 4.2 Migration Approach — Database Decomposition Phases

**Phase 0 — Baseline**: Single monolith database, single schema.

**Phase 1 — Schema isolation**: Create schema-per-domain in the same PostgreSQL instance. Add views where the monolith needs cross-schema reads. No data movement yet.

**Phase 2 — Dual-write**: New microservices write to their own schemas AND the legacy tables (via the monolith's `TradeSLSBBean` called as an internal library). Both schemas kept in sync. This is the riskiest phase; requires a reconciliation job to detect divergence.

**Phase 3 — Read migration**: Gradually shift read traffic from monolith to microservice APIs (controlled by Istio traffic weights). Monitor for data divergence.

**Phase 4 — Write cutover**: Route all writes to microservices. Monolith becomes read-only for its domain.

**Phase 5 — Schema extraction**: Move each service schema to its own dedicated PostgreSQL instance (or managed RDS/CloudNativePG cluster). Remove legacy tables.

### 4.3 Consistency Patterns

| Pattern | Use Case | Services |
|---|---|---|
| ACID (local) | Order + Holding in same transaction | N/A — different services |
| Saga (orchestration) | Buy order: debit balance → create order → update holding | Account + Order + Portfolio |
| Saga (choreography) | Settlement confirmation propagation | Order + Settlement Adapter |
| CQRS | Portfolio read vs. write | Portfolio Service |
| Event sourcing | Order lifecycle audit trail | Order Service (optional) |

### 4.4 Regional Data Placement

```
EU-West cluster:
  - Account DB (EU users) ← GDPR requirement
  - Order DB (EU users)
  - Portfolio DB (EU users)
  - Redis cache (EU sessions, EU quotes)

US-East cluster:
  - Account DB (US/global users)
  - Order DB (US/global users)
  - Portfolio DB (US/global users)
  - Redis cache

APAC cluster:
  - Account DB (APAC users)
  - Order DB (APAC users)
  - Portfolio DB (APAC users)
  - Redis cache

Global (all regions replicate FROM):
  - Quote DB (TimescaleDB, multi-master acceptable — no PII)
  - Kafka (multi-region replication via MirrorMaker 2 or Confluent Replicator)
```

---

## 5. Real-Time Streaming Architecture

### 5.1 Latency Budget Analysis

The <100 ms intra-region budget for quote updates breaks down as:

```
Quote price change event generated (Market Sim)        +0 ms  [baseline]
  → Kafka producer (async, acks=1)                     +2–5 ms
  → Kafka broker (regional)                            +1–3 ms
  → Kafka consumer (Quote Service)                     +2–5 ms
  → Redis Pub/Sub publish (intra-cluster)              +0.5–2 ms
  → WebSocket server push to connected client          +5–20 ms (JVM + network)
  → Client-side receive + render                       +5–15 ms
                                              ─────────────────
  Total p99 budget consumed:                           ~15–50 ms (single region)
  Headroom before 100 ms ceiling:                      ~50–85 ms
```

> **Kafka is appropriate here.** Sub-100 ms is within Kafka's capability when producers are co-located with brokers in the same region and consumers are tuned for low-latency (reduced `fetch.min.bytes`, `fetch.max.wait.ms` ≤ 5 ms).

> **Redis Pub/Sub** provides the final fanout to WebSocket servers with sub-millisecond regional latency, bypassing Kafka consumer overhead for live client streams.

### 5.2 Quote Streaming Topology

```
[Market Sim Service]
     │ kafka: quote.updated (key=symbol, value=QuoteEvent JSON)
     ▼
[Kafka Cluster — Regional] ← MirrorMaker 2 replication across regions
     │
     ├─ [Quote Service Consumer Group]
     │       │ upsert → Redis HASH (key=quote:{symbol})
     │       │ publish → Redis Pub/Sub channel: quotes:{symbol}
     │       └─ upsert → TimescaleDB (async, best-effort)
     │
     └─ [Portfolio Service Consumer Group]
             └─ Recalculate portfolio valuations (async)
```

**WebSocket Fan-out:**
```
[Client WebSocket] → [Quote Service Pod] → [Redis Pub/Sub Subscribe: quotes:{symbol}]
```
- Each Quote Service pod subscribes to Redis channels for symbols its connected clients are watching.
- On price update, Redis delivers to pod, pod broadcasts to all connected clients for that symbol.
- For high-subscription symbols (e.g., top 10 stocks), pods may receive 10K+ events/sec from Redis. Pod count must scale to distribute connection load.

### 5.3 Cross-Region Replication

```
US-East Kafka ──MirrorMaker 2──► EU-West Kafka ──MirrorMaker 2──► APAC Kafka
```

- MirrorMaker 2 replication lag: typically 5–30 ms for small messages at low throughput, up to 100–200 ms under high replication load. **This is the primary risk to the <100 ms cross-region guarantee.**
- **Mitigation**: Kafka MirrorMaker 2 with `replication.factor=3` per region, `min.insync.replicas=2`; dedicated replication network; monitor `kafka.consumer.fetch-latency-avg` on the MirrorMaker consumer.
- Cross-region guarantee is **best-effort** for the EU and APAC clusters; the 100 ms SLA is an **intra-region** commitment only.

### 5.4 Performance Ceiling: Quote Service

| Dimension | Limit | Mitigation |
|---|---|---|
| Redis single-node Pub/Sub throughput | ~100K msgs/sec | Redis Cluster (hash-slot sharding by symbol) |
| WebSocket connections per pod | ~50K (JVM, 2 GB heap) | HPA + connection-aware load balancing |
| Kafka consumer lag | Grows if consumers slower than producers | Scale consumer group; monitor `consumer_lag` metric |
| TimescaleDB write throughput | ~20K rows/sec single node | Hypertable partitioning + async write (fire-and-forget) |

---

## 6. GDPR & Data Residency

### 6.1 Data Classification

| Data Category | PII? | GDPR Scope | Allowed Regions |
|---|---|---|---|
| Account (email, name, address) | Yes | EU users: EU only | EU-West; US/APAC for respective users |
| Order history | Yes (linked to account) | EU users: EU only | Same as account |
| Portfolio / Holdings | Yes (linked to account) | EU users: EU only | Same as account |
| Quote data | No | Any region | All regions |
| Session tokens | Pseudonymous | Short-lived | Regional Redis |
| Audit logs | Pseudonymous | Retain ≥ 3 years | Regional, encrypted |

### 6.2 Geographic Routing

Istio `VirtualService` + GeoIP-based routing at the API Gateway layer:

```yaml
# Pseudocode VirtualService snippet
- match:
  - headers:
      x-user-region:
        exact: "EU"
  route:
  - destination:
      host: account-service.eu-west.svc.cluster.local
```

- User region is determined at first login (IP geolocation → set `x-user-region` cookie + header).
- EU users are **pinned** to EU-West cluster. Cross-region requests are rejected with 403.

### 6.3 Right to Erasure — Distributed Saga

```
Client: DELETE /accounts/{id}
     │
     ▼
[Account Service]
  1. Validate user identity (re-authentication required)
  2. Mark account as "erasure-pending" (prevents new transactions)
  3. Publish: account.erasure-requested {accountId, requestId, timestamp}
     │
     ├─► [Order Service]
     │     - Anonymize all orders for accountId (set accountId → null, replace PII fields with "REDACTED")
     │     - Publish: order.erasure-complete {requestId}
     │
     ├─► [Portfolio Service]
     │     - Delete all holdings for accountId
     │     - Publish: portfolio.erasure-complete {requestId}
     │
     └─► [Settlement Adapter]
           - Ensure no pending settlement records reference accountId
           - Publish: settlement.erasure-complete {requestId}

[Account Service — Deletion Coordinator]
  - Await all erasure-complete events (timeout: 30 s)
  - Delete account record
  - Purge session tokens from Redis
  - Publish: account.erasure-done {requestId, timestamp}
  - Return 204 to client

[Backup / Audit System]
  - Erasure request is logged (requestId, timestamp) — the fact of erasure is retained
  - Backup jobs MUST honor erasure: purge account data from backups within 30-day backup rotation
```

**Performance impact**: Right-to-erasure saga is a low-frequency, high-latency operation (30 s timeout acceptable). It must NOT block the account service for other users (async saga, non-blocking).

### 6.4 GDPR Technical Controls

- **Encryption at rest**: PostgreSQL with AES-256 (Kubernetes Secrets + Sealed Secrets for key management).
- **Encryption in transit**: Istio mTLS between all services.
- **Data minimization**: Quote service holds no PII. Market Sim holds no PII.
- **Audit log**: All data access to Account/Order/Portfolio services is logged to regional immutable audit sink (e.g., OpenSearch with write-once index).
- **DPA / SCCs**: Cross-region Kafka replication MUST NOT carry PII topics. Separate Kafka topics for PII vs. non-PII events. MirrorMaker 2 configured to replicate only non-PII topics globally.

---

## 7. COBOL Settlement Adapter

### 7.1 Architecture

The COBOL settlement system is a **black box** — we do not modify it. The Settlement Adapter is an Anti-Corruption Layer (ACL) that bridges the event-driven microservices world to the batch file-exchange world.

```
[Order Service]
   │ kafka: order.completed (JSON)
   ▼
[Settlement Adapter — Kubernetes CronJob + Service]
   │
   ├─ Accumulator: Buffer completed orders in PostgreSQL staging table
   │
   ├─ File Generator (CronJob, runs at T-30 min before settlement window):
   │     - Query staging table for all orders not yet settled
   │     - Generate fixed-width flat file (COBOL copybook format)
   │     - Write to shared NFS / SFTP mount (or IBM MQ if available)
   │     - Mark orders as "settlement-file-generated"
   │
   ├─ COBOL Settlement System (external, untouched):
   │     - Processes file during nightly batch window (e.g., 18:00–22:00 UTC)
   │     - Writes confirmation/rejection file to shared mount
   │
   └─ File Consumer (CronJob, polls post-batch window):
         - Parse COBOL confirmation file
         - For each settled order: publish order.settlement-confirmed event
         - For each rejected order: publish order.settlement-failed event
         - Order Service consumes events → update order status

[Order Service]
   └─ Consumes settlement events → final order status update
```

### 7.2 Fixed-Width File Format

```
Field           Start  Length  Type         Notes
ORDER_ID        1      20      Alphanumeric  Left-justified, space-padded
ACCOUNT_ID      21     20      Alphanumeric  Left-justified
ORDER_TYPE      41     1       Char          B=Buy, S=Sell
QUANTITY        42     10      Numeric       Right-justified, zero-padded
PRICE           52     12      Numeric       8 digits + 2 decimals, no decimal point
ORDER_FEE       64     8       Numeric       6 digits + 2 decimals
ORDER_DATE      72     8       Numeric       YYYYMMDD
TRADE_DATE      80     8       Numeric       YYYYMMDD
STATUS          88     2       Alphanumeric  OK, RJ (reject), PE (pending)
FILLER          90     11      Space         Reserved
RECORD_LENGTH   100             Fixed
```

> **Note**: Actual copybook format must be reverse-engineered from the COBOL source or existing file samples before Phase 1 of implementation. This is a hard dependency.

### 7.3 Performance and Timing Analysis

| Parameter | Value | Risk |
|---|---|---|
| Settlement window | 4 hours (e.g., 18:00–22:00 UTC) | LOW — batch job; latency-insensitive |
| Orders per settlement file | Up to 500K rows/night at peak | LOW — file generation < 60 s at this volume |
| File parse time (Java NIO) | ~5 s for 500K rows | LOW |
| Retry on COBOL rejection | Max 3 retries with 1-hour hold | MEDIUM — requires compensation saga |
| File system reliability | NFS is a single point of failure | HIGH — see mitigation |
| COBOL system unavailability | Settlement window missed | HIGH — see mitigation |

**Mitigations:**
- Replace NFS with **SFTP + S3-compatible object store** as primary transfer mechanism; NFS as fallback.
- Implement **idempotent file naming** (settlement-{date}-{sequence}.dat) to allow safe re-submission.
- Circuit breaker in adapter: if COBOL confirmation file not received within 2 hours of upload, alert Ops and halt new file generation until resolved.
- All orders remain in `settlement-pending` status until confirmed; users see this in UI.

---

## 8. Deployment Architecture (Kubernetes + Istio)

### 8.1 Cluster Topology

Three independent Kubernetes clusters (one per region) connected via Istio multi-cluster (flat network model or gateway model):

```
┌──────────────────────────────────────────────────────────────────┐
│                       Global Layer                               │
│  Route53 / CloudFlare (GeoDNS + health routing)                  │
│  Kafka MirrorMaker 2 (replication between regions)               │
└──────────┬───────────────────────┬───────────────────────────────┘
           │                       │                       │
    ┌──────▼──────┐         ┌──────▼──────┐        ┌──────▼──────┐
    │  US-East    │         │  EU-West    │        │    APAC     │
    │  K8s Cluster│         │  K8s Cluster│        │  K8s Cluster│
    │             │         │             │        │             │
    │ Istio mesh  │         │ Istio mesh  │        │ Istio mesh  │
    │ + Envoy     │         │ + Envoy     │        │ + Envoy     │
    │             │         │             │        │             │
    │ All 6 svcs  │         │ All 6 svcs  │        │ All 6 svcs  │
    │ PostgreSQL  │         │ PostgreSQL  │        │ PostgreSQL  │
    │ Redis       │         │ Redis       │        │ Redis       │
    │ Kafka       │         │ Kafka       │        │ Kafka       │
    └─────────────┘         └─────────────┘        └─────────────┘
```

### 8.2 Istio Configuration

**Circuit Breakers (DestinationRule):**
```yaml
apiVersion: networking.istio.io/v1beta1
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
      http:
        http2MaxRequests: 1000
        pendingRequests: 200
```

**Retry Policy (VirtualService):**
```yaml
retries:
  attempts: 3
  perTryTimeout: 2s
  retryOn: gateway-error,connect-failure,retriable-4xx
```

**Timeout Budgets by Service:**

| Service | Per-call timeout | Retry attempts | Total budget |
|---|---|---|---|
| Quote Service (read) | 500 ms | 2 | ~1 s |
| Order Service (write) | 2 s | 1 (idempotent retry only) | 4 s |
| Account Service (read) | 500 ms | 2 | ~1 s |
| Portfolio Service (read) | 1 s | 2 | ~2 s |
| Settlement Adapter | 30 s (batch) | 0 (scheduled) | N/A |

### 8.3 Health Checks

All services expose:

```
GET /health/live    → 200 if JVM alive (Kubernetes liveness probe)
GET /health/ready   → 200 if DB + Redis connected (readiness probe)
GET /metrics        → Prometheus exposition format
```

Liveness probe failure → pod restart.
Readiness probe failure → pod removed from Istio routing (traffic drained, zero-downtime).

### 8.4 Resource Sizing (Initial)

| Service | Replicas (baseline) | CPU Request/Limit | Memory Request/Limit | HPA Range |
|---|---|---|---|---|
| Account Service | 3 | 250m / 1000m | 512Mi / 1Gi | 3–10 |
| Quote Service | 5 | 500m / 2000m | 1Gi / 2Gi | 5–30 |
| Order Service | 5 | 500m / 2000m | 1Gi / 2Gi | 5–20 |
| Portfolio Service | 3 | 250m / 1000m | 512Mi / 1Gi | 3–10 |
| Market Sim Service | 2 | 250m / 500m | 256Mi / 512Mi | 2–5 |
| Settlement Adapter | 1 | 250m / 500m | 256Mi / 512Mi | 1–2 |

**HPA metrics used:**
- CPU utilization target: 70%
- Custom metric for Order Service: `kafka_consumer_lag > 10000` → scale up

---

## 9. Zero-Downtime Migration (Strangler Fig)

### 9.1 Traffic Routing Strategy

Istio `VirtualService` traffic weights provide the control plane for the Strangler Fig:

```
Phase     Monolith %    Microservice %    Rollback trigger
────────────────────────────────────────────────────────
Phase 1      100%            0%           N/A (shadow mode)
Phase 2       90%           10%           Error rate > 1%
Phase 3       50%           50%           Error rate > 0.5%
Phase 4       10%           90%           Error rate > 0.1%
Phase 5        0%          100%           N/A (monolith decommissioned)
```

### 9.2 Shadow Mode (Phase 1)

Before routing any real traffic to microservices:
- Use Istio `HTTPFaultInjection` mirroring to send 100% of requests to both monolith (authoritative) and microservices (shadow, responses discarded).
- Compare responses: log divergences to a comparison service.
- Criterion to exit shadow mode: < 0.01% divergence over 72-hour window.

### 9.3 Feature Flags

Use a feature flag service (e.g., Unleash or LaunchDarkly) to control:
- Which user segments hit microservices (start with internal users / benchmark accounts).
- Per-feature rollout (e.g., enable Quote Service microservice for all users before enabling Order Service).

### 9.4 Database Synchronization During Dual-Write

During Phases 2–3, both monolith and microservices write to their respective data stores. A **Change Data Capture (CDC)** process (Debezium → Kafka) keeps them synchronized:

```
Monolith PostgreSQL
  ├─ Debezium CDC → Kafka topic: cdc.account.changes
  └─ Debezium CDC → Kafka topic: cdc.order.changes

Microservice PostgreSQL
  └─ CDC consumer applies changes (with deduplication)
```

**Risk**: Dual-write synchronization lag can cause brief inconsistencies. Mitigation: read-your-writes consistency (direct read from the service that performed the write, using session affinity).

### 9.5 Rollback Procedure

At any phase, rollback is:
1. Update Istio `VirtualService` weight to 100% monolith, 0% microservices.
2. Drain in-flight requests (Istio graceful drain, 30 s).
3. Pause CDC consumers to stop microservice DB writes.
4. Investigate divergence; fix before re-attempting next phase.

Total rollback time: < 2 minutes. No data loss if CDC lag < rollback window.

---

## 10. Observability Stack

### 10.1 Three Pillars

| Pillar | Tool | Data |
|---|---|---|
| Metrics | Prometheus + Grafana | RED (Rate, Errors, Duration) per service; JVM heap; Kafka consumer lag; Redis hit rate |
| Traces | Jaeger / Tempo (OpenTelemetry) | Distributed traces per request; latency breakdown across services |
| Logs | Fluent Bit → OpenSearch | Structured JSON logs; correlation IDs; NDJSON per Liberty service |

### 10.2 OpenTelemetry Integration

Istio emits traces in OpenTelemetry format. All services add OTel SDK for in-process span enrichment:

```java
// Java OTel auto-instrumentation via -javaagent:opentelemetry-javaagent.jar
// Zero code changes required for HTTP + JDBC spans
```

Trace sampling strategy:
- 100% sampling for Order and Account services (low volume, high business value).
- 1% sampling for Quote Service (extremely high volume).
- 100% sampling for error traces (tail-based sampling via OpenTelemetry Collector).

### 10.3 Key Dashboards

1. **Trading Platform SLO Dashboard**: p50/p95/p99 latency per service; error budget burn rate.
2. **Kafka Lag Dashboard**: Consumer lag per service per partition; MirrorMaker 2 replication lag.
3. **Database Dashboard**: PostgreSQL connections, query p99, replication lag.
4. **GDPR Compliance Dashboard**: Count of erasure requests, completion rate, pending erasures.
5. **Settlement Dashboard**: Orders in settlement-pending; COBOL file generation/consumption status.

### 10.4 Alerting Thresholds

| Alert | Threshold | Action |
|---|---|---|
| Quote Service p99 > 80 ms | 5-minute window | Scale up Quote pods; investigate Redis |
| Order Service error rate > 0.1% | 1-minute window | PagerDuty; traffic rollback candidate |
| Kafka consumer lag > 50K | 10-minute window | Scale consumer pods |
| Settlement file not confirmed +2h | — | Ops alert; halt new settlements |
| GDPR erasure pending > 30 days | — | Compliance alert |
| Database connection pool > 80% | 5-minute window | Scale service pods; check for connection leaks |

---

## 11. Performance Analysis & Capacity Planning

### 11.1 Expected vs. Peak Load Model

DayTrader is a benchmark application. "Production" load is defined by the benchmark scenario. We model two load levels:

| Scenario | Concurrent Users | Orders/sec | Quote Updates/sec | Notes |
|---|---|---|---|---|
| Steady State | 1,000 | 500 | 5,000 | Normal trading hours |
| Peak (market open) | 5,000 | 5,000 | 50,000 | First 30 min of trading day |
| Stress Test (2× peak) | 10,000 | 10,000 | 100,000 | Capacity headroom validation |
| Settlement Batch | n/a | 0 (batch) | Minimal | 18:00–22:00 UTC nightly |

### 11.2 Bottleneck Analysis by Component

#### 11.2.1 Quote Service — Most Likely Bottleneck at Peak

At 50,000 quote updates/sec:
- **Kafka broker**: At 50K small messages/sec (~1 KB each = 50 MB/s), well within a 3-broker cluster (capacity ~200 MB/s). **Not a bottleneck.**
- **Redis Pub/Sub fan-out**: 50K publish operations/sec × (number of subscribed pods). With 10 Quote Service pods each subscribing, Redis processes 50K publishes + 500K deliveries (fanout × 10) = 550K ops/sec. This approaches Redis single-node limit. **Requires Redis Cluster.**
- **WebSocket connections**: At 5,000 concurrent users watching ~10 symbols each, a pod handles up to 500 users × symbols. At 50K updates/sec across all symbols, each pod receives ~5K messages/sec to forward. With 10 pods, load is distributed. **Not a bottleneck with proper pod count.**
- **TimescaleDB writes**: 50K inserts/sec exceeds single-node capacity. **Mitigation: batch inserts, async fire-and-forget. Historical data is non-critical path.**

#### 11.2.2 Order Service — Saga Latency

Each buy/sell order triggers a 3-step saga:
1. Account Service: debit balance check + update (50–100 ms)
2. Order Service: create record (20–50 ms)
3. Portfolio Service: update holding (50–100 ms, async — can be decoupled)

**Synchronous path (steps 1+2)**: ~70–150 ms. Well within 500 ms p99 budget.
**Portfolio update (step 3)**: Can be async via event. Does NOT need to block order response.

At 5,000 orders/sec:
- Account Service: 5,000 account-debit TPS. PostgreSQL single primary: ~10K TPS. **Headroom exists; partition by account range if needed.**
- Order Service DB: 5,000 inserts/sec. PostgreSQL: ~10K TPS. **Adequate; add read replica for status queries.**
- Kafka: 5,000 `order.completed` events/sec. Trivial for Kafka. **Not a bottleneck.**

#### 11.2.3 Account Service — Session Store

At 5,000 concurrent users with 30-min sessions:
- Redis stores 5,000 session objects (~2 KB each = 10 MB total). **Trivial.**
- Login throughput: at 5,000 users logging in within 30 min = ~167 logins/min = ~3/sec. **Trivial.**
- Peak login: market open (all 5,000 users login within 5 min = 17/sec). **Still trivial.**

#### 11.2.4 Database Connection Pool Analysis

| Service | Pods (peak) | Connections/pod | Total DB connections |
|---|---|---|---|
| Account Service | 10 | 10 | 100 |
| Quote Service | 30 | 5 (TimescaleDB, async) | 150 |
| Order Service | 20 | 20 | 400 |
| Portfolio Service | 10 | 10 | 100 |
| **Total** | — | — | **~750** |

PostgreSQL default `max_connections = 100`. **Must increase to 1,000 + use PgBouncer for connection pooling.** PgBouncer in transaction mode supports 10K+ client connections multiplexed to 100–500 backend connections.

### 11.3 Scalability Ceilings

| Component | Current Ceiling | Ceiling Trigger | Mitigation |
|---|---|---|---|
| Redis single-node Pub/Sub | ~100K ops/sec | >30 Quote pods | Redis Cluster (hash-slot sharding by symbol) |
| PostgreSQL single primary (Order) | ~10K TPS | >5K orders/sec | Partition by account range; Citus extension |
| Kafka MirrorMaker 2 replication | ~100 MB/s | High-volume quote topics | Separate quote replication lane; increase MirrorMaker partitions |
| Istio sidecar (Envoy) CPU overhead | ~1–5% per pod | Under heavy load | Enable ztunnel (ambient mesh) instead of sidecar for high-throughput pods |
| WebSocket connections per pod | ~50K (JVM) | 50K users/pod | Horizontal scaling; KEDA autoscaling on WS connection count |
| JVM GC pause (Quote Service) | ~10–50 ms (G1GC) | Under memory pressure | Use ZGC; tune `-XX:MaxGCPauseMillis=10` |

### 11.4 Latency Budget Waterfall (End-to-End Order Submission)

```
Client → API Gateway (Istio ingress)             +5–10 ms   (TLS termination, routing)
API Gateway → Account Service (balance check)    +50–100 ms (DB read + lock)
Account Service → Order Service (create order)   +20–50 ms  (DB insert)
Order Service → Kafka (publish event)            +2–5 ms    (async, fire-and-forget)
Order Service → Client (response)                +5–10 ms   (network return)
                                        ──────────────────
Total p99 budget:                                ~80–175 ms  (synchronous path)
Portfolio update (async, via Kafka):             +50–200 ms  (not on critical path)
Settlement (batch, nightly):                     hours       (not on critical path)
```

The **p99 target of 500 ms** has ~300 ms of headroom. This headroom will be consumed by:
- Saga compensations on conflict (optimistic locking retry).
- Istio sidecar overhead under load.
- Database write amplification during dual-write phase.

### 11.5 Capacity Planning Checklist

Before each migration phase, validate:

- [ ] JMeter benchmark establishes p99 latency baseline for the phase.
- [ ] Prometheus alert for p99 > 80% of SLO is active.
- [ ] HPA tested under synthetic load; scale-up completes within 2 minutes.
- [ ] Redis memory usage < 60% at peak (headroom for burst).
- [ ] PostgreSQL `max_connections` and PgBouncer pool validated.
- [ ] Kafka consumer lag < 1,000 at 2× peak load.
- [ ] Istio circuit breaker tested with synthetic 5xx injection.
- [ ] Node autoscaling tested: cluster adds nodes within 5 minutes under pressure.
- [ ] Settlement adapter file generation completes within 30-minute pre-window.
- [ ] GDPR erasure saga completes within 30-second SLA for single user.

### 11.6 Missing Benchmarks (Critical Gaps)

See §14 for full list. The most critical are:

1. **Monolith baseline** — without this, no migration decision has a quantitative anchor.
2. **Kafka MirrorMaker 2 replication lag** under 50K quote events/sec — determines whether the <100 ms cross-region promise can be met.
3. **Istio sidecar overhead** under order processing load — Envoy adds ~1–5% CPU; at peak, this could exhaust CPU limits on Order Service pods.
4. **PgBouncer connection pool saturation** — tested at 2× expected connection count.
5. **Settlement file generation time** at maximum daily order volume.

---

## 12. Risk Register & Mitigation

| Risk | Probability | Impact | Mitigation |
|---|---|---|---|
| Monolith baseline never captured | High | Critical | Gate: no Phase 1 work without baseline benchmarks |
| Database decomposition causes data divergence | Medium | High | CDC reconciliation job; automated divergence alerts |
| Kafka MirrorMaker 2 exceeds 100 ms replication lag | Medium | Medium | Pre-production load test; separate replication lane for quotes |
| COBOL copybook format undocumented | High | High | Reverse-engineer from sample files before Phase 1 |
| GDPR erasure saga times out | Low | High | Saga with compensation; manual fallback procedure documented |
| Istio sidecar CPU overhead throttles Order Service | Medium | High | Benchmark with Istio enabled; consider ambient mesh (ztunnel) |
| Settlement window exceeded (COBOL unavailable) | Low | High | Retry logic; Ops runbook; SLA with settlement system team |
| Key engineer leaves during migration | Medium | Medium | Document all decisions in ADRs; pair programming on critical paths |
| Schema migration breaks monolith during dual-write | Medium | High | Blue/green database migrations; feature flags to disable dual-write |
| EU-West cluster outage affects GDPR compliance | Low | High | Multi-AZ within EU-West; RTO < 15 min; no cross-region EU data failover |

---

## 13. Implementation Sequencing

### Phase 0 — Foundation (Months 1–2)

**Goal**: Infrastructure, observability, and baseline. Zero code changes to monolith.

| Week | Task | Owner | Exit Criterion |
|---|---|---|---|
| 1–2 | Provision 3 Kubernetes clusters (one per region) with Istio | Platform | Clusters healthy, Istio mesh active |
| 1–2 | Deploy observability stack (Prometheus, Grafana, Jaeger, OTel Collector) | Platform | Dashboards live, alerts firing in test |
| 3–4 | Run JMeter benchmark suite against monolith | Performance | Baselines captured and committed to repo |
| 3–4 | Reverse-engineer COBOL copybook format from existing files | Settlement Team | Copybook documented and reviewed |
| 5–6 | Istio ingress in front of monolith (passthrough) | Platform | No latency regression (< 5 ms added) |
| 5–6 | Deploy Kafka clusters (all 3 regions) + MirrorMaker 2 | Platform | Replication lag < 50 ms at test load |
| 7–8 | Schema isolation in monolith DB (schema-per-domain, no data moved) | DBA | Monolith still operates on unified schema; migration scripts reviewed |

### Phase 1 — Quote Service Extraction (Months 3–4)

Quote Service is the best first extraction: no PII, read-heavy, naturally isolated.

| Week | Task | Exit Criterion |
|---|---|---|
| 9–10 | Implement Quote Service (Redis + TimescaleDB) | Unit tests pass; load test ≥ 10K requests/sec |
| 10–11 | Shadow mode: mirror quote reads to Quote Service | < 0.01% divergence over 72h |
| 11–12 | Istio traffic split: 10% → Quote Service | Error rate < 0.1%; latency within budget |
| 12–14 | Ramp to 50% → 90% → 100% | Stable for 48h at each step |
| 14–16 | Implement real-time WebSocket streaming | p99 stream delivery < 100 ms (intra-region) |
| 15–16 | Decommission quote reads from monolith | Monolith DB quote table becomes read-only |

### Phase 2 — Account Service Extraction (Months 5–6)

Highest GDPR sensitivity; must establish regional routing before Order.

| Week | Task | Exit Criterion |
|---|---|---|
| 17–18 | Implement Account Service with regional data routing | EU users route to EU-West cluster |
| 18–19 | Externalize HTTP session to Redis | No session loss during pod restart |
| 19–21 | Shadow mode + 10% traffic split | < 0.01% auth divergence |
| 21–24 | Ramp to 100%; GDPR erasure saga implemented and tested | Erasure saga completes < 30 s |

### Phase 3 — Order Service Extraction (Months 7–9)

Most complex: saga, settlement adapter, highest throughput requirement.

| Week | Task | Exit Criterion |
|---|---|---|
| 25–27 | Implement Order Service + orchestration saga | Saga happy path + compensation path tested |
| 27–29 | Implement Settlement Adapter (file generation + consumption) | End-to-end settlement test with COBOL system in staging |
| 29–31 | Shadow mode + gradual traffic split | p99 < 500 ms; error rate < 0.05% |
| 31–36 | Ramp to 100%; decommission monolith order path | — |

### Phase 4 — Portfolio Service Extraction (Months 10–11)

Depends on Order and Account services being stable.

| Week | Task | Exit Criterion |
|---|---|---|
| 37–40 | Implement Portfolio Service (CQRS read model) | Portfolio reads do not block order writes |
| 40–44 | Traffic migration + decommission monolith portfolio path | p99 read < 200 ms |

### Phase 5 — Market Sim + Cleanup (Months 12–13)

| Week | Task | Exit Criterion |
|---|---|---|
| 45–48 | Extract Market Simulation Service | Benchmark scenarios run against full microservices stack |
| 48–50 | Database extraction to per-service instances | Each service has its own PostgreSQL instance |
| 50–52 | Decommission monolith | No live traffic; archive EAR for 12 months |

### Phase 6 — Hardening (Months 14–18)

| Task | Description |
|---|---|
| Chaos engineering | Inject failures (pod kill, network partition, DB failover) and verify fault isolation |
| Load test at 2× peak | Validate scalability ceilings; fix bottlenecks |
| GDPR audit | Third-party review of data residency and erasure implementation |
| Security audit | Istio mTLS, secrets management, network policies |
| SLO review | Confirm all services meet stated p99 targets under production-like load |
| Documentation | Architecture Decision Records (ADRs), runbooks, on-call guide |

---

## 14. Missing Benchmarks & Open Questions

### Critical Missing Benchmarks

1. **Monolith performance baseline** — no migration metrics are meaningful without it.
   - Must measure: p50/p95/p99 per operation type, throughput ceiling, DB query plan at load.

2. **Kafka MirrorMaker 2 replication lag under load**
   - At 50K quote events/sec (1 KB each = 50 MB/s), what is the p99 replication lag across regions?
   - If > 80 ms, the 100 ms intra-region budget may be breached during replication events.

3. **Istio sidecar (Envoy) overhead under Order Service load**
   - At 5K TPS, what is the additional CPU consumed by Envoy sidecars?
   - If > 20% additional CPU, pod limits must be raised or ambient mesh adopted.

4. **PgBouncer pool saturation test**
   - Test at 2× expected connection count. Measure latency increase and connection queue depth.

5. **Redis Cluster performance under Pub/Sub fan-out**
   - At 50K publish events/sec with 30 pods subscribing: what is Redis cluster CPU and memory?

6. **Settlement file generation at max volume**
   - Generate a 500K-row fixed-width file. Measure time. Validate within 30-minute pre-window.

7. **GDPR erasure saga latency at scale**
   - Test erasure while 5K concurrent users are active. Measure saga completion time.
   - Verify erasure does not introduce lock contention in Order/Portfolio DBs.

### Open Architectural Questions

1. **Kafka vs. NATS for sub-10 ms intra-region quote fan-out**: If Kafka's ~5 ms producer latency is too high, NATS JetStream (sub-1 ms p99) could replace Kafka for the quote-update hot path within a region.

2. **CloudNativePG vs. managed RDS**: For per-service PostgreSQL, CloudNativePG on Kubernetes offers lower cost and colocation; managed RDS offers less operational burden. Decision must be made before Phase 3 DB extraction.

3. **Istio ambient mesh (ztunnel) vs. sidecar**: For high-throughput services (Quote, Order), sidecar overhead may be significant. Ambient mesh eliminates per-pod proxies but is newer and less battle-tested.

4. **COBOL system upgrade timeline**: If the COBOL settlement system will be replaced within 24 months, the ACL adapter complexity may not be worth full investment — a simpler file-drop adapter with manual reconciliation could be acceptable for the interim.

5. **Multi-cluster Istio model**: Flat network (all pods reachable across clusters) vs. gateway model (cross-cluster calls via ingress gateways). Flat network is simpler but has security implications; gateway model aligns with GDPR data residency by making cross-region calls explicit.

---

## Appendix A — Kafka Topic Inventory

| Topic | Producer | Consumers | Partitions | Retention | Cross-region replicated? |
|---|---|---|---|---|---|
| `quote.updated` | Market Sim | Quote Service, Portfolio Service | 50 (one per stock symbol range) | 24h | YES (non-PII) |
| `order.completed` | Order Service | Portfolio Service, Settlement Adapter | 20 | 7 days | NO (PII) |
| `order.settlement-confirmed` | Settlement Adapter | Order Service | 5 | 7 days | NO |
| `account.erasure-requested` | Account Service | Order Svc, Portfolio Svc, Settlement Adapter | 5 | 30 days | NO |
| `*.erasure-complete` | Various | Account Service (coordinator) | 5 | 30 days | NO |

---

## Appendix B — Technology Stack Summary

| Layer | Technology | Rationale |
|---|---|---|
| Service runtime | Java 21 + Quarkus (or Spring Boot 3) | Native compile support; lower memory vs. Liberty |
| API Gateway | Kong + Istio Ingress | GeoIP routing, rate limiting, JWT validation |
| Service mesh | Istio 1.21+ | mTLS, circuit breakers, traffic splitting, OTel traces |
| Messaging | Apache Kafka 3.x (KRaft mode) | Event-driven backbone; cross-region via MirrorMaker 2 |
| Hot cache | Redis 7 Cluster | Quote hot path, session store |
| Primary DB | PostgreSQL 16 + PgBouncer | Per-service, connection pooling |
| Time-series DB | TimescaleDB (PostgreSQL extension) | Quote history, OHLC data |
| CDC | Debezium (Kafka Connect) | Schema-to-microservice sync during dual-write |
| Observability | Prometheus + Grafana + Jaeger + OTel Collector | Full observability stack |
| CI/CD | Argo CD + Argo Rollouts | GitOps; canary and blue/green deployments |
| Secret management | HashiCorp Vault or Kubernetes Sealed Secrets | Key rotation, GDPR encryption keys |
| GDPR compliance | OpenSearch (audit logs, write-once) + Vault | Immutable audit trail, encryption key management |

---

*Sources consulted: microservices.io patterns, Confluent Kafka tier-1 bank case study, Kubernetes HPA documentation, Istio distributed tracing guide, ARMO Kubernetes GDPR compliance guide, AWS Strangler Fig prescriptive guidance, Debezium CDC documentation.*
