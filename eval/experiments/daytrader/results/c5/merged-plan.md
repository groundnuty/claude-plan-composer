# Merged Plan

## Apache DayTrader 7 — Monolith-to-Microservices Migration

---

## 1. Service Decomposition

### 1.1 Target Service Inventory

The migration targets six application services plus an API/BFF Gateway layer:

| Service | Primary Responsibility | Security Classification | Network Exposure |
|---|---|---|---|
| Account Service | User identity, PII, GDPR scope | PII / GDPR in-scope | Internal only |
| Quote Service | Market data, price feeds | Non-PII, read-heavy | Internal + optional external read |
| Order Service | Trade lifecycle, ACID writes | High-integrity | Internal only |
| Portfolio Service | Holdings, valuations | PII-adjacent | Internal only |
| Settlement Adapter | COBOL bridge, file I/O | High-integrity, isolated | Isolated namespace |
| Market Simulation Service | Benchmark load generation | Non-critical path | Internal only |
| API / BFF Gateway | Ingress routing, auth enforcement | Perimeter | External |

**Justification for boundary selection.** Boundaries are justified on three complementary axes, not by noun-counting alone:

1. **Coupling analysis** [Source: maintainability]: The `TradeAction`/`TradeSLSB` stateless session bean is the highest-coupling node — it orchestrates account, portfolio, quote, order, and market-summary logic. This god-object must be *decomposed carefully*, not extracted wholesale. The shared JPA entity model (`AccountDataBean`, `HoldingDataBean`, `OrderDataBean`, `QuoteDataBean`) creates *schema coupling*, which is more expensive to break than code coupling and must be addressed before any physical split.

2. **Data sensitivity and trust levels** [Source: security]: Each boundary is assigned an explicit security classification (PII/GDPR scope, network exposure, required auth type), enabling consistent enforcement decisions across all phases. Settlement Adapter is isolated from Order creation at the trust-level — it must not be callable by Order Service directly.

3. **Scaling and throughput characteristics** [Source: performance]: Quote Service dominates 80–90% of read traffic. Order Service carries the highest transactional complexity. Boundaries emerge from where independent scaling units deliver measurable ROI.

**Conway's Law prerequisite** [Source: critical-review]: Service boundaries should emerge from team topology, not precede it. Defining six services without defining six (or fewer, with clear ownership) teams produces a distributed monolith where one team owns three services, defeating independence. Before finalising service boundaries, the organisation must define team ownership. If team topology cannot support six independent ownership domains, the service count must be reduced to match what the organisation can actually operate.

### 1.2 Saga Pattern for Distributed Transactions

**Decision: Choreography-based saga.** [Source: maintainability]

A buy-order flow in the monolith spans a single ACID transaction: validate account funds → lock/reserve funds → create order record → update portfolio position → emit market tick. In microservices, this becomes a distributed saga with five participants.

**Pattern choice**: Use a choreography-based saga with domain events (`OrderPlaced`, `OrderFulfilled`, `HoldingUpdated`, `FundsReserved`, `FundsReleased`) rather than an orchestrated saga. Rationale: orchestrated sagas centralise logic back into an orchestrator service, recreating the `TradeSLSB` god-object problem at infrastructure level. Choreography keeps behaviour local to each service, making each service independently analysable and deployable.

**Compensation failure handling** [Source: critical-review]: The plan must explicitly answer what happens when step 4 (Portfolio update) fails after step 3 (Order creation) commits. Each participating service must implement a compensating transaction handler. Compensation failures must be surfaced immediately as P1 incidents — not silently swallowed. The settlement reconciliation job (§3.3) provides the detection mechanism for failures that escape saga compensation.

**Event signing** [Source: security]: Order-related saga events carry HMAC-SHA-256 signatures. Each consumer validates the signature before acting. This makes tampering detectable and provides an audit trail across the saga's lifetime.

### 1.3 Order Service Boundary — Trade-off: Unified vs. Split by Direction

**Trade-off analysis:**

| Option | Strengths | Weaknesses |
|---|---|---|
| Single Order Service (buy + sell unified) | Simpler operational footprint; shared idempotency and deduplication logic; easier contract surface | Buy and sell have different SLAs, failure modes, and scaling characteristics; a sell-side outage can mask as an order-service outage |
| Split into BuyOrder and SellOrder services | Each service can be scaled, deployed, and SLA'd independently; failure isolation is explicit | Increases service count; shared saga logic must be duplicated or extracted into a library; complicates canary rollout |

**Recommendation**: Begin with a *single* Order Service for Phase 3, but design the internal module structure to separate buy and sell paths with distinct interfaces, separate event topics (`orders.buy`, `orders.sell`), and independent SLO tracking dashboards. This preserves the option to physically split the service in a future phase without rewriting the saga contracts. The unified service must NOT share a thread pool or connection pool between buy and sell paths — resource isolation must be enforced within the service boundary even before physical separation.

### 1.4 Market Simulation Service — Trade-off: Production Service vs. Benchmark Scaffolding

**Trade-off analysis:**

| Position | Argument |
|---|---|
| Treat as normal microservice (security, maintainability, performance) | Consistent with the rest of the decomposition; receives same Kubernetes deployment machinery |
| Treat as benchmark scaffolding distinct from the application (critical-review) | Its extraction conflates the load generator with the application under test; it is not a production-equivalent service |

**Recommendation**: Extract Market Simulation Service last (Phase 5, alongside Settlement Adapter) and explicitly document it as *benchmark infrastructure*, not a business-critical production service. It must not share SLO targets with application services, must not be in the critical path for production traffic, and must run in a dedicated namespace with resource quotas that prevent it from starving production services during load tests. Its absence or failure must not trigger production alerts.

### 1.5 Security Classification Matrix [Source: security]

Each service is assigned:

| Service | PII Scope | GDPR Applies | Auth Required | Can Call |
|---|---|---|---|---|
| Account | Full PII | Yes (EU residency) | JWT (Keycloak) | None (leaf) |
| Quote | None | No | JWT or API key | None |
| Order | Pseudonymised (account_id) | Indirectly | JWT | Account (balance check), Portfolio |
| Portfolio | Pseudonymised (account_id) | Indirectly | JWT | Account (metadata only) |
| Settlement Adapter | High-integrity file data | Financial retention (§3.4) | Service account mTLS only | None |
| Market Simulation | None | No | Service account | Quote (reads) |
| API Gateway | None | Perimeter only | Terminates JWT | All services |

---

## 2. Data Strategy

### 2.1 Database-per-Service with Phase 0 Schema Isolation

**Target**: Every service owns its own PostgreSQL schema (or database), with no shared tables. No service may access another service's database directly.

**Phase 0 prerequisite — schema prefix isolation** [Source: maintainability]: Before any service is extracted, introduce schema prefixes within the shared monolith database:
- `acct_*` — Account domain tables
- `portfolio_*` — Portfolio domain tables
- `quote_*` — Quote domain tables
- `order_*` — Order domain tables

Enforce these boundaries with ArchUnit rules in the CI pipeline — a build fails if code from one domain directly queries another domain's prefixed tables. This creates logical separation *in production* before physical split. Teams that skip this step pay disproportionate costs when physical database splits encounter unexpected cross-domain SQL (foreign keys, shared sequences, implicit JOINs).

### 2.2 Schema Migration During Strangler Fig Coexistence

**Trade-off summary**: Three migration options exist, each with distinct failure modes.

| Option | Failure Mode | When to Accept |
|---|---|---|
| Synchronous dual-write | Loses atomicity if one write fails; second write creates inconsistency | Avoid — no clean failure recovery |
| Debezium CDC (Change Data Capture) | Replication lag; WAL format dependency on PostgreSQL version | Preferred for most services: lag is bounded and measurable |
| Outbox pattern | Requires modifying the monolith; adds complexity | Required for Order Service where at-least-once delivery of events is mandatory |

**Decision**: Use Debezium CDC as the primary migration mechanism. Apply the outbox pattern specifically to Order Service to guarantee event delivery during the transition window. The cutover window targets Sunday 02:00 ET (lowest traffic moment). [Source: performance] No migration proceeds to live traffic until Debezium replication lag is confirmed below 500ms for the preceding 72 hours.

**Explicit failure mode acknowledgement** [Source: critical-review]: The plan accepts CDC replication lag as the primary failure mode. During the coexistence window, a bounded inconsistency of up to 500ms between the monolith and the new service database is acceptable for non-order flows. For Order Service, the outbox pattern reduces this to at-most-once-missed (with retry), but compensation transactions remain the safety net.

### 2.3 Kafka Event Backbone

**Schema Registry mandate** [Source: maintainability]: All Kafka events use Avro schemas registered in a Confluent-compatible Schema Registry. This is a critical maintainability investment — without schema versioning, a single producer change silently breaks all consumers.

**Schema versioning policy**:
- Minor changes (additive fields with defaults): backward/forward compatible; no consumer code change required
- Breaking changes: new topic version suffix (e.g., `orders.v2`); dual-publish period until all consumers migrate; old topic deprecated with a 90-day sunset

**Kafka PII protection** [Source: security, complementary with maintainability]:
- TLS in transit for all topics
- Field-level encryption for PII fields in Kafka messages using HashiCorp Vault Transit secrets engine. Topic-level ACLs alone are insufficient — if an attacker gains broker access, plaintext PII in messages is exposed. Vault Transit encrypts the PII value at the producer and decrypts only at authorised consumers.
- EU-specific Kafka cluster for topics carrying PII; MirrorMaker 2 disabled for PII topics to enforce data residency

**Kafka partition count as irreversible decision** [Source: performance]: Partitions cannot be reduced after topic creation. Initial counts must be based on a 5-year growth projection:

| Topic | Partition Count | Rationale |
|---|---|---|
| `market.quotes` | 60 (20 per region) | Dominant read traffic, 8-12x market-open spike |
| `orders.buy` | 30 | Peak order volume, independent of sell path |
| `orders.sell` | 20 | Lower volume than buy orders |
| `portfolio.updates` | 20 | Derived from order events |
| `account.events` | 10 | Low volume, high sensitivity |
| `audit.log` | 30 | Append-only, high retention |

Getting partition count wrong forces topic recreation with full consumer group migration — treat it as a permanent architectural decision.

### 2.4 GDPR Erasure — Trade-off: Scope and Implementation

**Critical scope correction** [Source: critical-review]: Trading records (order history, settlement records, transaction logs) are subject to mandatory financial record retention under MiFID II and SEC Rule 17a-4 (5–7 year minimum). These records legally override GDPR Article 17 right to erasure. The erasure problem is narrower than all three constructive plans assume:

| Data Category | GDPR Art. 17 Applies | Retention Requirement |
|---|---|---|
| Account preferences, marketing data | Yes — must erase | None |
| Contact information, profile data | Yes — must erase | None |
| Order history, trade records | No — legally exempt | MiFID II / SEC 17a-4: 5–7 years |
| Settlement records | No — legally exempt | Regulatory: 5–7 years |
| Session tokens, device data | Yes — must erase | None |

**Implementation approach** (for the erasable subset):

- **Choreography-based erasure** [Source: maintainability]: Publish a `UserErasureRequested` event. Each service subscribes and handles its own pseudonymisation independently. No central erasure orchestrator (which would recreate the god-object).
- **Crypto-shredding for Kafka** [Source: security]: Encrypt PII fields in Kafka messages using per-user Vault keys. Erasure = key destruction. This makes replay of historic messages safe — PII is unrecoverable. Key synchronisation across three regions requires Vault Enterprise replication with consensus acknowledgement before the erasure is confirmed.
- **Batch pseudonymisation for bulk data** [Source: performance]: Fan-out erasure via Kafka event; batch pseudonymisation in chunks of 1,000 records per transaction to avoid long-running locks; cascade fan-out must complete within 30 seconds of the erasure event being published.

**Caveat on crypto-shredding** [Source: critical-review]: EU DPA consensus on crypto-shredding as equivalent to deletion is not universal. Legal review with the DPO and external counsel is required before this approach is used in production for EU users. If the DPA in the applicable jurisdiction does not accept crypto-shredding, tombstone records with hard-delete of the Vault key and a secondary compaction job are the fallback.

### 2.5 CQRS Read Models and Staleness SLAs

**Portfolio Service CQRS read model** [Source: performance]: Portfolio valuations are rebuilt from Kafka events with Redis materialized views. This avoids cross-service JOINs at query time.

**Explicit staleness SLAs** [Source: critical-review, performance]: For a trading platform, stale data is not a UX inconvenience — it is a business risk. Every read model must declare its staleness SLA:

| Read Model | Cache TTL | Max Acceptable Staleness | Staleness Breach Action |
|---|---|---|---|
| Quote (L2 Redis) | 1 second | 2 seconds | Serve with stale warning flag |
| Quote (L1 Caffeine, top 100 symbols) | 500ms | 1 second | Evict and refetch from L2 |
| Portfolio valuation | Event-driven | 5 seconds | Alert, serve last-known with timestamp |
| Account balance (for order validation) | No cache | Real-time | Order rejected if Account Service unreachable |

Account balance is never served from a stale cache for order validation — consistency is mandatory. All other reads accept bounded eventual consistency.

### 2.6 Connection Pool Arithmetic [Source: performance]

PgBouncer connection pooling is non-negotiable. Without it, PostgreSQL connection exhaustion is certain as pods autoscale:

- 20 Quote Service pods × 10 connections per pod = 200 connections
- 7 services autoscaling simultaneously → peak 500–800 connections
- PostgreSQL default `max_connections = 100` → hard ceiling breach

**PgBouncer allocation**:

| Service | Max Pooled Connections | Pool Mode |
|---|---|---|
| Quote Service | 50 | Statement mode (read-only) |
| Order Service | 30 | Transaction mode (ACID writes) |
| Account Service | 20 | Transaction mode |
| Portfolio Service | 20 | Transaction mode |
| Settlement Adapter | 10 | Session mode |
| Others | 20 (shared) | Statement mode |

Benchmark gate: test PostgreSQL + PgBouncer under 800 simultaneous connections with mixed read/write workload before Phase 1 go-live.

### 2.7 PII Replication Policy

Replicate only non-PII account metadata (`account_id`, `region`, `status`) to services that require it for routing decisions. All full PII queries route to Account Service in EU-West. No service may cache PII fields beyond in-request scope.

---

## 3. Risk Management

### 3.1 Risk Register

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| JWT secret leaked in container image | Medium | Critical | External Secrets Operator + Vault; image scanning in CI |
| EU PII written to non-EU cluster during coexistence | Medium | High | Residency routing tests in CI/CD; Istio policy enforcement |
| COBOL file intercepted in transit | Low | Critical | SFTP + GPG + host key pinning |
| Compromised Quote Service escalates to Order Service | Medium | Critical | Istio AuthorizationPolicy; network segmentation |
| PostgreSQL connection exhaustion | High | Critical | PgBouncer (§2.6); hard ceiling test before Phase 1 |
| Kafka partition count under-provisioned | Low | High | 5-year capacity model set at topic creation; irreversible |
| Schema Registry SPOF | Medium | High | HA Schema Registry; schema caching in consumer clients as fallback |
| COBOL format change discovered in production | Medium | High | Golden file tests; shadow mode validation; anti-corruption layer |
| Consumer contract breach from producer change | High | High | Pact broker in CI; contract tests as mandatory merge gate |
| HPA reaction time gap at market open | High | High | Predictive pre-scaling CronJob at T-10 min before market open |
| Rollback window closes after schema migration | High | High | Explicit rollback window policy (§3.5); time-bound acknowledgement |
| Regulatory audit during dual-system period | Medium | Critical | Pre-migration regulatory notification; authoritative-record designation |
| Team burnout from concurrent operational specialisations | Very High | High | Phased ramp; modular monolith option (§3.6) |
| GDPR erasure COBOL/financial records over-engineered | Medium | Medium | Scope limitation (§2.4); legal review with DPO |

### 3.2 Anti-Pattern Catalog [Source: maintainability]

These patterns create disproportionate future maintenance costs and must be actively prevented:

1. **Shared domain model library**: All services importing the same JPA entity JAR creates a distributed monolith. Each service must own its own data model.
2. **Orchestrated saga (re-centralisation)**: Replacing `TradeSLSB` with a saga orchestrator service recreates the god-object at infrastructure level.
3. **Synchronous inter-service calls in hot paths**: Every synchronous hop adds latency and a failure mode. Quote reads must be cached; account balance checks for order validation are the only mandatory synchronous call.
4. **Missing contract tests**: Producer changes without consumer contract validation silently break downstream services; discovered in production.
5. **Manual canary advancement**: Without automated gate criteria, canary traffic shifts become judgment calls under time pressure. All canary gates must be automated (§4.3).
6. **Skipping schema prefix isolation (Phase 0)**: Teams that defer logical schema separation until physical split pay 3–5x the migration cost.

### 3.3 COBOL Settlement Adapter — Full Scope [Source: all variants]

The Settlement Adapter is effectively a **mini-monolith** masquerading as a microservice [Source: critical-review]. Its complexity is routinely underestimated by 3–5x. Required components:

- **SFTP + GPG file transfer**: COBOL host's SSH fingerprint pinned in a Kubernetes Secret; verified on every connection. GPG signing of settlement files with SHA-256 manifest. [Source: security]
- **Anti-corruption layer**: Translates between the DayTrader domain model and COBOL fixed-width record format. [Source: maintainability]
- **Golden file tests**: Known-good COBOL output files used as test fixtures. Shadow mode validation: run both paths and diff outputs before cutover. [Source: maintainability]
- **Durable message buffer**: The adapter requires its own persistent store (not just Kafka) to buffer settlement requests if the COBOL system is unavailable. [Source: critical-review]
- **Reconciliation job**: Daily comparison of Settlement Adapter records against COBOL acknowledgement records. Discrepancies automatically escalate as P1 incidents. [Source: security]
- **Manual intervention workflows**: Settlement failures that exceed automated reconciliation require human-in-the-loop workflows. These must be documented, tested, and drilled before go-live.
- **Regulatory reporting on settlement failures**: Settlement failures are reportable events under financial regulations. The adapter must generate a structured failure report for regulatory submission.
- **COBOL throughput ceiling**: Benchmark the COBOL batch processing throughput before Phase 5 extraction. Retry budget: 3 attempts with exponential backoff; beyond that, escalate to P1 and buffer.

### 3.4 Financial Record Retention vs. GDPR

Trading records, order history, and settlement records are subject to mandatory retention under MiFID II and SEC Rule 17a-4 (5–7 years). GDPR Article 17 right to erasure does not apply to these records. The system must:

1. Classify every table and Kafka topic as either erasable or retention-mandatory before the migration begins
2. Apply GDPR erasure only to the erasable subset (account preferences, contact data, marketing data, session data)
3. Treat retention-mandatory data with a separate retention management policy (archive tier, access controls, audit log of reads)
4. Document this scope limitation in the GDPR compliance assessment and obtain DPO sign-off

### 3.5 Rollback Window Policy [Source: critical-review]

Rollback capability degrades rapidly after production start. The plan must acknowledge explicit irreversibility thresholds:

| Event | Rollback Impact |
|---|---|
| Schema migration (monolith DB → service DB) | Monolith cannot read new schema; data written by service is lost on schema reversion |
| First GDPR erasure in microservices | Rollback to monolith restores erased data → GDPR violation |
| Kafka introduction | Monolith cannot replay Kafka events; queue must be drained to monolith-compatible format |
| Settlement Adapter cutover | COBOL system now communicates with adapter; reverting requires COBOL-side change |

**Policy**: After each of these events, the rollback window is **approximately 30 days**. Beyond 30 days of production operation, rollback is economically and legally impractical. The plan must document the rollback window at each phase gate. After the window closes, the team must acknowledge in writing that the migration is irreversible for that phase.

### 3.6 Operational Capacity Risk and Modular Monolith Alternative

The proposed stack (Vault, SPIRE/SPIFFE, Falco, OPA, Keycloak HA, Istio, Kafka + Schema Registry, PgBouncer, multi-region PostgreSQL, Debezium) requires simultaneous expertise in Liberty EJB, Kubernetes, Istio, Kafka, multi-region infrastructure, GDPR compliance engineering, and financial regulation — each a full-time specialisation.

**Team burnout is rated Very High likelihood.** [Source: critical-review]

**Mitigation options**:
1. **Phased capability ramp**: Hire or contract specialists for each platform domain before the phase that requires them. Do not assume the existing DayTrader team can absorb the full stack.
2. **Modular monolith checkpoint** [Source: maintainability self-assessment]: If team capacity cannot support the full microservices target, a modular monolith with strict ArchUnit-enforced module boundaries achieves approximately 70% of the maintainability goals at approximately 20% of the operational cost. This option must be evaluated explicitly before committing to Phase 3+.
3. **Reduce service count**: If Conway's Law analysis reveals that fewer than six teams can own six services, reduce the service count to match team topology.

### 3.7 Regulatory Notification Risk [Source: critical-review]

During the dual-system period, it is ambiguous which system is the authoritative regulatory record. Financial systems migrating their architecture may require notification of or approval from regulatory bodies (SEC, ESMA, applicable national competent authorities). This risk is entirely absent from the constructive plans.

**Required action before Phase 1 go-live**: Obtain legal opinion on whether the migration requires regulatory notification. Designate the monolith as the authoritative regulatory record for all dual-system phases. Document the handoff point at which the microservices system becomes the regulatory-authoritative system, and notify regulators at that handoff if required.

### 3.8 Performance Bottleneck Ceilings [Source: performance]

| System | Ceiling | Exceeded When |
|---|---|---|
| PostgreSQL ACID writes | 5,000–10,000 TPS per instance | Order write volume scales beyond initial projections; sharding required |
| Redis single primary shard | 100,000 ops/sec | Quote fanout volume at market open; 3-shard cluster gives ~300,000 ops/sec aggregate |
| Kafka consumer parallelism | = partition count | Consumer group cannot exceed partition count; set partitions generously at creation |
| HPA reaction time | 75 seconds (15s scrape + 60s stabilisation) | Market-open spike; mitigated by predictive pre-scaling CronJob |
| Istio sidecar overhead | 3ms p50, 10ms p99 per hop at 1,000 RPS | Two hops on quote path = up to 20ms worst-case p99; must be included in SLO budgets |
| JVM cold-start | 15–30 seconds to full capacity | Must pre-scale; new pods are not immediately available |

---

## 4. Deployment and Migration Approach

### 4.1 Strangler Fig with Istio VirtualService Routing

All traffic routing uses Istio VirtualService weight-based routing. The monolith continues to serve 100% of traffic until a new service passes all gate criteria (§4.3). Traffic shifts are incremental:

```
Shadow (0% live) → Canary 1 (10%) → Canary 2 (50%) → Full (100%)
```

Rollback at any canary stage is executed via `kubectl apply` of the previous VirtualService config — rollback time is measured in seconds.

**Non-HTTP traffic constraint** [Source: critical-review] (Uncontested): EJB remote calls, JMS/MDB messaging, and JTA distributed transactions cannot be intercepted by an Istio proxy without modifying the monolith. This is a fundamental constraint that makes a pure strangler fig incomplete for DayTrader's EJB architecture. The monolith *must* be modified during the migration to support HTTP-based service communication for extracted domains. Every such modification introduces regression risk and must be treated as a high-risk change with full regression test coverage.

### 4.2 Session Bridge [Source: security]

During coexistence, existing monolith session cookies must be honoured by new services:

```
Monolith session → Session Bridge Service → JWT issued → forwarded to new services
```

The session bridge:
- Validates monolith session tokens against the monolith's session store
- Issues short-lived JWTs (15-minute TTL) for the new services
- Is rate-limited to prevent abuse
- Logs all session-to-JWT conversions for audit
- Has an explicit expiry date tied to the monolith decommission schedule — it must not become permanent infrastructure

### 4.3 Canary Gate Criteria — Automated, Not Judgment-Based

All canary progression is automated using Flagger or Argo Rollouts with Prometheus-based analysis templates. A human must not advance a canary stage manually without automated gate confirmation.

| Stage | Monolith % | New Service % | Duration | Gate Criteria |
|---|---|---|---|---|
| Shadow | 100% | 0% (dark traffic) | 1 week | Response equivalence >99.9% vs. monolith |
| Canary 1 | 90% | 10% | 3 days | p99 ≤ monolith p99 × 1.1; error rate ≤ baseline |
| Canary 2 | 50% | 50% | 3 days | p99 ≤ monolith p99 × 1.05; error rate ≤ baseline |
| Full | 0% | 100% | — | p99 ≤ monolith p99; error rate ≤ baseline |

**Automated rollback**: Flagger triggers rollback if p99 exceeds threshold at any stage. Rollback is automatic — no human approval required.

**Shadow traffic validation** [Source: performance]: Shadow mode duplicates all requests to both the monolith and the new service, compares responses, and requires >99.9% equivalence before any live traffic shift. This provides behavioural correctness validation that neither contract tests nor live canary traffic alone can achieve.

### 4.4 Feature Flags and Security Gates

Feature flags are stored in a secured configuration service, modifiable only by authorised operators, with every change audited (operator identity, timestamp, old value, new value). [Source: security]

Each phase includes a security gate before live traffic cutover:
- Penetration test of the service mesh configuration at the end of Phase 0
- Data residency test (EU user data verified to stay in EU cluster) before Account Service cutover
- Lateral movement test (verify Quote Service cannot reach Order Service) at Phase 3 completion

### 4.5 Zero-Downtime Claim — Trade-off: Feasibility Assessment

**Trade-off analysis:**

| Position | Argument |
|---|---|
| Zero-downtime is achievable (security, maintainability, performance) | Strangler fig + VirtualService routing + per-account DB migration + shadow validation provides a path with no user-visible downtime |
| Zero-downtime is a marketing claim for stateful transactional systems (critical-review) | EJB/JTA cannot be proxied; schema migration requires a cutover window; realistic goal is minimised downtime |

**Recommendation**: Target zero-downtime for HTTP-routable traffic (all API calls). Accept a brief per-account maintenance window (< 5 minutes) for database migration cutover for accounts whose data crosses a physical database boundary during the split. The Sunday 02:00 ET window [Source: performance] minimises user impact. Do not guarantee zero-downtime in SLAs during the migration period — communicate maintenance windows to affected users in advance.

**The plan acknowledges**: for a stateful transactional system with EJB/JTA, "zero-downtime" applies to the HTTP-routed request path. The EJB-internal path will require monolith modification (not proxy-interceptable), which carries regression risk that may require brief coordinated downtime for the Liberty container restart.

### 4.6 Consumer-Driven Contract Testing [Source: maintainability]

Consumer-driven contract testing (Pact broker) is a mandatory CI gate. PRs that change a service interface cannot merge without passing contract tests. This is the highest-ROI maintainability investment in a microservices system and the most common failure mode — without it, producer changes silently break consumers and are discovered in production.

Contract tests must cover:
- All synchronous API endpoints (REST/gRPC)
- All Kafka event schemas (via Avro schema compatibility checks in Schema Registry)
- All external integration points (COBOL file format, Settlement Adapter output)

### 4.7 Monolith Decommission Date [Source: critical-review]

A hard monolith decommission date must be committed as an organisational prerequisite before the migration begins. Without it, strangler fig migrations produce permanent hybrid architectures more expensive than the original monolith.

**Binary success criteria for decommission**:
- All HTTP traffic routes exclusively to microservices
- Monolith Liberty container is stopped and not reachable
- Monolith codebase is archived (not deleted — retained for historical reference)
- All regulatory-authoritative record systems confirmed as microservices
- Rollback window formally acknowledged as closed

---

## 5. Implementation Sequencing

### 5.1 Organisational Prerequisites (Before Phase 0)

Before any technical work begins [Source: critical-review]:
1. **Define team topology**: Assign service ownership to teams. Service boundaries must align with team boundaries.
2. **Define binary success criteria** for each stated migration goal (fault isolation, independent scaling, independent deployment, GDPR compliance, COBOL bridge isolation).
3. **Commit a monolith decommission date**.
4. **Obtain regulatory legal opinion** on notification requirements for the migration.
5. **Obtain DPO sign-off** on the GDPR erasure scope limitation (§3.4) and the crypto-shredding legal basis.

### 5.2 Phase 0 — Foundation (Months 1–2)

Phase 0 has four parallel workstreams that must all complete before Phase 1 begins:

**Workstream A: Baseline Benchmarking** [Source: performance]
Capture monolith KPIs before any infrastructure change. Without captured baselines, there is no way to prove the migration improved performance or to set defensible SLO targets.

Required measurements:
1. Throughput ceiling (max sustained RPS at acceptable p99 latency, by operation type)
2. Database connection pool saturation point (RPS at which DB wait times exceed 20ms)
3. JVM GC profile (G1GC vs. ZGC pause frequency and duration under load)
4. Memory working set (heap usage under sustained peak load)
5. CPU saturation curve (non-linear degradation point)
6. Session data volume (HttpSession object size under peak concurrent users)
7. EJB thread pool exhaustion point

Tooling: Apache JMeter with DayTrader built-in trade scenario; Prometheus/Grafana on Liberty metrics endpoint; 30-minute sustained + spike tests.

Temporal load profile [Source: performance]: Document the market-open spike (8–12x baseline), midday lull (0.6x baseline), and market-close spike (5–8x baseline). This profile directly drives autoscaling strategy, CronJob pre-scaling schedule, and canary sequencing.

**Workstream B: Security Foundation** [Source: security]
Security controls must be established before service extraction, not after:
- Deploy Istio with strict mTLS (cluster-wide default deny)
- Deploy Keycloak in HA mode
- Configure etcd encryption + External Secrets Operator + Vault
- Establish audit log pipeline (Kafka audit topic → Elasticsearch)
- Configure Falco runtime security
- Apply Pod Security Admission (restricted profile) to all namespaces
- Deliverable: Security foundation verified; penetration test of empty service mesh

**Workstream C: Schema Prefix Isolation** [Source: maintainability]
Introduce schema prefixes within the shared monolith database (`acct_`, `portfolio_`, `quote_`, `order_`). Enforce with ArchUnit rules in CI. This creates the logical separation needed to later physically split schemas without rewriting SQL. Teams that skip this step pay disproportionate costs during physical database splits.

**Workstream D: Platform and Observability**
- Stand up Kubernetes cluster, Kafka + Schema Registry, PgBouncer
- Deploy monolith to Kubernetes (containerise it) — first zero-downtime milestone
- Add health endpoints, readiness probes, and distributed tracing to the monolith via OpenTelemetry Java agent (zero code changes)
- Deploy Prometheus, Grafana, Jaeger, Kiali

### 5.3 Phase 1 — Quote Service Extraction (Months 3–4)

**Justification for Quote-first** [Source: performance, maintainability, security]: Quote Service dominates 80–90% of read traffic. Extracting it first gives the largest horizontal scalability gain. It has no PII, no write coupling to other services, and is the safest candidate for establishing deployment patterns, mTLS configuration, and canary procedures.

**Counter-argument** [Source: critical-review]: Starting with Account Service is counter-intuitive but forces the hardest problems (distributed identity, GDPR erasure, data residency) to be solved when team energy is highest. If the team has high confidence in its GDPR compliance engineering, Account Service first is a valid alternative sequencing.

**Recommendation**: Quote Service first, *but* all GDPR infrastructure (crypto-shredding keys, Vault per-user key management, EU data residency routing rules) must be built and tested in Phase 1's platform work — not deferred to Phase 2. This removes the critical-review's objection while preserving the lower-risk first extraction.

**Phase 1 SLO targets** (gate criteria for full traffic cutover):
- Quote read p99 < 20ms (cache hit path, within region)
- Quote read p99 < 80ms (cache miss, DB fetch path)
- Intra-region streaming fanout latency < 100ms
- Horizontal scale: 0 → 20 replicas within 90 seconds (pre-scaled at market open)

**Phase 1 gate**: Load test meeting SLO targets; zero open P1 bugs; p99 within 10% of monolith baseline; consumer contract tests green; Debezium lag < 500ms for 72 hours.

### 5.4 Phase 2 — Account Service + GDPR (Months 5–7)

Account Service carries the highest PII risk and requires the most careful extraction:
- GDPR data residency routing (Istio VirtualService + EU-only PostgreSQL)
- Crypto-shredding for erasure (per-user Vault keys, legal basis confirmed)
- Session bridge service deployment
- EU-specific Kafka cluster with field-level encryption on PII topics
- Erasure scope limited to legally-erasable data (§3.4); retention-mandatory records excluded

**Security gate**: Data residency test (EU user data verified to stay in EU cluster); erasure test (verify erasure propagation within 30 seconds for erasable data); DPO sign-off on erasure implementation.

### 5.5 Phase 3 — Order Service + Portfolio Service (Months 8–11)

Order Service has the highest complexity due to ACID requirements, distributed saga coordination, and compliance obligations. This phase requires the most careful canary.

- Choreography-based saga with HMAC-signed events
- Outbox pattern for guaranteed event delivery
- Idempotency keys on all Order Service endpoints
- Buy/sell paths separated by topic and independently monitored (§1.3)
- Portfolio CQRS read model rebuilt from Kafka events
- Lateral movement test: verify Quote Service AuthorizationPolicy blocks access to Order Service

**Phase 3 gate**: All saga compensation paths tested; settlement reconciliation job running; zero open P1 bugs; p99 within 5% of monolith baseline (stricter than earlier phases).

### 5.6 Phase 4 — Settlement Adapter (Months 12–15)

Settlement Adapter requires the full scope from §3.3:
- SFTP + GPG + host key pinning configured and verified
- Anti-corruption layer with golden file tests
- Shadow mode validation (both paths running in parallel, output diffed)
- Durable message buffer with reconciliation job
- Manual intervention workflow documented, drilled, and signed off
- Regulatory reporting on settlement failures implemented and tested

### 5.7 Phase 5 — Market Simulation Service + Monolith Decommission (Months 16–18+)

Market Simulation Service is extracted as benchmark infrastructure (§1.4), not a production service. It runs in a dedicated namespace with resource quotas.

Monolith decommission:
- All session bridge traffic confirmed at zero
- All VirtualServices routing 100% to microservices
- Liberty container stopped
- Binary success criteria (§4.7) verified and documented
- Regulatory-authoritative record system confirmed as microservices
- Rollback window formally acknowledged as closed (written acknowledgement)

### 5.8 Cross-Phase Gate Criteria

Every phase gate must include all four of the following [Source: security, maintainability, performance, critical-review — union]:
1. **Performance gate** [Source: performance]: Load test meeting SLO targets; zero open P1 bugs; p99 within stated threshold of monolith baseline
2. **Contract gate** [Source: maintainability]: Consumer-driven contract tests green for all service interfaces in scope; Schema Registry compatibility check passing
3. **Security gate** [Source: security]: Relevant security gate (see per-phase specifications above); no open Critical or High security findings
4. **Architecture gate** [Source: critical-review]: Binary success criteria for the phase confirmed; ADR committed; rollback window status documented

---

## 6. Constitutional Review

### 6.1 Principle 1 — Service Boundary Justification

**Status: Satisfied.** §1.1 justifies all six service boundaries on three complementary axes: coupling analysis (TradeAction god-object, schema coupling), data sensitivity/trust levels, and scaling/throughput characteristics. §1.1 also requires Conway's Law alignment before finalising boundaries.

### 6.2 Principle 2 — Data Consistency for Every Cross-Service Flow

**Status: Satisfied.** §2.2 specifies Debezium CDC (with outbox for Order Service) as the migration mechanism. §1.2 specifies choreography-based saga with compensating transactions. §2.5 specifies explicit staleness SLAs for every read model. Account balance for order validation is identified as the only mandatory synchronous call.

### 6.3 Principle 3 — Rollback Points

**Status: Satisfied.** §4.3 specifies automated rollback at every canary stage. §3.5 documents the explicit rollback window policy and the events that close the window. §4.1 specifies VirtualService rollback in seconds. The plan explicitly acknowledges that rollback is time-bounded and that after ~30 days of production operation it becomes economically and legally impractical.

### 6.4 Principle 4 — GDPR for Every EU Data Service

**Status: Satisfied.** §2.4 specifies GDPR erasure scope, implementation approach (crypto-shredding + choreography), and the legal scope correction (trading records exempt under MiFID II). §2.7 specifies PII replication policy. §5.4 specifies Account Service GDPR gates. §3.4 requires DPO sign-off on scope classification.

### 6.5 Principle 5 — COBOL Integration Adapter Specification

**Status: Satisfied.** §3.3 provides a full-scope specification of the Settlement Adapter including SFTP+GPG, anti-corruption layer, golden file tests, durable message buffer, reconciliation job, manual intervention workflows, and regulatory reporting on settlement failures.

---

## 7. Summary of Key Decisions

| Decision | Choice | Primary Rationale |
|---|---|---|
| Service count | 6 services + gateway | Justified by coupling, data sensitivity, and scaling axes; team topology must align |
| Saga pattern | Choreography-based | Prevents god-object re-emergence at infrastructure level |
| Order Service boundary | Unified with separate internal paths | Pragmatic start; physical split preserved as future option |
| Market Simulation classification | Benchmark infrastructure | Not a production-equivalent service; isolated namespace |
| Phase 0 schema isolation | Mandatory prerequisite | Reduces physical split cost by eliminating cross-domain SQL surprises |
| GDPR erasure scope | Narrowed to non-exempt data | Trading records exempt under MiFID II / SEC 17a-4 |
| GDPR erasure mechanism | Choreography + crypto-shredding | Avoids central orchestrator; legal review required before production use |
| Schema migration | Debezium CDC + outbox for Order | CDC lag acceptable; outbox guarantees Order event delivery |
| Kafka PII protection | Field-level encryption via Vault Transit | ACLs alone insufficient against broker compromise |
| Canary tooling | Flagger / Argo Rollouts + Prometheus | Automated, evidence-based — not judgment-based |
| Zero-downtime claim | HTTP path only; per-account maintenance windows for DB cutover | EJB/JTA not proxy-interceptable; honest scoping |
| First service extracted | Quote Service (with GDPR infra built in parallel) | Lowest risk, largest scalability gain; GDPR infra not deferred |
| Timeline | 16–18 months (optimistic); 24–36 months (realistic with full scope) | 6–12 month claims exclude COBOL, GDPR, multi-region, regulatory work |
| Decommission date | Committed organisational prerequisite | Without it, strangler fig produces permanent hybrid |
