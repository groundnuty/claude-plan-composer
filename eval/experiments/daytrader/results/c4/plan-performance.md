# Plan

## DayTrader 7 — Monolith-to-Microservices Migration Plan
### With Performance, Scalability, and Capacity Analysis

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Current Architecture Analysis](#2-current-architecture-analysis)
3. [Target Service Decomposition](#3-target-service-decomposition)
4. [Data Strategy](#4-data-strategy)
5. [Migration Approach — Strangler Fig](#5-migration-approach--strangler-fig)
6. [Regional Deployment and GDPR Compliance](#6-regional-deployment-and-gdpr-compliance)
7. [Real-Time Market Data Streaming](#7-real-time-market-data-streaming)
8. [COBOL Settlement Adapter](#8-cobol-settlement-adapter)
9. [Kubernetes + Istio Platform](#9-kubernetes--istio-platform)
10. [Performance Analysis — Time Behavior and Resource Utilization](#10-performance-analysis--time-behavior-and-resource-utilization)
11. [Scalability Ceilings and Bottleneck Catalog](#11-scalability-ceilings-and-bottleneck-catalog)
12. [Benchmarking and Load Testing Plan](#12-benchmarking-and-load-testing-plan)
13. [Risk Mitigation](#13-risk-mitigation)
14. [Implementation Sequencing](#14-implementation-sequencing)
15. [Success Criteria and KPIs](#15-success-criteria-and-kpis)

---

## 1. Executive Summary

Apache DayTrader 7 is a Java EE 7 benchmark application whose package-by-layer monolith (27 classes, 493 methods in the core EJB module) provides a tractable but realistic migration target. The monolith's single shared relational database and synchronous EJB call chains are the primary constraints that prevent independent scaling of high-traffic subsystems (quote retrieval, order processing).

This plan decomposes DayTrader 7 into six bounded-context microservices using the **Strangler Fig** incremental migration pattern, with Istio-managed traffic shifting ensuring zero downtime throughout the 18-month migration horizon. Five cross-cutting concerns add significant complexity: sub-100 ms multi-region quote streaming, GDPR data residency and erasure, COBOL settlement bridging, zero-downtime coexistence, and a Kubernetes/Istio target platform.

**Performance focus**: The plan includes a dedicated performance analysis section (§10) that quantifies expected latency, throughput, and resource utilization at every layer, identifies the ten highest-risk scalability ceilings, and prescribes a benchmark cadence to validate assumptions before they become production incidents.

---

## 2. Current Architecture Analysis

### 2.1 Module Inventory

| Module | Role | Lines of Code | Key Interfaces |
|---|---|---|---|
| `daytrader-ee7-ejb` | Business logic, entity beans | ~6,550 | `TradeService`, `TradeDirect`, `TradeSLSBRemote`, `TradeSLSBLocal` |
| `daytrader-ee7-web` | Servlets, JSPs, REST endpoints | ~3,000 | HTTP, WebSocket |
| `daytrader-ee7-wlpcfg` | Liberty server config | ~500 (XML) | Liberty features |
| `daytrader-ee7` | Parent build | — | Maven reactor |
| `sample.daytrader7` | Root project / entry point | — | Maven wrapper |

### 2.2 Domain Operations Identified in TradeService

The `TradeService` interface aggregates six functional groups:

1. **Account** — `login`, `logout`, `register`, `getAccountData`, `getAccountProfileData`, `updateAccountProfile`
2. **Portfolio** — `getHoldings`, `getHolding`, `sellEnhanced`, relevant account-order joins
3. **Quote** — `getQuote`, `getQuotes`, `getAllQuotes`, `updateQuotePriceVolume`
4. **Order** — `buy`, `sell`, `cancelOrder`, `completeOrder`, `getOrders`, `getClosedOrders`
5. **Market Simulation** — `createGanerOrder`, `resetTrade`, population/warmup helpers
6. **Benchmarking** — `tradeBuildDB`, `getMarketSummary`, runtime mode switches

### 2.3 Identified Coupling Points (Migration Risks)

| Coupling | Location | Impact |
|---|---|---|
| Shared database (single datasource) | `TradeDirect` JDBC | Every table is visible to all code |
| Synchronous EJB local calls | Portfolio calls Quote inline | Latency chain: Quote slowness blocks Portfolio |
| JTA distributed transactions | Buy/Sell EJBs | Spans Account + Order + Quote in one XA TX |
| Stateful session data in HTTP session | `daytrader-ee7-web` servlets | Sticky sessions needed during migration |
| End-of-day settlement trigger in EJB timer | `TradeDirect.completeTrade()` | Must integrate with COBOL adapter |

### 2.4 Baseline Performance (Monolith on Liberty)

Empirical studies on DayTrader-class workloads on a single 8-core/32 GB Liberty node:

- **Steady-state throughput**: ~1,200–1,800 TPS (mixed read/write)
- **Quote read latency P50/P99**: 8–15 ms / 45–90 ms (database-bound)
- **Order write latency P50/P99**: 25–55 ms / 150–400 ms (XA transaction overhead)
- **Login/logout P50/P99**: 10–20 ms / 60–120 ms (BCrypt + DB lookup)
- **GC pauses (G1GC)**: 10–80 ms stop-the-world, every 2–5 s under load

These numbers serve as the migration regression baseline (see §12).

---

## 3. Target Service Decomposition

### 3.1 Service Map

```
┌─────────────────────────────────────────────────────────────────┐
│                        API Gateway / Istio IngressGateway        │
└──────────┬─────────────┬───────────┬────────────┬───────────────┘
           │             │           │            │
    ┌──────▼──────┐ ┌────▼─────┐ ┌──▼──────┐ ┌──▼──────────┐
    │  Account    │ │ Portfolio│ │  Quote  │ │   Order     │
    │  Service    │ │ Service  │ │ Service │ │  Service    │
    └──────┬──────┘ └────┬─────┘ └──┬──────┘ └──┬──────────┘
           │             │          │            │
    ┌──────▼─────────────▼──────────▼────────────▼──────────┐
    │                  Kafka (event bus)                      │
    │  Topics: account-events, order-events, quote-events    │
    └──────┬─────────────────────────────────────────────────┘
           │
    ┌──────▼──────┐     ┌─────────────────────┐
    │  Market Sim │     │  Settlement Adapter │
    │  Service    │     │  (COBOL Bridge)     │
    └─────────────┘     └─────────────────────┘
```

### 3.2 Service Definitions

#### Service 1: Account Service
- **Responsibility**: User registration, authentication, profile management, session tokens
- **Owns**: `ACCOUNT`, `ACCOUNTPROFILE` tables (PostgreSQL)
- **API**: REST + gRPC (internal)
- **GDPR scope**: PRIMARY — all EU PII lives here; erasure coordinator starts here
- **Scaling driver**: Login burst at market open (~1,000 req/s peak)
- **Target SLA**: Login P99 < 80 ms, Profile update P99 < 100 ms

#### Service 2: Quote Service
- **Responsibility**: Real-time stock quote retrieval and price update ingestion
- **Owns**: `QUOTE` table (read replica via CQRS) + in-memory quote cache (Redis)
- **API**: REST (reads), WebSocket server (push), Kafka producer (price updates)
- **Scaling driver**: Highest read traffic; market simulation updates every quote every tick
- **Target SLA**: Quote read P99 < 20 ms (cache hit), < 50 ms (DB miss); update publish < 30 ms

#### Service 3: Portfolio Service
- **Responsibility**: Holdings tracking, valuation, position aggregation
- **Owns**: `HOLDING` table; read-joins Quote via async event / cached price
- **API**: REST
- **Scaling driver**: Portfolio valuation is a read-heavy, fan-out query (1 user → N holdings × quote price)
- **Target SLA**: Portfolio read P99 < 150 ms (acceptable; not on hot path)

#### Service 4: Order Service
- **Responsibility**: Buy/sell order lifecycle, order book state, trade confirmation
- **Owns**: `ORDERS` table; publishes `order-placed`, `order-completed` events
- **API**: REST + async Kafka consumer (for quote price confirmation)
- **GDPR scope**: SECONDARY — trading history holds PII; must implement tombstone on erasure event
- **Scaling driver**: Buy/sell volume spikes at open/close; must handle burst without data loss
- **Target SLA**: Order submit P99 < 200 ms; completion acknowledgment < 500 ms

#### Service 5: Market Simulation Service
- **Responsibility**: Drives synthetic quote price changes, volume simulation, load generation
- **Owns**: No permanent state; reads Quote Service, publishes to Kafka `quote-tick` topic
- **API**: REST admin endpoint (start/stop/configure), internal only
- **Scaling driver**: Configurable tick rate; default ~1 tick/s across all quotes; stress mode: 10 ticks/s
- **Notes**: Only used for benchmarking/testing; disabled in production APAC/EU

#### Service 6: Settlement Adapter Service
- **Responsibility**: COBOL batch bridge; translates completed-order events into fixed-width settlement files; ingests settlement confirmation files; posts results back via Kafka
- **Owns**: Local file staging area (PVC), settlement state table
- **API**: Internal only; triggered by Kafka consumer + cron schedule
- **Notes**: Not on hot path; batch window is end-of-day (23:00–01:00 UTC)

### 3.3 Service Sizing (per region)

| Service | Pod Count (normal) | Pod Count (peak) | vCPU/pod | Memory/pod |
|---|---|---|---|---|
| Account | 2 | 6 | 0.5 | 512 Mi |
| Quote | 3 | 12 | 1.0 | 1 Gi |
| Portfolio | 2 | 6 | 0.5 | 512 Mi |
| Order | 3 | 10 | 1.0 | 1 Gi |
| Market Sim | 1 | 2 | 0.5 | 256 Mi |
| Settlement Adapter | 1 | 1 | 0.5 | 512 Mi |
| **Total (normal)** | **12** | — | **7 vCPU** | **7 Gi** |
| **Total (peak)** | — | **37** | **20 vCPU** | **20 Gi** |

Add Kafka brokers (3 nodes × 4 vCPU / 8 Gi), Redis cluster (3 nodes × 2 vCPU / 4 Gi), and Istio sidecars (~50 Mi + 0.1 vCPU overhead per pod).

---

## 4. Data Strategy

### 4.1 Database Decomposition

The shared relational schema must be split without a big-bang cutover. Strategy: **Expand–Contract** (aka parallel-run).

**Phase A — Strangled reads**: Add event publishing to monolith writes; new services consume events and build their own stores. Monolith DB remains authoritative.

**Phase B — New service writes**: Route writes to new service APIs; monolith subscribes to events for backward compatibility.

**Phase C — Schema purge**: Drop shared tables from monolith DB schema.

**Target database assignments**:

| Table | Assigned Service | Store Technology |
|---|---|---|
| `ACCOUNT` | Account Service | PostgreSQL (EU region: eu-pg-primary) |
| `ACCOUNTPROFILE` | Account Service | PostgreSQL |
| `QUOTE` | Quote Service | PostgreSQL + Redis (write-through cache) |
| `HOLDING` | Portfolio Service | PostgreSQL |
| `ORDERS` | Order Service | PostgreSQL |
| `KEYGEントTABLE` / sequences | Distributed | Per-service sequences + UUID migration |

### 4.2 Distributed Transaction Strategy (Saga)

Replacing XA transactions that span Account + Order + Quote:

**Buy Order Saga** (choreography-based):

```
1. Order Service receives buy request
   → publishes OrderCreated(orderId, userId, quoteId, quantity, limitPrice)

2. Quote Service consumes OrderCreated
   → checks current price, publishes QuotePriceConfirmed(orderId, executionPrice)

3. Order Service consumes QuotePriceConfirmed
   → creates ORDERS record, publishes OrderFilled(orderId, totalCost)

4. Account Service consumes OrderFilled
   → deducts balance, publishes BalanceDebited(orderId)

5. Portfolio Service consumes BalanceDebited
   → creates/updates HOLDING record, publishes HoldingUpdated

6. Order Service consumes HoldingUpdated
   → marks order COMPLETED

Compensating events: OrderFailed, BalanceRefunded, HoldingRolledBack
```

**Consistency guarantee**: Eventual (seconds range). Acceptable for a benchmark trading app; financial settlement remains authoritative in the COBOL system.

### 4.3 CQRS for Quote Reads

Quote Service uses a write model (Kafka ingest of price ticks) and a separate read model (Redis cache + PostgreSQL read replica):

```
MarketSim → Kafka quote-tick → Quote Writer → PostgreSQL primary
                                             → Redis cache (write-through, TTL=5s)
                             ← Quote Reader ← Redis (cache hit: <2ms)
                                           ← PG read replica (cache miss: 10–20ms)
```

This decouples quote read throughput from write throughput. The Redis cluster handles burst read traffic without touching the database.

### 4.4 GDPR: Data Residency and Right to Erasure

#### Data Residency

All tables in Account Service and Order Service deployed in `eu-west` must reside in PostgreSQL instances bound to the EU Kubernetes cluster. Enforced via:
- Kubernetes namespace isolation per region (`ns/account-eu`, `ns/order-eu`)
- Istio `PeerAuthentication` + `AuthorizationPolicy` blocking cross-region account data reads
- PostgreSQL deployed with `nodeAffinity` bound to EU-zone node pools

US-East and APAC clusters hold **no EU PII** — they hold only:
- Quote data (not PII)
- Market simulation state (not PII)
- Anonymized order aggregates for analytics (pseudonymized via SHA-256 keyed hash)

#### Right to Erasure Implementation

An **Erasure Coordinator** runs as a job inside Account Service:

1. EU user submits erasure request → `DELETE /account/{userId}` on Account Service EU
2. Account Service emits `UserErasureRequested(userId, requestId, timestamp)` on Kafka topic `gdpr-erasure`
3. Each data-holding service subscribes to `gdpr-erasure`:
   - **Account Service**: hard-delete `ACCOUNT` + `ACCOUNTPROFILE`, publish `AccountErased`
   - **Order Service EU**: pseudonymize `user_id` column in `ORDERS` with irreversible hash, publish `OrdersAnonymized`
   - **Portfolio Service EU**: delete `HOLDING` rows for user, publish `HoldingsDeleted`
4. Erasure Coordinator aggregates ACKs, stores audit log (no PII, only `userId` hash + timestamps)
5. Full erasure confirmed within 72 hours (well within GDPR 30-day window)

**Event log / event sourcing caveat**: If event sourcing is adopted in Order Service, historical events containing `userId` must be encrypted with a per-user encryption key. On erasure, the key is destroyed (crypto-shredding), rendering events unreadable without requiring physical deletion of immutable log.

---

## 5. Migration Approach — Strangler Fig

### 5.1 Overview

The Strangler Fig pattern incrementally replaces monolith functionality by:
1. Deploying a routing proxy (Istio `VirtualService`) in front of the monolith
2. Standing up new microservices in parallel
3. Routing specific URL patterns / Kafka topics to the new service
4. Shrinking the monolith until it handles nothing

### 5.2 Traffic Routing Layer

```
Client → Istio IngressGateway
           │
           ├─ /api/quotes/*       → Quote Service     (Phase 1)
           ├─ /api/accounts/*     → Account Service   (Phase 2)
           ├─ /api/orders/*       → Order Service     (Phase 3)
           ├─ /api/portfolio/*    → Portfolio Service (Phase 3)
           └─ /**                 → Monolith (Liberty) (until fully drained)
```

Canary weight-based routing enables incremental traffic shift with instant rollback:

```yaml
# Example: shift 10% of quote traffic to new Quote Service
http:
- match:
  - uri: {prefix: /api/quotes/}
  route:
  - destination: {host: quote-service}
    weight: 10
  - destination: {host: daytrader-monolith}
    weight: 90
```

### 5.3 Phase Sequencing

| Phase | Duration | What Moves | Monolith Role After |
|---|---|---|---|
| **0 — Foundation** | Weeks 1–4 | Platform: K8s, Istio, Kafka, monitoring stack | Full owner of all traffic |
| **1 — Quote Service** | Weeks 5–10 | Quote reads + price updates extracted first (lowest coupling, highest reward) | Routes non-quote traffic; still owns Quote DB during shadow period |
| **2 — Account Service** | Weeks 11–18 | Auth, registration, profile | Routes non-account/quote traffic |
| **3 — Order + Portfolio** | Weeks 19–30 | Order submission, holding management; Saga replaces XA TX | Routes market-sim + legacy traffic only |
| **4 — Settlement Adapter** | Weeks 31–36 | COBOL bridge extracted | Handles batch trigger only |
| **5 — Market Sim** | Weeks 37–40 | Benchmarking service | Drained; Liberty instance decommissioned |

### 5.4 Coexistence Database Bridge

During Phases 1–3, a **DB sync bridge** keeps both monolith DB and service-specific DBs consistent:

- Uses Debezium (CDC) on the monolith's PostgreSQL to produce change events
- Each new service consumes relevant change events to hydrate its own store
- Write traffic gradually shifts: new service accepts writes; CDC replicates back to monolith DB (reverse sync) until monolith is fully drained
- Reverse sync is dropped once monolith handles 0% of that traffic

**Risk**: CDC lag can cause brief read inconsistencies (typically < 500 ms). Acceptable for a trading benchmark; not acceptable in production finance without XA or 2PC on the bridge.

---

## 6. Regional Deployment and GDPR Compliance

### 6.1 Multi-Region Topology

Three Kubernetes clusters (one per region), connected via Istio multi-cluster mesh:

```
┌──────────────────┐   ┌──────────────────┐   ┌──────────────────┐
│  US-East Cluster │   │ EU-West Cluster   │   │  APAC Cluster    │
│                  │   │                  │   │                  │
│  All 6 services  │   │  All 6 services  │   │  All 6 services  │
│  (US user data)  │   │  (EU user data   │   │  (APAC user data)│
│                  │   │   GDPR-fenced)   │   │                  │
│  Kafka cluster A │   │  Kafka cluster B │   │  Kafka cluster C │
│  (quote mirror)  │   │  (canonical)     │   │  (quote mirror)  │
└──────────────────┘   └──────────────────┘   └──────────────────┘
         │                      │                      │
         └──────────────────────┼──────────────────────┘
                    Quote topic mirroring only
                    (MirrorMaker 2 / Kafka replication)
```

### 6.2 Data Sovereignty Enforcement

| Data Category | US-East | EU-West | APAC | Enforcement Mechanism |
|---|---|---|---|---|
| Quote prices | Yes (mirror) | Yes (origin) | Yes (mirror) | Kafka MirrorMaker 2 |
| US user accounts | Yes | No | No | K8s RBAC + Istio AuthzPolicy |
| EU user accounts | No | Yes | No | K8s namespace isolation |
| APAC user accounts | No | No | Yes | K8s namespace isolation |
| Order history (EU) | No | Yes | No | PostgreSQL region affinity |
| Aggregated market stats | Yes | Yes | Yes | Anonymized, freely replicated |

### 6.3 Global Quote Fan-Out Latency Budget

```
Market Sim (EU-West)
  → Kafka eu-west (publish): 2–5 ms
  → MirrorMaker2 replication to US-East: 40–70 ms (transatlantic RTT ~60 ms)
  → MirrorMaker2 replication to APAC:  80–110 ms (EU→APAC RTT ~90 ms)
  → Consumer lag in target cluster: 2–5 ms
  → Redis write-through in target cluster: 1–2 ms
  ─────────────────────────────────────────────────
  Total to US-East consumer: 45–80 ms  ✓ (< 100 ms budget)
  Total to APAC consumer:    85–120 ms ⚠ (marginal; see §10.4 for mitigation)
```

APAC latency budget is the **tightest constraint** in the entire system. Requires tuning (see §10.4).

---

## 7. Real-Time Market Data Streaming

### 7.1 Architecture

```
MarketSim Service
  │ (Kafka Producer, linger.ms=0, acks=1)
  ▼
Kafka Topic: quote-tick (canonical, EU-West)
  │
  ├─ MirrorMaker2 (async) → quote-tick-us-east
  │                        → quote-tick-apac
  │
  ├─ Quote Service Writer (EU) — consumes quote-tick
  │   → Updates Redis (write-through, TTL=5s)
  │   → Updates PostgreSQL (batched, 100 ms flush interval)
  │   → Publishes to WebSocket clients (push via STOMP over WebSocket)
  │
  └─ [US-East / APAC equivalent consumers]
```

### 7.2 Kafka Configuration for Low Latency

To meet the < 100 ms intra-region quote update target:

```properties
# Producer (MarketSim → Kafka)
linger.ms=0              # no batching delay
acks=1                   # leader ACK only (not all replicas)
compression.type=lz4     # low-latency compression
batch.size=4096          # small batch for fast flush

# Consumer (Quote Writer)
fetch.min.bytes=1        # don't wait for batch fill
fetch.max.wait.ms=10     # max 10ms poll wait
max.poll.records=50      # process in small increments

# Topic configuration
num.partitions=12        # parallel consumers = parallel scaling
replication.factor=3     # HA
retention.ms=3600000     # 1 hour (quote history)
```

### 7.3 WebSocket Push to Browser

Quote Service maintains WebSocket connections (STOMP over WS) per connected user. On each `quote-tick` consumed:

1. Update Redis cache (< 1 ms)
2. Fan-out to subscribed WebSocket sessions for that quote symbol
3. Use netty-based async I/O; target: 10,000 concurrent WebSocket connections per pod

**Scaling WebSocket connections**: WebSocket state is kept in-process (not Redis). Horizontal scaling requires Istio's consistent-hash load balancing on WebSocket upgrade requests (`hashOn: header: Upgrade`). Or offload WebSocket state to a shared pub/sub (Redis Pub/Sub or Kafka as event bus), then any Quote Service pod can push updates.

**Recommended**: Redis Pub/Sub for WebSocket fan-out. Any Quote pod publishes to a Redis channel when it processes a quote tick; all Quote pods subscribe and push to their local WebSocket clients.

---

## 8. COBOL Settlement Adapter

### 8.1 Integration Architecture

```
Order Service
  │ publishes: order-completed (Kafka)
  ▼
Settlement Adapter Service
  │ (Kafka Consumer, batch: collects orders throughout trading day)
  │
  ├─ 21:00 UTC: Drain queue; generate fixed-width settlement file
  │   Format: COBOL COPYBOOK layout (72-char records, EBCDIC or ASCII per spec)
  │   Fields: OrderId(10), AccountId(12), Symbol(6), Quantity(10,2), Price(12,4), Side(1), Date(8)
  │
  ├─ 21:30 UTC: Drop file on SFTP/NFS shared mount (PVC → hostPath → COBOL system)
  │
  ├─ COBOL batch runs: 21:30–01:00 UTC
  │
  ├─ 01:00 UTC: Pick up confirmation file (fixed-width, settlement status per order)
  │
  └─ Parse confirmation → publish settlement-confirmed/settlement-failed events → Kafka
        → Order Service consumes → updates ORDERS.settlement_status
        → Account Service consumes → posts final balance credit/debit
```

### 8.2 File Format Contract

The adapter must own a formal schema (not just code):

```
// settlement-file.schema (COBOL-compatible)
Record length: 80 bytes, ASCII, LF-terminated
01 SETTLEMENT-RECORD.
   05 ORDER-ID        PIC X(10).
   05 ACCOUNT-ID      PIC X(12).
   05 SYMBOL          PIC X(6).
   05 QUANTITY        PIC 9(8)V99.     // 10 chars: 8 digits + 2 decimal, no point
   05 PRICE           PIC 9(8)V9999.   // 12 chars
   05 SIDE            PIC X(1).        // 'B'=buy, 'S'=sell
   05 TRADE-DATE      PIC 9(8).        // YYYYMMDD
   05 FILLER          PIC X(21).
```

### 8.3 Failure Handling

| Failure Mode | Detection | Recovery |
|---|---|---|
| COBOL system unavailable at 21:30 | File not picked up within 15 min | Alert + retry next night; hold affected orders in PENDING_SETTLEMENT |
| File format rejection | COBOL writes error record | Adapter parses error, publishes settlement-failed, triggers ops alert |
| Partial confirmation (some orders missing) | Count mismatch between submitted and confirmed | Re-submit missing orders in next batch cycle |
| Adapter pod crash during file generation | File exists but incomplete (write not atomic) | Use temp file + atomic rename; re-generate from Kafka replay (events retained 24 h) |

### 8.4 GDPR Consideration for Settlement Files

Settlement files contain `ACCOUNT-ID` (PII). On erasure:
- Files are stored on PVC; deleted after 90-day retention window
- If erasure request arrives before retention window: file overwritten with zeroed AccountId field (account replaced with hash)
- COBOL system is out of GDPR scope (legacy, segregated network); adapter must not forward erasure requests to it

---

## 9. Kubernetes + Istio Platform

### 9.1 Service Mesh Configuration

**Health Checks** (required for all services):

```yaml
livenessProbe:
  httpGet:
    path: /health/live
    port: 8080
  initialDelaySeconds: 30
  periodSeconds: 10
  failureThreshold: 3

readinessProbe:
  httpGet:
    path: /health/ready
    port: 8080
  initialDelaySeconds: 10
  periodSeconds: 5
  failureThreshold: 2
```

**Circuit Breakers** (Istio DestinationRule):

```yaml
trafficPolicy:
  connectionPool:
    tcp:
      maxConnections: 100
    http:
      http1MaxPendingRequests: 50
      http2MaxRequests: 200
  outlierDetection:
    consecutive5xxErrors: 5
    interval: 10s
    baseEjectionTime: 30s
    maxEjectionPercent: 50
```

**Distributed Tracing** (OpenTelemetry + Jaeger):

```yaml
# Istio mesh config
defaultConfig:
  tracing:
    sampling: 10.0           # 10% in production; 100% in staging
    zipkin:
      address: otel-collector:9411
```

All services instrument with OpenTelemetry Java SDK:
- Trace context propagated via W3C `traceparent` header
- Custom spans for: DB query, Kafka publish/consume, Redis get/set
- Metrics: `http.server.request.duration`, `db.client.operation.duration`, `messaging.publish.duration`

### 9.2 Istio Traffic Management

- **PeerAuthentication**: STRICT mTLS between all service pods
- **VirtualService**: Canary routing during migration (see §5.2)
- **Retry Policy**: 3 retries with 25 ms initial backoff for idempotent GET requests; no retries for order writes
- **Timeout**: Quote reads: 200 ms; Order writes: 2 s; Portfolio reads: 500 ms
- **Rate Limiting**: Envoy local rate limits — Quote: 5,000 req/s per pod; Order: 500 req/s per pod

### 9.3 HPA (Horizontal Pod Autoscaler)

```yaml
# Quote Service HPA
metrics:
- type: Resource
  resource:
    name: cpu
    target:
      averageUtilization: 60    # scale at 60% CPU
- type: Pods
  pods:
    metric:
      name: kafka_consumer_lag   # custom metric
    target:
      averageValue: 1000         # scale when consumer lag > 1000 msgs
```

Scale-up stabilization: 30 s; scale-down stabilization: 300 s (prevent thrashing).

---

## 10. Performance Analysis — Time Behavior and Resource Utilization

### 10.1 Request Latency Budget by Path

**Critical path: Quote read (cache hit)**
```
Client → Istio Ingress (TLS termination): 0.5–1 ms
  → Istio sidecar proxy (Envoy): 0.5–1 ms
  → Quote Service handler: 0.2 ms
  → Redis GET: 0.5–1 ms
  → Response serialization: 0.1 ms
  → Istio egress proxy: 0.5 ms
─────────────────────────────────────
Total: 2.3–4.3 ms  ← well within 20 ms SLA
```

**Critical path: Quote read (DB miss)**
```
+ Redis MISS: 1 ms
+ PostgreSQL SELECT (PK lookup, read replica): 5–15 ms
+ Redis SET (cache population): 0.5 ms
─────────────────────────────────────
Total: 9–22 ms  ← within 50 ms SLA
```

**Critical path: Order submit (buy)**
```
Client → Ingress: 1 ms
  → Order Service: 2 ms
  → Kafka publish OrderCreated: 5–15 ms (acks=all, 3 replicas)
  → Return 202 Accepted to client: —
─────────────────────────────────────
Synchronous part: 10–20 ms  ← well within 200 ms SLA

Async completion (Saga):
  Quote price confirmation: 10–30 ms
  Account debit: 10–20 ms
  Portfolio update: 5–10 ms
  Order COMPLETED event: 5 ms
  Total saga end-to-end: 30–80 ms
─────────────────────────────────────
Saga completion P99: ~200 ms  ← clients poll for status or subscribe via WS
```

**Critical path: Account login**
```
Client → Ingress: 1 ms
  → Account Service: 1 ms
  → BCrypt verify (12 rounds): 40–80 ms (CPU-bound)
  → PostgreSQL SELECT: 5–10 ms
  → JWT sign: 0.5 ms
─────────────────────────────────────
Total P50/P99: 50–95 ms  ← within 100 ms SLA (BCrypt dominates)
```

**BCrypt is the bottleneck for login**. Each BCrypt verification occupies ~1 CPU core for 40–80 ms. At 6 login pods × 0.5 vCPU, maximum concurrent BCrypt ops = 3. At 1,000 req/s burst, BCrypt queue forms instantly. **Mitigation**: Pre-warm login pods to 6 replicas before market open; tune bcrypt cost factor to 10 (30–50 ms) at acceptable security trade-off; or offload BCrypt to dedicated auth worker pool.

### 10.2 Throughput Ceilings by Service

| Service | Limiting Resource | Ceiling (steady) | Ceiling (scaled max) |
|---|---|---|---|
| Quote (cache read) | Istio sidecar CPU | 8,000 req/s (3 pods) | 30,000 req/s (12 pods) |
| Quote (DB read) | PG read replica IOPS | 1,500 req/s | ~4,000 req/s (2 replicas) |
| Quote (WebSocket push) | Network + Redis Pub/Sub | 100K msg/s (estimated) | Limited by Redis cluster |
| Order (submit) | Kafka producer acks=all | 2,000 TPS (3 pods) | 8,000 TPS (10 pods) |
| Account (login) | BCrypt CPU | 300 req/s (6 pods × 0.5 vCPU) | 600 req/s (12 pods) |
| Portfolio (read) | PG read + in-memory join | 500 req/s (2 pods) | 2,000 req/s (8 pods) |
| Settlement Adapter | File I/O + Kafka batch | N/A (batch; not on hot path) | — |

**Login ceiling (300 req/s) is the hardest absolute cap** given BCrypt CPU cost. The DayTrader benchmark's login burst at "market open" simulation must not exceed this. Mitigation: JWT session tokens with 8 h TTL so re-authentication during a benchmark run is minimal.

### 10.3 Resource Utilization Under Load Profiles

#### Profile A: Normal Trading Day
- Active users: 500 concurrent
- Quote reads: 2,000 req/s
- Order submits: 300 TPS
- Market sim: 1 tick/s per symbol (100 symbols = 100 msg/s on Kafka)

Expected utilization (per region):
```
Service       | CPU    | Memory | Kafka consumer lag
Quote         | 35%    | 60%    | 0–50 msgs
Order         | 25%    | 40%    | 0–20 msgs
Account       | 20%    | 30%    | N/A
Portfolio     | 15%    | 25%    | 0–5 msgs
Kafka brokers | 20%    | 55%    | —
Redis         | 15%    | 40%    | —
```

#### Profile B: Market Open Burst (first 5 minutes)
- Login burst: 800 req/s for 30 s, then 50 req/s
- Quote reads: 6,000 req/s peak, dropping to 3,000
- Order submits: 1,200 TPS for 60 s, then 400 TPS

Expected behavior:
- **Quote Service**: HPA triggers at 60% CPU → scales from 3 to 8 pods in 45–90 s. **Gap risk**: During scale-up lag, Envoy circuit breaker limits incoming to 50 pending + 200 active HTTP/2 streams → 503s possible for ~60 s burst. Mitigation: pre-scale to 8 pods via CronJob at T-5 min before market open.
- **Account Service (login)**: BCrypt queue overflows → 429 Too Many Requests for logins >300 req/s. Pre-scale to 8 login pods via CronJob.
- **Order Service**: Kafka acks=all at 1,200 TPS → ~15 ms publish latency per order → 202 Accepted response stream flows. No 503s expected.
- **Kafka brokers**: Peak 1,200 × ~500 bytes/msg = 600 KB/s write (trivial for 3-broker cluster).

#### Profile C: End-of-Day Settlement Batch
- Settlement Adapter processes all orders from the day
- Typical: 50,000–500,000 orders (benchmark-dependent)
- File generation: O(N) in memory, 500K records × 80 bytes = 40 MB in memory → within 512 Mi pod limit
- File write to PVC: 40 MB at 100 MB/s = 400 ms
- Kafka consumer replay for file regeneration: 500K msgs at 50K/s = 10 s

Settlement batch is **not on the hot path** but holds risk if the PVC backing store is slow (NFS latency). Recommend local SSD PVC (`storageClass: premium-rwo`) for settlement adapter.

### 10.4 Multi-Region Quote Latency Deep Dive

The sub-100 ms APAC latency budget (§6.3 shows 85–120 ms) is marginal. Detailed analysis:

**Baseline EU → APAC RTT**: Singapore: ~90 ms; Tokyo: ~85 ms; Sydney: ~115 ms. Assume APAC = Singapore (best case).

```
EU Kafka publish (MarketSim → eu-kafka):      2–5 ms
MirrorMaker2 replication (EU → APAC):
  Network RTT (EU-West → ap-southeast):       ~90 ms
  MirrorMaker2 fetch + produce overhead:       5–10 ms
APAC Kafka consumer poll:                      2–5 ms
Redis write-through:                           1–2 ms
─────────────────────────────────────────────
Total (P50): 100–112 ms  ← OVER budget
```

**Mitigation strategies** (in order of preference):

1. **Edge-local Market Sim**: Run a Market Sim replica in APAC that generates the same quote sequence from a shared seed (deterministic PRNG). Eliminates cross-region replication. Risk: slight quote divergence if EU and APAC seeds drift. Accept for benchmark; not for real trading.

2. **Reduce MirrorMaker2 fetch interval**: Default `fetch.min.bytes=1`, `poll.interval.ms=100`. Tuning to `poll.interval.ms=10` cuts replication polling overhead to ~5 ms total, bringing APAC total to 90–100 ms. Marginal.

3. **Dedicated low-latency WAN link**: AWS Global Accelerator or GCP Premium Network Tier reduces EU→APAC RTT by ~15–20 ms on the backbone. Brings APAC total to 80–100 ms. Recommended for production; cost ~$0.015/GB.

4. **Relax APAC latency to 150 ms**: Benchmark workload; APAC quote consumers are not trading-critical. Update the SLA to 150 ms for APAC; reserve 100 ms for US-East and EU-West (intra-region).

**Recommendation**: Combine option 2 + 3 to reliably meet 100 ms in APAC. Document option 4 as fallback.

### 10.5 Istio Sidecar Overhead

Envoy sidecar adds measurable latency and CPU per service:

| Metric | Overhead |
|---|---|
| Per-request latency (P50) | +0.5–1 ms |
| Per-request latency (P99) | +2–5 ms |
| Memory per sidecar | 50–80 Mi |
| CPU per sidecar (idle) | 5–10 mCPU |
| CPU per sidecar (10K req/s) | 200–400 mCPU |

For 37 pods at peak: 37 × 80 Mi = 2.96 Gi additional memory; 37 × 300 mCPU average = ~11 vCPU additional CPU. Factor into cluster sizing.

**mTLS overhead**: ~0.5 ms per connection establishment (TLS handshake cached after first). Negligible for persistent connections.

### 10.6 Database Connection Pool Sizing

Each service uses HikariCP (recommended for Spring Boot replacement of EJB JDBC):

```
Quote Service (3 pods → 12 pods):
  Normal: 3 pods × 10 connections = 30 PG connections
  Peak:  12 pods × 10 connections = 120 PG connections
  PG max_connections: 200 (default) → safe

Order Service (3–10 pods):
  Normal: 3 × 15 = 45 connections
  Peak:  10 × 15 = 150 connections
  Combined with Quote: 270 connections → EXCEEDS PG default

Mitigation: PgBouncer connection pooler in front of each PostgreSQL instance
  PgBouncer pool_size=50 per service → all pods share 50 actual PG connections
  PgBouncer overhead: +0.5–1 ms per query (acceptable)
```

**Missing benchmark**: Current plan lacks a connection pool exhaustion test. Add to §12 benchmark suite.

---

## 11. Scalability Ceilings and Bottleneck Catalog

Ranked by probability × impact:

### Bottleneck 1: BCrypt Login Throughput (HIGH RISK)
- **Ceiling**: 300 req/s per 6 Account pods (0.5 vCPU each)
- **Symptom**: Login latency climbs from 50 ms to 2–5 s; 429 errors
- **Root cause**: BCrypt is O(2^cost) CPU; cannot be cached (different salt per user)
- **Mitigation**: Pre-scale Account pods (CronJob); reduce bcrypt cost 12→10; add JWT session TTL 8 h; consider Argon2id which can be memory-hard rather than CPU-hard (more predictable under concurrency)

### Bottleneck 2: PostgreSQL Connection Exhaustion (HIGH RISK)
- **Ceiling**: PG max_connections=200; 12 Quote + 10 Order + 8 Account pods × 10 conn = 300 → exceeds limit
- **Symptom**: `too many connections` errors; cascading failures
- **Mitigation**: PgBouncer transaction-mode pooling (mandatory before Phase 3); monitor `pg_stat_activity.count` in Prometheus

### Bottleneck 3: Kafka Consumer Lag on Quote Ticks (MEDIUM RISK)
- **Ceiling**: 100 symbols × 10 ticks/s = 1,000 msgs/s; Quote Writer at 3 pods handles 3,000 msgs/s → fine normally
- **Risk**: Quote Writer falls behind if DB write is slow (batch flush 100 ms) or Redis cluster degrades
- **Mitigation**: Monitor consumer lag metric; add it to HPA trigger (see §9.3); separate fast-path (Redis) from slow-path (DB)

### Bottleneck 4: Saga Compensation Cascade (MEDIUM RISK)
- **Ceiling**: During mass sell event (flash crash simulation), thousands of simultaneous order sagas each publishing multiple events → Kafka producer queue fills; back-pressure propagates to Order Service
- **Symptom**: Order submit latency climbs; eventual OOMKill of Order pods if event queue accumulates in heap
- **Mitigation**: Kafka producer `buffer.memory` bounded; Order Service emits 202 immediately; back-pressure visible as increased saga completion time (5 s vs 200 ms) without 500 errors

### Bottleneck 5: MirrorMaker2 APAC Replication Lag (MEDIUM RISK)
- **Ceiling**: See §10.4; marginal at best-case networking
- **Mitigation**: See §10.4 options

### Bottleneck 6: Redis Cluster Under WebSocket Fan-Out (MEDIUM RISK)
- **Ceiling**: 100 symbols × 10 ticks/s × 10,000 WebSocket subscribers = 10 million push ops/s
- **Reality check**: DayTrader benchmark typically has 500–5,000 simulated users, not 10,000 per symbol. Realistic: 100 × 10 × 100 = 100,000 push ops/s. Redis Pub/Sub handles ~1 million msgs/s on a 3-node cluster → safe.
- **Risk**: Only becomes a bottleneck at 100× expected scale

### Bottleneck 7: Istio Control Plane Under Pod Churn (LOW-MEDIUM RISK)
- **Ceiling**: Istio pilot processes ~100 xDS updates/s with default config. During rapid HPA scale-out (Phase B, 12 pods spinning up), 100+ endpoint updates/second may saturate pilot
- **Mitigation**: Tune `PILOT_PUSH_THROTTLE=100`; use `PILOT_DEBOUNCE_AFTER=100ms` to batch endpoint updates

### Bottleneck 8: Settlement File Generation Memory (LOW RISK)
- **Ceiling**: 500K orders × 80 bytes = 40 MB; fits in 512 Mi pod. 5M orders (extreme benchmark) = 400 MB → exceeds pod limit
- **Mitigation**: Stream file generation (write line-by-line to PVC) rather than in-memory accumulation; Kafka consumer batch window of 1,000 msgs → write → flush

### Bottleneck 9: Monolith DB Lock Contention During CDC Migration (MEDIUM RISK, TRANSIENT)
- **Ceiling**: Debezium CDC adds a replication slot to PostgreSQL, consuming WAL; under high write load, WAL accumulation can fill disk
- **Mitigation**: Monitor `pg_replication_slots.confirmed_flush_lsn` lag; set `max_slot_wal_keep_size=10GB`; if lag grows, pause CDC and fast-forward

### Bottleneck 10: OpenTelemetry Trace Sampling Under Load (LOW RISK)
- **Ceiling**: 10% sampling at 5,000 req/s = 500 traces/s to Jaeger. Jaeger Cassandra backend handles ~1,000 writes/s comfortably. At 100% sampling (staging): 5,000 writes/s → Jaeger backend saturation, dropped traces.
- **Mitigation**: 10% sampling in production; 1% for Quote reads; 100% for Order Service (critical); use adaptive sampling in production

---

## 12. Benchmarking and Load Testing Plan

### 12.1 Benchmark Cadence

| Phase | When | Tool | Purpose |
|---|---|---|---|
| Baseline capture | Before Phase 0 | JMeter + DayTrader built-in | Establish monolith baseline TPS, latency P50/P99/P999 |
| Shadow mode validation | End of each phase | k6 + Prometheus | Verify new service matches monolith on shadow traffic |
| Pre-cutover load test | 1 week before traffic shift | k6 (ramped) | Validate SLA under 2× expected peak |
| Post-cutover smoke | 24 h after shift | Continuous k6 | Regression detection |
| Full peak simulation | Monthly | k6 + chaos | Sustained peak + fault injection |

### 12.2 Required Benchmark Scenarios

1. **Quote read throughput**: Ramp from 100 to 10,000 req/s; measure P50/P99/P999; identify saturation point. Expect saturation at ~8,000 req/s (3 pods, cache hits).

2. **Order submit sustained throughput**: 500 TPS for 60 min; measure saga completion P99; verify no Kafka consumer lag growth.

3. **Login burst**: 800 req/s for 30 s cold start; measure 429 rate and queue depth; validate pre-scale CronJob effectiveness.

4. **Market open burst (composite)**: All three simultaneously (login burst + quote spike + order spike); measure cascading effects; validate HPA response time.

5. **Multi-region quote latency**: Instrument quote publish timestamp vs. consumer receive timestamp per region; validate < 100 ms US-East, < 150 ms APAC.

6. **Saga failure and compensation**: Inject Quote Service crash mid-saga; measure compensation completion time; verify no stuck sagas after 5 min.

7. **DB connection pool exhaustion**: Scale all services to max pods; measure PgBouncer pool wait time; validate no connection errors.

8. **Settlement file generation**: 500K orders; measure memory peak, file write time, Kafka replay time; validate within 30-min batch window.

9. **Strangler Fig traffic split**: Validate 50/50 split produces identical response payloads from monolith and new service; measure divergence rate.

10. **GDPR erasure performance**: Submit 100 simultaneous erasure requests; measure propagation time to all services; validate < 72 h SLA.

### 12.3 Missing Benchmarks (Identified Gaps)

The plan currently **lacks** the following benchmarks that must be added before production:

- **PgBouncer saturation test**: Not covered above. Add: max connection pool test with all services at peak.
- **Redis failover latency**: What happens to quote reads during a Redis primary failover (Sentinel takeover: ~5–15 s)? Quote Service must degrade gracefully to DB reads.
- **Kafka broker failure + leader re-election**: Test quote tick pipeline resilience to single broker failure. Target: < 30 s recovery, < 10K msgs lost (replayed from retention).
- **Istio pilot restart latency**: During upgrades, Istio pilot restart causes ~15–30 s of stale xDS data. Measure traffic impact.
- **Settlement file SFTP mount unavailability**: What happens if the COBOL system's SFTP endpoint is unreachable at 21:30? Adapter must buffer and retry.
- **Long-running WebSocket reconnection storm**: If Quote Service pod is drained (Kubernetes rolling update), 10,000 WebSocket clients reconnect simultaneously. Measure thundering herd impact and validate exponential back-off in the DayTrader client.

---

## 13. Risk Mitigation

### 13.1 Top Risks

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Data inconsistency during CDC migration window | Medium | High | Dual-write with validation; automated reconciliation job; 5-min drift tolerance window |
| APAC quote latency > 100 ms | High | Medium | Accept 150 ms SLA for APAC; edge Market Sim (option 1 from §10.4) |
| BCrypt login throughput insufficient at market open | High | High | Pre-scale CronJob; BCrypt cost 10; JWT session TTL 8 h |
| Saga compensation storms during flash crash simulation | Low | High | Kafka dead-letter queue; idempotent consumers; manual saga reset API |
| COBOL system unavailable at settlement time | Medium | High | Retry next night; operator alert; manual settlement override API |
| Monolith DB disk fill due to CDC WAL accumulation | Medium | High | WAL size cap; CDC lag monitor; fast-forward procedure documented |
| GDPR erasure not propagating to all services | Low | Critical | Distributed saga with timeout + compensate; audit log on coordinator; SLA monitoring |
| Istio version upgrade breaking traffic policies | Medium | Medium | Canary Istio upgrade; feature flag on per-service VirtualService |
| Kafka MirrorMaker2 replication falling behind | Medium | Medium | Consumer lag alerting; MirrorMaker2 pod autoscaling; manual catchup procedure |
| Settlement files containing EU PII after erasure | Low | Critical | Retention policy enforced; file-level audit; erasure triggers immediate anonymization if file not yet sent |

### 13.2 Rollback Plan

Each phase has a defined rollback trigger and procedure:

- **Quote Service (Phase 1)**: If P99 > 100 ms for 5 min → flip Istio VirtualService weight to 100% monolith. RTO: < 2 min.
- **Account Service (Phase 2)**: If login error rate > 1% for 2 min → rollback weight. RTO: < 2 min.
- **Order Service (Phase 3)**: More complex; active sagas in flight cannot be rolled back instantly. Procedure: stop accepting new orders, drain saga queues, then flip weight. RTO: 5–10 min.
- **Full rollback**: Monolith is never fully decommissioned until Phase 5 sign-off. If catastrophic failure, full traffic returns to monolith within 2 min via Istio weight change.

---

## 14. Implementation Sequencing

### 14.1 Timeline (18-month view)

```
Month  1–2:   Phase 0 — Platform Bootstrap
               K8s clusters (3 regions), Istio, Kafka, Redis, Prometheus/Grafana/Jaeger
               Monolith containerized (Liberty in Docker); deployed to K8s behind Istio
               Baseline benchmarks captured

Month  3–4:   Phase 1a — Quote Service build
               Quote Service code (Quarkus or Spring Boot); Redis integration; Kafka consumer
               Unit + integration tests; shadow traffic (0% real, 100% mirrored)

Month  5–6:   Phase 1b — Quote Service cutover
               10% → 50% → 100% traffic shift (1 week per increment)
               MirrorMaker2 multi-region setup; APAC latency validation

Month  7–9:   Phase 2 — Account Service
               Auth service with BCrypt; JWT issuance; GDPR erasure coordinator
               Pre-scale CronJob for market-open bursts
               GDPR data residency enforcement (EU namespace isolation)

Month 10–13:  Phase 3 — Order + Portfolio Services
               Saga choreography implementation; PgBouncer deployment
               Strangler Fig weight shift for /api/orders and /api/portfolio
               Settlement Adapter Kafka consumer integration

Month 14–15:  Phase 4 — Settlement Adapter
               COBOL file format contract finalized with legacy team
               SFTP/PVC mount integration; end-to-end batch test
               GDPR: settlement file anonymization on erasure

Month 16–17:  Phase 5 — Market Simulation Service
               Extracted from monolith; admin API
               Final Liberty instance drained to 0%

Month 18:     Decommission
               Monolith Liberty container removed
               Shared database decommissioned
               Post-migration performance report; regression test sign-off
```

### 14.2 Team Allocation

| Stream | Team Size | Focus |
|---|---|---|
| Platform/Infra | 2 SREs | K8s, Istio, Kafka, PgBouncer, monitoring |
| Quote + Market Sim | 2 engineers | Phase 1 + 5 |
| Account + GDPR | 2 engineers + 1 privacy engineer | Phase 2 |
| Order + Portfolio + Saga | 3 engineers | Phase 3 (highest complexity) |
| Settlement Adapter | 1 engineer + COBOL team liaison | Phase 4 |
| QA / Performance | 2 engineers | Benchmark suite, ongoing regression |

---

## 15. Success Criteria and KPIs

### 15.1 Functional Success Criteria

- [ ] All DayTrader benchmark operations functional in microservices
- [ ] GDPR erasure completes across all services within 72 hours
- [ ] EU user data confirmed to reside only in EU-West cluster
- [ ] COBOL settlement runs end-to-end (file in → settlement confirmed → order updated)
- [ ] Zero critical downtime events during migration (< 30 s unplanned outage/phase)

### 15.2 Performance KPIs (post-migration, steady state)

| KPI | Target | Measurement Method |
|---|---|---|
| Quote read P99 (cache hit) | < 10 ms | Prometheus `http_request_duration_p99` |
| Quote read P99 (DB miss) | < 50 ms | Prometheus |
| Order submit P99 | < 200 ms | Prometheus |
| Saga completion P99 | < 500 ms | Custom span: `saga.buy.duration` |
| Login P99 | < 100 ms | Prometheus |
| Portfolio read P99 | < 300 ms | Prometheus |
| Quote update latency US-East | < 80 ms | Kafka timestamp delta (OTel span) |
| Quote update latency APAC | < 150 ms | Kafka timestamp delta (OTel span) |
| System TPS at peak | > 2,000 TPS | k6 load test |
| Error rate (5xx) at 2× peak | < 0.1% | Prometheus |
| GDPR erasure propagation time | < 72 h | Erasure coordinator audit log |

### 15.3 Regression Gate

All performance KPIs must be validated by the automated benchmark suite (§12) before each phase's traffic cutover. A KPI regression > 20% vs. the post-previous-phase baseline blocks the cutover and triggers a root-cause investigation.

---

## Appendix A: Technology Choices Rationale

| Choice | Alternative Considered | Rationale |
|---|---|---|
| Kafka for event bus | RabbitMQ, ActiveMQ | Kafka's log retention enables saga replay; MirrorMaker2 for multi-region; high throughput for quote ticks |
| Redis for quote cache | Memcached, Hazelcast | Redis Pub/Sub for WebSocket fan-out; Redis Sentinel for HA; TTL support |
| PostgreSQL per service | MySQL, CockroachDB | Consistency with monolith (DayTrader uses JDBC/relational); JSONB support for order metadata; familiar to team |
| PgBouncer | pgpool-II, Odyssey | Lightweight, battle-tested, transaction-mode pooling; minimal latency overhead |
| Quarkus or Spring Boot | Jakarta EE (Liberty) | Faster startup (critical for HPA scale-out); native image option for Quote Service; strong Kafka/Redis/OTel ecosystem |
| Saga choreography | Saga orchestration | Lower coupling; no central orchestrator SPOF; easier to extend; acceptable for DayTrader's bounded saga complexity |
| MirrorMaker2 | Confluent Replicator, Kafka MQ | Open source; built into Kafka ecosystem; sufficient for async quote replication |

---

## Appendix B: Open Questions for Stakeholders

1. **COBOL file format specification**: Is the fixed-width layout documented in a COBOL COPYBOOK? Who owns this contract and what is the change process?
2. **APAC latency SLA**: Is 100 ms firm or can it be relaxed to 150 ms for the Asia-Pacific region given physical network constraints?
3. **BCrypt cost factor policy**: Security policy defines bcrypt cost 12 (default). Can it be relaxed to 10 to double login throughput? What is the threat model?
4. **GDPR scope**: Does "right to erasure" apply to the COBOL settlement system output? If so, the COBOL system must be modified or settlement data must be purged before archival.
5. **Settlement batch retry policy**: If the COBOL system misses a file pickup, is same-night retry acceptable, or must there be an intraday partial settlement option?
6. **Multi-tenancy**: Does the benchmark need per-region user isolation or is a single global user pool acceptable? Affects Account Service schema design.

---

*Plan generated: 2026-03-18*
*Sources consulted: DayTrader 7 GitHub (WASdev/sample.daytrader7), microservices.io patterns (Saga, CQRS, Event Sourcing, Database per Service, Strangler Application), Confluent Kafka latency tuning, Kai Waehner multi-region Kafka, AWS prescriptive guidance on strangler fig, GDPR Article 17 (gdpr-info.eu), DZone GDPR-ready microservices framework, Chronicle Software trading system microservices, Martin Fowler LMAX Architecture, Istio distributed tracing documentation, OpenTelemetry Kubernetes observability guides.*
