# Plan

## DayTrader 7 Monolith-to-Microservices Migration — Maintainability Assessment

---

## 1. Executive Summary

This plan decomposes Apache DayTrader 7 from a Java EE 7 monolith into independently deployable microservices on Kubernetes with Istio. The assessment focuses on **modularity, reusability, analyzability, and testability** — identifying coupling risks, unclear boundaries, and decisions that create disproportionate future cost.

The monolith's current structure (`TradeAction` → `TradeSEJB`/`TradeDirect` → JPA entities) has a God-class anti-pattern at the service layer. The 5 JPA entities (`AccountDataBean`, `AccountProfileDataBean`, `HoldingDataBean`, `OrderDataBean`, `QuoteDataBean`) share a single persistence unit with cross-entity joins, making naive service decomposition dangerous. This plan addresses those coupling points directly.

---

## 2. Service Decomposition

### 2.1 Target Services

| Service | Bounded Context | Source Entities | Key Operations |
|---|---|---|---|
| **Quote Service** | Market Data | `QuoteDataBean` | `getQuote`, `getAllQuotes`, `createQuote`, `updateQuotePriceVolume`, `getMarketSummary` |
| **Account Service** | Identity & Account | `AccountDataBean`, `AccountProfileDataBean` | `login`, `logout`, `register`, `getAccountData`, `getAccountProfileData`, `updateAccountProfile` |
| **Order Service** | Trade Execution | `OrderDataBean` | `buy`, `sell`, `cancelOrder`, `queueOrder`, `completeOrder`, `orderCompleted`, `getOrders`, `getClosedOrders` |
| **Portfolio Service** | Holdings | `HoldingDataBean` | `getHoldings`, `getHolding` |
| **Market Simulation Service** | Benchmark Control | (no entity — orchestration) | `resetTrade`, scenario generation, `TradeBuildDB` equivalent |
| **Settlement Adapter** | Legacy Integration | (adapter — no owned entity) | COBOL file exchange bridge |

### 2.2 Maintainability Assessment of Decomposition

#### Strengths
- **High cohesion per service**: Each service owns exactly one aggregate root (Quote, Account, Order, Holding). This makes each service independently analyzable — a developer can understand Order Service without loading the Quote Service codebase into their head.
- **Independent deployability**: Quote Service (read-heavy, cacheable) scales independently from Order Service (write-heavy, transactional). This separation eliminates the current bottleneck where a quote cache miss can starve order processing threads in the shared EJB pool.

#### Coupling Risks and Mitigations

**Risk 1: Order → Quote price coupling (HIGH)**
The monolith's `buy()` and `sell()` methods in `TradeAction` call `getQuote()` inline to get the current price before creating an order. Naively splitting this into synchronous REST calls creates **temporal coupling** — Order Service cannot function if Quote Service is down.

*Mitigation*: Order Service maintains a **local price cache** (event-sourced from Quote Service via Kafka). Orders execute against the cached price. This decouples availability but introduces **eventual consistency** — the cached price may be stale by milliseconds. For a trading benchmark this is acceptable and mirrors real exchange behavior where execution price may differ from quoted price.

*Maintainability impact*: The cache adds a component to reason about, but it removes a synchronous dependency that would cause cascading failures. Net positive for analyzability.

**Risk 2: Order → Account balance coupling (HIGH)**
`buy()` debits the account balance; `sell()` credits it. In the monolith this is a single JPA transaction. Across services, this becomes a distributed transaction.

*Mitigation*: Use the **Saga pattern** (choreography-based) via domain events:
1. Order Service publishes `OrderCreated` event
2. Account Service reserves funds (`BalanceReserved` / `BalanceReservationFailed`)
3. Order Service confirms or cancels the order
4. Portfolio Service updates holdings on `OrderCompleted`

*Maintainability impact*: Sagas are harder to trace than single transactions. Each service must implement compensating actions. **This is the highest maintainability cost in the entire migration.** Mitigate with:
- A shared saga event schema library (versioned, backward-compatible)
- A saga visualization dashboard that traces the full order lifecycle across services
- Explicit state machines in Order Service (e.g., `PENDING → RESERVED → EXECUTED → SETTLED` or `PENDING → RESERVED → CANCELLED`)

**Risk 3: Portfolio → Order → Quote join queries (MEDIUM)**
The monolith displays portfolio views by joining `holdingejb`, `orderejb`, and `quoteejb` tables. Post-decomposition, this requires cross-service data aggregation.

*Mitigation*: Introduce a **BFF (Backend-for-Frontend)** or API Gateway composition layer that calls Portfolio, Order, and Quote services in parallel and merges results. Alternatively, Portfolio Service maintains a denormalized read model via event consumption.

*Maintainability impact*: The BFF approach is simpler to maintain (stateless composition) but adds latency. The denormalized read model is faster but harder to debug when data diverges. **Recommendation: Start with BFF, move to CQRS read model only if latency is unacceptable.** This keeps the initial system simpler and avoids premature optimization.

**Risk 4: Market Simulation Service as an orchestrator (MEDIUM)**
`resetTrade` and `TradeBuildDB` currently reach into all database tables. Post-decomposition, Market Simulation must coordinate resets across all services.

*Mitigation*: Each service exposes a `/admin/reset` endpoint. Market Simulation orchestrates calls. This is acceptable because reset is a benchmark operation, not a production concern. Keep it as explicit orchestration (not events) for debuggability.

### 2.3 Boundary Clarity Evaluation

| Boundary | Clarity | Issue |
|---|---|---|
| Quote ↔ Order | **Clear** | Well-defined via price events |
| Account ↔ Order | **Moderate** | Saga coupling; needs explicit contract |
| Portfolio ↔ Order | **Moderate** | Holding creation is triggered by order completion |
| Account ↔ Portfolio | **Clear** | Portfolio is scoped by accountId, no shared state |
| Settlement Adapter ↔ Order | **Clear** | Batch file interface is a natural anti-corruption layer |
| Market Simulation ↔ All | **Weak** | Orchestrator touching all services; acceptable for benchmark ops only |

---

## 3. Data Strategy

### 3.1 Database-per-Service

| Service | Database | Schema Migration From |
|---|---|---|
| Quote Service | PostgreSQL (read replica per region) | `quoteejb`, `keygenejb` (quote sequence) |
| Account Service | PostgreSQL (EU-primary for GDPR) | `accountejb`, `accountprofileejb` |
| Order Service | PostgreSQL (partitioned by date) | `orderejb` |
| Portfolio Service | PostgreSQL | `holdingejb` |

**Maintainability note**: Each service owns its schema migration scripts (Flyway or Liquibase). No shared database. The `keygenejb` table (ID generation) is split — each service uses its own sequence or UUID generation. **Do not create a shared ID service** — this would reintroduce coupling for zero benefit.

### 3.2 GDPR Data Residency

**Architecture decision**: Account Service is the **single owner** of PII (name, address, email, trading history linkage). EU user data resides in EU-West PostgreSQL. Non-EU users in US-East.

**Right to Erasure implementation**:
1. Account Service receives erasure request
2. Account Service deletes/anonymizes its own data
3. Account Service publishes `UserDataErasureRequested { userId }` event
4. Order Service, Portfolio Service consume the event and anonymize the `userId` foreign key (replace with hash or tombstone)
5. Each service publishes `UserDataErasureCompleted { userId, serviceName }`
6. Account Service tracks completion across all services

**Maintainability assessment**:
- **Positive**: Single coordination point (Account Service) prevents scatter-gun erasure logic.
- **Risk**: If a new service is added that stores userId, the erasure flow must be updated. **Mitigation**: Maintain a **data lineage registry** — a simple config file listing which services hold PII fields. CI pipeline validates that every service in the registry has an erasure event handler. This is a low-cost, high-value maintainability safeguard.
- **Risk**: Erasure event could be lost. **Mitigation**: Use a transactional outbox pattern with guaranteed delivery. Erasure events are idempotent (re-anonymizing already-anonymized data is a no-op).

### 3.3 Real-Time Market Data Streaming

**Architecture**: Quote Service publishes price updates to Apache Kafka. Regional Kafka Mirror Maker (or Confluent Cluster Linking) replicates to EU-West and APAC clusters. Each region runs a Quote Service read replica that consumes from the local Kafka cluster.

```
Quote Service (US-East, writer) → Kafka (US-East)
                                    ├── Mirror → Kafka (EU-West) → Quote Service (EU-West, reader)
                                    └── Mirror → Kafka (APAC) → Quote Service (APAC, reader)
```

**Latency budget (<100ms intra-region)**:
- Kafka produce-to-consume within a region: ~5-15ms
- Cross-region replication: 50-150ms (irrelevant — latency budget is *within* region after replication)
- WebSocket push to clients within region: ~5ms
- **Total intra-region**: well within 100ms

**Maintainability assessment**:
- Kafka topic schema must be versioned (use Avro + Schema Registry). Breaking schema changes are the #1 cause of cross-service breakage.
- Regional read replicas are stateless consumers — easy to redeploy, no split-brain risk since they don't write.
- **Coupling concern**: If Quote Service changes its event format, all regional consumers and Order Service's price cache must be updated. **Mitigation**: Schema Registry with backward compatibility enforcement. Consumers can tolerate added fields without code changes.

---

## 4. API Contracts and Reusability

### 4.1 Interface Design

Each service exposes:
1. **Synchronous REST API** (OpenAPI 3.0 spec) — for request/response queries
2. **Async event API** (AsyncAPI 2.0 spec) — for domain events via Kafka
3. **gRPC** (optional, for internal high-throughput paths like Order → Quote price lookup fallback)

**Maintainability principle**: REST for external/UI consumption, events for cross-service state propagation. Avoid the anti-pattern of using events for request/response (which creates invisible coupling and makes debugging nightmarish).

### 4.2 Shared Libraries — Reusability vs. Coupling

**Create shared libraries for**:
- Event schema definitions (Avro schemas in a dedicated `daytrader-events` repo)
- OpenTelemetry instrumentation bootstrap (tracing context propagation)
- Health check endpoint boilerplate (`/health/ready`, `/health/live`)
- Circuit breaker configuration (Istio handles this at mesh level, but application-level Resilience4j for Kafka consumers)

**Do NOT create shared libraries for**:
- Domain models (each service defines its own DTOs; sharing `AccountDataBean` across services reintroduces monolith coupling)
- Database access utilities (each service owns its persistence layer)
- "Common utilities" grab-bag libraries (these inevitably become coupling magnets)

**Maintainability assessment**: The shared event schema library is the riskiest shared component. Version it strictly (SemVer). Each service pins to a specific version. Never force all services to upgrade simultaneously.

### 4.3 API Gateway Pattern

Use Istio's ingress gateway with route-based decomposition:
- `/api/quotes/**` → Quote Service
- `/api/accounts/**` → Account Service
- `/api/orders/**` → Order Service
- `/api/portfolio/**` → Portfolio Service

The existing monolith's REST endpoints in `daytrader-ee7-web` (servlets at `/TradeApp/*`) continue to serve during migration. New microservice endpoints are exposed at `/api/*`. The gateway routes based on path prefix.

---

## 5. Deployment Architecture (Kubernetes + Istio)

### 5.1 Per-Service Requirements

Each service Helm chart includes:
- **Liveness probe**: `/health/live` (is the process alive?)
- **Readiness probe**: `/health/ready` (can it accept traffic? — checks DB connectivity, Kafka connectivity)
- **Startup probe**: For services with slow JVM warmup (Quote Service with large cache)
- **Circuit breaker**: Istio `DestinationRule` with outlier detection (5xx threshold, ejection duration)
- **Distributed tracing**: OpenTelemetry Java agent auto-instrumentation + manual span annotations for saga steps
- **Resource limits**: CPU/memory requests and limits per service

### 5.2 Observability Stack

| Concern | Tool | Maintainability Impact |
|---|---|---|
| Distributed tracing | OpenTelemetry → Jaeger/Tempo | **Critical** for debugging saga flows across services |
| Metrics | Prometheus + Grafana | Per-service dashboards; alert on saga failure rates |
| Logging | Structured JSON logs → Loki/ELK | Correlation IDs in every log line (trace ID) |
| Service mesh | Istio | mTLS, traffic shifting (canary), retry policies |

**Analyzability principle**: Every cross-service call must be traceable end-to-end. The saga for a `buy` operation touches Order → Account → Portfolio → Settlement. Without tracing, debugging a failed order requires manual log correlation across 4 services. With OpenTelemetry, a single trace ID shows the full flow.

### 5.3 Settlement Adapter Deployment

The COBOL settlement system communicates via fixed-width file exchange on a batch schedule.

**Adapter design**:
```
Order Service → Kafka topic: "completed-orders"
    → Settlement Adapter (K8s CronJob, runs at EOD)
        → Reads completed orders from topic
        → Transforms to fixed-width file format
        → Writes to shared NFS/SFTP mount
        → COBOL system picks up file
        → COBOL writes settlement confirmations
        → Settlement Adapter reads confirmations
        → Publishes "OrderSettled" events to Kafka
```

**Maintainability assessment**:
- The adapter is an **anti-corruption layer** — it prevents COBOL format concerns from leaking into Order Service. This is excellent for modularity.
- Fixed-width file format should be defined in a schema file within the adapter's repo (not hardcoded). Changes to COBOL field widths only require adapter changes.
- **Risk**: The batch nature means settlement failures are detected hours later. **Mitigation**: The adapter validates file structure before sending and raises alerts on malformed confirmation files.

---

## 6. Migration Sequencing (Strangler Fig)

### Phase 0: Foundation (Weeks 1-4)
- Deploy Kubernetes cluster with Istio, Kafka, PostgreSQL operators
- Set up OpenTelemetry collector, Jaeger, Prometheus, Grafana
- Deploy the monolith as-is in a container on Kubernetes
- Establish CI/CD pipelines for all target services (empty scaffolds)
- Create the shared event schema repository

**Maintainability rationale**: Getting observability in place *before* decomposition means you can compare monolith behavior with microservice behavior during the transition.

### Phase 1: Extract Quote Service (Weeks 5-10)
**Why first**: Quote Service has the cleanest boundary. `QuoteDataBean` has no foreign keys to other entities. `getQuote()`, `getAllQuotes()`, and `updateQuotePriceVolume()` are pure CRUD on the `quoteejb` table. No saga required.

Steps:
1. Create Quote Service with its own PostgreSQL database
2. Migrate `quoteejb` data to the new database
3. Quote Service exposes REST API + publishes price events to Kafka
4. Set up Kafka Mirror Maker for regional replication (US-East → EU-West, APAC)
5. Monolith's `TradeAction.getQuote()` is modified to call Quote Service REST instead of local EJB/direct
6. Route `/api/quotes/**` to Quote Service via Istio ingress
7. Validate: latency, correctness, failover behavior
8. Remove quote-related code from monolith

**Testability**: Quote Service can be fully tested in isolation with a local PostgreSQL + embedded Kafka. No dependencies on other services.

### Phase 2: Extract Account Service (Weeks 11-16)
**Why second**: Account is referenced by Order and Portfolio, so it must exist as a service before those are extracted. Also, GDPR compliance requires Account Service to be the PII owner.

Steps:
1. Create Account Service with EU-primary PostgreSQL
2. Implement login/logout/register/profile operations
3. Implement GDPR erasure endpoint and event handler
4. Monolith delegates authentication to Account Service
5. Dual-write period: monolith writes to both old DB and Account Service (reconciliation checks)
6. Cut over: monolith reads from Account Service only
7. Remove account-related code from monolith

**Testability**: Account Service tests include GDPR erasure scenarios — verify that publishing `UserDataErasureRequested` triggers responses from stub consumers. Contract tests (Pact) verify API compatibility with Order and Portfolio services.

### Phase 3: Extract Order Service (Weeks 17-24)
**Why third**: This is the most complex extraction due to the saga. By this point, Quote and Account services are stable, so Order Service can integrate with real services.

Steps:
1. Create Order Service with its own PostgreSQL
2. Implement saga state machine (PENDING → RESERVED → EXECUTED → SETTLED)
3. Implement buy/sell operations with event-driven account balance reservation
4. Connect to Quote Service's price cache (Kafka consumer)
5. Build Settlement Adapter as a separate deployable
6. Monolith delegates order operations to Order Service
7. Extensive saga testing: happy path, account insufficient funds, quote service unavailable, partial failures
8. Remove order-related code from monolith

**Testability**: Saga testing requires **choreography simulation** — an integration test that runs Order, Account (stub), and Portfolio (stub) services together and verifies the full event chain. Use Testcontainers for Kafka + PostgreSQL.

### Phase 4: Extract Portfolio Service (Weeks 25-28)
**Why last**: Portfolio is a read-heavy view layer that depends on Order events to update holdings. Simplest to extract once Order Service events are stable.

Steps:
1. Create Portfolio Service with its own PostgreSQL
2. Consume `OrderCompleted` events to maintain holdings
3. Expose portfolio query API
4. Remove portfolio code from monolith
5. Decommission monolith

### Phase 5: Cleanup and Optimization (Weeks 29-32)
- Remove the monolith deployment
- Optimize Kafka topic partitioning based on observed traffic patterns
- Implement CQRS read models if BFF latency is unacceptable
- Conduct chaos engineering tests (kill Quote Service, verify Order Service continues with cached prices)
- Document all service contracts, data flows, and operational runbooks

---

## 7. Risk Mitigation

### 7.1 Risks Ranked by Maintainability Impact

| Risk | Impact | Likelihood | Mitigation |
|---|---|---|---|
| **Saga complexity becomes unmanageable** | HIGH | MEDIUM | Explicit state machines, saga dashboard, compensating action tests |
| **Shared event schema breaks consumers** | HIGH | MEDIUM | Schema Registry with compatibility enforcement, consumer-driven contract tests |
| **GDPR erasure misses a service** | HIGH | LOW | Data lineage registry validated in CI; erasure integration tests |
| **Cross-service debugging is slow** | MEDIUM | HIGH | OpenTelemetry tracing from Phase 0; structured logging with correlation IDs |
| **Dual-write inconsistency during migration** | MEDIUM | MEDIUM | Reconciliation batch jobs; shadow traffic comparison |
| **Settlement Adapter file format drift** | LOW | LOW | Schema-defined format; adapter owns all translation logic |

### 7.2 Decisions That Create Disproportionate Future Cost

1. **Choosing orchestration over choreography for sagas**: Orchestration (a central saga coordinator) is easier to understand initially but creates a god-service that becomes a deployment bottleneck. **Recommendation: Use choreography** (event-driven) — each service reacts to events. This distributes the logic and allows independent deployment, at the cost of harder visualization. Compensate with the saga dashboard.

2. **Sharing a database "temporarily"**: During migration, there may be pressure to let both monolith and new services share the same database. **This must be time-boxed and eliminated by phase end.** A shared database negates every benefit of decomposition and creates invisible coupling that is extremely expensive to untangle later.

3. **Over-abstracting the API gateway**: Do not build a "smart" API gateway that transforms request/response bodies. The gateway should only route and apply cross-cutting concerns (auth, rate limiting, tracing headers). Business logic in the gateway is unmaintainable and untestable.

4. **Treating Kafka as a database**: Event sourcing the entire order history in Kafka may seem appealing, but Kafka is not optimized for random-access queries. Each service should materialize its state into PostgreSQL. Use Kafka for event transport, not as the system of record.

---

## 8. Testability Strategy

### 8.1 Test Pyramid per Service

```
                    /  E2E (saga flows)  \           ← Few, slow, high-value
                   /  Contract (Pact/PactFlow) \      ← Medium count
                  /  Integration (Testcontainers) \   ← DB + Kafka
                 /  Unit (domain logic, state machines)\← Many, fast
```

### 8.2 Critical Test Scenarios

| Scenario | Services Involved | What It Validates |
|---|---|---|
| Buy order happy path | Order, Account, Portfolio, Quote | Full saga completes, holdings updated |
| Buy with insufficient funds | Order, Account | Saga compensates, order cancelled |
| Quote Service down during buy | Order (cached price) | Order executes against cached price |
| GDPR erasure across services | Account, Order, Portfolio | All PII anonymized, completion tracked |
| Settlement file generation | Order, Settlement Adapter | Correct fixed-width format, COBOL-parseable |
| Regional quote latency | Quote (multi-region) | <100ms quote delivery within region |
| Canary deployment of Order Service | Order (v1 + v2) | Istio traffic splitting, no data corruption |

### 8.3 Contract Testing

Every inter-service API boundary must have **consumer-driven contract tests** (Pact):
- Order Service (consumer) defines what it expects from Quote Service (provider)
- Account Service (consumer) defines what it expects from Order events (provider)
- Contract tests run in CI for both consumer and provider — breaking changes are caught before deployment

**Maintainability impact**: Contract tests are the single most important maintainability investment. Without them, a change in Quote Service's response format silently breaks Order Service's price cache. With them, the break is caught in the Quote Service's CI pipeline before it ever deploys.

### 8.4 Chaos Testing

Post-migration, run regular chaos experiments:
- Kill Quote Service → verify Order Service uses cached prices
- Partition Kafka → verify services buffer events and recover
- Corrupt settlement file → verify adapter rejects and alerts
- Simulate EU data center failover → verify GDPR compliance maintained

---

## 9. Modularity Scorecard

| Dimension | Score | Rationale |
|---|---|---|
| **Service independence** | 8/10 | Each service can deploy independently; saga coupling is the main deduction |
| **Data ownership** | 9/10 | Database-per-service, no shared tables; UUID-based IDs eliminate shared sequences |
| **API contract clarity** | 8/10 | OpenAPI + AsyncAPI specs; contract tests enforce compatibility |
| **Reusability** | 7/10 | Shared event schemas are reusable; domain logic is intentionally NOT shared (correct) |
| **Analyzability** | 7/10 | OpenTelemetry + structured logging; saga flows still require dashboard tooling |
| **Testability** | 8/10 | Each service is independently testable; saga integration tests are complex but feasible |
| **GDPR compliance maintainability** | 8/10 | Single PII owner, erasure events, CI-validated data lineage registry |
| **Legacy integration isolation** | 9/10 | Settlement Adapter as anti-corruption layer; COBOL concerns fully contained |

---

## 10. Summary of Key Architectural Decisions

| Decision | Chosen Approach | Alternative Rejected | Reason |
|---|---|---|---|
| Service communication | Async events (Kafka) for state changes; sync REST for queries | All synchronous REST | Decouples availability, enables regional replication |
| Saga pattern | Choreography (event-driven) | Orchestration (central coordinator) | Better independent deployability; no god-service |
| Data consistency | Eventual consistency with saga compensation | Distributed transactions (2PC) | 2PC doesn't scale and couples service availability |
| Quote distribution | Kafka + Mirror Maker to regions | Direct WebSocket fan-out | Kafka provides durability, replay, and decouples producers from consumers |
| GDPR erasure | Event-driven with completion tracking | Synchronous API calls to each service | Event-driven is more resilient; idempotent re-processing handles failures |
| Migration order | Quote → Account → Order → Portfolio | Big-bang rewrite | Strangler fig de-risks each phase; Quote first due to cleanest boundary |
| Shared code | Event schemas only; no shared domain models | Shared entity library | Shared entities reintroduce monolith coupling |
| API Gateway | Dumb routing (Istio ingress) | Smart gateway with transformations | Keeps business logic in services where it's testable |
