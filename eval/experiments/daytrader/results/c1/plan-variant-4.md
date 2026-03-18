# Plan

# Apache DayTrader 7: Monolith-to-Microservices Migration Plan

**Version**: 1.0
**Date**: 2026-03-18
**Classification**: Architecture Migration Plan — Variant 4 (Event-Driven / CQRS-First)

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Current Architecture Analysis](#2-current-architecture-analysis)
3. [Target Architecture](#3-target-architecture)
4. [Service Decomposition](#4-service-decomposition)
5. [Data Strategy](#5-data-strategy)
6. [Real-Time Streaming Architecture](#6-real-time-streaming-architecture)
7. [GDPR Compliance Architecture](#7-gdpr-compliance-architecture)
8. [COBOL Settlement Adapter](#8-cobol-settlement-adapter)
9. [Kubernetes & Istio Deployment Architecture](#9-kubernetes--istio-deployment-architecture)
10. [Zero-Downtime Migration Strategy](#10-zero-downtime-migration-strategy)
11. [Observability & Resilience](#11-observability--resilience)
12. [Risk Register & Mitigation](#12-risk-register--mitigation)
13. [Implementation Sequencing](#13-implementation-sequencing)
14. [Appendix: Technology Decisions](#14-appendix-technology-decisions)

---

## 1. Executive Summary

This plan details the incremental decomposition of the Apache DayTrader 7 monolith into a cloud-native microservices architecture running on Kubernetes with an Istio service mesh. The migration prioritises **zero downtime** via the Strangler Fig pattern, preserves compatibility with the **COBOL-based settlement system**, satisfies **GDPR data-residency and right-to-erasure obligations**, and delivers **sub-100ms quote streaming** to three regional data centres (US-East, EU-West, APAC).

### Guiding Principles

| Principle | Application |
|-----------|-------------|
| **Incremental over big-bang** | Strangler Fig — each service extracted independently |
| **Event-first** | All cross-service state changes communicated via durable events |
| **Database-per-service** | No shared schema; integration via events or read APIs |
| **GDPR-by-design** | Data residency enforced at infrastructure layer; erasure workflows codified |
| **Measure before changing** | Baseline SLIs captured before each extraction wave |
| **Fail safe** | Circuit breakers + bulkheads prevent cascade failures |

---

## 2. Current Architecture Analysis

### 2.1 Module Breakdown

| Module | Responsibility | Key Artifacts |
|--------|---------------|---------------|
| `daytrader-ee7-ejb` | Business logic, entity beans, EJB sessions | `TradeSLSBBean`, `TradeJEEDirect`, entity JPA classes |
| `daytrader-ee7-web` | HTTP interface, REST endpoints, JSP UI | Servlets, JAX-RS resources, JSP pages |
| `daytrader-ee7-wlpcfg` | Liberty server config, datasource definitions | `server.xml`, JNDI datasources |
| `daytrader-ee7` | Maven parent, aggregator | POM coordination |
| `sample.daytrader7` | Root wrapper, deployment assembly | EAR descriptor |

### 2.2 Business Capability Map

Analysing the EJB layer and servlet routes exposes six distinct capability clusters:

```
┌──────────────────────────────────────────────────────────────────┐
│                        DayTrader Monolith                        │
│                                                                  │
│  ┌──────────┐  ┌──────────┐  ┌───────────┐  ┌──────────────┐  │
│  │ Account  │  │ Portfolio│  │   Quote   │  │    Order     │  │
│  │ Mgmt     │  │ Tracking │  │ Retrieval │  │  Processing  │  │
│  └──────────┘  └──────────┘  └───────────┘  └──────────────┘  │
│  ┌──────────────────────────┐  ┌──────────────────────────────┐ │
│  │     Market Simulation    │  │  Benchmark / Load Testing    │ │
│  └──────────────────────────┘  └──────────────────────────────┘ │
│                                                                  │
│           Shared:  Single Oracle/DB2 relational schema           │
└──────────────────────────────────────────────────────────────────┘
```

### 2.3 Coupling Analysis

**High coupling (hardest to extract first)**:
- Order processing ↔ Portfolio (atomic holding update on fill)
- Order processing ↔ Account (balance debit/credit)

**Lower coupling (easier early extractions)**:
- Quote retrieval (read-heavy, almost stateless relative to other domains)
- Market simulation (self-contained, drives quotes)
- Benchmark/load testing (tooling concern, not production path)

### 2.4 Current Pain Points

- Quote retrieval bottleneck: all quote reads hit the same DB connection pool
- Order processing latency spikes impact account page load times (shared thread pool)
- Deployments require full EAR re-assembly; single bug fix triggers full regression
- No regional data placement — EU user data co-mingles with US data

---

## 3. Target Architecture

### 3.1 High-Level Topology

```
                          ┌──────────────────────────────────────┐
                          │            Clients / UI              │
                          └──────────────┬───────────────────────┘
                                         │  HTTPS
                          ┌──────────────▼───────────────────────┐
                          │     API Gateway (Istio Ingress GW)   │
                          │   Path-based routing + JWT authn     │
                          └──┬──────┬──────┬──────┬──────┬───────┘
                             │      │      │      │      │
                  ┌──────────▼─┐ ┌──▼───┐ ┌▼────┐ ┌▼──────────┐ ┌▼──────────┐
                  │  Account   │ │Quote │ │Order│ │ Portfolio  │ │  Market   │
                  │  Service   │ │ Svc  │ │ Svc │ │  Service   │ │   Sim     │
                  └──────┬─────┘ └──┬───┘ └──┬──┘ └────┬───────┘ └────┬──────┘
                         │          │         │         │               │
                  ┌──────▼──────────▼─────────▼─────────▼───────────────▼──────┐
                  │              Apache Kafka  (event bus)                      │
                  │         Topics: quotes, orders, fills, accounts, erasure    │
                  └──────────────────────────────────┬──────────────────────────┘
                                                     │
                               ┌─────────────────────▼─────────────────────┐
                               │          Settlement Adapter Service        │
                               │  (bridges Kafka ↔ COBOL fixed-width files) │
                               └───────────────────────────────────────────┘
```

### 3.2 Regional Deployment

Three Kubernetes clusters, one per region, federated via Istio multi-cluster:

| Region | Cluster | Primary workloads | Data residency |
|--------|---------|-------------------|---------------|
| US-East | `k8s-use1` | Quote Svc, Order Svc, Market Sim | Non-EU user data |
| EU-West | `k8s-euw1` | Account Svc (EU), Portfolio Svc (EU), Quote Svc read-replica | EU user data (GDPR) |
| APAC | `k8s-apse1` | Quote Svc read-replica, Order Svc, Portfolio Svc | APAC user data |

All clusters share a global Kafka cluster (MirrorMaker 2 replication) with region-prefixed topics and Istio locality-aware load balancing.

---

## 4. Service Decomposition

### 4.1 Identified Microservices

#### 4.1.1 Account Service

**Responsibility**: User registration, authentication, profile management, balance tracking.

**Bounded Context**: Identity + Wallet

**APIs**:
- `POST /accounts` — register
- `GET /accounts/{uid}` — profile
- `PUT /accounts/{uid}` — update profile
- `DELETE /accounts/{uid}` — GDPR erasure trigger
- `POST /accounts/{uid}/login` — authenticate, return JWT
- `POST /accounts/{uid}/logout`

**Events emitted**:
- `AccountCreated`, `AccountUpdated`, `AccountDeleted`, `BalanceChanged`

**Events consumed**:
- `OrderFilled` → update balance (credit/debit)
- `ErasureRequested` → propagate to own store

**Data store**: PostgreSQL (per-region for GDPR), schema `accounts`

**GDPR boundary**: EU accounts stored exclusively in `k8s-euw1` cluster, US/APAC in respective regions.

---

#### 4.1.2 Quote Service

**Responsibility**: Real-time stock quote retrieval, price history, streaming quote updates.

**Bounded Context**: Market Data

**APIs**:
- `GET /quotes/{symbol}` — latest quote (REST)
- `GET /quotes` — batch quote lookup
- `GET /quotes/{symbol}/history` — price history
- `WebSocket /quotes/stream` — real-time quote push (SSE fallback)

**Events emitted**: `QuoteUpdated`

**Events consumed**: `MarketTickGenerated` (from Market Sim)

**Data store**:
- Primary: Redis (low-latency cache of current quotes, TTL = 1s)
- Time-series: TimescaleDB for historical data
- Writes sourced from Kafka consumer

**Scaling**: This is the highest-read-volume service. Deployed with Horizontal Pod Autoscaler, target p95 < 50ms within region.

---

#### 4.1.3 Order Service

**Responsibility**: Accept and process buy/sell orders, maintain order state machine.

**Bounded Context**: Order Lifecycle

**APIs**:
- `POST /orders` — place buy/sell order
- `GET /orders/{oid}` — order status
- `GET /orders?accountId={uid}` — order history for account
- `DELETE /orders/{oid}` — cancel open order

**Events emitted**: `OrderPlaced`, `OrderValidated`, `OrderFilled`, `OrderCancelled`, `OrderFailed`

**Events consumed**:
- `QuoteUpdated` → trigger market-order fills
- `AccountCreated` / balance events → validate sufficient funds
- `ErasureRequested` → anonymise order history

**Data store**: PostgreSQL `orders` schema; outbox table for event publishing

**Saga**: Order placement runs a choreography-based saga:
  1. `OrderPlaced` emitted
  2. Account Service reserves funds → `FundsReserved` / `InsufficientFunds`
  3. If reserved: Order fills at quote price → `OrderFilled`
  4. `OrderFilled` consumed by Portfolio Service and Account Service

---

#### 4.1.4 Portfolio Service

**Responsibility**: Track holdings (positions) per account, compute portfolio value.

**Bounded Context**: Holdings

**APIs**:
- `GET /portfolios/{uid}` — portfolio summary
- `GET /portfolios/{uid}/holdings` — individual holdings
- `GET /portfolios/{uid}/value` — real-time valuation (quotes joined)

**Events emitted**: `HoldingUpdated`

**Events consumed**:
- `OrderFilled` → update holding quantity
- `QuoteUpdated` → recalculate unrealised P&L (via CQRS read model)
- `ErasureRequested` → anonymise or delete holdings

**Data store**: PostgreSQL `portfolio` schema; CQRS read model in Redis for real-time valuation

---

#### 4.1.5 Market Simulation Service

**Responsibility**: Simulate price movements for benchmark/load testing scenarios.

**Bounded Context**: Simulation

**APIs**:
- `POST /simulation/start` — start market sim
- `POST /simulation/stop` — stop
- `GET /simulation/status`
- `PUT /simulation/config` — adjust volatility params

**Events emitted**: `MarketTickGenerated` (feeds Quote Service)

**Data store**: In-memory state only; no persistence required

**Note**: Not a critical production path; deployed only in benchmark contexts. Can be disabled in production via feature flag.

---

#### 4.1.6 Settlement Adapter Service

**Responsibility**: Bridge Kafka order events to the COBOL settlement system's fixed-width file interface. See Section 8 for full detail.

---

#### 4.1.7 Benchmark / Admin Service

**Responsibility**: DayTrader benchmark operations (`/trade/config`, database population, test scenario orchestration).

**Boundary**: Internal/operator-only; not exposed through public API Gateway.

---

### 4.2 Service Interaction Matrix

| Consumer → | Account | Quote | Order | Portfolio | Market Sim | Settlement |
|------------|---------|-------|-------|-----------|------------|------------|
| **Account** | self | — | — | — | — | — |
| **Quote** | — | self | — | — | ✓ (MarketTick) | — |
| **Order** | ✓ (REST: fund check) | ✓ (REST: fill price) | self | — | — | ✓ (via Kafka) |
| **Portfolio** | — | ✓ (Kafka: valuation) | ✓ (Kafka: fills) | self | — | — |
| **Market Sim** | — | — | — | — | self | — |
| **API Gateway** | ✓ | ✓ | ✓ | ✓ | ✓ | — |

**Synchronous REST**: Only Order→Account (fund reservation, latency-sensitive path), Order→Quote (fill price lookup).
**Async Kafka**: All other cross-service communication.

---

## 5. Data Strategy

### 5.1 Database-per-Service

Each service owns its schema exclusively. No service reads another service's database directly.

| Service | Database | Technology | Notes |
|---------|----------|------------|-------|
| Account | `accounts-db` | PostgreSQL 16 (per region) | Separate EU instance |
| Quote (write) | `quotes-db` | TimescaleDB (hypertable) | Time-series optimised |
| Quote (read cache) | `quotes-cache` | Redis Cluster | TTL = 1s, LRU eviction |
| Order | `orders-db` | PostgreSQL 16 | Outbox pattern for events |
| Portfolio | `portfolio-db` | PostgreSQL 16 | CQRS write side |
| Portfolio (read) | `portfolio-read` | Redis | Pre-materialised view |
| Market Sim | — | In-memory | No persistence |

### 5.2 Data Migration from Shared Schema

The monolith uses a single relational schema. Migration approach:

1. **Schema analysis phase**: Map all tables to owning service. Identify shared foreign-key dependencies.
2. **Dual-write phase**: During Strangler Fig transition, monolith and new service write to both old and new schemas simultaneously (via change-data-capture / DB triggers or application-level dual write).
3. **Read cutover**: Switch reads to new service's schema; old schema becomes write-only shadow.
4. **Write cutover**: Route writes exclusively to new service; old schema deprecated.
5. **Cleanup**: Drop deprecated tables after 2 sprint observation window.

### 5.3 Outbox Pattern (Transactional Event Publishing)

To guarantee atomicity between database writes and Kafka events:

```
┌─────────────────────────────┐
│  Order Service (transaction)│
│                             │
│  BEGIN TRANSACTION          │
│    INSERT orders (...)      │
│    INSERT outbox (event)    │
│  COMMIT                     │
│                             │
│  Outbox Relay               │
│    SELECT from outbox       │
│    Publish to Kafka         │
│    Mark published           │
└─────────────────────────────┘
```

Implementation: Debezium CDC connector reads Postgres WAL → Kafka, eliminating polling overhead and guaranteeing at-least-once delivery.

### 5.4 CQRS for Portfolio Valuation

Portfolio value depends on current quotes, creating a join across two service domains. Solution:

- **Write side**: Portfolio holds raw quantity of each symbol.
- **Read side**: Materialised view in Redis, updated on every `QuoteUpdated` event.
- **Query**: `GET /portfolios/{uid}/value` reads Redis directly — O(1), sub-millisecond.

### 5.5 Saga Pattern for Order Processing

Order placement spans Account (funds) and Portfolio (holdings). Choreography-based saga:

```
Order Service          Account Service       Portfolio Service
     │                      │                      │
     │── OrderPlaced ──────►│                      │
     │                      │── FundsReserved ────►│  (via Kafka)
     │◄─────────────────────│                      │
     │                      │                      │
     │── OrderFilled ───────┼─────────────────────►│
     │                      │── BalanceDebited     │
     │                      │                      │── HoldingUpdated
     │                      │                      │
```

Compensating transactions:
- `FundsReservationFailed` → `OrderCancelled` emitted
- `HoldingUpdateFailed` → `FundsReleased` + `OrderFailed`

---

## 6. Real-Time Streaming Architecture

### 6.1 Requirements Recap

- Market data (quotes) must reach all 3 regional data centres with < 100ms latency within a region.
- Three clusters: US-East, EU-West, APAC.

### 6.2 Kafka Topology

```
  US-East Kafka Cluster (primary)
    Topics: quotes.raw, quotes.processed, orders.*, accounts.*
         │
         │  MirrorMaker 2 (active-active replication)
         │
  EU-West Kafka Cluster          APAC Kafka Cluster
    quotes.raw (replicated)        quotes.raw (replicated)
    accounts.eu.* (EU-local)       accounts.apac.* (APAC-local)
```

**Topic naming convention**:
- `{domain}.{event}` — global topics replicated everywhere (quotes)
- `{domain}.{region}.{event}` — region-local topics (account, GDPR)

### 6.3 Quote Pipeline Latency Budget

Target: < 100ms end-to-end within a region from quote generation to client delivery.

| Stage | Budget |
|-------|--------|
| Market Sim → Kafka produce | < 5ms |
| Kafka broker commit | < 5ms |
| Quote Service consumer → Redis write | < 10ms |
| MirrorMaker 2 cross-region replication | 30–60ms (transatlantic) |
| Local Kafka commit (EU/APAC) | < 5ms |
| Quote Service consumer in EU/APAC → Redis | < 10ms |
| **WebSocket push to client** | < 15ms |
| **Total (within region)** | **< 50ms** ✓ |
| **Total (cross-region, worst case)** | **< 90ms** ✓ |

### 6.4 WebSocket Fan-Out

The Quote Service maintains WebSocket connections per region. On `QuoteUpdated` Kafka event (local broker), it broadcasts to all subscribed clients within 15ms.

- Connection affinity: Istio session persistence pins clients to a Quote Service pod.
- Horizontal scaling: Each pod maintains its own subscriber set; horizontal pod autoscaler ensures capacity.
- Backpressure: Slow clients receive SSE (Server-Sent Events) fallback with coalesced updates.

### 6.5 Partition Strategy

`quotes.raw` topic: 120 partitions, keyed by stock symbol. Ensures:
- Symbol `AAPL` always processed by the same consumer instance → ordered updates.
- Parallelism across Quote Service pods.

---

## 7. GDPR Compliance Architecture

### 7.1 Data Residency

EU user data (accounts, portfolio holdings, order history for EU residents) must never leave the EU-West region.

**Enforcement mechanism**:

1. **Onboarding routing**: API Gateway inspects `X-User-Region: EU` header (set during registration based on IP geolocation or explicit declaration). Account Service in EU-West handles the request.
2. **JWT claims**: User JWTs include `data_region: eu` claim. All downstream services route accordingly.
3. **Kafka partitioning**: EU account and order events only published to `*.eu.*` topics, consumed only by EU-West cluster consumers.
4. **Database isolation**: EU PostgreSQL instances deployed exclusively in `k8s-euw1`. Network policies deny cross-region DB access.
5. **Audit trail**: All EU data access logged to an immutable audit store (append-only Kafka topic → S3-compatible object store in EU-West).

### 7.2 Right to Erasure (GDPR Article 17)

Erasure must propagate across all services holding user data within 30 days (GDPR requirement).

#### 7.2.1 Erasure Workflow

```
Client / DPO Portal
    │
    │ DELETE /accounts/{uid}
    ▼
Account Service
    ├─ Validates erasure eligibility (no open positions, regulatory hold check)
    ├─ Marks account as "erasure-pending"
    ├─ Publishes ErasureRequested{userId, timestamp, region} to Kafka
    └─ Schedules own erasure after 7-day retention window
         │
         ▼ Kafka: erasure.requests topic
    ┌────┴────────────────────────────────────────┐
    │                                             │
    ▼                                             ▼
Order Service                               Portfolio Service
  • Anonymise order records                   • Delete holdings records
  • Replace user PII with hash token          • Replace userId with anonymous token
  • Emit ErasureCompleted{service:order}      • Emit ErasureCompleted{service:portfolio}
    │                                             │
    └────────────────┬────────────────────────────┘
                     ▼ Kafka: erasure.completions
               Erasure Coordinator
                 • Tracks which services confirmed erasure
                 • After all completions: final deletion of Account record
                 • Generates GDPR compliance receipt (signed PDF)
                 • Timeout: 72h per service; escalates if not ack'd
```

#### 7.2.2 Crypto-Shredding for Event Logs

Kafka topics and TimescaleDB historical data may contain PII in immutable records. Strategy: **crypto-shredding**.

- Each user's PII fields encrypted with a unique key stored in a **Key Management Service** (Vault or AWS KMS).
- On erasure: delete user's encryption key → historical records become unreadable gibberish (cryptographically erased).
- Key is stored in an EU-resident KMS for EU users.

#### 7.2.3 Compliance Metadata

Every service maintains an `erasure_log` table:
```sql
CREATE TABLE erasure_log (
  erasure_id  UUID PRIMARY KEY,
  user_id     UUID,
  requested_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  status       TEXT  -- 'pending' | 'completed' | 'failed'
);
```

Retention of the erasure_log itself: 6 years (legal evidence requirement), but the `user_id` in this table is itself pseudonymised via a one-way hash.

### 7.3 Data Processing Agreements

Settlement Adapter transmits order data to the COBOL system. The settlement system must be included in the data-processing chain. Fixed-width files sent to settlement must exclude EU PII or use pseudonymised identifiers, with a mapping table held exclusively in the EU-West cluster.

---

## 8. COBOL Settlement Adapter

### 8.1 Context

The existing COBOL settlement system performs end-of-day batch processing. It:
- Expects fixed-width flat files dropped in a monitored SFTP directory
- Runs a nightly batch job (22:00 UTC) to process all trades
- Returns settlement confirmations in fixed-width response files

The adapter must not require any changes to the COBOL system.

### 8.2 Adapter Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│                   Settlement Adapter Service                    │
│                                                                 │
│  Kafka Consumer                                                 │
│    Topic: orders.filled                                         │
│    Accumulates filled orders in memory + PostgreSQL buffer      │
│                                                                 │
│  File Generator (CronJob: 21:45 UTC)                           │
│    Reads buffered orders                                        │
│    Applies field mapping (order → COBOL record format)          │
│    Writes fixed-width file: YYYYMMDD-trades.dat                 │
│    Validates checksum + record count footer                     │
│    SFTPs file to settlement system                              │
│                                                                 │
│  Response Poller (CronJob: 06:00 UTC next day)                  │
│    SFTPs response file from settlement system                   │
│    Parses fixed-width settlement confirmations                  │
│    Emits: SettlementConfirmed / SettlementFailed events         │
│    Updates order records with T+2 settlement status             │
└─────────────────────────────────────────────────────────────────┘
```

### 8.3 Fixed-Width Record Format

The adapter maps DayTrader order fields to the legacy record layout:

```
Positions  Length  Field           Notes
001–012    12      AccountNumber   Left-padded with zeros
013–022    10      TradeDate       YYYYMMDD + 2 spaces
023–032    10      SettleDate      T+2 business days
033–042    10      Symbol          Right-padded with spaces
043–052    10      Quantity        Decimal, 2dp, right-aligned
053–062    10      Price           Decimal, 4dp, right-aligned
063–064    2       Side            'BU' = buy, 'SE' = sell
065–080    16      OrderReference  Internal UUID (truncated)
081–100    20      Reserved        Spaces
```

### 8.4 Reliability Guarantees

- **At-least-once delivery**: Kafka consumer uses manual commit; orders written to PostgreSQL buffer before committing offset.
- **Idempotency**: Each order has a unique `OrderReference`; the COBOL system ignores duplicates (confirmed via COBOL system team).
- **File integrity**: SHA-256 checksum appended as trailer record; COBOL system validates before processing.
- **Retry**: If SFTP delivery fails, exponential backoff with alerting. Human escalation if delivery not confirmed by 21:55.
- **Reconciliation**: Morning response file cross-referenced against submitted orders; any gap triggers incident.

### 8.5 GDPR Considerations

EU orders use pseudonymised `AccountNumber` references in fixed-width files. A mapping table (UUID → settlement account number) is maintained in EU-West only. The COBOL system never receives EU user PII beyond the pseudonymised account reference.

---

## 9. Kubernetes & Istio Deployment Architecture

### 9.1 Cluster Structure

Each regional cluster (`k8s-use1`, `k8s-euw1`, `k8s-apse1`) follows a consistent namespace layout:

```
Namespace: daytrader-prod
  Deployments: account-svc, quote-svc, order-svc, portfolio-svc, market-sim, settlement-adapter
  Services: ClusterIP per deployment
  HPA: CPU 70% + custom metric (Kafka consumer lag)

Namespace: daytrader-infra
  StatefulSets: postgres-account, postgres-order, postgres-portfolio, timescaledb-quotes
  StatefulSets: redis-cluster, kafka-broker (or managed Kafka)

Namespace: istio-system
  Deployments: istiod, ingress-gateway, egress-gateway

Namespace: monitoring
  Deployments: prometheus, grafana, jaeger, otel-collector
```

### 9.2 Istio Service Mesh Configuration

#### 9.2.1 mTLS

All service-to-service communication encrypted via mutual TLS, enforced by Istio PeerAuthentication:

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

#### 9.2.2 Circuit Breakers

Configured via Istio DestinationRule for each service:

```yaml
apiVersion: networking.istio.io/v1alpha3
kind: DestinationRule
metadata:
  name: order-svc
spec:
  host: order-svc
  trafficPolicy:
    outlierDetection:
      consecutive5xxErrors: 5
      interval: 10s
      baseEjectionTime: 30s
      maxEjectionPercent: 50
    connectionPool:
      http:
        http2MaxRequests: 1000
        pendingRequests: 100
        retries:
          attempts: 3
          retryOn: "gateway-error,connect-failure,refused-stream"
```

#### 9.2.3 Traffic Splitting (Strangler Fig Support)

During migration, Istio VirtualService routes percentage of traffic between monolith and new service:

```yaml
apiVersion: networking.istio.io/v1alpha3
kind: VirtualService
metadata:
  name: quote-svc
spec:
  hosts: ["quotes.daytrader.internal"]
  http:
  - match:
    - uri:
        prefix: /quotes
    route:
    - destination:
        host: quote-svc-new      # new microservice
        port: { number: 8080 }
      weight: 30
    - destination:
        host: daytrader-monolith  # existing monolith
        port: { number: 9080 }
      weight: 70
```

Weight shifts from 0/100 to 100/0 over the migration period per service.

#### 9.2.4 Health Checks

All services expose:
- `GET /health/live` → liveness probe (200 if process alive)
- `GET /health/ready` → readiness probe (200 if DB/Kafka connected)
- `GET /health/started` → startup probe (200 after initial warm-up)

```yaml
livenessProbe:
  httpGet:
    path: /health/live
    port: 8080
  initialDelaySeconds: 10
  periodSeconds: 15
readinessProbe:
  httpGet:
    path: /health/ready
    port: 8080
  initialDelaySeconds: 5
  periodSeconds: 5
  failureThreshold: 3
```

### 9.3 Resource Sizing (Initial)

| Service | Replicas (prod) | CPU request | Memory request | HPA max |
|---------|-----------------|-------------|----------------|---------|
| Account Svc | 3 | 500m | 512Mi | 10 |
| Quote Svc | 5 | 1000m | 1Gi | 20 |
| Order Svc | 4 | 750m | 768Mi | 15 |
| Portfolio Svc | 3 | 500m | 512Mi | 10 |
| Settlement Adapter | 1 | 250m | 256Mi | 1 (singleton) |
| Market Sim | 2 | 500m | 512Mi | 5 |

Quote Service scaled most aggressively — it handles the highest read volume and streaming connections.

### 9.4 Locality-Aware Load Balancing

Istio configured with locality load balancing to prefer in-region pods:

```yaml
trafficPolicy:
  loadBalancer:
    localityLbSetting:
      enabled: true
      failoverPriority:
        - "topology.kubernetes.io/region"
        - "topology.kubernetes.io/zone"
```

This ensures EU clients receive quotes from EU-West Quote Service replicas, staying within the 100ms latency budget.

---

## 10. Zero-Downtime Migration Strategy

### 10.1 Strangler Fig Pattern — Core Mechanics

The API Gateway (Istio Ingress) acts as the routing facade. All client traffic continues through a single entry point. Internally, routes are shifted from monolith to microservices without client awareness.

```
Phase 0 (Baseline)         Phase N (Mid-migration)       Phase Final
┌──────────────┐           ┌────────────────┐            ┌──────────────────┐
│   Monolith   │ ◄─100%─   │  API Gateway   │ ◄─100%─   │  Microservices   │
│              │           │                │            │  (all services)  │
└──────────────┘           │ /quotes ──30%─►│ Quote Svc  └──────────────────┘
                           │         ──70%─►│ Monolith
                           └────────────────┘
```

### 10.2 Pre-Migration Baseline

Before extracting any service:
1. Deploy OpenTelemetry instrumentation to monolith (Liberty Telemetry agent)
2. Capture 2-week SLI baseline: p50/p95/p99 latency, error rate, throughput per endpoint
3. Define SLO thresholds that must not be violated during migration
4. Deploy Grafana dashboards — canary comparison panel showing monolith vs. new service metrics

### 10.3 Migration Waves

#### Wave 0 — Infrastructure Foundation (Weeks 1–4)

- Deploy Kubernetes clusters (all 3 regions)
- Install Istio (multi-cluster federation)
- Deploy Kafka cluster (MSK or self-managed with MirrorMaker 2)
- Deploy monitoring stack (Prometheus, Grafana, Jaeger, OTel Collector)
- Deploy monolith to Kubernetes (lift-and-shift — no code changes)
- Configure Istio Ingress Gateway as routing facade
- Validate: All monolith endpoints functional through gateway

**Exit criterion**: Monolith running on K8s, all endpoints green, SLIs match pre-K8s baseline within 5%.

#### Wave 1 — Quote Service Extraction (Weeks 5–10)

Quote Service selected first because:
- Read-only from external perspective (no state mutations from client)
- Self-contained data (stock symbol → price)
- High volume → early win for scalability

Steps:
1. Stand up Quote Service (microservice) + TimescaleDB + Redis
2. Implement dual-write: monolith writes to its DB AND publishes `QuoteUpdated` events to Kafka; Quote Service consumes
3. Canary: route 5% of `/quotes/*` traffic to Quote Service; compare response parity
4. Ramp: 5% → 25% → 50% → 100% over 3 weeks (one increment per week, with 3-day observation)
5. Cut write path: Market Sim events now published to Kafka; Quote Service is sole quote writer
6. Decommission quote tables from monolith schema

**Exit criterion**: 100% quote traffic on new service; p95 latency < 50ms; error rate < 0.1%.

#### Wave 2 — Market Simulation Extraction (Weeks 9–12)

Parallelisable with Wave 1 tail. Market Sim now publishes to Kafka → Quote Service consumes.

Steps:
1. Extract Market Sim to standalone microservice
2. Monolith's internal simulator disabled via feature flag
3. No user-facing traffic change required

**Exit criterion**: Market Sim standalone; quote freshness maintained.

#### Wave 3 — Account Service Extraction (Weeks 11–18)

Account Service carries GDPR complexity. Extra care required.

Steps:
1. Implement Account Service with PostgreSQL per-region
2. Implement data replication: Debezium CDC from monolith `account` tables → Kafka → Account Service DB (dual-write parity phase)
3. Implement erasure workflow (Section 7.2)
4. Canary: route `POST /accounts`, `GET /accounts/*`, `POST /login` at 5% → 100%
5. After full cutover: delete account data from monolith schema; drop tables

**EU compliance checkpoint**: Data residency validation test — confirm no EU account data visible in US-East DB.

**Exit criterion**: Account Service at 100%; GDPR erasure end-to-end test passes; EU data residency audit passes.

#### Wave 4 — Portfolio Service Extraction (Weeks 15–20)

Depends on Account Service extraction completion (account IDs must be stable).

Steps:
1. Stand up Portfolio Service + CQRS read model in Redis
2. Dual-write holdings; confirm parity with monolith portfolio view
3. Canary ramp on portfolio endpoints
4. Full cutover; monolith portfolio tables deprecated

**Exit criterion**: Portfolio real-time valuation p95 < 50ms; holdings accuracy vs. monolith verified.

#### Wave 5 — Order Service Extraction (Weeks 18–26)

Highest complexity. Touches Account (funds reservation) and Portfolio (holdings update). Saga implementation required.

Steps:
1. Implement Order Service with outbox pattern
2. Implement Saga (choreography): `OrderPlaced` → `FundsReserved` → `OrderFilled` → `HoldingUpdated`
3. Shadow mode: order requests routed to both monolith and new service; compare outcomes (not dual-commit — monolith commits, new service dry-runs)
4. Canary: 5% live traffic to new Order Service (full saga, real commits)
5. Ramp and monitor saga completion rates, compensation counts
6. Full cutover

**Settlement Adapter**: Deployed at start of Wave 5; consumes `OrderFilled` events from Order Service.

**Exit criterion**: Order saga completion rate > 99.9%; compensation rate < 0.1%; settlement file delivered successfully for 3 consecutive business days.

#### Wave 6 — Decommission Monolith (Weeks 24–30)

- Validate all traffic routed to microservices for minimum 4 weeks
- Run side-by-side reconciliation reports (monolith DB vs. microservice DBs)
- Scale monolith to 0 replicas (keep deployed for 30-day cold standby)
- After 30-day clean observation: remove monolith deployment
- Archive monolith codebase (do not delete — regulatory requirement)

### 10.4 Rollback Strategy

Each wave has a defined rollback procedure executable within 5 minutes:

```
Rollback trigger: p95 latency spike > 2x baseline OR error rate > 1% sustained 5min

Action:
  1. Istio VirtualService: shift weight 100% back to monolith
  2. Alert on-call team
  3. Preserve microservice logs for post-mortem
  4. Declare incident; do not re-attempt canary same day
```

---

## 11. Observability & Resilience

### 11.1 Distributed Tracing (OpenTelemetry)

All services instrumented with OpenTelemetry Java agent (auto-instrumentation):

```yaml
# Pod annotation for OTel auto-injection
instrumentation.opentelemetry.io/inject-java: "true"
```

Trace propagation: W3C TraceContext standard (Istio Envoy propagates headers automatically).

Traces exported via OTLP → OTel Collector → Jaeger (short-term) + object store (long-term, sampled).

**Key spans traced**:
- `POST /orders` → full saga trace (order → fund check → fill → holding update)
- `GET /quotes/{symbol}` → Redis cache hit/miss + Kafka consumer lag
- COBOL settlement file generation and response parsing

### 11.2 Metrics (RED Method)

Per service, Prometheus scrapes:
- **Rate**: requests per second (by endpoint)
- **Errors**: 4xx/5xx rate (by endpoint)
- **Duration**: p50, p95, p99 latency histograms

Additional business metrics:
- `orders_placed_total` (counter)
- `orders_filled_total` (counter)
- `orders_saga_compensated_total` (counter — saga failures)
- `quote_cache_hit_ratio` (gauge)
- `settlement_file_records_total` (counter per batch)
- `erasure_pending_count` (gauge — GDPR SLA monitoring)

### 11.3 Alerting

| Alert | Condition | Severity | Action |
|-------|-----------|----------|--------|
| High order error rate | `order_errors_rate_5m > 0.01` | P1 | PagerDuty |
| Quote lag | `kafka_consumer_lag{topic="quotes"} > 1000` | P2 | Slack |
| Saga compensation spike | `saga_compensated_rate_5m > 0.005` | P1 | PagerDuty |
| Settlement file not delivered | `settlement_file_delivered == 0 at 21:55` | P1 | PagerDuty + phone |
| GDPR erasure SLA breach | `erasure_pending_age_hours > 700` | P2 | Legal team alert |
| EU data residency violation | `eu_data_in_non_eu_region > 0` | P1 | CISO + PagerDuty |

### 11.4 Resilience Patterns

| Pattern | Implementation | Applied to |
|---------|----------------|------------|
| Circuit breaker | Istio DestinationRule outlierDetection | All service-to-service calls |
| Retry with backoff | Istio VirtualService retries | Order→Account, Order→Quote |
| Bulkhead | Connection pool limits | All services |
| Timeout | Istio VirtualService timeout | All routes (default 5s, Quote 1s) |
| Rate limiting | Istio EnvoyFilter (local rate limit) | API Gateway per-client |
| Graceful degradation | Quote Service: serve cached value if Kafka lag > 5s | Quote Service |

---

## 12. Risk Register & Mitigation

| ID | Risk | Probability | Impact | Mitigation |
|----|------|-------------|--------|------------|
| R1 | Saga compensation failure leaves funds in inconsistent state | Medium | High | Dead-letter queue + manual reconciliation playbook; daily balance audit job |
| R2 | COBOL settlement system receives malformed file; trades not settled | Low | Critical | File validation + checksum before SFTP; dry-run mode in staging; same-day rollback to monolith order export |
| R3 | EU data inadvertently written to US-East cluster | Low | Critical | Network policies + automated data-residency scanning; pre-commit validation in deployment pipeline |
| R4 | GDPR erasure incomplete (service fails to ack) | Medium | High | Erasure coordinator timeout + escalation; manual remediation playbook; 72h timeout per service |
| R5 | Kafka MirrorMaker 2 replication lag causes stale quotes in EU/APAC | Medium | Medium | Monitor replication lag SLO < 200ms; auto-pause Market Sim if lag > 500ms |
| R6 | Monolith and microservice diverge during dual-write phase | Medium | High | Automated parity test suite running continuously; automatic canary rollback if parity diff > 0.01% |
| R7 | Order Service saga introduces new latency visible to traders | Medium | Medium | Shadow mode testing before canary; SLO: p95 < 500ms for order placement |
| R8 | Istio version upgrade breaks mTLS during migration | Low | High | Pin Istio version during each wave; upgrade only between waves; canary Istio upgrades |
| R9 | Settlement system downtime during batch window | Low | High | Buffer orders in adapter DB; retry next day batch; business SLA: T+2 settlement allows 24h buffer |
| R10 | Quote WebSocket connection storm on new Quote Service | Medium | Medium | Connection rate limiting; backoff on reconnect; Redis connection pool sized for 10x expected load |

---

## 13. Implementation Sequencing

### 13.1 Phase Timeline

```
Week:  1    2    3    4    5    6    7    8    9   10   11   12   13   14   15   16   17   18   19   20   21   22   23   24   25   26   27   28   29   30
       ├────────────────────┤
       Wave 0: K8s + Istio + Kafka + Monitoring Foundation
                            ├───────────────────────────┤
                            Wave 1: Quote Service
                                              ├────────┤
                                              Wave 2: Market Sim
                                                       ├───────────────────────────┤
                                                       Wave 3: Account Service
                                                                          ├────────────────────┤
                                                                          Wave 4: Portfolio Service
                                                                                    ├─────────────────────────────┤
                                                                                    Wave 5: Order Svc + Settlement Adapter
                                                                                                            ├──────────────────────────┤
                                                                                                            Wave 6: Decommission Monolith
```

### 13.2 Team Assignments

| Team | Wave Ownership | Size |
|------|---------------|------|
| Platform Team | Wave 0 (foundation), cross-cutting Istio/K8s | 3 engineers |
| Market Data Team | Wave 1 (Quote Svc), Wave 2 (Market Sim) | 3 engineers |
| Identity & Compliance Team | Wave 3 (Account Svc, GDPR) | 4 engineers (+ legal liaison) |
| Trading Team | Wave 4 (Portfolio), Wave 5 (Order Svc, Saga) | 4 engineers |
| Integration Team | Wave 5 (Settlement Adapter) | 2 engineers + COBOL system liaison |

### 13.3 Definition of Done Per Wave

- [ ] Service deployed to all 3 regional clusters
- [ ] 100% traffic routed to new service (monolith weight = 0)
- [ ] SLIs within ±5% of baseline for 72 consecutive hours
- [ ] Health checks green (live + ready + started)
- [ ] Circuit breakers tested (chaos injection)
- [ ] Distributed traces appearing in Jaeger
- [ ] Load test at 2x peak load passes
- [ ] Monolith tables for this domain deprecated (read-only)
- [ ] Runbook updated for new service
- [ ] Post-wave retrospective completed

### 13.4 Milestones

| Milestone | Target Week | Description |
|-----------|-------------|-------------|
| M0 | Week 4 | Infrastructure ready; monolith on K8s |
| M1 | Week 10 | Quote Service live at 100%; streaming to all regions |
| M2 | Week 12 | Market Sim standalone |
| M3 | Week 18 | Account Service live; GDPR erasure workflow validated |
| M4 | Week 20 | Portfolio Service live; real-time valuation via CQRS |
| M5 | Week 26 | Order Service + Settlement Adapter live; first settlement batch confirmed |
| M6 | Week 30 | Monolith decommissioned; full microservices architecture |

---

## 14. Appendix: Technology Decisions

### 14.1 Technology Stack

| Component | Technology | Rationale |
|-----------|------------|-----------|
| Service framework | Spring Boot 3.x (Micrometer, Spring Kafka) | Mature Java ecosystem; native OTel support |
| Messaging | Apache Kafka (Confluent Platform or MSK) | Proven for market data; MirrorMaker 2 for multi-region |
| Service mesh | Istio 1.21+ | mTLS, circuit breakers, traffic splitting, OTel integration |
| Container orchestration | Kubernetes 1.31+ | Industry standard; Istio compatibility |
| Databases | PostgreSQL 16, TimescaleDB, Redis 7 | Proven; TimescaleDB optimal for time-series quotes |
| Tracing | OpenTelemetry + Jaeger | Standard in 2026; Istio native OTLP export |
| Metrics | Prometheus + Grafana | K8s native; Istio dashboards available |
| Event schema | Apache Avro + Schema Registry | Type safety; backward/forward compatibility |
| CDC / Outbox | Debezium | Postgres WAL → Kafka; eliminates polling |
| Key Management | HashiCorp Vault | Crypto-shredding keys; EU-specific Vault instance |
| SFTP (settlement) | Apache Commons VFS or AWS Transfer Family | Managed SFTP for COBOL file exchange |
| API Gateway | Istio Ingress Gateway (Envoy) | Unified with mesh; eliminates separate gateway component |

### 14.2 Rejected Alternatives

| Alternative | Why Rejected |
|-------------|-------------|
| Big-bang rewrite | Violates zero-downtime constraint; too risky |
| GraphQL federation | Complexity not justified for DayTrader domain; REST + events sufficient |
| gRPC for all inter-service | Learning curve; REST sufficient for synchronous paths; Kafka handles async |
| Shared event store (EventStoreDB) | Per-service PostgreSQL + Outbox simpler; Saga complexity manageable |
| AWS Lambda for settlement adapter | Batch file processing; Lambda cold starts problematic; K8s CronJob preferred |

### 14.3 Architecture Decision Records

| ADR | Decision | Status |
|-----|----------|--------|
| ADR-001 | Kafka over RabbitMQ for event bus | Accepted |
| ADR-002 | Choreography saga over orchestration for order flow | Accepted (lower coupling) |
| ADR-003 | Crypto-shredding for GDPR event log erasure | Accepted |
| ADR-004 | Istio as both ingress gateway and service mesh | Accepted (simplifies stack) |
| ADR-005 | Per-region PostgreSQL for Account Service (GDPR) | Accepted |
| ADR-006 | Redis for quote cache and portfolio read model | Accepted |
| ADR-007 | Debezium CDC for dual-write parity during migration | Accepted |
| ADR-008 | MirrorMaker 2 for cross-region Kafka replication | Accepted |

---

*End of Plan*
