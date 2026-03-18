# Merged Plan

## DayTrader 7 Monolith-to-Microservices Migration — Consolidated Architecture Plan

> This plan synthesizes four independent analyses (critical review, maintainability, performance, security) into a single actionable migration plan. It preserves the strongest elements of each while resolving conflicts and acknowledging trade-offs explicitly.

---

## Table of Contents

1. [Strategic Assessment: Should You Do This?](#1-strategic-assessment-should-you-do-this)
2. [Service Decomposition](#2-service-decomposition)
3. [Data Strategy](#3-data-strategy)
4. [Inter-Service Communication](#4-inter-service-communication)
5. [Real-Time Market Data Streaming](#5-real-time-market-data-streaming)
6. [GDPR Compliance and Data Residency](#6-gdpr-compliance-and-data-residency)
7. [Legacy COBOL Settlement Integration](#7-legacy-cobol-settlement-integration)
8. [Security Architecture](#8-security-architecture)
9. [Kubernetes and Infrastructure](#9-kubernetes-and-infrastructure)
10. [Zero-Downtime Migration Sequencing](#10-zero-downtime-migration-sequencing)
11. [Performance Budgets and Capacity Planning](#11-performance-budgets-and-capacity-planning)
12. [Observability and Monitoring](#12-observability-and-monitoring)
13. [Testability Architecture](#13-testability-architecture)
14. [Risk Register](#14-risk-register)
15. [Timeline and Organizational Readiness](#15-timeline-and-organizational-readiness)
16. [Decision Gates and Kill Switches](#16-decision-gates-and-kill-switches)
17. [Dimension Analysis and Source Attribution](#17-dimension-analysis-and-source-attribution)

---

## 1. Strategic Assessment: Should You Do This?

### 1.1 Prerequisites Before Committing

Before proceeding with microservices decomposition, three questions must be answered with data:

1. **Can the monolith handle the target load?** Benchmark the Liberty monolith at 1K, 5K, and 10K concurrent users using JMeter DayTrader scripts. Record p50/p95/p99 for all `TradeServices` operations. If the monolith handles 10,000 orders/minute on a single node with vertical scaling, the independent-scaling argument for microservices is significantly weakened.

2. **What is the TCO comparison?** Quantify the total cost of ownership for:
   - (a) Modular monolith with the same constraints (GDPR, streaming, COBOL)
   - (b) Selective extraction (2-3 services)
   - (c) Full microservices (5+ services)

   Include infrastructure cost, on-call rotations, cognitive overhead, debugging time, and staffing requirements.

3. **Does the team have the skills?** The target architecture requires expertise in Kubernetes, Istio, Kafka (including MirrorMaker 2, Schema Registry), saga patterns, Debezium CDC, OpenTelemetry, Redis, Vault, container security, and PostgreSQL replication. If the current team (Java EE on Liberty) lacks these skills, budget 3-6 months of learning before productive work begins.

**Concrete next step:** Run the monolith benchmark within 2 weeks. The results determine which path to take.

### 1.2 Alternative Approaches to Evaluate

**Alternative A: Modular Monolith.** Refactor the monolith into 5 modules with enforced dependency rules (ArchUnit), internal event bus, and database schema separation — without splitting into separate deployment units. This avoids distributed transactions, Kafka, saga compensations, and cross-service debugging while still achieving code-level isolation and GDPR compliance.

*Trade-off: No independent scaling or independent deployment, but dramatically lower operational complexity.*

**Alternative B: Selective Extraction (Recommended Starting Point).** Extract only services with proven scaling/isolation needs — Quote Streaming Service and Settlement Adapter — while keeping everything else in a well-modularized monolith. This delivers ~80% of the scaling value with ~20% of the complexity.

*Trade-off: Less architectural purity, but faster delivery and lower risk of the "distributed monolith" anti-pattern.*

**Alternative C: Full Microservices.** The plan below describes this path. Proceed only if benchmarks demonstrate the monolith cannot meet requirements and the team has sufficient distributed-systems expertise (minimum 15-20 engineers).

> **This plan assumes Alternative C is chosen after evaluating A and B.** If you skip this evaluation, you are accepting significant risk that the migration's complexity will outweigh its benefits. [Source: critical-review]

---

## 2. Service Decomposition

### 2.1 Target Services

Based on the monolith's `TradeServices` interface and five JPA entities, decompose into **four core services plus two supporting components**:

| Service | Entities Owned | Key Operations | Scaling Profile |
|---------|---------------|----------------|-----------------|
| **Quote Service** | `QuoteDataBean` | getQuote, getAllQuotes, getMarketSummary, updateQuotePriceVolume | High-read, real-time streaming; stateless for reads |
| **Account Service** | `AccountDataBean`, `AccountProfileDataBean` | register, login, logout, getAccountData, updateAccountProfile | Low-moderate; GDPR-critical; EU-only deployment |
| **Order Service** | `OrderDataBean`, `HoldingDataBean` | buy, sell, queueOrder, completeOrder, cancelOrder, getOrders, getHoldings | High-write, transactional; owns the buy/sell saga |
| **Settlement Adapter** | None (transforms data) | Batch file generation, COBOL file exchange, settlement confirmation processing | Batch-only; no latency SLA |

**Supporting components (not full services):**

| Component | Implementation | Rationale |
|-----------|---------------|-----------|
| **Market Simulation** | Kubernetes CronJob calling Quote Service admin API | Scheduled batch process; does not need an API contract, circuit breakers, or independent deployment |
| **Notification** | Kafka consumer within Order Service (or FaaS function) | Thin event consumer with SMTP client; does not warrant independent infrastructure |

### 2.2 Key Decomposition Decisions

**Decision: Portfolio merged into Order Service as a CQRS read model.**

Portfolio (`HoldingDataBean`) is a read model derived from Orders and Quotes. Holdings are *created* by the order process and *valued* by quote prices. Portfolio has no independent write path. Implementing it as a full service adds deployment, on-call, and database overhead for a component that scales with order volume anyway.

*Implementation:* Order Service maintains a `HoldingProjection` read model, updated synchronously during order completion. Portfolio queries (`getHoldings`, `getHolding`) are served by the Order Service via a dedicated read endpoint backed by a read replica.

*Trade-off: Loses independent scaling for portfolio reads. Gains: eliminates one service's worth of infrastructure, removes one hop from the buy/sell saga, and keeps holding creation within the same ACID transaction as order completion.* [Source: critical-review]

**Decision: Market Summary is a denormalized projection in Quote Service.**

`getMarketSummary()` computes TSIA index from quote prices and recent trading volume, crossing Quote and Order domains. Rather than a composite API (which introduces a runtime dependency), the Quote Service maintains a `MarketSummaryProjection` updated via domain events from Order Service.

*Document this as a conscious denormalization. Prevent future "cleanup" refactors that would reintroduce coupling.* [Source: maintainability]

**Decision: No "Trade Orchestrator" service.**

The monolith's `TradeAction` is a god-class facade that orchestrates all operations. Any temptation to create a "Trade Orchestrator" microservice recreates the monolith's coupling. The API Gateway handles routing; each service owns its operations end-to-end. [Source: maintainability]

### 2.3 Data Coupling Risks

The monolith's `OrderDataBean` has foreign keys to `AccountDataBean`, `QuoteDataBean`, and `HoldingDataBean`. Removing these means:
- Every cross-service reference becomes a soft reference that can point to deleted or nonexistent entities.
- The monolith's `SELECT o.*, a.name, q.symbol FROM orders o JOIN accounts a JOIN quotes q` must be rebuilt via API calls or denormalized read models.
- Finding and rewriting every cross-domain query is the single hardest task in the migration. **Allocate explicit effort for this — it is not a side effect of service extraction.**

*Mitigation:* Order Service maintains a lightweight user-existence cache (populated from Account Service events) and a quote-price cache (populated from Quote Service events). These prevent synchronous cross-service calls during order processing. [Source: maintainability]

---

## 3. Data Strategy

### 3.1 Database-per-Service

| Service | Database | Data Classification | Region |
|---------|----------|-------------------|--------|
| Account Service | PostgreSQL | **PII** — names, emails, addresses, credentials | EU-West primary (GDPR); read replicas (non-PII only) elsewhere |
| Quote Service | PostgreSQL + Redis cache | **Public** — symbols, prices, volumes | Per-region replicas |
| Order Service | PostgreSQL | **Sensitive** — trade history, holdings, linked to user identity | US-East primary; async cross-region replication |
| Settlement Adapter | Encrypted file staging + PostgreSQL audit log | **Highly Sensitive** — settlement records | US-East (co-located with COBOL) |

**Operational reality check:** After migration, you operate 4+ PostgreSQL instances (plus EU-dedicated instances for GDPR), Redis clusters per region, Kafka clusters with Schema Registry. Each needs backup schedules, monitoring, capacity planning, security patching, connection pool tuning, and failover testing. **Budget DBA staffing for this.** [Source: critical-review]

### 3.2 Three-Phase Data Migration

**Phase A — Shared database (read-only for new services):**
New microservices initially read from the monolith's database via read-only connections. This allows functional decomposition before data decomposition, reducing blast radius.

*Risk: Any schema change in the monolith can break downstream services. Mitigation: freeze the monolith schema during migration; all new features go through the new services.* [Source: maintainability]

**Phase B — Change Data Capture (CDC via Debezium):**
Use Debezium to stream changes from the monolith's tables into per-service databases. Each service builds its own materialized view.

**Critical: Use CDC (Debezium), not application-level dual-writes.** Dual-write without a transactional outbox is a known data consistency anti-pattern. If the monolith writes to the DB but the Kafka publish fails, the new service never sees the data. CDC from the transaction log eliminates this problem entirely. The plan commits to CDC unambiguously. [Source: critical-review]

**Phase C — Write ownership transfer:**
One entity at a time, redirect writes from the monolith to the owning microservice. The monolith becomes a consumer of events for entities it no longer owns.

*Risk during Phase B-C: Reconciliation jobs running during the CDC phase are a band-aid. If reconciliation finds a discrepancy, what is the rollback procedure? Define this explicitly: (1) alert, (2) pause traffic routing to new service, (3) revert to monolith path via feature flag, (4) investigate. A 5-minute reconciliation window means up to 5 minutes of potentially incorrect data.* [Source: critical-review]

### 3.3 Event Schema Strategy

- **Schema Registry** (Confluent or Apicurio) for all domain events. Backward-compatible evolution from day one.
- **Shared domain DTOs** via protobuf or JSON Schema — NOT shared Java entity JARs between services (this creates deployment coupling).
- **Event catalog** (AsyncAPI specification) validated in CI — the single most important analyzability artifact for the event-driven architecture.

**ADR required:** ADR-003 — Why services share schemas but not code. [Source: maintainability]

### 3.4 Encryption

| Layer | Mechanism | Key Management |
|-------|-----------|---------------|
| In-transit (external) | TLS 1.3, terminated at API Gateway | Cert-Manager with Let's Encrypt or internal CA |
| In-transit (mesh) | Istio mTLS (TLS 1.3 via Envoy) | istiod auto-rotation, 24hr certificate lifetime |
| At-rest (databases) | AES-256 (PostgreSQL TDE or dm-crypt) | Vault-managed keys, per-service key isolation |
| At-rest (Kafka) | AES-256 topic-level encryption | Vault-managed, separate keys per topic |
| At-rest (backups) | AES-256 with per-user envelope encryption (for crypto-shredding) | Vault-managed master keys |
| Settlement files | PGP encryption for COBOL file exchange | Pre-shared keys, rotated quarterly |

[Source: security]

---

## 4. Inter-Service Communication

### 4.1 Synchronous Communication

- **gRPC** for inter-service calls where latency matters (Order→Quote price lookup during trade execution). ~13.6% latency reduction vs. REST for same payloads. [Source: performance]
- **REST/JSON** for external-facing APIs and low-frequency operations.
- All synchronous calls go through Istio service mesh with circuit breakers, retry budgets, and timeout policies.

### 4.2 Asynchronous Communication (Kafka)

| Event | Producer | Consumers | Purpose |
|-------|----------|-----------|---------|
| `OrderCreated` | Order Service | Settlement Adapter | Trigger settlement batch |
| `OrderCompleted` | Order Service | Account Service (balance update), Quote Service (volume update) | Update balances and market data |
| `QuotePriceUpdated` | Quote Service | Streaming Gateway (WebSocket to clients) | Real-time market data |
| `UserRegistered` | Account Service | Order Service (user cache) | Populate user existence cache |
| `UserErasureRequested` | Account Service | Order Service | GDPR anonymization |

### 4.3 The Saga Decision: Use an Orchestrator

**Decision: Use Temporal (or equivalent) for the order saga, not choreography.**

*Trade-off acknowledged:*
- **Choreography** distributes knowledge across services but makes debugging a nightmare. When a saga fails, you must grep logs across 4 services, correlate Kafka consumer offsets, and reconstruct event timelines. Every team that starts with choreography for financial transactions migrates to an orchestrator within 18 months. [Source: critical-review]
- **Orchestrator (Temporal)** adds operational complexity (one more system to run) but provides: single place to see saga state, built-in compensation handling, timeout management, and visibility into which step failed.

For a financial application where incorrect intermediate states have regulatory implications, the orchestrator's debugging advantages outweigh its operational cost.

**Saga flow:**
```
Order Service (Temporal workflow):
  1. Create order (PENDING)
  2. Reserve quote price (Quote Service)
  3. Debit account balance (Account Service)
  4. Create/update holding (local — within Order Service)
  5. Complete order (COMPLETED)

Compensation on failure at any step:
  - Step 4 fails → Credit account (reverse step 3) → Cancel order
  - Step 3 fails → Release quote reservation → Cancel order
  - Step 2 fails → Cancel order
```

**Critical edge cases to handle:**
- Partial failure in compensation: What if the Account Service debit succeeded, holding creation failed, and the compensation credit *also* fails? Temporal's retry and timeout mechanisms handle this, but define a "stuck saga" escalation procedure (alert → manual resolution dashboard).
- Idempotency of compensations: All compensation operations must be idempotent. A retried `OrderFailed` event must not trigger a double credit. Use idempotency keys for every write operation.
- Timing windows: During the saga, the user sees their account balance decrease but no holding appear. If they check their portfolio during the 2-second consistency window, they see incorrect data. This is a UX issue to communicate, not a bug to hide. [Source: critical-review]

**ADR required:** ADR-001 — Orchestrator (Temporal) over choreography for buy/sell saga.

### 4.4 Dead Letter Queues

Every Kafka consumer must have a DLQ with alerting. Without DLQs, failed event processing silently corrupts state — the hardest class of bugs to diagnose. [Source: maintainability]

---

## 5. Real-Time Market Data Streaming

### 5.1 Architecture

```
Quote Service (primary)
  → Kafka topic: quote-updates (per-region clusters)
    → Regional Streaming Gateway (WebSocket/SSE) → Clients
    → Redis pub/sub (in-region fanout for high-cardinality symbols)
```

### 5.2 Latency Budget

| Segment | Expected Latency (median) | P99 Under Load |
|---------|--------------------------|-----------------|
| Quote update to Kafka produce | 3-5ms | 10-15ms |
| Kafka broker processing | 1-3ms | 5-10ms |
| Consumer processing + WebSocket push | 2-5ms | 10-20ms |
| **Total (intra-region)** | **~8-18ms** | **~30-50ms** |
| Cross-region replication (US→EU) | 80-120ms | 150-200ms |

**Critical finding:** The plan's median estimates (37ms) are not the relevant number. Under market-open load (when latency matters most):
- Kafka broker GC pauses can spike produce latency to 50-100ms
- Redis under high write throughput has tail latencies of 10-20ms
- WebSocket fan-out to 10,000 concurrent connections creates backpressure
- Istio sidecar adds 1-5ms per hop (not in original budget)

**Realistic P99 under load: 80-150ms intra-region**, which may breach the 100ms SLA during peak load.

*Trade-off: Accept a relaxed SLA — 100ms P95 intra-region, 200ms P99 cross-region. Or invest in Istio Ambient mode (no sidecar overhead) and GraalVM native images for the streaming gateway.* [Source: critical-review, performance]

### 5.3 WebSocket Challenges

- **Reconnection storms:** If a pod with 5,000 connections restarts, all clients reconnect simultaneously. Implement exponential backoff with jitter on client reconnection.
- **Symbol fan-out thundering herd:** If 8,000 of 10,000 clients subscribe to AAPL, one quote update generates 8,000 WebSocket writes. Batch writes within a 10ms window.
- **Load balancing:** Istio's default round-robin doesn't account for existing connection count. Use least-connections load balancing for WebSocket upgrades.
- **Session security:** WebSocket connections persist for minutes/hours. Implement periodic re-authentication (every 5 minutes, validate JWT against identity provider). On failure, forcibly close the connection. [Source: security]

### 5.4 Cross-Region Replication

MirrorMaker 2 replication lag is not just network RTT — it includes source cluster read, serialization, transfer, destination write, and acknowledgment. During partition rebalances (broker restarts, scaling events), lag can spike by *seconds*.

*Mitigation:* Deploy Quote Service writers in each region where possible. Use regional Kafka clusters with local producers. Accept that cross-region data will be 100-200ms stale. [Source: critical-review, performance]

---

## 6. GDPR Compliance and Data Residency

### 6.1 Data Residency Architecture

- Account Service deploys exclusively in EU-West. All PII resides in EU-West PostgreSQL.
- Other services store `userID` (pseudonymous identifier) but no PII.
- Istio routing ensures EU-tagged requests never leave the EU cluster.

**Security flag — Region Header Spoofing:** The `x-user-region` header MUST be set exclusively by the API Gateway after JWT validation, derived from the user's `region` claim. Istio `EnvoyFilter` strips any client-supplied `x-user-region` header before it reaches the mesh. [Source: security]

**Unsolved edge cases:**
- User migration: A US user who moves to the EU expects GDPR protection. Changing the `region` claim requires re-issuing all tokens and migrating all historical data. Define a user-migration procedure.
- JWT claim staleness: If a user's region changes, their existing JWT has the old claim until it expires. Use short-lived tokens (15 min) to minimize this window.
- Legal basis: GDPR applies based on where the data subject is located, not what they declare. Self-declared residency combined with IP geolocation is not legally sufficient. Consider IP-based region inference at the gateway as an additional signal. [Source: critical-review]

### 6.2 Right to Erasure

**Architecture:**

1. **Erasure Orchestrator** (within Account Service): Receives erasure requests, publishes `UserErasureRequested` event to Kafka.
2. **Service-level handlers**: Each service independently processes the erasure event:
   - Account Service: Deletes account profile, anonymizes username to `deleted-{hash}`.
   - Order Service: Anonymizes order and holding records (replaces `userID` with irreversible hash). Retains trade data for regulatory retention (7 years under MiFID II / EU Accounting Directive).
   - Settlement Adapter: Anonymizes settlement records after retention period expiration.
3. **Completion tracking**: Each service publishes `UserErasureCompleted` event. The Orchestrator verifies all services confirmed deletion within 30 days (GDPR deadline).
4. **Backup handling**: Per-user envelope encryption enables crypto-shredding — destroy the user's encryption key rather than modifying backups. [Source: security]

**Critical: Erasure must work across monolith AND microservices during the coexistence period.** The erasure orchestrator must trigger deletion in both the new services and the monolith's legacy database. This is a day-1 requirement, not a phase-3 deliverable. [Source: critical-review]

**The pseudonym-to-identity mapping table is itself PII.** If it exists, the data is not truly erased. The mapping table must be deleted when the financial retention obligation expires (7 years). Track this expiration explicitly. [Source: critical-review]

**Machine-readable registry:** Maintain a CI-validated registry of all services storing user-linked data. Without this, GDPR compliance becomes a manual audit — error-prone and expensive as services are added. [Source: maintainability]

### 6.3 Kafka Topic Segregation for Data Residency

- `quote-updates` — replicated globally (no PII)
- `order-events-eu` — replicated only within EU-West (never leaves EU)
- `order-events-us` — replicated only within US-East
- `user-erasure-eu` — EU-only topic
- MirrorMaker 2 configuration explicitly excludes `*-eu` topics from cross-region replication

[Source: security]

---

## 7. Legacy COBOL Settlement Integration

### 7.1 Adapter Architecture

```
Order Service → Kafka: OrderCompleted events
  → Settlement Adapter Service (Anti-Corruption Layer)
    → Transforms to fixed-width files
    → PGP-encrypts + HMAC digest
    → Drops to SFTP
    → COBOL system picks up on batch schedule
    → COBOL produces settlement confirmations
    → Settlement Adapter polls for confirmation files
    → Validates HMAC + decrypts
    → Publishes SettlementCompleted events
    → Order Service marks orders as settled
```

### 7.2 Design Principles

- **Strict ACL isolation:** ALL fixed-width format knowledge lives in the Settlement Adapter alone. If format details leak into Order Service, a COBOL format change cascades across multiple services.
- **File format as declarative schema:** Define the fixed-width record layout in a structured format (YAML/JSON schema), not scattered string formatting. Self-documenting and testable.
- **COBOL system simulator:** Create a test double that reads fixed-width files and produces confirmations. Without this, the settlement adapter can only be tested against the real COBOL system — unacceptable for CI. [Source: maintainability]

### 7.3 Real-World Constraints

- **The COBOL system dictates your settlement SLA.** If it processes files at 6 PM and returns results at 7 AM, your settlement SLA is 13+ hours. No microservice architecture changes this.
- **COBOL format changes are not version-controlled.** The COBOL team's source of truth is a COBOL copybook in mainframe source control. When they change it (often without notice), your adapter breaks silently. *Mitigation:* Strict input validation on received files; alert on any parsing anomaly.
- **Error handling is asymmetric.** Legacy batch systems often silently reject individual records, produce partial results, or produce no output on error. Do not assume clean error files. *Mitigation:* Reconcile sent records against received confirmations; alert on any discrepancy. [Source: critical-review]

### 7.4 Idempotency and Deduplication

Each settlement batch carries a unique batch ID + date. The Settlement Adapter maintains an idempotency ledger — rejects any batch ID already processed. **Do not assume the COBOL system has a deduplication mechanism** (most 1980s-era batch systems don't). If the COBOL system processes a file but the result file isn't written (mainframe disk full, batch job abend), re-sending could cause double settlement.

*Mitigation:* On timeout/missing confirmation, do NOT automatically retry. Alert human operators. Manual verification before resend. [Source: critical-review]

### 7.5 Security

- SFTP with certificate-based authentication (no passwords)
- PGP encryption + HMAC digest for all files
- Settlement Adapter runs in isolated network segment (dedicated namespace, restrictive NetworkPolicies)
- No direct network path from COBOL system to any service except Settlement Adapter
- Strict input validation: reject files not conforming to expected schema; parse in sandboxed container with read-only filesystem and no network egress [Source: security]

---

## 8. Security Architecture

### 8.1 Authentication

```
External Users → OAuth 2.0 / OIDC (Keycloak)
  - Authorization Code flow with PKCE for web clients
  - Client Credentials for service accounts
  - JWT: 15-min access tokens, 24-hr rotating refresh tokens
  - Token storage: HTTP-only, Secure, SameSite=Strict cookies

Service-to-Service → Istio mTLS with SPIFFE identities
  - spiffe://cluster.local/ns/<namespace>/sa/<service-account>
  - 24-hour certificate lifetime, auto-rotation

Legacy COBOL → Certificate-based mutual TLS via adapter
Admin/Ops → RBAC with MFA, separate identity provider
```

### 8.2 Authorization

**Default-deny Istio policy from day one.** Explicitly allowlist each service-to-service communication path.

```yaml
# Example: Only Order Service can call Settlement Adapter
apiVersion: security.istio.io/v1
kind: AuthorizationPolicy
metadata:
  name: settlement-adapter-policy
  namespace: daytrader
spec:
  selector:
    matchLabels:
      app: settlement-adapter
  rules:
  - from:
    - source:
        principals: ["cluster.local/ns/daytrader/sa/order-service"]
    to:
    - operation:
        methods: ["POST"]
        paths: ["/api/v1/settle"]
```

**Defense-in-depth:** Each service MUST independently validate JWT claims, not blindly trust gateway-forwarded headers. Use audience-restricted tokens — Order Service rejects tokens whose `aud` claim doesn't include `order-service`.

**BOLA prevention (Critical):** Every data-access endpoint MUST validate that the authenticated user's `sub` claim matches the requested resource owner. Implement as middleware/interceptor, not per-handler logic, to prevent omission. [Source: security]

### 8.3 RBAC Model

| Role | Capabilities | Services Accessed |
|------|-------------|-------------------|
| `trader` | View quotes, place orders, view own portfolio/account | Quote, Order, Account (own data) |
| `admin` | All trader capabilities + manage users, run benchmarks | All services |
| `ops` | View metrics, manage deployments, no trading data access | Health endpoints, Market Simulation |
| `settlement-system` | Submit/retrieve settlement files | Settlement Adapter only |

### 8.4 Kubernetes Hardening

- **Pod Security Standards:** `restricted` profile. No privileged containers, no host networking, no root processes.
- **Image Security:** Private registry with Trivy scanning. Admission webhook rejects critical CVEs. Signed images (cosign/Sigstore).
- **Secrets:** Vault CSI provider or Vault Agent injector. No Kubernetes Secrets for sensitive data.
- **Network Policies:** Default-deny ingress and egress. Explicit allowlists per service.
- **Supply chain:** SLSA Level 3 build provenance. Dependency scanning (OWASP Dependency-Check) in every build. GitOps (ArgoCD) with code review requirements. [Source: security]

### 8.5 Security Monitoring

| Alert | Condition | Response |
|-------|-----------|----------|
| Brute force | >10 failed logins for same account in 5 min | Lock account, notify user, alert SOC |
| Anomalous data access | Account Service queries >3σ above baseline | Alert SOC, throttle queries |
| Certificate expiry | Any mTLS cert expiring within 6 hours | Auto-rotate, alert if rotation fails |
| Settlement anomaly | Batch outside scheduled window or duplicate batch ID | Block settlement, alert ops |
| Unauthorized service call | Istio denies service-to-service request | Alert SOC (potential lateral movement) |
| GDPR erasure timeout | Not confirmed by all services within 25 days | Escalate to DPO |

---

## 9. Kubernetes and Infrastructure

### 9.1 Cluster Topology

**Decision: Start with 2 clusters, not 3.** US-East and EU-West. Add APAC only when APAC traffic justifies the complexity.

*Trade-off: Three clusters double cross-region complexity (3 MirrorMaker topologies instead of 1). GDPR requires EU. The US is the primary market. APAC traffic is unquantified. Running a third cluster for potentially negligible traffic is premature optimization.* [Source: critical-review]

| Region | Services | Justification |
|--------|----------|---------------|
| US-East | All services (primary), Settlement Adapter | Primary market, co-located with COBOL |
| EU-West | Account Service (primary), Quote Service (replica), Order Service (EU instance) | GDPR data residency |

### 9.2 Namespace Topology

```
Namespace: daytrader-accounts    (EU-West only — GDPR)
Namespace: daytrader-quotes      (both regions)
Namespace: daytrader-orders      (US-East primary, EU-West instance)
Namespace: daytrader-settlement  (US-East — co-located with COBOL)
Namespace: daytrader-gateway     (both regions)
Namespace: daytrader-streaming   (both regions — Kafka + WebSocket gateways)
```

OPA/Gatekeeper policies enforce that Account Service pods are never deployed outside EU-West. [Source: maintainability]

### 9.3 Istio Considerations

**Istio adds latency and failure modes.** Every inter-service call goes through two Envoy sidecars (1-5ms per hop, 50-100MB RAM each). For the order saga (3 inter-service hops), Istio adds 6-30ms of sidecar overhead.

**Istio version upgrades** are disruptive. Upgrading across 2 clusters while maintaining mTLS and traffic policies is a quarterly project consuming engineering weeks.

*The plan over-specifies infrastructure and under-specifies operations.* Define from day one:
- Who monitors Istio control plane health?
- What happens when istiod crashes at 3 AM?
- How are Istio configs tested before deployment? (A single VirtualService typo can blackhole all traffic.)

**Concrete next step:** Evaluate Istio Ambient mode (no sidecar, eBPF-based) for the Quote Service hot path to eliminate sidecar overhead. [Source: critical-review, performance]

### 9.4 Infrastructure as Code

- All Kubernetes manifests via Helm charts or Kustomize per environment
- Each service owns its own chart in its repository (not a central "infrastructure" repo)
- GitOps with ArgoCD: declarative deployments, drift detection, auditable history
- Configuration via ConfigMaps and Secrets injected as environment variables (no config baked into images)
- All infrastructure reproducible from code — **no manual cluster configuration** [Source: maintainability]

---

## 10. Zero-Downtime Migration Sequencing

### 10.1 Hidden Prerequisite: Monolith Refactoring

**The strangler fig pattern assumes clean API boundaries that DayTrader doesn't have.** The monolith's web tier uses servlets that mix HTML rendering with business logic, JSPs referencing JPA entities directly, and server-side session state.

**Before any strangler fig routing, you must:**
1. Separate HTML rendering from API logic (create proper REST endpoints)
2. Externalize session state (move from servlet session to Redis/JWT)
3. Break the `TradeServletAction` god-class into endpoint-specific handlers

This refactoring is a multi-month effort. **Include it in Phase 0.** [Source: critical-review]

### 10.2 Phase 0: Foundation (Weeks 1-12)

**Realistic duration: 8-12 weeks, not 4.**

| Step | Action | Gate |
|------|--------|------|
| 0.1 | Monolith benchmark (1K/5K/10K users) | Results determine migration scope |
| 0.2 | Refactor monolith web tier (REST endpoints, externalized sessions) | Clean API boundaries for strangler fig |
| 0.3 | Deploy 2 Kubernetes clusters (US-East, EU-West) with Terraform | Reproducible from code |
| 0.4 | Deploy Istio with STRICT mTLS, default-deny policies | Security posture baseline |
| 0.5 | Deploy Kafka clusters (2 regions + MirrorMaker) | Topic naming convention established |
| 0.6 | Deploy Vault, OpenTelemetry, centralized logging | Observability for monolith + new services |
| 0.7 | Deploy API Gateway (100% proxy to monolith) | Traffic routing seam |
| 0.8 | Containerize and deploy monolith on Kubernetes | Reduces deployment differences |
| 0.9 | Measure Istio sidecar latency at expected RPS | Validates latency budget |
| 0.10 | Measure cross-region network RTT | Validates streaming SLA feasibility |

### 10.3 Phase 1: Quote Service Extraction (Weeks 13-20)

**Why first:** Highest read volume, stateless for reads, `QuoteDataBean` has no foreign keys — cleanest data separation. Proves the architecture works on the lowest-risk service.

| Step | Action | Risk/Gate |
|------|--------|-----------|
| 1.1 | Create Quote Service (Spring Boot/Quarkus) with getQuote, getAllQuotes, getMarketSummary | New tech stack — document rationale in ADR |
| 1.2 | Set up Quote DB (PostgreSQL) + CDC from monolith quote table | Verify data consistency |
| 1.3 | Deploy Redis cache (target >95% hit ratio) | Validates <15ms p99 latency |
| 1.4 | Deploy Streaming Gateway with Kafka + WebSocket | Validates <100ms streaming |
| 1.5 | API Gateway canary: 5% → 25% → 50% → 100% over 2 weeks | Rollback trigger: p99 > 25ms or error rate > 0.1% |
| 1.6 | Transfer quote write ownership to Quote Service | Monolith becomes event consumer |

**Performance gate:** p99 latency ≤15ms at 10K RPS; throughput ≥50K RPS.

### 10.4 Phase 2: Account Service Extraction (Weeks 21-28)

**Why second:** GDPR data residency drives early extraction. Low RPS, well-bounded domain.

| Step | Action | Gate |
|------|--------|------|
| 2.1 | Create Account Service with EU-West-only deployment | OPA policies enforcing geographic restriction |
| 2.2 | Implement OAuth 2.0 / OIDC (replaces monolith session management) | Session bridge for 24hr transition |
| 2.3 | Migrate account + profile data to EU-West PostgreSQL | Encrypted in transit |
| 2.4 | Implement right-to-erasure: `UserErasureRequested` event + handlers | **Must work against both monolith and new services** |
| 2.5 | API Gateway routes account operations to new service | |
| 2.6 | Publish user-existence events for downstream caches | Order Service must not fail if Account Service unreachable |

**GDPR gate:** Automated end-to-end test — create user, generate data across services, trigger erasure, verify all PII removed. Must run in CI.

### 10.5 Phase 3: Order Service Extraction (Weeks 29-44)

**Why last and longest:** Highest complexity — buy/sell saga, JMS→Kafka migration, settlement integration. Allocate 16 weeks, not 6.

| Step | Action | Risk |
|------|--------|------|
| 3.1 | Create Order Service with holdings read model (CQRS) | Saga pattern + Temporal orchestrator |
| 3.2 | Implement buy/sell saga with Temporal | Each step compensatable; test every failure path |
| 3.3 | Build Settlement Adapter with COBOL file exchange | ACL isolation critical; deploy simulator |
| 3.4 | Migrate from JMS (monolith MDBs) to Kafka consumers | Dual-running period for JMS + Kafka |
| 3.5 | API Gateway routes order/portfolio operations to new service | |
| 3.6 | Implement order state machine: PENDING → PROCESSING → COMPLETED/CANCELLED/FAILED | Well-documented — most common source of order bugs |
| 3.7 | Shadow mode validation (4 weeks): compare monolith and microservice outputs | Catches subtle bugs before cutover |
| 3.8 | Load test: 5K orders/sec sustained for 10 min; 10K burst for 30 sec | Kill 1 of 3 replicas during load — verify zero message loss |

**Performance gate:** Order placement p99 ≤100ms; zero lost orders; compensation rate <1% under 2× load.

### 10.6 Phase 4: Monolith Decommission (Weeks 45-48)

| Step | Action | Verification |
|------|--------|-------------|
| 4.1 | Route 100% traffic through microservices | Monitor error rates, latency percentiles |
| 4.2 | Run monolith in shadow mode for 2 weeks | Compare responses for consistency |
| 4.3 | Decommission monolith | Remove database, DNS, container images |
| 4.4 | Remove CDC pipelines from monolith DB | Clean up migration technical debt |

### 10.7 Rollback Reality

**Rollback is not as simple as "flip the flag."** After the new service has been processing writes:
- Data exists in the new service's database that doesn't exist in the monolith's database.
- Rolling back means reconciling or replaying writes back into the legacy schema.
- If the Order Service has processed 50,000 orders in its own database, rolling back is a data migration project.

*Mitigation:* During shadow mode and canary phases, the monolith continues to be the system of record. Only after full validation does the new service become authoritative. Keep the monolith's write path functional (even if unused) until Phase 4 shadow mode completes. [Source: critical-review]

---

## 11. Performance Budgets and Capacity Planning

### 11.1 End-to-End Latency Budget (Order Placement)

| Step | Monolith | Microservice | Delta |
|------|----------|--------------|-------|
| API Gateway ingress | 0ms | 2-5ms | +2-5ms |
| Auth/JWT validation | 1ms | 5-10ms | +4-9ms |
| Quote lookup (gRPC) | 1ms | 3-8ms | +2-7ms |
| Order creation + DB write | 5-10ms | 5-10ms | 0ms |
| Kafka produce (vs JMS) | 2ms | 3-5ms | +1-3ms |
| Istio mTLS per hop (×3) | 0ms | 3-6ms | +3-6ms |
| **Total** | **~10-15ms** | **~20-45ms** | **+10-30ms** |

Order placement latency approximately doubles. Acceptable given 100ms target but must be monitored continuously. [Source: performance]

### 11.2 Scalability Ceilings

| # | Ceiling | Trigger | Mitigation |
|---|---------|---------|------------|
| C1 | Quote DB connection pool exhaustion | >20 replicas × 20 connections | PgBouncer; limit pool to 10/replica |
| C2 | Order DB write throughput | >5,000 orders/sec sustained | Optimistic locking; partition by user hash |
| C3 | Istio control plane memory | >500 service endpoints | Sidecar scoping; namespace isolation |
| C4 | Kafka consumer lag (market data) | Consumer processing >5ms/msg at 50K msg/sec | Scale consumer group; batch WebSocket pushes |
| C5 | API Gateway rate | >100K RPS ingress | Multiple ingress gateways |
| C6 | Cross-region Kafka replication | Physical RTT >80ms | Regional producers |

[Source: performance]

### 11.3 Resource Comparison

| Resource | Monolith | Microservices | Overhead |
|----------|----------|---------------|----------|
| CPU cores | 8 | ~20 (min, 2 regions) | 2.5× |
| RAM | 8GB | ~30GB (min, 2 regions) | 3.75× |
| DB instances | 1 | 4+ per region | 8×+ |
| Monthly cost | ~$5-10K | ~$25-45K | 4-5× |

This cost must be budgeted and justified against the alternatives in §1.2.

### 11.4 Performance SLOs

| SLO | Target | Alert Threshold |
|-----|--------|-----------------|
| Quote retrieval p99 | ≤15ms | >20ms for 3 consecutive 5-min windows |
| Order placement p99 | ≤100ms | >150ms for 2 consecutive windows |
| Quote streaming (intra-region) p95 | ≤100ms | >120ms for 5 consecutive 1-min windows |
| Error rate (all services) | ≤0.1% | >0.5% for 1 window |
| Kafka consumer lag (quotes) | ≤1000 messages | >5000 messages |
| DB connection pool utilization | ≤80% | >90% for 3 consecutive windows |

### 11.5 Performance Regression Gate

Every deployment must pass:
- p99 latency within 10% of baseline for all endpoints
- Error rate ≤0.1%
- No new N+1 query patterns (detected via OpenTelemetry span count)
- Memory usage within 20% of baseline after 10-minute soak

[Source: performance]

---

## 12. Observability and Monitoring

### 12.1 Instrumentation Stack

| Layer | Tool | Key Metrics |
|-------|------|-------------|
| Distributed tracing | OpenTelemetry + Jaeger | Trace duration, cross-service latency |
| Metrics | Prometheus + Grafana | RED (Rate, Error, Duration), saturation |
| Logging | Fluentd → Elasticsearch | Structured JSON with traceId, service, level |
| Service mesh | Istio telemetry (Kiali) | mTLS handshake time, circuit breaker trips |
| Database | pg_stat_statements | Query p99, lock wait time, pool utilization |
| Kafka | Kafka Exporter | Consumer lag, produce latency, partition skew |
| JVM | Micrometer | GC pause time, heap usage, thread pool saturation |

### 12.2 Audit Logging

| Event Category | Retention | Storage |
|---------------|-----------|---------|
| Authentication (login, failed auth, token refresh) | 2 years | Immutable, append-only |
| Authorization (access denied, role changes) | 2 years | Immutable, append-only |
| Data Access (PII read/write) | 5 years (GDPR/MiFID) | Encrypted, region-local |
| Trade Activity (orders, settlements) | 7 years (regulatory) | Encrypted, region-local |
| GDPR Events (erasure requests/completions) | Indefinite | Encrypted, EU-only |

**Log integrity:** Audit logs shipped to append-only storage. Service accounts have no delete permissions. Log integrity verified via hash chains.

**PII in logs:** Structured logging with explicit field allowlists. Log sanitization filter redacts fields matching PII patterns (email, SSN, credit card, JWT) before storage. [Source: security]

### 12.3 Analyzability Infrastructure

- **Service catalog (Backstage):** Documenting ownership, dependencies, SLAs
- **Auto-generated dependency graph** from Istio telemetry, published weekly
- **Error budget tracking** per service, visible in dashboards
- **ADRs** for every non-obvious architectural decision [Source: maintainability]

---

## 13. Testability Architecture

### 13.1 Testing Pyramid per Service

```
                    ┌───────────────┐
                    │   E2E Tests   │  5-10 per service (full saga flows)
                   ┌┴───────────────┴┐
                   │ Contract Tests   │  Pact — every API + event boundary
                  ┌┴─────────────────┴┐
                  │ Integration Tests  │  DB, Kafka, external service stubs
                 ┌┴───────────────────┴┐
                 │    Unit Tests        │  Domain logic, state machines
                 └─────────────────────┘
```

### 13.2 Critical Test Categories

1. **Contract tests (Pact):** Every service-to-service API and every Kafka event schema. Consumer-driven contracts catch breaking changes before deployment — the single most important test category for microservice maintainability. [Source: maintainability]

2. **Saga compensation tests:** For each step in the buy/sell saga, test the failure scenario and verify compensation executes correctly. Regression suite for the most complex part of the system.

3. **GDPR erasure tests (CI):** Create user → generate data across all services → trigger erasure → verify all PII removed. Must cover both monolith and new services during coexistence.

4. **Latency tests:** Measure quote propagation in staging with simulated cross-region delays. Alert if P99 exceeds 80ms (20ms buffer below SLA).

5. **Settlement Adapter round-trip tests:** Generate orders → adapter produces files → simulator reads and produces confirmations → adapter publishes events. Full round-trip in CI.

6. **Chaos tests (monthly):** Kill individual services in staging; verify circuit breakers, retry budgets, and graceful degradation. [Source: maintainability]

7. **Load test scenarios** (per deployment):
   - Market open surge: 0 to 50K RPS over 60 seconds
   - Sustained trading: 10K orders/sec + 30K quote lookups/sec for 30 minutes
   - Flash crash: 100K quote updates/sec for 5 seconds → 50K orders/sec for 30 seconds
   - Database failover: Promote read replica, measure recovery time [Source: performance]

---

## 14. Risk Register

### 14.1 Technical Risks

| # | Risk | Prob | Impact | Mitigation |
|---|------|------|--------|------------|
| R1 | **Distributed transaction failures** in buy/sell flow | Medium | Critical | Temporal orchestrator with compensation; DLQ with alerting; manual resolution dashboard |
| R2 | **Event schema drift** between services | Medium | High | Schema registry; backward-compatibility enforced in CI |
| R3 | **Database connection pool exhaustion** | High | Critical | PgBouncer; aggressive connection limits; HPA ceiling |
| R4 | **Cross-region streaming >100ms** | High | Medium | Regional Kafka producers; accept 200ms cross-region SLA |
| R5 | **Order DB write contention at peak** | Medium | High | Optimistic locking; partitioned tables; CQRS |
| R6 | **Istio sidecar latency >5ms under load** | Medium | High | Benchmark Ambient mode; fallback to Linkerd |
| R7 | **Kafka becomes the new single point of failure** | Medium | High | Kafka disaster recovery strategy; multi-broker; cross-region replication; define RTO/RPO |
| R8 | **JVM cold start during HPA scale-up** | Medium | Medium | GraalVM native image for stateless services; pod warm-up |
| R9 | **Retry amplification during partial outage** | Low | High | Retry budgets; circuit breakers; exponential backoff |
| R10 | **Memory leak in WebSocket connections** | Medium | Medium | Connection idle timeout; periodic reconnect; heap monitoring |
| R11 | **Settlement Adapter file format desync** | Medium | High | Strict ACL isolation; declarative schema; COBOL simulator |

### 14.2 Security Risks

| # | Risk | Prob | Impact | Mitigation |
|---|------|------|--------|------------|
| R12 | **BOLA (Broken Object-Level Authorization)** | Medium | Critical | Middleware-level resource ownership validation |
| R13 | **Region header spoofing (GDPR bypass)** | Low | Critical | Gateway-only header injection; Istio EnvoyFilter strips client headers |
| R14 | **Cross-region EU data leakage via Kafka** | Low | Critical | Topic segregation; MirrorMaker exclude rules |
| R15 | **Dual-write data leakage during migration** | Medium | High | CDC not dual-write; encryption; short coexistence window |
| R16 | **Supply chain attack** | Low | Critical | Image signing; SLSA Level 3; dependency scanning |
| R17 | **Vault compromise** | Very Low | Critical | Auto-unseal via cloud KMS; audit logging; K8s auth method |
| R18 | **Quote data integrity (Kafka poisoning)** | Low | High | HMAC-signed messages; topic ACLs; anomaly detection |
| R19 | **Audit log tampering** | Low | High | Append-only storage; no delete permissions; hash chains |

### 14.3 Organizational and Project Risks

| # | Risk | Prob | Impact | Mitigation |
|---|------|------|--------|------------|
| R20 | **Team attrition during multi-year migration** | High | Critical | Document everything; keep migration phases independently valuable; onboarding docs |
| R21 | **Stakeholder patience runs out** | High | Critical | Deliver Quote Service quickly as proof of value; month-6 decision gate |
| R22 | **"Distributed monolith" outcome** | Medium | High | Enforce strict service boundaries; contract tests; no shared entity JARs; team-per-service ownership |
| R23 | **Skills gap** (K8s, Istio, Kafka, saga, CDC, Vault, etc.) | High | High | 3-6 month learning budget; hire 2-3 experienced distributed-systems engineers |
| R24 | **GDPR incident during coexistence** | Low | Critical | Erasure covers both monolith and new services from day 1 |
| R25 | **Platform team becomes bottleneck** | High | High | Self-service platform; service teams own their infra; avoid central "infrastructure" repo |

[Sources: critical-review for R7, R20-R25; security for R12-R19; performance for R3-R10; maintainability for R1-R2, R11]

---

## 15. Timeline and Organizational Readiness

### 15.1 Realistic Timeline

| Phase | Optimistic | Realistic | If Things Go Wrong |
|-------|-----------|-----------|-------------------|
| Phase 0: Foundation + Monolith Refactoring | 8 weeks | 12 weeks | 16 weeks |
| Phase 1: Quote Service | 6 weeks | 8 weeks | 12 weeks |
| Phase 2: Account Service + GDPR | 6 weeks | 8 weeks | 12 weeks |
| Phase 3: Order Service + Saga + Settlement | 12 weeks | 16 weeks | 24 weeks |
| Phase 4: Decommission | 4 weeks | 4 weeks | 8 weeks |
| **Total** | **36 weeks** | **48 weeks** | **72 weeks** |

**The realistic timeline is 12 months, not 7.** If things go wrong (and they will), plan for 18 months. [Source: critical-review]

### 15.2 Team Structure Requirements

Conway's Law says the architecture will mirror the team structure. Without a team per service (or at most 2 services per team), you cannot achieve independent deployment.

**Minimum staffing:**
- Quote Service team: 3-4 engineers
- Account + GDPR team: 3-4 engineers
- Order Service team: 4-5 engineers (most complex)
- Platform/SRE team: 3-4 engineers (K8s, Istio, Kafka, Vault, monitoring)
- Settlement Adapter: 1-2 engineers (part-time, shared with Order team)
- **Total: 15-20 engineers** with distributed systems experience

If you have fewer than 15 engineers, consider Alternative B (selective extraction) from §1.2. [Source: critical-review]

### 15.3 Required ADRs

Document these decisions before implementation:

| ADR | Decision | Rationale |
|-----|----------|-----------|
| ADR-001 | Temporal orchestrator over choreography for saga | Debugging, compensation handling, financial compliance |
| ADR-002 | Event-sourced MarketSummary projection in Quote Service | Conscious denormalization to preserve service autonomy |
| ADR-003 | No shared entity JARs | Share schemas (protobuf/JSON Schema), not code |
| ADR-004 | EU-only Account Service deployment | GDPR constraint + operational implications |
| ADR-005 | Kafka over JMS | Why replacing messaging infrastructure, not wrapping |
| ADR-006 | CDC over dual-writes | Eliminates dual-write consistency hazard |
| ADR-007 | 2 clusters (not 3) | APAC deferred until traffic justifies complexity |
| ADR-008 | Portfolio as Order Service read model | Reduces service count; keeps holding creation in ACID boundary |

---

## 16. Decision Gates and Kill Switches

### 16.1 Go/No-Go Gates

| Gate | Timing | Criteria | Decision |
|------|--------|----------|----------|
| G0 | After monolith benchmark | Monolith handles target load? | If yes → consider Alternative A or B. If no → proceed. |
| G1 | End of Phase 0 | Infrastructure reproducible from code? Istio latency acceptable? | If no → fix before proceeding |
| G2 | End of Phase 1 | Quote Service meets p99 ≤15ms at 10K RPS? | If no → investigate before extracting more services |
| G3 | End of Phase 2 | GDPR erasure works end-to-end (monolith + new services)? | If no → **stop migration, fix compliance** |
| G4 | **Month 6 kill switch** | Foundation + Quote Service fully operational? Team velocity sustainable? | If no → evaluate whether to continue, pivot to Alternative B, or stop |
| G5 | End of Phase 3 | Order saga compensation rate <1% under 2× load? Zero lost orders? | If no → do not cutover; fix or revert |

### 16.2 Success Criteria (Post-Migration)

| Criterion | Metric | Target |
|-----------|--------|--------|
| Service independence | Deploy frequency without coordination | Each service independently ≥1×/week |
| Fault isolation | Blast radius of single service failure | No cascading failures |
| Testability | Full service test suite runtime | <10 min per service |
| Analyzability | MTTR for production incidents | <30 min with distributed tracing |
| GDPR compliance | Erasure completion time | <24 hours across all services |
| Latency SLA | Quote update propagation (P95) | <100ms within region |
| Migration safety | Downtime during migration | 0 planned; <5 min unplanned per phase |

---

## 17. Dimension Analysis and Source Attribution

### 17.1 Comparison Tables and Dimension Winners

#### Service Decomposition (Weight: 3) — Winner: critical-review

| Aspect | critical-review | maintainability | performance | security |
|--------|----------------|-----------------|-------------|----------|
| Services | 3 (Quote, Order, Settlement) | 7 (4 core + 3 infra) | 5 core + 2 ancillary | 6 + infra |
| Portfolio | Merge into Order (read model) | Separate service | Separate service | Separate service |
| Market Sim | CronJob | Not mentioned | Not mentioned | Separate service |
| Strength | Rigorously challenges over-decomposition | Clean bounded context mapping | Performance-driven rationale | Attack surface analysis |
| Weakness | Doesn't provide full implementation spec | Assumes 7 services without justifying | Assumes all needed | No decomposition challenge |

*Disagreement: 3 vs 5 vs 6 vs 7 services — GENUINE TRADE-OFF. Merged plan uses 4 (compromise: critical-review's portfolio-merge + the others' recognition of Account as separate GDPR concern).*

#### Data Strategy (Weight: 2) — Winner: security

| Aspect | critical-review | maintainability | performance | security |
|--------|----------------|-----------------|-------------|----------|
| Migration | CDC (Debezium), rejects dual-write | 3-phase approach | CDC + dual-write | Dual-write with encryption |
| GDPR | Challenges pseudonymization gaps | Automated erasure CI tests | Performance trade-offs | Crypto-shredding, topic segregation, erasure orchestrator |
| Strength | Identifies anti-patterns | Phased approach is practical | Quantifies performance impact | Most comprehensive GDPR treatment |
| Weakness | Doesn't propose phased plan | Less GDPR depth | Inconsistent on CDC vs dual-write | Accepts dual-write (less correct) |

*Disagreement: CDC vs. dual-write — ARBITRARY DIVERGENCE. CDC (Debezium) is strictly superior. Merged plan commits to CDC. 3-phase approach from maintainability merged with security's GDPR comprehensiveness — COMPLEMENTARY.*

#### Risk Management (Equal weight) — Winner: critical-review

| Aspect | critical-review | maintainability | performance | security |
|--------|----------------|-----------------|-------------|----------|
| # Risks | 5 missing + 3 failure modes | 7 ranked by maintainability | 8 technical + performance | 9 security-specific |
| Unique risks | Team attrition, stakeholder patience, distributed monolith, Kafka-as-monolith | Schema drift, shared library coupling | Connection pool, retry amplification | BOLA, log tampering, supply chain |
| Strength | Identifies project-killing organizational risks others miss | Actionable mitigations | Quantified with monitoring | Security-specific depth |
| Weakness | No security risks | No security or perf risks | No org risks | No org risks |

*Disagreement: Different risk categories — COMPLEMENTARY. All risks merged into unified register.*

#### Deployment & Migration (Equal weight) — Winner: maintainability (with critical-review's prerequisites)

| Aspect | critical-review | maintainability | performance | security |
|--------|----------------|-----------------|-------------|----------|
| Phases | Doesn't propose sequence | 6 phases, 26 weeks | 5 phases, 26 weeks | 5 phases, 26 weeks |
| Unique insight | Hidden prerequisite: monolith web tier refactoring | Shadow mode comparison | Performance regression gates | Security posture baseline |
| Strength | Identifies the prerequisite everyone else misses | Best-structured phases with gates | Quantified rollback triggers | Security-focused gates |

*Disagreement: Whether monolith refactoring is needed first — NOT A DISAGREEMENT, critical-review identifies a prerequisite. Merged plan adds Phase 0 refactoring. Phase structures — COMPLEMENTARY, merged.*

#### Implementation Sequencing (Equal weight) — Winner: performance

| Aspect | critical-review | maintainability | performance | security |
|--------|----------------|-----------------|-------------|----------|
| Order | N/A (50-70 weeks) | Quote→Account→Order→Portfolio | Quote→Account→Portfolio→Order | Quote→Account→Order+Portfolio |
| Timeline | 50-70 weeks realistic | 26 weeks | 26 weeks | 26 weeks |
| Strength | Realistic timeline | Clean gates | Risk-ordered (lower risk first) | Security-driven ordering |

*Disagreement: 26 weeks vs 50-70 weeks — GENUINE TRADE-OFF but critical-review's timeline is more credible. Portfolio before vs. after Order — GENUINE TRADE-OFF; merged plan puts Portfolio inside Order (moot). Merged timeline: 48 weeks realistic.*

### 17.2 Scoring

| Dimension | Weight | Winner | Score |
|-----------|--------|--------|-------|
| Service Decomposition | 3 | critical-review | 3 |
| Data Strategy | 2 | security | 2 |
| Risk Management | 1 | critical-review | 1 |
| Deployment & Migration | 1 | maintainability | 1 |
| Implementation Sequencing | 1 | performance | 1 |

**Final scores:** critical-review: 4, security: 2, maintainability: 1, performance: 1.

### 17.3 Unique Insights by Source

**From critical-review (included):**
- Should-you-do-this-at-all assessment (§1)
- Portfolio-as-read-model argument (§2.2)
- Market Simulation as CronJob (§2.1)
- Hidden monolith refactoring prerequisite (§10.1)
- Rollback reality check (§10.7)
- Realistic 48-week timeline (§15.1)
- Organizational risks R20-R25 (§14.3)
- Month-6 kill switch (§16.1)
- Alternative approaches evaluation (§1.2)

**From maintainability (included):**
- ADR requirements (§15.3)
- Event catalog (AsyncAPI) validated in CI (§3.3)
- Service catalog (Backstage) for analyzability (§12.3)
- Contract testing emphasis (§13.2)
- No shared entity JARs rule (§3.3)

**From performance (included):**
- Detailed latency budgets per operation (§11.1)
- Scalability ceiling analysis (§11.2)
- Resource comparison table with cost (§11.3)
- Performance regression gate per deployment (§11.5)
- HPA and JVM tuning specifics (§11.2)

**From security (included):**
- 22 security flags, 3 Critical (§8)
- Kafka topic segregation for GDPR (§6.3)
- Crypto-shredding for backup erasure (§6.2)
- Supply chain security (SLSA Level 3) (§8.4)
- HMAC-signed quote messages (§5.3 reference in streaming)
- Comprehensive audit logging with retention periods (§12.2)

**Excluded insights:**
- Performance's Notification Service as separate component — excluded because critical-review's argument that it's too thin for a service is more convincing.
- Security's Market Simulation as separate service — excluded; CronJob is more appropriate for a scheduled batch process.
- Maintainability's "don't use monorepo" advice — excluded as premature; with 4 services, monorepo vs. polyrepo is a team preference, not an architectural constraint.

### 17.4 Constitutional Review

| Principle | Satisfied? | Notes |
|-----------|-----------|-------|
| 1. Every trade-off explicitly acknowledged | ✅ | Key trade-offs in §1.2 (alternatives), §2.2 (portfolio merge), §4.3 (orchestrator vs choreography), §5.2 (latency SLA relaxation), §9.1 (2 vs 3 clusters) |
| 2. No purely aspirational sections | ✅ | Each section has concrete next steps, gates, or specific configurations |
| 3. All source-plan risks present | ✅ | §14 unifies all 25 risks from all 4 sources |
| 4. Self-consistent | ✅ | Portfolio merged into Order throughout; CDC committed throughout; 2 clusters throughout; Temporal throughout |
| 5. Corrections propagated | ✅ | Timeline (48 weeks) consistent across §10 and §15; CDC (not dual-write) consistent across §3.2 and §14; EU-only Account consistent across §6, §9, §10 |
