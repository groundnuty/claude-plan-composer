# Plan

> **Review posture**: This document acts as devil's advocate throughout. Every section challenges its own recommendations, surfaces hidden risks, and flags the weakest assumptions. The goal is not to paralyse decision-making but to prevent the team from sleepwalking into predictable failure modes.

---

## Table of Contents

1. [Executive Summary & Core Thesis Challenge](#1-executive-summary--core-thesis-challenge)
2. [Current Architecture Analysis](#2-current-architecture-analysis)
3. [Proposed Service Decomposition](#3-proposed-service-decomposition)
4. [Critical Challenges to the Decomposition](#4-critical-challenges-to-the-decomposition)
5. [Data Strategy](#5-data-strategy)
6. [GDPR Compliance Strategy](#6-gdpr-compliance-strategy)
7. [Real-Time Streaming Architecture](#7-real-time-streaming-architecture)
8. [COBOL Settlement Adapter](#8-cobol-settlement-adapter)
9. [Zero-Downtime Migration (Strangler Fig)](#9-zero-downtime-migration-strangler-fig)
10. [Kubernetes + Istio Target Platform](#10-kubernetes--istio-target-platform)
11. [Implementation Sequencing](#11-implementation-sequencing)
12. [Risk Register](#12-risk-register)
13. [The Alternative Nobody Wants to Hear](#13-the-alternative-nobody-wants-to-hear)
14. [Decision Checklist Before Proceeding](#14-decision-checklist-before-proceeding)

---

## 1. Executive Summary & Core Thesis Challenge

### The Plan (High Level)

Decompose DayTrader 7 into six independently deployable microservices using the strangler fig pattern. Run both the monolith and emerging services behind an API gateway during the transition. Migrate data incrementally, enforce GDPR data residency via regional Kubernetes clusters, add a COBOL adapter for end-of-day settlement, and operate the whole platform on Kubernetes with Istio.

### Devil's Advocate: Is Any of This Actually Justified?

**Challenge 1 — DayTrader is a benchmark application.** Its purpose is to generate predictable, measurable load to compare application server performance — not to run a real trading platform. The "business domains" listed (account management, portfolio, quotes, orders) are deliberately intertwined in `TradeService` to stress a *single* app server. Decomposing it may eliminate the very coupling patterns that make it a useful performance reference. The question the team must answer first: **is this a real system or a benchmark? The migration plan is entirely different for each.**

**Challenge 2 — The stated goals may not require microservices.** Each goal can be achieved another way:
- Independent scaling → vertical scaling or read replicas are cheaper.
- Fault isolation → bulkheads and circuit breakers inside a modular monolith.
- Independent deployment cycles → trunk-based development with feature flags.
- Multi-region streaming → a CDN-backed quote cache is orders of magnitude simpler.

The plan never proves that microservices are *necessary*, only that they are *fashionable*. That is confirmation bias.

**Challenge 3 — 45% of microservices migrations partially or fully fail.** The most common outcome is a "distributed monolith" — all the operational complexity of distributed systems with none of the deployment independence. DayTrader's `TradeService` god interface (27 classes, 493 methods) is exactly the kind of structure that produces this anti-pattern when decomposed without discipline.

---

## 2. Current Architecture Analysis

### What We Know

| Module | Role | Lines of Code | Key Risk |
|---|---|---|---|
| `daytrader-ee7-ejb` | Business logic, EJBs, entity beans | ~6,550 | God service: `TradeService` → `TradeDirect` / `TradeSLSBRemote` / `TradeSLSBLocal` |
| `daytrader-ee7-web` | Servlets, JSPs, REST endpoints | Unknown | Presentation tightly coupled to EJB calls |
| `daytrader-ee7-wlpcfg` | Liberty server config | Config only | Version-locked to Liberty; not portable |
| `daytrader-ee7` | Parent Maven build | Build only | Single deployment unit assumption baked into build |
| `sample.daytrader7` | Root project | Wrapper | None beyond build orchestration |

### Hidden Coupling That the Plan Glosses Over

1. **Single database with shared tables.** EJBs write directly to `ACCOUNT`, `ACCOUNTPROFILE`, `HOLDING`, `ORDEREJB`, `QUOTEEJB`. Every proposed service boundary crosses this schema. Database decomposition — not service decomposition — is the hardest and most dangerous part of this migration. The plan cannot ignore it.

2. **JTA transactions span multiple operations.** A buy-order involves a quote lookup, account debit, holding insert, and order record — all inside one XA transaction managed by Liberty. When these operations span two services across a network, you lose ACID guarantees and must implement Saga choreography or orchestration. This is a fundamental correctness risk in a financial system.

3. **EJB remote calls are synchronous and latency-sensitive.** Replacing them with HTTP/REST or even gRPC introduces network latency, retry semantics, and partial failure modes that did not exist before.

4. **The JSP layer calls EJBs directly via JNDI.** Extracting backend services without also migrating the frontend creates a hybrid that is harder to maintain than either the original monolith or a clean microservices system.

---

## 3. Proposed Service Decomposition

### Proposed Services

Based on domain analysis of DayTrader's `TradeService` operations:

```
┌─────────────────────────────────────────────────────────┐
│                    API Gateway (Kong / Istio)            │
└───────────┬───────────┬───────────┬───────────┬─────────┘
            │           │           │           │
    ┌───────▼───┐ ┌─────▼─────┐ ┌──▼──────┐ ┌─▼──────────┐
    │ Account   │ │  Quote    │ │  Order  │ │ Portfolio  │
    │ Service   │ │  Service  │ │ Service │ │ Service    │
    └───────────┘ └─────┬─────┘ └──┬──────┘ └────────────┘
                        │          │
              ┌──────────▼──┐ ┌────▼────────────┐
              │  Market Data │ │ Settlement      │
              │  Streaming  │ │ Adapter Service │
              └─────────────┘ └─────────────────┘
```

#### Service 1: Account Service
- **Owns**: user registration, login, profile management, authentication tokens
- **Data**: `ACCOUNT`, `ACCOUNTPROFILE` tables → migrated to own PostgreSQL schema
- **GDPR scope**: highest — stores PII; EU users must reside in EU-West cluster only
- **API**: REST/gRPC, synchronous
- **Critical dependency**: Every other service must call Account Service to validate sessions

#### Service 2: Quote Service
- **Owns**: stock symbol lookup, real-time price data, price history
- **Data**: `QUOTEEJB` table → migrated to own store; hot path uses Redis cache
- **Multi-region**: quote data must be replicated to US-East, EU-West, APAC within 100ms
- **API**: REST for point queries; WebSocket / SSE for streaming subscriptions
- **Read-heavy**: highest throughput service; primary scaling target

#### Service 3: Order Service
- **Owns**: buy/sell order lifecycle, order state machine (open → partially filled → closed)
- **Data**: `ORDEREJB` table → own PostgreSQL schema with event sourcing
- **Transactional boundary**: order creation must be atomic with portfolio debit; requires Saga
- **API**: REST for order creation; event-driven for status updates (Kafka)
- **COBOL integration**: completed orders must flow to settlement adapter at EOD

#### Service 4: Portfolio Service
- **Owns**: holding management, P&L calculation, position aggregation
- **Data**: `HOLDING` table → own schema
- **GDPR scope**: high — financial history qualifies as personal data under GDPR
- **Consistency challenge**: must stay consistent with Order Service without shared transactions

#### Service 5: Market Data Streaming Service
- **Owns**: real-time price feed ingestion, fan-out to regional clusters
- **Tech**: Kafka (internal) → Kafka MirrorMaker 2 or Confluent Replication for cross-region
- **SLA**: <100ms within region; this is the constraint most likely to be violated

#### Service 6: Settlement Adapter Service
- **Owns**: EOD batch file generation in COBOL fixed-width format, file transfer to settlement system, reconciliation
- **Tech**: scheduled Kubernetes CronJob; not a long-running service
- **Risk**: highest operational risk; settlement failures have real financial consequences

---

## 4. Critical Challenges to the Decomposition

### 4.1 The Distributed Monolith Trap

The decomposition above looks clean on a whiteboard. In practice:

- **Account Service becomes a synchronous chokepoint.** Every API call to Quote, Order, or Portfolio must validate the session token. If Account Service degrades, everything degrades. You have not eliminated a single point of failure; you have moved it from the database to Account Service.

- **Order → Portfolio consistency is unsolvable without accepting eventual consistency.** If Order Service writes an order and Portfolio Service updates holdings asynchronously via Kafka, there is a window where the user's portfolio shows stale data. For a trading system, this is not a UX inconvenience — it is a correctness bug. The plan must be explicit: **we are choosing eventual consistency here, with all its implications for financial reporting.**

- **Who owns the Saga?** A buy order flows: validate account → check quote → debit account → insert holding → insert order → publish event. If any step fails after account debit, the compensating transaction must credit the account back. This logic must live somewhere. Saga orchestration in Order Service creates tight coupling; Saga choreography via events creates debugging nightmares. Neither is free.

### 4.2 The God Service Problem

`TradeService` with 493 methods is not decomposable along clean domain lines. Research on DayTrader decomposition tools consistently produces "god clusters" containing 72 of 109 classes because the code is written package-by-layer, not package-by-feature. **Automated decomposition tools (vFunction, Mono2Micro, etc.) will produce misleading service boundaries here.** Manual analysis is required, and it will be expensive.

### 4.3 The JSP/Servlet Frontend

The `daytrader-ee7-web` module contains JSPs that call EJBs via JNDI lookup. The strangler fig proxy cannot transparently route JSP-rendered pages. Either:
- The frontend must be rewritten (significant scope increase), or
- The strangler facade must forward entire page requests to the monolith until the frontend is replaced.

The plan currently does not address the web tier decomposition at all. This is a major omission.

### 4.4 Liberty-Specific Features

DayTrader uses Liberty-specific health monitoring endpoints and WebSocket support. The Kubernetes target platform will require replacing these with standard health probes and a separate WebSocket gateway. This is not a trivial port.

---

## 5. Data Strategy

### Phase 1: Schema Separation (Strangler Phase — Months 1–6)

**Goal**: Introduce logical schema boundaries within the shared database without moving data.

```sql
-- Before: single schema, shared by all modules
-- After: introduce service-owned schemas but keep same DB instance

CREATE SCHEMA account_svc;
CREATE SCHEMA quote_svc;
CREATE SCHEMA order_svc;
CREATE SCHEMA portfolio_svc;

-- Views for cross-schema reads during transition
CREATE VIEW account_svc.order_summary AS
  SELECT o.order_id, o.account_id, o.order_type, o.order_status
  FROM order_svc.orders o;
```

**Risk**: The monolith still writes to the original tables. Any schema rename breaks it. Cross-schema views create invisible dependencies that block later physical separation.

**Alternative devil's advocate view**: The "two writers" problem — both the monolith and the new services writing to the same tables — is the most common cause of data corruption during migrations. The plan must define a strict write ownership protocol before any service goes to production.

### Phase 2: Physical Database Separation (Months 6–18)

Migrate each service to its own database instance. Use the following pattern:

1. **Dual write**: New service writes to both old shared DB and new service DB (for a defined validation window).
2. **Read cutover**: New service reads from new DB; monolith still reads from old DB via sync job.
3. **Write cutover**: Monolith stops writing to the tables being migrated.
4. **Old table drop**: Only after 30 days of verified correct operation.

**Critical weakness**: Dual write adds latency to every write path and introduces the possibility of split-brain if one write succeeds and the other fails. For financial data, split-brain is not recoverable without manual reconciliation.

### Phase 3: Event Sourcing for Orders (Months 12–24)

Migrate `ORDEREJB` to an event-sourced model (Kafka + event store). This enables:
- Audit trail (regulatory requirement for trading systems)
- CQRS for portfolio projections
- Replay capability for COBOL settlement reconciliation

**Honest assessment**: Event sourcing is operationally complex. It solves some problems and creates others (event schema evolution, projection rebuild times, debugging difficulty). The team should only adopt this if they have prior event sourcing experience.

---

## 6. GDPR Compliance Strategy

### The Legal Landscape

GDPR Article 17 (right to erasure) and Article 44 (data transfer restrictions) impose hard constraints on the architecture, not soft preferences. The European Data Protection Board's 2026 coordinated enforcement identified backup systems and distributed architectures as the primary compliance failure points.

### Data Residency Design

```
US-East Cluster                EU-West Cluster              APAC Cluster
─────────────────              ────────────────             ────────────
- Non-EU accounts              - EU accounts ONLY           - APAC accounts
- US order history             - EU order history           - APAC order history
- Quote cache (replica)        - Quote cache (replica)      - Quote cache (replica)
- Market streaming consumer    - Market streaming consumer  - Market streaming consumer
- NO EU PII                    - GDPR DPA = Lead Authority  - Limited PII (local law)
```

**Critical failure mode**: The plan assumes you can tag every user record as "EU" or "non-EU" at account creation. What happens when:
- A US user moves to Germany?
- A corporate account has employees in multiple regions?
- An API integration does not pass region metadata?

The account service must implement a **data residency determination policy** that is legally reviewed, not just technically implemented.

### Right to Erasure Implementation

The right to erasure must cascade across:

| System | Erasure mechanism | Gap |
|---|---|---|
| Account Service DB | Hard delete or pseudonymisation | Backup snapshots retain data for retention period |
| Order Service DB (event store) | Crypto-shredding (encrypt with user key, delete key) | Kafka tombstone must propagate to all consumer offsets |
| Portfolio Service DB | Cascade delete or anonymisation | P&L aggregates may need to be recalculated or zeroed |
| COBOL settlement files | **Cannot be erased** — flat files on mainframe | Regulatory conflict: trading records may have 7-year retention requirement |
| Audit logs | Selective redaction (not deletion) | Log pipelines (ELK/Loki) must support field-level redaction |
| Backup snapshots | Point-in-time re-encryption or delayed deletion | DPA guidance is inconsistent; legal risk remains |

**The Elephant in the Room**: GDPR erasure and financial record retention requirements (MiFID II: 7 years for trade records) directly conflict. An EU user's right to erasure cannot override the firm's obligation to retain trade records. The plan must obtain a legal opinion on how to pseudonymise rather than delete trading data, and must document this decision explicitly before any implementation begins.

### Devil's Advocate: GDPR Scope Creep

Implementing GDPR correctly will cost more than the microservices decomposition itself. The EDPB's 2026 enforcement action found that most organisations underestimate backup erasure complexity. **The plan should budget 30-40% of total project cost for GDPR compliance work alone.**

---

## 7. Real-Time Streaming Architecture

### The 100ms Latency Budget

The constraint is: quote updates must be delivered within each region in <100ms. This sounds reasonable until you examine the full pipeline:

```
Market data source
   → Ingestion service (5ms processing)
   → Kafka publish (2ms within cluster)
   → Kafka MirrorMaker 2 cross-region replication (network RTT: US↔EU ~80ms, US↔APAC ~180ms)
   → Regional Kafka consumer (2ms)
   → WebSocket fan-out to clients (5ms)
```

**The APAC link alone (US-West to Tokyo: ~150ms RTT) exceeds the 100ms budget for end-to-end within-region delivery if the primary market data originates in the US.**

The plan must either:
1. Redefine "within region" to exclude cross-region replication latency (i.e., measure from regional Kafka to client, not from source to client), or
2. Establish a primary market data feed in each region (expensive), or
3. Accept that APAC cannot meet the 100ms SLA with a US primary source.

### Proposed Architecture

```
                     ┌────────────────────────┐
                     │  Market Data Source     │
                     │  (external feed, e.g.  │
                     │   NYSE, NASDAQ APIs)    │
                     └──────────┬─────────────┘
                                │
                    ┌───────────▼────────────┐
                    │  Ingestion Service      │
                    │  (US-East primary)      │
                    │  Kafka: market-quotes   │
                    └───────┬────────────────┘
                            │ MirrorMaker 2 / Confluent Replication
            ┌───────────────┼───────────────┐
            │               │               │
   ┌────────▼──┐    ┌────────▼──┐   ┌───────▼───┐
   │ US-East   │    │ EU-West   │   │ APAC      │
   │ Kafka     │    │ Kafka     │   │ Kafka     │
   │ (primary) │    │ (replica) │   │ (replica) │
   └────┬──────┘    └────┬──────┘   └────┬──────┘
        │               │               │
   WebSocket        WebSocket       WebSocket
   Fan-out          Fan-out         Fan-out
```

**Kafka MirrorMaker 2 known limitations**:
- Replication lag is not bounded; it depends on network conditions and consumer group lag.
- Topic offsets are not preserved across clusters; consumer offset translation adds complexity.
- Exactly-once semantics across clusters require careful configuration; default is at-least-once (duplicate quotes possible).

**Alternative**: Use a global CDN (Cloudflare, Fastly) with a quote push model. Quote service pushes to CDN edge nodes; clients pull from the nearest edge. This is simpler, cheaper, and can achieve <10ms within-region without Kafka replication complexity. **Why does the plan default to Kafka when a CDN cache would suffice for stock quotes?** This is a classic engineering overdesign: choosing the complex solution because it demonstrates architectural sophistication rather than because it solves the problem.

---

## 8. COBOL Settlement Adapter

### What the COBOL System Actually Does

End-of-day settlement: at market close, a batch job reads all filled orders, generates a fixed-width flat file (e.g., 200-character records, EBCDIC encoding), and transfers it to the mainframe settlement system via SFTP or MQ. The mainframe processes overnight and sends back a settlement confirmation file the next morning.

### Proposed Adapter Architecture

```
Order Service
    │ (Kafka event: order.filled)
    ▼
Settlement Adapter (Kubernetes CronJob, runs at market close)
    │
    ├── 1. Query Order Service API for filled orders since last settlement
    ├── 2. Transform to fixed-width COBOL format (200-char records, ASCII not EBCDIC)
    ├── 3. Validate record count and checksums
    ├── 4. SFTP upload to mainframe drop zone
    ├── 5. Write audit log to PostgreSQL
    └── 6. Poll for confirmation file (next morning CronJob)
```

### Why This Will Be Harder Than It Looks

**Challenge 1 — EBCDIC encoding**: COBOL fixed-width files may use EBCDIC character encoding, not ASCII/UTF-8. Java's `Charset.forName("IBM037")` handles this, but decimal numeric fields in COBOL use packed decimal (COMP-3) format. A single off-by-one error in field width produces silent data corruption — the settlement system accepts the file but processes wrong amounts.

**Challenge 2 — No schema documentation**: The fixed-width file format is defined by the COBOL copybook, which may be undocumented, version-controlled only in the mainframe's PDS library, and owned by a team that no longer exists. **Budget 4-8 weeks just for reverse engineering the copybook format.**

**Challenge 3 — Compensating transaction on failure**: If the adapter generates an incorrect file and it is processed by the settlement system before the error is detected, reversal requires manual intervention by the operations team. This is not an automated recovery scenario. The plan must define the escalation path and the financial exposure window.

**Challenge 4 — Batch schedule coupling**: The monolith currently triggers the settlement batch at a known time (e.g., 18:00 ET). The microservices architecture introduces the possibility that Order Service is not fully consistent at 18:00 (Kafka consumer lag, replication delay). **The settlement adapter must read from a consistent snapshot, not from an eventually-consistent event stream.**

**Recommended safeguard**: The Settlement Adapter should read from the Order Service's PostgreSQL read replica at a fixed point in time using a database snapshot, not from the Kafka event log. Event log replay at EOD introduces ordering and deduplication complexity that is unnecessary for a batch operation.

---

## 9. Zero-Downtime Migration (Strangler Fig)

### The Strangler Fig Pattern — What it Actually Requires

The pattern works as follows:

```
Phase 1: Intercept
  Client → [API Facade/Gateway] → Monolith (100% traffic)

Phase 2: Extract
  Client → [API Facade/Gateway] ─┬→ New Service A (for /api/quotes/*)
                                  └→ Monolith (all other routes)

Phase 3: Strangle
  Client → [API Facade/Gateway] → New Services (100% traffic)
                                  Monolith decommissioned
```

### Hidden Failure Modes

**Failure Mode 1 — The facade becomes the monolith.** Every routing rule, feature flag, header inspection, and authentication bypass in the facade is a new line of code that must be maintained, tested, and debugged. Teams routinely underestimate facade complexity. After 12 months, the facade has 5,000 lines of routing logic that nobody fully understands.

**Failure Mode 2 — Database is not strangled, only the application.** The strangler fig pattern is designed for stateless HTTP routing. It says nothing about database migration. If both the monolith and new services write to the same database, you have not actually decoupled anything — you have just added a routing layer. **True strangling requires database migration to happen in lockstep with service extraction.**

**Failure Mode 3 — Cross-service transactions across the facade boundary.** A user adds a holding and then immediately checks their portfolio. If "add holding" is routed to Order Service but "check portfolio" still goes to the monolith (which reads from the old HOLDING table), the user sees stale data. This requires careful sequencing of route cutover.

**Failure Mode 4 — Rollback is not free.** If a new service has a production bug, the facade must route traffic back to the monolith. But if the new service has been writing to its own database for 48 hours, the monolith's database is now stale. Rollback requires data reconciliation, not just a routing flip.

### Phase Plan

#### Phase 0: Foundation (Months 1–3)
- Deploy API Gateway (Kong or Istio VirtualService) in front of monolith.
- 100% traffic passes through; no routing changes yet.
- Instrument monolith with OpenTelemetry for baseline metrics.
- **Success criterion**: P99 latency unchanged (≤5% regression vs. pre-gateway baseline).
- **Go/no-go gate**: If gateway adds >5ms P99 latency, investigate before proceeding.

**Devil's Advocate**: Istio sidecar proxies add 3–10ms P99 latency per hop at 1000 req/s. A trading platform that is latency-sensitive may find this unacceptable even before a single service is extracted. **Measure this in production before committing to Istio.**

#### Phase 1: Quote Service Extraction (Months 3–9)
- Extract `getQuote()`, `getQuotes()`, `updateQuotePriceVolume()` from `TradeService`.
- Quote data is read-mostly, making it the safest first extraction.
- Dual-write: Quote Service writes to both old QUOTEEJB table and new `quote_svc` schema.
- Shadow mode: route 1% of quote reads to Quote Service; compare responses with monolith.
- Progressive cutover: 1% → 10% → 50% → 100% over 4 weeks with automated canary analysis.
- **Rollback trigger**: error rate >0.1% or P99 >200ms compared to baseline.

#### Phase 2: Account Service Extraction (Months 9–15)
- Extract `login()`, `logout()`, `register()`, `getAccountData()`, `updateAccountProfile()`.
- **GDPR gate**: EU user data must be routed to EU-West Account Service instance only. API Gateway must inspect `X-User-Region` header (or JWT claim) before routing.
- **Hardest part**: session tokens currently managed by Liberty's session manager. Must migrate to stateless JWT tokens or a distributed session store (Redis) before this phase.

#### Phase 3: Order + Portfolio Service Extraction (Months 15–24)
- These are the most coupled services; extract together to avoid the cross-service transaction problem.
- Implement Saga pattern for buy/sell flow.
- **Financial risk is highest here**: incorrect order routing produces financial errors. Deploy in shadow mode for minimum 4 weeks before any real-money orders route to new services.

#### Phase 4: Settlement Adapter + Decommission (Months 24–30)
- Settlement Adapter goes live.
- Monolith decommissioned only after 90 days of zero traffic.
- Keep monolith infrastructure in cold standby for additional 90 days.

---

## 10. Kubernetes + Istio Target Platform

### Why Kubernetes + Istio Is Not Free

**Operational overhead**: A Kubernetes + Istio platform requires dedicated platform engineering. Teams report that platform management consumes 30-50% of engineering capacity in the early stages. If the team does not have dedicated platform engineers, the microservices migration will stall waiting for infrastructure.

**Istio-specific risks**:
- Istio adds 3–10ms P99 latency per service-to-service call. For a trading application with a chain of 4+ service calls per user action, cumulative latency is a real concern.
- Istio certificate rotation, mutual TLS configuration, and Envoy proxy version upgrades require expertise. A misconfigured mTLS policy can silently drop traffic.
- Istio control plane is a single point of failure for the entire mesh. If `istiod` is unavailable, new pod startups may fail (depending on fail-open/fail-close configuration).

### Required Platform Components

| Component | Tool | Risk |
|---|---|---|
| Service mesh | Istio (Envoy sidecar) | Latency overhead; operational complexity |
| Distributed tracing | OpenTelemetry → Jaeger/Tempo | Trace sampling rate must be tuned; 100% sampling is prohibitive |
| Circuit breaker | Istio `DestinationRule` outlier detection | Default settings are too aggressive for bursty financial workloads |
| Health checks | Kubernetes liveness + readiness probes | Liveness probe must not be too aggressive; aggressive probes cause cascading restarts |
| Secret management | Kubernetes Secrets (encrypted at rest) + Vault | Vault adds operational complexity; if deferred, Kubernetes Secrets are base64, not encrypted by default |
| GDPR data residency | Kubernetes node affinity + namespaces | Node affinity is advisory; must be enforced with Admission Webhooks to be reliable |
| Log aggregation | Fluentbit → Loki or ELK | Must support field-level redaction for GDPR erasure from logs |
| Multi-cluster networking | Istio multi-cluster or Cilium cluster mesh | Requires correct BGP peering and mTLS across clusters |

### GDPR Data Residency on Kubernetes — The Critical Gap

Kubernetes node affinity rules ensure pods *prefer* to schedule on EU-labeled nodes but do not *guarantee* it unless combined with a `requiredDuringSchedulingIgnoredDuringExecution` rule AND an admission webhook that prevents deployment without the required label. **A simple `preferredDuringScheduling` affinity rule is not GDPR-compliant.** This distinction will matter when a DPA audits the system.

---

## 11. Implementation Sequencing

### Recommended Sequence (The One Most Likely to Succeed)

```
Month  1–3:  Foundation — gateway, observability, baseline metrics
Month  3–6:  GDPR legal review + data classification — DO NOT SKIP
Month  6–9:  Quote Service extraction (safest, read-heavy, no PII)
Month  9–12: Market Data Streaming Service + cross-region replication
Month 12–15: Account Service extraction + JWT migration
Month 15–18: Portfolio Service extraction + data separation
Month 18–24: Order Service extraction + Saga implementation
Month 24–27: Settlement Adapter + EOD batch testing
Month 27–30: Monolith decommission + cold standby period
```

**Total: 30 months.** The plan must not be compressed below 24 months without accepting proportionally higher risk.

### What Gets Cut When Budget Pressure Hits

Budget pressure invariably causes teams to cut:
1. Shadow mode / canary analysis periods → skipped to save time → production bugs
2. GDPR legal review → deferred → regulatory fine
3. Settlement adapter testing → insufficient EOD reconciliation tests → financial error
4. Platform engineering investment → teams try to run Kubernetes on top of existing DevOps capacity → burnout and outages

**The plan must identify non-negotiable gates.** Suggested gates:
- No EU user data routed to any service until GDPR legal review is complete.
- No Order Service traffic in production until Saga compensating transactions are fully tested.
- No Settlement Adapter in production until 10 EOD dry-run cycles pass without reconciliation error.

---

## 12. Risk Register

| ID | Risk | Likelihood | Impact | Mitigation | Residual Risk |
|---|---|---|---|---|---|
| R1 | Distributed monolith anti-pattern | High | High | Enforce strict service ownership + no shared DB writes | Medium |
| R2 | Saga compensation bugs producing financial errors | Medium | Critical | 10+ weeks shadow mode for Order Service; formal TLA+ spec of Saga | Medium |
| R3 | GDPR data residency breach | Medium | Critical | Admission webhook enforcement; legal review before go-live | Low–Medium |
| R4 | COBOL copybook format incorrect | High | High | 4–8 week reverse engineering; 10 dry-run EOD cycles | Medium |
| R5 | 100ms APAC latency SLA unachievable | High | Medium | Renegotiate SLA; measure actual RTT before committing | Medium |
| R6 | Istio latency overhead unacceptable | Medium | High | Benchmark at Phase 0; consider Cilium eBPF as alternative | Low–Medium |
| R7 | Team lacks distributed systems expertise | Medium | High | Hire/train before Phase 3; consider modular monolith as intermediate step | Medium |
| R8 | Strangler facade becomes unmaintainable | Medium | Medium | Limit facade routing rules to <200 lines; generate from config | Low |
| R9 | Database dual-write split-brain | Medium | Critical | Formal write ownership protocol; automated reconciliation job | Medium |
| R10 | GDPR erasure conflicts with financial retention law | High | High | Legal opinion before architecture; pseudonymisation strategy | Medium |
| R11 | Budget overrun causes scope cuts to safety gates | High | High | Designate non-negotiable gates in project charter | Medium |
| R12 | Platform engineering capacity underestimated | High | High | Hire dedicated platform engineer before Month 1 | Medium |

---

## 13. The Alternative Nobody Wants to Hear

### Option A: Modular Monolith (Serious Contender)

Before committing 30 months and likely €2–5M to microservices decomposition, the team should formally evaluate whether a **modular monolith** achieves the stated goals at lower cost and risk.

A modular monolith:
- Separates `daytrader-ee7-ejb` into Maven modules with enforced package visibility (e.g., using ArchUnit or Java Platform Module System).
- Introduces a read-replica for quote retrieval, eliminating write contention on the hot path.
- Deploys as a single unit but with internal module boundaries that make future extraction tractable.
- Runs on Kubernetes as a horizontally scaled deployment with Liberty.

This approach:
- Achieves fault isolation (module-level error handling) without network partitions.
- Enables independent scaling of quote reads via read replicas.
- Eliminates Saga complexity (JTA transactions still work).
- Reduces operational overhead by 60–70%.
- Is compatible with the strangler fig migration — services can be extracted from the modular monolith later if needed.

**The modular monolith does not satisfy the multi-region streaming constraint.** That constraint requires a separate streaming architecture regardless of whether the core system is a monolith or microservices.

### Option B: Selective Extraction (Pragmatic Middle Ground)

Extract only the services where microservices provide clear, measurable benefits:

1. **Quote Service only** — genuine independent scaling need; read-heavy; no PII; safest extraction.
2. **Market Data Streaming** — by definition a separate concern; not part of the monolith today.
3. **Settlement Adapter** — batch system that runs outside trading hours; natural seam.

Keep Account, Portfolio, and Order as a **modular monolith** with shared database. This eliminates:
- Saga complexity
- Cross-service transaction debugging
- Portfolio/Order eventual consistency problems
- 18+ months of high-risk migration work

**This is not a compromise; it is engineering judgment.** Amazon, Netflix, and Google decomposed *specific bottlenecks*, not their entire codebase at once.

---

## 14. Decision Checklist Before Proceeding

The following questions must have documented answers before a single line of migration code is written:

- [ ] **Is DayTrader a production trading system or a benchmark application?** The answer changes the entire plan.
- [ ] **Has the team measured the current system's actual bottlenecks?** Are there specific operations that cannot scale? Which ones?
- [ ] **Has a modular monolith been formally evaluated and rejected?** On what grounds?
- [ ] **Is the 100ms APAC latency SLA based on measured network RTT, or is it a business assumption?** (US→APAC RTT is physically ~150ms.)
- [ ] **Has a GDPR legal opinion been obtained on the conflict between Art. 17 erasure and financial record retention?**
- [ ] **Does the team have access to the COBOL copybook documentation?** If not, what is the plan?
- [ ] **Who owns the platform engineering?** Is there budget for a dedicated platform engineer?
- [ ] **What is the budget and timeline tolerance?** A 30-month migration is realistic; a 12-month timeline will produce a distributed monolith.
- [ ] **What is the rollback plan if Phase 3 (Order Service) produces financial errors in production?**
- [ ] **Has the Saga pattern been prototyped and tested for the buy/sell flow?** A whiteboard design is not sufficient for financial correctness.

---

## Summary Verdict

This migration plan is technically coherent but **systematically underestimates three things**:

1. **The coupling in DayTrader's `TradeService`** — 493 methods sharing a single XA transaction boundary do not cleanly decompose without correctness risk.
2. **The GDPR implementation cost** — right to erasure across distributed systems, especially in conflict with financial retention law, is a multi-year legal and technical programme, not a architecture diagram.
3. **The organisational capability required** — Kubernetes + Istio + Kafka + Saga + multi-region replication requires a platform engineering capability that most teams do not have and underestimate the time required to build.

**Recommended starting point**: Prove the case with Quote Service extraction only. Measure actual latency, operational cost, and team velocity impact over 6 months. Use those measurements to decide whether to proceed with the full decomposition or adopt Option B (selective extraction with modular monolith core). Do not commit to 30 months of full decomposition based on a whiteboard architecture.

---

*Sources consulted:*
- [GitHub: WASdev/sample.daytrader7](https://github.com/WASdev/sample.daytrader7)
- [Domain Aligned Microservices Decomposition (ACM 2025)](https://dl.acm.org/doi/10.1145/3717383.3717396)
- [Strangler Fig Pattern — AWS Prescriptive Guidance](https://docs.aws.amazon.com/prescriptive-guidance/latest/cloud-design-patterns/strangler-fig.html)
- [Istio Performance and Scalability](https://istio.io/latest/docs/ops/deployment/performance-and-scalability/)
- [EDPB: Challenges to Right to Erasure Implementation (2026)](https://www.edpb.europa.eu/news/news/2026/edpb-identifies-challenges-hindering-full-implementation-right-erasure_en)
- [GDPR Article 17](https://gdpr-info.eu/art-17-gdpr/)
- [From Mainframe to Microservice: Modernizing COBOL Data Processing](https://dev.to/semperfitodd/from-mainframe-to-microservice-modernizing-cobol-data-processing-blf)
- [The Death of Microservices Hype: When Modular Monoliths Win](https://www.javacodegeeks.com/2026/02/the-death-of-microservices-hype-when-modular-monoliths-win.html)
- [Monolith vs Microservices 2025: Real Cloud Migration Costs](https://medium.com/@pawel.piwosz/monolith-vs-microservices-2025-real-cloud-migration-costs-and-hidden-challenges-8b453a3c71ec)
- [9 Most Common Mistakes when Migrating from Monolith to Microservices](https://nglogic.com/9-most-common-mistakes-when-migrating-from-monolith-to-microservices/)
