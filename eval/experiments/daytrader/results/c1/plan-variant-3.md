# Plan

## DayTrader 7 Monolith-to-Microservices Migration Plan

**Version**: 1.0
**Date**: 2026-03-18
**Scope**: Apache DayTrader 7 — Full Decomposition, Data Strategy, Deployment, and Risk Mitigation

---

## Table of Contents

1. [Executive Summary](#executive-summary)
2. [Current Architecture Analysis](#current-architecture-analysis)
3. [Target Microservices Architecture](#target-microservices-architecture)
4. [Service Decomposition](#service-decomposition)
5. [Data Strategy](#data-strategy)
6. [Addressing Cross-Cutting Constraints](#addressing-cross-cutting-constraints)
   - 6.1 Real-Time Multi-Region Streaming
   - 6.2 GDPR Compliance & Data Sovereignty
   - 6.3 COBOL Settlement Adapter
   - 6.4 Zero-Downtime Migration (Strangler Fig)
   - 6.5 Kubernetes / Istio Platform Requirements
7. [Implementation Sequencing](#implementation-sequencing)
8. [Risk Mitigation](#risk-mitigation)
9. [Operational Readiness & Observability](#operational-readiness--observability)
10. [Success Criteria & Exit Conditions](#success-criteria--exit-conditions)

---

## 1. Executive Summary

This document prescribes an incremental, zero-downtime decomposition of the Apache DayTrader 7 monolith into a cloud-native microservices portfolio running on Kubernetes with Istio. The migration follows the **Strangler Fig** pattern, extracting one bounded context at a time while the monolith continues to serve production traffic.

Five primary services are identified from the six distinct business domains within DayTrader: Account Service, Portfolio Service, Quote Service, Order Service, and Market Simulator. A shared Settlement Adapter bridges the legacy COBOL batch system. Apache Kafka provides the event backbone for inter-service communication and real-time market data replication across three regional clusters (US-East, EU-West, APAC) within the required <100 ms intra-regional latency budget.

GDPR data residency is enforced at the Istio layer and replicated at the persistence layer using geo-partitioned databases. Right to erasure is orchestrated by a dedicated Erasure Coordinator service. The COBOL settlement integration is preserved intact via a containerized Adapter running Kubernetes CronJobs that exchange fixed-width files over a shared persistent volume.

The migration is structured as six sequential phases spanning approximately 18–24 months, each delivering independently deployable and testable value without requiring any maintenance window.

---

## 2. Current Architecture Analysis

### 2.1 Maven Module Inventory

| Module | Role | Key Technologies | Approximate LOC |
|---|---|---|---|
| `daytrader-ee7-ejb` | Business logic, entity beans, trade operations | EJB 3.2, JPA 2.1, JMS, MDB | ~6,550 |
| `daytrader-ee7-web` | HTTP entry points, JSPs, REST endpoints | Servlet 3.1, JAX-RS, WebSocket | ~4,200 |
| `daytrader-ee7-wlpcfg` | Liberty server configuration, datasources | server.xml, JVM options | ~300 |
| `daytrader-ee7` | Parent POM, build orchestration | Maven | — |
| `sample.daytrader7` | Root project descriptor | Maven | — |

### 2.2 Identified Business Domains

Based on the EJB module analysis and DayTrader's published benchmark specification, six bounded contexts are identifiable:

1. **Account Management** — Registration, authentication, profile updates, session management.
2. **Portfolio** — Holdings tracking, net asset value computation, position queries.
3. **Stock Quotes** — Real-time and cached price retrieval, quote broadcasting via WebSocket.
4. **Order Processing** — Buy/sell order submission, order lifecycle (open → completed/cancelled), cash balance updates.
5. **Market Simulation** — Automated random quote fluctuation, volume generation for benchmark load.
6. **Benchmarking / Administration** — Database population (Trade Scenario), reset/population operations, metrics collection.

### 2.3 Data Model Summary

The monolith uses a single relational database (DB2/PostgreSQL compatible schema) with these primary tables:

- `accountprofileejb` — user credentials and profile
- `accountejb` — account balance, creation date, login metadata
- `holdingejb` — stock symbol, quantity, purchase price per account
- `orderejb` — order type, status, price, quantity, account FK, quote FK
- `quoteejb` — symbol, price, open/low/high, volume

All tables share a single schema with foreign keys crossing domain boundaries, which is the primary decomposition challenge.

### 2.4 Integration Points

- **JMS/MDB**: Order events are published to a JMS queue; Message-Driven Beans consume and execute asynchronously.
- **WebSocket**: Real-time quote push to browser clients via `javax.websocket`.
- **JDBC**: All persistence is direct JDBC/JPA to a single datasource.
- **Fixed-width file exchange**: End-of-day settlement files written to a mounted filesystem and consumed by an external COBOL batch job.

---

## 3. Target Microservices Architecture

### 3.1 High-Level Service Map

```
                         ┌──────────────────────────┐
                         │      API Gateway          │
                         │   (Istio Ingress / Kong)  │
                         └──────────┬───────────────┘
                                    │
              ┌─────────────────────┼─────────────────────┐
              │                     │                     │
     ┌────────▼──────┐   ┌──────────▼──────┐   ┌─────────▼──────┐
     │ Account Svc   │   │  Quote Service  │   │  Order Service  │
     │ (Auth / Reg.) │   │  (Read-heavy)   │   │  (Saga Coord.)  │
     └────────┬──────┘   └──────────┬──────┘   └─────────┬──────┘
              │                     │                     │
     ┌────────▼──────┐   ┌──────────▼──────┐   ┌─────────▼──────┐
     │ Portfolio Svc │   │ Market Simulator│   │Settlement Adpt │
     │ (Holdings)    │   │ (Quote gen.)    │   │(COBOL Bridge)  │
     └───────────────┘   └─────────────────┘   └────────────────┘

                     ┌──────────────────────┐
                     │   Apache Kafka        │
                     │ (Event Backbone)      │
                     │ US-East / EU-West /   │
                     │ APAC (MirrorMaker 2) │
                     └──────────────────────┘
```

### 3.2 Regional Deployment Topology

Three independent Kubernetes clusters, one per region, connected by Istio multi-cluster mesh:

| Region | Cluster | GDPR Scope | Kafka Cluster |
|---|---|---|---|
| US-East | `k8s-us-east` | US users only | `kafka-us-east` |
| EU-West | `k8s-eu-west` | EU users (GDPR primary) | `kafka-eu-west` |
| APAC | `k8s-apac` | APAC users | `kafka-apac` |

Market data replication flows: Market Simulator → `kafka-us-east` → MirrorMaker 2 → `kafka-eu-west` and `kafka-apac` (fan-out).

User data (accounts, portfolios, orders) is region-pinned at both the Istio routing layer and database layer and never replicated cross-region.

---

## 4. Service Decomposition

### 4.1 Account Service

**Responsibility**: User registration, authentication (JWT issuance), profile management, session lifecycle.

**Extracted from**: `accountprofileejb`, `accountejb` tables; auth logic in `TradeAction.java`, `TradeAppServlet` login/logout handlers.

**API surface**:
- `POST /accounts` — register
- `POST /accounts/{id}/login` — authenticate → JWT
- `POST /accounts/{id}/logout`
- `GET /accounts/{id}` — profile
- `PUT /accounts/{id}` — update profile
- `DELETE /accounts/{id}` — GDPR erasure trigger

**Own database**: PostgreSQL instance with schema: `accounts`, `account_profiles`. No shared tables.

**Events emitted** (to Kafka topic `account-events`):
- `AccountCreated`, `AccountUpdated`, `AccountDeleted`

**GDPR notes**: This service is the single source of truth for EU PII. Deletion of an account triggers the Erasure Saga (see Section 6.2).

---

### 4.2 Quote Service

**Responsibility**: Real-time stock quote retrieval, WebSocket broadcasting to browser clients, quote caching.

**Extracted from**: `quoteejb` table; `TradeAction.getQuote()`, `TradeAction.getAllQuotes()`, WebSocket push logic in `TradeWebsocket.java`.

**API surface**:
- `GET /quotes/{symbol}` — single quote (REST)
- `GET /quotes` — all quotes (REST)
- `WS /quotes/stream` — WebSocket push channel

**Own database**: Redis (primary read cache, TTL-driven) + PostgreSQL (historical reference). Quote writes come exclusively from Market Simulator via Kafka.

**Events consumed** (from `market-data` Kafka topic): `QuoteUpdated`

**Scaling notes**: This is the highest read-throughput service. Horizontal Pod Autoscaler (HPA) targets CPU/RPS. Istio `DestinationRule` limits connection pool per pod to prevent cascade.

**Latency design**: Within a region, Redis cache serves sub-5 ms responses. Kafka MirrorMaker 2 replication delivers quote updates to all regions within the <100 ms budget (see Section 6.1).

---

### 4.3 Portfolio Service

**Responsibility**: Holdings management — current positions, purchase history, net asset value.

**Extracted from**: `holdingejb` table; `TradeAction.getHoldings()`, `TradeAction.getHolding()`.

**API surface**:
- `GET /portfolios/{accountId}` — all holdings
- `GET /portfolios/{accountId}/holdings/{holdingId}`
- `POST /portfolios/{accountId}/holdings` — internal (from Order Service)
- `DELETE /portfolios/{accountId}/holdings/{holdingId}` — internal (from Order Service)

**Own database**: PostgreSQL with schema: `holdings`.

**Events consumed** (from `order-events` topic): `OrderCompleted` → updates holdings.

**Events emitted** (to `portfolio-events`): `HoldingUpdated`, `HoldingCreated`, `HoldingClosed`

**GDPR notes**: Holds account-linked trading history. Must respond to erasure requests by anonymizing `account_id` to a hash tombstone while retaining aggregate market statistics.

---

### 4.4 Order Service

**Responsibility**: Order submission, lifecycle management (open → pending → completed/cancelled), cash balance debits/credits, Saga orchestration for buy/sell flows.

**Extracted from**: `orderejb` table; `TradeDirect.buy()`, `TradeDirect.sell()`, `TradeAction.buy()`, `TradeAction.sell()`, MDB `DTrade3MDB`.

**API surface**:
- `POST /orders` — place order (buy or sell)
- `GET /orders/{orderId}` — order status
- `GET /orders?accountId={id}` — account order history
- `POST /orders/{orderId}/cancel`

**Own database**: PostgreSQL with schema: `orders`.

**Saga pattern**: Order Service is the **Orchestrator** of the buy/sell Saga:

```
Buy Saga Steps:
  1. Reserve cash balance (Account Service)
  2. Lock quote price (Quote Service snapshot)
  3. Create order record (local)
  4. Notify Portfolio Service to create holding
  5. Mark order Completed
  Compensations (on failure at any step):
  - Release cash reservation
  - Delete provisional holding
  - Mark order Cancelled
```

Uses Kafka for async saga step messaging with exactly-once semantics (Kafka transactions enabled).

**Events emitted** (to `order-events`): `OrderPlaced`, `OrderCompleted`, `OrderCancelled`

---

### 4.5 Market Simulator Service

**Responsibility**: Synthetic quote fluctuation, volume generation for benchmark and realistic market simulation.

**Extracted from**: `TradeAction.queueOrder()` simulation path, `MarketSummaryDataBean`, periodic quote update logic.

**API surface** (admin only, Istio `AuthorizationPolicy` restricts to admin namespace):
- `POST /simulator/start`
- `POST /simulator/stop`
- `GET /simulator/status`

**Events emitted** (to `market-data`): `QuoteUpdated` at configurable frequency (default: every 200 ms per symbol)

**Scaling notes**: Single replica per region; not customer-facing. Can tolerate brief restarts.

---

### 4.6 Settlement Adapter Service

**Responsibility**: Bridge between Kubernetes-native Order Service and the external COBOL batch settlement system.

**Technology**: Kubernetes CronJob running on a schedule (e.g., 18:00 UTC daily), writing/reading fixed-width files from a PersistentVolumeClaim (PVC) shared with the COBOL system's NFS mount.

**Details**: See Section 6.3.

---

### 4.7 API Gateway

**Technology**: Istio Ingress Gateway + optional Kong API Gateway for rate limiting and JWT verification.

**Responsibilities**:
- TLS termination
- JWT validation (delegated to Account Service JWKS endpoint)
- Rate limiting (per-account, per-symbol for quote bursts)
- Geographic routing: EU clients → `k8s-eu-west`, APAC → `k8s-apac`, default → `k8s-us-east`
- A/B / canary weight splitting during Strangler Fig phases

---

## 5. Data Strategy

### 5.1 Database-per-Service

Each service owns its schema and database instance. No direct cross-service SQL joins. Cross-domain queries are served through:
- **API composition** (synchronous, for user-facing reads combining portfolio + quote + account data)
- **Materialized views** maintained via Kafka event subscription (for analytics/dashboard reads)

### 5.2 Data Migration Approach

The single monolith database is migrated incrementally alongside service extraction:

**Step 1 — Schema Strangler**: Add shadow tables in the monolith DB per bounded context. Dual-write from monolith code to both original and shadow tables.

**Step 2 — Service extraction**: New service reads/writes exclusively to its own DB instance (populated by migrating shadow table data).

**Step 3 — Monolith read redirect**: Route read traffic for the extracted domain to the new service via Istio VirtualService.

**Step 4 — Monolith write cutover**: Route write traffic; shadow tables become read-only audit trail.

**Step 5 — Shadow table decommission**: After 30-day stability window, drop shadow tables.

### 5.3 Event Sourcing for Order History

Order Service uses **Event Sourcing + CQRS**:
- **Write side**: Appends `OrderEvent` records to an append-only PostgreSQL event log.
- **Read side**: Projections build the current order view, served by a read replica via CQRS query handlers.
- This provides a natural audit trail required for financial compliance without separate audit tables.
- GDPR erasure on orders: user-identifying fields are **cryptographically shredded** (encryption key deleted, data rendered unintelligible) rather than physically deleted to preserve financial audit integrity.

### 5.4 Cache Strategy

- **Quote Service**: Redis cluster per region. Quote `QuoteUpdated` events are consumed and written to Redis with a 500 ms TTL. Stale reads are acceptable within the TTL window.
- **Account Service**: JWT tokens carry account claims; short-lived (15 min) with refresh token pattern. No distributed session cache needed.
- **Portfolio Service**: No hot cache needed; queries are user-scoped and low-frequency.

### 5.5 Data Residency Enforcement

PostgreSQL is deployed per-region. Each region's DB accepts only writes for accounts registered in that region. The Account Service sets a `region` claim in the JWT at registration time; downstream services route writes to their own regional DB instance. Cross-region DB replication is disabled for user PII tables.

---

## 6. Addressing Cross-Cutting Constraints

### 6.1 Real-Time Multi-Region Market Data Streaming (<100 ms)

**Challenge**: Market Simulator runs in one primary region (US-East). Quote updates must reach EU-West and APAC subscribers within 100 ms.

**Architecture**:

```
Market Simulator (US-East)
        │
        ▼
  kafka-us-east  (topic: market-data)
        │
        ├─── MirrorMaker 2 ──► kafka-eu-west (topic: market-data)
        └─── MirrorMaker 2 ──► kafka-apac    (topic: market-data)
                  ▼                    ▼
         Quote Svc (EU-West)   Quote Svc (APAC)
                  ▼                    ▼
         Redis (EU-West)        Redis (APAC)
                  ▼                    ▼
         WebSocket clients      WebSocket clients
```

**Latency budget breakdown** (US-East → EU-West path):
- Kafka produce (US-East): ~2 ms
- Cross-Atlantic network (US-East → EU-West): ~75–85 ms (well-established intercontinental fiber)
- MirrorMaker 2 internal offset translation: ~3–5 ms
- Kafka consume + Redis write (EU-West): ~3–5 ms
- Total: ~83–97 ms — within budget, with margin

**Tuning levers**:
- Kafka producer `linger.ms=0`, `acks=1` for market-data topic (best-effort, low-latency over durability)
- Kafka `batch.size` tuned small for market data (no batching delay)
- MirrorMaker 2 deployed with dedicated brokers (no co-tenancy) and `replication.policy.class=IdentityReplicationPolicy`
- Quote Service pods use `SO_RCVBUF` tuning and Netty-based async WebSocket push

**Monitoring**: OpenTelemetry span injected at Kafka produce and consumed at WebSocket push. P99 latency SLO alert at 90 ms to catch drift before SLA breach.

---

### 6.2 GDPR Compliance & Data Sovereignty

#### 6.2.1 Data Residency

1. **Registration geo-detection**: The API Gateway extracts the client's region from HTTP headers (`CF-IPCountry` or equivalent). EU-detected users are routed to EU-West cluster.
2. **JWT region claim**: Account Service sets `"region": "EU"` in the signed JWT. All downstream services honor this claim when routing writes.
3. **Istio AuthorizationPolicy**: Each service's EU-West `DestinationRule` contains a `subsetSelector` that restricts cross-region calls for user-data mutations.
4. **PostgreSQL geographic partitioning**: `accounts` and `holdings` tables are prefixed by region tag. EU-West DB instance accepts no replication from US-East or APAC for PII tables.

#### 6.2.2 Right to Erasure (GDPR Article 17)

A dedicated **Erasure Coordinator** handles deletion requests:

```
User calls DELETE /accounts/{id}
        │
        ▼
Account Service publishes AccountErasureRequested → Kafka (topic: gdpr-erasure-requests)
        │
        ▼
Erasure Coordinator (stateful, one per region):
  1. Sends ErasureCommand to Account Service → hard-delete account + profile rows
  2. Sends ErasureCommand to Portfolio Service → anonymize holdings (replace account_id with SHA-256 tombstone)
  3. Sends ErasureCommand to Order Service → cryptographic shredding of user-identifying event fields
  4. Invalidates JWT tokens (via Account Service token revocation list)
  5. Publishes ErasureCompleted event with timestamp
  6. Persists audit record: {request_id, user_id_hash, timestamp, services_confirmed[]} → Erasure Audit Log
```

**Erasure Audit Log**: Immutable append-only store (separate from user data). Stores only the hash of deleted user IDs + confirmation metadata. Required for demonstrating GDPR compliance.

**Timeline**: Full erasure across all services completed within 24 hours of request (regulation requires "without undue delay," interpreted as ≤30 days; we target 24 hours for competitive compliance posture).

**Backups**: Backup rotation policy set to 30 days max. Backup images containing deleted user data are marked with erasure flags; at restoration time, the Erasure Coordinator replays erasure commands before the restored instance serves traffic.

**COBOL Settlement Records**: Financial settlement records (which may contain account references) are subject to EU financial record-keeping laws requiring 7–10 year retention. These records are retained with user-identifying fields replaced by the same SHA-256 tombstone used in Order Service.

---

### 6.3 COBOL Settlement Adapter

**Problem**: The COBOL batch system exchanges fixed-width flat files on a daily schedule. It cannot be replaced or modified during the migration.

**Solution: Settlement Adapter Service** — a Kubernetes-native adapter that acts as a file translation layer between the modern Order Service and the legacy system.

#### 6.3.1 Architecture

```
Order Service
     │ (Kafka topic: settlement-eligible-orders)
     ▼
Settlement Adapter (Kubernetes CronJob — runs at 17:30 UTC daily)
     │
     ├─ Phase 1: Consume completed orders from Kafka
     ├─ Phase 2: Transform JSON order records → fixed-width format
     ├─ Phase 3: Write output file → PVC (NFS-mounted, shared with COBOL system)
     │           File: /mnt/settlement/outbound/YYYYMMDD-orders.dat
     │
     │ (COBOL batch runs at 18:00 UTC, reads file, writes settlement results)
     │
     ├─ Phase 4: Poll for result file → PVC
     │           File: /mnt/settlement/inbound/YYYYMMDD-results.dat
     ├─ Phase 5: Parse fixed-width result records
     └─ Phase 6: Publish SettlementCompleted events → Kafka → Order Service finalizes orders
```

#### 6.3.2 Fixed-Width File Format

The adapter maintains a **Format Registry** (YAML-defined field specifications):

```yaml
outbound_record:
  - field: account_id      width: 12  type: numeric  align: right  pad: "0"
  - field: order_id        width: 16  type: alphanumeric
  - field: symbol          width: 8   type: alphanumeric  align: left  pad: " "
  - field: quantity        width: 10  type: numeric  decimal: 4
  - field: price           width: 12  type: numeric  decimal: 4
  - field: order_type      width: 1   type: alpha    values: [B, S]
  - field: timestamp       width: 14  type: numeric  format: YYYYMMDDHHmmss
  total_record_length: 73
```

Format Registry is version-controlled and tested against sample COBOL output files in CI.

#### 6.3.3 Failure Handling

- **No result file by 20:00 UTC**: Adapter retries file poll every 15 minutes up to 4 times, then raises PagerDuty alert.
- **Partial settlement**: Orders present in outbound file but absent from result file are flagged as `SettlementPending` and retried next day.
- **Idempotency**: Each outbound file includes a date-stamped sequence number; the COBOL system deduplicates on order_id.

---

### 6.4 Zero-Downtime Migration (Strangler Fig Pattern)

#### 6.4.1 Core Mechanism

Istio `VirtualService` is the traffic routing control plane for the Strangler Fig. Every extracted service is introduced behind a **feature flag** expressed as an Istio `VirtualService` weight split:

```yaml
# Early phase: 0% to new service
- route:
  - destination: host: monolith  weight: 100
  - destination: host: quote-svc weight: 0

# Canary phase: 10% to new service
- route:
  - destination: host: monolith  weight: 90
  - destination: host: quote-svc weight: 10

# Cutover: 100% to new service
- route:
  - destination: host: quote-svc weight: 100
```

Weight changes are automated via the GitOps pipeline (ArgoCD) after passing smoke tests. Rollback is a one-line weight change taking effect within seconds.

#### 6.4.2 Dual-Write Period

During each service's extraction, the monolith code is modified to **dual-write** to both the monolith DB and the new service's API (or directly to its DB via a shared migration schema). This ensures the new service's data is always current during the canary phase.

#### 6.4.3 Shadow Mode Testing

Before any traffic is shifted, each new service runs in **shadow mode**: it receives a copy of all production requests (via Istio mirroring) but its responses are discarded. Differential analysis catches response divergence before real users are affected.

```yaml
# Istio shadow traffic config
mirror:
  host: quote-svc
mirrorPercentage:
  value: 100.0
```

#### 6.4.4 Database Migration

The single monolith database is never taken offline. The sequence per service:

1. Add indexes and shadow tables to existing DB (no downtime)
2. Migrate data to new service's DB with `pg_dump` + streaming replication
3. Verify data parity via reconciliation job
4. Enable dual-write in monolith code
5. Shift read traffic to new service (Istio weight change)
6. Shift write traffic
7. Disable dual-write
8. Drop shadow tables (after 30-day stability window)

---

### 6.5 Kubernetes / Istio Platform Requirements

#### 6.5.1 Health Checks

Every service exposes three standard endpoints:

| Endpoint | Purpose | Example Response |
|---|---|---|
| `GET /health/live` | Liveness — is the process alive? | `{"status":"UP"}` |
| `GET /health/ready` | Readiness — can it serve traffic? | `{"status":"UP","checks":[...]}` |
| `GET /health/started` | Startup probe — initial boot complete? | `{"status":"UP"}` |

Kubernetes probe configuration per service:

```yaml
livenessProbe:
  httpGet:
    path: /health/live
    port: 8080
  initialDelaySeconds: 10
  periodSeconds: 10
  failureThreshold: 3
readinessProbe:
  httpGet:
    path: /health/ready
    port: 8080
  initialDelaySeconds: 5
  periodSeconds: 5
  failureThreshold: 3
startupProbe:
  httpGet:
    path: /health/started
    port: 8080
  failureThreshold: 30
  periodSeconds: 10
```

#### 6.5.2 Circuit Breakers (Istio DestinationRule)

Every service has a `DestinationRule` with outlier detection:

```yaml
apiVersion: networking.istio.io/v1alpha3
kind: DestinationRule
metadata:
  name: order-svc
spec:
  host: order-svc
  trafficPolicy:
    connectionPool:
      tcp:
        maxConnections: 100
      http:
        h2UpgradePolicy: UPGRADE
        http1MaxPendingRequests: 100
        http2MaxRequests: 1000
    outlierDetection:
      consecutive5xxErrors: 5
      interval: 30s
      baseEjectionTime: 30s
      maxEjectionPercent: 50
      minHealthPercent: 30
```

Order Service circuit breaker is tuned most conservatively — any degradation should cause Quote Service to continue serving cached data unaffected.

#### 6.5.3 Distributed Tracing (OpenTelemetry)

All services are instrumented with the **OpenTelemetry Java SDK** (auto-instrumentation via `-javaagent:opentelemetry-javaagent.jar` in Dockerfile):

- Traces exported to **Jaeger** (per cluster, with cross-cluster trace propagation via W3C Trace Context headers)
- Metrics exported to **Prometheus** (scraped by Prometheus Operator)
- Logs structured as JSON, shipped to **Loki** via Fluent Bit DaemonSet

**Critical spans instrumented**:
- HTTP ingress (auto)
- Kafka produce/consume (auto via OTel Kafka instrumentation)
- PostgreSQL queries (auto via OTel JDBC instrumentation)
- Redis commands (auto)
- Settlement file write/read (manual instrumentation)
- Erasure Saga steps (manual instrumentation with saga correlation ID)

**Custom attributes** added to all spans:
- `service.region` — region identifier
- `user.region` — from JWT claim (for GDPR audit trail)
- `order.saga_id` — for tracing buy/sell saga steps

#### 6.5.4 Service Mesh Security (mTLS)

Istio `PeerAuthentication` set to `STRICT` mode cluster-wide after initial bootstrapping phase:

```yaml
apiVersion: security.istio.io/v1beta1
kind: PeerAuthentication
metadata:
  name: default
  namespace: daytrader
spec:
  mtls:
    mode: STRICT
```

All cross-service communication is mTLS by default. JWT `AuthorizationPolicy` restricts which services can call which endpoints (e.g., Portfolio Service's write endpoints are only callable by Order Service).

---

## 7. Implementation Sequencing

The migration is structured in six phases. Each phase ends with a production deployment that leaves the system in a stable, fully operational state.

### Phase 0: Infrastructure Foundation (Months 1–2)

**Goal**: Establish the Kubernetes + Istio target platform alongside the unchanged monolith.

**Tasks**:
- Provision 3 Kubernetes clusters (US-East, EU-West, APAC) with Istio multi-cluster mesh
- Deploy Apache Kafka clusters per region + MirrorMaker 2 replication
- Set up GitOps pipeline (ArgoCD) with environment promotion gates
- Deploy observability stack: Prometheus, Grafana, Jaeger, Loki, Fluent Bit
- Deploy the monolith to Kubernetes (containerized, no refactoring)
- Establish baseline performance metrics (latency P50/P99, throughput, error rates)
- Implement Istio Ingress Gateway in front of monolith
- Configure shadow traffic mirroring infrastructure

**Exit criteria**: Monolith running on Kubernetes, 100% traffic handled, no regressions vs baseline. Observability dashboards showing all golden signals.

---

### Phase 1: Quote Service Extraction (Months 2–4)

**Goal**: Extract the highest-traffic, most independently deployable domain first. Validate Strangler Fig mechanics.

**Why first**: Quote retrieval is stateless (reads from DB), has no write side effects on other domains, and benefits most from horizontal scaling.

**Tasks**:
- Build Quote Service (Spring Boot 3 / Quarkus, JAX-RS, WebSocket)
- Provision per-region Redis clusters; populate from monolith DB snapshot
- Configure `market-data` Kafka topic; implement MirrorMaker 2 replication
- Shadow-mode test Quote Service (100% traffic mirrored, responses discarded)
- Canary rollout: 10% → 25% → 50% → 100% traffic to Quote Service
- Decommission quote-related code paths from monolith (set to delegating stubs)

**Market Simulator**: Extract into standalone service in this phase (Market Simulator drives quote updates; now publishes to Kafka instead of directly updating DB).

**Validation**: WebSocket latency P99 within region ≤ 5 ms; cross-region replication P99 ≤ 100 ms. All canary phases require 48-hour soak period at each weight.

---

### Phase 2: Account Service Extraction (Months 4–7)

**Goal**: Extract auth/identity. Introduces the JWT-based authentication model and GDPR data residency enforcement.

**Tasks**:
- Build Account Service with JWT issuance (Spring Security / Quarkus OIDC)
- Implement geographic routing at Istio Ingress Gateway (EU → EU-West cluster)
- Provision per-region PostgreSQL instances; migrate `accountejb` + `accountprofileejb`
- Implement dual-write in monolith for account mutations
- Build Erasure Coordinator Service; wire to GDPR erasure Kafka topic
- Shadow test; canary rollout
- Update all services to validate JWTs from Account Service

**Validation**: Login P99 ≤ 200 ms. GDPR erasure test: account deletion propagates to all services within 1 hour. EU accounts provably absent from US-East DB.

---

### Phase 3: Portfolio Service Extraction (Months 7–10)

**Goal**: Extract holdings management. First service to consume Order events from Kafka.

**Tasks**:
- Build Portfolio Service; provision PostgreSQL (`holdings` schema)
- Implement `OrderCompleted` Kafka consumer to update holdings
- Migrate holdings data; dual-write during transition
- Shadow test; canary rollout
- Implement API composition layer at Gateway for the "dashboard" endpoint (account summary + holdings + quotes combined)

**Validation**: Holdings query P99 ≤ 100 ms. Eventual consistency window (order complete → holding updated) P99 ≤ 500 ms.

---

### Phase 4: Order Service Extraction (Months 10–15)

**Goal**: Most complex extraction. Introduces the Saga orchestration pattern, event sourcing, and Settlement Adapter.

**Tasks**:
- Build Order Service with Event Sourcing (PostgreSQL event log + CQRS read model)
- Implement Buy/Sell Saga orchestrator with Kafka-based saga steps
- Implement compensating transactions for all saga failure modes
- Build Settlement Adapter CronJob; wire to COBOL NFS mount
- Implement `settlement-eligible-orders` Kafka topic consumption in adapter
- Integration test Settlement Adapter with COBOL system in staging environment
- Shadow test; canary rollout with extended 2-week soak at 10% (financial critical path)
- Implement cryptographic shredding for GDPR erasure of order data

**Validation**: Order placement P99 ≤ 500 ms end-to-end. Saga compensation executes within 60 s of detected failure. Settlement file produced daily with 100% of completed orders. Zero order duplication (idempotency keys verified).

---

### Phase 5: Market Simulator + Admin Extraction (Months 15–17)

**Goal**: Extract the remaining non-critical domains; migrate admin/benchmarking endpoints.

**Tasks**:
- Formalize Market Simulator as standalone service (already started in Phase 1)
- Extract admin/benchmark endpoints (Trade Scenario, DB population) to an Admin Service
- Move JMS → Kafka migration for any remaining JMS usage
- Decommission Liberty application server

**Validation**: Full benchmark run on microservices architecture produces equivalent throughput to monolith baseline (within 10% regression acceptable during initial phase, tighten over time).

---

### Phase 6: Monolith Decommission (Months 17–24)

**Goal**: Complete strangling. Monolith produces no traffic; infrastructure decommissioned.

**Tasks**:
- Verify 0% traffic routing to monolith via Istio dashboards (30-day observation)
- Archive monolith codebase to read-only Git branch + artifact registry
- Decommission Liberty server infrastructure
- Decommission monolith database (after final snapshot to cold storage)
- Drop all dual-write code from extracted services
- Final GDPR audit: confirm no residual PII in decommissioned systems
- Publish final performance and reliability benchmarks vs original monolith

**Exit criteria**: All 6 services operational, monolith receives 0 requests for 30 consecutive days.

---

## 8. Risk Mitigation

### 8.1 Risk Register

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Data inconsistency during dual-write period | Medium | High | Reconciliation job runs hourly; auto-alerts on divergence >0.01% |
| Cross-region Kafka replication latency exceeds 100 ms | Medium | High | Dedicated MirrorMaker 2 brokers; continuous P99 monitoring; fallback to stale cache with staleness indicator in UI |
| COBOL settlement system format change without notice | Low | High | Format Registry with version pinning; contract tests against COBOL system sample files in CI |
| GDPR erasure request during active Saga | Medium | Medium | Erasure Coordinator waits for saga completion (max 5-minute hold) before proceeding; exposed via status API |
| Saga compensation failure (partial order) | Low | High | Dead-letter queue for failed compensations; manual reconciliation runbook with SLA of 4 hours |
| New service introduces performance regression | Medium | Medium | Shadow mode + canary at each phase; automatic rollback if P99 > 2x baseline for 10 minutes |
| Kubernetes cluster failure (single region) | Low | High | Istio multi-cluster failover; Quote Service fails over to any healthy region; Account/Portfolio/Order are region-local (no failover for EU data due to GDPR) |
| JWT secret rotation breaks all active sessions | Low | High | Dual-key rotation (overlap window 24h); graceful token refresh enforced |
| Developer team unfamiliar with event sourcing | High | Medium | Training spike (2 weeks) before Phase 4; pair programming on Order Service |
| MirrorMaker 2 consumer lag grows unboundedly | Medium | High | Lag monitoring alert at >10,000 messages; auto-scaling of MirrorMaker 2 consumer group |

### 8.2 Rollback Strategy

Each phase has a documented rollback playbook:
- **Traffic rollback**: Istio weight change (seconds)
- **Data rollback**: Dual-write ensures monolith DB is always current during extraction phase; can revert reads to monolith
- **Service rollback**: ArgoCD application rollback to previous Helm chart version

Rollback decision matrix: automatic rollback triggered if:
- Error rate > 1% for 5 consecutive minutes
- P99 latency > 2x baseline for 10 minutes
- Any saga dead-letter queue message count > 0

### 8.3 Testing Strategy

| Test Type | Scope | Tool | Frequency |
|---|---|---|---|
| Unit tests | Per service | JUnit 5 / Quarkus Test | Every commit |
| Integration tests | Service + DB + Kafka | Testcontainers | Every PR |
| Contract tests | Service API boundaries | Pact | Every PR |
| Performance tests | Critical path (order, quote) | Gatling | Nightly |
| Chaos tests | Service failure injection | Chaos Mesh | Weekly |
| GDPR erasure tests | End-to-end erasure flow | Custom assertions | Every release |
| Settlement adapter tests | Fixed-width format correctness | Format validator + COBOL sample files | Every release |

---

## 9. Operational Readiness & Observability

### 9.1 Golden Signals per Service

| Service | Latency SLO (P99) | Error Rate SLO | Throughput |
|---|---|---|---|
| Quote Service | ≤ 10 ms (cached) | < 0.1% | 50,000 req/s |
| Account Service | ≤ 200 ms | < 0.5% | 1,000 req/s |
| Portfolio Service | ≤ 100 ms | < 0.5% | 5,000 req/s |
| Order Service | ≤ 500 ms | < 0.1% | 2,000 req/s |
| Market Simulator | N/A (internal) | < 1% | 500 events/s |
| Settlement Adapter | N/A (batch) | 0 missed settlements | Daily batch |

### 9.2 Runbooks

Required runbooks (stored in Git, linked from PagerDuty):
- `RUNBOOK-quote-cache-miss-storm.md` — Redis failure handling
- `RUNBOOK-saga-compensation-failure.md` — manual order reconciliation
- `RUNBOOK-settlement-file-missing.md` — COBOL adapter failure
- `RUNBOOK-gdpr-erasure-stuck.md` — partial erasure completion
- `RUNBOOK-kafka-lag-alert.md` — consumer group lag remediation
- `RUNBOOK-region-failover.md` — cluster-level failure

### 9.3 SRE Capacity Requirements

- Dedicated SRE embedded in migration team from Phase 1 onward
- On-call rotation covering all 3 time zones (required by multi-region deployment)
- Game days: quarterly chaos experiments simulating regional outage, settlement failure, GDPR erasure storm

---

## 10. Success Criteria & Exit Conditions

### 10.1 Per-Phase Exit Criteria

Each phase completes when all of the following are true for 48 consecutive hours:
1. New service handles 100% of extracted domain traffic
2. Error rate ≤ SLO
3. Latency ≤ SLO P99
4. Zero dual-write divergence alerts
5. All integration tests green
6. Monolith produces no errors related to the delegated domain

### 10.2 Final Migration Success Criteria

1. **Performance parity**: System throughput under DayTrader benchmark load ≥ 90% of monolith baseline.
2. **Scalability demonstrated**: Quote Service scales from 2 to 20 replicas in < 60 s under load; Order Service scales independently without affecting Quote Service.
3. **Fault isolation verified**: Complete Order Service shutdown for 5 minutes produces zero errors in Quote Service and zero degradation in Account Service.
4. **GDPR compliance verified**: External GDPR audit confirms right-to-erasure flow completes within 24 hours; EU data confirmed absent from non-EU databases.
5. **Settlement continuity verified**: 30 consecutive days of successful COBOL settlement with zero missed orders.
6. **Cross-region latency verified**: P99 market data propagation US-East → EU-West ≤ 100 ms over 30 days.
7. **Monolith decommissioned**: Zero traffic, Liberty server shut down, monolith DB archived.

---

## Appendix A: Technology Stack Summary

| Component | Technology | Rationale |
|---|---|---|
| Runtime | Quarkus 3 (GraalVM native) or Spring Boot 3 | Low startup time for Kubernetes rolling updates; native image reduces memory footprint |
| Language | Java 21 | Long-term support; virtual threads (Project Loom) for high-concurrency I/O |
| Event backbone | Apache Kafka 3.7 | Proven at financial scale; exactly-once semantics; MirrorMaker 2 for geo-replication |
| Service mesh | Istio 1.21 | Traffic management, mTLS, circuit breaking, observability |
| Container orchestration | Kubernetes 1.30 | Target platform per requirements |
| Databases | PostgreSQL 16 | ACID compliance; per-region instances |
| Cache | Redis 7 Cluster | Sub-millisecond quote reads |
| Observability | OpenTelemetry + Jaeger + Prometheus + Grafana + Loki | Full MELT (Metrics, Events, Logs, Traces) |
| GitOps | ArgoCD | Declarative deployment; canary rollout automation |
| Secret management | HashiCorp Vault | JWT secrets, DB credentials, mTLS certificates |
| API Gateway | Istio Ingress + Kong | Rate limiting, JWT validation, geo-routing |
| CI/CD | GitHub Actions | Build, test, container image, Helm chart publish |
| Settlement I/O | Kubernetes PersistentVolumeClaim (NFS) | COBOL system shared file exchange |

## Appendix B: Kafka Topic Inventory

| Topic | Producers | Consumers | Retention | Partitions |
|---|---|---|---|---|
| `market-data` | Market Simulator | Quote Service (all regions) | 24 h | 12 (one per symbol group) |
| `account-events` | Account Service | Erasure Coordinator | 30 d | 6 |
| `order-events` | Order Service | Portfolio Service, Settlement Adapter | 90 d | 12 |
| `portfolio-events` | Portfolio Service | (analytics) | 30 d | 6 |
| `gdpr-erasure-requests` | Account Service | Erasure Coordinator | 7 d | 3 |
| `gdpr-erasure-confirmations` | All services | Erasure Coordinator | 7 d | 3 |
| `settlement-eligible-orders` | Order Service | Settlement Adapter | 24 h | 3 |
| `settlement-results` | Settlement Adapter | Order Service | 24 h | 3 |
| `saga-commands` | Order Service (orchestrator) | Account, Portfolio services | 24 h | 12 |
| `saga-replies` | Account, Portfolio services | Order Service | 24 h | 12 |

---

*Sources consulted during planning:*

- [From Monolith to Microservices: A Comparative Evaluation of Decomposition Frameworks (arXiv)](https://arxiv.org/abs/2601.23141)
- [Strangler Fig Pattern — AWS Prescriptive Guidance](https://docs.aws.amazon.com/prescriptive-guidance/latest/modernization-decomposing-monoliths/strangler-fig.html)
- [Saga Pattern — microservices.io](https://microservices.io/patterns/data/saga.html)
- [Database per Service — microservices.io](https://microservices.io/patterns/data/database-per-service)
- [Istio Circuit Breaking](https://istio.io/latest/docs/tasks/traffic-management/circuit-breaking/)
- [GDPR Right to Erasure Enforcement Priority 2025 — CompliancePoint](https://www.compliancepoint.com/privacy/gdpr-right-to-erasure-an-enforcement-priority-in-2025/)
- [Kafka Multi-Region Streaming — StreamNative](https://streamnative.io/blog/kafkas-approach-to-multi-region-streaming)
- [From Mainframe to Microservice: Modernizing COBOL Data Processing — DEV Community](https://dev.to/semperfitodd/from-mainframe-to-microservice-modernizing-cobol-data-processing-blf)
- [Kubernetes Microservices Monitoring with OpenTelemetry — Uptrace](https://uptrace.dev/blog/kubernetes-microservices-monitoring)
- [Event Sourcing, CQRS and Microservices: Real FinTech Example — DEV Community](https://dev.to/lukasniessen/event-sourcing-cqrs-and-micro-services-real-fintech-example-from-my-consulting-career-1j9b)
