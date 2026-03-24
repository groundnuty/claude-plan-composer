# Plan

## DayTrader 7 Monolith-to-Microservices Migration Plan

---

## 1. Executive Summary

This plan decomposes the DayTrader 7 Java EE monolith into five core microservices aligned to bounded contexts, migrated incrementally using the Strangler Fig pattern. The migration addresses real-time market data streaming across 3 regions, GDPR data residency for EU users, legacy COBOL settlement integration, and zero-downtime coexistence on Kubernetes with Istio service mesh.

---

## 2. Current State Analysis

### 2.1 Monolith Structure

The DayTrader 7 application is organized as a single EAR deployment with two primary Maven modules sharing one relational database (Derby/DB2):

| Module | Contents |
|---|---|
| `daytrader-ee7-ejb` | Business logic: `TradeAction`, `TradeServices` interface, 3 implementations (EJB3, Direct JDBC, Session Facade), 5 JPA entities, JMS MDBs |
| `daytrader-ee7-web` | `TradeAppServlet` (MVC controller), JSPs, REST endpoints, WebSocket endpoints |
| `daytrader-ee7-wlpcfg` | Liberty `server.xml`, JNDI, datasource, JMS config |
| `daytrader-ee7` | Parent POM / EAR packaging |
| `sample.daytrader7` | Root aggregator |

### 2.2 JPA Entities & Database Tables

| Entity | Table | Key Relationships |
|---|---|---|
| `AccountDataBean` | `accountejb` | One-to-many → Orders, One-to-one → AccountProfile |
| `AccountProfileDataBean` | `accountprofileejb` | One-to-one → Account |
| `QuoteDataBean` | `quoteejb` | Referenced by Orders and Holdings |
| `OrderDataBean` | `orderejb` | Many-to-one → Account, Many-to-one → Quote, One-to-one → Holding |
| `HoldingDataBean` | `holdingejb` | Many-to-one → Account, Many-to-one → Quote |

### 2.3 Core Operations (TradeServices Interface — 22 methods)

- **Account**: `register`, `login`, `logout`, `getAccountData`, `getAccountProfileData`, `updateAccountProfile`
- **Quote/Market**: `getQuote`, `getAllQuotes`, `createQuote`, `updateQuotePriceVolume`, `getMarketSummary`
- **Order**: `buy`, `sell`, `queueOrder`, `completeOrder`, `cancelOrder`, `orderCompleted`, `getOrders`, `getClosedOrders`
- **Portfolio**: `getHoldings`, `getHolding`
- **Admin**: `resetTrade`

### 2.4 Integration Points

- **JMS**: Asynchronous order processing via MDBs; quote price change publishing
- **WebSockets**: Real-time quote price streaming to UI clients
- **Database**: Single shared relational schema with FK constraints across all entities

---

## 3. Target Microservice Decomposition

### 3.1 Service Boundary Identification (Domain-Driven Design)

Five bounded contexts emerge from the domain analysis:

```
┌─────────────────────────────────────────────────────────────────────┐
│                        API Gateway (Istio Ingress)                  │
├──────────┬──────────┬──────────┬──────────────┬─────────────────────┤
│ Account  │  Quote   │  Order   │  Portfolio   │  Market Summary     │
│ Service  │  Service │  Service │  Service     │  Service            │
├──────────┼──────────┼──────────┼──────────────┼─────────────────────┤
│ Own DB   │  Own DB  │  Own DB  │  Own DB      │  Materialized View  │
└──────────┴──────────┴──────────┴──────────────┴─────────────────────┘
          ↕                ↕              ↕
    ┌───────────┐   ┌───────────┐  ┌──────────────────┐
    │  Event    │   │  Market   │  │  COBOL Settlement │
    │  Bus      │   │  Data     │  │  Adapter          │
    │ (Kafka)   │   │  Stream   │  │                   │
    └───────────┘   └───────────┘  └──────────────────┘
```

### 3.2 Service Definitions

#### Service 1: Account Service
- **Responsibility**: User registration, authentication, profile management, account balances
- **Entities owned**: `AccountDataBean`, `AccountProfileDataBean`
- **API operations**: `register`, `login`, `logout`, `getAccountData`, `getAccountProfileData`, `updateAccountProfile`
- **Database**: PostgreSQL (EU instance for EU users, US instance for others — see §6 GDPR)
- **Technology**: Spring Boot 3 / Quarkus with REST API
- **Events published**: `AccountRegistered`, `AccountUpdated`, `BalanceChanged`
- **Events consumed**: `OrderCompleted` (to update balance)

#### Service 2: Quote Service
- **Responsibility**: Stock quote CRUD, price/volume updates, real-time quote streaming
- **Entities owned**: `QuoteDataBean`
- **API operations**: `getQuote`, `getAllQuotes`, `createQuote`, `updateQuotePriceVolume`
- **Database**: PostgreSQL + Redis cache (read-heavy, cache-friendly)
- **Technology**: Spring Boot 3 / Quarkus with REST + WebSocket/SSE + Kafka producer
- **Events published**: `QuotePriceUpdated` (to Kafka for regional streaming)
- **Scaling**: Horizontal — this is the highest-traffic, read-heavy service
- **Latency**: <100ms within region via regional replicas (see §5)

#### Service 3: Order Service
- **Responsibility**: Buy/sell order lifecycle — creation, queuing, completion, cancellation
- **Entities owned**: `OrderDataBean`
- **API operations**: `buy`, `sell`, `queueOrder`, `completeOrder`, `cancelOrder`, `orderCompleted`, `getOrders`, `getClosedOrders`
- **Database**: PostgreSQL with event outbox table
- **Technology**: Spring Boot 3 / Quarkus with REST + Kafka consumer/producer
- **Events published**: `OrderCreated`, `OrderCompleted`, `OrderCancelled`
- **Events consumed**: `QuotePriceUpdated` (for market orders)
- **Async processing**: Replaces JMS MDB with Kafka consumer groups
- **Scaling**: Horizontal — second highest load during market hours

#### Service 4: Portfolio Service
- **Responsibility**: Holdings management, portfolio valuation
- **Entities owned**: `HoldingDataBean`
- **API operations**: `getHoldings`, `getHolding`
- **Database**: PostgreSQL
- **Technology**: Spring Boot 3 / Quarkus with REST
- **Events consumed**: `OrderCompleted` (to create/remove holdings), `QuotePriceUpdated` (for live valuation)
- **Events published**: `HoldingCreated`, `HoldingLiquidated`

#### Service 5: Market Summary Service
- **Responsibility**: Aggregate market statistics (top gainers/losers, TSIA, volume)
- **Corresponds to**: `getMarketSummary()` and `MarketSummaryDataBean`
- **Database**: Redis (materialized view, rebuilt from events)
- **Technology**: Spring Boot 3 / Quarkus — lightweight, event-driven
- **Events consumed**: `QuotePriceUpdated`, `OrderCompleted`
- **Note**: This is a read-model / CQRS query side

### 3.3 Cross-Cutting Infrastructure Services

| Service | Purpose |
|---|---|
| **API Gateway** | Istio Ingress Gateway — routing, rate limiting, TLS termination |
| **Event Bus** | Apache Kafka (3 clusters: US-East, EU-West, APAC) with MirrorMaker 2 |
| **COBOL Settlement Adapter** | Bridges async event stream to fixed-width file exchange (see §7) |
| **Admin/Benchmark Service** | `resetTrade`, load test orchestration (low priority, migrated last) |
| **Identity Service** | JWT-based auth (extracted from Account Service login) — Keycloak or custom |

---

## 4. Data Strategy

### 4.1 Database-per-Service

Each microservice owns its database schema. No cross-service direct DB access.

| Service | Database | Rationale |
|---|---|---|
| Account | PostgreSQL | Transactional, GDPR audit trail |
| Quote | PostgreSQL + Redis | Read-heavy, cache-friendly |
| Order | PostgreSQL + Outbox | Transactional with reliable event publishing |
| Portfolio | PostgreSQL | Relational holdings data |
| Market Summary | Redis | Materialized aggregate, rebuilt from events |

### 4.2 Breaking Foreign Key Constraints

The monolith's FK relationships span service boundaries:

| FK in Monolith | Migration Strategy |
|---|---|
| `orderejb.ACCOUNT_ACCOUNTID` → `accountejb` | Order Service stores `accountId` as a denormalized field (no FK). Validated via synchronous call or event. |
| `orderejb.QUOTE_SYMBOL` → `quoteejb` | Order Service stores `symbol` as string. Quote data fetched from Quote Service at order time. |
| `orderejb.HOLDING_HOLDINGID` → `holdingejb` | Order Service stores `holdingId` reference. Portfolio Service notified via `OrderCompleted` event. |
| `holdingejb` → `accountejb`, `quoteejb` | Portfolio Service stores `accountId` and `symbol` as denormalized fields. |

### 4.3 Data Consistency Model

**Eventual consistency** via the Transactional Outbox pattern + Kafka:

1. Each service writes to its DB and an `outbox` table in a single local transaction.
2. A Debezium CDC connector (or polling publisher) reads the outbox and publishes to Kafka.
3. Consuming services process events and update their local state.

**Saga pattern** for the buy/sell workflow:

```
Buy Order Saga:
1. Order Service → Create order (status: PENDING)
2. Order Service → Request balance check from Account Service
3. Account Service → Reserve funds (status: RESERVED) → emit BalanceReserved
4. Order Service → Confirm order (status: OPEN) → emit OrderCreated
5. Order Service → Complete order (status: CLOSED) → emit OrderCompleted
6. Account Service → Debit balance → emit BalanceChanged
7. Portfolio Service → Create holding → emit HoldingCreated

Compensation (on failure at any step):
- OrderCancelled → Account Service releases reserved funds
- Account Service failure → Order marked CANCELLED
```

### 4.4 Data Migration

- Use the **Parallel Run** pattern: new service DB populated via CDC from monolith DB during coexistence phase.
- Data synchronization verified via reconciliation jobs comparing record counts and checksums.
- Cutover: once traffic is 100% routed to the microservice, stop CDC sync. The microservice DB becomes the source of truth.

---

## 5. Real-Time Market Data Streaming Architecture

### 5.1 Multi-Region Kafka Topology

```
                    ┌──────────────────┐
                    │   Quote Service   │
                    │   (Primary: US-E) │
                    └────────┬─────────┘
                             │ produce
                    ┌────────▼─────────┐
                    │  Kafka US-East    │
                    │  topic: quotes   │
                    └──┬──────────┬────┘
          MirrorMaker2 │          │ MirrorMaker2
              ┌────────▼───┐  ┌──▼──────────┐
              │ Kafka EU-W  │  │ Kafka APAC  │
              └──────┬──────┘  └──────┬──────┘
                     │ consume         │ consume
              ┌──────▼──────┐  ┌──────▼──────┐
              │ Quote Service│  │ Quote Service│
              │ (EU Replica) │  │(APAC Replica)│
              └─────────────┘  └──────────────┘
```

### 5.2 Latency Budget Breakdown (<100ms within region)

| Hop | Budget | Mechanism |
|---|---|---|
| Quote update → Kafka produce | 5ms | Async batch producer, `linger.ms=5` |
| Kafka replication (within region) | 10ms | ISR replication |
| MirrorMaker2 cross-region | ~60-80ms | Dedicated high-bandwidth links (US→EU ≈70ms, US→APAC ≈80ms) |
| Kafka consume → regional service | 5ms | Consumer poll interval |
| Service → client WebSocket/SSE push | 5-10ms | In-region, low latency |
| **Within-region total** | **<25ms** | Quote Service replica reads local Kafka |
| **Cross-region total** | **<100ms** | MirrorMaker2 + local consume |

### 5.3 Regional Quote Service Deployment

- Each region runs a **read replica** of the Quote Service backed by the regional Kafka cluster.
- Write operations (price updates) are only processed by the primary (US-East) instance.
- Regional replicas serve `getQuote` / `getAllQuotes` from local Redis cache, populated from regional Kafka.
- WebSocket/SSE connections are served by the regional Quote Service instance closest to the client (Istio locality-aware routing).

---

## 6. GDPR Compliance Strategy

### 6.1 Data Residency

```
┌─────────────────────────────────────┐
│         Istio Ingress Gateway        │
│  (geo-routing based on user locale)  │
└───────┬─────────────────┬───────────┘
        │ EU users         │ Non-EU users
┌───────▼───────┐  ┌──────▼────────┐
│ Account Svc   │  │ Account Svc   │
│ (EU-West)     │  │ (US-East)     │
│ ┌───────────┐ │  │ ┌───────────┐ │
│ │ PG EU-West│ │  │ │ PG US-East│ │
│ └───────────┘ │  │ └───────────┘ │
└───────────────┘  └───────────────┘
```

- **Account Service**: EU users' data (PII, account details, profile) stored exclusively in EU-West PostgreSQL.
- **User locale flag**: Set at registration time, stored as metadata. Used for routing decisions.
- **Order Service / Portfolio Service**: EU user orders and holdings stored in EU-West DB instances. Cross-region order routing handled by Istio based on `x-user-region` header propagated via service mesh.

### 6.2 Right to Erasure (Article 17)

**Data Catalog**: Maintain a registry mapping `userId` → services holding PII:

| Service | PII Fields | Erasure Action |
|---|---|---|
| Account Service | fullname, address, email, creditcard, password | Hard delete + anonymize audit log |
| Order Service | userId reference on orders | Pseudonymize: replace userId with hash |
| Portfolio Service | userId reference on holdings | Pseudonymize: replace userId with hash |
| Market Summary Service | None (aggregates only) | No action needed |
| Quote Service | None (market data only) | No action needed |
| Kafka topics | userId in event payloads | Topic compaction + produce tombstone records |

**Erasure Workflow** (choreography):

1. User requests deletion via Account Service API.
2. Account Service emits `UserDeletionRequested` event with `userId`.
3. Each subscribing service processes the event: deletes or pseudonymizes data.
4. Each service emits `UserDataErased` confirmation event.
5. Account Service aggregates confirmations and marks erasure complete.
6. Audit log entry created (without PII) for compliance proof.

### 6.3 Encryption & Access Control

- PII fields encrypted at rest (PostgreSQL TDE or column-level encryption).
- mTLS enforced between all services via Istio.
- RBAC on Kubernetes limits which service accounts can access Account Service endpoints.
- Data access logging via OpenTelemetry for audit trails.

---

## 7. Legacy COBOL Settlement System Integration

### 7.1 Adapter Architecture

```
┌──────────────┐    Kafka     ┌──────────────────┐   SFTP/MQ    ┌──────────────┐
│ Order Service │───────────→│ Settlement Adapter │────────────→│ COBOL System │
│              │  OrderCompleted│                  │ fixed-width  │ (Mainframe)  │
└──────────────┘   events     │  ┌─────────────┐  │   files      └──────┬───────┘
                              │  │ File Builder │  │                     │
                              │  │ (batch)      │  │              ┌──────▼───────┐
                              │  └─────────────┘  │              │ Settlement   │
                              │  ┌─────────────┐  │   response   │ Results      │
                              │  │ File Parser  │←─│←─────────────│ (fixed-width)│
                              │  └──────┬──────┘  │   files      └──────────────┘
                              └─────────│─────────┘
                                        │ SettlementCompleted events
                                        ▼ Kafka
```

### 7.2 Settlement Adapter Service

- **Technology**: Spring Boot with Spring Batch for file generation/parsing.
- **Inbound**: Consumes `OrderCompleted` events from Kafka throughout the trading day. Buffers in local DB.
- **Batch trigger**: Cron job at market close (e.g., 16:30 ET) generates fixed-width settlement file.
- **File format**: Fixed-width fields matching COBOL copybook layout (order ID, symbol, quantity, price, account, settlement date).
- **File delivery**: SFTP to mainframe landing zone (or MQ Series bridge if available).
- **Response processing**: Polls for settlement result files. Parses fixed-width response. Emits `SettlementCompleted` or `SettlementFailed` events.
- **Error handling**: Failed settlements trigger alerts and are queued for next-day retry. Dead letter queue for poison messages.

### 7.3 Anti-Corruption Layer

The adapter implements an Anti-Corruption Layer (ACL) that translates between:
- Modern domain events (JSON, Kafka) ↔ Legacy file format (fixed-width, EBCDIC)
- Microservice entity IDs ↔ Legacy mainframe record keys
- Decimal currency values ↔ COBOL packed-decimal format

---

## 8. Deployment Architecture (Kubernetes + Istio)

### 8.1 Kubernetes Cluster Layout

```
Namespace: daytrader-system
├── istio-system (Istio control plane)
├── daytrader-accounts
│   ├── account-service (Deployment, 2-4 replicas)
│   ├── account-db (StatefulSet, PostgreSQL)
│   └── account-service-hpa (HorizontalPodAutoscaler)
├── daytrader-quotes
│   ├── quote-service (Deployment, 4-8 replicas)
│   ├── quote-db (StatefulSet, PostgreSQL)
│   ├── quote-cache (StatefulSet, Redis Cluster)
│   └── quote-service-hpa
├── daytrader-orders
│   ├── order-service (Deployment, 3-6 replicas)
│   ├── order-db (StatefulSet, PostgreSQL)
│   └── order-service-hpa
├── daytrader-portfolio
│   ├── portfolio-service (Deployment, 2-4 replicas)
│   ├── portfolio-db (StatefulSet, PostgreSQL)
│   └── portfolio-service-hpa
├── daytrader-market
│   ├── market-summary-service (Deployment, 2 replicas)
│   └── market-cache (StatefulSet, Redis)
├── daytrader-settlement
│   ├── settlement-adapter (Deployment, 1 replica)
│   └── settlement-db (StatefulSet, PostgreSQL)
├── daytrader-infra
│   ├── kafka (StatefulSet, 3 brokers)
│   ├── kafka-connect (Deployment, Debezium)
│   ├── schema-registry (Deployment)
│   └── keycloak (Deployment, identity)
└── daytrader-monolith (during migration)
    ├── daytrader-liberty (Deployment, existing monolith)
    └── daytrader-db (StatefulSet, existing DB)
```

### 8.2 Istio Service Mesh Configuration

**Health Checks** (per service):
```yaml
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
  initialDelaySeconds: 15
  periodSeconds: 5
```

**Circuit Breakers** (Istio DestinationRule):
```yaml
apiVersion: networking.istio.io/v1beta1
kind: DestinationRule
metadata:
  name: order-service-cb
spec:
  host: order-service
  trafficPolicy:
    connectionPool:
      tcp:
        maxConnections: 100
      http:
        h2UpgradePolicy: DEFAULT
        http1MaxPendingRequests: 50
        http2MaxRequests: 100
    outlierDetection:
      consecutive5xxErrors: 3
      interval: 30s
      baseEjectionTime: 60s
      maxEjectionPercent: 50
```

**Distributed Tracing** (OpenTelemetry):
- OpenTelemetry Collector deployed as DaemonSet.
- Each service instrumented with OpenTelemetry Java Agent (auto-instrumentation).
- Traces exported to Jaeger/Tempo backend.
- Correlation IDs propagated via `traceparent` header through Istio mesh.

### 8.3 Traffic Routing for Strangler Fig

Istio VirtualService routes traffic between monolith and microservices:

```yaml
apiVersion: networking.istio.io/v1beta1
kind: VirtualService
metadata:
  name: daytrader-quote-routing
spec:
  hosts:
    - daytrader.example.com
  http:
    - match:
        - uri:
            prefix: /api/quotes
      route:
        - destination:
            host: quote-service
          weight: 100    # Start at 0, increase gradually
        - destination:
            host: daytrader-monolith
          weight: 0      # Start at 100, decrease gradually
```

---

## 9. Migration Sequencing (Strangler Fig Pattern)

### 9.1 Phase Overview

```
Phase 0   Phase 1        Phase 2        Phase 3        Phase 4       Phase 5
Infra     Quote Service   Account Svc    Order Service  Portfolio     Cleanup
Setup     Extract         Extract        Extract        + Market Svc  & Decommission
──────────┼───────────────┼──────────────┼──────────────┼─────────────┼──────────
Month 1-2  Month 3-5      Month 5-7      Month 7-10     Month 10-12   Month 12-14
```

### 9.2 Phase 0: Infrastructure Foundation (Months 1–2)

**Objective**: Establish the target platform and tooling.

| Task | Details |
|---|---|
| Kubernetes cluster provisioning | 3 clusters: US-East, EU-West, APAC |
| Istio service mesh installation | Control plane, ingress gateways, mTLS |
| Kafka cluster deployment | 3 regional clusters + MirrorMaker2 |
| CI/CD pipeline setup | GitOps (ArgoCD), container registry, Helm charts |
| OpenTelemetry deployment | Collector, Jaeger/Tempo, Grafana dashboards |
| Containerize monolith | Package existing DayTrader 7 as Docker image on Liberty |
| Deploy monolith to K8s | Run existing monolith in Kubernetes as baseline |
| Schema registry setup | Avro/Protobuf schemas for Kafka events |

**Exit criteria**: Monolith running on Kubernetes with Istio sidecar, Kafka operational, CI/CD functional.

### 9.3 Phase 1: Quote Service Extraction (Months 3–5)

**Rationale**: Lowest coupling to other domains. Read-heavy, highest scaling benefit. No PII (no GDPR complexity). Clear API boundary.

**Steps**:

1. **Build Quote Service** — Spring Boot/Quarkus REST service implementing `getQuote`, `getAllQuotes`, `createQuote`, `updateQuotePriceVolume`, `getMarketSummary` (basic version).
2. **Provision Quote DB** — Migrate `quoteejb` table data to dedicated PostgreSQL. Set up Redis cache.
3. **Dual-write phase** — Monolith writes to both old DB and new Quote DB (via CDC or application-level dual write). Quote Service reads from its own DB.
4. **Shadow traffic** — Route read requests to both monolith and Quote Service. Compare responses (dark launch). Istio mirroring policy.
5. **Canary rollout** — Shift 5% → 25% → 50% → 100% of `/api/quotes` traffic to Quote Service via Istio VirtualService weights.
6. **Regional deployment** — Deploy Quote Service read replicas in EU-West and APAC. Configure Kafka streaming pipeline for real-time quote distribution.
7. **Monolith cleanup** — Remove quote-serving code paths from monolith's routing (monolith still has the data for other services that reference quotes).

**Verification**: Quote latency <100ms p99 within region. Response parity with monolith >99.9%.

### 9.4 Phase 2: Account Service Extraction (Months 5–7)

**Rationale**: Self-contained domain. Required for GDPR compliance (data residency). Moderate coupling.

**Steps**:

1. **Build Account Service** — Implements registration, login, logout, profile CRUD. JWT-based auth (Keycloak integration).
2. **GDPR data partitioning** — EU-West instance for EU users, US-East for others. Geo-routing via Istio.
3. **Provision Account DB** — Migrate `accountejb` and `accountprofileejb` tables. Split by user region.
4. **Auth token migration** — Transition from monolith session-based auth to JWT. Monolith updated to accept JWT tokens (coexistence).
5. **Dual-run verification** — Both monolith and Account Service handle auth. Feature flag to switch.
6. **Right to erasure implementation** — Build erasure workflow, data catalog, audit logging.
7. **Canary rollout** — Gradual traffic shift for `/api/accounts`, `/api/profiles`, `/api/auth` endpoints.

**Verification**: Login latency <200ms p99. GDPR erasure completes across all services within 72 hours.

### 9.5 Phase 3: Order Service Extraction (Months 7–10)

**Rationale**: Most complex domain. Depends on Account and Quote services being available. Saga coordination.

**Steps**:

1. **Build Order Service** — Implements buy, sell, order lifecycle. Replaces JMS MDB with Kafka consumer.
2. **Implement buy/sell saga** — Orchestration-based saga with compensation logic (see §4.3).
3. **Build Settlement Adapter** — COBOL integration layer (see §7). Test with settlement system in parallel.
4. **Provision Order DB** — Migrate `orderejb` table. Set up outbox table for CDC.
5. **Event integration** — Wire `OrderCompleted` events to Account Service (balance updates) and future Portfolio Service.
6. **Dual-run with reconciliation** — Run orders through both monolith and Order Service. Reconcile results nightly.
7. **Canary rollout** — Very gradual: 1% → 5% → 10% → 25% → 50% → 100%. Order processing is the highest-risk migration.
8. **COBOL adapter cutover** — Switch settlement file generation from monolith batch job to Settlement Adapter.

**Verification**: Order completion rate ≥99.95%. No duplicate orders. Settlement files match expected format. Saga compensation works correctly.

### 9.6 Phase 4: Portfolio & Market Summary Services (Months 10–12)

**Rationale**: Portfolio depends on Order Service events. Market Summary is a read-model easily built from events.

**Steps**:

1. **Build Portfolio Service** — Implements `getHoldings`, `getHolding`. Consumes `OrderCompleted` events.
2. **Build Market Summary Service** — Event-driven CQRS read model. Consumes `QuotePriceUpdated` and `OrderCompleted` events.
3. **Provision Portfolio DB** — Migrate `holdingejb` table.
4. **Backfill Portfolio data** — Replay events or bulk import from monolith DB.
5. **Canary rollout** — Shift `/api/holdings`, `/api/market-summary` traffic.

**Verification**: Portfolio values match monolith calculations. Market summary refreshes within 5 seconds of quote changes.

### 9.7 Phase 5: Monolith Decommission (Months 12–14)

1. **Admin/Benchmark Service** — Extract `resetTrade` and benchmarking utilities (low priority).
2. **Remove monolith routing** — All Istio VirtualService weights to 0 for monolith.
3. **Drain monolith connections** — Monitor for any residual traffic.
4. **Decommission monolith database** — Archive and shut down after 30-day observation period.
5. **Remove monolith deployment** — Delete Kubernetes resources.
6. **Web UI migration** — Replace JSP/Servlet UI with modern SPA (React/Angular) consuming microservice APIs. (Can be parallelized with earlier phases.)

---

## 10. Risk Mitigation

### 10.1 Risk Register

| # | Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|---|
| R1 | Data inconsistency during dual-write phase | High | High | Reconciliation jobs, event sourcing with idempotent consumers, compensating transactions |
| R2 | Saga failures causing stuck orders | Medium | High | Saga timeout + compensation. Dead letter queue. Manual intervention dashboard. |
| R3 | Kafka cluster failure causing data loss | Low | Critical | Multi-AZ Kafka deployment. `acks=all`, `min.insync.replicas=2`. Cross-region replication. |
| R4 | Latency budget breach for quote streaming | Medium | Medium | Regional Redis caches. Pre-warm caches. CDN for static data. Performance testing with realistic load. |
| R5 | COBOL settlement adapter format mismatch | Medium | High | Extensive integration testing with mainframe team. Fixed-width format validated against COBOL copybook. Parallel run with monolith batch for 2+ months. |
| R6 | GDPR erasure incomplete across services | Medium | Critical | Central erasure orchestrator with confirmation tracking. Automated compliance audit. Alerting on overdue erasures. |
| R7 | Service mesh overhead impacting latency | Low | Medium | Istio tuning (sidecar resource limits, protocol detection). Performance baseline comparison. |
| R8 | Team skill gap (Java EE → cloud-native) | Medium | Medium | Training sprints. Pair programming. Gradual migration. Keep Liberty option for services if needed. |
| R9 | Monolith code changes during migration | Medium | Medium | Feature freeze on monolith domains being extracted. Minimal bug-fix-only changes. |
| R10 | Database migration data loss | Low | Critical | Blue-green DB deployment. Full backups before each migration. Automated verification scripts. |

### 10.2 Rollback Strategy

Each phase has a clear rollback path:

- **Istio traffic weights**: Shift traffic back to monolith instantly (within seconds).
- **Database**: Monolith DB is kept online and receiving CDC updates until phase is fully validated.
- **Feature flags**: Service-level feature flags allow disabling microservice paths without redeployment.
- **Rollback trigger criteria**: >0.1% error rate increase, >50% latency increase, or any data inconsistency detected by reconciliation.

---

## 11. Observability & Operations

### 11.1 Monitoring Stack

| Tool | Purpose |
|---|---|
| Prometheus + Grafana | Metrics: request rate, error rate, latency (RED), resource utilization |
| Jaeger / Tempo | Distributed tracing (OpenTelemetry) |
| ELK / Loki | Centralized logging |
| PagerDuty / OpsGenie | Alerting and incident management |

### 11.2 Key SLIs/SLOs

| Service | SLI | SLO |
|---|---|---|
| Quote Service | p99 latency (read) | <50ms |
| Quote Service | Availability | 99.99% |
| Order Service | p99 latency (buy/sell) | <500ms |
| Order Service | Order success rate | 99.95% |
| Account Service | p99 latency (login) | <200ms |
| Account Service | Availability | 99.95% |
| Cross-region quote streaming | End-to-end latency | <100ms |

### 11.3 Runbooks

Each service includes runbooks for:
- Circuit breaker tripped (how to investigate, reset)
- Kafka consumer lag exceeding threshold
- Saga stuck in intermediate state
- GDPR erasure SLA breach
- Settlement adapter file delivery failure

---

## 12. Team Structure & Governance

### 12.1 Recommended Team Organization

| Team | Ownership | Size |
|---|---|---|
| Platform Team | Kubernetes, Istio, Kafka, CI/CD, observability | 3-4 engineers |
| Account Team | Account Service, Identity, GDPR compliance | 3-4 engineers |
| Trading Team | Order Service, Portfolio Service, Settlement Adapter | 4-5 engineers |
| Market Data Team | Quote Service, Market Summary Service, streaming | 3-4 engineers |
| Migration Team | Strangler fig coordination, reconciliation, monolith liaison | 2-3 engineers |

### 12.2 Governance

- **API contracts**: OpenAPI 3.0 specs committed to a central API registry. Breaking changes require RFC process.
- **Event schemas**: Avro schemas in Schema Registry with backward compatibility enforced.
- **Architecture Decision Records (ADRs)**: Document all key decisions (service boundaries, tech choices, data patterns).
- **Migration review board**: Weekly sync across teams to review migration progress, risks, and dependencies.

---

## 13. Success Criteria

| Criterion | Metric | Target |
|---|---|---|
| Independent deployability | Each service deployable without coordination | Yes |
| Fault isolation | Quote Service failure does not impact Order Service | Verified via chaos testing |
| Scaling | Quote Service scales to 10x current load | Load tested |
| GDPR compliance | EU data residency verified | Audit passed |
| Settlement integration | End-of-day files processed correctly | 100% accuracy for 30 days |
| Zero downtime | No full platform outage during migration | 0 minutes downtime |
| Quote streaming latency | Within-region update propagation | <100ms p99 |
| Migration duration | Full migration complete | ≤14 months |

---

## Appendix A: Technology Choices Summary

| Concern | Technology |
|---|---|
| Service framework | Spring Boot 3 or Quarkus (team choice per service) |
| Service mesh | Istio 1.20+ |
| Container orchestration | Kubernetes 1.28+ |
| Event streaming | Apache Kafka 3.x |
| Cross-region replication | Kafka MirrorMaker 2 |
| CDC | Debezium |
| Database | PostgreSQL 16 |
| Cache | Redis 7.x |
| Identity | Keycloak |
| Tracing | OpenTelemetry + Jaeger |
| CI/CD | ArgoCD (GitOps) + GitHub Actions |
| API Gateway | Istio Ingress Gateway |
| Schema management | Confluent Schema Registry (Avro) |

## Appendix B: Event Catalog

| Event | Producer | Consumers | Schema |
|---|---|---|---|
| `QuotePriceUpdated` | Quote Service | Order Service, Portfolio Service, Market Summary Service | `{symbol, newPrice, volume, timestamp}` |
| `OrderCreated` | Order Service | Account Service (reserve funds) | `{orderId, userId, symbol, quantity, type, price}` |
| `OrderCompleted` | Order Service | Account Service, Portfolio Service, Settlement Adapter, Market Summary | `{orderId, userId, symbol, quantity, price, holdingId}` |
| `OrderCancelled` | Order Service | Account Service (release funds) | `{orderId, userId, reason}` |
| `BalanceReserved` | Account Service | Order Service | `{userId, orderId, amount}` |
| `BalanceChanged` | Account Service | Portfolio Service | `{userId, newBalance}` |
| `HoldingCreated` | Portfolio Service | — | `{holdingId, userId, symbol, quantity, purchasePrice}` |
| `HoldingLiquidated` | Portfolio Service | — | `{holdingId, userId, symbol, quantity, salePrice}` |
| `UserDeletionRequested` | Account Service | Order Service, Portfolio Service | `{userId, requestTimestamp}` |
| `UserDataErased` | All services | Account Service (aggregator) | `{userId, serviceName, erasureTimestamp}` |
| `SettlementCompleted` | Settlement Adapter | Order Service | `{batchId, settledOrderIds, settlementDate}` |
| `AccountRegistered` | Account Service | — | `{userId, region, timestamp}` |
