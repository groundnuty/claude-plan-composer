# Plan

# DayTrader 7 Monolith-to-Microservices Migration: Devil's Advocate Critical Review

> **Role**: This review acts as a deliberate adversary to the standard migration plan. Every assumption is challenged, every risk surfaced, every rosy projection scrutinized. The goal is not to kill the initiative, but to force it to survive contact with reality before implementation begins.

---

## Executive Summary: Why This Migration Will Probably Fail (And How To Change That)

The proposed migration of DayTrader 7 to microservices on Kubernetes with Istio is a technically reasonable idea wrapped around a dangerously underspecified execution plan. The five constraints—real-time streaming, GDPR, COBOL integration, zero downtime, and Kubernetes/Istio—are each independently hard. Combined, they create a combinatorial explosion of complexity that routinely destroys migration projects. This review is structured to surface every assumption the standard migration plan takes on faith, every risk it defers to "future phases," and every architectural shortcut that becomes a crisis at 3 AM.

**The central thesis of this critique**: The migration plan almost certainly underestimates duration by 2–3×, underestimates cost by 3–5×, and overestimates the team's capacity to operate what it's about to build.

---

## Part 1: The Foundational Assumption Nobody Questions

### 1.1 "Microservices Is the Right Answer"

**Assumption**: Decomposing DayTrader into microservices will achieve the stated goals: independent scaling, fault isolation, independent deployment.

**Challenge**: DayTrader is a *benchmark application*. Its primary purpose is reproducible, well-characterized load testing. Microservices introduce non-determinism (network partitions, cascading failures, variable sidecar latency) that systematically undermines benchmark reproducibility. If this is genuinely a benchmark application being migrated for production use, the migration goals need to be re-examined from first principles. If it is being used as a proxy for a real trading system, the plan should state that explicitly—the constraints it imposes (real-time streaming, GDPR, COBOL settlement) are production-grade problems.

**Missing alternative considered**: A modular monolith deployed on multiple nodes behind a load balancer satisfies independent *scaling* (horizontal pod scaling of the entire app) and is dramatically simpler to operate. The plan should demonstrate why modular monolith was rejected before committing to distributed system complexity.

**Weakest argument in the standard plan**: "Independent deployment cycles per service." In practice, inter-service API contracts create deployment coupling that is worse than monolithic coupling because it is invisible. Services that share a database schema or event contract cannot be deployed independently without coordination. The plan offers no evidence that the DayTrader domain boundaries are clean enough to enable genuine independent deployment.

### 1.2 "The Domain Boundaries Are Self-Evident"

**Assumption**: The six identified business domains (Account, Portfolio, Quotes, Orders, Market Simulation, Benchmarking) map cleanly to microservice boundaries.

**Challenge**: DayTrader's EJB layer is notoriously entangled. Orders reference accounts, portfolios, and quotes simultaneously within a single transaction. Pulling these apart without distributed transaction overhead is an unsolved problem in the general case. The plan handwaves this with "Saga pattern," but:

- Saga compensating transactions are *not* equivalent to ACID rollback. A partially executed saga that fails mid-way leaves observable intermediate states visible to concurrent users.
- Order placement (buy/sell) is the core financial operation. It touches Account (debit cash), Portfolio (credit holdings), Quote (price validation), and Order (audit record) in a single atomic operation. A choreography saga across four services with network failures between each step means the user might be charged without receiving shares—or receive shares without being charged. The plan must explain exactly how it prevents financial data corruption, not gesture at "saga with compensating transactions."
- Saga debugging at scale is notoriously difficult. Distributed traces for a 5-hop saga with failure injection have brought experienced engineering teams to their knees.

### 1.3 "The Team Can Operate What It Builds"

**Assumption**: The organization has (or will acquire) the operational maturity to run Kubernetes + Istio + distributed tracing + multi-region streaming + COBOL adapter + event-driven saga orchestration simultaneously.

**Challenge**: This is the most dangerous assumption in every microservices migration. The operational surface area being proposed requires:
- Kubernetes cluster administration (3 regions)
- Istio service mesh operation (circuit breakers, mTLS cert rotation, Envoy config)
- Kafka or equivalent (multi-region replication, consumer group lag monitoring)
- Distributed tracing (OpenTelemetry collector fleet, Jaeger or Tempo)
- Saga orchestration (Temporal, Conductor, or hand-rolled)
- GDPR data lineage tooling
- COBOL file exchange monitoring
- PostgreSQL/MySQL per-service databases (6 × 3 regions = 18 database instances minimum)

If the team currently runs a monolith on Liberty with one database, the operational delta is not incremental—it is transformational. The plan should include an honest assessment of current operational capabilities and a skills gap analysis. Without this, the timeline is fiction.

---

## Part 2: The Strangler Fig Pattern's Hidden Traps

### 2.1 The Facade Assumption

The strangler fig requires a routing facade (API gateway or reverse proxy) that intercepts all traffic and routes to either monolith or microservice. This is presented as a straightforward Istio virtual service configuration.

**What the plan doesn't say**: The facade becomes a single point of failure for the entire platform during migration. Istio's control plane (istiod) is itself a distributed system that can fail. An istiod restart or Envoy config push during peak trading hours can introduce routing delays or temporary 503s across *all* services simultaneously. The plan should specify exactly how the facade is made highly available and how its failure modes are tested before production traffic is routed through it.

### 2.2 The Dual Write Time Bomb

During the coexistence period, data modified in the monolith must be replicated to microservice databases, and vice versa. This is typically implemented via:
- **Dual writes**: The application writes to both systems. This introduces write amplification and silent divergence if one write fails.
- **Change Data Capture (CDC)**: Database log tailing (Debezium) replicates changes asynchronously. This introduces replication lag—during which both systems have different views of the same data.

**Hidden risk**: Neither approach is safe for financial transactions. A buy order that debits the account in the monolith but fails to replicate to the Account microservice before the user queries their balance creates a phantom balance discrepancy. The plan does not specify which dual-write mechanism is used, the acceptable replication lag SLA, or how divergence is detected and reconciled.

### 2.3 The "Never Add Features During Migration" Rule

The strangler fig pattern has a well-known constraint: do not add new features while the migration is in flight, because features added to the monolith must immediately be re-implemented in the microservice, and features added to the microservice must be back-ported to the monolith (or left out, creating user experience divergence). For a trading platform under competitive pressure, a 18–36 month feature freeze is organizationally untenable. The plan should explicitly model what happens when a critical business feature is demanded mid-migration.

### 2.4 The Rollback Illusion

The plan presents zero-downtime migration as a risk mitigation strategy because "the monolith is always available as fallback." This is partially true early in the migration and becomes progressively false as more state migrates to microservice databases. Once the Portfolio service owns its own database and has accumulated 6 months of trading history that hasn't been back-synced to the monolith, rolling back to the monolith means serving users stale portfolio data. The window during which genuine rollback is feasible is narrow and shrinks continuously.

---

## Part 3: The Real-Time Streaming Constraint Is Underspecified

### 3.1 The 100ms Latency Budget Is Probably Unachievable As Stated

**The claim**: Market data must reach all 3 regional data centers (US-East, EU-West, APAC) with <100ms latency for quote updates.

**The physics problem**: The speed of light across a fiber-optic cable (with refractive index ~1.5) sets hard lower bounds:
- US-East to EU-West: ~40–60ms one-way propagation
- US-East to APAC: ~120–180ms one-way propagation

A 100ms latency budget that includes US-East to APAC is *physically impossible* for synchronous replication. The plan should clarify:
- Is 100ms measured at the *originating* region (trivially achievable) or at the *receiving* region (physically impossible for APAC from US)?
- Does 100ms include only network latency, or does it include processing time (Kafka produce + consumer lag + downstream service processing)?
- Is the constraint on *average* latency, *p99* latency, or *worst case* latency? These differ by 5–10× in practice.

**Confirmation bias**: The plan assumes Kafka is the right streaming technology. Kafka is described by its own creators as "not real real-time streaming" for sub-100ms requirements—it is optimized for throughput, not latency. For genuine low-latency market data, purpose-built solutions (Chronicle Queue, Aeron, Chronicle Fabric, or financial-grade MQ systems) are the industry standard. The plan should justify why Kafka is chosen over lower-latency alternatives, especially given the stated 100ms budget.

### 3.2 What "Streaming" Actually Means Is Undefined

The plan references "real-time streaming to 3 regional data centers" without specifying:
- **Protocol**: WebSocket push to clients? Kafka topic replication? gRPC server-streaming?
- **Data volume**: DayTrader's market simulation generates synthetic quotes. How many symbols, at what update frequency?
- **Fan-out**: Does every regional data center receive every quote update, or only quotes for locally relevant stocks?
- **Ordering guarantee**: Market data ordering is semantically critical. Out-of-order quote updates can cause clients to see a lower price after a higher one, violating market data display rules.

Without answers to these questions, the streaming architecture cannot be designed, sized, or tested.

### 3.3 The Multi-Region Consistency Trap

Three regional data centers receiving quote updates from a single source of truth creates CAP theorem pressure: during a network partition between regions, services must choose between serving potentially stale quotes (availability) or refusing to serve quotes until consistency is restored (consistency). For a trading platform, serving stale prices is a financial risk; refusing to serve prices is a business continuity risk. The plan does not take a position on this trade-off.

---

## Part 4: GDPR Compliance — The Devil Is In the Details

### 4.1 "EU Data Must Reside in EU Data Centers" Is Harder Than It Sounds

**Assumed solution**: Route EU users to the EU-West region; store their data there.

**Hidden problems**:

1. **User identification at ingress**: Routing decisions based on user geography require knowing the user's data residency classification at the API gateway layer, before authentication. This requires either JWT claims asserting data residency or a separate identity routing service—neither of which is trivially implemented in Istio.

2. **Cross-region service calls**: An EU user's order may trigger a quote lookup (from a US-based Quote service that aggregates global market data) or a risk check (from a global risk engine). Each cross-region call potentially transfers EU personal data (user ID, account number) to a non-EU service. GDPR Article 44 restricts transfers of personal data outside the EU. The plan must enumerate every cross-region API call and assess whether it transfers personal data.

3. **Log aggregation**: Distributed tracing (Jaeger, Tempo) and centralized logging typically aggregate traces from all regions into a single store. If traces contain EU user identifiers (user IDs in trace attributes, account numbers in span labels), the log aggregation pipeline itself becomes a GDPR violation. The plan must specify trace sanitization before cross-region aggregation.

4. **Kubernetes control plane**: If the Kubernetes control plane runs in US-East and the EU-West worker nodes phone home to it, does that create a data residency issue? (It depends on what data the worker nodes transmit to the control plane—pod logs, resource metrics, custom resource states. Answer: possibly yes if custom resources contain PII.)

### 4.2 Right to Erasure Across Event-Sourced Systems Is an Unsolved Problem

**The plan's assumption**: Right to erasure is "implementable across all services holding user data."

**The reality**: If the migration uses an event-driven architecture (which it almost certainly will, given the saga pattern requirement), user data will be embedded in immutable event logs. Kafka topic compaction does not delete individual messages; it only retains the latest value per key. Event sourcing with GDPR erasure requires:

- **Crypto-shredding**: Encrypt all PII with a per-user key; delete the key to render data unreadable. This requires every service that writes PII to event logs to use the encryption layer consistently—a cross-cutting concern that is easy to implement in one service and forget in the next.
- **Audit event handling**: Some events (trade confirmations, order receipts) may need to be retained for regulatory reasons (MiFID II, financial audit trails) that override GDPR erasure. The conflict between "right to erasure" and "financial regulatory retention" is a legal question that the architecture must be designed to answer, not defer.

**Missing analysis**: The plan should identify every data store (databases, Kafka topics, S3 objects, Elasticsearch indices, distributed traces, backup files) that could contain EU user PII, and specify the erasure mechanism for each. "Right to erasure must be implementable" is a wish, not a design.

### 4.3 The Settlement System and GDPR

End-of-day settlement files sent to the COBOL system will contain EU user trade data. COBOL fixed-width file exchange is inherently batch and immutable—once a settlement file is written, it is archived by the settlement system. The plan must address:
- How are EU user records in settlement files erasure-compliant?
- Does the COBOL settlement system fall under the organization's data processor agreement?
- Who is the data controller for settlement records, and does GDPR Article 6 legal basis (contract performance) override Article 17 erasure rights for financial records?

---

## Part 5: The COBOL Adapter — The Risk Everyone Minimizes

### 5.1 COBOL Systems Are More Complex Than They Appear

The plan describes the COBOL settlement system as communicating via "fixed-width file exchange on a batch schedule." This description almost certainly understates the true complexity:

- **Fixed-width file formats in COBOL are often undocumented**. Field semantics, packed decimal (COMP-3) encoding, EBCDIC vs. ASCII encoding, implicit decimal points, and business rule interpretations embedded in the COBOL code may not be visible from the file format specification alone.
- **Batch schedules have cascading dependencies**. The settlement file may trigger downstream processes in the COBOL system (reconciliation, regulatory reporting, ledger updates) that have their own timing constraints. A microservices rewrite that delivers the file 2 minutes late may cascade failures through a chain of batch jobs.
- **Error handling is opaque**. COBOL batch systems often signal errors through return files, return codes, or simply by not producing output. The adapter layer must detect and handle all error modes—including the ambiguous "no output produced" case.

**The key risk**: The COBOL system is a black box maintained by people (or institutional knowledge) that may not be available to the migration team. Any assumption about its behavior that proves wrong will be discovered in production.

### 5.2 The Adapter Layer Becomes a New Critical Dependency

The proposed adapter layer that bridges microservices to the COBOL system is itself a new service that:
- Must aggregate trade data from multiple microservices (Orders, Accounts, Portfolio) into a single settlement file
- Must handle the case where one microservice is unavailable at settlement time (end-of-day batch processing may not wait for retries)
- Must guarantee exactly-once delivery of settlement records (duplicate settlement = financial error; missing settlement = regulatory violation)
- Must translate from eventual consistency (microservices) to batch consistency (COBOL)

This is not a simple adapter—it is a stateful aggregation service with exactly-once semantics and regulatory compliance requirements. The plan should treat it as a first-class service with its own development, testing, and certification track.

### 5.3 The Incremental Migration Does Not Include the Settlement System

The strangler fig pattern migrates the monolith incrementally. But the COBOL settlement system is not being migrated—it is being integrated with. This means the adapter layer must work correctly from Day 1 of the first microservice going live. Any bug in the adapter that produces incorrect settlement files will result in financial discrepancies that are discovered the next business day, not during testing. The plan must include parallel running of settlement (both monolith and adapter producing settlement files simultaneously, with reconciliation between them) for a meaningful period before the monolith settlement path is decommissioned.

---

## Part 6: Zero-Downtime Migration — The Complexity Multiplier

### 6.1 "Zero Downtime" Conflicts with "Independent Deployment Cycles"

The plan's goals are internally contradictory:
- Zero downtime requires that both monolith and microservices are always in a consistent, functional state simultaneously.
- Independent deployment cycles require that services can be deployed without coordinating with other services.

During migration, deploying a new version of the Order microservice that changes its API contract breaks the monolith's calls to it (if the monolith has been updated to call the microservice for some functions) or breaks the microservice's calls to the monolith (if the monolith is still authoritative for some data). Zero downtime during incremental migration *requires* careful version coordination—the opposite of independent deployment.

### 6.2 Database Schema Migration During Live Traffic

As services are extracted from the monolith, tables must be migrated from the shared schema to service-owned schemas. This migration must happen:
1. Without downtime
2. Without data loss
3. While both the monolith (reading the old schema) and the new microservice (reading the new schema) are serving traffic simultaneously

This requires a multi-phase table migration (Expand-Contract pattern):
1. Add new schema columns/tables (monolith ignores them)
2. Dual-write to both schemas
3. Backfill old data to new schema
4. Migrate reads to new schema
5. Stop writes to old schema
6. Remove old schema

Each phase requires careful validation before proceeding. Each phase can fail in ways that are not immediately obvious (silent data divergence). For a trading platform with active transactions, this is a multi-week operation per table, not a weekend migration.

### 6.3 The Testing Surface Explodes

During migration, the test matrix is the product of:
- (monolith states) × (microservice deployment configurations) × (routing rule states) × (feature flag states)

For a 6-service decomposition with 4 migration phases each, this is potentially hundreds of distinct system configurations, all of which must be continuously validated. The plan's CI/CD section likely describes a linear pipeline—it needs to describe a *matrix* pipeline that tests representative coexistence configurations.

---

## Part 7: Kubernetes and Istio — Complexity Masquerading as Infrastructure

### 7.1 Istio Is Not a Free Circuit Breaker

The plan lists "circuit breakers via Istio" as a constraint. Istio's circuit breaking (Envoy's outlier detection) is a blunt instrument:
- It operates at the connection level, not the business logic level. A service returning HTTP 200 with an error payload will not trip a circuit breaker.
- Istio circuit breaker configuration requires deep understanding of Envoy's outlier detection algorithm (consecutive 5xx errors, interval, baseEjectionTime). Misconfigured circuit breakers either never trip (no protection) or trip on transient errors (service disruption).
- Circuit breaker state is per-Envoy-instance, not cluster-wide. A circuit breaker that opens on one pod's sidecar does not open on another pod's sidecar.

**Better approach**: Application-level circuit breakers (Resilience4j, SmallRye Fault Tolerance) give the service code control over what constitutes a failure, with Istio providing supplementary network-level protection. The plan should specify both layers.

### 7.2 Istio mTLS Certificate Rotation Is a Reliability Event

In a 3-region Kubernetes deployment, Istio's cert-manager rotates mTLS certificates for every workload periodically. Certificate rotation in a large cluster (60+ services × 3 regions = 180+ certificate rotations per rotation cycle) can cause brief connectivity interruptions if the rotation is not carefully managed. The plan should specify:
- Certificate rotation schedule and expected impact
- Monitoring for failed rotations
- Rollback procedure for a failed rotation that takes down inter-service communication

### 7.3 Kubernetes Resource Sizing Is Guesswork Without Benchmarks

The plan presumably specifies resource requests and limits for each microservice. These numbers are inherently guesses until the service has run under production load. DayTrader's benchmark load profiles are well-characterized—the plan should specify that load testing at 2× expected peak load is a gate before production promotion, with resource sizing adjusted based on actual profiles. Without this, either:
- Over-provisioning: Kubernetes allocates resources the services never use, wasting cloud spend by 3–5× over a year.
- Under-provisioning: Services OOMKill under peak load, causing cascading failures.

### 7.4 The Sidecar Overhead Is Not Free

Every Istio sidecar (Envoy proxy) adds ~50–100ms to the first-request latency (GRPC warm-up, SSL handshake) and ~5–10ms to steady-state per-request latency, plus ~50MB memory per pod. For a 60-service deployment across 3 regions:
- Memory overhead: 60 × 3 regions × 50MB = ~9GB of Envoy sidecar memory that produces zero business value
- Latency overhead: Every inter-service call adds ~5ms. A buy order that traverses Quote → Account → Portfolio → Order → Settlement-Adapter is 4 hops × 2 sides × 5ms = 40ms of Envoy overhead before any application processing.

For a quote retrieval service with a 100ms regional latency budget, 40ms of infrastructure overhead is significant. The plan must account for Istio overhead in its latency budgets.

---

## Part 8: The Implementation Sequencing Is Probably Wrong

### 8.1 Standard Plans Extract the Wrong Service First

Conventional advice says "extract the easiest service first to build confidence." For DayTrader, this likely means extracting the Quote service (read-heavy, low coupling) before Orders (write-heavy, high coupling with multiple domains).

**Challenge**: Quote extraction sounds easy but is deceptive:
- Quotes are read frequently (every trade, every portfolio view) by multiple services. Extracting the Quote service means every other service must now make a network call instead of a local EJB call for pricing.
- If the Quote service is unavailable, every order placement fails. Quote becomes a synchronous dependency of the most critical business function.
- Replacing a local EJB call with a network call to a Quote service changes the performance profile of every operation that needs a quote. This performance regression may be acceptable, or it may violate SLAs that weren't previously measured.

The plan should explicitly model the dependency graph of DayTrader's EJB calls and identify which services become synchronous dependencies of which other services when extracted.

### 8.2 The COBOL Adapter Must Be Ready Before Any Service Goes Live in Production

End-of-day settlement is a hard business requirement. If microservices are serving live trades, those trades must be settled. The settlement adapter cannot be "a later phase"—it must be production-ready before the first microservice takes production order traffic. This constraint forces a significant portion of the hardest work (exactly-once aggregation, COBOL file format, reconciliation) to be completed in the first phase.

### 8.3 GDPR Data Residency Must Be Solved Before EU Users Are Migrated

If EU users are migrated to microservices before the data residency architecture is validated, their data may momentarily reside in non-EU infrastructure during the migration window—itself a potential GDPR violation. The GDPR architecture must be complete and audited before a single EU user is routed to microservices.

This is not a "we'll add it in Phase 2" feature—it is a Phase 0 prerequisite.

---

## Part 9: What the Plan Doesn't Talk About (Missing Risks)

### 9.1 The Monolith's Test Suite Is the Only Safety Net

The DayTrader monolith (as a benchmark application) may have a reasonable test suite for its benchmark scenarios. But that test suite tests the monolith's behavior, not the distributed system's behavior. During migration:
- Integration tests that ran against a single JVM now need to run against distributed services (with network simulation, chaos injection, etc.)
- The benchmark load generators need to be adapted to hit the new API boundaries
- Performance baselines established for the monolith are not directly comparable to the microservices system

The plan should specify what happens to the existing test suite during migration, not treat testing as a post-hoc validation step.

### 9.2 Service Discovery and Configuration Management

With 6+ services across 3 regions, configuration management becomes non-trivial. Service-specific configuration (database connection strings, Kafka bootstrap servers, COBOL adapter endpoints, GDPR region mappings) must be managed per-environment (dev, staging, prod-us, prod-eu, prod-apac). Kubernetes ConfigMaps and Secrets at scale require a secrets management strategy (Vault, AWS Secrets Manager, Azure Key Vault) that is typically underspecified in migration plans.

### 9.3 The Developer Experience Degrades Severely

In the monolith, a developer can run `mvn package && bin/server run` and have a complete DayTrader environment locally in minutes. In the microservices architecture, a developer working on the Order service needs:
- A local Kubernetes cluster (minikube, k3d) or remote dev cluster
- 5 other services running (Quote, Account, Portfolio, Settlement-Adapter, Market-Simulation)
- Kafka running locally or accessible remotely
- Per-service databases
- Istio (or a stub for it)

This is an enormous developer experience regression that directly impacts development velocity and is almost never accounted for in migration timelines. The plan should specify local development strategy (Docker Compose mock services, WireMock stubs, Testcontainers) before the first service is extracted.

### 9.4 Operational Runbooks Don't Exist Yet

The monolith has (presumably) documented operational procedures: how to restart it, how to roll back a deployment, how to check logs, how to diagnose a slow query. In the microservices world, each of these becomes:
- Which service is the source of the problem?
- How do I correlate logs across 6 services for a single user transaction?
- Which pod in which region is misbehaving?
- Is this a network issue (Istio), an application issue, or a Kafka consumer lag issue?

Runbook creation is a multi-month effort that is never included in migration timelines.

---

## Part 10: The Honest Risk Register

| Risk | Likelihood | Impact | Standard Plan's Treatment | Why It's Wrong |
|------|-----------|--------|--------------------------|----------------|
| ACID → Saga data corruption | High | Critical | "Use compensating transactions" | Doesn't address race conditions, partial failure visibility |
| COBOL file format undocumented | High | High | Not mentioned | Will require COBOL reverse engineering |
| APAC 100ms latency budget violated | Very High | Medium | Not mentioned | Physics makes this impossible |
| Dual-write divergence in prod | High | High | "Use CDC" | CDC has replication lag; no reconciliation plan |
| GDPR cross-region trace leakage | Medium | High | Not mentioned | Distributed traces aggregate to single region |
| Istio cert rotation outage | Medium | High | Not mentioned | Cert rotation in 3-region cluster is a reliability event |
| Developer velocity collapse | Very High | High | Not mentioned | Local dev environment not specified |
| Settlement adapter exactly-once failure | Medium | Critical | Not mentioned | Duplicate settlement = financial error |
| Feature freeze violation | High | Medium | Not mentioned | Business will demand features during migration |
| Rollback window closes | High | High | "Monolith as fallback" | Fallback is fiction after data migrates to services |
| Team operational capability gap | Very High | Critical | Not mentioned | Operating distributed systems requires different skills |
| Timeline underestimate (2–3×) | High | High | Not mentioned | Every microservices migration takes longer than planned |

---

## Part 11: Stronger Alternatives Not Considered

### 11.1 Modular Monolith First

Extract domain-specific modules within the monolith (clear package boundaries, no shared mutable state between modules, module-local persistence using schema namespaces within the single database). This achieves:
- Independent development (teams own modules)
- Independent testing
- Clear domain boundaries that can be extracted later if genuinely needed
- Preserved ACID transactions
- No operational complexity explosion

This is not a permanent alternative to microservices—it is a safer intermediate step that reduces migration risk and allows empirical verification of domain boundaries before distributing them.

### 11.2 Extract Only What Needs Independent Scaling

The stated goal is independent scaling of "high-traffic components (quote retrieval, order processing)." Rather than decomposing into 6+ services, extract only Quote retrieval (genuinely read-heavy, cacheable, low coupling) as a separate service. Leave Account, Portfolio, Orders, and Settlement in a well-structured modular monolith. This achieves the primary scaling goal with 1/6 of the operational complexity.

### 11.3 Delay APAC Until Latency Budget Is Revised

Accept that the APAC 100ms latency budget is physically impossible for synchronous quote updates from a US-East source of truth, and design APAC for asynchronous/stale-read semantics (quotes may be up to 250ms delayed) with synchronous order placement (order placement has strict consistency requirements but is lower-frequency than quote reads). This is standard in multi-region financial systems.

---

## Part 12: What a Credible Plan Actually Needs

For this migration plan to be credible rather than aspirational, it must include:

1. **Measured baseline**: End-to-end transaction latency, throughput at peak, database query profile, and current error rates for the monolith. You cannot measure improvement without a baseline.

2. **Domain coupling analysis**: A dependency graph of all EJB calls in the DayTrader codebase, annotated with call frequency and transactional boundaries. This determines whether the proposed service boundaries are viable.

3. **COBOL format specification**: A complete documented specification of the settlement file format, field semantics, and error handling protocol—obtained from the COBOL team before any adapter development begins.

4. **GDPR legal opinion**: A written legal assessment of which data fields constitute EU personal data, which cross-region transfers are permissible, and whether right to erasure applies to settlement records.

5. **Latency budget revision**: A physically achievable latency budget for each region, with acceptance that APAC cannot meet the same budget as US-East without a regional source of truth for market data.

6. **Operational readiness assessment**: An honest evaluation of the team's current capabilities vs. required capabilities, with a hiring/training plan and timeline that precedes the technical implementation.

7. **Exactly-once settlement design**: A complete technical design for the COBOL adapter with exactly-once delivery guarantees, reconciliation process, and parallel-run plan.

8. **Data migration playbook**: A step-by-step playbook for every table migration, including the expand-contract phases, validation queries, and rollback criteria.

9. **Local development strategy**: How developers run a subset of the system locally during migration, with service stubs and contract testing.

10. **Tested rollback criteria**: Specific, measurable thresholds that trigger a rollback to the monolith at each migration phase, and a demonstrated procedure for executing that rollback.

---

## Conclusion: The Plan Must Survive Its Own Pessimistic Scenario

A migration plan that only works if everything goes right is not a plan—it is a wish. The standard DayTrader microservices migration plan contains:
- An implicit 100ms latency budget that violates physics for APAC
- GDPR compliance described as a goal without a mechanism
- COBOL integration minimized to "an adapter layer"
- Zero-downtime presented without addressing dual-write consistency
- Saga pattern proposed without addressing race conditions and partial failure visibility
- Kubernetes/Istio overhead not counted against latency budgets
- No assessment of team operational readiness
- No local development strategy
- No rollback criteria that remain valid after data migrates

Fixing these gaps before implementation begins is not pessimism—it is the only way to avoid a migration that is technically impressive and operationally catastrophic. The strongest version of this migration succeeds because it planned for failure, not because it assumed success.

---

## Sources

- [Strangler Fig Pattern — AWS Prescriptive Guidance](https://docs.aws.amazon.com/prescriptive-guidance/latest/cloud-design-patterns/strangler-fig.html)
- [Microservices Pattern: Saga](https://microservices.io/patterns/data/saga.html)
- [Apache Kafka Is NOT Real Real-Time Data Streaming — Kai Waehner](https://www.kai-waehner.de/blog/2022/11/29/apache-kafka-is-not-real-real-time-data-streaming/)
- [Architecting Data for the Right to Erasure — Logic20/20](https://logic2020.com/insight/architect-data-erasure/)
- [AxonIQ GDPR Module for Immutable Event-Driven Systems](https://www.prnewswire.com/news-releases/axoniq-delivers-gdpr-module-to-enable-mandatory-erasure-of-data-in-immutable-event-driven-systems-657197853.html)
- [Designing a Zero Downtime Migration Solution with Strong Data Consistency — Mercari Engineering](https://engineering.mercari.com/en/blog/entry/20241113-designing-a-zero-downtime-migration-solution-with-strong-data-consistency-part-ii/)
- [Latency Numbers Every Data Streaming Engineer Should Know](https://dev.to/david_kjerrumgaard_d31d7e/latency-numbers-every-data-streaming-engineer-should-know-h91)
- [Saga Design Pattern — Azure Architecture Center](https://learn.microsoft.com/en-us/azure/architecture/patterns/saga)
- [Monolith to Microservices: Decomposing the Database — O'Reilly](https://www.oreilly.com/library/view/monolith-to-microservices/9781492047834/ch04.html)
- [Istio Architecture for Kubernetes — Groundcover](https://www.groundcover.com/blog/istio-architecture)
- [The New CAP Theorem for Data Streaming — StreamNative](https://streamnative.io/blog/cap-theorem-for-data-streaming)
- [Migration of Monolithic Systems to Microservices: A Systematic Mapping Study — ScienceDirect](https://www.sciencedirect.com/science/article/abs/pii/S0950584924001952)
- [COBOL Modernization — IBM](https://www.ibm.com/think/topics/cobol-modernization)
- [GDPR Right to Be Forgotten — k2view](https://www.k2view.com/blog/gdpr-right-to-be-forgotten)
