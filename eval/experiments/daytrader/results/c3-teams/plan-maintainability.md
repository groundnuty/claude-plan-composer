# Plan

## Apache DayTrader 7: Monolith-to-Microservices Migration Plan

**Focus lens: Maintainability** — modularity, reusability, analyzability, testability

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Current Architecture Analysis](#2-current-architecture-analysis)
3. [Service Decomposition Strategy](#3-service-decomposition-strategy)
4. [Data Strategy](#4-data-strategy)
5. [Deployment Approach — Strangler Fig](#5-deployment-approach--strangler-fig)
6. [Cross-Cutting Concerns](#6-cross-cutting-concerns)
7. [Constraint Implementation Plans](#7-constraint-implementation-plans)
8. [Implementation Sequencing](#8-implementation-sequencing)
9. [Risk Mitigation](#9-risk-mitigation)
10. [Maintainability Assessment](#10-maintainability-assessment)
11. [Decision Log](#11-decision-log)

---

## 1. Executive Summary

DayTrader 7 is a Java EE 7 benchmark application whose bounded domains — accounts, portfolios, quotes, orders, and market simulation — are well-understood but deeply entangled at the data layer (shared relational schema) and at the invocation layer (in-process EJB calls). The migration goal is not merely decomposition; it is to produce a system that can be safely changed, independently tested, and incrementally evolved by separate teams under real-world constraints: GDPR residency, sub-100 ms streaming latency, a COBOL settlement bridge, and zero-downtime delivery.

This plan takes a **strangler fig + branch-by-abstraction** approach, carving services out of the monolith in priority order — highest independent-scaling value first — while keeping the platform live throughout. Each phase produces a deployed, tested microservice with a clear API contract and an isolated data store, not merely an extracted module.

---

## 2. Current Architecture Analysis

### 2.1 Module Dependency Map

```
sample.daytrader7
  └─ daytrader-ee7 (parent POM)
       ├─ daytrader-ee7-ejb        ← domain logic, JPA entities
       │    ├─ TradeAction (facade) — routes all business calls
       │    ├─ TradeSLSB           — stateless session bean
       │    ├─ MarketSummarySMDB   — message-driven bean for market events
       │    └─ JPA entities: AccountDataBean, HoldingDataBean,
       │                     OrderDataBean, QuoteDataBean
       ├─ daytrader-ee7-web        ← UI + REST + servlet dispatch
       │    ├─ TradeServletAction  — HTTP→EJB adapter
       │    ├─ TradeConfigServlet  — runtime config/benchmark reset
       │    ├─ JAX-RS resources    — /rest/* endpoints
       │    └─ JSP views
       └─ daytrader-ee7-wlpcfg    ← Liberty config (server.xml, datasource)
```

### 2.2 Coupling Hotspots

| Hotspot | Description | Maintainability Impact |
|---------|-------------|------------------------|
| `TradeAction` god-facade | Single class dispatches buy/sell/quote/account/portfolio. Any touch risks cascading regression. | HIGH — changes require understanding all 6 domains |
| Shared JPA schema | All entities in one schema, FK constraints across domains (Order→Account, Order→Quote, Holding→Account). | HIGH — schema migration must coordinate all services |
| `TradeSLSB` transaction scope | A single `@TransactionAttribute(REQUIRED)` wraps buy→debit→create-order→update-holding in one DB transaction. | HIGH — extracting order processing requires distributed tx or saga |
| `MarketSummarySMDB` | MDB updates quote aggregates synchronously inside trade flow. | MEDIUM — hidden coupling between Order and Quote domains |
| `TradeConfigServlet` / benchmark reset | Runtime state mutation shared across all domains. | MEDIUM — makes services stateful in ways that break independent deployment |
| JSP views coupled to EJB DTOs | Views reference JPA entity classes directly (not VOs). | LOW-MEDIUM — affects Web layer extraction |

### 2.3 Domain Boundary Candidates

Based on cohesion analysis of DayTrader's EJB facades:

| Service | Core Responsibilities | Shared Data Risk |
|---------|-----------------------|-----------------|
| **Account Service** | Register, login, profile update, GDPR erasure | Account table; FKs from Order, Holding |
| **Portfolio Service** | Holdings CRUD, portfolio valuation | Holding table; FK to Account, Quote |
| **Quote Service** | Price lookup, market summary, streaming updates | Quote table; read by Order and Portfolio |
| **Order Service** | Buy/sell order lifecycle, transaction coordination | Order table; FK to Account, Holding, Quote |
| **Market Simulation Service** | Populate quotes, simulate market activity | Writes Quote table; benchmark-only |
| **Settlement Adapter** | COBOL bridge, end-of-day batch file exchange | Reads completed orders |
| **API Gateway / BFF** | Route, aggregate, auth (replaces Web module) | None — stateless |

---

## 3. Service Decomposition Strategy

### 3.1 Guiding Principles

1. **One database per service** — no shared schema after migration. Foreign key constraints are replaced by eventual consistency contracts or synchronous API calls where strong consistency is required.
2. **Defined API contracts first** — OpenAPI 3.1 specs are authored and reviewed before implementation begins for each service. Contract tests (Pact) are established before extracting the service.
3. **Anti-corruption layer (ACL) at every integration point** — services translate between their own domain model and the shared/legacy model. No service leaks its internal entity types.
4. **Event-driven for read-side propagation** — quote prices, portfolio valuations, and order status updates are propagated via an event bus (Apache Kafka). Services maintain their own read models.
5. **Saga pattern for distributed transactions** — the buy/sell flow that currently executes in a single JPA transaction becomes a choreography-based saga (see §3.3).

### 3.2 Service Contracts

#### Quote Service
```
GET  /v1/quotes/{symbol}            → QuoteDTO {symbol, price, change, ...}
GET  /v1/quotes?symbols=X,Y,Z       → List<QuoteDTO>
GET  /v1/quotes/market-summary      → MarketSummaryDTO
SSE  /v1/quotes/stream              → text/event-stream of QuoteUpdateEvent
POST /v1/quotes/_simulate           → (internal, simulation only)
```

#### Account Service
```
POST /v1/accounts                   → AccountDTO (register)
GET  /v1/accounts/{userId}          → AccountDTO
PUT  /v1/accounts/{userId}          → AccountDTO (profile update)
POST /v1/accounts/{userId}/login    → SessionToken
POST /v1/accounts/{userId}/logout   → 204
DELETE /v1/accounts/{userId}        → 204 (GDPR erasure trigger)
```

#### Portfolio Service
```
GET  /v1/portfolios/{userId}        → PortfolioDTO {holdings, totalValue}
GET  /v1/portfolios/{userId}/holdings → List<HoldingDTO>
```

#### Order Service
```
POST /v1/orders/buy                 → OrderDTO (async; returns OPEN order)
POST /v1/orders/sell                → OrderDTO
GET  /v1/orders/{orderId}           → OrderDTO
GET  /v1/orders?userId=X&status=Y  → List<OrderDTO>
```

#### Settlement Adapter
```
POST /v1/settlement/trigger         → (internal) initiates batch export
GET  /v1/settlement/status          → BatchRunDTO
```

### 3.3 Order Processing Saga

The monolith wraps the buy flow in a single ACID transaction. After decomposition, the saga ensures atomicity without distributed locks:

```
Client → Order Service: POST /orders/buy
  Order Service: create Order(OPEN) → emit OrderCreated event
  Account Service: consume OrderCreated → debit account → emit AccountDebited
  Portfolio Service: consume AccountDebited → create Holding → emit HoldingCreated
  Order Service: consume HoldingCreated → set Order(COMPLETED) → emit OrderCompleted
  Quote Service: consume OrderCompleted → update volume stats

Compensating path (any step failure):
  → emit OrderFailed
  Account Service: consume OrderFailed → credit account back (if already debited)
  Portfolio Service: consume OrderFailed → remove Holding (if created)
  Order Service: set Order(CANCELLED)
```

**Saga state machine** is owned by Order Service. It persists saga state in its own DB so recovery after crash is deterministic.

**Maintainability note**: The saga is expressed as an explicit state machine (e.g., using a finite automaton library or a simple enum + transition table) rather than distributed if/else logic. This makes the flow analyzable — you can read the saga transitions without tracing Kafka consumers across repositories.

### 3.4 Quote Streaming Architecture

Quotes are written by Market Simulation Service and the Order Service (post-trade price impact). They flow to clients via:

```
Market Simulation / Order Service
    → Kafka topic: quote.price.updated (keyed by symbol)
    → Quote Service (consumer, updates its DB + in-memory cache)
    → SSE endpoint /v1/quotes/stream (per-region fan-out)
    → Istio ingress → clients
```

Regional fan-out uses a Kafka MirrorMaker 2 cluster replication topology:
- Primary: US-East (writes originate here)
- Replicated to: EU-West, APAC (lag target: <50 ms P99, leaving headroom for <100 ms SLA)

Regional Quote Service pods consume from their local Kafka mirror. SSE connections are local. No cross-region read hops for quote display.

---

## 4. Data Strategy

### 4.1 Database-per-Service Target State

| Service | Database | Notes |
|---------|----------|-------|
| Account Service | PostgreSQL (EU: separate instance) | GDPR residency enforcement |
| Portfolio Service | PostgreSQL | Denormalizes quote prices into holding valuation (updated via events) |
| Quote Service | PostgreSQL + Redis (cache for hot symbols) | Redis TTL = 1 s; backing store for SSE stream replay |
| Order Service | PostgreSQL | Saga state + order lifecycle |
| Settlement Adapter | Read replica of Order Service DB | Batch read at EOD; no writes back |
| Market Simulation | Ephemeral / same as Quote Service (writes via API) | Benchmark-only; not in prod critical path |

### 4.2 Migration Path for the Shared Schema

The shared schema cannot be split in a single step. The migration uses a **three-phase data decoupling**:

**Phase A — Strangler with shared DB (weeks 1–8)**
- New microservice and monolith share the same database but access disjoint table sets.
- Monolith continues to own tables it has not yet yielded.
- New service adds its own schema namespace (e.g., `quote_svc.*`) alongside legacy `trade.*`.

**Phase B — Dual writes (weeks 9–16)**
- Service writes to its own schema; a database trigger or application-level sync writes to the legacy table too.
- Monolith reads from legacy; new service reads from its own schema.
- Validates data consistency before cutover.

**Phase C — Cutover and legacy table deprecation (weeks 17–24)**
- Monolith traffic for a domain is fully routed to the microservice.
- Legacy table is renamed to `_deprecated_*`, kept read-only for 2 sprint cycles, then dropped.

### 4.3 GDPR Data Residency

**EU Account isolation:**
- Account Service is deployed in two configurations: EU and non-EU.
- EU instance: Kubernetes namespace `account-svc-eu` in EU-West cluster, PostgreSQL in EU-West region.
- Non-EU instance: `account-svc-us` in US-East cluster.
- API Gateway routes `/v1/accounts/*` based on `X-User-Region` header or JWT claim `region`.
- Data never replicates cross-region for EU accounts (Kafka consumer group in EU-West does NOT forward EU account events to US-East).

**Right to erasure implementation:**
1. `DELETE /v1/accounts/{userId}` triggers a `UserErasureRequested` event.
2. Each service that holds user data subscribes: Portfolio Service (deletes holdings), Order Service (anonymizes order history — zeroes PII fields, retains financial record for regulatory minimum retention), Quote Service (no PII stored — no action).
3. Settlement Adapter generates a final erasure confirmation record in the batch file.
4. Erasure is idempotent and has a 30-day SLA; status is tracked in Account Service (`erasure_requests` table).
5. Audit log of erasure (what was deleted, when, by whom) is retained in a WORM-compatible log store (e.g., S3 Object Lock in EU region).

**Testability note**: Each service's erasure handler has a dedicated integration test that: (a) inserts test data, (b) publishes `UserErasureRequested`, (c) asserts the data is gone or anonymized after the handler runs. Tests run in CI against a real embedded PostgreSQL (Testcontainers).

### 4.4 Event Schema Registry

All Kafka events use Avro schemas registered in a Confluent-compatible Schema Registry. Schema evolution follows backward-compatibility rules (new optional fields only). Contract tests (Pact or Avro schema validation tests) block merges that introduce breaking schema changes.

---

## 5. Deployment Approach — Strangler Fig

### 5.1 Routing Layer

An **API Gateway** (Kong or AWS API Gateway, managed by Istio ingress for internal traffic) sits in front of all traffic from day 1. Initially, it routes everything to the monolith. As services are extracted, routing rules are updated per endpoint — no DNS changes, no client code changes.

```
Istio Ingress
    ├─ /rest/marketSummary     → Quote Service (Phase 1)
    ├─ /rest/quotes/*          → Quote Service (Phase 1)
    ├─ /rest/accounts/*        → Account Service (Phase 2)
    ├─ /rest/portfolio/*       → Portfolio Service (Phase 3)
    ├─ /rest/orders/*          → Order Service (Phase 4)
    └─ /*                      → Monolith (legacy fallback)
```

### 5.2 Feature Flags for Cutover

Traffic routing per domain is controlled by a feature flag (LaunchDarkly or Unleash):
- `USE_QUOTE_SERVICE=true` routes quote endpoints to the new service.
- Flags are environment-specific: staging enables flags before production.
- Rollback = flip the flag; no redeployment needed.

### 5.3 Compatibility Shim

During coexistence, the monolith's `TradeAction` is refactored to include a **compatibility shim**: when the feature flag for a domain is enabled, `TradeAction` delegates to the microservice via HTTP (via a generated client from the OpenAPI spec) rather than executing the local EJB logic. This means:
- The monolith continues to serve as the integration point for end-to-end flows during transition.
- The shim is a well-defined seam: it is a single class per domain, with all shim calls going through one interface.
- Shim code is covered by the same contract tests as direct service calls.

### 5.4 Zero-Downtime Deployment

All services use **rolling deployments** on Kubernetes (maxSurge=1, maxUnavailable=0). Database migrations use **Liquibase** with backward-compatible migration scripts (new columns nullable with defaults; old columns dropped only in a subsequent release). This ensures N and N-1 versions can run simultaneously during a rolling update.

---

## 6. Cross-Cutting Concerns

### 6.1 Observability

**Distributed tracing**: OpenTelemetry Java Agent auto-instruments all services. Trace context is propagated via W3C TraceContext headers. Kafka message headers carry `traceparent`. Istio propagates headers at the mesh layer.

**Metrics**: Micrometer with Prometheus. Each service exposes:
- Business metrics: `orders_created_total`, `quote_updates_per_second`, `saga_compensations_total`
- Latency: P50/P95/P99 per endpoint
- Error rates: HTTP 5xx/4xx, Kafka consumer lag

**Logging**: Structured JSON logs (Logback JSON encoder). Correlation IDs (trace ID) in every log line. Log aggregation via Loki or OpenSearch.

**Alerting rules** (SLO-based):
- Quote stream latency P99 > 80 ms → page (10 ms buffer before SLA breach)
- Saga compensation rate > 1% → alert
- Order Service error rate > 0.5% → alert

### 6.2 Resilience

**Circuit breakers**: Resilience4j in each service. Configures: failureRateThreshold=50%, waitDurationInOpenState=10s, slidingWindowSize=20.

**Retry policy**: Idempotent reads: 3 retries with exponential backoff. Write operations: no automatic retry (saga handles compensation).

**Bulkhead**: Thread-pool isolation per downstream dependency in Order Service (separate pools for Quote calls, Account calls). Prevents a slow Quote service from blocking order writes.

**Istio policies**: Destination rules enforce circuit breaking at the mesh layer as a secondary defense. Mutual TLS between all services.

### 6.3 Authentication and Authorization

- JWT tokens issued by an Identity Provider (Keycloak or AWS Cognito).
- API Gateway validates JWT signature; services receive pre-validated identity in `X-User-Id` and `X-User-Region` headers.
- GDPR routing decision is made at the gateway based on JWT claim — services trust the gateway's routing.
- Inter-service calls use mTLS (Istio) + short-lived service account tokens (SPIFFE/SPIRE).

### 6.4 Health Checks

Every service exposes:
- `GET /actuator/health/liveness` — fails only on unrecoverable internal state
- `GET /actuator/health/readiness` — fails if DB or required Kafka topics are unreachable

Kubernetes `livenessProbe` and `readinessProbe` configured accordingly. Services must not fail liveness due to downstream service unavailability (that is a readiness concern, not a liveness concern).

---

## 7. Constraint Implementation Plans

### 7.1 Real-Time Streaming (<100 ms within region)

Architecture: described in §3.4. Implementation details:

- Quote Service maintains an in-memory `ConcurrentHashMap<Symbol, QuoteDTO>` as a cache, updated by Kafka consumer in <1 ms (hot path).
- SSE `/v1/quotes/stream` uses Spring WebFlux reactive SSE publisher backed by a `Sinks.Many` (Reactor). Kafka consumer publishes to the sink; SSE subscribers receive immediately.
- Redis pub/sub is used for multi-pod fan-out within a region (each Quote Service pod subscribes to Redis channel; Kafka consumer updates Redis; all pods emit to their SSE connections).
- Istio keeps connections alive (no proxy timeout on SSE streams — `idleTimeout: 0s` in VirtualService).

Latency budget breakdown (within US-East region):
- Kafka produce → consume: ~5–10 ms
- Redis pub/sub: ~1 ms
- SSE emit to client: ~1–5 ms
- **Total**: ~7–16 ms (well within 100 ms budget)

Cross-region (MirrorMaker 2 replication lag): ~20–40 ms typical inter-continental Kafka replication. Total for EU/APAC clients: ~27–56 ms P99 — within budget.

### 7.2 GDPR Compliance

Detailed in §4.3. Additional implementation notes:

**Data Classification**: A `data-classification.yaml` manifest per service documents which fields contain PII, the legal basis for retention, and the maximum retention period. This manifest is reviewed as part of the PR checklist for any schema change.

**Right to Erasure SLA Monitoring**: A Prometheus metric `gdpr_erasure_pending_seconds` tracks how long each pending erasure request has been open. Alert if any request exceeds 25 days (5-day buffer before 30-day SLA).

**Data residency test**: CI includes a test that mocks an EU account creation request and asserts the routing logic would direct it to the EU-region service (unit test on the gateway routing rules).

### 7.3 COBOL Settlement Adapter

The COBOL system consumes a fixed-width file at end of day (EOD). The Settlement Adapter service is a Java application that:

1. **Reads** completed orders from the Order Service DB (read replica) at EOD schedule (cron: `0 18 * * 1-5` US-East timezone).
2. **Transforms** order records into the fixed-width COBOL format using a declarative field mapping defined in `settlement-format.yaml` (offsets, lengths, types). This YAML is the single source of truth — any format change requires updating this file and a regression test.
3. **Writes** the file to a secure SFTP mount (PersistentVolumeClaim backed by SFTP gateway to the COBOL host).
4. **Acknowledges** completion by writing a sentinel `.done` file (COBOL system polls for this).
5. **Parses** the response file (settlement confirmations) from COBOL and publishes `OrderSettled` events to Kafka.

**Error handling**: If the file export fails, the Adapter retries up to 3 times, then raises a PagerDuty alert. The COBOL system has a T+1 retry window, so a single failed run can be manually triggered before market open.

**Testability**: The fixed-width format transformer is a pure function (no I/O). It has 100% unit test coverage. Integration tests use Testcontainers to spin up a mock SFTP server and verify file placement and content.

**Modularity note**: The format mapping (`settlement-format.yaml`) is separate from the adapter code. A format change does not require code changes — only schema file and test updates. This is a deliberate design decision to make the adapter analyzable and maintainable by operations staff without Java knowledge.

### 7.4 Zero-Downtime Migration

Covered in §5. Additional safeguards:

- **Canary releases**: Each new service is first deployed to 5% of traffic, monitored for 24 hours, then promoted to 100%.
- **Shadow mode**: Before canary, the new service runs in shadow mode — receives mirrored traffic but responses are discarded. This validates behavior without risk.
- **Database connection pool sizing**: During dual-write phase (§4.2), the shared DB must handle double the write load. Connection pool limits are pre-validated via load test before enabling dual writes.

---

## 8. Implementation Sequencing

Migration is organized into 5 phases over approximately 6–9 months, ordered by: (a) independence from the rest of the system, (b) scaling value, (c) risk.

### Phase 0 — Foundation (Weeks 1–4)

**Goal**: Establish the infrastructure substrate before extracting any service.

Deliverables:
- [ ] Kubernetes clusters (US-East, EU-West, APAC) with Istio installed
- [ ] Kafka with MirrorMaker 2 topology and Schema Registry
- [ ] API Gateway with passthrough routing to monolith
- [ ] OpenTelemetry collector + Jaeger/Tempo + Prometheus + Grafana
- [ ] Testcontainers-based integration test framework in a shared `test-support` library
- [ ] Pact contract test broker
- [ ] CI/CD pipeline: GitHub Actions / Jenkins with mandatory contract tests, unit tests, integration tests per service
- [ ] Feature flag system (Unleash/LaunchDarkly) with environment targeting
- [ ] `data-classification.yaml` schema and PR checklist item

**Why first**: Every subsequent phase depends on this. Starting service extraction without observability and contract testing is how decomposition creates untestable distributed systems.

### Phase 1 — Quote Service (Weeks 5–12)

**Goal**: Extract the highest-read-volume, lowest-coupling domain first.

Why first:
- Quote retrieval has no write dependencies on Account or Holding data (read-only for most operations).
- Streaming requirement justifies early extraction.
- Establishes the event-streaming pattern for all subsequent services.

Steps:
1. Author OpenAPI spec for Quote Service endpoints.
2. Establish Pact consumer tests from Monolith shim (monolith becomes the consumer).
3. Implement Quote Service (Spring Boot + WebFlux + Kafka consumer + PostgreSQL + Redis).
4. Deploy in shadow mode alongside monolith.
5. Run Kafka MirrorMaker 2 replication; validate <100 ms P99 across regions.
6. Enable `USE_QUOTE_SERVICE` flag for staging, then 5% canary, then 100%.
7. Begin Phase A dual-write for Quote table; validate consistency for 2 weeks.
8. Phase C: cut off monolith's Quote table writes; retire legacy rows.

Acceptance criteria:
- Quote stream P99 latency < 80 ms in all 3 regions under 10k concurrent SSE connections.
- Zero inconsistency events in dual-write validation period.
- Contract tests pass in CI.

### Phase 2 — Account Service (Weeks 9–18, overlapping with Phase 1)

**Goal**: Establish GDPR data residency boundary.

Steps:
1. Author OpenAPI spec. Establish Pact tests.
2. Implement Account Service with EU/non-EU deployment configuration. PostgreSQL EU instance in EU-West.
3. Implement GDPR erasure handler and erasure event publisher.
4. Deploy with routing only for `/v1/accounts/register` and `/v1/accounts/login` initially (lower risk).
5. Validate JWT-based region routing.
6. Gradually expand routing; dual-write Account table.
7. Phase C cutover; deprecate monolith Account table ownership.

### Phase 3 — Portfolio Service (Weeks 16–24)

**Goal**: Extract portfolio/holdings, enabling independent scaling of read-heavy portfolio views.

Dependencies: Account Service (Phase 2) must be complete (Portfolio needs account-existence validation via API, not FK).

Steps:
1. Author OpenAPI spec. Implement Kafka consumer for `QuoteUpdated` events (to maintain holding valuations in Portfolio's own read model).
2. Extract `HoldingDataBean` to Portfolio Service DB.
3. Implement portfolio valuation as a local computation on denormalized quote prices (no synchronous Quote Service call for portfolio view — uses locally cached prices from Kafka events).
4. Dual-write Holding table; validate valuation consistency.
5. Cutover.

### Phase 4 — Order Service (Weeks 20–32)

**Goal**: Extract the most complex domain — the transaction-critical buy/sell flow.

This is the highest-risk phase because it replaces the monolith's ACID transaction with a distributed saga.

Steps:
1. Author OpenAPI spec. Write saga state machine spec (explicit states + transitions + compensation actions).
2. Implement saga with Kafka choreography. Each step has idempotency key (derived from `orderId`).
3. Implement `OrderCreated`, `AccountDebited`, `HoldingCreated`, `OrderCompleted`, `OrderFailed` event schemas in Avro (registered in Schema Registry).
4. Deploy in **shadow mode only** for 4 weeks. Compare saga outcomes vs. monolith transaction outcomes for mirrored traffic.
5. Enable 1% canary for low-volume market hours. Observe saga compensation rate.
6. Graduate canary to 100% in off-peak window.
7. Dual-write Order table. Validate.
8. Cutover.

**Risk**: Saga compensations are visible to end users (order appears briefly as OPEN before CANCELLED). Mitigation: compensations are rare (<0.1% expected); UI shows "processing" state during saga execution.

### Phase 5 — Settlement Adapter (Weeks 28–36)

**Goal**: Bridge COBOL system to new Order Service.

Steps:
1. Implement Settlement Adapter with fixed-width file transformer (pure functions).
2. Run in parallel with monolith's existing EOD process for 4 weeks (compare output files).
3. Cutover to Adapter once output parity is confirmed.
4. Monolith's EOD process removed.

### Phase 6 — Monolith Decommission (Weeks 36–40)

**Goal**: Remove the monolith from the routing table.

Steps:
1. Confirm all routing rules point to microservices (zero traffic to monolith).
2. Keep monolith deployed but with `replicas: 0` for 2 sprints as rollback option.
3. Final data validation: no rows written to legacy `trade.*` tables.
4. Remove monolith deployment. Archive codebase.

---

## 9. Risk Mitigation

| Risk | Likelihood | Impact | Mitigation |
|------|-----------|--------|------------|
| Saga compensation rate higher than expected | Medium | High | Shadow mode + canary before full rollout; compensation rate SLO alert |
| Kafka MirrorMaker lag spikes exceed 100 ms | Low | High | Load-test with peak quote volume before Phase 1 cutover; Redis local cache absorbs transient lag |
| COBOL format change without notice | Medium | Medium | `settlement-format.yaml` as explicit contract; adapter integration test alerts on format mismatch at startup |
| GDPR erasure request missed by a service | Low | High | Event-driven erasure with per-service confirmation events; audit dashboard tracking erasure completeness |
| Dual-write consistency violations | Medium | High | Consistency checker job runs every 15 min during dual-write phase; alerts on any discrepancy before cutover |
| Contract test gaps allowing breaking API changes | Low | High | Pact tests run in CI for every PR; provider tests block merge if consumer contracts break |
| Database migration locking under load | Medium | High | Liquibase migrations tested under load in staging; no `ALTER TABLE ... ADD CONSTRAINT` on hot tables without online migration tool (pg_repack) |
| Team unfamiliar with saga/eventual consistency | Medium | Medium | Dedicated training sprint before Phase 4; saga state machine documented with sequence diagrams in ADR |

---

## 10. Maintainability Assessment

This section evaluates the proposed architecture against the four maintainability dimensions requested.

### 10.1 Modularity

**Strengths of proposed design:**
- Each service has a single bounded context with an explicit API contract. The Quote Service knows nothing about orders; the Order Service knows nothing about portfolio valuation details.
- The saga state machine in Order Service is a first-class module with explicit states, not scattered event handlers. This makes the buy/sell flow readable in one place.
- The Settlement Adapter's format mapping is externalized to YAML — the transformation logic and the format specification are separate modules.

**Remaining coupling risks:**
- **Order Service + Account Service timing**: The saga requires Account Service to be available for order processing. This is an acceptable runtime coupling (circuit breaker handles outages) but it means the two services cannot be independently load-tested without mocking.
  - *Mitigation*: Provide a test-double (WireMock) configuration for each service's downstream dependencies. Each service's integration tests run against mocks, not live sibling services.
- **Shared Avro event schemas**: The `OrderCreated` Avro schema is produced by Order Service and consumed by Account Service and Portfolio Service. If Order Service changes the event structure, consumers break.
  - *Mitigation*: Schema Registry with backward-compatibility enforcement. Adding fields requires updating the schema and tests in one PR; removing fields requires a two-release deprecation cycle.
- **API Gateway routing rules**: If routing logic grows complex (regional routing + feature flags + canary weights), the gateway config becomes a maintainability bottleneck.
  - *Mitigation*: Gateway config is generated from a declarative manifest (`routing-manifest.yaml`) by a CI step. No manual gateway config edits.

### 10.2 Reusability

**Shared library strategy (`cpc-shared-libs`):**
- `shared-observability`: OpenTelemetry configuration, custom Micrometer meters, log correlation filter. Used by all 7 services.
- `shared-security`: JWT validation filter, `X-User-Id` extraction, GDPR region header parsing. Used by Account, Portfolio, Order, Quote services.
- `shared-test-support`: Testcontainers base configurations, Wiremock stubs for all service APIs (generated from OpenAPI specs), Avro test data factories. Used by all service test suites.
- `shared-event-schemas`: Avro schema JARs generated from Schema Registry. Published to internal Maven registry. Consumers import the JAR — no schema duplication.
- `shared-resilience`: Resilience4j factory methods with the project's standard circuit-breaker config. Services import and call `ResilienceFactory.forService("quote-service")` rather than configuring Resilience4j from scratch.

**Anti-pattern to avoid**: Do NOT create a `shared-domain` library that contains DTOs shared across service boundaries. Each service must own its own data types. Sharing domain types across services is the most common cause of tight coupling in microservices systems — it turns a service API change into a multi-service coordination problem.

**The `shared-test-support` library** is the highest-value reusability investment. It ensures that every service tests its saga interactions and API contracts consistently, reducing the chance of integration gaps appearing only in production.

### 10.3 Analyzability

**What makes a microservices system hard to analyze:**
1. You cannot trace a bug by reading a single codebase.
2. Distributed state machines are hard to reconstruct from logs.
3. Schema evolution history is lost.

**Mitigations in this plan:**

**Trace IDs everywhere**: Every log line, every Kafka message header, every database record written by an async consumer includes the originating trace ID. A bug report with an `orderId` can be resolved to a full trace in Jaeger within 30 seconds.

**Saga state visibility**: Order Service exposes a read endpoint `GET /v1/orders/{orderId}/saga-trace` that returns the full saga step history (which events were received, when, and what state transitions occurred). This is invaluable for debugging compensation failures.

**Architecture Decision Records (ADRs)**: Every non-obvious decision — saga choreography vs. orchestration, Avro vs. Protobuf, Redis for SSE fan-out — is recorded in `docs/adr/`. ADRs explain the *why*, not just the *what*. New engineers can understand the system's shape by reading ADRs in order.

**Dependency graph automation**: A CI job generates a service dependency graph from OpenAPI specs and Avro schema subscriptions. The graph is published to the internal wiki on every merge to main. Circular dependencies are a CI failure.

**Data lineage for GDPR**: The `data-classification.yaml` manifests, combined with a lineage tool (e.g., Marquez or a custom script), produce an automated data lineage report: "User PII exists in tables X, Y, Z; it flows through events A, B; it is deleted by handlers P, Q, R." This is auditable by the DPO without reading service source code.

**Threat to analyzability**: The biggest risk is services that *appear* to have clean boundaries but have hidden behavioral coupling via shared state or timing dependencies. The dual-write phase (§4.2) is a period of deliberate controlled inconsistency — this phase must be time-limited and the consistency checker must be treated as a first-class monitoring concern, not an afterthought.

### 10.4 Testability

**Test taxonomy per service:**

```
Unit tests (fast, no I/O)
├── Domain logic (saga state machine transitions, format transformer, GDPR handler)
├── DTO validation (Zod/Bean Validation equivalents)
└── Target: >90% branch coverage on domain logic

Integration tests (Testcontainers, ~30s per suite)
├── Repository tests (real PostgreSQL)
├── Kafka consumer/producer tests (real Kafka via Testcontainers)
├── HTTP handler tests (Spring Boot test slice with MockMvc)
└── GDPR erasure handler (insert data → publish event → assert deletion)

Contract tests (Pact, ~5s per suite)
├── Provider: each service verifies its API against consumer-generated Pacts
└── Avro schema compatibility: Schema Registry validates evolution rules on PR

Component tests (single service in isolation, all dependencies mocked)
├── Full saga happy path with WireMock stubs for Account/Quote Services
├── Saga compensation path (Account Service mock returns 500 → assert compensation)
└── Circuit breaker behavior (mock downstream returns 503 → assert CB opens)

E2E tests (real cluster, staging environment)
├── Buy/sell flow end-to-end
├── GDPR erasure across all services
├── Quote stream latency under load
└── Failover: kill Quote Service pod → assert circuit breaker in Portfolio Service
```

**Key testability design decisions:**

1. **Pure functions for all business logic**: The saga state machine, the settlement file transformer, the portfolio valuation calculator, the GDPR erasure dispatcher — these are all pure functions with no I/O. They can be unit tested without any infrastructure. This is enforced by package structure: `domain/` packages contain no Spring annotations, no repository interfaces, no Kafka dependencies.

2. **Ports-and-adapters (hexagonal) structure per service**:
   ```
   src/main/java/com/daytrader/quote/
     domain/        — pure business logic (no framework deps)
     ports/         — interfaces (QuoteRepository, QuoteEventPublisher)
     adapters/
       persistence/  — JPA impl of QuoteRepository
       kafka/        — Kafka impl of QuoteEventPublisher
       rest/         — Spring MVC controllers
   ```
   Tests can inject mock ports without starting Spring context.

3. **Test data factories**: `shared-test-support` provides a `QuoteTestData.aQuote()` builder and similar builders for every entity. Tests never construct domain objects by hand. This means schema changes automatically fail all tests that don't update the factory — change propagation is instant and visible.

4. **Mutation testing**: Pitest runs on the `domain/` package of each service in CI. If mutation score drops below 85%, the build fails. This prevents the common antipattern of tests that execute code but don't assert anything meaningful.

5. **Contract test ownership**: Consumer-driven contract tests (Pact) are owned by the consumer service. When Quote Service adds a new field to `QuoteDTO`, it publishes a new Pact contract. The Quote Service provider CI run verifies the contract. This means breaking API changes are caught before deployment, not in integration testing.

6. **The monolith shim is tested**: During the strangler fig phase, the compatibility shim in the monolith (§5.3) is covered by contract tests. The shim implements the same Pact contracts as the real service. This ensures behavior parity during the transition.

---

## 11. Decision Log

| Decision | Rationale | Alternative Considered | Why Rejected |
|----------|-----------|----------------------|--------------|
| Choreography-based saga (not orchestrator) | Avoids single point of failure (no saga orchestrator pod). Each service owns its step. | Saga orchestrator (e.g., Temporal) | Adds operational complexity (another stateful service). Choreography is sufficient for 5-step sagas. |
| Avro for event schemas | Schema Registry enforces compatibility; binary format is efficient at high throughput | Protobuf, JSON | Protobuf requires more tooling; JSON has no registry enforcement (schema drift) |
| Redis for SSE fan-out | Stateless Quote Service pods; no sticky sessions needed | WebSocket + sticky sessions | Sticky sessions are incompatible with rolling deployments |
| Hexagonal architecture per service | Maximizes testability; domain logic testable without framework | Layered architecture (controller → service → repo) | Layered architecture makes it harder to test domain logic without starting Spring |
| Choreography saga + compensation (not 2PC) | 2PC is anti-pattern in microservices (locks across services) | XA transactions / 2PC | Distributed locks at DB level eliminate the scalability benefit of decomposition |
| Shared event schema JARs (not schema copy) | Single source of truth for event contracts | Copy Avro schema to each consumer | Schema drift; consumers drift from producer silently |
| GDPR routing at gateway (not service) | Services are simpler; routing is a cross-cutting concern | Services determine own region | Services would need to know about each other's deployments; coupling |
| Settlement Adapter as separate service (not part of Order Service) | Different lifecycle (batch vs. real-time), different operator (finance team), COBOL coupling isolated | Part of Order Service | Couples Order Service's deployment to batch schedule and COBOL format changes |

---

*Plan generated: 2026-03-18*
*Scope: Apache DayTrader 7 monolith-to-microservices migration*
*Lens: Maintainability (modularity, reusability, analyzability, testability)*
