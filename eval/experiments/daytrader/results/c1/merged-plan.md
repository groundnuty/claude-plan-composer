# Merged Plan

## Apache DayTrader 7 — Monolith-to-Microservices Migration Plan

**Version**: 1.0 (Merged)
**Date**: 2026-03-18
**Scope**: Full decomposition of the DayTrader 7 Java EE monolith into independently deployable microservices on Kubernetes + Istio, with zero-downtime migration, GDPR compliance, real-time market data streaming to three regional data centres, and a COBOL settlement adapter.

---

## Comparison Summary — How This Plan Was Synthesised

Four variants were generated and evaluated across five dimensions. The following synthesis decisions were made:

| Dimension | Primary Source | Rationale |
|-----------|---------------|-----------|
| Service Decomposition | Variant-1 | Most granular (8 services); explicit extracted-from mappings, API specs, scaling profiles, dependency graph |
| Data Strategy | Variant-3 + Variant-4 (complementary) | V4's explicit CQRS for Portfolio valuation; V3's per-region GDPR data layer integration |
| Risk Management | All four (complementary) | Each plan contributes unique risks; all combined |
| Deployment & Migration | Variant-4 | Pre-migration SLI baseline; explicit canary percentages + observation windows; rollback decision matrix |
| Implementation Sequencing | Variant-4 + Variant-1 | V4's week-by-week waves and Definition of Done; V1's SLO-based exit criteria |

**Key trade-offs acknowledged below where plans disagreed.**

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Current Architecture Analysis](#2-current-architecture-analysis)
3. [Target Architecture Overview](#3-target-architecture-overview)
4. [Service Decomposition](#4-service-decomposition)
5. [Data Strategy](#5-data-strategy)
6. [Real-Time Market Data Streaming](#6-real-time-market-data-streaming)
7. [GDPR Compliance Architecture](#7-gdpr-compliance-architecture)
8. [COBOL Settlement Adapter](#8-cobol-settlement-adapter)
9. [Kubernetes and Istio Deployment Architecture](#9-kubernetes-and-istio-deployment-architecture)
10. [Zero-Downtime Migration Strategy — Strangler Fig](#10-zero-downtime-migration-strategy--strangler-fig)
11. [Observability and Resilience](#11-observability-and-resilience)
12. [Risk Register and Mitigation](#12-risk-register-and-mitigation)
13. [Implementation Sequencing](#13-implementation-sequencing)
14. [Success Criteria and Exit Conditions](#14-success-criteria-and-exit-conditions)
15. [Open Questions and Decisions Needed](#15-open-questions-and-decisions-needed)
16. [Appendices](#16-appendices)

---

## 1. Executive Summary

Apache DayTrader 7 is a Java EE 7 benchmark application simulating an online stock trading platform. Its current architecture couples business logic (EJBs), persistence (JPA/JDBC), messaging (JMS/MDBs), and presentation (Servlets/JSPs) into a single deployable unit on OpenLiberty. This coupling prevents independent scaling of high-traffic paths (quote retrieval, order processing), creates single points of failure, and makes regulatory compliance (GDPR) structurally difficult.

This plan delivers a phased migration using the **Strangler Fig pattern** — incrementally extracting services while keeping the monolith live — targeting a **Kubernetes + Istio** deployment across three regional data centres (US-East, EU-West, APAC). The migration addresses five critical constraints:

1. Sub-100ms regional market data latency
2. GDPR EU data residency and right-to-erasure (Article 17)
3. A COBOL settlement system requiring daily fixed-width file exchange
4. Zero-downtime coexistence of old and new systems throughout migration
5. Full Istio service-mesh observability and fault isolation

**Estimated migration timeline**: 18–24 months in 6 waves (detailed weekly schedule in §13).
**Services extracted**: 8 microservices + 1 adapter service.
**Primary data pattern**: Database-per-service with CQRS for Portfolio valuation and Event Sourcing + Outbox for Orders.
**Migration data pattern**: Debezium CDC dual-write with 3-phase cutover (dual-write → read cutover → write cutover → cleanup).

---

## 2. Current Architecture Analysis

### 2.1 Maven Module Inventory

| Module | Role | Key Technologies | Approx LOC |
|--------|------|-----------------|------------|
| `daytrader-ee7-ejb` | Business logic, entity beans, trade operations | EJB 3.2, JPA 2.1, JMS, MDB | ~6,550 |
| `daytrader-ee7-web` | Servlets, JSPs, REST endpoints | Servlet 3.1, JAX-RS 2.0, JSF, WebSocket | ~4,200 |
| `daytrader-ee7-wlpcfg` | Server configuration | OpenLiberty `server.xml`, datasource config | ~300 |
| `daytrader-ee7` | Parent POM, build orchestration | Maven 3 | — |
| `sample.daytrader7` | Root aggregator | Maven reactor | — |

### 2.2 Business Domain Map

From analysis of EJB session beans and entity beans within `daytrader-ee7-ejb`:

| Domain | Primary EJBs / Entities | Traffic Profile |
|--------|------------------------|-----------------|
| **Account Management** | `AccountDataBean`, `AccountProfileDataBean`, `TradeSLSBBean` (account ops) | Low-medium, write-heavy |
| **Portfolio / Holdings** | `HoldingDataBean`, `TradeSLSBBean` (portfolio ops) | Medium, read-heavy |
| **Quote / Market Data** | `QuoteDataBean`, `TradeSLSBBean` (quote ops) | Very high, read-dominated |
| **Order Processing** | `OrderDataBean`, `TradeSLSBBean` (buy/sell), MDB `DTStreamer3MDB` | High, write-heavy, latency-sensitive |
| **Market Simulation** | `MarketSummarySingleton`, simulation beans | Periodic, compute-heavy |
| **Settlement** | End-of-day batch, COBOL file exchange | Low, batch, nightly |
| **Async Notifications** | `DTStreamer3MDB` notification logic | Event-driven, latency-tolerant |
| **Benchmarking / Admin** | `TradeAdminFacade`, `TradeBuildDB` | Very low, internal |

### 2.3 Primary Coupling Problems

- **Shared Database**: All domains write to a single relational schema (`tradedb`). Foreign keys cross domain boundaries (e.g., `Order → Account`, `Holding → Order`, `Holding → Quote`). Schema changes require coordinating deployment of the entire monolith.
- **Direct EJB Injection**: `@EJB` injection creates compile-time coupling between web tier and business tier. No service boundaries exist.
- **Synchronous JTA Transactions**: Transactions span multiple domains in a single XA transaction, making eventual consistency impossible without refactoring.
- **Co-located JMS**: Message-Driven Beans (`DTStreamer3MDB`) reside in the same deployment unit as synchronous EJBs. Queue failures affect the whole application.
- **Shared Liberty Instance**: All modules deploy to one `server.xml`-configured Liberty instance. Resource exhaustion in one domain starves all others.

---

## 3. Target Architecture Overview

### 3.1 Regional Deployment Topology

Three Kubernetes clusters, one per regional data centre, connected by an Istio multi-cluster mesh:

| Cluster | Region | GDPR Scope | Kafka Cluster |
|---------|--------|------------|---------------|
| `dt-us-east-1` | US-East | Non-EU user data; Settlement Adapter (COBOL system on-premises US) | `kafka-us-east` |
| `dt-eu-west-1` | EU-West | EU user data (GDPR primary); EU Kafka; EU databases | `kafka-eu-west` |
| `dt-apac-1` | APAC | APAC user data | `kafka-apac` |

Market data replication flows: Market Simulation Service → `kafka-us-east` → MirrorMaker 2 → `kafka-eu-west` and `kafka-apac`.

User PII (accounts, portfolios, orders) is region-pinned at both the Istio routing layer and the database layer and never replicated cross-region.

### 3.2 High-Level Service Map

```
                         ┌──────────────────────────────────────┐
                         │      API Gateway (Istio Ingress GW)  │
                         │  JWT validation, geo-routing,        │
                         │  rate limiting, path-based routing   │
                         └────────────┬─────────────────────────┘
                                      │
     ┌────────────┬───────────────────┼───────────────────┬──────────────┐
     │            │                   │                   │              │
 ┌───▼──────┐ ┌──▼──────┐ ┌─────────▼──────┐ ┌─────────▼──────┐ ┌────▼──────────┐
 │ Account  │ │  Quote  │ │    Order       │ │   Portfolio    │ │ Market Sim   │
 │ Service  │ │ Service │ │   Service      │ │   Service      │ │ Service      │
 └───┬──────┘ └──┬──────┘ └─────────┬──────┘ └─────────┬──────┘ └────┬──────────┘
     │           │                  │                   │              │
     │      ┌────┴────┐             │                   │              │
     │      │  Redis  │             │                   │              │
     │      │ Cluster │             │                   │              │
     │      └─────────┘             │                   │              │
     │                              │                   │              │
     └──────────────────────────────┼───────────────────┼──────────────┘
                                    │                   │
                         ┌──────────▼───────────────────▼──────────────┐
                         │         Apache Kafka (per-region cluster)   │
                         │         + MirrorMaker 2 (quote topics only) │
                         └──────────────────────────┬──────────────────┘
                                                    │
              ┌────────────────────────────┬─────────┴──────────────────┐
              │                            │                            │
       ┌──────▼──────┐             ┌───────▼──────┐            ┌───────▼──────┐
       │ Notification│             │  Settlement  │            │   Erasure    │
       │   Service   │             │   Adapter    │            │ Coordinator  │
       └─────────────┘             └──────────────┘            └──────────────┘
                                          │
                               ┌──────────▼──────────┐
                               │  COBOL Settlement   │
                               │  System (on-prem)   │
                               └─────────────────────┘
```

---

## 4. Service Decomposition

Eight microservices are extracted from the monolith, plus one adapter. Each service owns its domain data and exposes a well-defined API. The service catalog below includes explicit `extracted-from` mappings to ease implementation.

### 4.1 Account Service

**Responsibility**: User registration, authentication (JWT issuance), profile management, account balance, GDPR data subject requests (erasure trigger, export).

**Extracted from**: `AccountDataBean`, `AccountProfileDataBean`, `TradeSLSBBean` (account methods), `TradeServletAction` (account endpoints), login/logout servlet handlers.

**API surface**:
- `POST /accounts` — register
- `POST /accounts/{id}/login` — authenticate, return JWT
- `POST /accounts/{id}/logout`
- `GET /accounts/{id}` — profile
- `PUT /accounts/{id}/profile` — update profile
- `DELETE /accounts/{id}` — GDPR erasure trigger (see §7)
- `GET /accounts/{id}/erasure-status` — track erasure completion [Source: Variant-1]

**Events emitted**: `AccountCreated`, `AccountUpdated`, `AccountDeleted`, `BalanceChanged`, `ErasureRequested`

**Events consumed**: `OrderFilled` → debit/credit balance; `ErasureCompleted` (from all services) → finalize erasure

**Data store**: PostgreSQL `account_db` (per region; EU-West instance for EU users only — GDPR).

**Scaling**: Horizontal, 2–10 pods, HPA on CPU + RPS. P99 SLO: < 200ms.

**GDPR boundary**: EU accounts stored exclusively in `dt-eu-west-1`. A non-PII `account_region` flag is replicated to US-East/APAC to enable routing decisions without exposing PII.

---

### 4.2 Portfolio Service

**Responsibility**: Holdings management, position tracking, real-time portfolio valuation (CQRS read model).

**Extracted from**: `HoldingDataBean`, `TradeSLSBBean` (getHoldings, getPortfolio).

**API surface**:
- `GET /portfolios/{accountId}` — portfolio summary
- `GET /portfolios/{accountId}/holdings` — individual holdings
- `GET /portfolios/{accountId}/holdings/{holdingId}`
- `GET /portfolios/{accountId}/value` — real-time valuation (served from CQRS read model in Redis)
- `POST /portfolios/{accountId}/holdings` — internal (called by Order Service saga)
- `DELETE /portfolios/{accountId}/holdings/{holdingId}` — internal (called by Order Service saga)

**Events emitted**: `HoldingCreated`, `HoldingUpdated`, `HoldingClosed`, `ErasureCompleted` (response to erasure)

**Events consumed**: `OrderFilled` → create/update holding; `QuoteUpdated` → refresh CQRS read model valuation; `ErasureRequested` → anonymise holdings

**Data strategy — CQRS**:
- **Write side**: PostgreSQL `portfolio_db` holds raw holding quantities per symbol per account.
- **Read side**: Redis materialised view stores pre-computed portfolio value, updated on every `QuoteUpdated` Kafka event. `GET /portfolios/{accountId}/value` reads Redis directly — O(1), sub-millisecond.

**Trade-off — CQRS vs simple join**: CQRS eliminates cross-service joins for portfolio valuation but introduces a read-model synchronisation lag (typically < 2 seconds, bounded by Kafka consumer latency). For users, this means displayed portfolio value may be up to 2 seconds stale. This is acceptable for a trading simulation system; a high-frequency trading system would require a different approach.

**Scaling**: Horizontal, 2–10 pods. P99 SLO: < 100ms.

---

### 4.3 Quote Service

**Responsibility**: Stock quote retrieval, price history, real-time quote streaming via WebSocket/SSE.

**Extracted from**: `QuoteDataBean`, `TradeSLSBBean` (getQuote, getQuotes), WebSocket push logic, market data ingestion.

**API surface**:
- `GET /quotes/{symbol}` — single quote (REST)
- `GET /quotes?symbols=...` — batch quote lookup
- `GET /quotes/{symbol}/history` — historical price data
- `WS /quotes/stream?symbols=...` — WebSocket real-time push
- `GET /quotes/stream?symbols=...` — SSE fallback for constrained environments

**Events emitted**: `QuoteUpdated` (sourced from Kafka consumer — Quote Service is a relay, not a primary writer)

**Events consumed**: `MarketTickGenerated` (from Market Simulation Service) → update Redis cache + write to PostgreSQL

**Data store**:
- **L1 Cache**: In-process Caffeine cache (JVM heap), TTL 500ms. Absorbs burst reads without Redis round-trip.
- **L2 Cache**: Redis Cluster per region, TTL 2 seconds. Populated by Kafka consumer thread.
- **L3 (persistent)**: PostgreSQL `quote_db` for historical data and cache miss on non-active symbols. TimescaleDB hypertable extension recommended for time-series queries. [Source: Variant-4]

**Scaling**: Aggressive horizontal scaling, 4–50 pods, HPA on CPU + RPS. Stateless (Redis holds state). CDN-cacheable for non-streaming REST endpoints. P99 SLO: < 50ms (cached).

---

### 4.4 Order Service

**Responsibility**: Buy/sell order placement, order state machine (open → processing → completed/cancelled), order history. Acts as **Saga Orchestrator** for the buy/sell flow.

**Extracted from**: `OrderDataBean`, `TradeSLSBBean` (buy, sell, queueOrder, completeOrder), `DTStreamer3MDB`.

**API surface**:
- `POST /orders` — place buy/sell order
- `GET /orders/{id}` — order status
- `GET /orders?accountId=...` — order history
- `PUT /orders/{id}/cancel`

**Events emitted**: `OrderPlaced`, `OrderFilled`, `OrderCancelled`, `OrderFailed`, `SettlementEligible`

**Events consumed**: `QuoteUpdated` → trigger market-order fills; `AccountClosed` → cancel pending orders; `ErasureRequested` → cryptographic shredding of user PII in order records

**Data strategy — Event Sourcing + CQRS**:
- **Write side**: Append-only `order_events` log in PostgreSQL. Each state transition appended as an immutable event.
- **Read side**: Projections build current order view; served from read replica.
- **Outbox pattern**: Every DB transaction atomically writes to an `outbox` table; Debezium publishes to Kafka. Eliminates dual-write race conditions.

**Saga — Choreography-based buy/sell flow**:
```
Order Service emits: OrderPlaced
  Account Service consumes → FundsReserved / InsufficientFunds
  Quote Service consumes → PriceValidated / PriceRejected
Order Service (receives both acks) emits: OrderFilling
  Portfolio Service consumes → HoldingUpdated / HoldingUpdateFailed
Order Service (receives ack) emits: OrderFilled
  Account Service updates balance, Portfolio Service finalises holding
  Settlement Adapter stages for nightly batch
```

**Compensating transactions** (on failure at any step):
- `InsufficientFunds` → `OrderCancelled`
- `PriceRejected` → `OrderCancelled`, release any reservation
- `HoldingUpdateFailed` → `FundsReleased` + `OrderFailed`
- Timeout (no response within 30s) → `OrderTimedOut`, saga rolls back

**Trade-off — choreography vs orchestration saga**: Choreography (used here) reduces coupling between Order Service and other services, as no service needs to know Order Service's internal state machine. The trade-off is more complex distributed debugging — saga traces must be assembled from events across multiple topics. This is mitigated by a dedicated `saga_id` attribute on all saga events, surfaced in distributed traces.

**Scaling**: Horizontal, 3–20 pods, HPA on queue depth. P99 SLO: < 500ms for order placement end-to-end.

**GDPR**: EU orders stored in EU-West `order_db`. Cryptographic shredding on erasure (§7.2).

---

### 4.5 Market Simulation Service

**Responsibility**: Synthetic quote fluctuation and volume generation for benchmarking and load testing.

**Extracted from**: `MarketSummarySingleton`, `TradeAdminFacade` (simulation methods).

**API surface** (admin-only, Istio `AuthorizationPolicy` restricts to admin namespace):
- `POST /simulation/start`
- `POST /simulation/stop`
- `GET /simulation/status`
- `PUT /simulation/config` — adjust volatility parameters

**Events emitted**: `MarketTickGenerated` to `market-data` Kafka topic at configurable frequency (default: every 200ms per symbol).

**Data store**: None persistent; ephemeral state only.

**Scaling**: 1–5 pods per region; intentionally throttled (controlled load generation). Not production-critical; can tolerate brief restarts.

---

### 4.6 Notification Service

**Responsibility**: Asynchronous notifications — order confirmations, account alerts, settlement status updates. Provides fault isolation for async notification delivery from synchronous trading operations.

**Trade-off — separate service vs. embedded logic**: Extracting notifications as an independent service means notification failures (e.g., email provider outage) cannot affect order processing or quote retrieval. The trade-off is an additional deployment unit and operational surface. Given that the original `DTStreamer3MDB` failure caused monolith-wide impact, the isolation benefit is justified. [Source: Variant-1]

**Extracted from**: Notification logic in `DTStreamer3MDB`.

**API surface**: Internal-only; no public endpoints.

**Events consumed**: `OrderFilled`, `OrderCancelled`, `SettlementConfirmed`, `SettlementFailed`, `ErasureCompleted`.

**Data store**: None (stateless consumer + push to email/webhook).

**Scaling**: 1–5 pods, HPA on Kafka consumer lag.

---

### 4.7 Admin / Benchmarking Service

**Responsibility**: Database population for benchmarking (`TradeBuildDB`), system administration, metrics export for benchmark harness.

**Extracted from**: `TradeAdminFacade`, `TradeBuildDB`, servlet endpoints under `/admin`.

**API surface** (internal/admin network only):
- `POST /admin/populate` — seed benchmark data
- `GET /admin/status`
- `POST /admin/reset`

**Data store**: None owned; orchestrates calls to other services' admin APIs.

**Scaling**: Single pod; not production-critical. Can be disabled in production via feature flag.

---

### 4.8 Settlement Adapter Service

**Responsibility**: Bridges the COBOL settlement system. Collects end-of-day completed orders, generates fixed-width settlement files, delivers to the COBOL system via SFTP, and ingests settlement confirmation files.

**Full specification**: §8.

---

### 4.9 Erasure Coordinator Service

**Responsibility**: Stateful orchestration of GDPR erasure requests across all services. Tracks per-service erasure completion, enforces SLAs, and generates compliance receipts.

**Note**: Some variants embedded erasure coordination within Account Service. This plan extracts it as an independent lightweight service to keep Account Service focused on identity operations and to allow erasure logic to evolve independently (e.g., adding new services to the erasure fan-out without modifying Account Service). [Source: Variant-3]

**Full specification**: §7.2.

---

### 4.10 Service Dependency Graph

```
Account Service ──────────────────────────────────────────────────────┐
  (account validation, JWT)                                           │
      │                                                               │ (GDPR cascade)
      ▼                                                               │
Order Service ──► Kafka (order-events) ──► Portfolio Service          │
      │                               │                              │
      │                               └──► Notification Service      │
      │                               │                              │
      │                               └──► Settlement Adapter ───────┘
      │                               │
      │                               └──► Erasure Coordinator (ErasureRequested)
      │
Quote Service ◄──── Kafka (market-data) ◄──── Market Simulation Service
      │
      └──► Redis Cluster (regional) ──► WebSocket / SSE clients
```

**Synchronous REST** (latency-sensitive, in-band):
- Order Service → Account Service (fund reservation check at order placement)
- Order Service → Quote Service (fill price snapshot at order placement)

**Asynchronous Kafka** (all other cross-service communication):
- All saga steps, portfolio updates, notifications, settlement, erasure

---

## 5. Data Strategy

### 5.1 Database-per-Service

Each service owns its schema exclusively. No cross-service DB joins. Cross-domain data access is API-only (synchronous REST for in-band queries) or event-driven (async Kafka for all state propagation).

| Service | Database | Engine | Region Strategy |
|---------|----------|--------|-----------------|
| Account | `account_db` | PostgreSQL 16 | Per-region; EU-West for EU users (GDPR isolated) |
| Portfolio | `portfolio_db` (write) + Redis (read model) | PostgreSQL 16 + Redis 7 | Per-region; EU-West for EU users |
| Quote | `quote_db` + Redis | TimescaleDB (hypertable) + Redis 7 Cluster | Redis per region; PostgreSQL replicated |
| Order | `order_db` (event log) | PostgreSQL 16 | EU-West for EU orders; US-East + APAC for others |
| Settlement | `settlement_db` | PostgreSQL 16 | US-East only (COBOL system on-premises US) |
| Erasure Coordinator | `erasure_audit_db` | PostgreSQL 16 (append-only schema) | EU-West for EU erasures; US-East for non-EU |
| Market Sim | — | — | — |
| Notification | — | — | — |
| Admin | — | — | — |

### 5.2 Event Bus: Apache Kafka

**Technology**: Apache Kafka 3.x (Strimzi operator for Kubernetes-native deployment, or AWS MSK / Confluent Cloud for managed option — see §15 Open Questions).

**Event schema governance**: Apache Avro with a Schema Registry (Confluent Schema Registry or Apicurio). Schemas are versioned; backward compatibility enforced in CI. Breaking schema changes require a new topic version. [Source: Variant-4]

**Topic inventory**:

| Topic | Producers | Consumers | Retention | Partitions |
|-------|-----------|-----------|-----------|------------|
| `market-data` | Market Simulation | Quote Service (all regions) | 24h | 12 (per symbol group) |
| `account-events` | Account Service | Erasure Coordinator, Order Service | 30d | 6 |
| `order-events` | Order Service | Portfolio Service, Notification Service, Settlement Adapter | 90d | 12 |
| `portfolio-events` | Portfolio Service | (analytics) | 30d | 6 |
| `gdpr-erasure-requests` | Account Service | Erasure Coordinator | 7d | 3 |
| `gdpr-erasure-confirmations` | All services | Erasure Coordinator | 7d | 3 |
| `settlement-eligible-orders` | Order Service | Settlement Adapter | 24h | 3 |
| `settlement-results` | Settlement Adapter | Order Service, Notification Service | 24h | 3 |
| `saga-commands` | Order Service (orchestrator) | Account Service, Portfolio Service | 24h | 12 |
| `saga-replies` | Account Service, Portfolio Service | Order Service | 24h | 12 |

**Cross-region replication**: Kafka MirrorMaker 2 (KM2). Only `market-data` and non-PII topics replicate to all regions. EU user event topics (`account-events` for EU users, `order-events` for EU orders) are NOT replicated outside EU-West.

**Partitioning**:
- Account, order, portfolio topics: partitioned by `accountId` — guarantees ordering per account.
- Quote topic: partitioned by symbol — guarantees ordering per instrument.

### 5.3 Data Migration from Shared Schema — Three-Phase Cutover

The monolith's single `tradedb` schema is carved up incrementally per service extraction. Each service follows the same three-phase pattern:

**Phase A — Dual-Write (Strangler begins)**:
1. New service database provisioned alongside monolith DB.
2. Debezium CDC connector reads monolith `tradedb` WAL → publishes change events to Kafka.
3. New service consumes CDC events and writes its own DB (shadow population).
4. Automated parity test (reconciliation job) runs continuously; alert on any divergence > 0.01%.
5. Shadow table approach: optionally add shadow tables to monolith DB as intermediate step for gradual domain extraction. [Source: Variant-3]

**Phase B — Traffic Cutover**:
1. Istio VirtualService shifts read traffic to new service (5% → 25% → 50% → 100%, with 48h observation at each increment).
2. New service becomes the write authority; monolith code modified to call new service API for writes in the extracted domain (feature flag controls this).
3. Dual-write sync continues until 100% write traffic is confirmed on new service for ≥ 72 hours.

**Phase C — Cleanup**:
1. Dual-write disabled; monolith tables for that domain set to read-only.
2. After 30-day stability window: tables dropped from shared schema.

**Tooling**:
- Debezium CDC connectors on monolith `tradedb` read replica (non-invasive).
- Flyway for schema migrations in each service's DB.
- Nightly reconciliation jobs validate row-level consistency between monolith DB and service DBs during Phase A/B.

### 5.4 Outbox Pattern (Transactional Event Publishing)

To guarantee atomicity between database writes and Kafka events, all stateful services use the Outbox pattern:

```
Service (within a single DB transaction):
  BEGIN TRANSACTION
    INSERT INTO domain_table (...)
    INSERT INTO outbox_table (event_type, payload, created_at)
  COMMIT

Debezium CDC connector:
  Reads PostgreSQL WAL for outbox_table changes
  Publishes to Kafka topic
  Marks outbox record as published (or deletes)
```

This eliminates the dual-write race condition inherent in writing to DB and then publishing to Kafka as separate operations.

### 5.5 Idempotency Keys

All order and account mutation APIs accept an `Idempotency-Key` header. Services store processed keys for 24 hours to safely retry failed requests without duplicating effects. [Source: Variant-1]

### 5.6 Read-Your-Writes Consistency

For user-facing portfolio and account views during the transition period, Istio session affinity (consistent hash by `accountId`) ensures post-write reads go to the same service replica, avoiding stale reads during replication lag.

---

## 6. Real-Time Market Data Streaming

### 6.1 Requirements

- Quote updates must reach all 3 regional data centres within **< 100ms end-to-end**.
- At-least-once delivery; duplicate filtering on consumer side by sequence number per symbol.
- Consumers: Quote Service Redis caches (all regions), Portfolio Service CQRS read model, WebSocket clients.

### 6.2 Architecture

```
Market Simulation Service (US-East)
           │ produces: MarketTickGenerated
           ▼
   Kafka Cluster (US-East) ──── MirrorMaker 2 ────► Kafka Cluster (EU-West)
   [market-data topic]                          │──► Kafka Cluster (APAC)
           │
           ▼
   Quote Service (US-East)           Quote Service (EU-West)     Quote Service (APAC)
   Updates Redis L2 (US-East)        Updates Redis L2 (EU-West)  Updates Redis L2 (APAC)
           │                                  │                          │
           ▼                                  ▼                          ▼
   WebSocket clients (US-East)     WebSocket clients (EU)      WebSocket clients (APAC)
```

### 6.3 Latency Budget

| Hop | Budget | Notes |
|-----|--------|-------|
| Market Sim → Kafka broker (same AZ) | 2–5 ms | Tuned: `linger.ms=1`, `batch.size=16384` |
| Kafka → MirrorMaker 2 consumer | 3–10 ms | `min.poll.interval=100ms` |
| MirrorMaker 2 → remote Kafka broker | 15–40 ms | Cross-continental fiber; US→EU ~35ms, US→APAC ~40ms |
| Remote Kafka → Quote Service consumer | 2–5 ms | Same cluster |
| Quote Service → Redis L2 write | 1–3 ms | Redis in same AZ |
| Redis → WebSocket push to client | 1–5 ms | SSE/WS keepalive |
| **Total (intra-region)** | **~10–20 ms** | Well within 100ms budget |
| **Total (cross-region worst case)** | **~65–75 ms** | Within 100ms budget with margin |

Monitoring: OpenTelemetry spans injected at Kafka produce (Market Sim) and at WebSocket push (Quote Service), enabling P99 end-to-end delivery measurement. Alert threshold: P99 > 80ms (early warning before 100ms SLO breach). [Source: Variant-3]

### 6.4 Kafka Configuration for Low Latency

```yaml
# Producer tuning (Market Simulation Service)
linger.ms: 1
batch.size: 16384
compression.type: lz4
acks: 1   # leader ack only — at-least-once acceptable for market data

# Consumer tuning (Quote Service)
fetch.min.bytes: 1
fetch.max.wait.ms: 5
max.poll.records: 100

# MirrorMaker 2
refresh.topics.interval.seconds: 5
sync.topic.configs.enabled: true
replication.policy.class: org.apache.kafka.connect.mirror.IdentityReplicationPolicy
```

### 6.5 Quote Service Caching Strategy

- **L1**: In-process Caffeine cache (JVM heap), TTL 500ms. Absorbs burst reads without Redis round-trip.
- **L2**: Redis 7 Cluster per region. TTL 2 seconds. Populated by Kafka consumer thread.
- **L3 (cold)**: TimescaleDB `quote_db`. Consulted only for historical data or cache miss on non-active symbols.

Stale reads are acceptable up to 2 seconds for polling clients. Streaming WebSocket clients receive Kafka-driven push with ~10–75ms latency depending on region.

### 6.6 WebSocket Fan-Out and Fallback

- Primary: WebSocket `WS /quotes/stream?symbols=...`
- Fallback 1: SSE `GET /quotes/stream?symbols=...` for environments where WebSocket is blocked
- Fallback 2: HTTP polling on degraded path

Istio session persistence pins WebSocket clients to a Quote Service pod (consistent hash by client IP). Backpressure: slow clients receive SSE with coalesced updates. [Source: Variant-2]

---

## 7. GDPR Compliance Architecture

### 7.1 EU Data Residency

**Principle**: Data pertaining to EU-resident users is stored exclusively in the EU-West Kubernetes cluster. No EU PII crosses to US-East or APAC data stores.

**Implementation**:

1. **Registration geo-detection**: API Gateway extracts client region from HTTP headers (`CF-IPCountry` or equivalent) at account creation. EU-detected users are routed to EU-West cluster.
2. **JWT region claim**: Account Service sets `"data_region": "EU"` in the signed JWT at registration. All downstream services honour this claim when routing writes.
3. **Istio routing enforcement**: `VirtualService` routes requests with `X-User-Region: EU` header to EU-West service pods. The `account_region` flag (non-PII) is replicated to US-East/APAC to enable routing decisions without exposing PII.
4. **Kafka isolation**: EU user events (`account-events`, `order-events` for EU accounts) are produced to EU-West Kafka topics only. MirrorMaker 2 does **not** replicate EU user event topics to US-East or APAC.
5. **Quote data**: Non-PII (market data); cross-region replication permitted and required for the < 100ms latency requirement.
6. **Logging/Tracing**: OpenTelemetry collectors in EU-West export to an EU-West-only Jaeger/Tempo instance. Trace data containing EU user identifiers does not leave EU-West.

**Continuous audit**: Daily automated job queries all service databases for EU-flagged accounts appearing in non-EU clusters. Alert on any violation (P1 — see §11 alerting). [Source: Variant-2]

### 7.2 Right to Erasure (GDPR Article 17)

#### 7.2.1 Erasure Coordinator Service

An independent stateful Erasure Coordinator service (lightweight, one instance per region) orchestrates cross-service erasure:

```
Client: DELETE /accounts/{id}
      │
      ▼
Account Service (EU-West):
  1. Verify identity (re-authentication required for erasure)
  2. Check erasure eligibility (no open positions or legal hold)
  3. Persist ErasureRequest{requestId, userId, timestamp, status=PENDING}
  4. Publish ErasureRequested event → Kafka (eu-west.gdpr-erasure-requests topic)
  5. Return 202 Accepted with erasureRequestId
  6. Expose GET /accounts/{id}/erasure-status → tracks completion %
      │
      ▼
Kafka: gdpr-erasure-requests topic
      │
      ├──► Order Service: cryptographic shredding of user PII in order records
      │                   → publishes ErasureCompleted{service: "order"}
      ├──► Portfolio Service: anonymise accountId in holdings (SHA-256 tombstone)
      │                       → publishes ErasureCompleted{service: "portfolio"}
      ├──► Notification Service: purge notification preferences
      │                          → publishes ErasureCompleted
      └──► Settlement Adapter: flag settled records (PII anonymised; financial
                               records retained under GDPR Article 17(3)(b) exception)
                               → publishes ErasureCompleted
      │
      ▼
Erasure Coordinator:
  Subscribes to gdpr-erasure-confirmations topic
  Tracks which services have confirmed
  On all-confirmed: Account Service performs final account deletion
  Generates GDPR compliance receipt (signed JSON, retained in erasure_audit_db)
  SLA monitoring: alert at Day 20 (early warning before Day 30 GDPR deadline)
  Timeout: 72h per service; page on-call if service fails to confirm
```

#### 7.2.2 Cryptographic Shredding for Immutable Event Logs

Kafka topics and TimescaleDB hypertables contain PII in immutable historical records that cannot be physically deleted without violating event log integrity. Strategy: **crypto-shredding**. [Source: Variant-4]

- Each EU user's PII fields are encrypted with a unique per-user key stored in a **Key Management Service** (HashiCorp Vault or AWS KMS, EU-resident instance for EU users).
- On erasure: delete the user's encryption key → historical records containing that user's PII become cryptographically unreadable (functionally erased without physical deletion).
- Key management configuration: key TTL = account lifetime + 30 days post-deletion.

**Trade-off — crypto-shredding vs physical deletion**: Crypto-shredding preserves event log integrity and audit trail continuity but requires KMS infrastructure and introduces encryption overhead on write paths. Physical deletion is simpler but breaks event-sourced audit logs. For a financial system with 7-year regulatory retention, crypto-shredding is the correct choice.

#### 7.2.3 Anonymisation Strategy for Non-Event-Log Data

For relational data in service databases (holdings, order references):
- PII fields (`name`, `email`, `address`) → `SHA-256(userId + erasureSalt)` (one-way hash, irreversible).
- `accountId` references in order/portfolio tables → same hash tombstone (maintains referential integrity for audit without identifying the subject).
- Financial transaction records retained in anonymised form for 7 years (financial regulation compliance, GDPR Article 17(3)(b) exception).

#### 7.2.4 Erasure Audit Log

The `erasure_audit_db` (append-only PostgreSQL schema with no DELETE privilege):
- Stores: `erasure_request_id`, `account_id_hash` (SHA-256, non-reversible), `timestamp`, `services_confirmed[]`, `completion_timestamp`, `exceptions[]`.
- Retained for 6 years (legal evidence of compliance).
- The erasure audit log itself contains no raw PII.

#### 7.2.5 Backup Erasure

- Backup rotation policy: 90-day maximum retention.
- Backup images containing deleted user data are tagged with erasure flags; at restoration time, the Erasure Coordinator replays erasure commands before the restored instance serves traffic. [Source: Variant-1]

**SLA**: Full erasure completion across all services within 30 days (GDPR Article 12 deadline). Internal target: < 24 hours for automated erasure. Alert at Day 20 for any incomplete request.

### 7.3 Data Classification

| Data Type | Classification | Retention | Cross-Region Allowed |
|-----------|---------------|-----------|---------------------|
| Account PII (name, email, address) | PII / EU-restricted | Account lifetime + 30 days post-erasure | No (EU users: EU-West only) |
| Order records (amount, symbol, timestamp) | Financial / EU-restricted | 7 years (financial regulation) | No (EU users: EU-West only) |
| Quote / market data | Public | 5 years (history) | Yes |
| Anonymised analytics | Aggregate / non-PII | Indefinite | Yes |
| Trace / log data containing user IDs | PII | 30 days | No (EU users: EU-West only) |
| Settlement files (pseudonymised) | Financial / pseudonymised | 7 years | No (EU pseudonymised IDs stay EU-West) |

### 7.4 COBOL Settlement Records and GDPR

Settlement files contain account references. For EU accounts:
- Settlement files for EU accounts are generated by the EU-West Settlement Adapter instance.
- Account identifiers in settlement files are pseudonymised (UUID mapping table held exclusively in EU-West).
- The COBOL system processes combined files but never receives EU user raw PII — only the pseudonymised account reference.
- Financial record-keeping laws require 7-year retention; GDPR Article 17(3)(b) exception applies. Legal counsel must confirm this interpretation for the specific jurisdiction (see §15 Open Questions).

---

## 8. COBOL Settlement Adapter

### 8.1 Overview

The legacy COBOL settlement system processes end-of-day trade settlement via fixed-width flat files exchanged over SFTP. It cannot be replaced or modified during the migration. The Settlement Adapter Service bridges the microservice ecosystem and the COBOL system.

### 8.2 Architecture

```
Kubernetes CronJob (21:45 UTC daily)
      │
      ▼
Settlement Adapter Service
      │
      ├── 1. Consume completed orders: Kafka topic settlement-eligible-orders
      │      (EU orders: from EU-West Kafka; US/APAC: from US-East Kafka)
      │
      ├── 2. Buffer in staging table (settlement_db) for idempotency
      │
      ├── 3. Generate fixed-width file (see §8.3)
      │      File: TRADE_SETTLE_{YYYYMMDD}.dat
      │      Apply pseudonymisation mapping for EU account IDs
      │
      ├── 4. Validate: SHA-256 checksum written alongside file (*.dat.sha256)
      │
      ├── 5. SFTP upload to legacy system mount point
      │      (/mnt/cobol-sftp/outbound/ or managed SFTP endpoint — see §15)
      │
      ├── 6. Persist settlement run record (run_id, date, record_count, checksum)
      │
      ├── 7. Poll for inbound confirmation file:
      │      File: SETTLE_CONFIRM_{YYYYMMDD}.dat
      │      Poll every 5 minutes; timeout 4 hours (22:00–02:00 window)
      │
      ├── 8. Parse confirmation file (see §8.4)
      │
      └── 9. Publish results:
             SettlementConfirmed / SettlementFailed events → Kafka
             Order Service updates order.settlement_status
             Reconciliation report written to object storage
             Notification Service sends alerts on failures
```

### 8.3 Fixed-Width File Format

The adapter maintains a **Format Registry** — YAML-defined field specifications that are version-controlled and tested against COBOL system sample files in CI. This allows format evolution without code changes. [Source: Variant-3]

**Outbound file** (`TRADE_SETTLE_YYYYMMDD.dat`), 256 bytes per record:

```yaml
# Format Registry — outbound_record_v1.yaml
outbound_record:
  total_record_length: 256
  fields:
    - field: account_id        positions: "001-012"  width: 12  type: numeric   align: right  pad: "0"
    - field: symbol            positions: "013-018"  width: 6   type: alpha     align: left   pad: " "
    - field: order_id          positions: "019-028"  width: 10  type: numeric   align: right  pad: "0"
    - field: trade_date        positions: "029-038"  width: 10  type: date      format: YYYYMMDD  pad: " "
    - field: settlement_date   positions: "039-048"  width: 10  type: date      format: YYYYMMDD  pad: " "
    - field: quantity          positions: "049-058"  width: 10  type: numeric   align: right  pad: "0"
    - field: price             positions: "059-072"  width: 14  type: decimal   implied_decimal: 4
    - field: total_amount      positions: "073-086"  width: 14  type: decimal   implied_decimal: 4
    - field: buy_sell_flag     positions: "087-087"  width: 1   type: alpha     values: [B, S]
    - field: reserved          positions: "088-256"  width: 169 type: spaces
```

**Inbound confirmation file** (`SETTLE_CONFIRM_YYYYMMDD.dat`), 128 bytes per record:

```yaml
# Format Registry — inbound_record_v1.yaml
inbound_record:
  total_record_length: 128
  fields:
    - field: order_id             positions: "001-010"  width: 10  type: numeric
    - field: status_code          positions: "011-011"  width: 1   type: alpha   values: [S, F, P]
    - field: settlement_reference positions: "012-061"  width: 50  type: alpha
    - field: reason_code_pad      positions: "062-128"  width: 67  type: alpha
```

Status codes: `S` = Settled, `F` = Failed, `P` = Pending.

### 8.4 File Transfer Security

- SFTP with certificate-based authentication (no passwords). [Source: Variant-2]
- Files are SHA-256 checksummed; checksum written as `TRADE_SETTLE_YYYYMMDD.dat.sha256`. COBOL system verifies before processing; adapter verifies inbound confirmation.
- Connection to SFTP endpoint secured via a Kubernetes Secret containing the private key.

### 8.5 Error Handling and Reconciliation

- **File generation failure**: Retry up to 3 times with 5-minute backoff. PagerDuty P1 alert if file not delivered by 21:55 UTC.
- **SFTP connectivity failure**: Exponential backoff; manual fallback runbook available (direct file copy).
- **Partial settlement (F status)**: Alert published via Notification Service to PagerDuty. Manual investigation workflow triggered.
- **Missing confirmation file**: Poll for result file every 5 minutes; P1 alert if not available by 06:30 UTC (after overnight COBOL processing).
- **Replay**: Settlement runs are idempotent. If a run fails before SFTP upload, it can be re-run with the same `run_id` (COBOL system deduplicates by date + order_id).
- **Reconciliation**: Nightly job compares settled counts in Order Service vs. settlement_db. Discrepancies > 0 trigger P1 alert.

---

## 9. Kubernetes and Istio Deployment Architecture

### 9.1 Cluster Topology

Three Kubernetes clusters, one per regional data centre:

| Cluster | Region | Notes |
|---------|--------|-------|
| `dt-us-east-1` | US-East | Primary trading hub, non-EU users, Settlement Adapter |
| `dt-eu-west-1` | EU-West | EU users (GDPR), EU Kafka, EU databases |
| `dt-apac-1` | APAC | APAC users |

**Multi-cluster federation**: Istio multi-cluster mesh (primary-remote model) with `dt-us-east-1` as primary control plane. East-West gateway for cross-cluster service discovery. Only non-PII services (Quote, Market Sim, Admin) are exposed cross-cluster.

### 9.2 Namespace Layout (per cluster)

```
daytrader-prod/
  account-service       (EU-West: account-svc-eu)
  portfolio-service
  quote-service
  order-service
  market-sim-service
  notification-service
  erasure-coordinator   (EU-West: erasure-coord-eu)
  settlement-adapter    (US-East only)
  admin-service

daytrader-infra/
  kafka                 (Strimzi Kafka cluster or managed MSK)
  kafka-connect         (Debezium CDC + MirrorMaker 2)
  redis-cluster

daytrader-legacy/       (during migration only)
  daytrader-monolith

daytrader-observability/
  otel-collector
  jaeger / tempo
  prometheus + grafana
  alertmanager
  loki + fluent-bit
```

### 9.3 Service Mesh Configuration

**mTLS**: Enforced cluster-wide via Istio `PeerAuthentication` (mode: STRICT). All service-to-service communication is encrypted and mutually authenticated.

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
      minHealthPercent: 30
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

**Rate Limiting** (Istio EnvoyFilter):
- Quote Service public API: 10,000 req/s per region
- Order Service: 1,000 req/s per region (prevents runaway load tests)
- Account Service: 500 req/s per region

**Locality-aware load balancing**: Istio configured to prefer in-region pods, ensuring EU clients receive quotes from EU-West, maintaining the 100ms latency budget.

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
  periodSeconds: 10
```

`/health/ready` checks: DB connection pool health, Kafka consumer group assignment, and Redis ping before declaring readiness.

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

### 9.6 Resource Sizing (Initial; tune from production HPA data)

| Service | Replicas (prod) | CPU Request | CPU Limit | Memory Request | Memory Limit | HPA Max |
|---------|-----------------|-------------|-----------|----------------|--------------|---------|
| Account | 2–3 | 100m | 500m | 256Mi | 512Mi | 10 |
| Portfolio | 2–3 | 100m | 500m | 256Mi | 512Mi | 10 |
| Quote | 4–5 | 200m | 1000m | 512Mi | 1Gi | 50 |
| Order | 3–4 | 200m | 1000m | 512Mi | 1Gi | 20 |
| Market Sim | 1–2 | 200m | 2000m | 512Mi | 2Gi | 5 |
| Notification | 1–2 | 50m | 200m | 128Mi | 256Mi | 5 |
| Erasure Coord | 1 | 50m | 200m | 128Mi | 256Mi | 3 |
| Settlement Adapter | 1 | 100m | 500m | 256Mi | 512Mi | 1 |
| Admin | 1 | 50m | 200m | 128Mi | 256Mi | 1 |

---

## 10. Zero-Downtime Migration Strategy — Strangler Fig

### 10.1 Pattern Overview

The Istio Ingress Gateway acts as the routing facade. All client traffic continues through a single entry point. Internally, routes are shifted from the monolith to microservices without client awareness. New microservices are deployed alongside the monolith; Istio `VirtualService` gradually shifts traffic using weighted routing.

### 10.2 Pre-Migration Baseline Capture

**Before extracting any service**, deploy OpenTelemetry instrumentation to the monolith (Liberty Telemetry agent) and capture a 2-week SLI baseline: [Source: Variant-4]
- P50/P95/P99 latency per endpoint
- Error rate per endpoint
- Throughput (req/s)
- DB query times

Define SLO thresholds that must not be violated during migration. Deploy Grafana canary comparison panel showing monolith vs. new service metrics in real-time. Automated rollback is triggered against these baseline thresholds.

### 10.3 Coexistence Architecture

```
                    Istio Ingress Gateway
                           │
              ┌────────────▼────────────┐
              │   Istio VirtualService  │
              │  (path-based + weighted │
              │   routing per domain)   │
              └──────┬──────────┬───────┘
                     │          │
              weight 90%    weight 10%
                     │          │
              ┌──────▼──┐  ┌────▼────────────┐
              │Monolith │  │ Microservices   │
              │(Liberty)│  │ (per extracted  │
              └─────────┘  │  domain)        │
                           └─────────────────┘
```

### 10.4 Shadow Mode Testing

Before any live traffic is shifted, each new service runs in **shadow mode**: Istio mirrors 100% of production requests to the new service, but its responses are discarded. Differential analysis catches response divergence before real users are affected. [Source: Variant-2]

```yaml
# Istio shadow traffic configuration
http:
  - route:
      - destination:
          host: daytrader-monolith
          port: { number: 9080 }
        weight: 100
    mirror:
      host: quote-service
      port: { number: 8080 }
    mirrorPercentage:
      value: 100.0
```

Shadow mode runs for a minimum of 1 week per service before any canary traffic shift.

### 10.5 Istio Traffic Shifting — Canary Rollout

Canary percentages and observation periods:

```yaml
# Example: Quote Service migration — Phase 2 (25/75 split)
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
            port: { number: 8080 }
          weight: 25
        - destination:
            host: daytrader-monolith
            port: { number: 9080 }
          weight: 75
```

**Standard canary ramp**: 5% → 25% → 50% → 100%, with a minimum 48-hour observation window at each increment (72 hours for Order Service due to financial risk).

**Header-based canary** for beta users (internal testing cohort before general rollout):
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

### 10.6 Monolith Modifications During Transition

The monolith requires minimal modifications to support coexistence: [Source: Variant-2]

1. **Outbox pattern addition**: Publish domain events after each write (enables Debezium CDC and dual-write sync).
2. **Feature flags**: Disable monolith handling of extracted domains to avoid double-processing.
3. **Internal API calls**: Where the monolith must query an extracted service (e.g., after Quote Service extraction, monolith's order placement calls Quote Service for current price). Anti-corruption layer principle: new services do not know about monolith internals.

### 10.7 Rollback Decision Matrix

Automated rollback (via Flagger or manual `kubectl apply`) triggered when:

| Condition | Duration | Action |
|-----------|----------|--------|
| Error rate > 1% | 5 consecutive minutes | Auto-rollback to 100% monolith |
| P99 latency > 2× baseline | 10 consecutive minutes | Auto-rollback to 100% monolith |
| Saga dead-letter queue > 0 messages | Immediate | Alert on-call; manual decision |
| Data parity divergence > 0.01% | First occurrence | Halt rollout; investigate |

**Rollback procedure** (< 5 minutes):
1. Istio VirtualService: shift weight 100% back to monolith.
2. Alert on-call via PagerDuty.
3. Preserve microservice logs and traces for post-mortem.
4. Dual-write sync agent continues keeping monolith DB current during rollback (no data rollback needed).
5. Do not re-attempt canary increment same day; require post-mortem and sign-off.

---

## 11. Observability and Resilience

### 11.1 Distributed Tracing (OpenTelemetry)

All services instrumented with the **OpenTelemetry Java Agent** (auto-instrumentation via `-javaagent`):

```yaml
# Pod annotation for OTel auto-injection
instrumentation.opentelemetry.io/inject-java: "true"
```

**Trace propagation**: W3C `traceparent` header. Istio Envoy sidecar propagates trace context at the mesh level; application code propagates within JVM calls.

**OTLP export**: OTel Collector per region fans out to:
- **Jaeger** (per-region, trace storage and UI)
- **Prometheus** (via OTel metrics pipeline)
- **Object storage** (sampled long-term archive)

**Custom attributes on all spans**:
- `service.region` — region identifier
- `user.region` — from JWT claim (for GDPR audit trail)
- `order.saga_id` — for assembling distributed saga traces

**Key business spans** (manual instrumentation):
- `order.place` — full order placement including DB write + Kafka publish
- `quote.fetch` — Redis hit/miss + DB fallback
- `settlement.generate` — file generation duration + record count
- `erasure.cascade` — GDPR erasure propagation per service, keyed by `erasure_request_id`

**Sampling**:
- Normal traffic: 1% tail-based sampling
- Error traces: 100% sampled
- Latency outliers (> 500ms): 100% sampled

### 11.2 Metrics — RED Method (Prometheus + Grafana)

**Standard metrics** (all services, via Micrometer + OTel):
- **Rate**: `http_server_requests_total` (counter, by status code and endpoint)
- **Errors**: error rate derived from 4xx/5xx counts
- **Duration**: `http_server_requests_seconds` (latency histogram, P50/P95/P99 per endpoint)
- `jvm_memory_used_bytes`, `jvm_gc_pause_seconds`
- `kafka_consumer_lag` (per topic-partition)

**Custom business metrics**:
- `daytrader_orders_placed_total{type="buy|sell"}` — order volume
- `daytrader_quote_cache_hit_ratio` — Redis effectiveness
- `daytrader_settlement_records_total{status="settled|failed"}` — settlement outcomes
- `daytrader_erasure_requests_total`, `daytrader_erasure_completion_seconds` — GDPR SLA tracking
- `daytrader_saga_compensated_total` — saga failure rate indicator

### 11.3 Golden Signals SLOs

| Service | Latency SLO (P99) | Error Rate SLO | Notes |
|---------|-------------------|----------------|-------|
| Quote Service | < 50ms (cached) | < 0.1% | |
| Account Service | < 200ms | < 0.5% | |
| Portfolio Service | < 100ms | < 0.5% | |
| Order Service | < 500ms | < 0.1% | Financial critical path |
| Market Sim | N/A (internal) | < 1% | |
| Settlement Adapter | N/A (batch) | 0 missed settlements | |

### 11.4 Alerting Rules

| Alert | Condition | Severity | Routing |
|-------|-----------|----------|---------|
| Order error rate elevated | > 0.1% for 2 minutes | P1 | PagerDuty |
| Quote delivery P99 > 80ms | 5-minute window | P2 | Slack |
| Quote delivery P99 > 100ms | 1-minute window | P1 | PagerDuty |
| Saga compensation spike | > 0.1% for 5 minutes | P1 | PagerDuty |
| Settlement file not generated | By 21:55 UTC | P1 | PagerDuty + phone |
| COBOL result file not ingested | By 06:30 UTC | P1 | PagerDuty + phone |
| EU PII detected outside EU-West | Immediate | P1 | CISO + PagerDuty |
| GDPR erasure pending > 20 days | Daily check | P2 | Legal team alert |
| Kafka consumer lag > 10,000 messages | 5 minutes, any service | P2 | Slack |
| MirrorMaker replication lag > 500ms | Immediate | P2 | Slack |
| Dual-write parity divergence > 0.01% | First occurrence | P1 | Migration team |

### 11.5 Logging

Structured JSON (Logback + `logstash-logback-encoder`). All log lines include:
- `service`, `version`, `region`
- `trace_id`, `span_id` (OTel context — enables trace-log correlation)
- `account_id` (for non-EU logs), `account_id_hash` (EU logs use hashed form, never raw account ID)

Log pipeline: Fluent Bit DaemonSet → Loki. EU logs route to EU-isolated Loki instance; never exit EU-West.

### 11.6 Resilience Patterns Summary

| Pattern | Implementation | Applied To |
|---------|---------------|------------|
| Circuit Breaker | Istio `DestinationRule` outlier detection | All services |
| Retry with backoff | Istio `VirtualService` retry policy | All read services |
| Timeout | Istio `VirtualService` timeout (default 5s, Quote 2s) | All routes |
| Bulkhead | Istio `ConnectionPool` limits | Order, Quote |
| Rate Limiting | Istio EnvoyFilter + Ratelimit service | Quote (public API), Order |
| Health Checks | K8s liveness/readiness/startup probes | All services |
| Pod Disruption Budget | `PodDisruptionBudget` minAvailable=1 | All services |
| Horizontal Autoscaling | HPA on CPU + custom metrics | Quote, Order, Portfolio |
| Graceful degradation | Quote Service: serve cached value if Kafka lag > 5s | Quote Service |

---

## 12. Risk Register and Mitigation

*(Consolidated from all four variant plans.)*

| ID | Risk | Likelihood | Impact | Mitigation |
|----|------|------------|--------|-----------|
| R1 | Data inconsistency during dual-write transition | Medium | High | Automated parity reconciliation every hour; alert on divergence > 0.01%; automatic canary rollback if parity diff detected |
| R2 | Order saga leaves inconsistent state under failure | Medium | Critical | Property-based testing of all saga failure paths; dead-letter queue for unresolvable sagas; idempotency keys on all saga steps; manual reconciliation runbook (SLA 4h) |
| R3 | COBOL system rejects new settlement file format | Low | Critical | Format Registry with version pinning; contract tests against COBOL sample files in CI; 30-day shadow parallel run before cutover; immediate fallback to monolith settlement export |
| R4 | Kafka MirrorMaker 2 lag causes > 100ms quote latency | Medium | High | Dedicated MirrorMaker 2 pods with priority scheduling; P99 alert at 80ms; auto-pause Market Sim if lag > 500ms; fallback to stale cache with staleness indicator |
| R5 | EU data inadvertently written to non-EU region | Low | Critical | Network policies; JWT claim enforcement; automated daily data-residency audit; Istio AuthorizationPolicy from Day 1; pre-prod penetration test; pre-commit validation in CI pipeline |
| R6 | GDPR erasure cascade fails for a service | Medium | High | Per-service erasure confirmation tracking; 72h timeout per service escalates to on-call; Day 20 alert (10 days before SLA); manual erasure runbook |
| R7 | Order saga compensation failure (partial order, inconsistent state) | Low | High | Saga state machine with compensating transactions; dead-letter queue; daily balance audit job; on-call alert; manual reconciliation runbook |
| R8 | Settlement Adapter SFTP connectivity failure | Medium | High | Retry with exponential backoff; P1 alert if file not delivered by 21:55; manual file transfer runbook; COBOL system T+2 settlement window provides 24h buffer |
| R9 | Strangler routing regression (wrong traffic routed) | Low | High | Integration tests run on every Istio config change; canary at 5% first with 48h monitoring; shadow mode before any live traffic |
| R10 | Liberty EJB XA transaction semantics differ from Saga semantics | High | High | Property-based testing of all order paths; extended soak test (72h) at 10% traffic before advancing; parallel result comparison during canary |
| R11 | Crypto-shredding KMS failure makes active user data inaccessible | Low | Critical | KMS HA deployment (3 replicas, multi-AZ); key escrow with break-glass procedure; encryption applied only to event-log historical records (active data is plaintext) [Source: Variant-4] |
| R12 | Quote WebSocket connection storm on new Quote Service | Medium | Medium | Connection rate limiting; backoff on reconnect; Redis connection pool sized for 10× expected load; autoscaling pre-warm [Source: Variant-4] |
| R13 | JWT secret rotation breaks all active sessions | Low | High | Dual-key rotation with 24h overlap window; graceful token refresh enforced [Source: Variant-3] |
| R14 | Key engineering staff turnover mid-migration | Medium | Medium | Architecture Decision Records (ADRs) for all major decisions; runbooks for each service; pair programming on critical components; Definition of Done requires runbook before wave close |
| R15 | Istio upgrade breaks traffic routing mid-migration | Low | High | Pin Istio version per wave; upgrade only between waves; canary Istio control plane upgrades in staging first |
| R16 | Avro Schema Registry unavailability blocks all event publishing | Low | High | Schema Registry deployed HA (3 replicas); services cache last-known schemas locally; Schema Registry failure does not block reads [Source: Variant-4] |
| R17 | MirrorMaker 2 consumer lag grows unboundedly | Medium | Medium | Lag monitoring alert at > 10,000 messages; auto-scaling of MirrorMaker 2 consumer group [Source: Variant-3] |

### 12.1 Rollback Strategy Summary

Each wave has a documented rollback playbook:
- **Traffic rollback**: Istio VirtualService weight change (< 5 minutes)
- **Data rollback**: Dual-write ensures monolith DB is current during extraction; revert reads to monolith
- **Service rollback**: ArgoCD application rollback to previous Helm chart version

Required runbooks (stored in Git, linked from PagerDuty):
- `RB-001`: Quote service degraded — fallback to polling, cache refresh
- `RB-002`: Order saga stuck — manual inspection, compensate or force-complete
- `RB-003`: Settlement file missing — manual generation, COBOL team contact
- `RB-004`: EU PII data residency violation — containment, DPA notification (72h SLA)
- `RB-005`: Monolith rollback — increase monolith traffic weight to 100% via Istio
- `RB-006`: KMS failure — break-glass key access procedure
- `RB-007`: GDPR erasure stuck — partial erasure manual remediation

---

## 13. Implementation Sequencing

### 13.1 Overview

The migration is structured as **6 waves** spanning approximately 18–24 months. Each wave delivers independently deployable, testable, production-ready value without maintenance windows.

**Note on timeline**: The wave structure below uses a 30-week optimistic planning schedule for a well-staffed team. Realistically, with ramp-up, procurement, and GDPR legal review, the full migration takes 18–24 months. The wave schedule should be adjusted based on actual team size and external dependencies.

### 13.2 Team Structure

| Team | Wave Ownership | Size |
|------|---------------|------|
| Platform Team | Wave 0 (foundation), cross-cutting Istio/K8s/Kafka | 3–4 engineers |
| Market Data Team | Wave 1 (Quote Service), Wave 2 (Market Sim) | 3 engineers |
| Identity & Compliance Team | Wave 3 (Account Service, GDPR, Erasure Coordinator) | 4 engineers + legal liaison |
| Trading Team | Wave 4 (Portfolio Service), Wave 5 (Order Service, Saga) | 4–5 engineers |
| Integration Team | Wave 5 (Settlement Adapter) | 2 engineers + COBOL system liaison |
| QA / Chaos Engineering | Cross-cutting, owns acceptance gates | 2 engineers |
| Migration Coordinator | Cross-cutting, owns traffic management and phase gates | 1 architect |

### 13.3 Definition of Done (Per Wave)

Before a wave is considered complete: [Source: Variant-4]

- [ ] Service deployed to all 3 regional clusters
- [ ] 100% traffic routed to new service (monolith weight = 0 for this domain)
- [ ] SLIs within ±5% of baseline for 72 consecutive hours
- [ ] Health checks green (live + ready + started)
- [ ] Circuit breakers tested via chaos injection
- [ ] Distributed traces appearing in Jaeger with correct saga/erasure correlation IDs
- [ ] Load test at 2× peak load passes SLOs
- [ ] Monolith tables for this domain set to read-only (shadow mode)
- [ ] All alerts and runbooks updated for new service
- [ ] Dual-write parity reconciliation shows zero divergence for 72 hours
- [ ] Post-wave retrospective completed and ADR updated if needed

---

### Wave 0 — Infrastructure Foundation (Months 1–2)

**Goal**: Establish the Kubernetes + Istio target platform alongside the unchanged monolith. Zero user impact.

**Tasks**:
- [ ] Provision 3 Kubernetes clusters (US-East, EU-West, APAC) with Istio installed
- [ ] Configure Istio multi-cluster East-West gateways
- [ ] Deploy Kafka clusters (Strimzi operator) in each region; configure MirrorMaker 2
- [ ] Deploy PostgreSQL clusters per region with HA (CloudNativePG operator)
- [ ] Deploy Redis Clusters per region
- [ ] Set up Schema Registry (Apicurio or Confluent)
- [ ] Set up OTel Collector, Jaeger, Prometheus, Grafana, Alertmanager, Loki, Fluent Bit
- [ ] Deploy HashiCorp Vault (HA, EU-West EU-resident instance for EU crypto-shredding keys)
- [ ] Configure Istio Ingress Gateway as new front door; route 100% traffic to monolith
- [ ] Containerise monolith (lift-and-shift to `daytrader-legacy` namespace); validate no regressions
- [ ] Deploy OpenTelemetry agent to monolith; **capture 2-week SLI baseline**
- [ ] Establish CI/CD pipelines (GitHub Actions + ArgoCD GitOps) for microservice deployments
- [ ] Set up Debezium CDC on monolith `tradedb` read replica
- [ ] Implement outbox pattern library (shared library for all services)
- [ ] Define Avro schemas for all planned Kafka events; register in Schema Registry

**Exit Criteria**: Monolith running on Kubernetes with Istio sidecar; 100% traffic through gateway; no regressions vs. baseline. Full observability stack live. 2-week SLI baseline captured and SLOs defined.

---

### Wave 1 — Quote Service Extraction (Months 3–5)

**Goal**: Extract the highest-traffic, read-only, no-PII domain first. Validate Strangler Fig mechanics end-to-end.

**Why first**: Quote retrieval is stateless, read-heavy, has no GDPR implications, and benefits most from independent scaling. A safe first extraction validates the entire migration pipeline.

**Tasks**:
- [ ] Implement Quote Service (Quarkus or Spring Boot 3, JAX-RS, WebSocket/SSE)
- [ ] Provision per-region TimescaleDB instances + Redis Clusters; populate from monolith DB snapshot
- [ ] Configure `market-data` Kafka topic; implement MirrorMaker 2 for quote events (US-East → EU-West, APAC)
- [ ] Implement Debezium CDC from monolith `tradedb.quoteejb` → Quote Service `quote_db`
- [ ] Shadow mode: 100% traffic mirrored to Quote Service; compare responses for 1 week
- [ ] Canary: 5% → 25% → 50% → 100% (48h observation at each increment)
- [ ] Validate: WebSocket latency P99 < 50ms intra-region; cross-region replication P99 < 100ms
- [ ] Disable monolith quote endpoints (redirect → new service); remove from monolith routing

**Market Simulation Service** (extracted in parallel with Wave 1 tail):
- [ ] Extract Market Simulation Service to standalone Kubernetes Deployment
- [ ] Market Sim now publishes `MarketTickGenerated` to Kafka; Quote Service consumes
- [ ] Disable internal simulator in monolith via feature flag

**Exit Criteria**: Quote Service handling 100% of `/quotes/*` traffic; error rate < 0.01%; P99 < 50ms. Cross-region quote propagation < 100ms verified over 72h. Market Sim standalone.

---

### Wave 2 — Account Service + GDPR Infrastructure (Months 5–9)

**Goal**: Extract account management with full GDPR compliance infrastructure.

**Tasks**:
- [ ] Implement Account Service with JWT issuance
- [ ] Implement EU-West routing logic (JWT `data_region` claim; Istio routing enforcement)
- [ ] Implement erasure trigger: `DELETE /accounts/{id}` → publish `ErasureRequested` event
- [ ] Implement `GET /accounts/{id}/erasure-status` tracking endpoint
- [ ] Implement Erasure Coordinator Service
- [ ] Configure per-user encryption keys in EU-West Vault (crypto-shredding infrastructure)
- [ ] Migrate account data: EU accounts → EU-West `account_db`; non-EU → US-East `account_db`
- [ ] Dual-write sync: Account Service events → monolith `tradedb` (for domains not yet migrated)
- [ ] Implement GDPR erasure consumers in Quote Service and Market Sim (anonymise any account references in logs)
- [ ] Shadow mode (1 week) → Canary 5% → 25% → 50% → 100%
- [ ] **EU compliance checkpoint**: data residency validation — confirm no EU account PII in US-East DB

**Exit Criteria**: Account Service at 100% traffic. JWT authentication functional. GDPR erasure test: create EU test account, issue `DELETE`, verify cascade completion across all services within 24h. Data residency audit passes (zero EU PII in US-East).

---

### Wave 3 — Portfolio Service Extraction (Months 8–12)

**Goal**: Extract holdings management; deploy CQRS read model for portfolio valuation.

**Tasks**:
- [ ] Implement Portfolio Service with CQRS:
  - Write side: PostgreSQL `portfolio_db` (raw holding quantities)
  - Read side: Redis materialised view updated by `QuoteUpdated` Kafka consumer
- [ ] Provision per-region PostgreSQL `portfolio_db` and Redis CQRS read model
- [ ] Implement `OrderFilled` Kafka consumer to update holdings
- [ ] Migrate holdings data; dual-write during transition
- [ ] Add GDPR erasure consumer (anonymise `accountId` in holdings on `ErasureRequested`)
- [ ] Implement API composition at API Gateway for "dashboard" endpoint (account summary + holdings + quotes)
- [ ] Shadow mode → Canary 5% → 25% → 50% → 100%

**Exit Criteria**: Portfolio Service handling 100% of `/portfolios/*` traffic. Holdings query P99 < 100ms. Portfolio valuation (CQRS read model) accuracy verified. Eventual consistency window (order fill → holding updated) P99 < 500ms.

---

### Wave 4 — Order Service + Settlement Adapter (Months 10–16)

**Goal**: Extract the most transactionally complex domain — order processing and COBOL settlement. This is the highest-risk wave.

**Tasks — Order Service**:
- [ ] Implement Order Service with Event Sourcing (append-only `order_events` log + CQRS read projections)
- [ ] Implement Outbox pattern (Debezium CDC from `outbox` table → Kafka)
- [ ] Implement Buy/Sell Saga (choreography) with compensating transactions for all failure paths
- [ ] Implement `settlement-eligible-orders` Kafka topic production
- [ ] Property-based testing of all saga state machine transitions
- [ ] EU-West routing for EU orders
- [ ] Implement cryptographic shredding consumer for erasure of order PII
- [ ] **Extended shadow mode** (2 weeks): order requests routed to both monolith and Order Service; compare outcomes (monolith commits, Order Service dry-runs)
- [ ] Canary with extended observation: 5% (72h) → 10% (72h) → 25% (72h) → 50% (72h) → 100%

**Tasks — Settlement Adapter**:
- [ ] Implement Settlement Adapter Service with Format Registry, SFTP integration, CronJob scheduling
- [ ] Configure EU pseudonymisation mapping (Vault-backed; EU-West only)
- [ ] Parallel shadow run: both monolith and adapter generate settlement files; compare outputs for 30 business days
- [ ] Validate against COBOL system in staging environment
- [ ] After 30-day shadow validation: cut over to Settlement Adapter as sole settlement process
- [ ] Disable monolith settlement processing

**Tasks — Notification Service**:
- [ ] Implement Notification Service consuming `OrderFilled`, `OrderCancelled`, `SettlementConfirmed`, `SettlementFailed`
- [ ] Replace `DTStreamer3MDB` notification logic

**Exit Criteria**: Order Service at 100% traffic; P99 < 500ms; error rate < 0.01%. Saga consistency verified (no orphaned orders or mismatched portfolio positions) under 72h soak test. Settlement Adapter: 30 consecutive business days of successful settlement with zero reconciliation discrepancies vs. monolith. EU order data confirmed in EU-West only.

---

### Wave 5 — Admin Service + Monolith Decommission (Months 15–20)

**Goal**: Extract remaining non-critical domains; decommission monolith.

**Tasks**:
- [ ] Implement Admin / Benchmarking Service
- [ ] Remove Admin endpoints from monolith
- [ ] Verify 100% traffic routing to microservices for all domains
- [ ] Stop dual-write sync agents
- [ ] Scale monolith to 0 pods (retain deployment YAML in Git for emergency rollback)
- [ ] Run monolith in shadow (receives all requests, responses discarded) for 4 weeks — detect any missed routes
- [ ] Final data audit: compare monolith DB (frozen snapshot) with microservice DBs; document and resolve discrepancies
- [ ] After 60-day observation with monolith at 0 pods: decommission monolith deployment; archive `tradedb` snapshot; remove Debezium CDC connectors
- [ ] Update Istio Ingress to remove fallback to monolith destination
- [ ] **Final GDPR audit**: confirm all EU user data in EU-West only; no residual PII in decommissioned monolith backups (or confirm backups encrypted and scheduled for deletion per retention policy)

**Exit Criteria**: 30 days of production traffic with zero monolith involvement. All acceptance tests passing against microservices only. GDPR audit report signed off. Monolith namespace deleted.

---

### Wave 6 — Post-Migration Optimisation (Months 19–24)

- [ ] Right-size pod resources based on 3+ months of production HPA data
- [ ] Evaluate TimescaleDB continuous aggregates for quote history analytics
- [ ] Expand Schema Registry governance (evolution policies, CI enforcement)
- [ ] Quarterly chaos engineering drills (Chaos Mesh): regional outage, settlement failure, GDPR erasure storm
- [ ] Evaluate GraphQL federation for web UI if additional composition complexity emerges
- [ ] Evaluate Cassandra or ScyllaDB for Order event log at scale if PostgreSQL event table exceeds 100M rows

---

### 13.4 Milestones

| Milestone | Target | Description |
|-----------|--------|-------------|
| M0 | Month 2 | Infrastructure ready; monolith on K8s; 2-week SLI baseline captured |
| M1 | Month 5 | Quote Service live at 100%; streaming to all regions < 100ms; Market Sim standalone |
| M2 | Month 9 | Account Service live; GDPR erasure workflow validated; EU residency audit passes |
| M3 | Month 12 | Portfolio Service live; CQRS portfolio valuation operational |
| M4 | Month 16 | Order Service + Settlement Adapter live; first 30 settlement batches confirmed |
| M5 | Month 20 | Monolith decommissioned; 100% microservices |
| M6 | Month 24 | Optimisation complete; chaos drills performed; final performance benchmarks published |

---

## 14. Success Criteria and Exit Conditions

### 14.1 Functional Correctness

- [ ] All DayTrader benchmark operations (buy, sell, quote, account management) function correctly against microservices.
- [ ] Order saga achieves ACID-equivalent guarantees: no lost orders, no phantom holdings, no double-debit under load.
- [ ] Settlement files match expected COBOL format 100% of the time (validated against Format Registry and COBOL spec).
- [ ] GDPR erasure cascade completes within 24 hours for 99% of requests, and within 30 days for 100%.

### 14.2 Performance

- [ ] Quote retrieval P99 < 50ms (intra-region, from Redis cache).
- [ ] Quote update propagation to all regional caches < 100ms (end-to-end, measured over 30 days).
- [ ] Order placement P99 < 500ms.
- [ ] Account login P99 < 200ms.
- [ ] Portfolio valuation P99 < 100ms (CQRS read model).
- [ ] System sustains 10,000 concurrent users across all regions without SLO degradation.

### 14.3 Resilience

- [ ] A single service failure does not cascade to other services (circuit breakers validated via quarterly chaos testing).
- [ ] Order Service failure: quote retrieval, account login, and portfolio views continue without error.
- [ ] Settlement Adapter failure: no impact on real-time trading operations.
- [ ] Recovery time after pod restart: < 30 seconds (readiness probe driven).
- [ ] Any single service independently deployable and rollbackable within 5 minutes.

### 14.4 Compliance

- [ ] EU user PII confirmed to reside exclusively in EU-West cluster (automated weekly data residency audit).
- [ ] Right-to-erasure: 100% of erasure requests fulfilled within 30-day GDPR deadline.
- [ ] Crypto-shredding verified: erased user's event log data confirmed unreadable after key deletion.
- [ ] Erasure audit trail retained for 6 years (append-only schema verified).
- [ ] OpenTelemetry traces available for 100% of order operations (sampled at 1% for high-volume quote operations).
- [ ] mTLS enforced for all service-to-service communication (`PeerAuthentication` STRICT mode verified).

### 14.5 Operational

- [ ] Zero unplanned downtime during migration (all traffic continuously served).
- [ ] All services independently deployable without coordinating monolith deployment.
- [ ] All runbooks authored, tested, and linked from PagerDuty before each wave cutover.
- [ ] Post-migration performance benchmarks published showing ≥ 90% throughput parity with monolith baseline under DayTrader benchmark load.

---

## 15. Open Questions and Decisions Needed

*(These must be resolved before the indicated wave. Unresolved questions can block implementation.)* [Source: Variant-2 — this section represents intellectual honesty about architectural gaps]

| # | Question | Blocks | Owner |
|---|----------|--------|-------|
| Q1 | **Authentication / Identity Provider**: Is there an existing enterprise IdP (Keycloak, Okta, Auth0) to integrate with Account Service for JWT issuance, or does one need to be deployed? | Wave 3 | Identity & Compliance Team |
| Q2 | **COBOL system file transfer**: Does the COBOL system support SFTP directly, or does it require an NFS-mounted shared volume? Network path from Kubernetes to COBOL system must be confirmed. | Wave 4 | Integration Team + COBOL system owner |
| Q3 | **COBOL file format specification**: The format in §8.3 is based on standard DayTrader settlement patterns. The actual COBOL system's field specifications must be obtained from the COBOL system owner and validated before Wave 4. | Wave 4 | Integration Team |
| Q4 | **GDPR + financial regulation conflict**: Legal counsel must confirm the anonymisation-vs-deletion strategy complies with both GDPR Article 17 and applicable financial record-keeping regulations (MiFID II, Dodd-Frank, or jurisdiction-specific) for the 7-year retention of order records. | Wave 3 | Legal + Compliance |
| Q5 | **Kafka managed vs. self-managed**: Evaluate AWS MSK, Confluent Cloud, or self-managed Strimzi. Decision affects operational overhead for Platform Team. Managed is recommended if cloud-native deployment is the target. | Wave 0 | Platform Team |
| Q6 | **Service framework**: Quarkus (lower memory, faster startup — better for HPA scaling speed) vs. Spring Boot 3 (higher team familiarity, broader ecosystem). Both are architecturally equivalent; team skills should drive the decision. | Wave 1 | All engineering teams |
| Q7 | **Benchmarking service**: Should the DayTrader benchmarking domain be retained as a microservice, or replaced by a dedicated load-testing tool (k6, Gatling) that drives the microservices API? The latter is lower maintenance. | Wave 5 | Platform Team |
| Q8 | **Settlement GDPR pseudonymisation mapping**: Where is the EU account ID → settlement account number mapping table stored, and how is it accessed by the COBOL system's consuming process? Legal confirmation needed that the COBOL system receiving pseudonymised IDs satisfies settlement regulatory requirements. | Wave 4 | Integration Team + Legal |

---

## 16. Appendices

### Appendix A: Technology Decisions Summary

| Component | Choice | Rationale |
|-----------|--------|-----------|
| Service framework | Quarkus 3 (preferred) or Spring Boot 3 | Quarkus: < 1s startup, low memory — critical for HPA scaling speed. Spring Boot acceptable if team familiarity dominates. **See Q6.** |
| Language | Java 21 | LTS; Project Loom virtual threads for high-concurrency I/O (WebSocket fan-out) |
| Message broker | Apache Kafka 3.x | High-throughput event streaming; MirrorMaker 2 for cross-region replication; Strimzi for K8s-native deployment |
| Event schema | Apache Avro + Schema Registry | Type safety; backward/forward compatibility enforcement in CI |
| Service mesh | Istio 1.20+ | Required by constraints; traffic splitting, mTLS, circuit breaking, OTLP support |
| Tracing | OpenTelemetry + Jaeger + Grafana Tempo | OTel industry standard; Istio 1.20+ supports OTLP natively |
| Metrics | Prometheus + Grafana | Kubernetes-native; Istio dashboards available |
| Logging | Loki + Fluent Bit | Lightweight; integrates with Grafana for unified MELT observability |
| Databases | PostgreSQL 16 / TimescaleDB | ACID compliance for financial data; TimescaleDB for quote time-series; CloudNativePG operator for K8s-native HA |
| Cache | Redis 7 Cluster | Sub-millisecond reads; pub/sub for WebSocket fan-out; CQRS read model |
| CDC | Debezium | Battle-tested PostgreSQL CDC; integrates with Kafka; required for migration transition |
| Key Management | HashiCorp Vault | Crypto-shredding keys; DB credentials; mTLS certificates; EU-resident Vault for EU keys |
| GitOps | ArgoCD | Declarative K8s deployments; canary rollout automation; rollback by Helm chart |
| Settlement SFTP | Apache Commons VFS or AWS Transfer Family | **See Q2** |
| Settlement file format | Custom Java adapter (Format Registry YAML) | No open-source tool matches exact COBOL file format; Format Registry enables CI contract testing |

### Appendix B: Architecture Decision Records (ADRs) [Source: Variant-4]

| ADR | Decision | Status |
|-----|----------|--------|
| ADR-001 | Kafka over RabbitMQ for event bus | Accepted |
| ADR-002 | Choreography saga over orchestration for order flow | Accepted (lower coupling; debuggability mitigated by saga_id in traces) |
| ADR-003 | Crypto-shredding for GDPR event log erasure | Accepted |
| ADR-004 | Istio as both ingress gateway and service mesh | Accepted (simplifies stack) |
| ADR-005 | Per-region PostgreSQL for Account Service (GDPR) | Accepted |
| ADR-006 | Redis for quote cache and portfolio CQRS read model | Accepted |
| ADR-007 | Debezium CDC for dual-write parity during migration | Accepted |
| ADR-008 | MirrorMaker 2 for cross-region Kafka replication | Accepted |
| ADR-009 | Erasure Coordinator as independent service | Accepted (separation of concerns; allows erasure logic evolution independently) |
| ADR-010 | TimescaleDB for quote historical data | Accepted (time-series optimised) |
| ADR-011 | Avro + Schema Registry for event schemas | Accepted (prevents contract drift) |
| ADR-012 | Notification Service as independent deployment | Accepted (fault isolation — MDB failure previously caused monolith-wide impact) |

### Appendix C: Phased Traffic Routing Example (Full Migration Sequence)

```
Phase       Monolith   Quote Svc   Account Svc   Portfolio Svc   Order Svc
----------  ---------  ----------  -------------  ---------------  ----------
Wave 0      100%       —           —              —                —
Wave 1 (5%) 95% (/)    5% (/q)     —              —                —
Wave 1(100%)  95% (/)  100% (/q)   —              —                —
Wave 2 (5%) 90% (/)    100% (/q)   5% (/a)        —                —
Wave 2(100%) 90% (/)   100% (/q)   100% (/a)      —                —
Wave 3(100%) 90% (/)   100% (/q)   100% (/a)      100% (/p)        —
Wave 4(100%) 0%        100% (/q)   100% (/a)      100% (/p)        100% (/o)
Wave 5       RETIRED   100%        100%           100%             100%
```

### Appendix D: Kafka Tuning Reference

```yaml
# Producer (Market Simulation — lowest latency priority)
linger.ms: 1
batch.size: 16384
compression.type: lz4
acks: 1

# Producer (Order Service — at-least-once, durability priority)
linger.ms: 5
batch.size: 65536
compression.type: snappy
acks: all
enable.idempotence: true

# Consumer (Quote Service — low-latency)
fetch.min.bytes: 1
fetch.max.wait.ms: 5
max.poll.records: 100

# Consumer (Order Service — throughput)
fetch.min.bytes: 1024
fetch.max.wait.ms: 50
max.poll.records: 500

# MirrorMaker 2
refresh.topics.interval.seconds: 5
sync.topic.configs.enabled: true
replication.policy.class: org.apache.kafka.connect.mirror.IdentityReplicationPolicy
```

---

## Phase 3 — Constitutional Review Notes

The following principles were verified before finalising this plan:

1. **Every trade-off must be explicitly acknowledged**: ✓ Trade-offs documented for CQRS vs. simple join (§4.2), choreography vs. orchestration saga (§4.4, ADR-002), Notification as separate service (§4.6), crypto-shredding vs. physical deletion (§7.2.2), Quarkus vs. Spring Boot (Appendix A, Q6).

2. **No section purely aspirational**: ✓ Every section includes concrete next steps. §10 specifies exact canary percentages and observation periods. §13 provides week-level task lists. §14 provides measurable success criteria. §15 lists unresolved decisions with blocking waves named.

3. **Risks from all source plans appear**: ✓ All risks from Variants 1–4 included in §12 risk register with source attribution for unique risks. 17 risks total vs. 10–12 in any single plan.

4. **Self-consistent**: ✓ Verified:
   - GDPR erasure referenced in §4.1, §4.3, §4.4, §7, §8.5, §12 — all consistent (EU-West, crypto-shredding + anonymisation, 30-day SLA, Erasure Coordinator).
   - Kafka MirrorMaker 2 strategy consistent between §5.2, §6.2, §6.3, and §13.
   - Settlement file format used consistently in §8.3 and §8.5.
   - Service catalog in §4 consistent with service dependency graph, data store table in §5.1, and implementation waves in §13.

5. **Corrections propagated**: ✓ The Notification Service trade-off (separate vs. embedded) mentioned in §4.6 is reflected in ADR-012 and the service dependency graph in §4.10. The Erasure Coordinator decision is reflected in §4.9, §7.2.1, and ADR-009.

---

*References:*
- [Strangler Fig Pattern — AWS Prescriptive Guidance](https://docs.aws.amazon.com/prescriptive-guidance/latest/modernization-decomposing-monoliths/strangler-fig.html)
- [Saga Pattern — microservices.io](https://microservices.io/patterns/data/saga.html)
- [Database Per Service — microservices.io](https://microservices.io/patterns/data/database-per-service.html)
- [GDPR Right to Erasure Enforcement 2025 — CompliancePoint](https://www.compliancepoint.com/privacy/gdpr-right-to-erasure-an-enforcement-priority-in-2025/)
- [Architecting for GDPR Compliance in Distributed Systems — DevelopersVoice](https://developersvoice.com/blog/secure-coding/architecting-for-compliance/)
- [Kafka Multi-Region Streaming — StreamNative](https://streamnative.io/blog/kafkas-approach-to-multi-region-streaming)
- [From Mainframe to Microservice: Modernizing COBOL Data Processing — DEV Community](https://dev.to/semperfitodd/from-mainframe-to-microservice-modernizing-cobol-data-processing-blf)
- [OpenTelemetry + Istio Integration — OneUptime](https://oneuptime.com/blog/post/2026-02-06-integrate-opentelemetry-istio-service-mesh/view)
- [Event Sourcing, CQRS and Microservices: Real FinTech Example — DEV Community](https://dev.to/lukasniessen/event-sourcing-cqrs-and-micro-services-real-fintech-example-from-my-consulting-career-1j9b)
- [IBM DayTrader Refactoring Tutorial — IBM Developer](https://developer.ibm.com/tutorials/refactor-existing-monolithic-applications-to-microservices-one-bite-at-a-time-part-5/)
- [From Monolith to Microservices: A Comparative Evaluation (arXiv)](https://arxiv.org/abs/2601.23141)
