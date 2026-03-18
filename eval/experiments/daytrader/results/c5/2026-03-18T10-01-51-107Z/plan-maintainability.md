# Plan

## DayTrader 7 Monolith-to-Microservices Migration Plan
### Analytical Lens: Maintainability — Modularity, Reusability, Analyzability, and Testability

---

## Executive Summary

This plan decomposes the Apache DayTrader 7 monolith into independently deployable microservices using a strangler fig pattern. The primary analytical lens is **maintainability**: every structural decision is evaluated against the long-term cost of change. The five constraint areas (real-time streaming, GDPR, COBOL legacy integration, zero-downtime migration, and Kubernetes/Istio) introduce cross-cutting concerns that, if not managed carefully at the architectural boundary level, will become the most expensive sources of technical debt.

The plan identifies six target services, an event backbone, a COBOL adapter, and a data-per-service strategy. It sequences migration in four phases over an estimated 12–18 months, prioritizing the extraction of highest-coupling, highest-traffic components first to maximize early return on investment and reduce risk surface.

---

## 1. Service Decomposition

### 1.1 Identifying Domain Boundaries

The DayTrader 7 monolith's five Maven modules map to business capabilities, not to clean bounded contexts. Before any service extraction, the actual coupling graph must be traced:

**Coupling hotspots in the current monolith:**
- `TradeAction` / `TradeSLSB` (stateless session bean) acts as an **orchestrator god-object** — it calls account, portfolio, quote, order, and market-summary logic. This is the highest-coupling node and must be decomposed carefully, not extracted wholesale.
- Entity beans (`AccountDataBean`, `HoldingDataBean`, `OrderDataBean`, `QuoteDataBean`) are shared JPA entities — all services in the monolith read and write through the same schema. This creates **schema coupling**, which is more expensive to break than code coupling.
- `TradeServletAction` and JSPs in the web module are tightly bound to `TradeAction` method signatures — any API change in the service layer breaks the UI layer.

**Recommended service boundaries:**

| Service | Responsibility | DayTrader Source |
|---|---|---|
| **Account Service** | User registration, login/logout, profile management, GDPR data ownership | `AccountDataBean`, account methods in `TradeAction` |
| **Portfolio Service** | Holdings management, P&L calculation, position tracking | `HoldingDataBean`, holding/portfolio methods |
| **Quote Service** | Real-time stock price retrieval, market data streaming | `QuoteDataBean`, quote methods, `MarketSummaryDataBean` |
| **Order Service** | Buy/sell order placement, order lifecycle state machine | `OrderDataBean`, order methods, `TradeSLSB` orchestration logic |
| **Market Simulation Service** | Automated market activity, price fluctuation, benchmark load generation | `TradeAction.marketSummary()`, `TradeBuildDB`, driving logic |
| **Settlement Adapter Service** | COBOL bridge, end-of-day batch file generation/ingestion, idempotency | New — bridges COBOL fixed-width protocol |

**Web/API Gateway** (not a microservice, but an infrastructure component): The `daytrader-ee7-web` module becomes a thin API Gateway / BFF (Backend For Frontend) that routes to downstream services. Legacy servlet endpoints are preserved here during the strangler fig transition, forwarding to services as they come online.

### 1.2 Maintainability Concerns in Decomposition Choices

**Tightly coupled component: Order ↔ Portfolio ↔ Account**

An order placement touches three domains: it must validate the account has buying power (Account), create an order record (Order), and eventually update a holding (Portfolio). In the monolith, this is a single local transaction. In microservices, this is a distributed saga.

**Decision**: Use a choreography-based saga with domain events (`OrderPlaced`, `OrderFulfilled`, `HoldingUpdated`) rather than an orchestrated saga. Rationale: orchestrated sagas centralize logic back into an orchestrator service, recreating the god-object problem. Choreography keeps behavior local to each service, making each service independently analyzable.

**Coupling that must NOT survive extraction:**

- The shared JPA entity model (`com.ibm.websphere.samples.daytrader.entities`) must not become a shared library imported by all services. Each service defines its own internal model. Only API DTOs (Data Transfer Objects) cross service boundaries via OpenAPI contracts.
- `TradeConfig` global state (singleton with benchmark parameters) must be externalized to a config service or Kubernetes ConfigMaps, not copied into each service.

---

## 2. Data Strategy

### 2.1 Database-per-Service

Each service owns its schema and data store. No service reads another service's database directly.

| Service | Primary Store | Rationale |
|---|---|---|
| Account Service | PostgreSQL (EU-West primary, replicated) | Relational, GDPR-sensitive, requires audit log |
| Portfolio Service | PostgreSQL | Relational, strong consistency for holding positions |
| Quote Service | Redis (L1 cache) + TimescaleDB (time-series history) | High-read, time-series optimized, cache-first |
| Order Service | PostgreSQL + outbox table | ACID order state machine, outbox for saga events |
| Market Simulation | In-memory / ephemeral PostgreSQL | Benchmark data; replaceable |
| Settlement Adapter | PostgreSQL (audit log) + file system (batch files) | Batch-oriented, append-only |

### 2.2 Schema Migration Strategy

**Phase 0 (Pre-extraction)**: Add a **database migration boundary** within the monolith before any service is extracted:
1. Introduce schema prefixes per domain (`acct_`, `portfolio_`, `quote_`, `order_`) in the shared database.
2. Enforce that only one domain's code accesses its prefix (via code reviews, ArchUnit rules).
3. This creates the logical separation needed to later physically split schemas without rewriting SQL.

This step is critical and often skipped — teams that skip it pay disproportionate costs during physical database splits.

### 2.3 GDPR Data Residency

**EU data constraint**: `AccountDataBean` records for EU users (identified by country code on registration) must be stored in the EU-West database cluster. All services that join on account data must respect this boundary.

**Architecture implication**: Account Service runs in EU-West as primary. Other services (Order, Portfolio) that need account data for EU users must either:
- Query Account Service via API (adds latency, but maintains single source of truth), or
- Replicate a minimal anonymized projection (e.g., `account_id`, `region`, `status`) to a read replica in each region.

**Decision**: Use a minimal projection replication approach for account metadata (non-PII: `account_id`, `region`, `account_status`). Full PII queries always go to the Account Service in EU-West. This keeps latency acceptable while avoiding PII duplication outside the EU.

**Right to Erasure implementation**:

This is the highest-risk GDPR requirement because user data is held across multiple services. A maintainable implementation requires:

1. **Erasure events**: When Account Service processes a deletion request, it publishes a `UserErasureRequested` event with the `account_id`.
2. **Service-level erasure handlers**: Each service (Portfolio, Order) subscribes to this event and pseudonymizes or hard-deletes its records. The handler logic is encapsulated within each service — no central erasure orchestrator.
3. **Erasure audit log**: Each service records the erasure action (timestamp, what was deleted/pseudonymized) in an append-only audit table. This log is retained for compliance; it contains no PII, only `account_id` and action metadata.
4. **Settlement Adapter special case**: Batch files sent to the COBOL system cannot be recalled. The Adapter maintains a mapping of `account_id` → pseudonymized identifier used in batch files, and records which batch files contained the account. Legal review determines retention obligations for regulatory records.

**Coupling risk**: If erasure logic is centralized in a shared library, changes to the erasure protocol require updating every service simultaneously. The choreography approach means each service is independently updatable.

### 2.4 Event Backbone

All inter-service asynchronous communication uses Apache Kafka. Topics are named by domain event, not by service:

```
market.quote.updated        — Quote Service → subscribers (Market Simulation, Portfolio)
order.placed                — Order Service → Account Service (reserve), Portfolio Service
order.fulfilled             — Order Service → Portfolio Service, Settlement Adapter
holding.updated             — Portfolio Service → Portfolio (internal), downstream reads
account.user.erasure.requested — Account Service → all services
settlement.batch.submitted  — Settlement Adapter → Order Service (confirmation)
```

**Schema registry**: All events use Avro schemas registered in a Confluent-compatible Schema Registry. This is a **critical maintainability investment**: without schema versioning, a single producer change can silently break all consumers.

**Event versioning policy**: Use schema evolution (backward/forward compatible) for minor changes. Breaking changes require a new topic version suffix (`order.placed.v2`) with a dual-publish period during migration.

---

## 3. Real-Time Streaming Architecture

### 3.1 Market Data Distribution (<100ms Regional Budget)

The <100ms latency budget for quote updates within a region drives a specific architecture that must be maintainable over time.

**Solution**: Quote Service maintains a **Kafka MirrorMaker 2** topology:

```
Quote Service (US-East primary)
  └─ Kafka topic: market.quote.updated
       ├─ US-East consumers (local, <5ms)
       ├─ MirrorMaker 2 → EU-West Kafka cluster (<80ms transatlantic)
       └─ MirrorMaker 2 → APAC Kafka cluster (<90ms)
```

Each regional Kafka cluster re-publishes to regional consumers. Regional Quote Service replicas (read-only) serve WebSocket/SSE connections from end users in that region.

**Maintainability design**:
- Regional replicas are **stateless read replicas** of the Quote Service, not independent services with their own write paths. This prevents divergence.
- The single write path for quote updates is in US-East (or whichever region is primary). Failover to a secondary write path requires a controlled failover procedure, not automatic promotion (to prevent split-brain).
- WebSocket connection management is separated from quote processing: a dedicated **Market Streaming Service** (lightweight, stateless) handles client connections and subscribes to the regional Kafka topic. This separation means the Quote Service can be updated without affecting active WebSocket connections.

### 3.2 Latency Monitoring as a First-Class Concern

OpenTelemetry traces must capture `quote_generated_at` (timestamp on the producing side) and `quote_delivered_at` (timestamp when pushed to client). End-to-end latency per region must be a dashboard metric with alerting. If it is not measured from day one, it will not be maintained.

---

## 4. COBOL Settlement Adapter

### 4.1 Adapter Design

The Settlement Adapter bridges the microservices world with the legacy COBOL batch system. This is a classic **anti-corruption layer** (ACL) in Domain-Driven Design terminology.

**Fixed-width file format**: The COBOL system expects and produces fixed-width text files on a defined batch schedule (end-of-day). The Adapter must:
1. Collect fulfilled orders from Order Service (via Kafka `order.fulfilled` events) throughout the day into a staging table.
2. At the batch cutoff time, generate the fixed-width settlement file and place it in the agreed file exchange location (SFTP or shared NFS).
3. Ingest the COBOL system's response file (settlement confirmations) and publish `settlement.batch.submitted` events back to Order Service.

**Why this must be a separate service and not inline in Order Service**: The COBOL integration is a cross-cutting concern that will change on a different schedule than order processing. Settlement file format changes, batch timing changes, and COBOL system upgrades should not require Order Service deployments.

### 4.2 Maintainability Considerations

**Fixed-width format as a hidden coupling**: The most dangerous aspect of COBOL integration is that the file format is an implicit contract with no schema enforcement. Changes to the COBOL system may be communicated informally.

**Mitigation**:
- Define the fixed-width format as a **code-level specification** (Java record with explicit field offsets, widths, and types), not as documentation. The specification is the test.
- Write **golden file tests** that verify the Adapter produces bit-perfect output given known input orders. These tests run in CI and will catch any format regression.
- Maintain a **compatibility matrix** (version of Adapter tested against which batch file format version) as a commit-tracked document.

**Idempotency**: The Adapter must handle re-processing of duplicate `order.fulfilled` events (Kafka at-least-once delivery). Each order gets a deterministic idempotency key in the staging table. This is testable in isolation.

---

## 5. Zero-Downtime Migration (Strangler Fig)

### 5.1 Migration Phasing

The strangler fig pattern works by routing traffic to either the monolith or the new services at the API Gateway level, gradually shifting the balance.

**Phase 0 — Preparation (Months 1–2)**:
- Add schema prefix isolation to the shared database (see §2.2).
- Add ArchUnit tests to enforce module boundaries in the monolith.
- Stand up Kubernetes cluster, Istio, Kafka, Schema Registry, and observability stack (Prometheus, Jaeger, OpenTelemetry Collector).
- Deploy monolith to Kubernetes (containerize it). This is the first zero-downtime milestone — the monolith now runs in the target platform.
- Add health endpoints, readiness probes, and distributed tracing to the monolith (OpenTelemetry Java agent, zero code changes).

**Phase 1 — Extract Quote Service (Months 3–4)**:
- Quote Service is the highest-read, lowest-write-coupling service. Ideal first extraction.
- Deploy Quote Service alongside monolith. Route `GET /quotes/**` through Istio VirtualService to Quote Service; all other traffic to monolith.
- Monolith continues to write quotes (price updates from Market Simulation). Quote Service reads from the shared database initially (controlled violation of database-per-service, flagged as temporary with a deadline).
- Validate latency SLOs (<100ms regional). Set up MirrorMaker 2 regional replication.
- **Testability gate**: Quote Service must pass contract tests against monolith's existing behavior before traffic is shifted.

**Phase 2 — Extract Account Service + GDPR Compliance (Months 5–7)**:
- Account Service is extracted with its own database. EU-user data is migrated to EU-West cluster using a live migration pattern (dual-write → verify → cut over).
- GDPR erasure choreography is implemented and tested with simulated erasure events.
- Route `POST /login`, `POST /register`, `GET /account/**` to Account Service.
- Monolith calls Account Service API for account validation (via service mesh internal routing).

**Phase 3 — Extract Order Service + Settlement Adapter (Months 8–11)**:
- Most complex extraction due to distributed saga requirements.
- Settlement Adapter deployed and integrated with COBOL system in parallel (shadow mode first — generates files but does not submit them; compares with monolith output).
- Order Service deployed. Saga choreography implemented (OrderPlaced → Account reserve → Portfolio update).
- Traffic cut over for `POST /orders/**`.
- Monolith's `TradeAction` order methods deprecated and replaced by HTTP calls to Order Service.

**Phase 4 — Extract Portfolio Service + Market Simulation + Monolith Decommission (Months 12–18)**:
- Portfolio Service extracted. Holdings data migrated.
- Market Simulation Service extracted (lower priority — primarily for benchmarking).
- Legacy web module (BFF) rationalized — JSPs either migrated to a modern frontend or formally deprecated.
- Monolith decommissioned after all traffic is verified on services.

### 5.2 Traffic Shifting Mechanism

Istio VirtualService weight-based routing enables gradual traffic shifts (e.g., 5% → 25% → 50% → 100%) with rollback capability in seconds (kubectl apply a previous VirtualService config). This is the key zero-downtime mechanism.

**Canary deployment pattern for each service**: Each new service is deployed alongside the monolith. Traffic is shifted in increments. Metrics (error rate, latency p99) are monitored at each increment. Automated rollback if error rate exceeds threshold.

---

## 6. Kubernetes/Istio Operational Architecture

### 6.1 Service Mesh Configuration

Each service requires:

**Health checks**:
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
  initialDelaySeconds: 10
  periodSeconds: 5
```

Both endpoints are implemented using MicroProfile Health (compatible with Liberty) or Spring Boot Actuator.

**Circuit breakers** (Istio DestinationRule):
```yaml
trafficPolicy:
  outlierDetection:
    consecutive5xxErrors: 5
    interval: 10s
    baseEjectionTime: 30s
    maxEjectionPercent: 50
```

**Distributed tracing**: OpenTelemetry Java agent attached to each service JVM. Traces propagated via W3C TraceContext headers across service-to-service calls. Jaeger or Tempo as backend.

### 6.2 Namespace and Network Policy Design

Services are deployed in namespace-per-domain (`account-ns`, `quote-ns`, `order-ns`, `portfolio-ns`, `settlement-ns`). Network policies restrict cross-namespace traffic to only declared service-to-service paths. This is a **maintainability investment**: it makes the actual inter-service dependency graph visible and enforced, preventing unauthorized coupling from creeping in.

**GDPR namespace**: EU-user-sensitive workloads in Account Service are deployed with node affinity rules that pin pods to EU-West nodes only:
```yaml
nodeAffinity:
  requiredDuringSchedulingIgnoredDuringExecution:
    nodeSelectorTerms:
    - matchExpressions:
      - key: topology.kubernetes.io/region
        operator: In
        values: ["eu-west-1"]
```

---

## 7. API Contract Management

### 7.1 OpenAPI-First Development

Every service exposes an OpenAPI 3.1 specification as its contract. This spec is:
- Committed to source control alongside service code.
- Versioned independently of the service version.
- Tested via **consumer-driven contract tests** (Pact or Spring Cloud Contract).

Consumer-driven contract testing is the highest-ROI maintainability investment in a microservices system. Without it, interface changes silently break consumers and are only discovered in integration environments (expensive) or production (catastrophic).

### 7.2 Backward Compatibility Policy

- Minor versions: additive changes only (new optional fields, new endpoints).
- Breaking changes: new major version, dual-support period (minimum 6 months for internal consumers, 12 months for external consumers if any).
- API Gateway routes `v1` and `v2` simultaneously during transition.

---

## 8. Testability Architecture

Testability must be designed in, not added later. The following structure applies to every service:

### 8.1 Test Pyramid per Service

```
E2E Tests (few, slow)
  └─ Full Kubernetes deployment tests, contract validation
Integration Tests (moderate)
  └─ Database integration (Testcontainers), Kafka integration (Testcontainers)
  └─ External service stubs (WireMock for HTTP, Kafka test topics for events)
Unit Tests (many, fast)
  └─ Domain logic, saga steps, file format generation
  └─ Pure Java/Kotlin, no Spring context, no database
```

**Key testability requirement**: Domain logic (order validation, account balance calculation, holding P&L, file format generation) must be extractable into pure functions with no infrastructure dependencies. If a business rule cannot be tested without starting a database, it has been coupled to infrastructure — this is a design smell.

### 8.2 Saga Testability

Distributed sagas are notoriously difficult to test. The choreography design (§1.2) allows each saga step to be tested as an independent event handler:

- Unit test: Does `OrderFulfilledHandler` in Portfolio Service correctly update holdings given a known `OrderFulfilled` event?
- Integration test: Does the full saga produce the correct final state given injected Kafka events?
- Chaos test: Does the saga correctly compensate when `HoldingUpdateFailed` is published?

### 8.3 COBOL Adapter Testability

The Settlement Adapter must be testable without the actual COBOL system:
- A **COBOL system simulator** (simple file generator matching the expected response format) runs in CI.
- Golden file tests (§4.2) cover format correctness.
- Time-based behavior (batch cutoff, scheduling) is encapsulated behind a `Clock` interface, injectable in tests.

### 8.4 GDPR Erasure Testability

Erasure is a high-stakes operation that must be testable end-to-end:
- Each service's erasure handler has unit tests verifying it pseudonymizes the correct fields.
- An integration test fires a `UserErasureRequested` event and verifies all services have removed/pseudonymized the data within an SLA.
- A compliance audit test verifies that after erasure, a search for the `account_id` returns no PII in any service's database.

---

## 9. Observability and Analyzability

### 9.1 Structured Logging

All services emit structured JSON logs (not free-text). Mandatory fields:
- `service_name`, `service_version`
- `trace_id`, `span_id` (from OpenTelemetry context)
- `account_id` (where applicable, hashed for GDPR compliance in logs)
- `event_type` (for event-processing paths)

**GDPR in logs**: Account IDs in logs must be the internal UUID, not email addresses or names. A log correlation lookup service maps UUID → full account (available only to authorized engineers in EU operations team).

### 9.2 Metrics

Each service exposes Prometheus metrics:
- Service-level: request rate, error rate, latency (p50/p95/p99) per endpoint.
- Saga-level: saga completion rate, compensation rate, saga duration.
- Streaming-level: quote update lag per region (producer timestamp → consumer receipt).
- Settlement-level: batch file generation time, records per batch, settlement confirmation lag.

### 9.3 Dependency Graph Enforcement

The actual runtime dependency graph must match the intended architecture. This is verified by:
- **Istio telemetry**: Kiali visualizes actual service-to-service calls. Any unexpected dependency appears as an anomaly.
- **ArchUnit tests** (in each service's build): Verify that no service module directly imports another service's domain model.
- **Network policies** (§6.2): Unauthorized calls are rejected at the network level, not just detected.

---

## 10. Risk Register

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Shared database outlasts its intended deprecation date | High | High | Set a hard sunset date in Phase 2; automated tests fail if monolith's DB prefixes are accessed by extracted services |
| Distributed saga failures corrupt account/holding data | Medium | High | Saga state machine persisted; idempotency keys; compensating transactions tested in CI |
| COBOL format change discovered only in production | Medium | High | Golden file tests; shadow mode validation in Phase 3 |
| EU data leaks to non-EU regions during migration | Medium | Critical | Data migration validated by automated region-check queries before cutover; legal review gate |
| Regional latency SLO missed post-extraction | Medium | Medium | Latency tested in staging environment mirroring production topology before Phase 1 cutover |
| Schema Registry becomes single point of failure | Low | High | Schema Registry deployed in HA mode per region; schema caching in consumer clients |
| Consumer-driven contract tests not adopted by teams | High | High | Contract tests are CI gate — PRs cannot merge without passing contract tests |

---

## 11. Key Maintainability Anti-Patterns to Avoid

The following decisions, commonly made in microservices migrations, create disproportionate future maintenance costs:

1. **Shared domain model library**: Tempting to create a `daytrader-common` JAR with `AccountDTO`, `OrderDTO`, etc. shared by all services. This creates a distributed monolith — every service is coupled to the shared library's release cycle. **Avoid**: each service defines its own API DTOs; transformations happen at service boundaries.

2. **Orchestrated saga as a central service**: A "saga orchestrator service" that coordinates Order → Account → Portfolio transitions recreates the `TradeAction` god-object at the infrastructure level. **Avoid**: use choreography.

3. **Direct database reads across service boundaries**: "Just for reporting" or "just temporarily" — this justification is always used and never cleaned up. **Avoid**: enforce via network policies and ArchUnit rules from day one.

4. **GDPR compliance as a single shared library**: A `gdpr-compliance-utils` library used by all services couples all services to its upgrade cycle. **Avoid**: GDPR concerns (erasure, field marking) are native to each service's domain model and tested independently.

5. **Treating the API Gateway as a service**: The BFF/Gateway should be a routing layer, not a business logic container. If business logic accumulates in the Gateway, it becomes the new monolith. **Enforce**: Gateway code is limited to routing, auth, rate limiting, and protocol translation. No entity logic.

6. **Skipping consumer-driven contract tests**: The most common maintainability failure mode in microservices. When a producer changes an API, consumers only discover the break in integration testing or production. **Enforce**: Pact broker in CI, contract tests are mandatory.

---

## 12. Implementation Sequencing Summary

```
Month 1–2:   Phase 0 — Platform + schema preparation
Month 3–4:   Phase 1 — Quote Service extraction + regional streaming
Month 5–7:   Phase 2 — Account Service + GDPR compliance infrastructure
Month 8–11:  Phase 3 — Order Service + Settlement Adapter (COBOL bridge)
Month 12–18: Phase 4 — Portfolio Service + Market Simulation + monolith decommission
```

Each phase ends with:
- Traffic fully shifted for extracted service(s)
- Monolith's code for extracted domain deprecated and gated by feature flag
- Consumer contract tests green for all service interfaces
- Observability dashboards live with alerting configured
- Retrospective and architecture decision record (ADR) committed

---

## Self-Assessment

### Blind Spots

1. **Network and infrastructure costs**: This plan focused heavily on code structure, API contracts, and data strategy. It does not adequately address the operational cost increase that microservices bring: more services mean more network hops, more TLS termination, more infrastructure to provision and maintain. The latency budget analysis for inter-service calls (especially Order → Account → Portfolio in a saga) is underspecified. A performance-focused analysis should model the actual latency added by service mesh sidecar overhead and cross-service API calls for the most common trading operations.

2. **Team structure and Conway's Law**: The plan assumes services can be assigned to teams and maintained independently, but the current DayTrader team structure is unknown. If a single team owns all services, the governance overhead of consumer-driven contract testing may exceed its value. The plan does not address team topology or how to organize ownership of the event schema registry and shared infrastructure components (Kafka, Schema Registry, observability stack). An organizational design perspective would identify who owns cross-cutting concerns.

3. **Security posture**: GDPR compliance is addressed from a data residency and erasure perspective, but the plan underspecifies authentication and authorization between services. How does Order Service verify that the account_id in a request is authentic? Does the API Gateway validate JWTs? Does service-to-service communication use mTLS (Istio provides this, but it needs policy enforcement)? The security threat model for a financial trading system is not analyzed.

### Low Confidence Areas

1. **COBOL adapter format compatibility**: The golden file test approach is only as good as the completeness of the captured test cases. If the COBOL system has undocumented edge cases (e.g., special handling of specific account types, currency formatting for non-USD trades), the Adapter may produce files that pass CI tests but are rejected by the COBOL system. This risk is mitigated by shadow mode, but the confidence in the completeness of test coverage is low without access to the actual COBOL system documentation.

2. **<100ms regional latency SLO feasibility**: The plan assumes transatlantic MirrorMaker 2 replication can achieve <80ms end-to-end. This depends heavily on actual network topology and hosting provider choices. AWS us-east-1 → eu-west-1 round-trip latency is typically 80–90ms, leaving very little margin. If the quote processing pipeline adds any overhead (serialization, Schema Registry lookup, Kafka producer acks), the SLO may be structurally unachievable without a different architecture (e.g., CDN edge push, WebSocket relay nodes closer to users). This deserves dedicated performance modeling.

3. **EU data migration without downtime**: Live-migrating account data for EU users to a separate database cluster while the monolith continues to write is a high-risk operation. The dual-write → verify → cut-over approach is the right pattern, but the details of how to handle in-flight transactions during the cut-over window are not fully specified. The confidence in zero data loss during this migration is moderate; it requires a detailed runbook and likely a maintenance window for the cut-over moment even within an otherwise zero-downtime migration.

### Suggestions for Other Analytical Perspectives

1. **Performance and scalability perspective**: Model the throughput of the Order Service saga under peak load. DayTrader is a benchmark application — understand what the target TPS is and validate that the choreography-based saga can sustain it. Also model Quote Service write throughput during market simulation (many simultaneous price updates) and validate that Kafka replication can meet the regional latency budget.

2. **Security perspective**: Threat-model the inter-service communication. Who can call Order Service? Can a compromised Quote Service inject false prices that trigger fraudulent orders? How is the COBOL file exchange secured (SFTP authentication, file integrity validation)? GDPR right to erasure has security implications — can a malicious actor trigger erasure of another user's data?

3. **Operational complexity and cost perspective**: Evaluate the realistic operational burden of running 6+ services, a Kafka cluster, a Schema Registry, a service mesh, Testcontainers in CI, Pact broker, Jaeger, and multi-region deployments. For a team that previously maintained a single Liberty application, this represents a step-change in operational complexity. Assess whether a modular monolith (well-structured, with clean internal domain separation) might achieve most of the maintainability goals at a fraction of the operational cost, reserving microservices extraction for only the components that genuinely need independent scaling (Quote Service, Order Service).
