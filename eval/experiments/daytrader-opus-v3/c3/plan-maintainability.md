# Plan

## DayTrader 7 Monolith-to-Microservices Migration — Maintainability-Focused Assessment

---

## 1. Executive Summary

This plan decomposes Apache DayTrader 7 from a single-deployment Java EE 7 monolith into independently deployable microservices on Kubernetes with Istio. The plan is assessed through the lens of **maintainability**: modularity, reusability, analyzability, and testability. Every architectural decision is evaluated for its long-term cost of change, coupling implications, and ability to support independent evolution of services.

---

## 2. Current Architecture Analysis

### 2.1 Monolith Structure

The monolith is organized as a Maven multi-module project with a single deployment EAR:

| Module | Responsibility | Key Classes |
|---|---|---|
| `daytrader-ee7-ejb` | Business logic, JPA entities, JMS, EJB session beans | `TradeAction`, `TradeServices` (interface), `TradeSLSBBean` (EJB), `TradeDirect` (JDBC), entity beans |
| `daytrader-ee7-web` | Servlets, JSPs, JSF, WebSockets, REST | `TradeAppServlet`, `TradeScenarioServlet`, `TradeServletAction`, `OrdersAlertFilter`, WebSocket handlers |
| `daytrader-ee7-wlpcfg` | Liberty server config | `server.xml`, JNDI, datasource config |
| `daytrader-ee7` | Parent/assembly POM | EAR packaging |
| `sample.daytrader7` | Root project | Aggregator POM |

### 2.2 Core Interface — `TradeServices`

The `TradeServices` interface is the central coupling point. It defines **all** business operations in a single interface:

- **Market/Quote**: `getMarketSummary()`, `getQuote()`, `getAllQuotes()`, `createQuote()`, `updateQuotePriceVolume()`
- **Trading**: `buy()`, `sell()`, `queueOrder()`, `completeOrder()`, `cancelOrder()`, `orderCompleted()`
- **Portfolio**: `getOrders()`, `getClosedOrders()`, `getHoldings()`, `getHolding()`
- **Account**: `getAccountData()`, `getAccountProfileData()`, `updateAccountProfile()`, `login()`, `logout()`, `register()`
- **Admin**: `resetTrade()`

### 2.3 Entity Model

Five JPA entities share a single relational database:

- `AccountDataBean` — user account (balance, creation date, login count)
- `AccountProfileDataBean` — user profile (name, address, email, credit card)
- `HoldingDataBean` — stock positions (quantity, purchase price, purchase date)
- `OrderDataBean` — trade orders (type, status, open/completion dates, quantity, price, fee)
- `QuoteDataBean` — stock quotes (symbol, company, price, volume, change)

### 2.4 Identified Coupling Problems

| Coupling Type | Location | Maintainability Impact |
|---|---|---|
| **God interface** | `TradeServices` spans 4 bounded contexts | Any change to one domain forces recompilation of all implementations; violates ISP |
| **Shared database** | All 5 entities in one persistence unit | Schema changes cascade across unrelated domains; no independent data evolution |
| **Transactional coupling** | `buy()`/`sell()` update orders, holdings, quotes, and accounts in a single JTA transaction | Cannot extract services without distributed transaction strategy |
| **JMS tight binding** | `TradeBrokerMDB` and `TradeStreamerMDB` share the same deployment | Message contracts are implicit, not versioned |
| **Web-to-EJB coupling** | Servlets directly look up EJBs via JNDI | Presentation layer cannot be deployed or tested independently |

---

## 3. Target Service Decomposition

### 3.1 Bounded Contexts and Service Boundaries

We decompose along **business domain boundaries** identified from the `TradeServices` interface and entity relationships:

```
┌─────────────────────────────────────────────────────────────┐
│                    API Gateway (Istio)                       │
├──────────┬──────────┬──────────┬──────────┬────────────────┤
│ Account  │  Quote   │  Order   │Portfolio │  Market        │
│ Service  │  Service │  Service │ Service  │  Summary Svc   │
├──────────┼──────────┼──────────┼──────────┼────────────────┤
│AccountDB │ QuoteDB  │ OrderDB  │HoldingDB │  (composite)   │
│(Postgres)│ (Redis+  │(Postgres)│(Postgres)│                │
│          │ Postgres)│          │          │                │
└──────────┴──────────┴──────────┴──────────┴────────────────┘
         │                │              │
         │    ┌───────────┘              │
         │    │  ┌───────────────────────┘
         ▼    ▼  ▼
    ┌─────────────────┐    ┌──────────────────────┐
    │  Event Bus       │    │  COBOL Settlement    │
    │  (Kafka)         │◄──►│  Adapter Service     │
    └─────────────────┘    └──────────────────────┘
```

#### Service Definitions

**1. Account Service**
- Operations: `register`, `login`, `logout`, `getAccountData`, `getAccountProfileData`, `updateAccountProfile`
- Entities owned: `AccountDataBean`, `AccountProfileDataBean`
- Database: Dedicated PostgreSQL (EU-resident instance for EU users — see §5.2)
- API: REST + gRPC internal

**2. Quote Service**
- Operations: `getQuote`, `getAllQuotes`, `createQuote`, `updateQuotePriceVolume`, `getMarketSummary` (quote portion)
- Entity owned: `QuoteDataBean`
- Database: PostgreSQL (source of truth) + Redis (read cache, <10ms reads)
- Streaming: Kafka topic `quote.updates` with regional consumers
- API: REST + WebSocket (real-time streaming) + gRPC internal

**3. Order Service**
- Operations: `buy`, `sell`, `queueOrder`, `completeOrder`, `cancelOrder`, `orderCompleted`
- Entity owned: `OrderDataBean`
- Database: Dedicated PostgreSQL
- Messaging: Kafka topics `order.placed`, `order.completed`, `order.cancelled`
- API: REST + gRPC internal

**4. Portfolio Service**
- Operations: `getHoldings`, `getHolding`, `getOrders`, `getClosedOrders`
- Entity owned: `HoldingDataBean`
- Database: Dedicated PostgreSQL
- Consumes events: `order.completed` (to update holdings)
- API: REST + gRPC internal

**5. Market Summary Service** (Composite/Aggregator)
- Operation: `getMarketSummary` (aggregates data from Quote + Portfolio services)
- No owned database — pure aggregation with local cache
- API: REST

**6. COBOL Settlement Adapter**
- Operation: Bridge between event-driven microservices and batch file exchange
- Consumes: `order.completed` events
- Produces: Fixed-width settlement files on schedule
- Ingests: Settlement confirmation files, publishes `settlement.confirmed` events

### 3.2 Maintainability Assessment of Service Boundaries

| Criterion | Assessment | Risk |
|---|---|---|
| **Modularity** | Each service owns exactly one entity aggregate and maps to one bounded context. Changes to account logic cannot affect order processing. | ✅ Low |
| **Reusability** | Quote Service is independently consumable by external systems or future mobile apps. Settlement Adapter is reusable for any COBOL integration. | ✅ Low |
| **Analyzability** | Each service has <2000 LOC of business logic initially. Failure domains are isolated. Distributed tracing via OpenTelemetry enables cross-service analysis. | ✅ Low |
| **Testability** | Each service can be tested with its own database via Testcontainers. No shared state. Contract tests enforce API compatibility. | ✅ Low |
| **Coupling concern** | `buy()`/`sell()` currently span Order + Portfolio + Quote + Account in a single transaction. Decomposition requires saga pattern (see §4.3). This is the highest-risk coupling. | ⚠️ Medium-High |

---

## 4. Data Strategy

### 4.1 Database-per-Service

Each microservice owns its database schema. No service accesses another service's database directly.

**Migration approach**: Use schema splitting — extract tables into service-owned schemas first (within the same database instance), then migrate to separate instances.

| Service | Tables Owned | Database Technology | Rationale |
|---|---|---|---|
| Account | `accountejb`, `accountprofileejb` | PostgreSQL | Relational integrity for financial data; GDPR-friendly encryption at rest |
| Quote | `quoteejb` | PostgreSQL + Redis | Redis for hot-path reads (<10ms); PostgreSQL for durability |
| Order | `orderejb` | PostgreSQL | ACID for order state machine; high write throughput |
| Portfolio | `holdingejb` | PostgreSQL | Relational queries for holdings aggregation |

### 4.2 Event-Driven Data Synchronization

Services that need data from other services use **events**, not direct queries:

- **Order → Portfolio**: `order.completed` event triggers holding creation/removal
- **Order → Account**: `order.completed` event triggers balance adjustment
- **Order → Quote**: `order.placed` event triggers volume update via `updateQuotePriceVolume`
- **Quote → Streaming**: `quote.updated` event fans out to regional Kafka clusters

**Kafka topic schema governance**: All events use Avro schemas registered in a Schema Registry. Schema evolution follows backward-compatible rules only (new optional fields, no field removal). This is critical for maintainability — breaking schema changes are the #1 cause of cascading failures in event-driven systems.

### 4.3 Saga Pattern for Trade Execution

The `buy()` operation currently executes in a single JTA transaction:
1. Debit account balance
2. Create order record
3. Create/update holding
4. Update quote volume

In the microservices architecture, this becomes a **choreography-based saga**:

```
Order Service                Account Service              Portfolio Service         Quote Service
     │                            │                            │                       │
     │──order.placed─────────────►│                            │                       │
     │                            │──balance.reserved──────────►                       │
     │                            │                            │                       │
     │◄─────────────balance.ok────│                            │                       │
     │                            │                            │                       │
     │──order.executing──────────────────────────────────────────────────────────────►│
     │                            │                            │                       │
     │◄─────────────────────────────────────────────────────────────quote.updated─────│
     │                            │                            │                       │
     │──order.completed──────────────────────────────────────►│                       │
     │                            │                            │──holding.created──►   │
     │                            │                            │                       │
```

**Compensating transactions**: If any step fails, the saga publishes compensation events (e.g., `balance.release` if portfolio update fails).

**Maintainability concern — choreography vs. orchestration**: We choose choreography (event-driven) over orchestration (central coordinator) because:
- No single service becomes a God orchestrator (avoids re-creating the monolith coupling)
- Each service only knows about its own compensating actions
- **Risk**: Choreography makes the overall flow harder to visualize. **Mitigation**: Enforce saga flow documentation as code (saga state diagrams in each service repo) + distributed tracing with saga correlation IDs.

### 4.4 GDPR Data Residency and Right to Erasure

**Data residency**:
- Account Service deploys a dedicated PostgreSQL instance in EU-West for EU users
- Routing decision based on user registration region, stored as metadata in a lightweight global user-region mapping table in the API Gateway layer
- Non-EU services never persist EU PII — they receive only opaque user IDs

**Right to erasure (cross-service)**:
- Account Service publishes `user.erasure.requested` event
- All services holding user-linked data (Order, Portfolio) subscribe and purge within 72 hours
- Each service publishes `user.erasure.completed` event
- Account Service aggregates confirmations and marks erasure as complete
- **Audit log**: A separate compliance log (append-only, encrypted) records erasure events for regulatory proof

**Maintainability assessment**: The erasure fan-out pattern introduces coupling — every new service that stores user data must subscribe to `user.erasure.requested`. **Mitigation**: Create a shared library/SDK (`daytrader-gdpr-commons`) that provides a standard erasure handler interface. New services import this library and implement the interface. CI/CD pipeline includes a check that any service with user-data annotations implements the erasure handler.

---

## 5. Deployment Architecture

### 5.1 Kubernetes + Istio Topology

```
┌───────────────────────── Kubernetes Cluster ──────────────────────────┐
│                                                                       │
│  ┌─────────────────── Istio Service Mesh ──────────────────────┐     │
│  │                                                              │     │
│  │  ┌─────────┐ ┌─────────┐ ┌─────────┐ ┌─────────┐          │     │
│  │  │Account  │ │ Quote   │ │ Order   │ │Portfolio│          │     │
│  │  │Service  │ │ Service │ │ Service │ │ Service │          │     │
│  │  │ (2 pods)│ │(4 pods) │ │(3 pods) │ │ (2 pods)│          │     │
│  │  └────┬────┘ └────┬────┘ └────┬────┘ └────┬────┘          │     │
│  │       │           │           │           │                │     │
│  │  ┌────┴────┐ ┌────┴────┐ ┌────┴────┐ ┌────┴────┐          │     │
│  │  │Envoy    │ │Envoy    │ │Envoy    │ │Envoy    │          │     │
│  │  │Sidecar  │ │Sidecar  │ │Sidecar  │ │Sidecar  │          │     │
│  │  └─────────┘ └─────────┘ └─────────┘ └─────────┘          │     │
│  │                                                              │     │
│  │  ┌───────────────┐  ┌───────────────┐  ┌────────────────┐  │     │
│  │  │Market Summary │  │COBOL Adapter  │  │Monolith (legacy│  │     │
│  │  │Service (2)    │  │Service (1)    │  │during migration│  │     │
│  │  └───────────────┘  └───────────────┘  └────────────────┘  │     │
│  └──────────────────────────────────────────────────────────────┘     │
│                                                                       │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────────────────┐   │
│  │Kafka Cluster │  │PostgreSQL    │  │Redis Cluster             │   │
│  │(3 brokers)   │  │Operator      │  │(Quote cache)             │   │
│  └──────────────┘  └──────────────┘  └──────────────────────────┘   │
└───────────────────────────────────────────────────────────────────────┘
```

### 5.2 Per-Service Configuration

Each service includes:

| Concern | Implementation | Maintainability Benefit |
|---|---|---|
| **Health checks** | `/health/live` (liveness), `/health/ready` (readiness), `/health/started` (startup) | Kubernetes auto-restarts unhealthy pods; no manual intervention |
| **Circuit breaker** | Istio `DestinationRule` with outlier detection (5xx threshold: 3, interval: 30s, ejection: 60s) | Failure in Order Service doesn't cascade to Quote Service |
| **Distributed tracing** | OpenTelemetry SDK auto-instrumented; Jaeger backend | Any latency issue is traceable across service boundaries |
| **Rate limiting** | Istio `EnvoyFilter` per-service | Quote Service (high traffic) protected from abuse |
| **mTLS** | Istio PeerAuthentication STRICT mode | Zero-trust network; no service impersonation |

### 5.3 Real-Time Streaming Architecture (Multi-Region)

```
                    US-East DC                EU-West DC               APAC DC
                   ┌──────────┐            ┌──────────┐            ┌──────────┐
                   │ Kafka    │            │ Kafka    │            │ Kafka    │
                   │ Cluster  │◄──Mirror──►│ Cluster  │◄──Mirror──►│ Cluster  │
                   │ (source) │  Maker     │ (replica)│  Maker     │ (replica)│
                   └────┬─────┘            └────┬─────┘            └────┬─────┘
                        │                       │                       │
                   ┌────┴─────┐            ┌────┴─────┐            ┌────┴─────┐
                   │ Quote    │            │ Quote    │            │ Quote    │
                   │ Streaming│            │ Streaming│            │ Streaming│
                   │ Gateway  │            │ Gateway  │            │ Gateway  │
                   └──────────┘            └──────────┘            └──────────┘
```

- **Kafka MirrorMaker 2** replicates `quote.updates` topic across regions
- Each region runs a **Quote Streaming Gateway** (WebSocket server) that consumes from the local Kafka cluster
- **Latency budget**: Kafka cross-region replication adds ~30-50ms; local WebSocket fanout adds ~5-10ms; total well within 100ms budget
- **Maintainability**: Each regional gateway is the same Docker image with region-specific config (ConfigMap). No region-specific code branches.

### 5.4 COBOL Settlement Adapter Design

```
┌──────────────────────────────────────────────────────┐
│                 Settlement Adapter Service            │
│                                                      │
│  ┌──────────────┐  ┌─────────────┐  ┌────────────┐ │
│  │Kafka Consumer│  │File         │  │SFTP/MQ     │ │
│  │(order.       │─►│Formatter    │─►│Writer      │ │
│  │ completed)   │  │(fixed-width)│  │            │ │
│  └──────────────┘  └─────────────┘  └────────────┘ │
│                                                      │
│  ┌──────────────┐  ┌─────────────┐  ┌────────────┐ │
│  │SFTP/MQ      │  │File Parser  │  │Kafka       │ │
│  │Reader       │─►│(fixed-width)│─►│Producer    │ │
│  │             │  │             │  │(settlement.│ │
│  └──────────────┘  └─────────────┘  │ confirmed) │ │
│                                      └────────────┘ │
└──────────────────────────────────────────────────────┘
```

**Design decisions for maintainability**:
- **File format defined as code**: Fixed-width field definitions are in a declarative YAML config, not hardcoded. When COBOL layouts change, only config changes — no recompilation.
- **Idempotency**: Each settlement file includes a batch ID. Reprocessing the same file is a no-op.
- **Testability**: The adapter can be tested with sample fixed-width files in CI without the actual COBOL system. A mock SFTP server in tests validates file format compliance.
- **Isolation**: The adapter is the only service that knows about the COBOL system. All other services interact via Kafka events. If the settlement system is replaced, only this adapter changes.

---

## 6. Migration Sequencing (Strangler Fig)

### 6.1 Phased Extraction Order

The extraction order is driven by **coupling analysis** (lowest coupling first) and **business value** (highest scaling need first):

| Phase | Duration | Service Extracted | Rationale | Risk |
|---|---|---|---|---|
| **Phase 0** | 2 weeks | Infrastructure setup | Kubernetes, Istio, Kafka, CI/CD pipelines, OpenTelemetry | Low |
| **Phase 1** | 4 weeks | **Quote Service** | Lowest coupling to other domains; highest scaling need; read-heavy; no transactional coupling with accounts | Low |
| **Phase 2** | 3 weeks | **Account Service** | Self-contained auth/profile domain; needed for GDPR compliance work | Low-Medium |
| **Phase 3** | 6 weeks | **Order Service** | Highest complexity — saga pattern for buy/sell; requires Account + Quote to be extracted first | High |
| **Phase 4** | 4 weeks | **Portfolio Service** | Depends on Order events for holding updates; extract after Order stabilizes | Medium |
| **Phase 5** | 3 weeks | **Market Summary Service** + **Settlement Adapter** | Composite service requires Quote + Portfolio; Adapter bridges to COBOL | Low-Medium |
| **Phase 6** | 4 weeks | Monolith decommission | Remove legacy routing, final data migration, decommission EAR | Medium |

**Total estimated duration**: ~26 weeks (6.5 months)

### 6.2 Strangler Fig Routing with Istio

During each phase, Istio VirtualService rules route traffic:

```yaml
# Phase 1 example: Quote Service extraction
apiVersion: networking.istio.io/v1beta1
kind: VirtualService
metadata:
  name: quote-routing
spec:
  hosts:
  - daytrader.example.com
  http:
  - match:
    - uri:
        prefix: /api/quotes
    route:
    - destination:
        host: quote-service    # New microservice
      weight: 10
    - destination:
        host: monolith-legacy  # Existing monolith
      weight: 90
```

Traffic shifts: 10% → 25% → 50% → 90% → 100% over the phase duration, validated by comparing response bodies between old and new implementations (shadow testing).

### 6.3 Data Migration Per Phase

For each extracted service:

1. **Dual-write phase**: Monolith writes to both old shared DB and new service DB (via sync Kafka event)
2. **Backfill**: Historical data migrated via batch job to new service DB
3. **Validation**: Automated comparison of query results between old and new DB
4. **Cutover**: Monolith stops writing to extracted tables; new service is sole owner
5. **Cleanup**: Drop extracted tables from monolith DB after 2-week grace period

**Maintainability concern**: Dual-write introduces temporal coupling and eventual consistency bugs. **Mitigation**: Each dual-write phase is time-boxed to 2 weeks max. Automated reconciliation jobs run hourly to detect drift.

---

## 7. Maintainability Deep-Dive: Coupling Analysis and Risks

### 7.1 Tight Coupling Hotspots

| Hotspot | Current State | Target State | Residual Risk |
|---|---|---|---|
| `TradeServices` God interface | Single interface, 22 methods, 4 domains | Split into 4 domain-specific interfaces (`QuoteOperations`, `OrderOperations`, `AccountOperations`, `PortfolioOperations`) | Services still need to know about each other's event schemas. **Mitigation**: Schema Registry with compatibility checks. |
| `buy()`/`sell()` cross-domain transaction | Single JTA transaction across 4 tables | Choreography saga across 4 services | Saga failure modes are complex. **Mitigation**: Saga state tracking, dead letter queues, manual intervention dashboard. |
| `OrdersAlertFilter` in web layer | Filter queries orders directly from EJB | Filter calls Order Service API via gateway | Added network hop and latency. **Mitigation**: WebSocket push for order alerts instead of polling. |
| `TradeBuildDB` (test data generator) | Directly inserts into all 5 tables | Must call 4 service APIs to create test data | Test data setup becomes slower and more complex. **Mitigation**: Each service exposes a `/test/seed` endpoint (disabled in production). |

### 7.2 Unclear Boundaries to Resolve

1. **Market Summary**: Currently `getMarketSummary()` joins across quotes and holdings tables. In microservices, this becomes a composite query across Quote and Portfolio services. **Decision**: Market Summary Service caches and refreshes every 15 seconds. This is acceptable for a summary view but the cache TTL must be configurable per deployment.

2. **Order ↔ Holding lifecycle**: When an order completes, a holding is created or updated. Currently atomic. In microservices, a completed order event may be processed with delay. **Decision**: Portfolio Service must handle late-arriving events and reconcile. Idempotent event handlers are mandatory.

3. **Login/Authentication boundary**: `login()` is in Account Service but every other service needs to validate the user. **Decision**: Account Service issues a JWT on login. All other services validate the JWT locally (no call back to Account Service). Token validation is a shared library, not a service call — this prevents Account Service from becoming a runtime bottleneck.

### 7.3 Decisions That Will Be Expensive to Change Later

| Decision | Lock-in Cost | Recommendation |
|---|---|---|
| **Kafka as event bus** | High — all services depend on Kafka APIs and topic schemas | Accept this — Kafka is the right choice for the streaming + eventing requirements. Mitigate by wrapping Kafka client in a thin abstraction layer per service. |
| **Choreography over orchestration for sagas** | Medium — switching to orchestration later requires a new coordinator service and rewiring events | Accept for initial migration. If saga complexity exceeds 5 services, revisit with orchestration for the most complex flows only. |
| **PostgreSQL for all services** | Low — each service owns its DB; can migrate individually to a different store later | Good polyglot persistence readiness. |
| **Avro for event schemas** | Medium — all producers/consumers must use Avro tooling | Accept — schema evolution support is worth the tooling cost. Enforce via CI schema compatibility checks. |
| **Redis for quote caching** | Low — cache is a performance optimization, not a data store. Can swap to Memcached or remove entirely. | Good isolation. |
| **gRPC for internal communication** | Medium — requires protobuf schema management alongside Avro event schemas | Consider using Avro for both events and gRPC (via Avro-to-protobuf bridge), OR standardize on one schema format. **Recommendation**: Use REST for internal sync calls in Phase 1-2, introduce gRPC only for latency-critical paths (Quote reads) in Phase 3+. |

---

## 8. Shared Libraries and Reusability Strategy

### 8.1 Shared Library Inventory

| Library | Contents | Consumers | Risk |
|---|---|---|---|
| `daytrader-common-events` | Avro schema definitions for all Kafka events | All services | Changes here affect all services. **Mitigation**: Semantic versioning; backward-compatible changes only; separate packages per domain. |
| `daytrader-gdpr-commons` | Erasure handler interface, PII annotation, audit logger | Account, Order, Portfolio | Must be kept minimal. If it grows beyond erasure, split. |
| `daytrader-observability` | OpenTelemetry config, health check base classes, metrics exporter | All services | Low change frequency. Pin to specific versions. |
| `daytrader-test-support` | Testcontainers configs, Kafka test harness, mock data factories | All services (test scope only) | Test-only dependency; lower risk. |

### 8.2 Anti-Pattern to Avoid: Distributed Monolith via Shared Libraries

**Critical rule**: Shared libraries must contain **cross-cutting concerns only** (observability, security, event schemas). Business logic must NEVER be in a shared library. If two services need the same business logic, that's a signal the service boundary is wrong.

**Enforcement**: CI pipeline rejects any shared library PR that imports domain-specific entity classes.

---

## 9. Testing Strategy

### 9.1 Testing Pyramid Per Service

```
                    ┌───────────┐
                    │  E2E      │  ← 5% — Full saga flows, COBOL adapter
                    │  Tests    │    Run nightly, not on every PR
                    ├───────────┤
                    │ Contract  │  ← 15% — Pact/Spring Cloud Contract
                    │ Tests     │    Verify API + event schema compatibility
                    ├───────────┤
                    │Integration│  ← 30% — Testcontainers (DB, Kafka)
                    │ Tests     │    Per-service, run on every PR
                    ├───────────┤
                    │  Unit     │  ← 50% — Pure business logic
                    │  Tests    │    Fast, no I/O
                    └───────────┘
```

### 9.2 Contract Testing for Maintainability

Contract tests are the **most important maintainability safeguard** in a microservices architecture. They prevent the "works on my machine, breaks in production" problem when services evolve independently.

- **API contracts**: Each service publishes an OpenAPI spec. Consumer services write contract tests against it. Breaking changes are detected before merge.
- **Event contracts**: Each Kafka event has an Avro schema. Schema Registry enforces backward compatibility. Consumer services write deserialization tests against published schemas.
- **COBOL file contracts**: The Settlement Adapter includes file format validation tests. Sample files are versioned in the repo.

### 9.3 Chaos Testing

After Phase 3 (Order Service extraction), introduce:
- **Istio fault injection**: 5% of requests to Order Service get 500 errors → verify circuit breaker activates and Quote/Account Services remain healthy
- **Kafka partition leader failover**: Kill a Kafka broker → verify events are not lost and sagas recover
- **Database failover**: Trigger PostgreSQL failover → verify services reconnect and no data loss

---

## 10. Observability and Analyzability

### 10.1 Distributed Tracing Design

Every service propagates trace context via W3C TraceContext headers. Key spans:

| Trace | Spans Involved | SLO |
|---|---|---|
| `quote.get` | Gateway → Quote Service → Redis/PostgreSQL | p99 < 50ms |
| `order.buy` | Gateway → Order → Account → Portfolio → Quote (saga) | p99 < 500ms |
| `market.summary` | Gateway → Market Summary → Quote + Portfolio | p99 < 200ms |
| `settlement.batch` | Adapter → File write → SFTP | Complete within 30min of batch trigger |

### 10.2 Service-Level Dashboards

Each service exposes Prometheus metrics:
- `request_duration_seconds` (histogram, by endpoint)
- `saga_step_duration_seconds` (histogram, by saga type and step)
- `kafka_consumer_lag` (gauge, by topic and consumer group)
- `circuit_breaker_state` (gauge: 0=closed, 1=half-open, 2=open)

Grafana dashboards per service + a cross-service saga dashboard.

---

## 11. Risk Mitigation Matrix

| Risk | Likelihood | Impact | Mitigation | Owner |
|---|---|---|---|---|
| Saga data inconsistency during buy/sell | High | High | Dead letter queue + reconciliation job + manual intervention UI | Order Service team |
| GDPR erasure missed in new service | Medium | High | `daytrader-gdpr-commons` library + CI check for user-data services | Platform team |
| Kafka MirrorMaker lag exceeds 100ms SLA | Medium | Medium | Monitor replication lag; fallback to direct cross-region API call for stale quotes | Quote Service team |
| Monolith and microservice data drift during dual-write | High | Medium | Hourly reconciliation job; time-box dual-write to 2 weeks | Migration team |
| COBOL settlement file format changes | Low | High | Declarative YAML format definition; adapter has no other business logic to break | Adapter team |
| Distributed monolith via shared libraries | Medium | High | CI rejects business logic in shared libs; quarterly dependency audit | Platform team |
| Team cognitive overload during migration | Medium | Medium | Extract one service at a time; monolith team splits gradually (see §12) | Engineering management |

---

## 12. Team Topology Recommendation

| Service | Suggested Team | Reasoning |
|---|---|---|
| Quote Service | Extract first, assign 2 engineers from monolith team | Lowest coupling; good first extraction to build team skills |
| Account Service | 2 engineers + 1 security specialist | GDPR requirements need security expertise |
| Order Service | 3 engineers (most complex) | Saga pattern, highest business risk |
| Portfolio Service | 2 engineers (can overlap with Order team initially) | Strong dependency on Order events |
| Market Summary + Settlement Adapter | 1-2 engineers | Low complexity; adapter is isolated |
| Platform/SRE | 2 engineers | Kubernetes, Istio, Kafka, CI/CD, observability |

**Key principle**: Teams own services end-to-end (build, deploy, operate). Conway's Law is an asset when boundaries are clean.

---

## 13. Summary Checklist

- [ ] Phase 0: Kubernetes cluster, Istio mesh, Kafka cluster, CI/CD pipelines, OpenTelemetry collector operational
- [ ] Phase 1: Quote Service extracted, serving 100% of quote traffic, Redis cache warm, WebSocket streaming to 3 regions
- [ ] Phase 2: Account Service extracted, GDPR data residency enforced, JWT-based auth operational
- [ ] Phase 3: Order Service extracted, saga pattern for buy/sell validated, circuit breakers tested
- [ ] Phase 4: Portfolio Service extracted, event-driven holding updates reconciled
- [ ] Phase 5: Market Summary Service aggregating from microservices, Settlement Adapter processing batch files
- [ ] Phase 6: Monolith EAR decommissioned, legacy database tables dropped, all traffic through microservices
- [ ] Contract tests covering all service APIs and Kafka event schemas
- [ ] Chaos testing validating fault isolation between services
- [ ] GDPR erasure flow tested end-to-end across all user-data services
- [ ] <100ms quote update latency validated in all 3 regions
- [ ] COBOL adapter tested with production-format settlement files
