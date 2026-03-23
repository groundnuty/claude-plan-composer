# Plan

## DayTrader 7 Monolith-to-Microservices Migration Plan

---

## 1. Executive Summary

This plan decomposes the DayTrader 7 Java EE 7 monolith into five bounded-context microservices, migrated incrementally using the Strangler Fig pattern. The migration satisfies real-time streaming to three regional data centers (<100ms latency), GDPR data residency for EU users, integration with the legacy COBOL settlement system, and zero-downtime coexistence of monolith and microservices throughout the transition. The target platform is Kubernetes with Istio service mesh, OpenTelemetry distributed tracing, and circuit breakers at every service boundary.

---

## 2. Current Architecture Analysis

### 2.1 Monolith Structure

The DayTrader 7 application is packaged as a single EAR deployed on OpenLiberty, composed of:

| Maven Module | Purpose |
|---|---|
| `daytrader-ee7-ejb` | Business logic (stateless session EJBs, MDBs), JPA entities, direct JDBC access |
| `daytrader-ee7-web` | Servlets (`TradeAppServlet`, `TradeScenarioServlet`), JSF pages, WebSocket endpoints, REST |
| `daytrader-ee7-wlpcfg` | Liberty `server.xml`, JNDI datasource, JMS config |
| `daytrader-ee7` | Parent POM / aggregator |
| `sample.daytrader7` | Root project |

### 2.2 Core Entities (JPA)

| Entity | Key Fields | Relationships |
|---|---|---|
| `AccountDataBean` | accountID, balance, openBalance, creationDate, lastLogin | → AccountProfileDataBean (1:1), → HoldingDataBean (1:N), → OrderDataBean (1:N) |
| `AccountProfileDataBean` | userID, password, fullName, address, email, creditCard | → AccountDataBean (1:1) |
| `QuoteDataBean` | symbol, companyName, price, volume, open, low, high, change | Independent |
| `OrderDataBean` | orderID, orderType, orderStatus, openDate, completionDate, quantity, price | → AccountDataBean (N:1), → QuoteDataBean (N:1), → HoldingDataBean (N:1) |
| `HoldingDataBean` | holdingID, quantity, purchasePrice, purchaseDate | → AccountDataBean (N:1), → QuoteDataBean (N:1) |

### 2.3 Key Interface: `TradeServices`

All business operations funnel through a single `TradeServices` interface with methods spanning:
- **Market**: `getMarketSummary()`
- **Orders**: `buy()`, `sell()`, `queueOrder()`, `completeOrder()`, `cancelOrder()`, `getOrders()`, `getClosedOrders()`
- **Quotes**: `createQuote()`, `getQuote()`, `getAllQuotes()`, `updateQuotePriceVolume()`
- **Portfolio**: `getHoldings()`, `getHolding()`
- **Accounts**: `login()`, `logout()`, `register()`, `getAccountData()`, `getAccountProfileData()`, `updateAccountProfile()`
- **System**: `resetTrade()`

### 2.4 Messaging

JMS is used for asynchronous order processing via MDBs. The `queueOrder()` method enqueues orders, and MDBs call `completeOrder()` — implementing two-phase commit for trade settlement.

---

## 3. Service Decomposition

### 3.1 Target Microservices

Five services derived from bounded-context analysis of the `TradeServices` interface:

#### Service 1: **Quote Service**
- **Domain**: Stock quote management, market data
- **Operations**: `createQuote`, `getQuote`, `getAllQuotes`, `updateQuotePriceVolume`, `getMarketSummary`
- **Entity**: `QuoteDataBean`
- **Database**: Dedicated PostgreSQL (read-replicas in each region)
- **Scaling profile**: Highest read throughput; horizontally scaled, cacheable
- **Special**: Real-time streaming via Apache Kafka / WebSocket fanout to 3 regions

#### Service 2: **Account Service**
- **Domain**: User accounts, profiles, authentication
- **Operations**: `login`, `logout`, `register`, `getAccountData`, `getAccountProfileData`, `updateAccountProfile`
- **Entities**: `AccountDataBean`, `AccountProfileDataBean`
- **Database**: Dedicated PostgreSQL with GDPR-aware sharding (EU data in EU-West)
- **Scaling profile**: Moderate; session-heavy

#### Service 3: **Order Service**
- **Domain**: Buy/sell order lifecycle
- **Operations**: `buy`, `sell`, `queueOrder`, `completeOrder`, `cancelOrder`, `orderCompleted`, `getOrders`, `getClosedOrders`
- **Entity**: `OrderDataBean`
- **Database**: Dedicated PostgreSQL
- **Scaling profile**: High write throughput; event-driven with Kafka
- **Special**: Produces events consumed by Portfolio Service and COBOL settlement adapter

#### Service 4: **Portfolio Service**
- **Domain**: Holdings management
- **Operations**: `getHoldings`, `getHolding`
- **Entity**: `HoldingDataBean`
- **Database**: Dedicated PostgreSQL
- **Scaling profile**: Moderate read; updated via order-completion events
- **Special**: Consumes `OrderCompleted` events to update holdings

#### Service 5: **Gateway & Platform Service**
- **Domain**: API routing, configuration, benchmarking, DB seeding
- **Operations**: `resetTrade`, health checks, config UI
- **Components**: Istio ingress gateway, API gateway (Spring Cloud Gateway or Envoy-based), `TradeBuildDB` and `TradeConfigServlet` functionality
- **Special**: Strangler Fig façade — routes requests to monolith or microservices during migration

### 3.2 Service Interaction Patterns

```
                    ┌──────────────┐
                    │   Istio      │
                    │   Gateway    │
                    └──────┬───────┘
                           │
              ┌────────────┼────────────┐
              │            │            │
        ┌─────▼────┐ ┌────▼─────┐ ┌────▼─────┐
        │  Account  │ │  Quote   │ │  Order   │
        │  Service  │ │  Service │ │  Service │
        └─────┬────┘ └────┬─────┘ └────┬─────┘
              │            │            │
              │       ┌────▼─────┐     │
              │       │  Kafka   │◄────┘
              │       │  Cluster │─────────┐
              │       └────┬─────┘         │
              │            │          ┌────▼──────┐
              │            │          │ Portfolio  │
              │            │          │  Service   │
              │            │          └────┬──────┘
              │            │               │
              │       ┌────▼───────────────▼──┐
              │       │   COBOL Settlement    │
              │       │   Adapter             │
              └───────┴───────────────────────┘
```

**Synchronous** (gRPC / REST):
- Gateway → all services (request routing)
- Order Service → Quote Service (price lookup at order time)
- Order Service → Account Service (balance check, debit/credit)

**Asynchronous** (Kafka):
- Quote Service → `quote.updates` topic → regional fanout consumers
- Order Service → `order.completed` topic → Portfolio Service
- Order Service → `order.settled` topic → COBOL Settlement Adapter
- Account Service → `account.deleted` topic → GDPR erasure across services

---

## 4. Data Strategy

### 4.1 Database-per-Service

Each microservice owns its database schema. No shared database access.

| Service | Database | Notes |
|---|---|---|
| Quote Service | PostgreSQL `quotes_db` | Read replicas in US-East, EU-West, APAC |
| Account Service | PostgreSQL `accounts_db` | Primary in EU-West (GDPR); read replica in US-East, APAC |
| Order Service | PostgreSQL `orders_db` | Partitioned by date for archival |
| Portfolio Service | PostgreSQL `portfolio_db` | Relatively small; event-sourced updates |

### 4.2 Data Migration Strategy

**Phase 1 — Shared Database (Coexistence)**
During the strangler fig transition, extracted services initially connect to the monolith's database through a read-only replica or a shared schema with table-level ownership rules:
- Monolith retains write access to all tables
- New services get read access to their relevant tables
- Change Data Capture (CDC) via Debezium streams changes from the monolith DB to Kafka topics

**Phase 2 — Data Split**
Once a service is fully migrated:
1. Run a one-time data migration script to copy owned tables to the service's dedicated database
2. Switch the service to its own DB (write path)
3. Keep CDC from the monolith for tables not yet migrated that the service needs to read
4. Tombstone the old table in the monolith schema (mark deprecated, then drop after verification)

**Phase 3 — Full Independence**
All services use their own databases. Cross-service data access is API-only. Eventual consistency via Kafka events.

### 4.3 Distributed Transaction Handling

The monolith's two-phase commit (buy → debit account → create order → create holding) is replaced by the **Saga pattern**:

**Order Saga (Choreography)**:
1. Order Service creates order with status `PENDING`
2. Order Service publishes `OrderCreated` event
3. Account Service reserves funds, publishes `FundsReserved`
4. Quote Service records volume update, publishes `QuoteUpdated`
5. Portfolio Service creates holding, publishes `HoldingCreated`
6. Order Service marks order `COMPLETED`

**Compensating transactions** on failure:
- `FundsReservationFailed` → Order Service marks order `CANCELLED`
- `HoldingCreationFailed` → Account Service releases funds

### 4.4 GDPR Data Residency

| Requirement | Implementation |
|---|---|
| EU data residency | Account Service primary database deployed in EU-West Kubernetes cluster. All PII (name, email, address, creditCard) stored only in EU-West. |
| Right to erasure | Account Service exposes `DELETE /accounts/{userId}/gdpr-erase` endpoint. This: (1) deletes account + profile data locally, (2) publishes `AccountErased` event to Kafka, (3) Order Service anonymizes order records (replace userID with hash), (4) Portfolio Service deletes holdings, (5) all services acknowledge erasure within SLA. |
| Data classification | PII fields tagged with `@GdprSensitive` annotation; encrypted at rest with AES-256; access logged for audit. |
| Cross-region reads | Non-PII account data (balance, status) may be cached in other regions. PII is never replicated outside EU-West. |

---

## 5. Real-Time Streaming Architecture

### 5.1 Market Data Pipeline

```
Quote Service ──publish──► Kafka Topic: quote.updates
                                │
                    ┌───────────┼───────────┐
                    │           │           │
              ┌─────▼──┐ ┌─────▼──┐ ┌─────▼──┐
              │US-East │ │EU-West │ │ APAC   │
              │Consumer│ │Consumer│ │Consumer│
              └───┬────┘ └───┬────┘ └───┬────┘
                  │          │          │
              WebSocket  WebSocket  WebSocket
              Fanout     Fanout     Fanout
              Server     Server     Server
```

### 5.2 Latency Design (<100ms intra-region)

| Component | Latency Budget |
|---|---|
| Quote update → Kafka publish | <5ms |
| Kafka cross-region replication (MirrorMaker 2) | <40ms (US↔EU), <60ms (US↔APAC) |
| Kafka consume → WebSocket push | <10ms |
| WebSocket → client | <5ms |
| **Total budget** | **<80ms typical** |

**Key design decisions**:
- Kafka clusters deployed in each region (3 clusters) with MirrorMaker 2 for cross-region replication
- Quote Service writes to local Kafka; MirrorMaker replicates to remote clusters
- WebSocket fanout servers are regional, consuming from local Kafka
- Quote data is read-heavy and tolerates eventual consistency (market data is inherently approximate)
- Redis cache in each region for latest quotes (TTL 500ms) to serve REST requests without DB round-trip

---

## 6. Legacy COBOL Settlement Integration

### 6.1 Adapter Architecture

```
Order Service ──► Kafka: order.for-settlement
                        │
                  ┌─────▼──────────┐
                  │  Settlement    │
                  │  Adapter       │
                  │  (Spring Batch)│
                  └─────┬──────────┘
                        │
                  ┌─────▼──────────┐
                  │  SFTP / MQ     │
                  │  File Drop     │
                  └─────┬──────────┘
                        │
                  ┌─────▼──────────┐
                  │  COBOL         │
                  │  Settlement    │
                  │  System        │
                  └─────┬──────────┘
                        │
                  ┌─────▼──────────┐
                  │  Response File │
                  │  (settled.dat) │
                  └────────────────┘
```

### 6.2 Adapter Details

| Aspect | Design |
|---|---|
| **Technology** | Spring Batch job running on Kubernetes CronJob |
| **Schedule** | End-of-day batch: 6:00 PM ET (matches COBOL system schedule) |
| **Outbound format** | Fixed-width file per COBOL spec (e.g., `TRADE-SETTLE-YYYYMMDD.dat`) with fields: OrderID (10), Symbol (6), Quantity (12), Price (12,2), TradeDate (8), AccountRef (20) |
| **Transport** | SFTP to COBOL system's landing zone (or IBM MQ if available) |
| **Inbound response** | COBOL system produces `SETTLED-YYYYMMDD.dat`; adapter polls/watches for file, parses, publishes `SettlementConfirmed` events to Kafka |
| **Error handling** | Unmatched or failed settlements trigger alerts; orders remain in `PENDING_SETTLEMENT` status; manual reconciliation dashboard |
| **Idempotency** | Each file includes a batch ID; COBOL system ignores duplicate batch IDs |

---

## 7. Kubernetes & Istio Deployment Architecture

### 7.1 Cluster Topology

| Region | Cluster | Services Deployed |
|---|---|---|
| US-East | `dt-us-east` | All services (primary), Kafka, Gateway |
| EU-West | `dt-eu-west` | Account Service (primary for EU users), Quote Service (replica), regional WebSocket fanout, Kafka |
| APAC | `dt-apac` | Quote Service (replica), regional WebSocket fanout, Kafka |

### 7.2 Per-Service Kubernetes Manifest Standards

Every microservice includes:

```yaml
# Health checks
livenessProbe:
  httpGet:
    path: /health/live
    port: 8080
  initialDelaySeconds: 30
  periodSeconds: 10
readinessProbe:
  httpGet:
    path: /health/ready
    port: 8080
  initialDelaySeconds: 10
  periodSeconds: 5

# Resource limits
resources:
  requests:
    cpu: 250m
    memory: 512Mi
  limits:
    cpu: 1000m
    memory: 1Gi
```

### 7.3 Istio Service Mesh Configuration

| Feature | Configuration |
|---|---|
| **Circuit breakers** | `DestinationRule` per service: `maxConnections: 100`, `consecutiveErrors: 5`, `interval: 30s`, `baseEjectionTime: 30s` |
| **Retries** | `VirtualService` retry policy: 2 retries, `5xx` only, per-try timeout 2s |
| **Timeouts** | Quote Service: 1s, Order Service: 5s, Account Service: 3s |
| **mTLS** | `PeerAuthentication` STRICT mode mesh-wide |
| **Rate limiting** | Envoy rate limit: 1000 RPS per service from gateway |

### 7.4 Distributed Tracing (OpenTelemetry)

- **SDK**: OpenTelemetry Java Agent (auto-instrumentation) attached to each service JVM
- **Propagation**: W3C TraceContext headers propagated through Istio sidecar and application code
- **Collector**: OpenTelemetry Collector deployed as DaemonSet, exporting to Jaeger (or Tempo)
- **Custom spans**: Order Saga steps, COBOL adapter batch processing, Kafka produce/consume
- **Trace sampling**: 10% in production, 100% for error traces

---

## 8. Migration Sequencing (Strangler Fig)

### 8.1 Phase Overview

| Phase | Duration | Milestone |
|---|---|---|
| Phase 0: Foundation | Weeks 1–4 | Platform ready, monolith containerized |
| Phase 1: Quote Service | Weeks 5–10 | Quotes served by microservice |
| Phase 2: Account Service | Weeks 11–16 | Accounts + auth served by microservice |
| Phase 3: Order Service | Weeks 17–24 | Orders served by microservice, Saga pattern live |
| Phase 4: Portfolio Service | Weeks 25–28 | Holdings served by microservice |
| Phase 5: Decommission | Weeks 29–32 | Monolith fully retired |

### 8.2 Phase 0: Foundation (Weeks 1–4)

**Objective**: Establish the platform and coexistence infrastructure.

1. **Containerize the monolith**: Package the existing DayTrader 7 EAR into a Docker image with OpenLiberty. Deploy on Kubernetes as-is.
2. **Deploy Istio service mesh**: Install Istio with sidecar injection in the DayTrader namespace.
3. **Deploy Kafka cluster**: 3-broker Kafka cluster in each region with MirrorMaker 2.
4. **Set up API Gateway / Strangler Façade**: Istio VirtualService rules that initially route 100% traffic to the monolith. As services are extracted, rules are updated to route specific paths to new services.
5. **Set up OpenTelemetry**: Collector, Jaeger backend, auto-instrumentation for the monolith.
6. **CI/CD pipelines**: Per-service pipelines (build → test → container image → Helm deploy → canary rollout).
7. **CDC with Debezium**: Connect Debezium to the monolith's database to stream change events to Kafka.

**Coexistence mechanism**:
```
Istio VirtualService:
  /quotes/*  → monolith (100%)    # Will shift to Quote Service in Phase 1
  /accounts/* → monolith (100%)   # Will shift in Phase 2
  /orders/*  → monolith (100%)    # Will shift in Phase 3
  /*         → monolith (100%)    # Catch-all
```

### 8.3 Phase 1: Quote Service Extraction (Weeks 5–10)

**Why first**: Quotes are read-heavy, stateless, have no dependencies on other domains, and are the highest-traffic component. Extracting them first delivers the most scaling benefit with the least risk.

**Steps**:
1. Create Quote Service (Spring Boot / Quarkus) with REST API matching `TradeServices` quote methods
2. Migrate `QuoteDataBean` schema to dedicated `quotes_db`
3. One-time data sync from monolith quotes table
4. Implement CDC: monolith quote writes → Kafka → Quote Service DB (during coexistence)
5. Build real-time streaming pipeline: Quote Service → Kafka `quote.updates` → regional fanout
6. Deploy WebSocket fanout servers in all 3 regions
7. Deploy Redis caches in each region
8. Canary rollout: shift 5% → 25% → 50% → 100% of `/quotes/*` traffic to Quote Service via Istio
9. Verify latency SLAs (<100ms intra-region) in each rollout stage
10. Once at 100%, disable monolith's quote-related code paths

**Rollback plan**: Istio VirtualService reverts to monolith routing. Quote Service DB discarded; monolith DB remains authoritative.

### 8.4 Phase 2: Account Service Extraction (Weeks 11–16)

**Why second**: Account Service is required by Order Service (Phase 3). GDPR compliance must be in place before orders reference accounts cross-service.

**Steps**:
1. Create Account Service with REST API for auth, profile, and account operations
2. Deploy Account Service primary in EU-West cluster (GDPR compliance)
3. Migrate `AccountDataBean` and `AccountProfileDataBean` to `accounts_db` in EU-West
4. Implement GDPR erasure endpoint and `AccountErased` event pipeline
5. Classify PII fields; implement encryption at rest
6. Implement JWT-based authentication (replace servlet session); issue JWTs from Account Service, validate in Istio with RequestAuthentication
7. Canary rollout: shift `/accounts/*`, `/login`, `/register` traffic
8. Integration test: monolith's order operations still work against Account Service's API for balance checks

**GDPR verification**: Conduct erasure dry-run; verify data is purged from all downstream consumers within 72 hours.

### 8.5 Phase 3: Order Service Extraction (Weeks 17–24)

**Why third**: Most complex service due to Saga pattern, JMS→Kafka migration, and COBOL adapter integration. Longest phase.

**Steps**:
1. Create Order Service with REST API for buy/sell/cancel/complete
2. Implement Order Saga (choreography) replacing the monolith's JMS-based two-phase commit:
   - Replace MDB-based `queueOrder` → Kafka producer
   - Replace `completeOrder` EJB call → Saga step consuming from Kafka
3. Migrate `OrderDataBean` to dedicated `orders_db`
4. Build COBOL Settlement Adapter:
   - Spring Batch job consuming from `order.for-settlement` Kafka topic
   - Fixed-width file generation
   - SFTP transport
   - Response file watcher and `SettlementConfirmed` event publisher
5. Integration test end-to-end: buy order → account debit → holding creation → settlement file
6. Canary rollout: shift `/orders/*`, buy/sell endpoints
7. Shadow-mode testing: run Order Service in parallel with monolith, compare results (dual-write verification)

**Compensation testing**: Intentionally inject failures at each Saga step to verify compensating transactions work correctly.

### 8.6 Phase 4: Portfolio Service Extraction (Weeks 25–28)

**Steps**:
1. Create Portfolio Service consuming `OrderCompleted` events from Kafka
2. Migrate `HoldingDataBean` to `portfolio_db`
3. Backfill holdings data from monolith
4. Canary rollout: shift `/portfolio/*`, `/holdings/*` traffic
5. End-to-end verification: complete trade → holding appears in Portfolio Service

### 8.7 Phase 5: Monolith Decommission (Weeks 29–32)

1. Verify zero traffic to monolith via Istio telemetry (monitor for 2 weeks)
2. Remove Debezium CDC connectors
3. Archive monolith database
4. Tear down monolith deployment
5. Clean up Istio routing rules (remove monolith backend)
6. Update documentation and runbooks

---

## 9. Risk Mitigation

### 9.1 Risk Register

| # | Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|---|
| R1 | Saga consistency failures lead to orphaned orders | Medium | High | Comprehensive compensating transactions; dead-letter queues; reconciliation batch job runs hourly |
| R2 | Cross-region Kafka replication exceeds 100ms latency budget | Medium | High | Pre-deploy latency benchmarks; consider dedicated network links; tune Kafka `acks=1` for quote topic (acceptable data loss for market data) |
| R3 | COBOL adapter file format mismatch | Low | High | Schema versioning; extensive integration tests with COBOL team; file format validation before SFTP send |
| R4 | GDPR erasure misses data in a service | Medium | Critical | Erasure event includes correlation ID; each service acknowledges erasure; audit log verifies completeness; automated GDPR compliance test suite |
| R5 | Canary rollout reveals performance regression | Medium | Medium | Automated rollback triggers if p99 latency exceeds 2x baseline or error rate >1% |
| R6 | Data migration causes inconsistency between monolith and microservice DBs | Medium | High | Dual-read verification during canary; reconciliation scripts compare monolith and microservice data nightly |
| R7 | Distributed tracing gaps lose visibility during migration | Low | Medium | Enforce W3C trace context propagation in gateway; CI check that all services include OpenTelemetry agent |
| R8 | JWT migration breaks existing sessions | Medium | Medium | Support both session-based (monolith) and JWT-based (microservice) auth during transition via Istio routing |

### 9.2 Rollback Strategy

Every phase has an independent rollback:
- **Istio traffic shifting** makes rollback instant (update VirtualService weights)
- **Database**: Monolith database is never modified destructively until Phase 5
- **Kafka**: CDC continues to flow during coexistence; rolling back a service just means ignoring its Kafka consumers
- **Maximum blast radius**: One service at a time; failure in one phase does not block other services

---

## 10. Observability & Operations

### 10.1 Monitoring Stack

| Component | Tool |
|---|---|
| Metrics | Prometheus + Grafana (per-service dashboards, Kafka lag, Istio mesh metrics) |
| Logging | Fluentd → Elasticsearch → Kibana (structured JSON logs, correlation IDs) |
| Tracing | OpenTelemetry → Jaeger |
| Alerting | Prometheus Alertmanager → PagerDuty |

### 10.2 Key SLOs

| Service | SLO | Alert Threshold |
|---|---|---|
| Quote Service | p99 latency <50ms, availability 99.95% | p99 >100ms for 5 min |
| Order Service | p99 latency <500ms, availability 99.9% | Error rate >0.5% for 5 min |
| Account Service | p99 latency <200ms, availability 99.9% | p99 >400ms for 5 min |
| Portfolio Service | p99 latency <100ms, availability 99.9% | p99 >200ms for 5 min |
| End-to-end trade | Complete buy in <2s | >3s for 5 min |

### 10.3 Runbook Requirements

Each service must ship with:
- Incident response runbook
- Capacity planning guide
- Dependency map and failure modes
- GDPR data handling procedures
- COBOL adapter troubleshooting (Order Service)

---

## 11. Technology Choices

| Concern | Technology | Rationale |
|---|---|---|
| Service framework | Quarkus (preferred) or Spring Boot | Fast startup for Kubernetes; GraalVM native-image option for Quote Service |
| API style | REST (external), gRPC (inter-service) | REST for backward compatibility; gRPC for low-latency internal calls |
| Database | PostgreSQL 16 | Proven, supports partitioning, encryption at rest, logical replication |
| Messaging | Apache Kafka (Strimzi operator on K8s) | Event streaming, CDC, cross-region replication |
| CDC | Debezium | Proven PostgreSQL CDC; Kafka Connect integration |
| Cache | Redis (Sentinel) | Regional quote caching; session store during auth migration |
| API Gateway | Istio Ingress Gateway + Envoy | Already in the mesh; avoids additional component |
| CI/CD | GitOps with ArgoCD + GitHub Actions | Declarative deployments; automated canary with Argo Rollouts |
| Secret management | HashiCorp Vault | GDPR encryption keys; database credentials; SFTP keys for COBOL adapter |

---

## 12. Team Structure Recommendation

Align teams to services (inverse Conway's Law):

| Team | Owns | Size |
|---|---|---|
| Market Data | Quote Service, streaming pipeline, regional fanout | 4–5 engineers |
| Identity & Compliance | Account Service, GDPR tooling, auth | 3–4 engineers |
| Trading | Order Service, Saga orchestration, COBOL adapter | 5–6 engineers |
| Portfolio | Portfolio Service | 2–3 engineers |
| Platform | Kubernetes, Istio, Kafka, CI/CD, observability | 4–5 engineers |

---

## 13. Success Criteria

| Criterion | Measurement |
|---|---|
| Independent deployability | Each service can be deployed without coordinating with other services |
| Fault isolation | Chaos engineering test: killing Order Service does not affect Quote Service availability |
| Scaling independence | Quote Service scales to 10x baseline load without scaling other services |
| Real-time latency | Quote updates delivered to all 3 regions in <100ms (measured p95) |
| GDPR compliance | Erasure request completes across all services in <72 hours; verified by automated audit |
| Zero downtime | Migration phases complete with 0 minutes of planned downtime; SLO maintained throughout |
| COBOL integration | End-of-day settlement files processed successfully; reconciliation discrepancy rate <0.01% |

---

## Appendix A: API Contract Examples

### Quote Service API
```
GET  /api/v1/quotes/{symbol}          → QuoteDTO
GET  /api/v1/quotes                   → List<QuoteDTO>
PUT  /api/v1/quotes/{symbol}/price    → QuoteDTO
GET  /api/v1/market/summary           → MarketSummaryDTO
WS   /ws/v1/quotes/stream             → real-time quote stream
```

### Account Service API
```
POST /api/v1/accounts/register        → AccountDTO
POST /api/v1/accounts/login           → TokenDTO (JWT)
GET  /api/v1/accounts/{userId}        → AccountDTO
GET  /api/v1/accounts/{userId}/profile → ProfileDTO
PUT  /api/v1/accounts/{userId}/profile → ProfileDTO
DELETE /api/v1/accounts/{userId}/gdpr-erase → 202 Accepted
```

### Order Service API
```
POST /api/v1/orders/buy               → OrderDTO
POST /api/v1/orders/sell              → OrderDTO
GET  /api/v1/orders?userId={id}       → List<OrderDTO>
GET  /api/v1/orders/closed?userId={id} → List<OrderDTO>
DELETE /api/v1/orders/{orderId}       → 204 (cancel)
```

### Portfolio Service API
```
GET  /api/v1/holdings?userId={id}     → List<HoldingDTO>
GET  /api/v1/holdings/{holdingId}     → HoldingDTO
```

## Appendix B: Kafka Topic Design

| Topic | Partitions | Retention | Producers | Consumers |
|---|---|---|---|---|
| `quote.updates` | 12 | 24h | Quote Service | Regional fanout consumers, Redis cache updaters |
| `order.created` | 6 | 7d | Order Service | Account Service (funds reservation) |
| `order.completed` | 6 | 30d | Order Service | Portfolio Service, Settlement Adapter |
| `order.for-settlement` | 3 | 7d | Order Service | COBOL Settlement Adapter |
| `settlement.confirmed` | 3 | 30d | Settlement Adapter | Order Service |
| `account.erased` | 1 | 30d | Account Service | Order Service, Portfolio Service |
| `funds.reserved` | 6 | 7d | Account Service | Order Service (Saga) |
| `funds.reservation-failed` | 3 | 7d | Account Service | Order Service (Saga compensation) |
