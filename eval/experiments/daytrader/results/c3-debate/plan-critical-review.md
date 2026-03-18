# Plan

**DayTrader 7: Monolith-to-Microservices Migration — Critical Review**

> *This document plays devil's advocate throughout. Every section proposes an approach and then immediately interrogates it for hidden assumptions, overlooked risks, and alternative framings. The goal is not to block migration but to prevent the most common category of failure: a confident plan that only looked right on paper.*

---

## Table of Contents

1. [Executive Summary & Critical Framing](#1-executive-summary--critical-framing)
2. [Current Architecture Analysis](#2-current-architecture-analysis)
3. [Proposed Service Decomposition](#3-proposed-service-decomposition)
4. [Data Strategy](#4-data-strategy)
5. [Real-Time Streaming Architecture](#5-real-time-streaming-architecture)
6. [GDPR & Data Sovereignty](#6-gdpr--data-sovereignty)
7. [COBOL Settlement Adapter](#7-cobol-settlement-adapter)
8. [Zero-Downtime Migration Strategy](#8-zero-downtime-migration-strategy)
9. [Kubernetes & Istio Platform](#9-kubernetes--istio-platform)
10. [Risk Register](#10-risk-register)
11. [Implementation Sequencing](#11-implementation-sequencing)
12. [Devil's Verdict: What Most Likely Kills This Project](#12-devils-verdict-what-most-likely-kills-this-project)

---

## 1. Executive Summary & Critical Framing

### The Proposed Outcome

Decompose Apache DayTrader 7 from a Java EE 7 monolith into independently deployable microservices running on Kubernetes with Istio, incrementally using the strangler fig pattern, while satisfying real-time streaming, GDPR, COBOL integration, and zero-downtime constraints.

### The First Devil's Advocate Challenge: *Should You Even Do This?*

Before any architecture decision, the fundamental question must be asked and genuinely answered: **is this migration worth it?**

The business goals stated are:
- Independent scaling of quote retrieval and order processing
- Fault isolation
- Independent deployment cycles per service

**Challenge 1 — The scaling argument is weak for a benchmark app.** DayTrader 7 is specifically designed as a *benchmarking* application. Its load patterns are synthetic and intentionally stress-uniform. In a real trading platform, yes, quote retrieval vastly outscales order processing. But if the primary driver here is "we want microservices," that is organizational fashion, not engineering necessity. A modular monolith deployed on a well-tuned Liberty cluster with read replicas and caching would achieve 80% of the scaling benefit at 20% of the operational cost. *This alternative is never seriously evaluated in typical migration plans and its absence is a red flag.*

**Challenge 2 — Fault isolation cuts both ways.** Yes, a failure in order processing should not affect quote retrieval. But in a microservices architecture, a misconfigured Istio policy, a network partition, or a failed Kafka consumer can cause quote retrieval to silently serve stale data — a fault mode that *did not exist* in the monolith. You are not eliminating failure modes; you are trading known ones for novel ones.

**Challenge 3 — The five constraints are in tension.** The problem statement adds five significant non-functional requirements on top of a decomposition exercise. Any *one* of these — real-time multi-region streaming, GDPR erasure across distributed stores, COBOL batch bridging, zero-downtime migration, and full Kubernetes/Istio service mesh — would be a significant project by itself. Combining all five simultaneously massively increases the probability that at least one will fail under project pressure. Plans that treat all five as equal-priority parallel tracks routinely produce a distributed monolith that satisfies none of them cleanly.

**Recommendation:** Proceed with migration, but with full acknowledgment that the modular monolith is a viable fallback checkpoint. Gate advancement past Phase 1 on a genuine cost-benefit evaluation, not sunk-cost momentum.

---

## 2. Current Architecture Analysis

### What DayTrader 7 Actually Is

DayTrader 7 is a Java EE 7 benchmark application running on OpenLiberty/WebSphere Liberty. Its Maven module structure:

| Module | Role |
|---|---|
| `daytrader-ee7-ejb` | EJBs (Stateless Session Beans), entity beans via JPA, business logic for trading operations |
| `daytrader-ee7-web` | Servlets, JSPs, JAX-RS REST endpoints — thin presentation/API layer |
| `daytrader-ee7-wlpcfg` | Liberty server configuration (server.xml, datastores, JMS) |
| `daytrader-ee7` | Parent Maven POM |
| `sample.daytrader7` | Root project assembly |

**Business functions embedded in the EJB module:**
- `AccountDataBean` / `AccountProfileDataBean` — account lifecycle, authentication
- `HoldingDataBean` / `PortfolioDataBean` — position tracking
- `QuoteDataBean` — ticker, price, volume management
- `OrderDataBean` — buy/sell order lifecycle, status transitions
- `TradeAction` / `TradeSLSB` / `TradeJEEDirect` — core trading orchestration
- `MarketSummaryDataBean` — aggregate market state
- `KeySequenceDirect` — synthetic key generation (likely single point of contention)

### Critical Observation: The EJB Transaction Boundary is the Real Problem

The monolith's core value is its **ACID transaction boundary**. When a `buy` order executes, the following occur in a *single database transaction*:
1. Debit cash from account
2. Create holding record
3. Update quote volume/price
4. Create order record in completed state

In microservices, these span *four* services and *four* databases. The plan must confront this directly: **distributed transaction coordination is the hardest problem in this migration**, not the service decomposition itself.

**Challenge:** Most migration plans spend 80% of their text on service boundaries and 5% on distributed transaction semantics. This ratio should be inverted.

### Coupling Map (Pre-Migration)

```
AccountService ←→ OrderService (cash balance check + debit)
OrderService   ←→ QuoteService (price lookup + volume update)
OrderService   ←→ HoldingService (create/update position)
AccountService ←→ HoldingService (portfolio view)
All services   ←→ MarketSimulator (read/write quote prices)
```

Every arrow above is a same-transaction call in the monolith. Every arrow becomes an eventual-consistency boundary in microservices. **This is not a neutral transformation.**

---

## 3. Proposed Service Decomposition

### Domain Identification via DDD Bounded Contexts

Applying Domain-Driven Design to DayTrader 7 yields the following bounded contexts:

#### Service 1: Account Service
- **Owns:** user accounts, authentication, profile data, cash balance
- **Data store:** PostgreSQL (EU-only for GDPR; replicated for US/APAC with anonymization — see §6)
- **Interfaces:** REST (account CRUD), event publication (account-created, account-closed)
- **GDPR sensitivity:** HIGH — primary store of PII

#### Service 2: Quote Service
- **Owns:** stock symbols, current prices, volume, market cap
- **Data store:** Redis (primary hot tier, sub-millisecond reads) + TimescaleDB (historical time-series)
- **Interfaces:** REST + WebSocket/SSE for streaming, Kafka producer (quote-updated events)
- **GDPR sensitivity:** NONE — market data, not personal data
- **Scaling note:** This is the high-read-volume service; the primary scaling case for the migration

#### Service 3: Order Service
- **Owns:** buy/sell orders, order state machine (open → pending → completed/cancelled)
- **Data store:** PostgreSQL per region
- **Interfaces:** REST (order submission), Kafka consumer (quote-updated for market orders), Kafka producer (order-completed events)
- **GDPR sensitivity:** HIGH — order history is personal financial data

#### Service 4: Portfolio Service (aka Holding Service)
- **Owns:** holdings, unrealised P&L, portfolio summary
- **Data store:** PostgreSQL (derived/projectable — can be rebuilt from order events)
- **Interfaces:** REST (portfolio queries), Kafka consumer (order-completed events)
- **GDPR sensitivity:** HIGH

#### Service 5: Market Simulation Service
- **Owns:** synthetic price movement, volume simulation (benchmarking only — not a production trading concern)
- **Data store:** ephemeral (in-memory, Redis-backed)
- **Interfaces:** REST (start/stop/reset), Kafka producer (quote-update events)
- **Note:** In production migration, this is the *first* service to isolate since it is purely synthetic

#### Service 6: Settlement Adapter Service
- **Owns:** end-of-day batch export to COBOL settlement system, reconciliation status
- **Data store:** PostgreSQL (settlement records, reconciliation log)
- **Interfaces:** Internal Kubernetes-only REST API (not externally exposed), file system write for fixed-width batch files
- **See §7 for full treatment**

### Devil's Advocate: Service Boundary Challenges

**Challenge A — The Portfolio Service is a CQRS read model in disguise.** Portfolio data is fully derivable from the order history. If treated as an independent service with its own writable store, you create dual-write complexity. If treated as a read model, it simplifies to an event-sourced projection. Most migration plans treat it as a first-class service, which leads to subtle consistency bugs when the order service and portfolio service disagree about positions. *Decision required before implementation begins.*

**Challenge B — The Quote Service as the system's hottest path must not be the first service extracted.** Conventional wisdom says "start with the least-risky service." For DayTrader, the quote service looks simple (read-heavy, no personal data, stateless-ish), which is precisely why teams extract it first. But quote prices flow into order matching logic — the price at order creation time must match the price used for settlement. Extracting quotes before orders means you have distributed price-snapshot semantics without a defined consistency model from day one.

**Challenge C — Six services may become 20 under project pressure.** "Can we also split authenticated vs. anonymous quote reads?" "Should notifications be a separate service?" Without strict governance on the decomposition criteria, the initial clean design bloats. The anti-pattern of over-granular services is the #1 cause of distributed monoliths.

**Challenge D — Who owns the `KeySequenceDirect` primary key generator?** This is a global sequence table in the monolith. In microservices it must either be replaced with UUIDs (safe but requires schema migration) or become a shared infrastructure service (dangerous single point of failure). This detail is never addressed in high-level plans and always causes pain during implementation.

---

## 4. Data Strategy

### Proposed Approach: Database per Service + Event Sourcing + Saga

The canonical microservices data pattern:
1. Each service owns its own database schema/instance
2. Cross-service state changes coordinated via choreography-based Saga pattern
3. Eventual consistency accepted for read views (Portfolio, Market Summary)

### Buy Order Saga (The Critical Path)

```
Client → Order Service: POST /orders/buy
  → Order Service: Create order (OPEN), publish order-placed event
    → Account Service: Debit cash balance, publish cash-debited event
      → Quote Service: Record transaction volume, publish volume-updated event
        → Holding Service: Create/update holding, publish holding-updated event
          → Order Service: Mark order COMPLETED
```

**Compensating transactions (rollback path):**
- If `cash-debit` fails: Order Service receives `cash-debit-failed`, cancels order
- If `holding-update` fails: Account Service must credit cash back; Order Service cancels

**Challenge A — Saga complexity grows exponentially with step count.** A 5-step saga has 4 potential partial-failure states, each requiring a compensating transaction. Each compensating transaction can itself fail. Testing the full saga failure matrix (2^N paths for N steps) is *never* fully done in practice. The result is a trading system with undiscovered partial-failure modes that surface only under production load — precisely the faults that cause real financial losses.

**Challenge B — Temporal anomalies in financial data.** ACID transactions in the monolith enforce Serializability — two concurrent buy orders for the last 10 shares of AAPL cannot both succeed. Under eventual consistency with Saga choreography, both orders can be accepted (cash deducted from both accounts), and only later does the Holding Service detect the conflict. Compensating the second order means reversing a completed financial transaction — which may violate accounting invariants and regulatory requirements. **This is not a theoretical risk. Financial services regulators have specific requirements about transaction finality.**

**Recommendation:** Adopt the **Saga orchestration** pattern (with an explicit orchestrator service, not just choreography) for the Buy/Sell flows. Use the **Transactional Outbox** pattern to guarantee event publication atomicity. Implement **idempotency keys** at every Saga step. These are not optional optimizations — they are load-bearing requirements.

**Challenge C — The "database per service" rule creates the data access problem.** In the monolith, the `AccountDetailView` (account + holdings + recent orders) is a single JOIN. In microservices, this requires either:
- An API composition layer (latency: sequential calls or complex parallel orchestration)
- A materialized read model (CQRS) that is eventually consistent
- A data mesh / federated query layer

None of these is free. Plans that decompose data without defining the read-path composition strategy are incomplete.

### Schema Migration Strategy

The monolith uses a single shared database. The migration must extract tables without breaking the running monolith during the transition period.

**Proposed approach:** Strangler Fig at the data layer
1. Add event-publishing triggers/CDC to the monolith's existing tables
2. New microservices consume those events to populate their own stores
3. Monolith tables become the write-primary until each service is validated
4. Cutover: flip write authority to the microservice, monolith reads from its API

**Critical risk:** Step 1 — CDC on a live production database is invasive. Liberty's JPA will fight you; adding triggers requires schema modification and can cause subtle ORM behaviour changes (flush ordering, cache invalidation). **Never attempt this step without a full staging environment that mirrors production load.**

---

## 5. Real-Time Streaming Architecture

### Requirement: <100ms Latency for Quote Updates Within a Region, 3 Regional Data Centers

This is a hard engineering constraint, not a soft goal. It must be decomposed precisely.

### Proposed Architecture

```
Market Simulation / Feed Service (per region)
    ↓ (Kafka, local cluster)
Quote Service (local region replica)
    ↓ (WebSocket / SSE)
Client connections (traders, UI)
```

**Inter-region replication:**
```
US-East Kafka → [MirrorMaker 2 / Confluent Replicator] → EU-West Kafka
                                                        → APAC Kafka
```

**Latency budget breakdown (US-East intra-region):**
- Quote feed generation: ~5ms
- Kafka producer → broker: ~2ms
- Kafka consumer (Quote Service): ~3ms
- Quote Service processing + Redis write: ~5ms
- WebSocket push to client: ~10ms
- **Total: ~25ms** (well within 100ms budget)

**Inter-region latency (US-East → EU-West via dedicated fiber):**
- Typical transatlantic RTT: 80-120ms
- **The 100ms budget is violated for inter-region replication.**

**Challenge A — The 100ms SLA is ambiguous and probably unachievable as stated.** The constraint says "within a region," but for EU-West or APAC to have quote data within 100ms, the *origination event* must traverse the Atlantic or Pacific. Even with AWS Global Accelerator or dedicated fiber, US-East to EU-West is typically 80-90ms of raw network latency *before* any application processing. The plan must clarify: does the 100ms budget apply to intra-region client delivery from a local replica, or to end-to-end propagation from US-East origin? These are very different requirements with very different solutions.

**Challenge B — Kafka is not real-time by default.** Apache Kafka's default configurations (batch.size, linger.ms, consumer poll intervals) add latency in the 10-50ms range. Achieving consistent sub-100ms delivery requires careful tuning: `linger.ms=0`, reduced batch sizes, dedicated high-priority Kafka topics for market data, and consumer group lag monitoring. Most "real-time Kafka" architectures in practice have P99 latencies of 200-500ms under load. **Never present median latency as the SLA target.**

**Challenge C — WebSocket fan-out at scale is a hidden capacity problem.** If 10,000 concurrent traders are subscribed to AAPL quotes and a price update fires 5 times per second, that is 50,000 WebSocket pushes per second from a single Quote Service instance. This is achievable but requires careful capacity planning — a detail entirely absent from most migration plans.

**Proposed mitigation:** Use a dedicated WebSocket/SSE push service (separate from the Quote Service write path) backed by Redis Pub/Sub. This decouples the quote ingestion path from the client delivery path and allows each to scale independently.

**Challenge D — What happens to in-flight orders during a market data partition?** If APAC's Kafka replication lag spikes to 5 seconds, the APAC Order Service is executing trades against 5-second-old prices. Is this acceptable? What is the circuit-breaker policy? This is a business rule, not a technical question, and it must be answered by the business owners before the architecture is finalised.

---

## 6. GDPR & Data Sovereignty

### Requirement: EU User Data in EU Data Centers; Right to Erasure Across All Services

### Proposed Architecture

**Data residency enforcement:**
- Account Service deployed in EU-West with EU-only data shards
- Order Service EU shard contains EU user order history
- Portfolio Service EU shard contains EU user holdings
- **No EU PII replicates to US-East or APAC** (not even for analytics)

**User identification:** Every data record tagged with `data_region: EU | US | APAC` at creation time. Enforced via application logic (not only infrastructure).

**Right to Erasure Coordinator Service:**
1. Receives erasure request for user ID
2. Queries data inventory to identify all services holding data for that user
3. Issues parallel delete commands to: Account Service, Order Service, Portfolio Service, Settlement Adapter
4. Awaits confirmation from each
5. Records erasure completion in an audit log (note: the audit log itself must not contain erased PII)

### Devil's Advocate Challenges

**Challenge A — GDPR erasure and financial regulatory retention are directly in conflict.** MiFID II (EU financial regulation) requires financial firms to retain trading records for 5-7 years. GDPR Article 17(3)(b) explicitly carves out retention obligations in law. But this carve-out has limits: you may retain the *transaction* but may need to pseudonymize/anonymize the personal data within it. "Erasure" in the GDPR sense for financial data means *pseudonymization*, not deletion. Most migration plans implement deletion and discover the regulatory conflict after the compliance team reviews the design. **This must be resolved with legal counsel before a single line of code is written.**

**Challenge B — Backup systems are the invisible erasure failure.** Kafka topic retention, PostgreSQL WAL archives, S3 snapshots, and Kubernetes persistent volume snapshots all contain user PII. GDPR erasure from the live database does not satisfy the regulation if PII remains in backups. The options are:
- Encrypt all backups with per-user keys and destroy the key on erasure (crypto-shredding)
- Point-in-time restore + re-anonymize backups after erasure (operationally expensive)
- Accept that backups are restored in a controlled data-access-only environment and document this in your GDPR record of processing activities

**Crypto-shredding is the standard answer,** but it adds key management complexity to every write path and every restore operation. Plans that say "we'll handle erasure in backups later" are creating a compliance liability.

**Challenge C — The Settlement Adapter exports to COBOL in fixed-width files.** These files are written to a shared filesystem. Are they covered by the GDPR erasure coordinator? If a file has been transmitted to the settlement system, erasure from DayTrader's systems does not erase it from the COBOL system. You now have a cross-system GDPR obligation that extends beyond your architectural boundary. **This is a legal and operational risk, not just a technical one.**

**Challenge D — "EU data must reside in EU data centers" conflicts with the zero-downtime requirement.** During the migration transition period, the monolith runs in a single deployment unit. If the monolith's database is in US-East, all EU user data is currently in violation. The migration plan must include a Day 0 data residency remediation step — migrate EU user data to an EU database *before* any service decomposition begins. This is often the most expensive and risky step in the entire project and is frequently underestimated.

**Challenge E — The regional data architecture creates authorization complexity.** When an EU user submits an order, the Order Service must route the request to the EU shard. But the Quote Service has no regional sharding (market data is global). The API Gateway must enforce region-based routing for user-data calls, and every service must reject cross-region data access attempts. Implementing this correctly requires a zero-trust authorization model in the service mesh — not just network-level routing.

---

## 7. COBOL Settlement Adapter

### System Context

The COBOL settlement system processes end-of-day trade settlement via fixed-width file exchange on a batch schedule. The adapter must:
1. Aggregate completed orders from the Order Service at end-of-day
2. Generate fixed-width settlement files in the COBOL-expected format
3. Stage files for the settlement system's scheduled file pickup
4. Receive settlement confirmation files (if any) and update order records

### Proposed Architecture

```
Settlement Adapter Service
  ↑ Kafka consumer: order-completed events
  → PostgreSQL: settlement staging database
  ↑ Cron trigger (configurable EOD schedule)
  → Fixed-width file generator (Apache Camel / custom parser)
  → Shared filesystem mount (NFS/SFTP to settlement system)
  → Optional: polling for confirmation files
```

**Technology choices:**
- Apache Camel for file-routing and format transformation
- Custom COBOL record parser (EBCDIC → UTF-8 field mapping)
- Exactly-once Kafka consumption via consumer group + idempotency keys

### Devil's Advocate Challenges

**Challenge A — You do not actually know the COBOL file format.** Fixed-width COBOL files have copybooks that define field positions, lengths, types (COMP-3 packed decimal, EBCDIC strings), and padding rules. These copybooks are often undocumented, inconsistently maintained, and known only to one or two aging developers. Before designing any adapter, the project must obtain and reverse-engineer the actual copybook definitions. **This discovery exercise typically takes 2-4 weeks and always surfaces surprises.** Plans that assume "we'll just implement the file format" are skipping the hardest part.

**Challenge B — The batch schedule creates a distributed coordination problem.** The COBOL system runs its batch at, say, 22:00 UTC. The Settlement Adapter must have generated the file by 21:50. But the Order Service in APAC may be in a different timezone with orders still settling. End-of-day is not a single moment across regions — it is a rolling window. Does settlement close on US-East time only? Do APAC orders settle the following day? This business rule drives the technical design but is almost never specified in migration plans.

**Challenge C — "Exactly-once" delivery is harder than it sounds.** The settlement system has no idempotency mechanism. If a file is delivered twice (due to network retry, pod restart during file write, etc.), the COBOL system will attempt to double-settle trades. This is a financial error with real consequences. The Adapter must implement:
- Exactly-once file generation (transactional file write with rename + lock)
- Delivery acknowledgment tracking
- Idempotent retry with hash-based deduplication
- Reconciliation: compare settlement confirmations against expected orders

**Challenge D — The COBOL system is outside your operational boundary.** During the zero-downtime migration, the monolith is also generating settlement data. You now potentially have *two* systems (the monolith + the Settlement Adapter) writing settlement files for the same orders during the transition period. This double-counting risk is not hypothetical — it is a near-certainty without explicit cut-over coordination for the settlement path.

**Challenge E — This is your business continuity single point of failure.** Settlement failure has direct regulatory and financial consequences. The adapter should be designed with a manual override mode: if the Kubernetes settlement pod fails at 21:45, there must be a documented manual procedure to generate the settlement file from a SQL query. **Every settlement-adjacent system needs a break-glass runbook. Most migration plans omit this entirely.**

---

## 8. Zero-Downtime Migration Strategy

### Strangler Fig Implementation

The strangler fig pattern for DayTrader 7:

**Phase 0: Foundation (months 1-2)**
- Deploy API Gateway (Nginx Ingress / Istio VirtualService) in front of the monolith
- All traffic flows through the gateway; monolith behaviour unchanged
- Establish full observability stack (Prometheus, Grafana, Jaeger, structured logging)
- Implement CDC on monolith database (Debezium → Kafka)
- Establish feature flag infrastructure (LaunchDarkly or Unleash)

**Phase 1: Extract Market Simulation Service (months 3-4)**
- Lowest risk: synthetic, not user-facing in production
- Validates the extraction pattern without financial risk
- Gateway routes `/api/config` and `/api/marketSummary` to new service
- Run in shadow mode for 2 weeks before cutting over

**Phase 2: Extract Quote Service (months 5-7)**
- High-confidence extraction: read-heavy, no financial data
- Quote data populated via CDC from monolith's `QUOTEEJB` table initially
- Write path remains on monolith until Phase 4
- Validate <100ms latency SLA in staging

**Phase 3: Extract Account Service (months 8-11)**
- Highest GDPR sensitivity; requires EU data migration first
- Implement Deletion Coordinator before go-live
- Feature-flag rollout: 1% → 10% → 50% → 100%
- Session management must be externalized (Redis session store) before extraction

**Phase 4: Extract Order Service (months 12-16)**
- Most complex: Saga pattern, distributed transaction semantics
- Requires Quote Service (Phase 2) and Account Service (Phase 3) to be production-stable
- Cannot be rushed; this is the critical path of the entire migration
- Double-write mode: orders written to both monolith and new service, compared by shadow comparator
- Financial reconciliation required: monolith totals must match microservices totals daily

**Phase 5: Extract Portfolio/Holding Service (months 17-20)**
- Extract as CQRS read model built from Order Service events
- The monolith's holding data is now a projection, not the source of truth
- Decommission monolith after full reconciliation (30-day observation period)

### Devil's Advocate Challenges

**Challenge A — The strangler fig doubles your operational complexity for 18+ months.** During the transition period, you are running and maintaining both the monolith and the microservices. Every production incident now requires debugging across two systems. Your operations team needs to understand both. New engineers hired during the transition face a confusing hybrid. This is a real and sustained cost, not a temporary inconvenience.

**Challenge B — Feature flags create a combinatorial testing problem.** If you use feature flags to roll out each service, you have 2^N possible system configurations (monolith vs. microservice for each of N services). You cannot test all combinations. In practice, teams test the all-monolith and all-microservices configurations and hope the intermediate states are well-behaved. They rarely are completely.

**Challenge C — The "shadow comparator" for orders is deceptively hard.** Comparing monolith order results against microservices order results in real-time requires:
- Matching every request to both systems
- Comparing responses with tolerance for timing differences (prices change between calls)
- Handling edge cases: orders that complete on the monolith but timeout on the microservice
- Alerting without alert fatigue

Netflix's Diffy tool and similar frameworks exist but require significant calibration effort. Plans that say "we'll run shadow mode" without specifying the comparator infrastructure are skipping the hardest part of validation.

**Challenge D — Database migration lag is the silent failure mode.** During Phase 4, when the Order Service takes write authority, the monolith must immediately stop writing orders. If any Liberty EJB retries a timed-out order write *after* the cutover, you get phantom orders in the monolith database that are not reflected in the Order Service. The cutover must be instantaneous, which contradicts the "incremental" promise of the strangler fig. **There is no safe gradual cutover for a write-heavy transactional service without distributed locking or dual-write reconciliation.**

---

## 9. Kubernetes & Istio Platform

### Service Mesh Requirements

Every service must have:
- Liveness/readiness/startup probes
- Circuit breaker (Istio DestinationRule with outlier detection)
- Distributed tracing (OpenTelemetry → Jaeger)
- mTLS between all services (Istio PeerAuthentication)
- Resource limits and requests (required for Kubernetes scheduling reliability)

### Devil's Advocate Challenges

**Challenge A — Istio is operationally expensive.** Istio's Envoy sidecar adds 5-15ms of latency to every service-to-service call and consumes approximately 50-100MB of memory per pod. For a 20-service system with 3 replicas each, that is 60 Envoy sidecars, adding ~3-6GB of RAM overhead and non-trivial CPU. The operational complexity of debugging Istio configuration errors (mTLS handshake failures, VirtualService routing bugs, incorrect DestinationRule policies) requires dedicated expertise. **Istio has a known steep learning curve; teams that have not operated it before should budget 3-6 months of platform engineering before it is production-ready.**

**Challenge B — Circuit breakers do not prevent cascading failures in a Saga.** Istio's circuit breaker opens when a service is *failing*. But in the Buy Order Saga, if the Account Service is *slow* (not failing), the circuit breaker stays closed, the Order Service waits, and order submission latency spikes. True financial-grade resilience requires timeout-based Saga cancellation and idempotent retry with backoff — this is application-level logic, not infrastructure-level logic. Istio circuit breakers are necessary but insufficient.

**Challenge C — Distributed tracing instrumentation is not automatic.** OpenTelemetry traces require the application to propagate trace context (W3C TraceContext headers) across all service calls. For Java EE / Liberty services, this requires instrumentation of every JAX-RS client call, every Kafka message producer/consumer, and every JDBC connection. It is non-trivial retrofit work. Plans that say "we'll add OTel tracing" without estimating the instrumentation effort are underestimating this work.

**Challenge D — Health checks for stateful services are frequently wrong.** A Quote Service pod may be alive (liveness probe passes) but serving stale data because its Kafka consumer is lagging. A Portfolio Service may be ready (readiness probe passes) but showing incorrect positions because it missed an order-completed event. **Standard HTTP health checks do not capture consumer lag, event replay completeness, or Saga state consistency.** These require custom health indicators that most plans do not specify.

**Challenge E — Kubernetes cluster multi-tenancy across regions.** The plan requires US-East, EU-West, and APAC Kubernetes clusters. This means:
- 3 Istio control planes to manage
- 3 certificate authorities for mTLS (or a federated trust model)
- Cross-cluster service discovery for the Quote Service (which is global)
- GitOps pipelines that manage 3 cluster targets consistently
- Disaster recovery: if EU-West cluster fails, what is the RTO for EU users?

Multi-cluster Kubernetes is a solved problem, but it is a substantial platform engineering investment. Plans that mention "3 regional data centers" as a constraint without addressing multi-cluster operational complexity are glossing over months of platform work.

---

## 10. Risk Register

### Risk Classification

| ID | Risk | Likelihood | Impact | Owner |
|---|---|---|---|---|
| R1 | Order Saga partial failure leads to inconsistent financial state (cash debited, holding not created) | MEDIUM | CRITICAL | Order Service Team |
| R2 | GDPR data residency violation during transition period (EU data in US-East monolith) | HIGH | HIGH (regulatory fine) | Data Governance Team |
| R3 | COBOL file format undocumented; reverse engineering takes longer than planned | HIGH | HIGH | Settlement Adapter Team |
| R4 | 100ms quote latency SLA violated in cross-region scenarios | HIGH | MEDIUM | Platform Team |
| R5 | Distributed monolith emerges: services extracted but sharing logic via synchronous call chains | MEDIUM | HIGH | Architecture Review Board |
| R6 | Kafka consumer lag during market simulation creates stale-price orders | MEDIUM | HIGH | Order Service Team |
| R7 | Istio mTLS misconfiguration silently rejects service-to-service calls during rollout | MEDIUM | HIGH | Platform Team |
| R8 | Settlement double-processing during monolith/microservice parallel run | MEDIUM | CRITICAL | Settlement Adapter Team |
| R9 | GDPR erasure leaves copies in Kafka topic compaction logs or WAL archives | HIGH | HIGH | Data Governance Team |
| R10 | Team organizational structure does not match service boundaries (Conway's Law) | HIGH | MEDIUM | Engineering Leadership |
| R11 | PostgreSQL cross-service foreign keys accidentally preserved (shared DB not fully decomposed) | MEDIUM | HIGH | Data Architecture Team |
| R12 | Modular monolith intermediate state never advanced to full microservices (sunk cost stagnation) | LOW | HIGH | Program Management |

### R10 Elaborated — Conway's Law is the Real Architecture

Conway's Law states that the architecture of a system mirrors the communication structure of the organization that built it. If the development team is structured around the monolith (one full-stack team, shared ownership), extracting services will produce services with the same coupling as the monolith — a distributed monolith.

**The service boundaries in §3 will only hold if there are separate teams owning each service**, with explicit API contracts and no direct database sharing. If the same 5-person team owns all 6 services, they will share database tables "just this once" to meet a deadline, and the decomposition will silently decay.

**This is the most commonly ignored risk in microservices migration plans. Architecture cannot outpace organizational change.**

---

## 11. Implementation Sequencing

### Revised Phasing with Devil's Advocate Gates

```
PHASE 0 — Platform Foundation (Months 1-2)
  ✓ Kubernetes clusters deployed (US-East, EU-West, APAC)
  ✓ Istio installed, mTLS mesh-wide
  ✓ Observability stack operational
  ✓ API Gateway in place (no routing changes yet)
  ✓ Debezium CDC capturing monolith events
  ✓ GDPR data audit: locate all EU PII in current monolith database

  GATE 0: Does EU PII currently reside outside EU? If YES, execute emergency
           data residency migration BEFORE any service extraction. This is not
           optional and is legally required regardless of migration schedule.

PHASE 1 — Market Simulation Extraction (Months 3-4)
  ✓ Market Simulation Service deployed and traffic-shadowed
  ✓ Feature flag rollout to 100%
  ✓ Monolith market simulation disabled

  GATE 1: Latency benchmarks vs. monolith within 10%? Load test at 2x peak.
           If latency regression > 10%, diagnose Istio sidecar overhead first.

PHASE 2 — Quote Service Extraction (Months 5-8)
  ✓ Quote Service deployed with Redis hot tier
  ✓ CDC-driven initial data sync from monolith
  ✓ WebSocket streaming implemented and tested at scale (10k connections)
  ✓ Inter-region Kafka MirrorMaker2 operational
  ✓ <100ms P99 latency validated in load test (intra-region only)

  GATE 2: Latency SLA validated. Cache invalidation correctness confirmed.
           Stale-price scenario tested. Cross-region lag documented with business
           sign-off on acceptable lag policy.

PHASE 3 — Account Service Extraction (Months 9-13)
  PREREQUISITE: GDPR data residency compliance confirmed (Gate 0).
  ✓ Account Service EU shard deployed to EU-West cluster
  ✓ Deletion Coordinator Service operational
  ✓ Erasure test completed across all PII stores (including backups)
  ✓ Auth service externalized (OAuth2/JWT, not EJB session beans)
  ✓ Feature flag rollout: 1% → 10% → 50% → 100% over 4 weeks

  GATE 3: GDPR DPA (Data Protection Authority) consultation complete.
           Erasure end-to-end test passing (live DB + backup crypto-shredding).
           Auth regression test: 0 unauthorized access incidents in 2-week staging run.

PHASE 4 — Order Service Extraction (Months 14-20)
  PREREQUISITE: Phases 2 and 3 stable for ≥ 60 days.
  ✓ Saga orchestrator service deployed
  ✓ Transactional Outbox pattern implemented
  ✓ Idempotency keys on all Saga steps
  ✓ Double-write shadow mode with reconciliation comparator
  ✓ Financial daily reconciliation: monolith totals = microservices totals
  ✓ Settlement Adapter COBOL file format reverse-engineered and tested
  ✓ Settlement double-processing prevention: exclusive file lock + cutover flag

  GATE 4: 30 consecutive days of reconciliation with zero discrepancy.
           Load test: 10,000 concurrent orders without Saga partial failure.
           COBOL settlement file accepted by staging settlement system for 10 EOD cycles.
           Regulatory compliance sign-off on transaction finality semantics.

PHASE 5 — Portfolio Service Extraction & Monolith Decommission (Months 21-24)
  ✓ Portfolio Service deployed as CQRS read model from Order events
  ✓ Event replay from order history validates portfolio accuracy
  ✓ Monolith in read-only mode for 30-day observation
  ✓ Monolith decommissioned

  GATE 5: All reconciliation checks passing. Zero regression in quote, account,
           order, portfolio services. Legacy database decommission sign-off.
```

### What the Timeline is Really Telling You

The above sequencing yields a **24-month migration**. This is not pessimism; this is what careful migrations of financially-sensitive systems actually take. Plans that promise 12-month microservices migrations of transactional monoliths are either:
1. Excluding the non-functional constraints (GDPR, COBOL, real-time streaming)
2. Hiding complexity in post-migration "clean-up" tasks
3. Going to produce a distributed monolith and declare victory

Organizations that rush this schedule typically reach Phase 4 (Order Service) with technical debt in Phases 1-3 that makes Phase 4 impossible to complete safely. The result is a permanent hybrid — half monolith, half microservices — which is the worst outcome: all the operational complexity of microservices with none of the isolation benefits.

---

## 12. Devil's Verdict: What Most Likely Kills This Project

After interrogating every major assumption, the following failure modes are ranked by likelihood and impact:

### Failure Mode #1: The Distributed Monolith Trap (Very Likely)

The team extracts 6 services but the Order Service still makes synchronous REST calls to the Quote Service and Account Service for every order. Latency doubles. Any downstream failure causes order submission failure. You have a distributed monolith with 6 failure points instead of 1. This happens because the Java EE patterns (synchronous service calls, shared entity models) are deeply ingrained in the codebase and developers replicate them in the new services.

**Prevention:** Enforce event-driven communication for all cross-service state changes at the architectural review level. No synchronous REST call should be permitted that can be replaced by event consumption.

### Failure Mode #2: GDPR Technical Debt Accumulates Until a Fine Forces Action (Likely)

The team prioritizes service extraction over data compliance. EU data ends up in US-East because "we'll fix that in Phase 3." A GDPR audit or user complaint triggers regulatory scrutiny before Phase 3 is complete. The resulting emergency remediation is rushed and introduces data integrity bugs.

**Prevention:** Gate 0 is non-negotiable. Data residency compliance must precede all service extraction.

### Failure Mode #3: The COBOL File Format is More Complex Than Anyone Knows (Likely)

The settlement system's copybook has undocumented fields, vendor-specific COMP-3 packed decimal encoding, and an end-of-file control record that the project discovers only when the first test file is rejected. The reverse-engineering effort expands to 8 weeks, blocking the Settlement Adapter and therefore Phase 4 (which depends on orders being settled correctly).

**Prevention:** Begin COBOL reverse engineering in Phase 0 in parallel with platform work. Treat it as a discovery project with its own timeline, not an implementation task.

### Failure Mode #4: Financial Reconciliation Reveals Saga Inconsistencies That Cannot Be Traced (Possible but High Impact)

After 60 days of Phase 4 double-write, the reconciliation check finds a 0.3% discrepancy in settled amounts. Nobody can determine whether the discrepancy is in the monolith, the Order Service, the Saga compensating transactions, or the reconciliation query itself. The monolith cannot be decommissioned until the discrepancy is resolved. The project stalls indefinitely.

**Prevention:** Implement reconciliation from day 1 of Phase 4 shadow mode. Do not accept "we'll reconcile at the end" — reconcile daily, alert on discrepancies > 0, and investigate immediately.

### Failure Mode #5: Organizational Structure Does Not Change (Insidious)

The engineering team is not reorganized to match the service boundaries. The original Java EE team owns all services. Under deadline pressure in Phase 4, they add a database join between the Order Service and Account Service databases because it is "simpler." The architectural boundary is silently violated. Without automated enforcement (e.g., ArchUnit tests, network policy denying cross-database access), this becomes invisible until a cascading failure exposes the coupling.

**Prevention:** Enforce database isolation at the network layer from day 1. No service should have network reachability to another service's database. Kubernetes NetworkPolicy + service mesh AuthorizationPolicy together.

---

### Summary: The Minimum Viable Migration

If the project must deliver value incrementally and risk must be managed, the honest minimum viable migration is:

1. **Extract Quote Service** — delivers independent scaling of the hottest read path
2. **Implement GDPR data residency** — satisfies the regulatory constraint without full decomposition
3. **Build Settlement Adapter as an Adapter (not Strangler)** — wrapper, not extraction; avoids order transaction complexity
4. **Call it a Modular Monolith + Hybrid at Month 12** — and evaluate whether full decomposition is worth the remaining 12 months

This is not failure. This is engineering pragmatism. The strangler fig does not have to strangle the entire monolith. Sometimes a well-structured hybrid is the right long-term architecture.

---

## Sources & References

- [Monolith to Microservices: Migration Guide for CTOs — ideas2it](https://www.ideas2it.com/blogs/monolithic-to-microservices)
- [Strangler Fig Pattern — microservices.io](https://microservices.io/patterns/refactoring/strangler-application.html)
- [How to break a Monolith into Microservices — Martin Fowler](https://martinfowler.com/articles/break-monolith-into-microservices.html)
- [Microservices Antipattern: The Distributed Monolith — Medium](https://mehmetozkaya.medium.com/microservices-antipattern-the-distributed-monolith-%EF%B8%8F-46d12281b3c2)
- [Saga Pattern — microservices.io](https://microservices.io/patterns/data/saga.html)
- [GDPR-Ready Microservices Framework — DZone](https://dzone.com/articles/gdpr-ready-microservices-framework)
- [Art. 17 GDPR Right to Erasure — gdpr-info.eu](https://gdpr-info.eu/art-17-gdpr/)
- [GDPR Right to Erasure Enforcement Priority 2025 — CompliancePoint](https://www.compliancepoint.com/privacy/gdpr-right-to-erasure-an-enforcement-priority-in-2025/)
- [Architecting for Compliance: GDPR, CCPA, and Data Sovereignty — DevelopersVoice](https://developersvoice.com/blog/secure-coding/architecting-for-compliance/)
- [From Mainframe to Microservice: Modernizing COBOL Data Processing — BSC Analytics](https://bscanalytics.com/insights/from-mainframe-to-microservice-modernizing-cobol-data-processing)
- [Apache Kafka Is NOT Real Real-Time Data Streaming — Kai Waehner](https://www.kai-waehner.de/blog/2022/11/29/apache-kafka-is-not-real-real-time-data-streaming/)
- [How the NYSE built its real-time market data platform — AWS](https://aws.amazon.com/blogs/industries/how-the-new-york-stock-exchange-built-its-real-time-market-data-platform-on-aws/)
- [Resilient Java Microservices with Istio — IBM GitHub](https://github.com/IBM/resilient-java-microservices-with-istio)
- [Extracting microservices from monolithic systems using deep reinforcement learning — Springer](https://link.springer.com/article/10.1007/s10664-024-10547-4)
- [5 big microservices pitfalls to avoid during migration — TechTarget](https://www.techtarget.com/searchapparchitecture/tip/5-big-microservices-pitfalls-to-avoid-during-migration)
- [Microservices Migration in Industry: Intentions, Strategies, and Challenges — arXiv](https://arxiv.org/pdf/1906.04702)
