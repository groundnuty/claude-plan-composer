# Merged Plan

## DayTrader Monolith Decomposition: Cloud-Native Migration

---

## Table of Contents

1. [Pre-Migration Decision Checklist](#1-pre-migration-decision-checklist)
2. [Service Decomposition](#2-service-decomposition)
3. [Data Strategy](#3-data-strategy)
4. [Risk Management](#4-risk-management)
5. [Deployment and Migration Approach](#5-deployment-and-migration-approach)
6. [Implementation Sequencing](#6-implementation-sequencing)
7. [Architectural Decisions Index](#7-architectural-decisions-index)
8. [Formally Evaluated Alternatives](#8-formally-evaluated-alternatives)

---

## 1. Pre-Migration Decision Checklist

> [Source: critical-review] The following questions must have **documented answers before a single line of migration code is written**. Undocumented assumptions are pre-conditions, not post-hoc risks.

1. Is DayTrader a production trading system or a benchmark application? The answer changes the entire plan.
2. Has the team measured the current system's actual bottlenecks? Are there specific operations that cannot scale? Which ones?
3. Has a modular monolith been formally evaluated and rejected? On what grounds?
4. Is the 100ms APAC latency SLA based on measured network RTT, or is it a business assumption? (US→APAC RTT is physically ~150ms.)
5. Has a GDPR legal opinion been obtained on the conflict between Art. 17 (right to erasure) and MiFID II Art. 25 (7-year financial record retention)?
6. Does the team have access to the COBOL copybook documentation? If not, what is the plan?
7. Who owns platform engineering? Is there budget for a dedicated platform engineer hired before Month 1?
8. What is the budget and timeline tolerance? A 30-month migration is realistic; a 12-month timeline will produce a distributed monolith.

---

## 2. Service Decomposition

### 2.1 Decomposition Justification and PoC Gate

Full six-service decomposition is the default path of this plan. However, committing to all six services unconditionally — before measuring actual outcomes — is the most common cause of the Distributed Monolith anti-pattern.

**Resolution**: Full decomposition proceeds, but Quote Service extraction (Months 6–9) is a formal proof-of-concept. At Month 9, a written ADR must document actual operational overhead, team velocity impact, observed latency improvements, and saga/distributed-systems debugging cost. If the PoC shows benefits do not justify complexity, the plan **pivots to Selective Extraction** (Quote Service + Market Data Streaming + Settlement Adapter only, with Account/Portfolio/Order remaining as a modular monolith). This decision is binding and cannot be overridden by schedule pressure. See [Section 8](#8-formally-evaluated-alternatives) for the full alternatives analysis.

**Trade-off**: Committing to full decomposition maximises long-term scalability and bounded-context independence, but increases operational complexity, platform engineering overhead, and total timeline. This cost is accepted conditionally — it is re-evaluated at the Month 9 gate rather than assumed correct from the outset.

### 2.2 Six Bounded Contexts

**Account Service**
- Responsibility: User registration, authentication, profile management, GDPR owner
- Owns: `ACCOUNTPROFILE`, `ACCOUNT` tables → `account-db` (PostgreSQL)
- GDPR Owner: Issues per-user DEKs via HashiCorp Vault; handles Right-to-Erasure via crypto-erasure
- Key APIs: `POST /accounts`, `GET /accounts/{userId}`, `PUT /accounts/{userId}`, `DELETE /accounts/{userId}` (erasure), `POST /auth/login`, `POST /auth/logout`
- Issues JWTs used mesh-wide. **PII storage isolated here only** — all other services receive opaque user IDs, never PII fields. [Source: security]
- **Synchronous Chokepoint Mitigation**: Every other service originally depends on Account Service for JWT validation — a synchronous single point of failure. Resolution: JWT validation is performed **locally by each service** using Account Service's public key. Account Service is consulted only for token revocation, via a revocation cache with TTL ≤ 60s. This eliminates the session-validation dependency chain while preserving centralized issuance. [Source: critical-review]

**Quote Service**
- Responsibility: Real-time and historical stock quotes
- Owns: `QUOTE` table → `quote-db` (PostgreSQL) + Redis cache
- CQRS: write model (Kafka consumer → PostgreSQL primary); read model (Redis write-through cache, TTL=5s + PostgreSQL read replica)
- Key APIs: `GET /quotes/{symbol}`, `GET /quotes` (batch), `SSE /quotes/stream`
- SSE endpoint subscribes to Redis Pub/Sub channel per symbol
- Redis cache ownership: quote-service exclusively — no other service writes to the quote cache [Source: performance]
- Lowest-risk extraction target: read-heavy, no PII, no financial write path

**Order Service**
- Responsibility: Buy/sell order lifecycle; saga orchestration for the trading flow
- Owns: `ORDERS` table, `ORDER_EVENTS` (append-only audit log), `ORDER_SAGA_STATE` (observable saga state) → `order-db` (PostgreSQL)
- Saga orchestration (not choreography): see ADR-001
- Idempotency keys required on **all** write paths
- Highest-risk extraction: requires extended shadow mode (minimum 4 weeks), chaos testing, and explicit go/no-go criteria before any live traffic
- Key APIs: `POST /orders` (buy/sell), `GET /orders/{orderId}`, `GET /orders/user/{userId}`

**Portfolio Service**
- Responsibility: Holdings tracking and portfolio valuation
- Owns: `HOLDING` table → `portfolio-db` (PostgreSQL)
- Consumes: `order.completed` events from Kafka
- **Explicit consistency contract**: Order→Portfolio consistency is eventual. This is a deliberate architectural choice with direct financial reporting implications — a stale portfolio display is not merely a UX inconvenience but a correctness risk. The UI must surface a staleness warning. See Risk R3.

**Market Simulation Service**
- Responsibility: Benchmark load generation **only** — not a production business service
- Deployed as optional component; disabled in production EU regions via feature flag
- Configurable tick rate: 100 symbols × 10 ticks/s = 1,000 msgs/s in stress mode [Source: performance]
- **Must be explicitly DENY-listed from production Order Service** via Istio `AuthorizationPolicy` (SPIFFE identity deny) from Phase 0 — before any service extraction begins. A misconfigured Market Sim producing synthetic trades to production Order Service is a critical integrity incident. [Source: security, SF-10]

**Settlement Adapter**
- Responsibility: COBOL legacy bridge for end-of-day batch processing
- Deployed as Kubernetes `CronJob` — not a long-running service
- Generates SFTP-delivered batch files for mainframe processing with HMAC integrity checks
- Not a real-time service; no synchronous call path
- Requires 10 consecutive EOD dry-run cycles before production cutover (non-negotiable gate G4)

### 2.3 The God Service Problem

`TradeSLSBBean.buy()` currently touches `ORDERS`, `HOLDING`, and `ACCOUNT` in a single JTA transaction — this is the primary decomposition challenge. With 493 methods on `TradeService`, no automated refactoring tool can cleanly decompose this class. Manual analysis of the call graph is required before Phase 3 (Order Service extraction). Plan 6 weeks of analysis time in the Order Service phase budget. [Source: maintainability]

### 2.4 Frontend Decomposition Gap

> [Source: maintainability] **This is a structural omission requiring a parallel workstream.**

The JSP/Servlet frontend (`daytrader-ee7-web`) calls EJBs via JNDI lookup. The strangler proxy cannot transparently route JSP-rendered pages. Extracting backend services without a corresponding frontend migration plan creates a permanent hybrid architecture that is harder to maintain than either a full monolith or fully separated services.

Frontend migration is not covered in detail in this plan, but a frontend migration workstream **must be scheduled and resourced** concurrently with Phase 2+ (Account Service extraction). Failure to do so will leave the system in a hybrid state indefinitely.

### 2.5 Kafka Topic Ownership Matrix

| Topic | Producer | Consumers |
|---|---|---|
| `quote.updated` | Quote Service | Portfolio Service, Market Sim (non-prod only) |
| `order.placed` | Order Service | Portfolio Service, Settlement Adapter |
| `order.completed` | Order Service | Portfolio Service |
| `order.failed` | Order Service | Dead-letter queue + alerting |
| `account.created` | Account Service | Audit Sink |
| `user.deleted` | Account Service | Portfolio Service, Order Service, Settlement Adapter |
| `audit.events` | All services (strict Write ACL) | Audit Sink Service |

**Audit topic integrity** [Source: security, SF-11]: The `audit.events` topic is an attack surface. Any service with write access can flood it with false records or suppress real events. Controls required:
- Strict Write ACLs per service SPIFFE identity
- `cleanup.policy=delete` (not compact)
- Sequence-gap monitoring by the Audit Sink Service

### 2.6 ADR-001: Saga Orchestration over Choreography

**Decision**: Use orchestrated sagas (state machine in `order-service`) for the buy/sell flow.

**Rationale**: The buy/sell flow has complex failure modes — insufficient funds, partial execution, settlement failure — that require explicit state tracking. An orchestrator makes state observable (queryable `ORDER_SAGA_STATE` table) and directly testable (state machine unit tests). Choreography would scatter saga state across event logs, making failure diagnosis and testing significantly harder. [Source: maintainability]

**Alternatives considered**:
- Pure choreography: rejected — saga state invisible in production; debugging cascaded event failures is prohibitively difficult
- Two-phase commit (XA): rejected — requires an XA transaction manager incompatible with independently deployed services

**Trade-off**: Orchestration creates coupling between `order-service` and the saga coordinator. This coupling is accepted in exchange for analyzability and testability. The coupling is bounded within `order-service` and does not extend to other services.

**Cross-dimension impact**: This decision increases coupling within `order-service` (Risk) but reduces debugging complexity (Maintainability) and makes chaos testing more tractable (Deployment).

---

## 3. Data Strategy

### 3.1 Target State

Database-per-service with no cross-service direct database queries. All inter-service data exchange via:
- REST APIs for synchronous calls
- Kafka events for asynchronous communication

### 3.2 GDPR Data Architecture

**Account Service as GDPR Owner**: All PII stored exclusively in `account-db`. All other services receive opaque user IDs only.

**Per-User DEK Crypto-Erasure Strategy** [Source: security]

1. On account creation, generate a per-user Data Encryption Key (DEK) via HashiCorp Vault
2. All PII fields in Kafka event payloads are encrypted with the user's DEK before publishing
3. On erasure request:
   - Account Service marks `account.status = DELETED` in `account-db`
   - Vault DEK is revoked and deleted (crypto-erasure: data becomes unreadable without physical deletion from the immutable Kafka log)
   - `user.deleted` event published to Kafka (no PII in payload, only opaque `userId`)
   - Portfolio Service and Order Service consume `user.deleted` and purge their EU-pinned records from their respective databases
   - Settlement Adapter queues a COBOL-side erasure file for the EOD batch
4. Erasure proof: Vault audit log + `user.deleted` event timestamp constitute the erasure record

**⚠️ Non-Negotiable Legal Gate** [Source: critical-review]: GDPR Art. 17 (right to erasure) and MiFID II Art. 25 (7-year financial record retention) directly conflict for EU trading data. The crypto-erasure mechanism above is the proposed technical implementation. However, **a written legal opinion on pseudonymisation strategy must be obtained before any EU data architecture is implemented** (Gate G1, Month 3–6). The legal review may determine that order records must be pseudonymised rather than crypto-erased. No EU user data may be routed to any new service until Gate G1 is complete.

**EU Data Residency**: EU tenant data pinned to EU-West cluster via Kubernetes namespace + Istio egress policies. Separate PostgreSQL clusters for EU user data. MirrorMaker2 for cross-region Kafka replication must include PII topic filtering to prevent EU-pinned data from replicating to APAC clusters. [Source: security]

### 3.3 Schema Strategy

**ADR-003: Schema Registry Mandatory for All Kafka Events** [Source: maintainability]

- Every Kafka topic schema registered in a schema registry (Avro or Protobuf; **no unstructured JSON**)
- Schema registry enforces compatibility rules at publish time, preventing invisible contract drift between producer and consumer services
- Kafka ACLs: deny-by-default (`allow.everyone.if.no.acl.found=false`) — mandatory
- Event schema fields carry PII classification tags (`pii=true/false`) enforced in the schema registry [Source: security]

**⚠️ Shared Library Anti-Pattern** [Source: maintainability]: A `daytrader-common` JAR for shared DTOs is a modularity trap. Changes to the common JAR force recompilation and redeployment of all dependent services, creating a hidden coupling mechanism equivalent to the monolith. **Only event schema definitions should be shared, via schema registry stubs — not a shared JAR.**

### 3.4 Migration Write Strategy

**Preferred approach**: API-based integration — update the monolith to call the new service's API instead of writing to the database directly. This avoids dual-write complexity entirely and is the correct approach wherever feasible.

**When dual-write is unavoidable** (e.g., CDC catch-up during transition):
- Define write ownership protocol explicitly before any dual-write begins (which system is authoritative for which fields)
- Daily reconciliation job with automated diff reporting
- 7-day zero-divergence gate before cutover [Source: security]
- Cutover blocked if Debezium CDC lag exceeds 60 seconds [Source: maintainability]

**⚠️ Dual-Write Warning** [Source: critical-review]: Dual-write is the most common cause of financial data corruption. A split-brain resulting from a partial write failure (one side succeeds, the other fails) is not recoverable without manual reconciliation for financial data. Avoid wherever possible.

**Expand/Contract pattern**: All schema migrations use expand/contract (add column, migrate data, drop old column in separate deployments). No big-bang cutovers.

**Prohibited**: Cross-schema SQL views during the transition period. Cross-schema views are invisible dependencies that block later physical database separation and will be discovered only when separation is attempted — at the worst possible time. [Source: critical-review]

### 3.5 Quote Service CQRS

The Quote Service read path is the highest-throughput path in the system. CQRS is applied to separate scaling concerns [Source: performance]:

- **Write model**: Kafka consumer writes each `QuoteUpdated` event to PostgreSQL primary
- **Read model**: Redis write-through cache (key: symbol, TTL=5s) + PostgreSQL read replica for cache misses
- **SSE endpoint**: subscribes to Redis Pub/Sub channel per symbol
- Cache invalidation owned exclusively by `quote-service` — no other service writes to the quote cache; this ownership boundary is enforced by policy and documented in the service contract

### 3.6 Order Service Event Store

`order-service` uses an append-only `ORDER_EVENTS` table for a complete audit trail and an `ORDER_SAGA_STATE` table for observable saga state. Projections are rebuilt from events.

**Conditional adoption note** [Source: critical-review]: Full event sourcing (where the event log is the system of record and all state is derived from projections) is operationally complex — projection rebuild times under failure, debugging event-replay side effects, and snapshot management are non-trivial. **Adopt full event sourcing only if the team has prior production experience with it.** If not, use a standard relational `ORDERS` table as the primary store with the append-only `ORDER_EVENTS` table as a secondary audit log and Kafka replay source.

### 3.7 Connection Pooling — Mandatory Prerequisite

> [Source: performance] **PgBouncer is a mandatory prerequisite that must be deployed before Order Service extraction begins.**

At peak pod count (12 Quote + 10 Order + 8 Account pods × 10 connections each = 300 connections), PostgreSQL's default `max_connections=200` is exceeded, causing cascading `too many connections` failures across all services.

- Configuration: transaction-mode pooling, `pool_size=50` per service
- Monitor `pg_stat_activity.count` in Prometheus; alert threshold at 80% of `max_connections`
- Deploy and validate PgBouncer during the Portfolio Service phase (Month 15–18) so it is fully operational before Order Service extraction (Month 18–24)

---

## 4. Risk Management

### 4.1 Risk Register

| ID | Risk | Likelihood | Impact | Mitigation | Residual Risk |
|---|---|---|---|---|---|
| R1 | **Distributed Monolith Anti-Pattern**: decomposition produces services with all the complexity of microservices and none of the scalability benefits | HIGH | HIGH | ADR discipline; ArchUnit enforcement; schema registry; no shared JAR; observable saga state; MRAT scorecard tracked quarterly | MEDIUM — mitigations reduce but do not eliminate |
| R2 | **Account Service Synchronous Chokepoint**: every service validates JWT against Account Service; Account degradation cascades mesh-wide | MEDIUM | HIGH | JWT validated locally via public key; Account Service consulted only for revocation (revocation cache TTL ≤60s) | LOW |
| R3 | **Order→Portfolio Eventual Consistency**: financial portfolio shows stale data after order execution; not a UX inconvenience — a correctness risk | HIGH | HIGH | Explicit architectural choice documented; saga compensating transactions; staleness warning in UI; settlement reconciliation | MEDIUM — inherent to eventual consistency model |
| R4 | **COBOL Settlement Integration Failure**: copybook documentation incomplete; batch format changes break EOD reconciliation | MEDIUM | HIGH | 10 consecutive EOD dry-run cycles in staging (Gate G4); COBOL team liaison embedded; HMAC integrity checks; manual fallback procedure documented | MEDIUM |
| R5 | **APAC 100ms Latency SLA Physically Infeasible**: US→APAC RTT is physically ~150ms; SLA cannot be met with US-primary source | HIGH | MEDIUM | Renegotiate SLA to 150ms for APAC (preferred); OR AWS Global Accelerator; OR edge Market Data Streaming in APAC. Measure actual RTT in Phase 0 before deciding. | LOW if SLA renegotiated |
| R6 | **GDPR/MiFID II Legal Conflict**: Art. 17 erasure conflicts with 7-year financial record retention for EU trading data | HIGH | CRITICAL | Legal opinion obtained before Month 7 (Gate G1); no EU data routing begins until complete | LOW if gate enforced |
| R7 | **Saga Compensation Failure**: buy/sell saga partially executes; compensating transactions fail or execute incorrectly; financial inconsistency | MEDIUM | CRITICAL | Chaos Mesh injection before Phase 3 cutover (Gate G3): kill `account-service` mid-saga, kill `order-service` mid-saga, Kafka partition failure; `ORDER_SAGA_STATE` monitored; dead-letter alerting | MEDIUM |
| R8 | **Dual-Write Split-Brain**: partial write failure leaves monolith and new service databases inconsistent; unrecoverable without manual reconciliation for financial data | MEDIUM | HIGH | Prefer API-based integration; if dual-write required, define write ownership protocol first; daily reconciliation; 7-day zero-divergence gate; CDC lag gate (60s) | LOW if API-based migration used |
| R9 | **PostgreSQL Connection Exhaustion**: peak pod count exceeds `max_connections=200` | HIGH | HIGH | PgBouncer transaction-mode pooling mandatory before Phase 3; `pool_size=50` per service; monitor `pg_stat_activity` | LOW |
| R10 | **Shared Library Creep**: `daytrader-common` JAR becomes hidden coupling mechanism; changes force recompilation of all services | MEDIUM | MEDIUM | Schema registry stubs only (no shared JAR); ArchUnit rules banning inter-service imports; enforced in CI | LOW |
| R11 | **Market Simulation Leaking to Production**: synthetic trades reaching production Order Service | LOW | CRITICAL | Istio `AuthorizationPolicy` explicit DENY from `market-sim-service` SPIFFE identity to `order-service` in `trading-prod` namespace from Phase 0; re-verified in every subsequent phase | VERY LOW |
| R12 | **Platform Engineering Capacity Underestimated**: platform management (Kubernetes, Istio, Kafka, Vault, observability) consumes 30–50% of engineering capacity in early phases | HIGH | HIGH | Dedicated platform engineer hired before Month 1; budget explicitly allocated; not absorbed into feature teams | MEDIUM |
| R13 | **Audit Topic Integrity**: service writes false records to `audit.events` or suppresses real ones | LOW | HIGH | Strict Write ACLs per SPIFFE identity; `cleanup.policy=delete`; sequence-gap monitoring by Audit Sink Service | VERY LOW |
| R14 | **Strangler Facade Complexity**: routing logic grows to thousands of lines nobody fully understands; becomes a second monolith | MEDIUM | MEDIUM | Facade routing rules limited to <200 lines generated from configuration; facade complexity is a tracked CI metric; no business logic in facade | LOW |
| R15 | **Rollback After Database Cutover**: Istio weight revert is insufficient once the new service's database has diverged from the monolith | HIGH | HIGH | Pre-cutover reconciliation snapshot per phase; rollback procedure documented per service before cutover; RTOs: Quote/Account <2 min, Order 5–10 min (saga drain required) | MEDIUM |
| R16 | **Frontend/Backend Hybrid**: JSP frontend calls EJBs via JNDI while backends are microservices; harder to maintain than either extreme | HIGH | MEDIUM | Frontend migration workstream scheduled concurrently with Phase 2+; defined hybrid period with explicit end date; decommission timeline documented | MEDIUM |
| R17 | **BCrypt Login Throughput Ceiling**: 300 req/s ceiling at 6 Account pods; login latency climbs to 2–5s under market-open burst | MEDIUM | MEDIUM | Pre-scale Account pods to 8 via CronJob at T-5 min before market open; reduce bcrypt cost 12→10; JWT session TTL=8h; evaluate Argon2id (memory-hard, more predictable under concurrency) | LOW |
| R18 | **Istio Pilot Restart Impact**: Istio control plane restart causes ~15–30s of stale xDS data; trading platform experiences routing instability | LOW | MEDIUM | Benchmark Istio pilot restart impact in Phase 0; rolling restart procedures; consider Cilium eBPF as lower-overhead alternative if overhead is unacceptable | LOW |

### 4.2 STRIDE Threat Model

Applied across all attack surfaces [Source: security]:

| Threat | Control |
|---|---|
| **Spoofing** | mTLS mesh-wide STRICT mode; SPIFFE/SVID identity for all service-to-service calls |
| **Tampering** | Kafka ACLs deny-by-default; COBOL batch HMAC integrity; idempotency keys on Order Service write paths |
| **Repudiation** | WORM audit log; `audit.events` topic with sequence-gap monitoring; Vault audit log as erasure proof |
| **Information Disclosure** | PII isolated to Account Service; per-user DEK crypto-erasure; Redis PII exclusion verified; MirrorMaker2 PII topic filtering |
| **Denial of Service** | HPA (CPU + Kafka lag metric); PgBouncer; BCrypt pre-scaling CronJob; ingress rate limiting |
| **Elevation of Privilege** | Deny-all baseline `AuthorizationPolicy`; explicit ALLOW per service pair; Market Sim DENY from Order Service namespace |

### 4.3 Security Flags (P0 — Go/No-Go Criteria)

**SF-09** [Source: security]: The Order Service idempotency implementation is a **go/no-go criterion for Phase 3 cutover**. Chaos engineering (Chaos Mesh) must verify that network retries, Kafka redeliveries, and pod restarts do not produce duplicate orders. This test must pass before any live traffic is shifted to the new Order Service.

**SF-10** [Source: security]: The Market Simulation Service MUST use a restricted JWT role (`market-sim`) that is **never** authorized to call Order Service in production namespaces. An Istio `AuthorizationPolicy` must explicitly deny SPIFFE identity `spiffe://...sa/market-sim-service` from reaching `order-service.trading-prod.svc.cluster.local`. This policy is deployed in Phase 0 and verified in every subsequent phase.

**SF-11** [Source: security]: The `audit.events` Kafka topic requires strict per-SPIFFE-identity Write ACLs. Sequence-gap monitoring by Audit Sink Service is mandatory to detect record suppression.

### 4.4 Performance Bottleneck Catalog

> [Source: performance] Ordered by probability × impact.

| Rank | Bottleneck | Ceiling | Mitigation |
|---|---|---|---|
| 1 | BCrypt Login Throughput | 300 req/s / 6 Account pods | Pre-scale CronJob; bcrypt cost 12→10; JWT TTL 8h; evaluate Argon2id |
| 2 | PostgreSQL Connection Exhaustion | 200 `max_connections` < 300 peak connections | PgBouncer transaction-mode pooling (mandatory before Phase 3) |
| 3 | Kafka Producer Backpressure | `buffer.memory` exhaustion under burst | Tune `buffer.memory`; monitor producer queue depth |
| 4 | Quote Service SSE Fan-out | WebSocket connections × update frequency | Redis Pub/Sub fan-out; SSE connection pooling |
| 5 | Order Kafka `acks=all` Latency | +5–15ms per submit | Accepted: durability requirement justifies cost |
| 6 | APAC Latency Budget | 85–120ms measured vs 100ms budget | Renegotiate SLA to 150ms (preferred) OR AWS Global Accelerator OR edge deployment |
| 7 | Settlement SFTP Unavailability | COBOL batch failure | Retry queue; manual fallback procedure; 10 dry-run cycles |
| 8 | Istio Sidecar Overhead | +0.5–1ms P50, +2–5ms P99 per hop; 50–80Mi, 200–400mCPU at 10K req/s per pod | Quantified and accepted; benchmark at Phase 0; Cilium eBPF as fallback |
| 9 | HPA Scale-up Lag | 503s during Market Open burst before pods are ready | Pre-scale CronJob + custom Kafka lag metric (scale at lag >1,000 msgs) |
| 10 | Redis Primary Failover | Write-path unavailability during failover | Redis Sentinel; chaos-test failover before Phase 1 cutover |

### 4.5 Missing Benchmarks — Must Add Before Production

> [Source: performance] These benchmark gaps must be closed before any phase's service goes into production:

1. PgBouncer saturation point under peak connection load
2. Redis primary failover latency (time-to-recovery for write path)
3. Kafka broker re-election impact on consumer lag and producer retries
4. Istio pilot restart traffic impact (~15–30s stale xDS data) [Source: critical-review]
5. Settlement SFTP mount unavailability behavior (retry behavior, error propagation)
6. WebSocket reconnection storm under Account Service restart

### 4.6 MRAT Scorecard

> [Source: maintainability] The "done wrong" column is not hypothetical — it describes the most common failure mode of microservices migrations.

| Dimension | Current Monolith | Microservices (Done Right) | Microservices (Done Wrong) |
|---|---|---|---|
| Modularity | ★★☆☆☆ (shared DB, god EJB) | ★★★★☆ (bounded contexts, DB-per-service) | ★★☆☆☆ (distributed monolith with shared common lib) |
| Reusability | ★★☆☆☆ (reuse = copy+paste from EJB) | ★★★☆☆ (event schemas, GDPR framework) | ★☆☆☆☆ (inappropriate sharing via common JAR) |
| Analyzability | ★★★☆☆ (single JVM, easy log correlation) | ★★★★☆ (OTEL tracing, structured logs, saga table) | ★☆☆☆☆ (no tracing, async spaghetti) |
| Testability | ★★☆☆☆ (integration tests require full stack) | ★★★★☆ (Testcontainers, Pact, saga test suite) | ★★☆☆☆ (business logic entangled with infrastructure) |

The safeguards in this plan — schema registry, ArchUnit enforcement, Pact contract tests, ADR discipline, observable saga state — are specifically designed to avoid the "done wrong" failure mode.

---

## 5. Deployment and Migration Approach

### 5.1 Pattern: Strangler Fig with Istio VirtualService

Traffic shifted via weight-based routing: 10% → 25% → 50% → 100% per service. Each traffic increment requires the phase validation gate to pass before proceeding. The monolith Liberty pod is an Istio mesh participant from Phase 0 (sidecar injected immediately).

### 5.2 Security Foundation: Deny-All Mesh Baseline

> [Source: security] Deployed in Phase 0, **before any service extraction begins**.

- Empty-spec Istio `AuthorizationPolicy` (no spec = deny all traffic) deployed cluster-wide
- Explicit ALLOW policies added per service pair as services are extracted
- All unannotated traffic paths fail closed — safer than implicit allow with selective deny
- mTLS STRICT mode enforced mesh-wide, including the Liberty monolith pod
- Market Simulation DENY from `trading-prod` Order Service namespace: deployed Phase 0, verified in every subsequent phase

This baseline ensures that any service pair that has not been explicitly authorized cannot communicate, regardless of when the policy was last updated.

### 5.3 Automatic Rollback Triggers

- Prometheus alert: `http_request_error_rate > 1%` OR `p99_latency > 200ms` for the new service within a 5-minute window
- Argo Rollouts controller sets weight back to 0% automatically
- Pages on-call immediately
- Post-rollback root cause analysis required before re-attempting the traffic shift

### 5.4 Rollback Complexity After Database Cutover

> [Source: critical-review + performance] **Rollback is not a simple weight flip once database writes have diverged.**

There are three distinct rollback scenarios with different complexity profiles:

| State | Rollback Mechanism | RTO |
|---|---|---|
| Shadow mode (0% live traffic) | Weight flip only | <1 min |
| Post-cutover, <24h of DB writes | Weight flip + reconciliation job | <2 min (Quote/Account), 5–10 min (Order — must drain active sagas first) |
| Post-cutover, 48h+ of DB writes | Weight flip + full data reconciliation | Potentially hours; manual intervention may be required |

**Implication**: Each phase's rollback procedure must be documented and tested before cutover. The 7-day zero-divergence reconciliation gate (Section 3.4) reduces but does not eliminate the risk of the third scenario. For Order Service specifically, all in-flight sagas must be drained (allowed to complete or fail to terminal state) before any rollback routing flip.

**Trade-off**: Accepting this complexity is the cost of incremental migration. The alternative (big-bang cutover) eliminates the rollback window entirely. Incremental migration with documented rollback procedures is the correct choice.

### 5.5 Order Service Shadow Mode

Order Service is the highest-integrity surface. Before any live traffic:

1. Deploy `order-service` in shadow mode (parallel processing, not live; 100% of order traffic mirrored)
2. Compare all outcomes against monolith: order state, saga final state, Kafka events produced
3. Minimum 4-week shadow period before first live traffic increment [Source: critical-review]
4. Chaos injection during shadow period (Chaos Mesh): kill `account-service` mid-saga; kill `order-service` mid-saga; Kafka partition failure; network partition between `order-service` and `portfolio-service`
5. SF-09 idempotency gate: pod restarts, Kafka redeliveries, and network retries must produce no duplicate orders
6. Gates G3 must pass before any live traffic shifts to Order Service

### 5.6 CDC Lag Gate

Cutover to any new service is **blocked** if Debezium CDC lag exceeds 60 seconds at the time of the cutover decision. This prevents going live with a stale database snapshot. CDC lag must be monitored continuously and displayed on the migration dashboard. [Source: maintainability]

### 5.7 Benchmark Cadence

> [Source: performance] Five distinct validation checkpoints per service.

| Checkpoint | When | Tool | Purpose |
|---|---|---|---|
| Baseline capture | Before Phase 0 | JMeter + DayTrader built-in | Establish monolith baseline TPS, P50/P99/P999 latency |
| Shadow mode validation | End of each shadow period | k6 + Prometheus | Verify new service matches monolith behavior on mirrored traffic |
| Pre-cutover load test | 1 week before each traffic shift | k6 (ramped to 2× peak) | Validate SLA holds under peak load before going live |
| Post-cutover smoke | 24h after each shift | Continuous k6 | Regression detection in production |
| Full peak simulation | Monthly | k6 + Chaos Mesh | Sustained peak + fault injection |

### 5.8 Istio Sidecar Overhead Budget

> [Source: performance] Quantified, not estimated.

- Per pod: +0.5–1ms P50, +2–5ms P99; 50–80Mi memory; 200–400mCPU at 10K req/s
- At 37 pods peak: ~11 vCPU additional, ~2.96 Gi additional cluster-wide
- For a trading platform with a chain of 4 service calls, cumulative P99 sidecar overhead is 8–20ms per request

**This must be benchmarked against the 100ms latency budget in Phase 0 before committing to Istio as the service mesh.** [Source: critical-review] Cilium eBPF is identified as a lower-overhead alternative with equivalent mTLS and policy capabilities; it should be benchmarked in parallel during Phase 0 to have a validated fallback option.

### 5.9 HPA Configuration

All services use HPA with two independent scale triggers [Source: performance]:
1. CPU threshold (standard)
2. Custom Kafka consumer lag metric: scale when lag >1,000 messages (proactive, triggers before latency degrades)

**Pre-scale CronJob**: Kubernetes CronJob scales Account Service pods to 8 at T-5 minutes before market open, preventing BCrypt queue overflow during the login burst. [Source: performance] This is a proactive capacity management mechanism that compensates for HPA scale-up lag.

### 5.10 APAC Latency Strategy

The 100ms APAC SLA is likely physically infeasible: US→APAC RTT is physically ~150ms [Source: critical-review]. Measure actual RTT in Phase 0. Mitigation options in priority order [Source: performance]:

1. **Renegotiate the SLA to 150ms for APAC** (recommended; resolves the root cause without infrastructure cost)
2. **AWS Global Accelerator** (reduces RTT by ~20–40ms; moderate cost)
3. **Edge Market Data Streaming deployment** in APAC region (high infrastructure cost; only justified if SLA renegotiation fails)

The APAC latency decision (ADR-008) must be documented by Month 9.

### 5.11 Consumer-Driven Contract Testing

Pact consumer-driven contract tests must **pass before any service deployment** in any phase. This is the primary protection against a producer change silently breaking a consumer. [Source: maintainability]

### 5.12 Phase Validation Gate

Each phase cutover requires all of the following before proceeding:
- Latency within 5% of baseline for the extracted service's endpoints
- Zero data divergence in shadow response comparison
- Pact contract tests pass for all producer/consumer pairs involving the new service
- Debezium CDC lag <60s at time of cutover decision
- Phase security deliverable verified (see Section 6 per phase)
- Automatic rollback procedure for this phase documented and dry-run tested

### 5.13 Strangler Facade Complexity Control

> [Source: critical-review] After 12 months, facades routinely grow to thousands of lines of routing logic nobody fully understands — a second monolith.

- Facade routing rules limited to <200 lines, generated from versioned configuration
- Facade complexity is a tracked CI metric; CI fails if routing logic exceeds the threshold
- **No business logic permitted in the facade** — routing only
- Facade is decommissioned per service as each service reaches 100% traffic

---

## 6. Implementation Sequencing

### 6.1 Timeline: 30 Months

A 30-month timeline is realistic for full six-service decomposition. **This plan must not be compressed below 24 months without explicitly accepting proportionally higher risk.** A 12-month timeline will produce a distributed monolith — the primary failure mode (R1). Budget pressure is not a valid reason to override non-negotiable gates. [Source: critical-review]

### 6.2 Team Composition

| Stream | Headcount | Focus |
|---|---|---|
| Platform | 2–3 SREs | Kubernetes, Istio, Kafka, Vault, observability, PgBouncer |
| Quote + Market Sim | 2 engineers | Quote Service, Market Data Streaming, Market Simulation |
| Account + GDPR | 2 engineers + 1 privacy/GDPR engineer | Account Service, Vault DEK, GDPR erasure workflows, EU routing |
| Order + Portfolio + Saga | 3 engineers | Order Service, Portfolio Service, saga orchestration, Testcontainers, chaos testing |
| Settlement | 1 engineer + COBOL team liaison | Settlement Adapter, EOD dry runs, batch format, HMAC |
| QA/Performance | 2 engineers | k6, Pact, Chaos Mesh, benchmark cadence |
| **Dedicated Platform Engineer** | **1** | **Hired before Month 1 — not absorbed into feature teams** |

### 6.3 Non-Negotiable Gates

> [Source: critical-review] These gates cannot be waived, deferred, or compressed by schedule pressure. They are project charter commitments.

| Gate | Pass Criterion | Timing |
|---|---|---|
| **G1: GDPR Legal Opinion** | Written legal opinion obtained on GDPR Art. 17 vs. MiFID II pseudonymisation strategy; DPO sign-off | Complete before Month 7; no EU data routing begins until complete |
| **G2: PoC Decision** | Quote Service PoC outcomes documented; ADR-002 written choosing full decomposition OR selective extraction | Month 9 |
| **G3: Order Saga Chaos Test** | Chaos injection tests pass: kill `account-service` mid-saga, verify compensation; kill `order-service` mid-saga; idempotency under pod restart and Kafka redelivery verified; SF-09 satisfied | Before Order Service live traffic (Month ~19) |
| **G4: Settlement EOD Dry-Runs** | Exactly 10 **consecutive** EOD dry-run cycles pass without reconciliation error | Before Settlement Adapter production cutover (Month ~25) |
| **G5: Monolith Decommission** | 90 days of confirmed zero traffic on monolith | Month 27–30 |

### 6.4 Phase Detail

---

#### Phase 0: Foundation — Month 1–3

**Objective**: Infrastructure, observability, security baseline, benchmarks. No functional change to DayTrader.

**Activities**:
- Deploy Kubernetes clusters (3 regions: US, EU-West, APAC), Istio, HashiCorp Vault, Kafka, Redis
- Deploy observability stack: OTel Collector, Jaeger, Prometheus, Grafana, SIEM
- Containerize monolith (Liberty in Docker); deploy to Kubernetes behind Istio gateway
- Inject Istio sidecar into Liberty pod; enroll in mTLS STRICT mode mesh
- Deploy deny-all baseline `AuthorizationPolicy` (empty spec = deny all)
- Deploy Market Simulation explicit DENY from `order-service.trading-prod` namespace (SF-10)
- Install schema registry; establish Kafka ACLs with deny-by-default
- Hire dedicated platform engineer (R12 mitigation)
- Answer all 8 pre-migration decision checklist questions in writing
- **Capture baseline benchmarks** (JMeter + DayTrader built-in): TPS, P50/P99/P999 latency per endpoint
- **Benchmark Istio sidecar overhead in isolation vs. Cilium eBPF**; document decision on service mesh technology

**Security Deliverable**: mTLS mesh-wide operational; Vault operational; deny-all baseline `AuthorizationPolicy` verified; SIEM ingesting; Market Sim DENY policy active; baseline benchmarks committed to repository.

---

#### Phase 0.5: GDPR Legal Review — Month 3–6 (Gate G1)

> **Do not skip this phase. No EU data architecture work begins until Gate G1 is complete.**

**Activities**:
- Engage legal counsel: obtain written opinion on GDPR Art. 17 erasure vs. MiFID II 7-year retention
- DPO review of proposed crypto-erasure + pseudonymisation strategy
- Classify all DayTrader data fields across all tables by PII category
- Define EU data residency policy: which clusters, which namespaces, which Kafka topics are EU-pinned
- Document pseudonymisation strategy for order records (if hard deletion is legally prohibited)
- Parallel technical work: Quote Service development begins (no EU data involved in this service)

**Gate G1**: Written legal opinion signed. EU data residency policy documented. No EU user data routed to any new service until this is complete.

---

#### Phase 1: Quote Service Extraction (PoC) — Month 6–9

**Objective**: Extract Quote Service as the formal proof-of-concept for microservices decomposition.

**Activities**:
- Build `quote-service` (Quarkus or Spring Boot): PostgreSQL + Redis + Kafka consumer
- Implement CQRS: write model (Kafka consumer → PG primary), read model (Redis write-through + PG replica)
- Implement SSE endpoint with Redis Pub/Sub per symbol
- Register all Kafka schemas for `quote.updated` topic in schema registry
- Pact contract tests: Quote Service as producer; all consumers tested
- Shadow traffic: 100% mirrored, 0% live for minimum 2 weeks; compare all responses
- Shadow validation: latency within 5% of baseline, zero response divergence
- Traffic shift: 10% → 25% → 50% → 100% (1 week per increment, validation gate at each step)
- **Measure and document**: actual operational overhead, team velocity impact, P50/P99 latency vs. baseline, observed issues
- **Gate G2** (Month 9): Write ADR-002 choosing full decomposition or selective extraction based on measured PoC outcomes

**APAC Action**: Measure actual US→APAC RTT. If >100ms, initiate SLA renegotiation process immediately.

**Security Deliverable**: Kafka ACLs for `quote.updated` topic; WebSocket JWT validation; Redis PII exclusion verified; Quote Service ALLOW policy added to mesh.

---

#### Phase 2: Market Data Streaming + Cross-Region Replication — Month 9–12

**Objective**: Establish multi-region Kafka infrastructure; extract Market Data Streaming as a distinct concern.

**Activities**:
- Extract Market Data Streaming as a distinct service from Market Simulation
- Deploy Kafka MirrorMaker2 for multi-region replication (EU-West, APAC)
- Configure MirrorMaker2 PII topic filtering: EU-pinned topics MUST NOT replicate to APAC clusters [Source: security]
- Validate cross-region replication lag <60s under load
- Market Simulation remains as optional/benchmark-only component (feature-flagged off in EU-prod)
- APAC latency decision: document ADR-008 (SLA renegotiation, Global Accelerator, or edge deployment)

**Security Deliverable**: MirrorMaker2 PII filter verified; APAC cluster EU-data exclusion verified; cross-region replication lag monitored.

---

#### Phase 3: Account Service + JWT Migration — Month 12–15

**Objective**: Extract Account Service; implement GDPR crypto-erasure; establish JWT architecture.

> Gate G1 must be complete before this phase begins.

**Activities**:
- Build `account-service`: PostgreSQL, HashiCorp Vault DEK integration
- Implement per-user DEK issuance on account creation (per legal opinion from Gate G1)
- Implement GDPR crypto-erasure workflow end-to-end: DEK revocation, `user.deleted` event, erasure record
- Implement EU routing enforcement: Kubernetes namespace + Istio egress policies for EU-pinned data
- JWT architecture: `account-service` issues JWTs; all other services validate locally via public key; revocation cache (TTL ≤60s)
- Deploy pre-scale CronJob for market-open BCrypt burst: scale Account pods to 8 at T-5 min before market open
- Reduce bcrypt cost 12→10 (throughput improvement; validate security acceptability)
- Pact contract tests: Account Service as identity provider; all consumers tested
- Shadow mode + validation gate; traffic shift
- GDPR erasure E2E smoke test: create account, submit erasure request, verify DEK revocation, verify `user.deleted` consumed by all services

**Security Deliverable**: Vault DEK issuance operational; GDPR erasure workflow passes E2E smoke test; EU routing verified (no EU data leaving EU-West cluster); bcrypt cost reduced; JWT local validation operational.

---

#### Phase 4: Portfolio Service — Month 15–18

**Objective**: Extract Portfolio Service; deploy PgBouncer; validate eventual consistency model.

**Activities**:
- Deploy **PgBouncer** (mandatory before next phase): transaction-mode, `pool_size=50` per service; validate under simulated Phase 5 peak connection load
- Build `portfolio-service`: PostgreSQL, Kafka consumer for `order.completed` events
- Implement Order→Portfolio eventual consistency with explicit staleness warning in API response headers and UI
- Document the consistency contract: maximum staleness window, financial reporting implications, compensating mechanisms
- Pact contract tests: Portfolio Service as consumer of `order.completed`
- Shadow mode + validation gate; traffic shift
- `user.deleted` propagation test: verify portfolio records purged within SLA after erasure event

**Security Deliverable**: Portfolio data residency verified; `user.deleted` propagation to Portfolio Service tested and monitored.

---

#### Phase 5: Order Service Extraction — Month 18–24 (6 Months)

> This is the highest-complexity phase. Do not compress it. Six months is the minimum justified by saga complexity and the mandatory minimum shadow period of 4 weeks for a financial write path.

**Objective**: Extract Order Service with full saga orchestration and chaos-validated idempotency.

**Activities**:
- Analyze `TradeSLSBBean` manually (6 weeks of analysis budget included in this phase)
- Build `order-service`: PostgreSQL with `ORDER_EVENTS` (append-only), `ORDER_SAGA_STATE`, `ORDERS` tables
- Implement saga orchestration state machine (ADR-001): reserve funds → execute trade → update holdings → settle
- Implement compensating transactions: `OrderFailed`, `BalanceRefunded`, `HoldingRolledBack`
- Implement idempotency keys on all write paths; idempotency store (deduplication by key+TTL)
- Deploy shadow mode: minimum 4 weeks at 100% mirrored traffic; compare all order outcomes
- **Chaos injection (Chaos Mesh)** during shadow period:
  - Kill `account-service` mid-saga → verify compensation executes
  - Kill `order-service` mid-saga (at each saga step) → verify recovery or compensation
  - Kafka partition failure → verify producer retry and consumer idempotency
  - Network partition between `order-service` and `portfolio-service` → verify saga state visibility
- Verify SF-09: pod restarts, Kafka redeliveries, and network retries produce **zero duplicate orders**
- **Gate G3**: All chaos tests pass; idempotency verified; `ORDER_SAGA_STATE` observable and consistent
- Pact contract tests: Order Service as producer of `order.completed`, `order.failed`
- Traffic shift: 10% → 25% → 50% → 100% (minimum 2 weeks per increment)

**Rollback**: Rollback during this phase requires saga drain (5–10 min) before weight flip. Rollback procedure must be documented and dry-run tested before first traffic shift.

**Security Deliverable**: SF-09 idempotency chaos test passed; audit log live on `audit.events`; Market Sim DENY `AuthorizationPolicy` re-verified; `order-service` ALLOW policies documented.

---

#### Phase 6: Settlement Adapter + EOD Batch Testing — Month 24–27

**Objective**: Extract Settlement Adapter; validate COBOL integration with 10 dry-run cycles.

**Activities**:
- Build `settlement-adapter` as Kubernetes `CronJob`
- Implement COBOL batch file generation with HMAC integrity checks on each file [Source: security]
- Implement dual-control approval workflow for settlement files [Source: security]
- Implement SFTP delivery to COBOL system
- Implement GDPR COBOL-side erasure file queue: on `user.deleted` event, queue an erasure record for the next EOD batch
- COBOL team liaison verifies all batch file formats against copybook documentation
- **10 consecutive EOD dry-run cycles in staging**: each cycle processes a full simulated day's orders through Settlement Adapter → SFTP → COBOL → reconciliation report; zero reconciliation errors required across all 10 cycles
- Manual fallback procedure documented: if Settlement Adapter fails in production, the monolith's settlement path is available during the cold standby period
- **Gate G4**: 10 consecutive successful EOD dry-run cycles confirmed

**Security Deliverable**: COBOL HMAC integrity verified; dual-control approval workflow tested; GDPR erasure file queue tested end-to-end.

---

#### Phase 7: Decommission + Cold Standby — Month 27–30

**Objective**: Remove monolith; complete GDPR audit; confirm system operates fully on extracted services.

> [Source: maintainability] Decommission is a full dedicated phase, not the final step of the last extraction. 90 days of zero traffic is the minimum before teardown.

**Activities**:
- Market Simulation Service rationalized/formalized as benchmark-only (already feature-flagged off in EU-prod)
- Block admin/benchmark endpoints from external ingress
- Monitor monolith traffic: confirm zero traffic for 90 consecutive days
- Liberty pod remains in **cold standby** (in mesh but receiving no traffic; ready to restore within 30 min)
- Final GDPR compliance audit: all erasure records verified against Vault audit log; DEK inventory reconciled; MiFID II retention compliance documented
- After 90 days zero traffic + 90-day cold standby: Liberty pod removed from mesh; databases archived
- Post-migration performance report: measured TPS/latency/operational cost vs. projected
- **Gate G5**: 90 days confirmed zero traffic; cold standby period complete; GDPR audit signed off

**Security Deliverable**: Admin endpoints blocked from external access; final GDPR audit complete; monolith removed from mesh; all `AuthorizationPolicy` rules updated to remove monolith references.

---

### 6.5 Service Sizing Reference

> [Source: performance] Per-region sizing at normal and peak load.

| Service | Pods (normal) | Pods (peak) | vCPU/pod | Memory/pod |
|---|---|---|---|---|
| Account | 2 | 6 | 0.5 | 512 Mi |
| Quote | 3 | 12 | 1.0 | 1 Gi |
| Portfolio | 2 | 6 | 0.5 | 512 Mi |
| Order | 3 | 10 | 1.0 | 1 Gi |
| Market Sim | 1 | 2 | 0.5 | 256 Mi |
| Settlement Adapter | 1 | 1 | 0.5 | 512 Mi |
| **Total (normal)** | **12** | — | **7 vCPU** | **7 Gi** |
| **Total (peak)** | — | **37** | **20 vCPU** | **20 Gi** |

Plus Istio sidecar overhead at peak: ~11 vCPU additional, ~2.96 Gi additional (quantified).

---

## 7. Architectural Decisions Index

| ADR | Decision | Status |
|---|---|---|
| ADR-001 | Saga orchestration over choreography for buy/sell flow | Accepted |
| ADR-002 | Full six-service decomposition vs. selective extraction — decided at Month 9 Gate G2 | **Pending** |
| ADR-003 | Schema registry mandatory for all Kafka events (Avro/Protobuf; no unstructured JSON) | Accepted |
| ADR-004 | JWT local validation per service; Account Service consulted for revocation only (cache TTL ≤60s) | Accepted |
| ADR-005 | Deny-all mesh baseline from Phase 0; explicit ALLOW per service pair | Accepted |
| ADR-006 | Per-user DEK crypto-erasure via HashiCorp Vault for GDPR compliance in Kafka | **Proposed — pending Gate G1 legal review** |
| ADR-007 | PgBouncer transaction-mode pooling mandatory before Order Service cutover | Accepted |
| ADR-008 | APAC 100ms SLA renegotiation vs. edge deployment — decided by Month 9 | **Pending** |
| ADR-009 | API-based migration over dual-write wherever feasible | Accepted |
| ADR-010 | Full event sourcing for Order Service — conditional on team's prior production experience | **Conditional** |

---

## 8. Formally Evaluated Alternatives

> [Source: critical-review] All three options were evaluated before committing to this plan.

### Option A: Full Six-Service Decomposition (This Plan — Default Path)

**Pros**: Maximum long-term scalability per service; independent deployment cadences; clear bounded contexts; GDPR ownership per-service; enables independent team ownership

**Cons**: High operational complexity; saga debugging overhead; 30-month timeline; platform engineering investment (~30–50% of capacity in early phases); distributed tracing mandatory from day one

**Decision**: Default path, subject to PoC gate at Month 9. If PoC outcomes do not justify complexity, pivot to Option B.

### Option B: Selective Extraction (Fallback Path — available at Gate G2)

Extract only the three natural seams: Quote Service + Market Data Streaming + Settlement Adapter. Keep Account/Portfolio/Order as a modular monolith (Maven modules + ArchUnit enforcement).

**Pros**: Eliminates saga complexity entirely; eliminates cross-service transaction debugging; reduces timeline to 12–18 months; substantially lower platform engineering overhead; modular monolith core is testable and analyzable

**Cons**: Account/Portfolio/Order remain coupled; limited scalability improvement for the core trading path; JVM is still a single point of failure for the financial write path

**Decision**: Available as the formal fallback at Gate G2. Must be selected via documented ADR-002 if chosen. Cannot be chosen retroactively after Month 9.

### Option C: Modular Monolith (Evaluated and Deprioritized)

Maven module decomposition with ArchUnit enforcement of module boundaries. No microservices.

**Pros**: Lowest operational complexity; single JVM (trivial log correlation); no network overhead; fully testable without distributed systems infrastructure; 3–6 month implementation

**Cons**: No independent scaling; JVM is single point of failure; no independent deployment; shared database remains a scaling ceiling

**Decision**: Deprioritized given existing Kubernetes investment and desire for GDPR per-service data isolation. Remains viable if PoC shows high microservices overhead and selective extraction is also rejected.
