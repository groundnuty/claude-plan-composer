# Plan

## DayTrader 7 Monolith-to-Microservices Migration — Maintainability Lens

This plan assesses the migration through the lens of **modularity, reusability, analyzability, and testability**, identifying coupling risks, unclear boundaries, and decisions that create disproportionate future maintenance cost.

---

## 1. Service Decomposition

### 1.1 Proposed Service Boundaries

The monolith's `TradeServices` interface and five JPA entities (`AccountDataBean`, `AccountProfileDataBean`, `HoldingDataBean`, `OrderDataBean`, `QuoteDataBean`) suggest four bounded contexts:

| Service | Entities Owned | Key Operations | Scaling Profile |
|---------|---------------|----------------|-----------------|
| **Account Service** | `AccountDataBean`, `AccountProfileDataBean` | register, login, logout, getAccountData, updateAccountProfile | Low-moderate; GDPR-critical |
| **Quote Service** | `QuoteDataBean` | getQuote, getAllQuotes, createQuote, updateQuotePriceVolume, getMarketSummary | High-read, real-time streaming |
| **Order Service** | `OrderDataBean` | buy, sell, queueOrder, completeOrder, cancelOrder, getOrders, getClosedOrders | High-write, transactional |
| **Portfolio Service** | `HoldingDataBean` | getHoldings, getHolding | Moderate; read-heavy after trade execution |

**Shared Infrastructure Services:**
- **API Gateway** — unified entry point, authentication delegation, rate limiting
- **Settlement Adapter** — COBOL bridge for end-of-day batch settlement
- **Config/Admin Service** — TradeBuildDB, TradeConfigServlet functionality (resetTrade, benchmark config)

### 1.2 Maintainability Assessment of Boundaries

**Strengths:**
- Each service owns exactly one aggregate root (one or two closely related entities), producing clean data ownership with no shared-write tables.
- The `TradeServices` interface in the monolith already groups operations by domain concept, making the mapping to service boundaries traceable.
- Quote Service is stateless for reads, enabling aggressive caching and horizontal scaling without coordination.

**Risks and Coupling Concerns:**

1. **Order→Quote→Portfolio transactional coupling.** In the monolith, `buy()` atomically reads a quote, creates an order, and updates a holding — a single JTA transaction spanning three entities. Decomposition breaks this atomicity. The replacement (saga or choreography) must be explicitly designed; otherwise every future developer modifying order flow must reason about distributed consistency, increasing cognitive load significantly.

2. **Market Summary cross-cuts Quote and Order.** `getMarketSummary()` in `TradeAction` computes TSIA index from quote prices and recent trading volume. Post-decomposition this requires either: (a) the Quote Service caches volume data received from Order events, or (b) a composite API aggregates from both services. Option (a) duplicates data but preserves service autonomy; option (b) introduces a runtime dependency that defeats fault isolation. **Recommendation: option (a)** with an explicit `MarketSummaryProjection` read model in the Quote Service, updated via domain events from Order Service. Document this as a conscious denormalization to prevent future "cleanup" refactors that would reintroduce coupling.

3. **Account↔Order implicit coupling via `userID`.** Orders reference accounts by `userID` string. Post-split, the Order Service must validate user existence without synchronous calls to Account Service. Use a lightweight user-existence cache (populated from Account Service events) rather than REST calls. This prevents Order Service availability from depending on Account Service uptime.

4. **`TradeAction` as God-class facade.** The monolith's `TradeAction` orchestrates all operations, caches market summaries, and manages service selection (EJB vs. direct JDBC). This class must be **fully eliminated** during migration — not wrapped in a microservice. Any temptation to create a "Trade Orchestrator" service recreates the monolith's coupling. Instead, the API Gateway handles routing and each service owns its operations end-to-end.

### 1.3 Reusability Considerations

- **Shared domain DTOs:** Define quote, order, holding, and account DTOs in a shared schema registry (e.g., protobuf or JSON Schema). Do NOT share a Java library of entity classes between services — this creates deployment coupling where changing one entity forces recompilation and redeployment of all consumers.
- **Event schema versioning:** Use schema evolution (backward-compatible additions only) for all domain events. Establish this convention before the first event is published; retrofitting versioning is expensive.
- **Common observability library:** Extract a thin library for OpenTelemetry instrumentation, health check endpoints, and circuit breaker configuration. This is the one legitimate shared dependency — it changes rarely and provides high reuse value.

---

## 2. Data Strategy

### 2.1 Database-per-Service

Each service gets its own database schema (or separate database instance):

| Service | Database | Rationale |
|---------|----------|-----------|
| Account Service | PostgreSQL (EU-West primary, read replicas elsewhere) | GDPR data residency; relational integrity for profiles |
| Quote Service | PostgreSQL + Redis cache | High-read volume; Redis for sub-100ms streaming |
| Order Service | PostgreSQL | Transactional writes; ACID for order state machine |
| Portfolio Service | PostgreSQL | Relational joins for holding-to-quote enrichment |

### 2.2 GDPR Data Residency Architecture

**Design:**
- Account Service deploys exclusively in EU-West. All PII (name, email, address, trading history) resides in EU-West PostgreSQL.
- Other regions (US-East, APAC) access Account Service via the service mesh; Istio routing ensures account data never replicates outside EU.
- Order Service stores `userID` (pseudonymous identifier) but no PII. Trade history linked to accounts uses `userID` as a foreign key — erasure in Account Service triggers a `UserErased` event, and Order Service anonymizes records (replaces `userID` with a hash).

**Maintainability implications:**
- **Right to erasure** requires every service holding `userID` references to handle `UserErased` events. This is a **cross-cutting concern that will grow** as services are added. Maintain a machine-readable registry of all services that store user-linked data, validated in CI. Without this, GDPR compliance becomes a manual audit — error-prone and expensive.
- **Data residency constraints limit deployment topology.** Document this constraint prominently in service READMEs and Kubernetes namespace policies (enforced via OPA/Gatekeeper) to prevent accidental deployment of Account Service pods outside EU.

### 2.3 Data Migration Strategy

**Phase 1 — Shared database (read-only for new services):**
New microservices initially read from the monolith's database via read-only connections. This allows functional decomposition before data decomposition — reducing blast radius.

**Phase 2 — Change Data Capture (CDC):**
Use Debezium to stream changes from the monolith's tables into per-service databases. Each service builds its own materialized view. This phase can run for weeks with both monolith and services writing to the monolith DB.

**Phase 3 — Write ownership transfer:**
One entity at a time, redirect writes from the monolith to the owning microservice. The monolith becomes a consumer of events for entities it no longer owns.

**Analyzability risk:** During Phases 1-2, the monolith database is still the source of truth but multiple services read from it. Any schema change in the monolith can break downstream services. **Mitigation:** freeze the monolith schema during migration; all new features go through the new services.

---

## 3. Inter-Service Communication

### 3.1 Synchronous Communication

- **REST/JSON** for request-response operations (getQuote, getAccountData, getHoldings).
- **gRPC** for internal service-to-service calls where latency matters (Order→Quote price lookup during trade execution).
- All synchronous calls must go through Istio service mesh with circuit breakers (Envoy), retry budgets, and timeout policies.

### 3.2 Asynchronous Communication

The monolith already uses JMS for async order processing (`queueOrder`). Replace JMS with **Apache Kafka**:

| Event | Producer | Consumers | Purpose |
|-------|----------|-----------|---------|
| `OrderCreated` | Order Service | Portfolio Service, Settlement Adapter | Trigger holding update, settlement batch |
| `OrderCompleted` | Order Service | Account Service (balance update), Quote Service (volume update) | Update balances and market data |
| `QuotePriceUpdated` | Quote Service | Streaming Gateway (WebSocket/SSE to clients) | Real-time market data |
| `UserRegistered` | Account Service | Order Service (user cache) | Populate user existence cache |
| `UserErased` | Account Service | Order Service, Portfolio Service | GDPR anonymization |

**Maintainability assessment:**
- **Event choreography vs. orchestration:** For the buy/sell saga, use **choreography** (services react to events) rather than a central orchestrator. Orchestrators become bottlenecks for change — every new step requires modifying the orchestrator. Choreography distributes knowledge but requires clear event documentation.
- **Dead letter queues:** Every consumer must have a DLQ with alerting. Without DLQs, failed event processing silently corrupts state — the hardest class of bugs to diagnose.
- **Event catalog:** Maintain a central event catalog (AsyncAPI specification) that is validated in CI. This is the single most important analyzability artifact for the event-driven architecture.

### 3.3 Real-Time Streaming Architecture

**Design for <100ms regional latency:**

```
Quote Service (primary)
  → Kafka topic: quote-updates
    → Regional Kafka MirrorMaker → Regional Kafka cluster
      → Regional Streaming Gateway (WebSocket/SSE) → Clients
```

- Each region (US-East, EU-West, APAC) runs a Kafka cluster with MirrorMaker replicating the `quote-updates` topic.
- Regional Streaming Gateways subscribe to the local Kafka cluster and push updates to connected clients via WebSocket (replacing the monolith's WebSocket endpoint in `daytrader-ee7-web/websocket/`).
- **Latency budget:** Quote Service publish → Kafka → MirrorMaker → Regional Kafka → Gateway → Client. Target: 30ms Kafka publish, 40ms cross-region replication, 20ms gateway-to-client, 10ms buffer.

**Testability concern:** End-to-end latency testing across 3 regions requires either a production-like multi-region test environment or synthetic latency injection in CI. Budget for this infrastructure; without it, the <100ms SLA is unverifiable until production.

---

## 4. Legacy COBOL Settlement Integration

### 4.1 Adapter Design

```
Order Service → Kafka: OrderCompleted events
  → Settlement Adapter Service
    → Transforms to fixed-width files
    → Drops files to SFTP/shared filesystem
    → COBOL system picks up on batch schedule
    → COBOL produces settlement confirmations
    → Settlement Adapter polls for confirmation files
    → Publishes SettlementCompleted events
    → Order Service marks orders as settled
```

### 4.2 Maintainability Analysis

- **The Settlement Adapter is an Anti-Corruption Layer (ACL).** It must translate between the microservice domain model (JSON events) and the COBOL system's fixed-width format. **All format knowledge must be isolated in this single service.** If fixed-width format details leak into Order Service or other services, a format change in the COBOL system cascades across multiple services.
- **File format specification as code:** Define the fixed-width record layout in a declarative schema (not scattered string formatting). This makes the format self-documenting and testable.
- **Idempotency:** The batch file exchange pattern has no built-in exactly-once semantics. The adapter must handle duplicate files (same settlement run processed twice) and duplicate events (same order completed event replayed). Use idempotency keys based on order ID + settlement date.
- **Testability:** Create a COBOL system simulator that reads fixed-width files and produces confirmations. Without this, the settlement adapter can only be tested in production — an unacceptable gap for a financial system.

---

## 5. Kubernetes Deployment Architecture

### 5.1 Service Mesh Configuration (Istio)

```yaml
# Per-service requirements
health_checks:
  liveness: /health/live (service-specific logic)
  readiness: /health/ready (includes DB connectivity)
  startup: /health/started (initial data load, cache warm)

circuit_breakers:
  consecutive_errors: 5
  interval: 30s
  base_ejection_time: 30s
  max_ejection_percent: 50

distributed_tracing:
  provider: OpenTelemetry
  sampling_rate: 10%  # production
  propagation: W3C TraceContext
```

### 5.2 Namespace and Deployment Topology

```
Namespace: daytrader-accounts    (EU-West only — GDPR)
Namespace: daytrader-quotes      (all 3 regions)
Namespace: daytrader-orders      (US-East primary, EU-West/APAC read replicas)
Namespace: daytrader-portfolio   (all 3 regions)
Namespace: daytrader-gateway     (all 3 regions)
Namespace: daytrader-settlement  (US-East — co-located with COBOL system)
Namespace: daytrader-streaming   (all 3 regions — Kafka + WebSocket gateways)
```

### 5.3 Maintainability of Deployment Configuration

- **Infrastructure as Code:** All Kubernetes manifests managed via Helm charts or Kustomize overlays per environment. Each service owns its own chart in its repository — not a central "infrastructure" repo. Central repos create bottlenecks and merge conflicts.
- **GitOps with ArgoCD:** Declarative deployments, automatic drift detection, auditable change history. Every deployment change is a git commit.
- **Configuration injection:** Service configuration via Kubernetes ConfigMaps and Secrets, injected as environment variables. No configuration files baked into container images — this enables environment promotion without rebuilds.

**Analyzability risk:** With 6+ services across 3 regions, the deployment topology is inherently complex. Mitigate with:
1. A service catalog (Backstage) documenting ownership, dependencies, and SLAs
2. Automated topology diagrams generated from Istio's service graph
3. Centralized logging (ELK/Loki) with correlation IDs from OpenTelemetry traces

---

## 6. Zero-Downtime Migration Sequencing (Strangler Fig)

### Phase 1: Foundation (Weeks 1-4)

**Objective:** Stand up infrastructure without touching monolith behavior.

| Step | Action | Maintainability Note |
|------|--------|---------------------|
| 1.1 | Set up Kubernetes clusters in 3 regions | Use Terraform; all infrastructure as code from day one |
| 1.2 | Deploy Istio service mesh | Configure mTLS, observability, traffic management |
| 1.3 | Deploy Kafka clusters (3 regions + MirrorMaker) | Topic naming convention established now; changing later is painful |
| 1.4 | Deploy API Gateway (initially proxying 100% to monolith) | Establishes the traffic routing seam |
| 1.5 | Set up OpenTelemetry collector, centralized logging | Observability for monolith + new services from the start |
| 1.6 | Deploy monolith on Kubernetes (containerize as-is) | "Lift and shift" — reduces deployment differences between old and new |

**Maintainability gate:** All infrastructure must be reproducible from code. No manual cluster configuration.

### Phase 2: Quote Service Extraction (Weeks 5-8)

**Why Quote Service first:**
- Highest read volume — immediate scaling benefit proves value of migration.
- Stateless for reads — lowest coupling risk.
- `QuoteDataBean` has no foreign keys to other entities — clean data separation.
- Enables real-time streaming architecture validation.

| Step | Action | Risk |
|------|--------|------|
| 2.1 | Create Quote Service (Spring Boot / Quarkus) implementing getQuote, getAllQuotes, getMarketSummary | New tech stack decision — document rationale |
| 2.2 | Set up Quote DB (PostgreSQL) + CDC from monolith quote table | Dual-read period — verify data consistency |
| 2.3 | Deploy Streaming Gateway with Kafka integration | Validates <100ms latency architecture |
| 2.4 | API Gateway routes quote reads to new service (canary: 5% → 25% → 100%) | Feature flags for instant rollback |
| 2.5 | Monolith's `updateQuotePriceVolume` publishes events to Kafka | First event producer in monolith — requires monolith code change |
| 2.6 | Transfer quote write ownership to Quote Service | Monolith becomes event consumer for quote updates |

**Testability checkpoint:** End-to-end tests covering: quote lookup via API → response from new service, quote price update → event published → streaming gateway → WebSocket client receives update within 100ms.

### Phase 3: Account Service Extraction (Weeks 9-12)

**Why second:**
- GDPR compliance requires data residency — extracting accounts early establishes the EU-only deployment pattern.
- Account operations (login, register, profile update) have limited dependencies on other domains.

| Step | Action | GDPR Implication |
|------|--------|-----------------|
| 3.1 | Create Account Service with EU-West-only deployment constraint | OPA policies enforcing geographic restrictions |
| 3.2 | Migrate account + profile data to EU-West PostgreSQL | Data migration must be encrypted in transit |
| 3.3 | Implement right-to-erasure: `UserErased` event + handler in each consuming service | Create GDPR compliance test suite |
| 3.4 | API Gateway routes account operations to new service | |
| 3.5 | Implement user-existence event publishing for downstream caches | Order Service must not fail if Account Service is unreachable |

**Maintainability gate:** Automated GDPR compliance test — create user, generate data across services, trigger erasure, verify all PII removed. This test must run in CI for every service that handles user data.

### Phase 4: Order Service Extraction (Weeks 13-18)

**Why third (and longest):**
- Highest complexity — buy/sell saga spans quotes, orders, holdings, and accounts.
- JMS-to-Kafka migration for async order processing.
- Settlement adapter integration.

| Step | Action | Coupling Risk |
|------|--------|---------------|
| 4.1 | Create Order Service implementing buy, sell, completeOrder, cancelOrder | Saga pattern for distributed transactions |
| 4.2 | Implement buy/sell saga (choreography): OrderCreated → QuoteReserved → HoldingCreated → OrderCompleted | Each step must be compensatable |
| 4.3 | Build Settlement Adapter with COBOL file exchange | Anti-corruption layer isolation critical |
| 4.4 | Migrate from JMS (monolith MDBs) to Kafka consumers | Dual-running period for JMS + Kafka |
| 4.5 | API Gateway routes order operations to new service | |
| 4.6 | Implement order state machine with explicit states: PENDING → PROCESSING → COMPLETED/CANCELLED/FAILED | State machine must be well-documented — most common source of order bugs |

**Testability requirement:** The buy/sell saga must be testable in isolation using service stubs. Create a saga test harness that simulates failure at each step and verifies compensation actions execute correctly.

### Phase 5: Portfolio Service Extraction (Weeks 19-22)

| Step | Action |
|------|--------|
| 5.1 | Create Portfolio Service owning HoldingDataBean |
| 5.2 | Portfolio Service consumes OrderCompleted events to create/remove holdings |
| 5.3 | Migrate holding data to Portfolio DB |
| 5.4 | API Gateway routes portfolio queries to new service |

### Phase 6: Monolith Decommission (Weeks 23-26)

| Step | Action | Verification |
|------|--------|-------------|
| 6.1 | Route 100% of traffic through microservices | Monitor error rates, latency percentiles |
| 6.2 | Keep monolith running in shadow mode (receiving traffic but not serving responses) for 2 weeks | Compare monolith and microservice responses for consistency |
| 6.3 | Decommission monolith | Remove monolith database, DNS entries, container images |
| 6.4 | Remove CDC pipelines from monolith DB | Clean up technical debt from migration |

---

## 7. Risk Mitigation

### 7.1 Risks Ranked by Maintainability Impact

| # | Risk | Impact | Mitigation |
|---|------|--------|-----------|
| R1 | **Distributed transaction failures** in buy/sell flow | Order stuck in inconsistent state; manual remediation creates operational burden | Saga with compensation actions; dead letter queue with alerting; admin dashboard for manual order resolution |
| R2 | **Event schema drift** between services | Consumer breakage at deploy time; cascading failures | Schema registry (Confluent or Apicurio); backward-compatibility enforced in CI; no breaking changes without version bump |
| R3 | **GDPR compliance gaps** as new services added | Regulatory fine; architectural erosion | Machine-readable data catalog; automated erasure test; mandatory GDPR review for any service storing user-linked data |
| R4 | **Observability gaps** during coexistence period | Bugs span monolith and microservices; tracing breaks at boundary | Inject OpenTelemetry trace context in monolith from Phase 1; unified logging format |
| R5 | **Settlement Adapter file format changes** | If format knowledge spread across services, changes cascade | Strict ACL isolation; format defined as schema, not code; adapter owns all serialization/deserialization |
| R6 | **Service sprawl and cognitive overload** | Developers struggle to understand system behavior | Service catalog (Backstage); architecture decision records (ADRs); onboarding documentation |
| R7 | **Shared library coupling** | Shared Java entity JAR creates coordinated deployments | No shared entity libraries; share only schemas (protobuf/JSON Schema) and a thin observability library |

### 7.2 Architectural Decision Records (ADRs) Required

Each of the following decisions must be documented as an ADR before implementation. These are the decisions most likely to be questioned by future maintainers:

1. **ADR-001: Choreography over orchestration for buy/sell saga** — Why no central orchestrator despite higher complexity in event tracing.
2. **ADR-002: Event-sourced market summary projection** — Why Quote Service maintains a denormalized view of trading volume.
3. **ADR-003: No shared entity library** — Why services share schemas but not code.
4. **ADR-004: EU-only Account Service deployment** — GDPR constraint and its operational implications.
5. **ADR-005: Kafka over JMS** — Why replacing the monolith's messaging infrastructure rather than wrapping it.
6. **ADR-006: Database-per-service from Phase 2** — Why not starting with a shared database and splitting later (answer: shared DB during CDC is temporary and tracked; permanent shared DB creates invisible coupling).

---

## 8. Testability Architecture

### 8.1 Testing Pyramid per Service

```
                    ┌───────────────┐
                    │   E2E Tests   │  ← 5-10 per service (full saga flows)
                   ┌┴───────────────┴┐
                   │ Contract Tests   │  ← Pact/Spring Cloud Contract (every API + event)
                  ┌┴─────────────────┴┐
                  │ Integration Tests  │  ← DB, Kafka, external service stubs
                 ┌┴───────────────────┴┐
                 │    Unit Tests        │  ← Domain logic, state machines, transformations
                 └─────────────────────┘
```

### 8.2 Critical Test Categories

1. **Contract tests (Pact):** Every service-to-service API and every Kafka event schema must have consumer-driven contract tests. These catch breaking changes before deployment — the single most important test category for microservice maintainability.

2. **Saga compensation tests:** For each step in the buy/sell saga, test the failure scenario and verify the compensation action executes. This is a regression suite for the most complex part of the system.

3. **GDPR erasure tests:** Create a user, generate data across all services (orders, holdings, account), trigger erasure, verify all PII removed. Run in CI.

4. **Latency tests:** Measure quote update propagation latency in a staging environment with simulated cross-region network delays. Alert if P99 exceeds 80ms (20ms buffer below 100ms SLA).

5. **Settlement Adapter round-trip tests:** Generate orders → adapter produces fixed-width files → simulator reads files and produces confirmations → adapter publishes settlement events. Full round-trip in CI.

6. **Chaos tests (monthly):** Kill individual services in staging; verify circuit breakers activate, retry budgets hold, and user-facing degradation is graceful (e.g., quote retrieval still works when order service is down).

### 8.3 Analyzability Infrastructure

- **Distributed tracing:** OpenTelemetry with W3C TraceContext propagation. Every request gets a trace ID at the API Gateway; the trace spans all downstream services and Kafka consumers.
- **Structured logging:** JSON format, mandatory fields: `traceId`, `spanId`, `service`, `timestamp`, `level`, `message`. No free-form log strings for error paths.
- **Service dependency graph:** Auto-generated from Istio telemetry; published to service catalog weekly. This is how developers answer "what breaks if I change this?"
- **Error budget tracking:** Each service has an SLO (e.g., Quote Service: 99.95% availability, P99 latency <50ms). Error budget consumption is visible in dashboards.

---

## 9. Key Maintainability Recommendations Summary

### Do:
1. **Enforce strict data ownership** — one service writes to each table; others consume events.
2. **Invest in contract testing** — Pact tests for every service boundary; validate in CI.
3. **Isolate the Settlement Adapter** — all COBOL format knowledge in one place.
4. **Document architectural decisions** — ADRs for every non-obvious choice.
5. **Automate GDPR compliance testing** — erasure verification in CI, data residency enforcement via OPA.
6. **Use schema registry for events** — backward-compatible evolution from day one.
7. **Deploy observability before services** — tracing, logging, and metrics infrastructure in Phase 1.

### Don't:
1. **Don't create a "Trade Orchestrator" service** — this recreates the monolith's `TradeAction` god class.
2. **Don't share entity JARs between services** — share schemas (protobuf/JSON Schema) instead.
3. **Don't skip the shadow-running period** — comparing monolith and microservice outputs catches subtle bugs.
4. **Don't defer event versioning** — adding schema evolution after 50 events are in production is painful.
5. **Don't put all services in one git repo** — monorepo couples deployment pipelines and makes independent releases harder.
6. **Don't use synchronous calls for data that can be eventually consistent** — Order Service should not call Account Service to check balance in real-time; use a cached balance updated via events.

---

## 10. Success Criteria

| Criterion | Metric | Target |
|-----------|--------|--------|
| Service independence | Deploy frequency without coordinating with other teams | Each service deploys independently ≥1x/week |
| Fault isolation | Blast radius of single service failure | No cascading failures; circuit breakers validated monthly |
| Testability | Time to run full service test suite | <10 min per service; <30 min for cross-service contract tests |
| Analyzability | Mean time to identify root cause of production incident | <30 min with distributed tracing |
| GDPR compliance | Erasure completion time | <24 hours across all services |
| Latency SLA | Quote update propagation (P99) | <100ms within region |
| Migration safety | Zero-downtime during migration phases | 0 planned downtime; <5 min unplanned downtime per phase |
