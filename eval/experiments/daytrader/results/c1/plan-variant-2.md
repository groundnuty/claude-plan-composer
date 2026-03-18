# Plan

## DayTrader 7 — Monolith-to-Microservices Migration Plan

**Version**: 2.0 (Variant 2)
**Date**: 2026-03-18
**Status**: Draft for Review

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Current Architecture Analysis](#2-current-architecture-analysis)
3. [Target Architecture — Service Decomposition](#3-target-architecture--service-decomposition)
4. [Data Strategy](#4-data-strategy)
5. [Cross-Cutting Infrastructure (Kubernetes + Istio)](#5-cross-cutting-infrastructure-kubernetes--istio)
6. [Constraint-Driven Design Decisions](#6-constraint-driven-design-decisions)
   - 6.1 [Real-Time Market Data Streaming](#61-real-time-market-data-streaming)
   - 6.2 [GDPR Compliance Architecture](#62-gdpr-compliance-architecture)
   - 6.3 [COBOL Settlement System Integration](#63-cobol-settlement-system-integration)
   - 6.4 [Zero-Downtime Migration — Strangler Fig](#64-zero-downtime-migration--strangler-fig)
7. [Implementation Sequencing](#7-implementation-sequencing)
8. [Risk Register and Mitigation](#8-risk-register-and-mitigation)
9. [Observability and Operational Readiness](#9-observability-and-operational-readiness)
10. [Success Metrics](#10-success-metrics)
11. [Open Questions and Decisions Needed](#11-open-questions-and-decisions-needed)

---

## 1. Executive Summary

Apache DayTrader 7 is a Java EE 7 benchmark application simulating an online stock trading platform. Its current architecture is a tightly coupled monolith deployed on OpenLiberty, sharing a single relational database across all business domains. This plan describes a phased, zero-downtime decomposition into independently deployable microservices running on Kubernetes with an Istio service mesh.

The migration is driven by four business goals — independent scaling, fault isolation, regional data sovereignty (GDPR), and independent deployment cycles — and is constrained by five hard requirements: real-time market data streaming to three regional data centers (<100 ms latency), GDPR/right-to-erasure compliance, integration with a COBOL-based batch settlement system, zero-downtime incremental transition, and a Kubernetes/Istio target platform with full observability.

**Approach**: Strangler Fig pattern with an API gateway acting as the routing facade. Services are extracted domain-by-domain over five phases spanning approximately 12 months. The monolith remains live throughout, with traffic gradually shifted to new services via weighted Istio VirtualServices.

**Key risk areas**: distributed transaction integrity during the dual-write transition period, GDPR right-to-erasure fan-out across multiple service databases, and COBOL adapter reliability for end-of-day settlement.

---

## 2. Current Architecture Analysis

### 2.1 Maven Module Inventory

| Module | Role | Key Classes / Components |
|---|---|---|
| `daytrader-ee7-ejb` | Business logic, entity beans | `TradeSLSBBean`, `TradeAction`, Entity classes (`AccountDataBean`, `QuoteDataBean`, `OrderDataBean`, `HoldingDataBean`) |
| `daytrader-ee7-web` | HTTP layer | Servlets (`TradeServletAction`), JSPs, REST endpoints (`TradeJAXRS*`) |
| `daytrader-ee7-wlpcfg` | Server config | `server.xml`, datasource definitions |
| `daytrader-ee7` | Parent POM | Build aggregation |
| `sample.daytrader7` | Root project | Deployment assembly |

### 2.2 Business Domain Map

| Domain | Entities | Operations | Traffic Profile |
|---|---|---|---|
| **Account Management** | Account, AccountProfile | Register, login, update profile, close account | Low-medium, write-heavy |
| **Portfolio / Holdings** | Holding, Account | View portfolio, calculate P&L | Medium, read-heavy |
| **Quote / Market Data** | Quote | Get quote, update quote, market summary | Very high, read-heavy, real-time |
| **Order Processing** | Order, Holding, Account | Buy, sell, order status | High, write-heavy, transactional |
| **Market Simulation** | Quote | Drive price changes, simulate market | Background workload |
| **Benchmarking** | All | Load generation, reset data | Ops/test only |

### 2.3 Coupling Analysis

The monolith's primary coupling vectors are:

- **Database coupling**: All domains share a single relational schema. Foreign keys cross domain boundaries (e.g., `Order` → `Account`, `Holding` → `Order`, `Holding` → `Quote`).
- **EJB local calls**: `TradeSLSBBean` orchestrates cross-domain operations in a single JTA transaction. Breaking this requires a distributed transaction or saga pattern.
- **Shared entity beans**: JPA entities are passed across domain methods as in-memory objects — impossible in a distributed system without explicit API contracts.
- **Monolithic servlet facade**: `TradeServletAction` routes all HTTP operations through a single dispatcher.

---

## 3. Target Architecture — Service Decomposition

### 3.1 Service Boundaries

Six microservices are identified, aligned to bounded contexts:

```
┌──────────────────────────────────────────────────────────────────────┐
│                        API Gateway (Istio Ingress)                   │
│              Route: /api/account  /api/quote  /api/order             │
│                      /api/portfolio  /api/market-sim                 │
└──────────┬──────────────┬──────────────┬──────────┬──────────────────┘
           │              │              │          │
   ┌───────▼──────┐ ┌─────▼──────┐ ┌───▼──────┐ ┌▼───────────────┐
   │   Account    │ │   Quote    │ │  Order   │ │   Portfolio    │
   │   Service    │ │  Service   │ │ Service  │ │   Service      │
   │              │ │            │ │          │ │                │
   │ - register   │ │ - getQuote │ │ - buy    │ │ - getPortfolio │
   │ - login      │ │ - updateQ  │ │ - sell   │ │ - getHoldings  │
   │ - profile    │ │ - mktSummry│ │ - status │ │ - P&L calc     │
   │ - close      │ │ - stream   │ │ - history│ │                │
   └──────┬───────┘ └────┬───────┘ └────┬─────┘ └───────┬────────┘
          │              │              │                │
   ┌──────▼──┐    ┌──────▼──┐    ┌──────▼──┐     ┌──────▼──┐
   │  Acct   │    │  Quote  │    │  Order  │     │ Holding │
   │   DB    │    │   DB    │    │   DB    │     │   DB    │
   └─────────┘    └─────────┘    └─────────┘     └─────────┘

   ┌─────────────────────────────────────────────────────┐
   │               Market Simulation Service              │
   │  - drives price changes → publishes QuoteUpdated    │
   └───────────────────────────────┬─────────────────────┘
                                   │ Kafka / event bus
   ┌───────────────────────────────▼─────────────────────┐
   │              Settlement Adapter Service              │
   │  - listens OrderSettled events                      │
   │  - generates fixed-width file for COBOL system      │
   │  - ingests settlement results file                  │
   └─────────────────────────────────────────────────────┘
```

### 3.2 Service Responsibility Matrix

#### Account Service
- **Owns**: Account, AccountProfile entities
- **API**: REST (OIDC-protected)
  - `POST /api/account/register`
  - `POST /api/account/login`
  - `GET/PUT /api/account/{id}/profile`
  - `DELETE /api/account/{id}` (GDPR erasure trigger)
- **Publishes**: `AccountCreated`, `AccountClosed`, `AccountErased`
- **Subscribes**: (none initially)
- **Data store**: PostgreSQL (EU-West primary for EU users, replicated)
- **GDPR scope**: PII owner — account data, trading history references

#### Quote Service
- **Owns**: Quote entity
- **API**: REST + WebSocket/SSE for streaming
  - `GET /api/quote/{symbol}`
  - `GET /api/quote/market-summary`
  - `WebSocket /ws/quote/stream` — real-time price feed
  - `PUT /api/quote/{symbol}` (internal/admin only)
- **Publishes**: `QuoteUpdated` (Kafka topic, partitioned by symbol)
- **Subscribes**: `MarketSimulationTick` from Market Simulation Service
- **Data store**: Redis (hot cache, <5ms reads) + PostgreSQL (canonical store)
- **Scaling**: Horizontal; most read-intensive service — scale independently

#### Order Service
- **Owns**: Order entity
- **API**: REST
  - `POST /api/order/buy`
  - `POST /api/order/sell`
  - `GET /api/order/{id}`
  - `GET /api/order/history/{accountId}`
- **Publishes**: `OrderPlaced`, `OrderCompleted`, `OrderCancelled`
- **Subscribes**: `QuoteUpdated` (for market price validation), `AccountClosed` (cancel pending orders)
- **Data store**: PostgreSQL (write-optimized)
- **Pattern**: Saga orchestrator — coordinates with Portfolio Service and Quote Service; uses outbox pattern for reliability

#### Portfolio Service
- **Owns**: Holding entity
- **API**: REST
  - `GET /api/portfolio/{accountId}`
  - `GET /api/portfolio/{accountId}/holdings`
  - `GET /api/portfolio/{accountId}/value`
- **Publishes**: `HoldingCreated`, `HoldingClosed`
- **Subscribes**: `OrderCompleted` → update holdings
- **Data store**: PostgreSQL

#### Market Simulation Service
- **Owns**: simulation state (ephemeral)
- **API**: REST (admin)
  - `POST /api/market-sim/start`
  - `POST /api/market-sim/stop`
  - `PUT /api/market-sim/config`
- **Publishes**: `MarketSimulationTick` → drives Quote Service updates
- **Data store**: None (stateless tick generator)

#### Settlement Adapter Service
- **Role**: Anti-corruption layer between microservices and COBOL settlement system
- **Subscribes**: `OrderCompleted` events
- **Generates**: Fixed-width batch file for COBOL system (end-of-day)
- **Ingests**: Settlement result file from COBOL system
- **Publishes**: `SettlementConfirmed`, `SettlementFailed`
- **Data store**: PostgreSQL (staging table for pending settlements)
- **See**: Section 6.3 for detailed design

---

## 4. Data Strategy

### 4.1 Database Per Service

Each service owns its schema exclusively. No cross-service DB joins. Cross-domain queries are resolved through:
1. **Synchronous REST calls** for request-time data composition (portfolio value = holdings × current quotes)
2. **Async event propagation** for eventual consistency (order completion → holding update)
3. **Materialized views** in downstream services for frequently-joined data

### 4.2 Shared Data That Must Be Distributed

The monolith's single schema has these cross-domain foreign key relationships that must be resolved:

| FK Relationship | Resolution Strategy |
|---|---|
| `Order.accountId → Account.id` | Store `accountId` as a plain value in Order DB (no FK); validate via sync call to Account Service at order placement |
| `Order.quoteId → Quote.symbol` | Store symbol as string; denormalize price at order-time |
| `Holding.orderId → Order.id` | Event-driven: `OrderCompleted` carries all data needed to create Holding |
| `Holding.quoteId → Quote.symbol` | Store symbol; fetch current price from Quote Service on demand |

### 4.3 Data Migration Approach (Dual-Write / Strangler)

During the migration transition period, the Strangler Router (API Gateway) will route some traffic to the monolith and some to new services. To prevent data divergence:

**Phase A (Extract + Dual Write)**:
1. New service database is provisioned alongside the monolith DB.
2. The monolith is modified to publish domain events to Kafka after each write (outbox pattern).
3. The new service consumes events and writes its own DB.
4. Data is validated via a shadow comparison script for 2 weeks.

**Phase B (Cutover)**:
1. Traffic is shifted to the new service (Istio weighted routing: 10% → 50% → 100%).
2. The new service becomes the writer; the monolith reads via an internal API call to the new service (reverse integration).
3. After full cutover, the monolith tables for that domain become read replicas, then are dropped.

**Phase C (Cleanup)**:
1. Monolith code for that domain is removed.
2. Tables dropped from shared DB.

### 4.4 Saga Pattern for Distributed Transactions

**Buy/Sell Order Flow (Choreography-Based Saga)**:

```
Client → Order Service
  Order Service: persist Order(PENDING) → publish OrderPlaced

  Portfolio Service: receive OrderPlaced
    → check existing holdings (sell) or no-op (buy)
    → publish HoldingReserved or HoldingReservationFailed

  Quote Service: receive OrderPlaced
    → validate price still within acceptable slippage
    → publish PriceValidated or PriceRejected

  Order Service: receive HoldingReserved + PriceValidated
    → update Order(PROCESSING) → publish OrderExecuting

  Portfolio Service: receive OrderExecuting
    → create/update Holding → publish HoldingUpdated

  Order Service: receive HoldingUpdated
    → update Order(COMPLETED) → publish OrderCompleted

  Settlement Adapter: receive OrderCompleted
    → stage for batch settlement
```

**Compensating transactions on failure**:
- `HoldingReservationFailed` → Order Service cancels order, publishes `OrderCancelled`
- `PriceRejected` → Order Service cancels, releases any reservation
- Timeout (no response in 30s) → Order Service publishes `OrderTimedOut`, saga rolls back

### 4.5 Event Bus

**Technology**: Apache Kafka (3-broker cluster, per region)
- Topic naming: `daytrader.{domain}.{event}` (e.g., `daytrader.order.completed`)
- Partitioning: by `accountId` for account/order/portfolio topics; by `symbol` for quote topics
- Retention: 7 days (audit log semantics)
- Cross-region replication: Kafka MirrorMaker 2 (US-East → EU-West → APAC)
- Consumer groups: each service has its own consumer group per topic

---

## 5. Cross-Cutting Infrastructure (Kubernetes + Istio)

### 5.1 Cluster Topology

```
Three Kubernetes clusters (one per region):
  - us-east-1   (primary — US-East)
  - eu-west-1   (primary — EU-West, GDPR scope)
  - ap-southeast-1 (primary — APAC)

Each cluster:
  Namespaces:
    - daytrader-prod        (microservices)
    - daytrader-infra       (Kafka, Redis, monitoring)
    - istio-system          (Istio control plane)
    - daytrader-legacy      (monolith, during transition only)
```

### 5.2 Istio Configuration

**Traffic Management**:
```yaml
# Weighted routing during migration (example for Quote Service)
apiVersion: networking.istio.io/v1alpha3
kind: VirtualService
metadata:
  name: quote-service
spec:
  hosts: [quote-service]
  http:
  - route:
    - destination:
        host: quote-service-v2   # new microservice
        port: { number: 8080 }
      weight: 80
    - destination:
        host: daytrader-monolith  # legacy
        port: { number: 9080 }
      weight: 20
```

**Circuit Breakers** (DestinationRule per service):
```yaml
trafficPolicy:
  outlierDetection:
    consecutive5xxErrors: 5
    interval: 30s
    baseEjectionTime: 30s
    maxEjectionPercent: 50
  connectionPool:
    http:
      http1MaxPendingRequests: 100
      http2MaxRequests: 1000
```

**mTLS**: Enforced cluster-wide (`PeerAuthentication: STRICT`). All inter-service traffic encrypted.

**Rate Limiting**: Envoy-level rate limiting at the ingress gateway:
- Quote Service: 10,000 req/s per region
- Order Service: 1,000 req/s per region (prevents runaway load tests)
- Account Service: 500 req/s per region

### 5.3 Health Checks (All Services)

Each service exposes:
- `GET /health/live` — liveness: returns 200 if the process is running
- `GET /health/ready` — readiness: returns 200 if DB connection pool and Kafka producer are healthy
- `GET /health/startup` — startup probe: returns 200 when initialization (DB migrations, cache warm) is complete

Kubernetes probes:
```yaml
livenessProbe:
  httpGet: { path: /health/live, port: 8080 }
  initialDelaySeconds: 30
  periodSeconds: 10
  failureThreshold: 3
readinessProbe:
  httpGet: { path: /health/ready, port: 8080 }
  periodSeconds: 5
  failureThreshold: 2
startupProbe:
  httpGet: { path: /health/startup, port: 8080 }
  failureThreshold: 30
  periodSeconds: 10
```

### 5.4 Horizontal Pod Autoscaling

| Service | Min Replicas | Max Replicas | Scale Metric |
|---|---|---|---|
| Quote Service | 3 | 30 | CPU 60% or RPS > 5,000 |
| Order Service | 3 | 20 | CPU 70% or queue depth |
| Account Service | 2 | 10 | CPU 70% |
| Portfolio Service | 2 | 10 | CPU 70% |
| Market Sim Service | 1 | 3 | CPU 80% |
| Settlement Adapter | 1 | 3 | Queue depth |

### 5.5 OpenTelemetry Distributed Tracing

**Architecture**:
- Each service instruments with OpenTelemetry Java SDK (auto-instrumentation agent)
- Istio Envoy sidecars generate infrastructure-level spans (via OTLP)
- OpenTelemetry Collector deployed as DaemonSet, aggregates spans
- Backend: Jaeger (per region) + cross-region aggregation in Grafana Tempo
- Trace context propagation: W3C TraceContext headers (`traceparent`, `tracestate`)

**Span enrichment**:
```java
// Example: Order Service
Span span = tracer.spanBuilder("order.buy")
  .setAttribute("account.id", accountId)
  .setAttribute("order.symbol", symbol)
  .setAttribute("order.quantity", quantity)
  .setAttribute("region", System.getenv("REGION"))
  .startSpan();
```

**Sampling**:
- Normal traffic: 1% tail-based sampling
- Error traces: 100% sampled
- Latency outliers (>500ms): 100% sampled

---

## 6. Constraint-Driven Design Decisions

### 6.1 Real-Time Market Data Streaming

**Requirement**: Market data streamed to 3 regional DCs, <100ms latency for quote updates within a region.

**Design**:

```
Market Simulation Service (any region)
    │
    ▼
Kafka topic: daytrader.quote.updated  (partitioned by symbol)
    │
    ├──► US-East Kafka cluster (local)
    ├──► EU-West Kafka cluster (MirrorMaker 2 replication, ~15ms cross-region)
    └──► APAC Kafka cluster (MirrorMaker 2 replication, ~80ms cross-region)
         │
         ▼
Quote Service (each region, 3+ replicas)
    │  Consumes QuoteUpdated → updates Redis cache (PUBLISH)
    ▼
Redis Pub/Sub → WebSocket/SSE connections to clients in that region
```

**Latency Budget Breakdown (within region)**:
- Market Sim → Kafka: ~2ms
- Kafka → Quote Service consumer: ~5ms
- Quote Service → Redis PUBLISH: ~2ms
- Redis → WebSocket push to client: ~3ms
- **Total intra-region: ~12ms** (well within 100ms budget)

**Cross-region replication**: Kafka MirrorMaker 2 with `replication.factor=3` per region. US-East → EU-West expected ~50-80ms (acceptable since each region serves its own clients from local Kafka).

**WebSocket / SSE Endpoint**:
```
GET /ws/quote/stream?symbols=IBM,GOOG,AAPL
  → Upgrades to WebSocket
  → Quote Service subscribes to Redis channels for requested symbols
  → Pushes QuoteUpdate JSON messages as prices change
```

**Redis Cluster**: 3-node Redis cluster per region with 1-second TTL for quote cache keys. Warm-up from PostgreSQL on startup.

**Fallback**: If WebSocket is unavailable (firewall, load balancer issues), SSE (`/api/quote/stream?symbols=...`) as fallback. HTTP long-polling as final degraded mode.

**Latency SLO**: P99 < 100ms intra-region quote delivery. Monitored via OpenTelemetry histogram metric `quote.delivery.latency.ms`. Alert if P99 > 75ms (early warning).

### 6.2 GDPR Compliance Architecture

**Requirements**: EU user data must reside in EU data centers. Right to erasure must be implementable across all services holding user data.

#### 6.2.1 Data Residency

**User classification at registration**:
- `AccountProfile.region` field set at registration based on IP geolocation
- EU users: `region=EU` → Account Service directs writes to EU-West cluster
- Non-EU users: routed to US-East (default) or APAC

**Istio-based routing enforcement**:
```yaml
# API Gateway routes EU users to EU-West cluster
# Based on JWT claim "region" set by auth service
match:
  - headers:
      x-user-region:
        exact: "EU"
route:
  - destination:
      host: account-service.eu-west.svc.cluster.local
```

**Cross-region data isolation**:
- EU user data NEVER written to US-East or APAC clusters
- Kafka MirrorMaker 2 configured with topic-level filtering: EU-user events excluded from US-East/APAC replication for Account and Order topics
- Quote and Market Simulation topics replicate freely (no PII)

#### 6.2.2 Right to Erasure (GDPR Article 17)

**Erasure Request Flow**:

```
Client: DELETE /api/account/{userId}
    │
    ▼
Account Service (EU-West):
  1. Verify identity (re-authentication required)
  2. Persist ErasureRequest record (requestId, userId, timestamp, status=PENDING)
  3. Anonymize Account record: replace PII with hash(userId + salt)
  4. Publish AccountErased event to Kafka topic: daytrader.account.erased
  5. Return 202 Accepted with erasureRequestId
    │
    ▼
Kafka topic: daytrader.account.erased
    │
    ├──► Order Service: anonymize accountId in all Order records → publish OrdersAnonymized
    ├──► Portfolio Service: anonymize accountId in all Holding records → publish HoldingsAnonymized
    └──► Settlement Adapter: flag settled records; legal hold may prevent immediate deletion
         │
         ▼
Account Service: receives OrdersAnonymized + HoldingsAnonymized
  → Updates ErasureRequest.status = COMPLETED
  → Returns 200 on subsequent GET /api/account/erasure/{requestId}
```

**Anonymization Strategy**: True deletion is not always possible for audit records (financial regulations may require retention). Strategy:
- PII fields (`name`, `email`, `address`) → `SHA256(userId + erasureSalt)` (one-way hash, irreversible)
- `accountId` references in other services → anonymized account ID (same hash)
- Financial transaction records retained (regulatory requirement, 7 years) but delinked from natural person identity
- Legal hold exceptions documented in `ErasureRequest.exceptions[]`

**GDPR Audit Log**:
- Every erasure request logged to immutable append-only log (separate PostgreSQL schema with no DELETE privilege)
- Log fields: `requestId`, `timestamp`, `userId`, `services_notified[]`, `completion_timestamp`, `exceptions[]`
- Log retained 3 years (evidence of compliance)

**Response Time SLA**: Erasure confirmed within 30 days (GDPR requirement). Target: 48 hours for automated erasure.

**EU Data Residency Monitoring**:
- Continuous audit: daily job queries all service databases for `region=EU` accounts appearing in non-EU clusters
- Alert on any EU PII found outside EU-West cluster

### 6.3 COBOL Settlement System Integration

**Requirement**: COBOL system handles end-of-day trade settlement via fixed-width file exchange on a batch schedule. An adapter must bridge this system.

#### 6.3.1 Settlement Adapter Service Design

```
┌─────────────────────────────────────────────────────────────────┐
│                   Settlement Adapter Service                     │
│                                                                  │
│  ┌────────────────┐    ┌────────────────┐    ┌───────────────┐  │
│  │  Event Consumer │    │  File Generator │    │ File Ingester │  │
│  │                │    │                │    │               │  │
│  │ Listens:       │    │ Runs: 23:00 UTC│    │ Runs: 06:00   │  │
│  │ OrderCompleted │───►│ Generates:     │    │ UTC daily     │  │
│  │                │    │ SETTLE_YYYYMMD│    │               │  │
│  └────────────────┘    │ D.DAT          │    │ Reads:        │  │
│                         │ (fixed-width) │    │ RESULT_YYYYMM │  │
│  ┌────────────────┐    └───────┬────────┘    │ DD.DAT        │  │
│  │  Staging Table │            │             └──────┬────────┘  │
│  │                │◄───────────┘                    │           │
│  │ PendingSettle  │                                 │           │
│  │ ments          │◄────────────────────────────────┘           │
│  └────────────────┘                                              │
└─────────────────────────────────────────────────────────────────┘
         │                                  ▲
         │ SFTP / shared volume             │
         ▼                                  │
┌────────────────────┐          ┌───────────┴────────┐
│  COBOL Settlement  │          │  COBOL Settlement   │
│  System (receive)  │─────────►│  System (process +  │
│                    │          │  produce result)    │
└────────────────────┘          └────────────────────┘
```

#### 6.3.2 Fixed-Width File Specification

**Outbound file** (`SETTLE_YYYYMMDD.DAT`):
```
Columns  1-10:  ORDER_ID        (numeric, right-justified, zero-padded)
Columns 11-16:  ACCOUNT_ID      (numeric, right-justified, zero-padded)
Columns 17-26:  SYMBOL          (alphanumeric, left-justified, space-padded)
Columns 27-30:  QUANTITY        (numeric, right-justified, zero-padded)
Columns 31-46:  PRICE           (numeric, 10 integer + 6 decimal, no decimal point)
Columns 47-54:  ORDER_DATE      (YYYYMMDD)
Columns 55-55:  ORDER_TYPE      (B=Buy, S=Sell)
Columns 56-80:  FILLER          (spaces)
```

**Inbound result file** (`RESULT_YYYYMMDD.DAT`):
```
Columns  1-10:  ORDER_ID        (numeric)
Columns 11-20:  SETTLEMENT_ID   (numeric, assigned by COBOL system)
Columns 21-21:  STATUS          (S=Settled, F=Failed, P=Pending)
Columns 22-50:  REASON          (alphanumeric, error description on failure)
```

#### 6.3.3 Outbound File Generation

```java
// Settlement Adapter: Kubernetes CronJob at 23:00 UTC
@Scheduled(cron = "0 23 * * *")
public void generateSettlementFile() {
    List<PendingSettlement> pending = settlementRepository
        .findByStatusAndDate(PENDING, today());

    String filename = "SETTLE_" + today().format("yyyyMMdd") + ".DAT";
    try (BufferedWriter writer = Files.newBufferedWriter(outputPath.resolve(filename))) {
        for (PendingSettlement ps : pending) {
            writer.write(formatFixedWidth(ps));  // 80-char record
            writer.newLine();
        }
    }

    sftpClient.upload(outputPath.resolve(filename), cobolDropDirectory);
    log.info("Settlement file generated: {} orders", pending.size());
    metricsRecorder.record("settlement.file.orders", pending.size());
}
```

**Error handling**: If file generation fails, retry up to 3 times with 5-minute backoff. Page on-call if all retries fail — manual intervention required before COBOL batch window.

#### 6.3.4 Inbound File Ingestion

```java
// CronJob at 06:00 UTC (after COBOL overnight processing)
@Scheduled(cron = "0 6 * * *")
public void ingestSettlementResults() {
    String filename = "RESULT_" + yesterday().format("yyyyMMdd") + ".DAT";
    sftpClient.download(cobolResultDirectory + filename, inputPath);

    List<SettlementResult> results = fixedWidthParser.parse(inputPath.resolve(filename));
    for (SettlementResult result : results) {
        PendingSettlement ps = settlementRepository.findByOrderId(result.orderId());
        ps.setStatus(result.status());
        ps.setSettlementId(result.settlementId());
        ps.setReason(result.reason());
        settlementRepository.save(ps);

        if (result.status() == SETTLED) {
            eventBus.publish(new SettlementConfirmed(result.orderId(), result.settlementId()));
        } else if (result.status() == FAILED) {
            eventBus.publish(new SettlementFailed(result.orderId(), result.reason()));
            // Trigger compensating transaction: reverse Order, refund Account
        }
    }
}
```

**File availability monitoring**: Liveness check polls for result file arrival by 06:30 UTC. Alert if absent — COBOL system may have failed overnight.

#### 6.3.5 File Transfer Security

- SFTP with certificate-based authentication (no passwords)
- Shared volume via Kubernetes PersistentVolumeClaim (if COBOL system is in same DC) or secure SFTP to external host
- Files GPG-encrypted in transit; COBOL system has public key
- Checksum (SHA-256) appended to each file; verified before processing

### 6.4 Zero-Downtime Migration — Strangler Fig

**Pattern**: The API Gateway (Istio Ingress + custom routing rules) acts as the strangler facade. Traffic is progressively shifted from the monolith to new microservices.

#### 6.4.1 Migration Router (Strangler Facade)

```
All client traffic → Istio Ingress Gateway
                         │
                    VirtualService rules
                    (weighted routing)
                    ┌────────────────────────────────┐
                    │ /api/quote/* → Quote Service    │  Phase 2
                    │ /api/account/* → Acct Service  │  Phase 3
                    │ /api/order/* → Order Service    │  Phase 4
                    │ /* → Monolith (catch-all)       │  Phase 1
                    └────────────────────────────────┘
```

**Istio weighted routing during cutover** (example — Quote Service migration):
```yaml
# Week 1: 10% to new service
- destination: { host: quote-service-v2 }
  weight: 10
- destination: { host: daytrader-monolith }
  weight: 90

# Week 2: 50/50
# Week 3: 90/10
# Week 4: 100/0 (monolith route removed)
```

**Rollback**: Istio weight can be reverted to 0/100 in seconds (kubectl apply). No code deployment needed.

#### 6.4.2 Monolith Modifications During Transition

The monolith must be minimally modified to support coexistence:
1. **Add outbox pattern** to domain tables (event publication for dual-write).
2. **Add feature flags** to disable monolith handling of extracted domains (avoid double processing).
3. **Add internal API calls** where the monolith must query an extracted service (e.g., after Quote Service extraction, monolith's order placement calls Quote Service for current price).

Anti-corruption layer principle: new services do not know about monolith internals. Communication is one-way (monolith publishes events; new services consume).

#### 6.4.3 Data Consistency During Dual-Write Period

**Risk**: A request routed to the monolith and a concurrent request routed to the new service could see stale data in each other's databases.

**Mitigation**:
- Sticky sessions (Istio `consistentHash` load balancing by account ID) — same account's requests always go to same backend during transition
- Event sourcing ensures eventual consistency across DBs
- Read-your-writes consistency: after write to new service, monolith reads from new service API (not its own DB) for that entity

---

## 7. Implementation Sequencing

### Phase 0: Foundation (Weeks 1–6)

**Goal**: Infrastructure readiness; zero feature changes.

Tasks:
- [ ] Provision Kubernetes clusters (3 regions), Istio, Kafka, Redis, PostgreSQL
- [ ] Deploy OpenTelemetry Collector + Jaeger + Grafana per region
- [ ] Deploy monolith to `daytrader-legacy` namespace with Istio sidecar injection
- [ ] Configure Istio Ingress Gateway as pass-through to monolith (0% microservice traffic)
- [ ] Implement CI/CD pipelines (GitLab/GitHub Actions): build → test → deploy per service
- [ ] Establish integration test suite against monolith (baseline behavioral tests)
- [ ] Set up Kafka clusters + MirrorMaker 2 cross-region replication
- [ ] Implement outbox pattern library (shared library for all services)

**Success criteria**: Monolith running on Kubernetes with Istio sidecar, all traffic passing through gateway, no regressions. Health checks, metrics, traces operational.

---

### Phase 1: Quote Service Extraction (Weeks 7–14)

**Goal**: Extract Quote Service — highest-traffic, lowest coupling, no write coordination complexity.

Tasks:
- [ ] Implement Quote Service (Spring Boot / MicroProfile, Jakarta EE 10)
- [ ] Quote DB schema, Redis cache layer
- [ ] WebSocket/SSE streaming endpoint
- [ ] OpenTelemetry instrumentation
- [ ] Health checks, circuit breakers (Istio DestinationRule)
- [ ] Modify monolith: add quote event publication (outbox), route quote reads to new service via feature flag
- [ ] Deploy Quote Service to all 3 regions
- [ ] Configure Kafka MirrorMaker 2 for `daytrader.quote.*` topics
- [ ] Validate <100ms intra-region delivery latency (load test with 10,000 WebSocket clients)
- [ ] Weighted routing: 10% → 50% → 100% over 3 weeks with monitoring

**Rollback trigger**: P99 latency > 200ms, error rate > 0.1%, or any data divergence.

**Success criteria**: Quote Service handling 100% of `/api/quote/*` traffic. Quote streaming operational in all 3 regions. Monolith no longer queries Quote table.

---

### Phase 2: Account Service + GDPR Foundation (Weeks 15–24)

**Goal**: Extract Account Service; establish GDPR data residency and erasure infrastructure.

Tasks:
- [ ] Implement Account Service
- [ ] EU-West primary routing for EU users (Istio JWT-based routing)
- [ ] Erasure request API + fan-out event mechanism
- [ ] GDPR audit log (append-only PostgreSQL schema)
- [ ] Data residency validation job (daily audit)
- [ ] Monolith: outbox events for AccountCreated, AccountClosed
- [ ] Migration: dual-write Account data, shadow comparison
- [ ] Weighted routing for Account endpoints

**Success criteria**: Account Service handling 100% of `/api/account/*`. EU users' data proven to reside only in EU-West cluster. Erasure request processed end-to-end in test environment.

---

### Phase 3: Settlement Adapter + COBOL Integration (Weeks 18–26, overlapping)

**Goal**: Decouple COBOL settlement from monolith; establish adapter service.

Tasks:
- [ ] Implement Settlement Adapter Service
- [ ] SFTP integration (outbound/inbound file exchange)
- [ ] Fixed-width file generator and parser
- [ ] Staging database schema
- [ ] Event subscription: `OrderCompleted` → staging insert
- [ ] CronJob: nightly file generation (23:00 UTC)
- [ ] CronJob: result ingestion (06:00 UTC)
- [ ] Parallel run: both monolith and adapter generate settlement files; compare outputs for 4 weeks
- [ ] Switch COBOL system to consume from adapter only
- [ ] Remove settlement logic from monolith

**Success criteria**: 30 consecutive business days of settlement file generation with zero discrepancies vs. monolith output. COBOL system processing adapter-generated files successfully.

---

### Phase 4: Order Service + Portfolio Service (Weeks 25–38)

**Goal**: Extract the most coupled services (Order + Portfolio share saga coordination).

**Extract together** (or Portfolio first, then Order in a 2-week stagger):

Tasks:
- [ ] Implement Portfolio Service (Holding entity)
- [ ] Implement Order Service with saga orchestration
- [ ] Kafka event choreography (OrderPlaced → HoldingReserved → OrderCompleted → HoldingUpdated)
- [ ] Compensating transactions for saga failure paths
- [ ] Integration testing: end-to-end buy/sell flow with saga
- [ ] Chaos engineering: kill Portfolio Service mid-saga, verify compensation
- [ ] Monolith: outbox for Order and Holding events
- [ ] Dual-write validation (4 weeks shadow comparison)
- [ ] Market Simulation Service (small — extract with Portfolio)
- [ ] Weighted routing: 10% → 100% over 4 weeks

**Success criteria**: End-to-end buy/sell working via microservices. Saga compensation verified under failure injection. Order + Portfolio data consistent across 1M synthetic transactions.

---

### Phase 5: Monolith Decommission (Weeks 39–48)

**Goal**: Remove monolith from production; clean up shared schema.

Tasks:
- [ ] Verify 0% traffic to monolith routes (Istio metrics)
- [ ] Run monolith in shadow mode (receives all requests, responses discarded) for 4 weeks — detect any missed routes
- [ ] Drop shared database tables domain by domain
- [ ] Remove `daytrader-legacy` namespace
- [ ] Remove Istio catch-all monolith route
- [ ] Archive monolith source code (tag + branch, do not delete)
- [ ] Final GDPR audit: verify no EU PII in non-EU clusters

**Success criteria**: Monolith namespace deleted. All traffic served by microservices. No production incidents attributable to migration for 30 days.

---

## 8. Risk Register and Mitigation

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| **Saga partial failure leaves orders in inconsistent state** | Medium | High | Saga state machine with compensating transactions; dead-letter queue for unresolvable sagas; on-call alert; manual intervention runbook |
| **COBOL file format mismatch causes settlement failure** | Low | Critical | 4-week parallel run before cutover; automated file format validation on both sides; immediate rollback (monolith resumes settlement) |
| **EU PII leaks to non-EU cluster** | Low | Critical | Continuous audit job; Istio policy enforcement; JWT-based routing; pre-prod penetration test |
| **Quote streaming latency exceeds 100ms during peak** | Medium | High | Redis cluster per region; autoscaling; load test at 2x expected peak; circuit breaker falls back to polling |
| **Kafka MirrorMaker replication lag spikes** | Medium | Medium | Monitor replication lag metric; alert at 500ms lag; fallback: each region serves stale quotes with staleness header |
| **Dual-write data divergence during migration** | Medium | High | Shadow comparison script; immediate halt of rollout if divergence detected; reconciliation job |
| **Strangler routing regression (wrong traffic routed)** | Low | High | Integration tests run on every Istio config change; canary deployment (10% first, monitor 24h) |
| **COBOL batch window missed (adapter CronJob fails)** | Low | High | Retry logic + paging on failure; manual file generation runbook; COBOL team contact protocol |
| **Right to erasure not propagated to all services** | Low | High | Event-driven fan-out with acknowledgement tracking; ErasureRequest.status tracking; 7-day retry on missing acknowledgements |
| **OpenLiberty → Spring Boot feature parity gaps** | Medium | Medium | Behavioural test suite run against both stacks; feature flags to revert to monolith per endpoint |

---

## 9. Observability and Operational Readiness

### 9.1 Golden Signals per Service

Each service exposes:
- **Latency**: P50/P95/P99 request duration (OpenTelemetry histogram)
- **Traffic**: Request rate (req/s per endpoint)
- **Errors**: Error rate (4xx, 5xx) per endpoint
- **Saturation**: CPU, memory, DB connection pool utilization

### 9.2 Key Dashboards (Grafana)

1. **Service Health Overview**: All services, all regions — traffic, error rate, latency
2. **Quote Streaming**: WebSocket connection count, delivery latency P99, Kafka lag
3. **Order Saga**: Saga success/failure rate, compensation rate, in-flight sagas
4. **Settlement**: Daily file generation status, records pending, COBOL result ingestion status
5. **GDPR Erasure**: Pending/completed erasure requests, time-to-completion distribution
6. **Migration Progress**: % traffic on microservices vs. monolith per endpoint
7. **Cross-Region Replication**: Kafka MirrorMaker lag per topic per region

### 9.3 Alerting Rules

| Alert | Condition | Severity |
|---|---|---|
| Quote delivery P99 > 75ms | 5-minute window | Warning |
| Quote delivery P99 > 100ms | 1-minute window | Critical |
| Order saga failure rate > 0.1% | 5-minute window | Critical |
| Settlement file not generated by 23:30 UTC | Daily | Critical |
| COBOL result file not ingested by 06:30 UTC | Daily | Critical |
| EU PII detected outside EU-West cluster | Immediate | Critical |
| Erasure request pending > 7 days | Daily check | Warning |
| Monolith receiving unexpected traffic post-decommission | Immediate | Critical |

### 9.4 Runbooks

Runbooks authored for each critical alert:
- `RB-001`: Quote service degraded — escalation path, fallback to polling
- `RB-002`: Order saga stuck — manual saga state inspection, compensate or force-complete
- `RB-003`: Settlement file missing — manual generation procedure, COBOL team contact
- `RB-004`: EU PII data residency violation — immediate containment, DPA notification SLA (72h)
- `RB-005`: Monolith rollback procedure — increase monolith traffic weight to 100% via Istio

---

## 10. Success Metrics

### Technical Metrics

| Metric | Baseline (Monolith) | Target (Microservices) |
|---|---|---|
| Quote update latency P99 (intra-region) | N/A (no real-time streaming) | < 100ms |
| Order processing P99 latency | TBD (benchmark) | < 500ms |
| System availability | Measured baseline | 99.9% per service |
| Deployment frequency | Monthly | Daily per service |
| Mean time to recovery | Hours | < 30 minutes |
| Quote service scale-out | Monolithic | 10x independent scaling |

### Business / Compliance Metrics

| Metric | Target |
|---|---|
| GDPR erasure request completion time | < 48 hours (99th pct) |
| EU data residency compliance | 100% (zero violations) |
| Settlement file accuracy vs. COBOL system | 100% match during parallel run |
| Zero-downtime migration | 0 minutes planned downtime |

### Migration Completion Metrics

| Metric | Target |
|---|---|
| Traffic on microservices (% of total requests) | 100% by Week 48 |
| Monolith tables decommissioned | 100% by Week 48 |
| Services with full OpenTelemetry coverage | 100% |
| Runbooks authored and tested | 100% before each phase cutover |

---

## 11. Open Questions and Decisions Needed

1. **Authentication / Identity Provider**: The plan assumes OIDC tokens for routing EU users. Is there an existing IdP (Keycloak, Okta, Auth0) to integrate, or does one need to be deployed? This affects GDPR routing implementation.

2. **COBOL system file transfer mechanism**: Does the COBOL system support SFTP, or does it require a shared NFS mount? Network path from Kubernetes to COBOL system must be defined.

3. **Regulatory retention requirement**: Financial regulations may require trade records to be retained 7 years. This conflicts with GDPR right to erasure. Legal counsel must confirm the anonymization-vs-deletion strategy is compliant with both the applicable financial regulation and GDPR Article 17(3)(b) (retention exceptions).

4. **Target Java framework**: The plan uses Spring Boot + MicroProfile as the new service stack. If OpenLiberty / Jakarta EE 10 is preferred (to minimize rewrite surface), the implementation changes but the architecture does not.

5. **Kafka vs. Pub/Sub alternatives**: Kafka is assumed. If the organization has an existing managed streaming platform (AWS MSK, Azure Event Hubs, GCP Pub/Sub), that should be used instead to reduce operational overhead.

6. **Benchmarking service migration**: The benchmarking/load-testing domain was not included in the service decomposition (it is operationally internal). Clarify whether it needs to be retained or replaced by a dedicated load-testing tool (k6, Gatling).

7. **COBOL system ownership**: Who owns the COBOL system? Does the settlement file format specification above match the actual COBOL system's expectations? The format in Section 6.3.2 is illustrative — the actual specification must be obtained from the COBOL system owner before Phase 3 begins.

---

## Appendix A: Technology Selections Summary

| Component | Technology | Rationale |
|---|---|---|
| Service framework | Spring Boot 3.x / Jakarta EE 10 | Industry standard, good OpenLiberty migration path |
| Service mesh | Istio 1.20+ | mTLS, circuit breakers, weighted routing, OTLP support |
| Event bus | Apache Kafka 3.x | Durable, partitioned, high-throughput, MirrorMaker 2 for multi-region |
| Quote cache | Redis 7.x Cluster | Sub-millisecond pub/sub for WebSocket fan-out |
| Databases | PostgreSQL 16 | Per-service, reliable, GDPR-friendly with row-level security |
| Tracing backend | Jaeger + Grafana Tempo | Per-region Jaeger, cross-region aggregation in Tempo |
| Metrics | Prometheus + Grafana | Standard Kubernetes observability stack |
| CI/CD | GitHub Actions + Flux (GitOps) | GitOps-based Kubernetes deployments |
| File transfer (COBOL) | SFTP (OpenSSH) | Secure, widely supported, works with legacy COBOL environments |

---

## Appendix B: Service API Contract Summary

All services use OpenAPI 3.1 specifications, published at `GET /openapi.json` per service. API versioning: URI-based (`/api/v1/...`). Breaking changes require a new version path. Old versions deprecated with 6-month sunset notice.

---

*References:*
- [Strangler Fig Pattern — microservices.io](https://microservices.io/patterns/refactoring/strangler-application.html)
- [Saga Pattern — microservices.io](https://microservices.io/patterns/data/saga.html)
- [Database Per Service — microservices.io](https://microservices.io/patterns/data/database-per-service.html)
- [GDPR Right to Erasure enforcement 2025 — CompliancePoint](https://www.compliancepoint.com/privacy/gdpr-right-to-erasure-an-enforcement-priority-in-2025/)
- [Architecting for GDPR Compliance in Distributed Systems — DevelopersVoice](https://developersvoice.com/blog/secure-coding/architecting-for-compliance/)
- [OpenTelemetry + Istio Integration — OneUptime](https://oneuptime.com/blog/post/2026-02-06-integrate-opentelemetry-istio-service-mesh/view)
- [COBOL Modernization with Kubernetes — AWS APN Blog](https://aws.amazon.com/blogs/apn/modernize-cobol-workloads-with-amazon-eks-powered-by-generative-ai/)
- [Istio Distributed Tracing — istio.io](https://istio.io/latest/docs/tasks/observability/distributed-tracing/)
