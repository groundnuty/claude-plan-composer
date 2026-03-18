# Plan

**DayTrader 7: Monolith-to-Microservices Migration — Devil's Advocate Critical Review**

> *This document systematically challenges every major assumption in the proposed migration plan. Its purpose is not to kill the project but to prevent the failure mode most common in microservices migrations: a plan that looks compelling on paper but collapses under the weight of its own complexity. Every section proposes the standard approach, then attacks it.*

---

## Table of Contents

1. [The Fundamental Question: Should You Do This At All?](#1-the-fundamental-question-should-you-do-this-at-all)
2. [Service Decomposition: Challenging the Boundaries](#2-service-decomposition-challenging-the-boundaries)
3. [The Saga Illusion: Distributed Transactions Rebranded](#3-the-saga-illusion-distributed-transactions-rebranded)
4. [Data Strategy: The Hardest Problem Nobody Wants to Talk About](#4-data-strategy-the-hardest-problem-nobody-wants-to-talk-about)
5. [Real-Time Streaming: Optimistic Latency Budgets](#5-real-time-streaming-optimistic-latency-budgets)
6. [GDPR Compliance: Underestimated Complexity](#6-gdpr-compliance-underestimated-complexity)
7. [COBOL Settlement Integration: The Adapter That Becomes the Bottleneck](#7-cobol-settlement-integration-the-adapter-that-becomes-the-bottleneck)
8. [Zero-Downtime Migration: The Strangler Fig Fantasy](#8-zero-downtime-migration-the-strangler-fig-fantasy)
9. [Kubernetes + Istio: Platform Complexity as Hidden Cost](#9-kubernetes--istio-platform-complexity-as-hidden-cost)
10. [Organizational Readiness: The Ignored Prerequisite](#10-organizational-readiness-the-ignored-prerequisite)
11. [Timeline Realism: Why 30 Weeks Is a Lie](#11-timeline-realism-why-30-weeks-is-a-lie)
12. [Risk Register: What's Actually Missing](#12-risk-register-whats-actually-missing)
13. [Alternative Approaches the Plan Refuses to Consider](#13-alternative-approaches-the-plan-refuses-to-consider)
14. [Verdict: The Three Most Likely Failure Modes](#14-verdict-the-three-most-likely-failure-modes)

---

## 1. The Fundamental Question: Should You Do This At All?

### The Standard Argument

The monolith cannot scale independently, has poor fault isolation, and prevents independent deployment. Microservices solve all three.

### The Devil's Advocate Challenge

**Challenge 1: DayTrader is a benchmark, not a production system.** The entire premise assumes DayTrader has scaling problems that justify this investment. But DayTrader 7 was designed as a *benchmark application* — its purpose is to stress-test application servers, not to serve millions of real traders. The migration goals (independent scaling, fault isolation) are *imposed* goals, not *observed* needs. This matters because:
- Without measured bottlenecks, we don't know if quote retrieval actually *needs* independent scaling.
- The monolith on Liberty may already handle the required load on a single node with vertical scaling.
- The migration's ROI depends entirely on whether these problems are real, not hypothetical.

**Counter-argument**: The constraints (real-time streaming, GDPR, COBOL integration, multi-region) *create* complexity that the monolith wasn't designed for. The question isn't whether DayTrader needs microservices — it's whether these new constraints can be bolted onto the monolith without the architecture becoming unmanageable. This is a fair argument, but the plan never quantifies the cost of the alternative (modularizing the monolith with the same constraints) vs. the microservices path.

**Challenge 2: Confirmation bias in the migration narrative.** The plan presents only evidence supporting decomposition. It never asks:
- What is the *total cost of ownership* (TCO) of 7 services vs. 1 monolith? Infrastructure, on-call rotations, cognitive overhead, debugging time.
- What is the expected *mean time to recovery* (MTTR) when a distributed saga fails at 2 AM vs. when a monolith throws a stack trace?
- How many engineers do you need to operate 7 services, 3 Kafka clusters, MirrorMaker 2, 3 Kubernetes clusters, Istio, a schema registry, Vault, and Redis? The monolith needs 2 people on-call.

**The uncomfortable truth**: Most microservices migrations in the wild increase operational complexity faster than they deliver business value. The plan optimistically assumes a team large enough and skilled enough to absorb this complexity. If the team has fewer than 20 engineers with distributed systems experience, this migration is more likely to fail than succeed.

---

## 2. Service Decomposition: Challenging the Boundaries

### Proposed: 7 Services

Account, Portfolio, Quote, Order, Market Simulation, Settlement Adapter, Notification.

### Challenge 1: The Portfolio Service has no independent reason to exist.

Portfolio is a read model derived from Orders and Quotes. It owns the `HoldingDataBean`, but holdings are *created* by the order process and *valued* by quote prices. The Portfolio Service has no independent write path — it just consumes events from two other services and projects a view.

**Why this matters**: A service that is purely an event-sourced projection is better implemented as a materialized view or a query-side component of the Order Service, not a full independent service with its own database, deployment pipeline, on-call rotation, and Kubernetes namespace.

**Counter-argument**: "But we want to scale portfolio reads independently." Do we? Portfolio queries are correlated with order volume. If order volume is high, portfolio queries will be high. They scale together. Independent scaling is illusory.

**Recommendation**: Merge Portfolio into Order Service as a read-model module, or implement it as a lightweight CQRS projection (a read replica with a Kafka consumer) without the overhead of a full service.

### Challenge 2: Market Simulation and Notification are not services, they're jobs.

Market Simulation is a scheduled batch process that writes fake data for benchmarking. It does not need:
- An API contract
- Circuit breakers
- Health checks
- Its own Kubernetes deployment

It's a CronJob that calls the Quote Service admin API. Making it a "service" is gold-plating.

Notification Service is similarly thin — it consumes events and calls an email API. This is a Kafka consumer with an SMTP client, not a service that justifies independent infrastructure.

**Recommendation**: Market Simulation → Kubernetes CronJob. Notification → a consumer group within the Order Service or a Function-as-a-Service (Lambda/Knative function). Neither warrants the overhead of a full service.

### Challenge 3: The real decomposition problem is not the boundaries — it's the data.

The plan draws clean bounded contexts on a whiteboard, but the database tells a different story. `OrderDataBean` has foreign keys to `AccountDataBean`, `QuoteDataBean`, and `HoldingDataBean`. These FKs enforce referential integrity that the monolith depends on for correctness. Removing them means:
- Every cross-service reference becomes a soft reference that can point to deleted or nonexistent entities.
- You lose the ability to do `SELECT o.*, a.name, q.symbol FROM orders o JOIN accounts a JOIN quotes q` — a query the monolith uses for its primary UI views.
- You must rebuild this data via API calls or denormalized read models, adding latency and failure modes.

**The plan underestimates this**: It says "Phase B — Dual writes" and "Phase C — Cutover" as if splitting a shared schema is a matter of flipping switches. In practice, finding and rewriting every cross-domain query is the single hardest task in the migration, and the plan allocates no explicit effort for it.

---

## 3. The Saga Illusion: Distributed Transactions Rebranded

### Proposed: Choreography-based saga for order processing

```
Order → Account (debit) → Portfolio (create holding) → Order (complete)
```

### Challenge 1: Choreography sagas are debugging nightmares.

The plan rejects an orchestrator (e.g., Temporal) because it "adds operational complexity." This is backwards. A choreography saga *distributes* the complexity across every service in the chain, making it harder to debug, not easier. When a saga fails:
- With an orchestrator: you look at one place (the orchestrator's state) and see exactly which step failed.
- With choreography: you grep logs across 4 services, correlate Kafka consumer offsets, reconstruct the event timeline, and pray the correlation IDs propagated correctly.

**Real-world evidence**: Every team that starts with choreography for financial transactions migrates to an orchestrator within 18 months. The cost of debugging choreography in production outweighs the operational cost of running Temporal.

### Challenge 2: The compensation path is undertested.

The plan describes compensation ("Account Service credits back; Portfolio Service removes holding") but underestimates the edge cases:
- **Partial failure in compensation**: What if the Account Service debited the account, the Portfolio Service failed to create the holding, and then the compensation message to credit back the account *also* fails? Now the user has lost money with no holding created and no refund.
- **Idempotency of compensations**: The plan mandates idempotency keys for order placement but doesn't mention idempotency for compensation operations. A retried `OrderFailed` event could trigger a double credit.
- **Timing windows**: During the saga, the user sees their account balance decrease but no holding appear. If they check their portfolio during the 2-second consistency window, they see incorrect data. For a financial application, this is a regulatory risk, not just a UX issue.

### Challenge 3: The monolith's ACID transaction is a feature, not a bug.

The current `TradeSLSB` wraps buy→debit→create-order→update-holding in a single database transaction. This guarantees:
- Either everything happens or nothing happens.
- The user never sees an inconsistent state.
- There is no compensation logic to write, test, or debug.

The migration plan *replaces a working solution with a strictly weaker one*. The only justification is "independent scaling" — but the plan never demonstrates that the current monolith cannot handle the required order volume. If Liberty + a beefy PostgreSQL server handles 10,000 orders/minute (which is likely for a benchmark app), the saga complexity is pure waste.

---

## 4. Data Strategy: The Hardest Problem Nobody Wants to Talk About

### Challenge 1: Dual-write is a known anti-pattern.

The plan proposes dual-write during the migration: "Monolith continues writing to the legacy schema AND publishes change events." Dual-write without a transactional outbox is a data consistency hazard:
- If the monolith writes to the DB but the Kafka publish fails, the legacy schema has data that the new service never sees.
- If the Kafka publish succeeds but the DB write fails, the new service has ghost data.
- The plan mentions Debezium CDC as an alternative in one place but then describes application-level dual writes in another. Which is it?

**Debezium CDC is the correct answer**, but the plan doesn't commit to it clearly. CDC from the transaction log eliminates the dual-write problem entirely. The plan should state unambiguously: "We use CDC, not application-level dual writes."

### Challenge 2: The reconciliation job is a band-aid, not a solution.

"Reconciliation jobs running every 5 minutes" during the dual-write phase sounds reassuring. But:
- What happens when reconciliation finds a discrepancy? The plan says "triggers alerts and rollback." Rollback of what? Rolling back to the monolith mid-saga? Rolling back Kafka consumer offsets? The plan doesn't say.
- A 5-minute reconciliation window means up to 5 minutes of potentially incorrect data visible to users. For a financial application, this may violate regulatory requirements.
- Reconciliation jobs are themselves a source of database load during the most fragile phase of the migration.

### Challenge 3: "Database per service" sounds clean but creates operational hell.

After migration, you have:
- 5+ PostgreSQL instances (plus EU-dedicated instances for GDPR)
- TimescaleDB for quotes
- Redis clusters per region
- Kafka clusters with Schema Registry

Each needs: backup schedules, monitoring, capacity planning, security patching, connection pool tuning, failover testing. The monolith had one database. The plan doesn't account for the DBA staffing required to operate 10+ database instances across 3 regions.

---

## 5. Real-Time Streaming: Optimistic Latency Budgets

### Proposed Budget: ~37ms total, well within 100ms

### Challenge 1: The latency budget ignores tail latencies under load.

The plan estimates:
- Kafka produce + replicate: ~10ms
- Consumer processing: ~5ms
- Redis write: ~2ms
- WebSocket push: ~20ms
- **Total: ~37ms**

This is a *median* estimate, not a P99. Under market-open load (when latency matters most):
- Kafka broker GC pauses can spike produce latency to 50-100ms.
- Redis under high write throughput can have tail latencies of 10-20ms (especially with AOF enabled).
- WebSocket fan-out to 10,000 concurrent connections per pod creates backpressure; the last client to receive a message waits significantly longer than the first.
- Istio sidecar adds 1-5ms per hop that the budget doesn't account for.

**Realistic P99 under load**: 80-150ms, which may breach the 100ms SLA.

### Challenge 2: MirrorMaker 2 cross-region replication is fragile.

The plan assumes 60-80ms for US-East → EU-West replication. In practice:
- MirrorMaker 2 replication lag is not just network RTT. It includes: source cluster read, serialization, network transfer, destination cluster write, and acknowledgment.
- During partition rebalances (which happen during broker restarts, scaling events, or failures), MirrorMaker 2 can lag by *seconds*, not milliseconds.
- The plan specifies "100ms within a region, not cross-region," but if EU users expect real-time market data and their data arrives 200ms late during a rebalance, the "within-region" SLA is technically met but the product is broken.

### Challenge 3: WebSocket connection management at scale is non-trivial.

The plan proposes "dedicated WebSocket pods (separate from REST pods)." This is the right idea, but the implementation details are missing:
- How do you handle WebSocket reconnection storms after a pod restart? If a pod with 5,000 connections restarts, 5,000 clients reconnect simultaneously to other pods, potentially cascading failures.
- How do you handle symbol-based fan-out? If 8,000 of 10,000 clients subscribe to AAPL, a single quote update generates 8,000 WebSocket writes. This is a thundering-herd problem.
- The plan mentions "Istio handles load balancing at the TCP level for WebSocket upgrades" but Istio's default load balancing (round-robin) doesn't account for existing connection count. A new pod gets all new connections while old pods are overloaded.

---

## 6. GDPR Compliance: Underestimated Complexity

### Challenge 1: Regional routing based on JWT claims is brittle.

The plan routes EU users to EU-West based on `region` claim in JWT. Problems:
- **What if the user moves?** A US user who moves to the EU expects GDPR protection. Changing the `region` claim requires re-issuing all tokens and migrating all historical data. The plan doesn't address user migration.
- **What if the user lies?** Self-declared EU residency combined with IP geolocation is not legally sufficient for GDPR classification. GDPR applies based on where the data subject is located, not what they declare. A US tourist using the platform in Paris has GDPR rights.
- **JWT claims are not dynamically updatable.** If a user's region changes, their existing JWT has the old claim until it expires. During that window, data may be routed to the wrong region.

### Challenge 2: Pseudonymization ≠ erasure, and regulators know it.

The plan uses pseudonymization for order records (replacing PII identifiers with tokens) and cites GDPR Recital 65 and Article 17(3)(b) for the financial regulation exemption. This is legally defensible *but*:
- The pseudonym-to-identity mapping table is itself PII. If it exists, the data is not erased — it is "pseudonymized," which GDPR treats as a *weaker* protection than full erasure. If a regulator asks "have you erased this person's data?" and the answer is "we replaced their name with a token but we still have the mapping," you may face scrutiny.
- The plan stores this mapping in "an HSM-backed key store accessible only to the Data Erasure Orchestrator." Who has access to the Orchestrator? Who reviews access logs? The plan doesn't specify.
- **The mapping table must eventually be deleted** for true erasure. The plan doesn't specify when the financial retention obligation expires (7 years under EU Accounting Directive) and whether the pseudonym mapping is deleted at that point.

### Challenge 3: Cross-service erasure sagas can fail silently.

The erasure orchestrator calls multiple services. If Portfolio Service's erasure handler fails (network partition, pod restart, Kafka lag), the orchestrator must retry. But:
- What if the Notification Service was already deleted user notifications before Portfolio Service failed? You can't roll back an email deletion.
- The plan says "saga-orchestrated with compensating transactions" but compensating a data deletion is impossible — you can't un-delete data you've already erased from another service.
- Erasure should be *idempotent* and *eventually consistent*, not saga-based. Each service should independently process the erasure event and report completion. No cross-service coordination required — just independent consumers of the same event with a completion tracking service.

---

## 7. COBOL Settlement Integration: The Adapter That Becomes the Bottleneck

### Challenge 1: The COBOL system dictates your architecture more than you think.

The plan treats the COBOL system as a simple batch endpoint: "generate file, drop on SFTP, read result." In reality:
- **The COBOL system's batch window constrains your entire settlement pipeline.** If the COBOL system can only process files at 6 PM and returns results at 7 AM, your settlement SLA is 13+ hours. No microservice architecture changes this.
- **COBOL format changes are not version-controlled.** The plan assumes `settlement-format.yaml` is the source of truth, but the COBOL team's source of truth is a COBOL copybook in a mainframe source control system. When they change it (without notice, because mainframe teams don't do pull requests), your adapter breaks silently — producing files the COBOL system rejects.
- **Error handling is asymmetric.** If the adapter produces a malformed file, the COBOL system may silently reject individual records without producing an error file. The plan assumes the COBOL system produces a clean "settlement confirmations + rejected trade records" output. In practice, legacy batch systems often produce partial results, duplicate records, or no output at all on error.

### Challenge 2: The adapter's idempotency assumption is fragile.

"Each settlement file includes a UUID batch ID; duplicate files are rejected by a deduplication check." But:
- Who maintains the deduplication table on the COBOL side? If the COBOL system doesn't have a deduplication mechanism (and most 1980s-era batch systems don't), the adapter must implement idempotency *and hope the COBOL team agrees to check batch IDs*. This is a cross-team dependency that the plan doesn't acknowledge.
- If the COBOL system processes a file but the result file isn't written (mainframe disk full, batch job abend), the adapter doesn't know whether settlement occurred. Re-sending the file could cause double settlement.

### Challenge 3: SFTP is a single point of failure.

The plan proposes SFTP for file exchange. SFTP requires:
- A server (who operates it? Is it on-prem with the mainframe or in the cloud?)
- Network connectivity between Kubernetes pods and the SFTP server (firewall rules, VPN, latency)
- Credential management (SSH keys, rotation)
- Monitoring (who detects if SFTP is down at 6 PM on a Friday before the settlement window?)

The plan treats SFTP as infrastructure that exists, but file-exchange interfaces with mainframes are historically the most fragile integration point in any architecture.

---

## 8. Zero-Downtime Migration: The Strangler Fig Fantasy

### Challenge 1: The strangler fig pattern assumes clean API boundaries that DayTrader doesn't have.

The strangler fig pattern works when the monolith exposes well-defined APIs that can be intercepted by a routing layer. DayTrader's web tier uses:
- **Servlets that mix HTML rendering with business logic** (`TradeServletAction` dispatches requests, calls EJBs, and forwards to JSPs in a single method).
- **JSPs that reference JPA entities directly** — the view layer is coupled to the persistence layer.
- **Server-side session state** — account login creates a session in the servlet container, referenced by subsequent requests.

You can't put an Istio VirtualService in front of this and route individual endpoints to microservices. The monolith's request handling is not decomposable at the HTTP level without first refactoring the monolith itself.

**The hidden prerequisite**: Before any strangler fig routing, you must refactor the monolith's web tier to:
1. Separate HTML rendering from API logic (create proper REST endpoints if they don't exist)
2. Externalize session state (move from servlet session to Redis/JWT)
3. Break the `TradeServletAction` god-class into endpoint-specific handlers

This refactoring is itself a multi-month effort that the plan doesn't account for.

### Challenge 2: Dual-write coexistence creates a consistency twilight zone.

During the coexistence period:
- The monolith writes to its database AND publishes events.
- The new service writes to its own database based on those events.
- Both systems serve traffic.

If a user places an order via the monolith (90% canary), then checks their portfolio via the new Portfolio Service (which hasn't yet consumed the event), they see stale data. The plan says "2 seconds max lag" but:
- 2 seconds is an eternity for a user who just clicked "Buy" and then clicks "Portfolio."
- The lag is not 2 seconds under normal conditions — it's 2 seconds *on average*. Under Kafka consumer rebalancing, lag can spike to minutes.
- The plan's answer is "Portfolio Service exposes staleness indicator to UI." Telling users their data might be wrong is not a solution; it's an admission of failure.

### Challenge 3: Rollback is not as simple as "flip the flag."

The plan claims feature flags enable instant rollback. But after the new service has been processing writes:
- Data exists in the new service's database that doesn't exist in the monolith's database.
- Rolling back means losing that data or reconciling it back into the monolith.
- If the Order Service has been running for 2 weeks and processed 50,000 orders in its own database, rolling back to the monolith means replaying 50,000 orders into the legacy schema — a data migration project in itself.

---

## 9. Kubernetes + Istio: Platform Complexity as Hidden Cost

### Challenge 1: Three Kubernetes clusters is three times the operational burden.

The plan proposes US-East, EU-West, and APAC clusters. Each needs:
- Independent Istio mesh management (version upgrades, configuration drift, certificate rotation)
- Independent monitoring stack (or a centralized stack that creates cross-region dependencies)
- Independent on-call rotation (or a follow-the-sun rotation with 3 regions of expertise)
- Cross-cluster service mesh federation (which is experimental in Istio and poorly documented)

**The plan never justifies APAC.** GDPR requires EU data residency. The US is the primary market. Why does APAC need its own cluster? The plan says "3 regional data centers" but never explains the APAC business case. Running a third cluster doubles the cross-region complexity (3 MirrorMaker topologies instead of 1) for potentially negligible traffic.

### Challenge 2: Istio adds latency and failure modes.

Every inter-service call goes through two Envoy sidecars (source and destination). Each adds:
- 1-5ms latency per hop (2-10ms round trip)
- Memory overhead (each sidecar consumes 50-100MB RAM)
- A new failure mode (sidecar crash, certificate expiration, control plane unavailability)

For the order saga, which involves 4 inter-service hops (Order → Account → Portfolio → Order), Istio adds 8-40ms of pure sidecar overhead. This is not in the latency budget.

**Istio version upgrades** are notoriously disruptive. The plan assumes Istio is stable infrastructure, but upgrading Istio across 3 clusters while maintaining mTLS and traffic policies is a quarterly project that consumes engineering weeks.

### Challenge 3: The plan over-specifies infrastructure and under-specifies operations.

The plan describes Istio `DestinationRule` YAML, circuit breaker parameters, and `PeerAuthentication` settings in great detail. It does not describe:
- Who monitors Istio's control plane health?
- What happens when istiod crashes in EU-West at 3 AM?
- How are Istio configs tested before deployment? (A single `VirtualService` typo can blackhole all traffic.)
- How do you debug a request that's failing *inside* the Envoy sidecar? (Envoy debug logging produces gigabytes of output.)

---

## 10. Organizational Readiness: The Ignored Prerequisite

### Challenge 1: Conway's Law will destroy your service boundaries.

The plan draws service boundaries based on domain analysis. But Conway's Law says the architecture will mirror the team structure. If you have:
- One team responsible for all backend services → you get a distributed monolith
- Teams split by technology (DB team, Kafka team, API team) → you get horizontal layers, not vertical services
- A single SRE team for all services → they become the bottleneck for every deployment

**The plan never mentions team structure.** Without a team per service (or at most 2 services per team), you cannot achieve independent deployment. And 7 services × 1 team each = at minimum 14-21 engineers — just for the microservices, not counting platform, SRE, and management.

### Challenge 2: The skills gap is the biggest risk, and the plan ignores it.

The current team runs a Java EE monolith on Liberty. The target architecture requires expertise in:
- Kubernetes administration
- Istio service mesh configuration
- Apache Kafka (including MirrorMaker 2, Schema Registry, consumer group management)
- Saga pattern implementation and debugging
- Debezium CDC
- OpenTelemetry
- Redis cluster management
- HashiCorp Vault
- Container security (Trivy, Cosign, Kyverno)
- PostgreSQL replication and TimescaleDB

How many of these does the current team know? The plan assumes all skills are available from day 1. In reality, the team needs 3-6 months of learning before they can productively build on this stack. The timeline doesn't account for this.

---

## 11. Timeline Realism: Why 30 Weeks Is a Lie

### The Proposed Timeline

- Phase 0: Foundation (weeks 1-4)
- Phase 1-5: Services (weeks 5-26)
- Phase 6: Decommission (weeks 27-30)

### Challenge 1: Foundation alone will take 8-12 weeks, not 4.

Phase 0 includes: 3 Kubernetes clusters, Istio, Kafka with MirrorMaker 2 in 3 regions, Vault, OpenTelemetry, CI/CD pipelines, Schema Registry, and a security red team review. In 4 weeks.

**Reality check**: Provisioning a single production Kubernetes cluster with proper RBAC, networking, storage classes, and monitoring takes 2-3 weeks. Three clusters with Istio mesh federation takes 6-8 weeks. Adding Kafka with cross-region replication adds another 2-3 weeks. This is if everything goes right.

### Challenge 2: The Order Service phase is 6 weeks for the hardest problem.

The plan allocates weeks 21-26 for the Order Service — the highest-risk, highest-complexity service that replaces ACID transactions with distributed sagas. 6 weeks for:
- Saga state machine implementation
- Compensation logic for every failure mode
- Idempotency key infrastructure
- 4 weeks of shadow mode validation
- Load testing at 2× expected volume
- Strangler fig canary and cutover
- Settlement Adapter integration

This is a 12-16 week effort compressed into 6 weeks. The plan either underestimates the complexity or assumes the team will work unsustainable hours.

### Challenge 3: Phases overlap creates dependency conflicts.

The plan shows Phase 2 (Account Service, weeks 9-18) overlapping with Phase 1 (Quote Service, weeks 5-12). But:
- Both phases need the same platform engineers to set up databases, Kafka topics, and Istio routing.
- Both phases need the same monolith codebase for the compatibility shim.
- Code conflicts in the monolith's `TradeAction` class are guaranteed when two teams simultaneously add shims for different domains.

Overlapping phases look efficient on a Gantt chart but create contention in practice.

### A Realistic Timeline

| Phase | Optimistic | Realistic | If things go wrong |
|-------|-----------|-----------|-------------------|
| Foundation | 4 weeks | 8-12 weeks | 16 weeks |
| Quote Service | 8 weeks | 12-16 weeks | 20 weeks |
| Account + GDPR | 8 weeks | 12-16 weeks | 20 weeks |
| Portfolio | 4 weeks | 6-8 weeks | 12 weeks |
| Order Service + Saga | 6 weeks | 16-20 weeks | 24+ weeks |
| Settlement Adapter | 8 weeks | 10-12 weeks | 16 weeks |
| Decommission | 4 weeks | 6-8 weeks | 12 weeks |
| **Total** | **30 weeks** | **50-70 weeks** | **80+ weeks** |

The realistic timeline is 12-16 months, not 7.5. If things go wrong (and they will), it's 18+ months.

---

## 12. Risk Register: What's Actually Missing

The plan's risk register covers technical risks but misses the risks most likely to kill the project:

### R-MISSING-1: Team attrition during multi-year migration

**Probability**: HIGH. **Impact**: CRITICAL.

A 12-16 month migration means key engineers will leave, join, or move teams during the project. Institutional knowledge of the strangler fig state, the dual-write configurations, and the monolith shim behavior is lost. New engineers face a half-migrated system that is neither monolith nor microservices — the worst of both worlds.

### R-MISSING-2: Stakeholder patience runs out

**Probability**: HIGH. **Impact**: CRITICAL.

After 6 months, the project has consumed significant budget but the monolith is still running, now alongside partially-deployed microservices. Leadership asks: "What have we delivered?" The answer is: "We migrated the Quote Service and are working on Account Service." This is not a compelling answer. Pressure to skip validation phases, cut corners on testing, or declare premature victory is intense.

### R-MISSING-3: The "distributed monolith" outcome

**Probability**: MEDIUM. **Impact**: HIGH.

Without disciplined team autonomy, the 7 services devolve into a distributed monolith: services that must be deployed together, share database schemas via CDC coupling, and have synchronous call chains that fail as a unit. The result has the operational complexity of microservices with none of the benefits.

### R-MISSING-4: Kafka becomes the new monolith

**Probability**: MEDIUM. **Impact**: HIGH.

The plan routes all inter-service communication through Kafka. Kafka becomes the single most critical piece of infrastructure — more critical than any individual service. A Kafka cluster failure takes down the entire system (no orders, no portfolio updates, no settlement). The plan has no Kafka disaster recovery strategy.

### R-MISSING-5: GDPR incident during migration

**Probability**: LOW. **Impact**: CRITICAL.

During the coexistence phase, EU user data may exist in both the monolith's database and the new Account Service's database. If a GDPR erasure request arrives during this period, it must be executed in both systems. The erasure orchestrator only knows about the new services. The monolith's GDPR compliance is unaddressed.

---

## 13. Alternative Approaches the Plan Refuses to Consider

### Alternative 1: Modular Monolith

Instead of extracting 7 services, refactor the monolith into 7 modules with:
- Separate Maven modules with enforced dependency rules (ArchUnit)
- Internal event bus (Spring ApplicationEvents or MediatR-equivalent)
- Database schema separation (schemas, not separate databases)
- A single deployment unit with internal modularity

**Advantages**: No distributed transactions, no Kafka, no saga compensations, no cross-service debugging, no dual-write period, no MirrorMaker 2, same deployment simplicity. Still achieves: code-level isolation, independent development (per module), GDPR compliance (module-level data access controls), and the COBOL adapter (as a module).

**Disadvantages**: No independent scaling (but does the plan prove this is needed?), no independent deployment (but with a single CI/CD pipeline, deployment is already fast).

### Alternative 2: Selective Extraction (2 services, not 7)

Extract only the services with proven scaling/isolation needs:
1. **Quote Streaming Service** — genuinely needs independent scaling and real-time infra
2. **Settlement Adapter** — genuinely needs isolation from the trading platform

Keep everything else in the monolith. This delivers 80% of the scaling value with 20% of the complexity.

### Alternative 3: Serverless / Event-Driven Without Full Microservices

Use the monolith for synchronous request handling but extract event-driven concerns:
- Quote streaming → WebSocket gateway + Kafka consumer (serverless function)
- Settlement → Scheduled Lambda/CronJob
- GDPR erasure → Event-driven handler triggered by account deletion
- Everything else stays in the monolith

This avoids the saga problem entirely (the monolith keeps its ACID transactions) while still enabling event-driven extensibility.

**The plan's failure to consider alternatives is its biggest weakness.** A good migration plan justifies the chosen approach against specific alternatives with quantified trade-offs. This plan assumes "microservices are the answer" and works backward from that conclusion.

---

## 14. Verdict: The Three Most Likely Failure Modes

### Failure Mode 1: Death by Complexity (Probability: 60%)

The team builds the platform, extracts 2-3 services, and then discovers that operating 3 Kafka clusters, 3 Kubernetes clusters, Istio, Vault, Schema Registry, MirrorMaker 2, and multiple PostgreSQL instances is a full-time job for the entire team. No engineering capacity remains for feature development. The migration stalls at 40% completion, leaving a half-monolith-half-microservices system that is harder to operate than either pure architecture.

**Leading indicator**: Platform team becomes the bottleneck within 3 months.

### Failure Mode 2: Saga Catastrophe (Probability: 30%)

The Order Service goes live with the choreography saga. Under normal load, it works. During a market spike, Kafka consumer lag causes the saga to produce 5% compensation rates. Users see orders that appear, disappear, and reappear. Customer support is overwhelmed. The team scrambles to fix the saga while the monolith (which handled this load without issue) sits unused because the write path has been cut over.

**Leading indicator**: Compensation rate exceeds 1% in staging under 2× load.

### Failure Mode 3: GDPR Incident (Probability: 15%)

During the coexistence phase, an EU user submits a GDPR erasure request. The erasure orchestrator deletes data from the new Account Service but not from the monolith's legacy database (which still has a copy from the dual-write period). The user files a complaint. The regulator finds EU personal data in a US-East database. The fine is 4% of annual revenue.

**Leading indicator**: No end-to-end GDPR erasure test that covers both monolith and new services during coexistence.

---

## Summary of Recommendations

1. **Quantify the problem before proposing a solution.** Benchmark the monolith under the target load. If it handles 10,000 orders/minute, the scaling argument for microservices collapses.

2. **Evaluate the modular monolith alternative explicitly.** If you can't demonstrate that a modular monolith fails to meet the requirements, you haven't justified the microservices approach.

3. **If you proceed, extract 3 services, not 7.** Quote Streaming, Order Processing, and Settlement Adapter. Everything else stays modular within the monolith until proven otherwise.

4. **Use an orchestrator for the order saga.** Temporal or equivalent. Choreography for financial transactions is a known anti-pattern. Pay the operational cost upfront.

5. **Start with 2 clusters, not 3.** US-East and EU-West. Add APAC when APAC traffic justifies the complexity.

6. **Double the timeline.** Plan for 12-16 months. Staff for 18. Budget for 24.

7. **Solve GDPR erasure across monolith AND microservices during coexistence.** This is a day-1 requirement, not a phase-3 deliverable.

8. **Use CDC (Debezium), not dual-writes.** Commit to this unambiguously.

9. **Add a "kill switch" decision gate at month 6.** If the foundation and first service are not fully operational, stop and evaluate whether to continue.

---

*This critical review is not a recommendation to abandon the migration. It is a demand that the plan earn its complexity by answering the hard questions it currently avoids.*
