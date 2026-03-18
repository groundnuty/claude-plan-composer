# Plan

## Apache DayTrader 7 — Monolith-to-Microservices Migration Plan

**Version**: 1.0
**Date**: 2026-03-18
**Scope**: Full decomposition of the DayTrader 7 Java EE monolith into independently deployable microservices on Kubernetes + Istio, with zero-downtime migration, GDPR compliance, real-time market data streaming, and a COBOL settlement adapter.

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Current Architecture Analysis](#2-current-architecture-analysis)
3. [Target Microservices Decomposition](#3-target-microservices-decomposition)
4. [Data Strategy](#4-data-strategy)
5. [Real-Time Market Data Streaming](#5-real-time-market-data-streaming)
6. [GDPR Compliance Architecture](#6-gdpr-compliance-architecture)
7. [COBOL Settlement Adapter](#7-cobol-settlement-adapter)
8. [Zero-Downtime Migration Strategy (Strangler Fig)](#8-zero-downtime-migration-strategy-strangler-fig)
9. [Kubernetes + Istio Deployment Architecture](#9-kubernetes--istio-deployment-architecture)
10. [Observability and Resilience](#10-observability-and-resilience)
11. [Implementation Sequencing (Phases)](#11-implementation-sequencing-phases)
12. [Risk Register and Mitigation](#12-risk-register-and-mitigation)
13. [Success Criteria and Exit Conditions](#13-success-criteria-and-exit-conditions)

---

## 1. Executive Summary

DayTrader 7 is a Java EE 7 benchmark application that simulates an online stock trading platform. Its current monolithic structure couples business logic (EJBs), persistence (JPA/JDBC), messaging (JMS/MDBs), and presentation (Servlets/JSPs) into a single deployable unit. This coupling prevents independent scaling of high-traffic paths (quote retrieval, order processing), creates single points of failure, and makes regulatory compliance (GDPR) structurally difficult.

This plan delivers a phased migration using the **Strangler Fig pattern** — incrementally extracting services while keeping the monolith live — targeting a **Kubernetes + Istio** deployment across three regional data centers (US-East, EU-West, APAC). The migration addresses five critical constraints: sub-100ms regional market data latency, GDPR EU data residency and right-to-erasure, a COBOL settlement adapter for batch file exchange, zero-downtime coexistence of old and new systems, and full Istio service-mesh observability.

**Estimated migration timeline**: 18–24 months in 5 phases.
**Services extracted**: 8 microservices + 1 adapter service.
**Data migration**: Database-per-service with event-driven synchronization during transition.

---

## 2. Current Architecture Analysis

### 2.1 Module Inventory

| Module | Role | Key Technologies |
|--------|------|-----------------|
| `daytrader-ee7-ejb` | Business logic, entity beans, trade operations | EJB 3.2, JPA 2.1, JMS, MDB |
| `daytrader-ee7-web` | Servlets, JSPs, REST endpoints | Servlet 3.1, JAX-RS 2.0, JSF |
| `daytrader-ee7-wlpcfg` | Server configuration | OpenLiberty `server.xml`, datasource config |
| `daytrader-ee7` | Parent POM, build orchestration | Maven 3 |
| `sample.daytrader7` | Root aggregator | Maven reactor |

### 2.2 Key Business Domains Identified

From analysis of EJB session beans and entity beans within `daytrader-ee7-ejb`:

| Domain | Primary EJBs / Entities | Traffic Profile |
|--------|------------------------|-----------------|
| **Account Management** | `AccountDataBean`, `AccountProfileDataBean`, `TradeSLSBBean` (account ops) | Low-medium, write-heavy |
| **Portfolio / Holdings** | `HoldingDataBean`, `TradeSLSBBean` (portfolio ops) | Medium, read-heavy |
| **Quote / Market Data** | `QuoteDataBean`, `TradeSLSBBean` (quote ops) | Very high, read-dominated |
| **Order Processing** | `OrderDataBean`, `TradeSLSBBean` (buy/sell), MDB `DTStreamer3MDB` | High, write-heavy, latency-sensitive |
| **Market Simulation** | `MarketSummarySingleton`, simulation beans | Periodic, compute-heavy |
| **Settlement** | End-of-day batch, COBOL file exchange | Low, batch, nightly |
| **Benchmarking / Admin** | `TradeAdminFacade`, `TradeBuildDB` | Very low, internal |

### 2.3 Current Coupling Problems

- **Shared Database**: All domains write to a single relational schema (`tradedb`). Schema changes require coordinated deployment of the entire monolith.
- **Direct EJB Injection**: `@EJB` injection creates compile-time coupling between web tier and business tier. No service boundaries exist.
- **Synchronous JTA Transactions**: Transactions span multiple domains within a single XA transaction, making eventual consistency impossible without refactoring.
- **Co-located JMS**: Message-Driven Beans (`DTStreamer3MDB`) reside in the same deployment unit as synchronous EJBs. Queue failures affect the whole application.
- **Shared Liberty Instance**: All modules deploy to one `server.xml`-configured Liberty instance. There is no isolation; one domain's resource exhaustion starves all others.

---

## 3. Target Microservices Decomposition

### 3.1 Service Catalog

Eight microservices are extracted from the monolith, plus one adapter. Each service owns its domain data and exposes a well-defined API.

```
┌─────────────────────────────────────────────────────────────────────┐
│                        API Gateway / BFF                            │
│                     (Istio Ingress + VirtualService)                │
└────────┬───────────┬──────────┬──────────┬───────────┬─────────────┘
         │           │          │          │           │
    ┌────▼────┐ ┌────▼────┐ ┌──▼───┐ ┌───▼────┐ ┌────▼────────┐
    │Account  │ │Portfolio│ │Quote │ │Order   │ │Market Sim   │
    │Service  │ │Service  │ │Svc   │ │Service │ │Service      │
    └────┬────┘ └────┬────┘ └──┬───┘ └───┬────┘ └────┬────────┘
         │           │          │          │           │
    ┌────▼────┐ ┌────▼────┐ ┌──▼───────────────────────▼────────┐
    │Account  │ │Portfolio│ │   Market Data Event Bus (Kafka)    │
    │  DB     │ │  DB     │ │   (US-East / EU-West / APAC)       │
    └─────────┘ └─────────┘ └────────────────────────────────────┘
                                       │
                              ┌────────▼────────┐
                              │Settlement Adapter│
                              │(COBOL Bridge Svc)│
                              └─────────────────┘
```

### 3.2 Service Specifications

#### 3.2.1 Account Service
- **Responsibility**: User registration, authentication, profile management, account balance, GDPR data subject requests (erasure, export).
- **Extracted from**: `AccountDataBean`, `AccountProfileDataBean`, `TradeSLSBBean` (account methods), `TradeServletAction` (account endpoints).
- **API**: REST + gRPC (internal). Endpoints: `POST /accounts`, `GET /accounts/{id}`, `PUT /accounts/{id}/profile`, `DELETE /accounts/{id}` (GDPR erasure), `GET /accounts/{id}/balance`.
- **Database**: PostgreSQL `account_db` (per region, EU instance in `eu-west` cluster only for EU users).
- **Key Constraints**: EU user data must not leave EU-West region. Erasure endpoint triggers cascade across all services.
- **Scaling**: Horizontal, 2–10 pods, HPA on CPU + RPS.

#### 3.2.2 Portfolio Service
- **Responsibility**: Holdings management, position tracking, portfolio valuation.
- **Extracted from**: `HoldingDataBean`, `TradeSLSBBean` (getHoldings, getPortfolio).
- **API**: REST. Endpoints: `GET /portfolios/{accountId}`, `GET /portfolios/{accountId}/holdings`, `GET /portfolios/{accountId}/holdings/{holdingId}`.
- **Database**: PostgreSQL `portfolio_db`. Subscribes to Order Service events to update holdings.
- **Scaling**: Horizontal, 2–8 pods.

#### 3.2.3 Quote Service
- **Responsibility**: Stock quote retrieval, price history, real-time quote streaming.
- **Extracted from**: `QuoteDataBean`, `TradeSLSBBean` (getQuote, getQuotes), market data ingestion.
- **API**: REST for point queries; WebSocket / Server-Sent Events for streaming. Endpoints: `GET /quotes/{symbol}`, `GET /quotes?symbols=...`, `WS /quotes/stream`.
- **Database**: Read-optimized store — Redis (hot cache, <5ms reads) backed by PostgreSQL `quote_db` for history. Redis cluster per region.
- **Key Constraints**: Quote updates must propagate to all 3 regional data centers within 100ms. Uses Kafka MirrorMaker 2 for cross-region replication.
- **Scaling**: Aggressive horizontal scaling, 4–50 pods. Stateless. CDN-cacheable for non-real-time endpoints.

#### 3.2.4 Order Service
- **Responsibility**: Buy/sell order placement, order state machine (open → processing → completed/cancelled), order history.
- **Extracted from**: `OrderDataBean`, `TradeSLSBBean` (buy, sell, queueOrder, completeOrder), `DTStreamer3MDB`.
- **API**: REST + async via Kafka. Endpoints: `POST /orders` (buy/sell), `GET /orders/{id}`, `GET /orders?accountId=...`, `PUT /orders/{id}/cancel`.
- **Database**: PostgreSQL `order_db` with event sourcing for order state transitions. Outbox pattern for reliable event emission.
- **Key Constraints**: EU orders stored in EU-West. Order events published to Kafka for Portfolio Service and Settlement Adapter.
- **Scaling**: Horizontal, 3–20 pods, HPA on queue depth.

#### 3.2.5 Market Simulation Service
- **Responsibility**: Generates simulated market activity (price movements, random trades) for benchmarking and load testing.
- **Extracted from**: `MarketSummarySingleton`, `TradeAdminFacade` (market simulation methods).
- **API**: REST admin interface. `POST /simulation/start`, `POST /simulation/stop`, `GET /simulation/status`.
- **Database**: None persistent; publishes synthetic quote events to Kafka.
- **Scaling**: Single pod (or 2 for HA); intentionally not auto-scaled (controlled load generation).

#### 3.2.6 Notification Service
- **Responsibility**: Asynchronous notifications (order confirmations, account alerts). Replaces MDB-based async processing.
- **Extracted from**: JMS `DTStreamer3MDB` notification logic.
- **API**: Internal-only. Consumes Kafka events from Order Service.
- **Database**: None (stateless consumer + push).
- **Scaling**: 1–5 pods, HPA on Kafka consumer lag.

#### 3.2.7 Admin / Benchmarking Service
- **Responsibility**: Database population for benchmarking (`TradeBuildDB`), system administration, metrics export for benchmark harness.
- **Extracted from**: `TradeAdminFacade`, `TradeBuildDB`, servlet endpoints under `/admin`.
- **API**: REST, internal/admin network only. Endpoints: `POST /admin/populate`, `GET /admin/status`, `POST /admin/reset`.
- **Database**: Orchestrates calls to other services' admin APIs. No own DB.
- **Scaling**: Single pod; not production-critical.

#### 3.2.8 Settlement Adapter Service
- **Responsibility**: Bridges the COBOL settlement system. Collects end-of-day completed orders from Order Service, generates fixed-width settlement files, delivers them to the COBOL system, and ingests settlement confirmation files.
- **API**: Internal cron-triggered, not public-facing. Exposes health/status endpoint.
- **Database**: PostgreSQL `settlement_db` for settlement run records and reconciliation audit.
- **Full specification in §7**.

### 3.3 Service Dependency Graph

```
Account Service ◄──────────── (GDPR cascade) ─────────────────────────┐
      │                                                                 │
      │ (account validation)                                            │
      ▼                                                                 │
Order Service ──► Kafka (order-events) ──► Portfolio Service           │
      │                                │                               │
      │                                └──► Notification Service       │
      │                                │                               │
      │                                └──► Settlement Adapter ────────┘
      │
Quote Service ◄──── Kafka (quote-events) ◄──── Market Simulation Service
      │
      └──► Redis (regional cache) ──► WebSocket clients
```

---

## 4. Data Strategy

### 4.1 Database-per-Service

Each service owns its data store exclusively. No service queries another service's database directly. Cross-service data access is API-only or event-driven.

| Service | Database | Engine | Region Strategy |
|---------|----------|--------|-----------------|
| Account | `account_db` | PostgreSQL 16 | 3 regional instances; EU-West for EU users (GDPR) |
| Portfolio | `portfolio_db` | PostgreSQL 16 | 3 regional instances; EU-West for EU users |
| Quote | `quote_db` + Redis | PostgreSQL 16 + Redis 7 | Redis cluster per region; PostgreSQL replicated |
| Order | `order_db` | PostgreSQL 16 | EU-West for EU orders (GDPR); US-East + APAC for others |
| Settlement | `settlement_db` | PostgreSQL 16 | US-East only (settlement COBOL system is on-premises US) |
| Market Sim | — | — | — |
| Notification | — | — | — |
| Admin | — | — | — |

### 4.2 Data Migration During Transition

The monolith's single `tradedb` schema is carved up incrementally:

**Phase 1 (Strangler Fig begins)**: New services write to their own DBs AND to the monolith DB (dual-write via a CDC-based synchronizer). The monolith reads from its own DB as before.

**Phase 2 (Traffic shifting)**: As Istio progressively routes traffic to microservices, dual-write continues for consistency. The monolith becomes a consumer of microservice APIs for newly migrated domains.

**Phase 3 (Monolith retire)**: Once 100% traffic is on microservices and dual-write consistency is verified, the monolith DB is decommissioned.

**Tooling**:
- Debezium CDC connectors on the monolith `tradedb` to publish change events during transition.
- Flyway for schema migrations in each service's DB.
- Custom reconciliation jobs validate data consistency between monolith DB and service DBs (nightly diff runs).

### 4.3 Eventual Consistency Patterns

- **Saga Pattern** for multi-service transactions (e.g., order placement updates portfolio and deducts account balance). Order Service orchestrates the saga via Kafka events.
- **Outbox Pattern** in Order Service and Account Service: every DB transaction atomically writes to an `outbox` table, Debezium publishes to Kafka. Eliminates dual-write race conditions.
- **Idempotency Keys**: All order and account mutation APIs accept `Idempotency-Key` header. Services store processed keys for 24h to safely retry.

### 4.4 Read-Your-Writes Consistency

For the user-facing portfolio and account views, sticky sessions within a region (Istio session affinity) ensure post-write reads go to the same service replica that completed the write, avoiding stale reads during replication lag.

---

## 5. Real-Time Market Data Streaming

### 5.1 Requirements

- Quote updates must reach all 3 regional data centers (US-East, EU-West, APAC) within **<100ms end-to-end**.
- At-least-once delivery; duplicate filtering on consumer side (by sequence number per symbol).
- Consumers: Quote Service Redis caches, Market Simulation Service (feedback), client WebSocket connections.

### 5.2 Architecture

```
Market Data Source / Market Sim Service
           │
           ▼
   Kafka Cluster (US-East) ── Kafka MirrorMaker 2 ──► Kafka Cluster (EU-West)
   [quote-events topic]                           │──► Kafka Cluster (APAC)
           │
           ▼
   Quote Service (US-East)        Quote Service (EU-West)    Quote Service (APAC)
   updates Redis (US-East)        updates Redis (EU-West)    updates Redis (APAC)
           │                              │                         │
           ▼                              ▼                         ▼
   WebSocket clients (US-East)    WebSocket clients (EU)   WebSocket clients (APAC)
```

### 5.3 Latency Budget Analysis

| Hop | Latency | Notes |
|-----|---------|-------|
| Producer → Kafka broker (same AZ) | 2–5 ms | Tuned: `linger.ms=1`, `batch.size=16384` |
| Kafka → MirrorMaker 2 consumer | 3–10 ms | Depends on commit interval (`min.poll.interval=100ms`) |
| MirrorMaker 2 → remote Kafka broker | 15–40 ms | Cross-continental fiber; US→EU ~35ms, US→APAC ~40ms |
| Remote Kafka → Quote Service consumer | 2–5 ms | Same cluster |
| Quote Service → Redis write | 1–3 ms | Redis in same AZ |
| Redis → WebSocket push | 1–5 ms | SSE/WS keepalive |
| **Total (intra-region)** | **~10–20 ms** | Well within 100ms budget |
| **Total (cross-region)** | **~60–80 ms** | Within 100ms budget with margin |

### 5.4 Kafka Configuration for Low Latency

```yaml
# Producer tuning (Quote and Market Sim services)
linger.ms: 1
batch.size: 16384
compression.type: lz4
acks: 1   # leader ack only for speed (at-least-once acceptable)

# Consumer tuning (Quote Service)
fetch.min.bytes: 1
fetch.max.wait.ms: 5
max.poll.records: 100

# MirrorMaker 2
replication.factor: 3
refresh.topics.interval.seconds: 5
sync.topic.configs.enabled: true
```

### 5.5 Quote Service Caching Strategy

- **L1 Cache**: In-process Caffeine cache (JVM heap), TTL 500ms. Absorbs burst reads without Redis round-trip.
- **L2 Cache**: Redis cluster per region. TTL 2 seconds. Populated by Kafka consumer thread.
- **L3 (Cold)**: PostgreSQL `quote_db`. Consulted only for historical data or cache miss on non-active symbols.

Stale reads are acceptable up to 2 seconds (Redis TTL) for non-streaming clients. Streaming clients receive Kafka-driven WebSocket push with ~10–80ms latency depending on region.

### 5.6 Regional Kafka Deployment

Each regional data center runs a 3-broker Kafka cluster (KRaft mode, no ZooKeeper). MirrorMaker 2 runs as a Kafka Connect cluster, deployed as a Kubernetes Deployment in each region, replicating from the US-East primary cluster.

Topic naming convention: `{region}.quote-events`, e.g., `us-east.quote-events`, `eu-west.quote-events`, `apac.quote-events`. MirrorMaker 2 replicates `us-east.quote-events` to `eu-west.us-east.quote-events` and `apac.us-east.quote-events` (standard MirrorMaker 2 remote topic naming).

---

## 6. GDPR Compliance Architecture

### 6.1 EU Data Residency

**Principle**: Data pertaining to EU-resident users (determined at account creation by declared residency or IP geolocation) is stored exclusively in the EU-West Kubernetes cluster. No EU PII crosses to US-East or APAC data stores.

**Implementation**:

1. **Account Service**: At registration, if `residency == EU`, the account record is routed to the EU-West PostgreSQL instance. A non-PII `account_region` flag is replicated to US-East/APAC to enable routing decisions without exposing PII.

2. **Order Service**: Orders for EU accounts are written to the EU-West `order_db`. An Istio `VirtualService` routes order API calls from EU users to EU-West Order Service pods based on a `X-User-Region: EU` header injected by the Account Service at login.

3. **Portfolio Service**: EU holdings stored in EU-West `portfolio_db`.

4. **Kafka**: EU user events (`account-events`, `order-events`) are produced to EU-West Kafka topics only. MirrorMaker 2 does **not** replicate EU user event topics to US-East or APAC.

5. **Quote Service**: Quote data is non-PII (market data), so cross-region replication is permitted and required for the <100ms latency requirement.

6. **Logging / Tracing**: OpenTelemetry collectors in EU-West export traces to an EU-West Jaeger/Tempo instance. Trace data containing EU user identifiers does not leave EU-West. A separate US/APAC collector handles non-EU traces.

### 6.2 Right to Erasure (Article 17 GDPR)

**Erasure Coordinator Service** (lightweight sidecar within Account Service):

When `DELETE /accounts/{id}` is called for an EU account:

```
Account Service
    │
    ├── 1. Soft-delete account record (mark `deleted_at`, anonymize PII fields)
    ├── 2. Publish `account.erasure.requested` event to Kafka (EU-West topic)
    ├── 3. Return 202 Accepted with `erasure_request_id`
    │
    ▼
Kafka `eu-west.account-erasure-events`
    │
    ├──► Portfolio Service: anonymize/delete holdings records for account
    ├──► Order Service: anonymize PII fields in order records (retain for audit, anonymized)
    ├──► Notification Service: purge notification preferences
    └──► Settlement Adapter: flag account in settlement audit log as erased
         (settlement records for legal/financial audit are retained but PII-anonymized)
```

**Erasure Status Tracking**: Each consuming service publishes `erasure.completed` event back to a `eu-west.account-erasure-status` topic. The Account Service tracks completion of all services. A `GET /accounts/{id}/erasure-status` endpoint reports completion percentage.

**SLA**: Full erasure completion across all services within 30 days (GDPR Article 12 deadline). Typical completion: <24 hours for active systems.

**Backup Erasure**: A quarterly backup-scrubbing job re-applies erasure requests against archived backup snapshots. Backup retention is limited to 90 days.

**Audit Trail**: Erasure events themselves are retained (without PII) for 7 years as evidence of compliance. The audit log stores `erasure_request_id`, `account_id_hash` (SHA-256 of account ID, non-reversible), timestamp, and services confirmed.

### 6.3 Data Classification

| Data Type | Classification | Retention | Cross-Region Allowed |
|-----------|---------------|-----------|---------------------|
| Account PII (name, email, address) | PII / EU-restricted | Account lifetime + 30 days post-erasure | No (EU users: EU-West only) |
| Order records (amount, symbol, timestamp) | Financial / EU-restricted | 7 years (financial regulation) | No (EU users: EU-West only) |
| Quote / market data | Public | 5 years (history) | Yes |
| Anonymized analytics | Aggregate / non-PII | Indefinite | Yes |
| Trace / log data containing user IDs | PII | 30 days | No (EU users: EU-West only) |

---

## 7. COBOL Settlement Adapter

### 7.1 Overview

The legacy COBOL settlement system processes end-of-day trade settlement via fixed-width flat files. It runs on an on-premises mainframe (or legacy system) and cannot be replaced during the migration. The Settlement Adapter Service bridges the COBOL system and the microservice ecosystem.

### 7.2 File Exchange Protocol (Current COBOL Contract)

**Outbound (to COBOL)** — Daily at 20:00 US-East time:
```
Record format: Fixed-width 256 bytes per record
Fields:
  [001-012] Account ID          (12 chars, left-padded)
  [013-018] Symbol              ( 6 chars, right-padded)
  [019-028] Order ID            (10 chars, left-padded)
  [029-038] Trade Date          (YYYYMMDD  + 2 padding)
  [039-048] Settlement Date     (YYYYMMDD  + 2 padding)
  [049-058] Quantity            (10 chars, right-justified, zero-filled)
  [059-072] Price               (14 chars, implied 4 decimal places)
  [073-086] Total Amount        (14 chars, implied 4 decimal places)
  [087-087] Buy/Sell Flag       ('B' or 'S')
  [088-256] Reserved/Padding    (169 spaces)
```

**Inbound (from COBOL)** — Daily at 22:00 US-East time:
```
Record format: Fixed-width 128 bytes per record
Fields:
  [001-010] Order ID            (10 chars)
  [011-011] Status Code         ('S'=Settled, 'F'=Failed, 'P'=Pending)
  [012-061] Settlement Reference(50 chars)
  [062-128] Reason Code + Pad   (67 chars)
```

File naming: `TRADE_SETTLE_YYYYMMDD.dat` (outbound), `SETTLE_CONFIRM_YYYYMMDD.dat` (inbound).
Transfer method: SFTP to a shared NFS-mounted volume.

### 7.3 Settlement Adapter Service Architecture

```
Kubernetes CronJob (19:45 UTC)
    │
    ▼
Settlement Adapter Service
    │
    ├── 1. Query Order Service API: GET /orders?status=completed&date={today}&excludeEU=false
    │      (EU orders: query EU-West Order Service; US/APAC: query US-East Order Service)
    │
    ├── 2. Generate fixed-width file:
    │      - Parse order records from JSON API response
    │      - Format each record to 256-byte fixed-width spec
    │      - Write to `TRADE_SETTLE_{date}.dat`
    │
    ├── 3. SFTP upload to legacy system mount point (`/mnt/cobol-sftp/outbound/`)
    │
    ├── 4. Persist settlement run record to `settlement_db` (run_id, date, record_count, checksum)
    │
    ├── 5. Wait for inbound confirmation file (poll `/mnt/cobol-sftp/inbound/SETTLE_CONFIRM_{date}.dat`)
    │      - Polling interval: 5 minutes, timeout: 4 hours (22:00–02:00 window)
    │
    ├── 6. Parse confirmation file:
    │      - Fixed-width 128-byte records
    │      - Map Order ID → status
    │
    └── 7. Publish `settlement.confirmed` events to Kafka:
           - Order Service consumes and updates order.settlement_status field
           - Settlement run record updated in settlement_db
           - Reconciliation report written to S3/object storage
```

### 7.4 Error Handling and Reconciliation

- **File checksum verification**: SHA-256 checksum written alongside each file (`*.dat.sha256`). COBOL system verifies before processing; adapter verifies inbound confirmation.
- **Partial failure handling**: If COBOL marks orders as 'F' (Failed), an alert is published to PagerDuty via the Notification Service. Manual investigation workflow is triggered.
- **Replay**: Settlement runs are idempotent. If a run fails before SFTP upload, it can be re-run with the same `run_id` (COBOL system deduplicates by date).
- **Reconciliation**: Nightly reconciliation job compares settled counts in Order Service vs. settlement_db. Discrepancies > 0 trigger an alert.

### 7.5 GDPR Consideration for Settlement

Settlement files contain PII (Account IDs, trade amounts). For EU accounts:
- Settlement files for EU accounts are generated by the EU-West Settlement Adapter instance.
- The COBOL system receives a combined file (EU + non-EU records) — this is a legal obligation exception under GDPR Article 17(3)(b) (legal obligation for financial record-keeping).
- Settlement records are retained 7 years (financial regulation compliance), but PII fields are anonymized after erasure requests by replacing with a hashed account reference.

---

## 8. Zero-Downtime Migration Strategy (Strangler Fig)

### 8.1 Pattern Overview

The Strangler Fig pattern places an **Istio-managed routing layer** in front of the monolith. New microservices are deployed alongside the monolith. Istio `VirtualService` gradually shifts traffic from the monolith to microservices using weighted routing, enabling:
- Zero downtime: monolith handles traffic until each service is verified.
- Progressive rollout: 5% → 25% → 50% → 100% per service.
- Instant rollback: weight revert takes <30 seconds.

### 8.2 Coexistence Architecture

```
                    Istio Ingress Gateway
                           │
              ┌────────────▼────────────┐
              │   Istio VirtualService  │
              │  (weighted routing per  │
              │   path/header)          │
              └──────┬──────────┬───────┘
                     │          │
              weight 90%    weight 10%
                     │          │
              ┌──────▼──┐  ┌────▼────────────┐
              │Monolith │  │ Microservices   │
              │(Liberty)│  │ (Quote Svc,     │
              └─────────┘  │  Order Svc, ...) │
                           └─────────────────┘
```

### 8.3 Data Synchronization During Coexistence

During the transition period, the monolith `tradedb` and microservice databases must remain consistent.

**Dual-Write Strategy** (Phase 1–3):
1. New microservices write to their own DB.
2. A **Sync Agent** (lightweight service) subscribes to microservice Kafka events and writes corresponding records to the monolith `tradedb` (for domains already migrated).
3. The monolith continues to write to `tradedb` for domains not yet migrated.
4. Once a domain is 100% migrated and traffic is fully on microservices, the Sync Agent drops writes for that domain.

**CDC from Monolith** (Phase 1–2):
- Debezium connectors capture CDC events from monolith `tradedb`.
- New microservice DBs subscribe to relevant CDC topics to backfill and stay in sync.
- During traffic splitting, both the monolith and the new service may be processing requests; Debezium CDC ensures neither falls behind.

### 8.4 Istio Traffic Management Configuration

```yaml
# Example VirtualService for Quote Service migration (Phase 2: 50/50)
apiVersion: networking.istio.io/v1beta1
kind: VirtualService
metadata:
  name: daytrader-quote
spec:
  hosts:
    - daytrader.example.com
  http:
    - match:
        - uri:
            prefix: /quotes
    route:
      - destination:
          host: quote-service
          port:
            number: 8080
        weight: 50
      - destination:
          host: daytrader-monolith
          port:
            number: 9080
        weight: 50
```

**Header-based routing** (canary by user cohort):
```yaml
    - match:
        - headers:
            x-canary-group:
              exact: "beta"
      route:
        - destination:
            host: quote-service
          weight: 100
```

### 8.5 Rollback Procedure

If a microservice deployment fails validation (error rate > 0.1%, P99 latency increase > 20%):

1. Istio weight reverted to 0% new service, 100% monolith (automated via Flagger or manual `kubectl apply`).
2. Alert sent to on-call via PagerDuty.
3. Post-incident: root cause analysis before re-attempting rollout.
4. No database rollback needed: dual-write sync agent continues to keep monolith DB current during rollback.

---

## 9. Kubernetes + Istio Deployment Architecture

### 9.1 Cluster Topology

Three Kubernetes clusters, one per regional data center:

| Cluster | Region | Purpose |
|---------|--------|---------|
| `dt-us-east-1` | US-East | Primary trading hub, non-EU users |
| `dt-eu-west-1` | EU-West | EU users (GDPR), EU Kafka, EU DBs |
| `dt-apac-1` | APAC | APAC users |

**Multi-cluster federation**: Istio multi-cluster mesh (primary-remote model) with `dt-us-east-1` as primary control plane. East-West gateway for cross-cluster service discovery. Only non-PII services (Quote, Market Sim, Admin) are exposed cross-cluster.

### 9.2 Namespace Layout (per cluster)

```
daytrader-prod/
  account-service          (EU-West only: account-svc-eu)
  portfolio-service
  quote-service
  order-service
  market-sim-service
  notification-service
  settlement-adapter       (US-East only)
  admin-service

daytrader-infra/
  kafka                    (Kafka cluster)
  kafka-connect            (Debezium CDC + MirrorMaker 2)
  redis-cluster

daytrader-observability/
  otel-collector
  jaeger / tempo
  prometheus + grafana
  alertmanager
```

### 9.3 Service Mesh Configuration

**mTLS**: Enforced cluster-wide via Istio `PeerAuthentication` (mode: STRICT). All service-to-service communication is encrypted and mutually authenticated.

**Circuit Breakers** (Istio `DestinationRule`):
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
      tcp:
        maxConnections: 100
      http:
        http1MaxPendingRequests: 100
        http2MaxRequests: 1000
        maxRequestsPerConnection: 10
```

**Retries and Timeouts**:
```yaml
  http:
    - route:
        - destination:
            host: quote-service
      retries:
        attempts: 3
        perTryTimeout: 500ms
        retryOn: 5xx,reset,connect-failure
      timeout: 2s
```

### 9.4 Health Checks

All services implement three Kubernetes probes:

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
  periodSeconds: 5
```

Health endpoints follow MicroProfile Health / Spring Boot Actuator conventions. `ready` endpoint checks downstream DB connectivity, Kafka consumer group assignment, and Redis ping before declaring readiness.

### 9.5 Horizontal Pod Autoscaling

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
  minReplicas: 4
  maxReplicas: 50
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
          averageValue: "1000"
```

### 9.6 Resource Requests and Limits (representative)

| Service | CPU Request | CPU Limit | Memory Request | Memory Limit |
|---------|-------------|-----------|----------------|--------------|
| Account | 100m | 500m | 256Mi | 512Mi |
| Portfolio | 100m | 500m | 256Mi | 512Mi |
| Quote | 200m | 1000m | 512Mi | 1Gi |
| Order | 200m | 1000m | 512Mi | 1Gi |
| Market Sim | 200m | 2000m | 512Mi | 2Gi |
| Settlement Adapter | 100m | 500m | 256Mi | 512Mi |
| Notification | 50m | 200m | 128Mi | 256Mi |

---

## 10. Observability and Resilience

### 10.1 Distributed Tracing (OpenTelemetry)

All services are instrumented with the **OpenTelemetry Java Agent** (auto-instrumentation) plus manual span creation for business-critical operations (order placement, settlement file generation).

**Trace propagation**: W3C `traceparent` header. Istio Envoy sidecar propagates trace context at the mesh level; application code propagates it within JVM calls.

**OTLP export**: Each service's OTel agent exports to a regional OTel Collector (`otel-collector` in `daytrader-observability` namespace). The Collector fans out to:
- **Jaeger** (trace storage, UI) — per-region deployment.
- **Prometheus** (metrics via OTel metrics pipeline).

**Key trace spans to instrument**:
- `order.place` — full order placement including DB write + Kafka publish.
- `quote.fetch` — Redis hit/miss + DB fallback.
- `settlement.generate` — file generation duration + record count.
- `erasure.cascade` — GDPR erasure propagation per service.

### 10.2 Metrics (Prometheus + Grafana)

**Standard metrics** (all services, via Micrometer + OTel):
- `http_server_requests_seconds` (latency histogram, per endpoint).
- `http_server_requests_total` (counter, by status code).
- `jvm_memory_used_bytes`, `jvm_gc_pause_seconds`.
- `kafka_consumer_lag` (per topic-partition).

**Custom business metrics**:
- `daytrader_orders_placed_total{type="buy|sell"}` — order volume.
- `daytrader_quote_cache_hit_ratio` — Redis effectiveness.
- `daytrader_settlement_records_total{status="settled|failed"}` — settlement outcomes.
- `daytrader_erasure_requests_total`, `daytrader_erasure_completion_seconds` — GDPR SLA tracking.

**Alerts** (Alertmanager → PagerDuty):
- Order Service error rate > 0.1% for 2 minutes.
- Quote cache hit ratio < 90% for 5 minutes.
- Kafka consumer lag > 10,000 messages for 5 minutes (any service).
- Settlement file not generated by 20:15 UTC.
- GDPR erasure not completed within 25 days (early warning before 30-day SLA breach).

### 10.3 Logging

Structured JSON logging (Logback + `logstash-logback-encoder`). All log lines include:
- `service`, `version`, `region`.
- `trace_id`, `span_id` (from OTel context — enables trace-log correlation).
- `account_id` (for non-EU logs), `account_id_region` (EU logs exclude full account ID, use hashed form).

Log pipeline: Fluent Bit DaemonSet → Elasticsearch (non-EU) / EU-isolated Elasticsearch (EU). Kibana for search. EU logs never exit EU-West.

### 10.4 Resilience Patterns Summary

| Pattern | Implementation | Services |
|---------|---------------|---------|
| Circuit Breaker | Istio `DestinationRule` outlier detection | All |
| Retry with backoff | Istio `VirtualService` retry policy | All read services |
| Timeout | Istio `VirtualService` timeout | All |
| Bulkhead | Istio `ConnectionPool` limits | Order, Quote |
| Rate Limiting | Istio `EnvoyFilter` + Ratelimit service | Quote (public API) |
| Health Checks | Kubernetes liveness/readiness/startup probes | All |
| Pod Disruption Budget | `PodDisruptionBudget` minAvailable=1 | All |
| Horizontal Autoscaling | HPA on CPU + custom metrics | Quote, Order, Portfolio |

---

## 11. Implementation Sequencing (Phases)

### Phase 0: Foundation (Months 1–2)

**Goal**: Establish infrastructure without touching the monolith.

- [ ] Deploy 3 Kubernetes clusters (US-East, EU-West, APAC) with Istio installed.
- [ ] Configure Istio multi-cluster East-West gateways.
- [ ] Deploy Kafka clusters in each region; configure MirrorMaker 2 for `quote-events` topic.
- [ ] Deploy PostgreSQL clusters (per region) with HA (Patroni or CloudNativePG operator).
- [ ] Deploy Redis clusters (per region).
- [ ] Set up OpenTelemetry Collector, Jaeger, Prometheus, Grafana, Alertmanager.
- [ ] Configure Istio Ingress Gateway as the new front door; route 100% traffic to monolith initially.
- [ ] Establish CI/CD pipelines (GitHub Actions / Tekton) for microservice deployments.
- [ ] Set up Debezium CDC on monolith `tradedb` (read replica) — publish change events to Kafka.
- [ ] Deploy Settlement Adapter skeleton (health endpoint only; no live processing).

**Exit Criteria**: Monolith continues to serve 100% traffic through Istio Ingress. No user impact. Full observability stack live.

---

### Phase 1: Quote Service Extraction (Months 3–4)

**Goal**: Extract the highest-traffic, lowest-risk domain first (read-only, no PII risk, no transaction complexity).

**Why Quote first**: Quote retrieval is stateless, read-heavy, and has no GDPR implications. It is the safest service to extract and provides immediate scaling benefits.

- [ ] Implement Quote Service (Spring Boot / Quarkus, JAX-RS).
  - REST endpoints: `GET /quotes/{symbol}`, `GET /quotes`.
  - WebSocket endpoint: `WS /quotes/stream`.
  - Redis caching (L1 Caffeine + L2 Redis).
  - Kafka consumer for `quote-events` topic.
- [ ] Populate Quote Service `quote_db` via Debezium CDC from monolith `tradedb.quoteejb` table.
- [ ] Deploy Quote Service to all 3 regional clusters.
- [ ] Istio traffic split: 5% → Quote Service, 95% → Monolith (for `/quotes/*` paths).
- [ ] Monitor error rates and latency. Advance to 25%, 50%, 100% over 2 weeks.
- [ ] At 100%: disable monolith quote endpoints (return 302 to new service, then remove).
- [ ] Configure Market Simulation Service to publish to Kafka `quote-events` (replacing direct DB writes).
- [ ] Deploy Market Simulation Service (extracted from monolith).

**Exit Criteria**: Quote Service handles 100% of quote traffic with error rate < 0.01% and P99 < 50ms. Cross-region quote propagation validated at < 100ms.

---

### Phase 2: Account Service Extraction + GDPR Infrastructure (Months 5–7)

**Goal**: Extract account management with full GDPR compliance infrastructure.

- [ ] Implement Account Service.
  - REST: `POST /accounts`, `GET /accounts/{id}`, `PUT /accounts/{id}/profile`, `DELETE /accounts/{id}` (erasure).
  - EU routing logic (read `account_region` header set by Istio; route to EU-West pod for EU users).
  - Erasure Coordinator (Kafka event publisher for erasure cascade).
- [ ] Migrate account data from monolith `tradedb.accountejb` + `accountprofileejb` to Account Service DBs.
  - EU accounts → EU-West `account_db`.
  - Non-EU accounts → US-East `account_db` (replicated to APAC read replica).
  - Dual-write sync agent: Account Service events → monolith `tradedb` (for domains not yet migrated).
- [ ] Implement GDPR erasure cascade consumers in all existing microservices (Quote Service, Market Sim — anonymize any account references in logs).
- [ ] Deploy Erasure Status tracking (Kafka topic `eu-west.account-erasure-status`).
- [ ] Traffic shift: 5% → 25% → 50% → 100% for `/accounts/*` paths.
- [ ] Validate: EU user data confirmed to reside only in EU-West (data audit run).

**Exit Criteria**: Account Service at 100% traffic. GDPR erasure test: create EU test account, issue erasure, verify cascade completion within 24h across all services. Data residency audit passes.

---

### Phase 3: Order Service + Portfolio Service Extraction (Months 8–12)

**Goal**: Extract the transactionally complex core — order placement and portfolio management. This is the highest-risk phase due to financial data and multi-service consistency requirements.

- [ ] Implement Order Service.
  - Saga orchestrator for order placement: debit account → record order → update portfolio.
  - Outbox pattern for reliable Kafka event emission.
  - EU routing for EU orders.
  - Settlement integration: expose `GET /orders?status=completed&date={date}` for Settlement Adapter.
- [ ] Implement Portfolio Service.
  - Subscribe to `order-events` Kafka topic to update holdings.
  - REST: `GET /portfolios/{accountId}/holdings`.
- [ ] **Data migration** (highest complexity):
  - Debezium CDC: stream `orderejb` + `holdingejb` tables to service DBs.
  - Consistency validation: nightly diff jobs comparing monolith DB vs. service DBs before traffic shift.
- [ ] **Saga testing**: property-based tests covering all order state machine transitions. Load tests at 2× expected peak.
- [ ] Traffic shift order:
  1. Portfolio Service: 10% → 50% → 100% (`/portfolios/*`).
  2. Order Service: 5% → 10% → 25% → 50% → 100% (`/orders/*`) — slow ramp due to financial risk.
- [ ] GDPR erasure cascade: add Order Service and Portfolio Service consumers.
- [ ] Implement Notification Service (replaces `DTStreamer3MDB`).

**Exit Criteria**: Order Service at 100% traffic with P99 < 200ms order placement, error rate < 0.01%. Saga consistency verified: no orphaned orders or mismatched portfolio positions under 72-hour soak test. EU order data confirmed in EU-West only.

---

### Phase 4: Settlement Adapter + Admin Service Extraction (Months 13–15)

**Goal**: Complete the legacy COBOL integration and extract remaining monolith functions.

- [ ] Implement Settlement Adapter Service (full implementation per §7).
  - Fixed-width file generation from Order Service API.
  - SFTP upload/download to COBOL system.
  - Inbound confirmation parsing + Kafka event publishing.
  - Reconciliation reporting.
- [ ] Run Settlement Adapter in **shadow mode** for 30 days:
  - Generate settlement files in parallel with monolith's existing settlement process.
  - Compare files diff; alert on discrepancies.
  - Do NOT submit to COBOL system (monolith remains source of truth).
- [ ] After 30-day shadow validation: cut over Settlement Adapter as sole settlement process. Disable monolith settlement.
- [ ] Implement Admin Service (low-risk, limited traffic).
- [ ] Remove Admin endpoints from monolith.

**Exit Criteria**: Settlement Adapter successfully completes 30 consecutive settlement cycles with zero reconciliation discrepancies. Shadow mode diff shows 100% record-level match.

---

### Phase 5: Monolith Decommission (Months 16–18)

**Goal**: Retire the Liberty monolith. All traffic on microservices.

- [ ] Verify 100% traffic routing to microservices for all domains.
- [ ] Stop dual-write sync agent (no writes to monolith DB needed).
- [ ] Scale monolith to 0 pods (keep deployment YAML in git for emergency rollback).
- [ ] Final data audit: compare monolith DB (frozen snapshot) with microservice DBs. Document all discrepancies and confirm resolution.
- [ ] After 60-day observation period with monolith at 0 pods: decommission monolith deployment, archive `tradedb`, remove Debezium CDC connectors.
- [ ] Update Istio Ingress routing to remove fallback to monolith destination.
- [ ] Final GDPR audit: confirm all EU user data in EU-West only, no residual PII in decommissioned monolith backups (or confirm backups are encrypted and scheduled for deletion per retention policy).

**Exit Criteria**: 30 days of production traffic with zero monolith involvement. All acceptance tests passing against microservices only. GDPR audit report signed off.

---

### Post-Migration: Optimization (Months 19–24)

- [ ] Performance tuning: right-size pod resources based on 3 months of production HPA data.
- [ ] Explore replacing PostgreSQL with purpose-fit stores where beneficial (e.g., TimescaleDB for quote history, Cassandra for order event log at scale).
- [ ] Evaluate GraphQL federation layer for the web UI (replacing direct REST calls from JSP/Servlet front-end).
- [ ] Expand MirrorMaker 2 topics for additional cross-region analytics.
- [ ] Automated chaos engineering (Chaos Mesh) quarterly drills.

---

## 12. Risk Register and Mitigation

| ID | Risk | Likelihood | Impact | Mitigation |
|----|------|------------|--------|-----------|
| R1 | Data inconsistency during dual-write transition | Medium | High | Nightly reconciliation jobs; automated alerts on diff > 0; phased traffic shift with validation gates |
| R2 | COBOL system rejects new settlement file format | Low | Critical | 30-day shadow mode validation before cutover; file format explicitly documented and tested against COBOL spec |
| R3 | Kafka MirrorMaker 2 lag causes >100ms quote latency | Medium | Medium | Dedicated MirrorMaker 2 pods with priority scheduling; latency SLO alert at 80ms (before breaching 100ms) |
| R4 | EU data leaks to non-EU region during migration | Low | Critical | Data residency validation tests in CI pipeline; weekly automated data-location audits; Istio policy enforcement from Day 1 |
| R5 | GDPR erasure cascade fails for a service | Medium | High | Erasure status tracker with per-service completion confirmations; fallback manual erasure runbook; alerting at Day 20 (10 days before SLA) |
| R6 | Order Saga leaves inconsistent state under failure | Medium | Critical | Property-based testing of all saga failure paths; idempotency keys on all saga steps; compensation transactions for rollback |
| R7 | Monolith performance degrades during coexistence | Low | Medium | Monolith is read-offloaded as each service is extracted; Istio circuit breakers prevent cascade |
| R8 | Settlement Adapter SFTP connectivity failure | Medium | Medium | Retry with exponential backoff; fallback to manual file transfer runbook; PagerDuty alert if file not delivered by 20:30 |
| R9 | Istio upgrade breaks traffic routing mid-migration | Low | High | Pin Istio version per phase; test upgrades in staging; canary Istio control plane upgrades |
| R10 | Liberty EJB transaction semantics differ from Saga semantics | High | High | Thorough integration testing of all order paths before Phase 3 traffic shift; extended soak test (72h) at 25% before advancing |
| R11 | Key engineering staff turnover mid-migration | Medium | Medium | Architecture Decision Records (ADRs) for all major decisions; runbooks for each service; pair programming on critical components |

---

## 13. Success Criteria and Exit Conditions

### 13.1 Functional Correctness

- [ ] All DayTrader benchmark operations (buy, sell, quote, account management) function correctly against microservices.
- [ ] Order saga achieves ACID-equivalent guarantees: no lost orders, no phantom holdings, no double-debit under load.
- [ ] Settlement files match expected format 100% of the time (validated against COBOL spec).
- [ ] GDPR erasure cascade completes within 24 hours for 99% of requests, and within 30 days for 100%.

### 13.2 Performance

- [ ] Quote retrieval P99 < 50ms (intra-region, from Redis cache).
- [ ] Quote update propagation to all regional caches < 100ms (end-to-end).
- [ ] Order placement P99 < 200ms.
- [ ] Account creation/login P99 < 100ms.
- [ ] System sustains 10,000 concurrent users across all regions without degradation.

### 13.3 Resilience

- [ ] A single service failure does not cascade to other services (circuit breakers validated via chaos testing).
- [ ] Order Service failure: quote retrieval, account login, and portfolio views continue to function.
- [ ] Settlement Adapter failure: no impact on real-time trading operations.
- [ ] Recovery time after pod restart: < 30 seconds (readiness probe driven).

### 13.4 Compliance

- [ ] EU user PII confirmed to reside exclusively in EU-West cluster (automated weekly data residency audit).
- [ ] Right-to-erasure SLA: 100% of erasure requests fulfilled within 30-day GDPR deadline.
- [ ] Audit trail for all erasure requests retained for 7 years.
- [ ] OpenTelemetry traces available for 100% of order operations (sampled at 10% for high-volume quote operations).
- [ ] mTLS enforced for all service-to-service communication (Istio `PeerAuthentication` STRICT mode verified).

### 13.5 Operational

- [ ] Zero unplanned downtime during migration (all traffic continuously served).
- [ ] All services deployable independently without coordinating monolith deployment.
- [ ] Rollback of any single service to previous version within 5 minutes (via Istio weight revert + kubectl rollout undo).
- [ ] On-call runbook available for each service covering top-5 failure scenarios.

---

## Appendix A: Technology Choices Rationale

| Decision | Choice | Rationale |
|----------|--------|-----------|
| Service framework | Quarkus (preferred) or Spring Boot 3 | Quarkus: fast startup (<1s), low memory — critical for HPA scaling speed. Spring Boot acceptable if team familiarity dominates. |
| Message broker | Apache Kafka | Industry standard for high-throughput event streaming; MirrorMaker 2 for cross-region replication; well-supported on Kubernetes via Strimzi operator. |
| Service mesh | Istio | Required by constraint; provides traffic splitting (critical for strangler fig), mTLS, circuit breaking, distributed tracing integration. |
| Tracing | OpenTelemetry + Jaeger | OTel is the industry standard; Istio 1.20+ supports OTLP natively; Jaeger for storage and UI. |
| Database | PostgreSQL 16 | ACID compliance for financial data; CloudNativePG operator for Kubernetes-native HA; familiar to team. |
| Cache | Redis 7 Cluster | Sub-millisecond reads for quote data; native clustering for per-region HA; Lettuce client for reactive access. |
| CDC | Debezium | Battle-tested for PostgreSQL CDC; integrates with Kafka natively; required for monolith transition period. |
| Settlement integration | Custom adapter (Java/Quarkus) | No existing open-source tool matches the exact COBOL file format; custom implementation is straightforward and testable. |

---

## Appendix B: Team Structure Recommendation

Given the 18-24 month timeline, the following team structure is recommended:

- **Platform Team** (3–4 engineers): Kubernetes clusters, Istio, Kafka, CI/CD, observability. Own Phase 0 and support all phases.
- **Core Services Team** (4–5 engineers): Quote, Order, Portfolio, Account services. Own Phases 1–3.
- **Compliance & Data Team** (2–3 engineers): GDPR architecture, data migration, Debezium CDC, Settlement Adapter. Own Phase 2 (GDPR) and Phase 4 (Settlement).
- **Migration Coordinator** (1 engineer / architect): Strangler Fig traffic management, phase gate reviews, cross-team dependency management.
- **QA / Chaos Engineering** (2 engineers): Integration test suite, chaos experiments, soak tests, data reconciliation validation.

---

*Sources consulted: [IBM DayTrader Refactoring Tutorial](https://developer.ibm.com/tutorials/refactor-existing-monolithic-applications-to-microservices-one-bite-at-a-time-part-5/), [Strangler Fig on GKE with Istio](https://oneuptime.com/blog/post/2026-02-17-how-to-implement-the-strangler-fig-pattern-to-migrate-monoliths-to-microservices-on-gke/view), [AWS Strangler Fig Guidance](https://docs.aws.amazon.com/prescriptive-guidance/latest/modernization-decomposing-monoliths/strangler-fig.html), [Kafka Low Latency Streaming](https://www.kai-waehner.de/blog/2021/05/23/apache-kafka-cloud-native-telco-infrastructure-low-latency-data-streaming-5g-aws-wavelength/), [GDPR Right to Erasure Enforcement 2025](https://www.compliancepoint.com/privacy/gdpr-right-to-erasure-an-enforcement-priority-in-2025/), [GDPR Distributed Systems Architecture](https://developersvoice.com/blog/secure-coding/architecting-for-compliance/), [COBOL Mainframe to Microservice](https://dev.to/semperfitodd/from-mainframe-to-microservice-modernizing-cobol-data-processing-blf), [OpenTelemetry + Istio Integration](https://oneuptime.com/blog/post/2026-02-06-integrate-opentelemetry-istio-service-mesh/view), [Kubernetes Microservices Best Practices 2026](https://atmosly.com/blog/running-microservices-on-kubernetes-best-practices-2025)*
