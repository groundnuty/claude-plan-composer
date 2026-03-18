# Plan

## DayTrader 7 Monolith-to-Microservices Migration Plan
**Version**: 1.0 | **Date**: 2026-03-18 | **Classification**: Internal

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Service Decomposition](#2-service-decomposition)
3. [Data Strategy](#3-data-strategy)
4. [Deployment Architecture](#4-deployment-architecture)
5. [Migration Approach (Strangler Fig)](#5-migration-approach-strangler-fig)
6. [Real-Time Streaming Architecture](#6-real-time-streaming-architecture)
7. [GDPR Compliance Strategy](#7-gdpr-compliance-strategy)
8. [COBOL Settlement Integration](#8-cobol-settlement-integration)
9. [Security Analysis — Confidentiality, Integrity, Authentication, Accountability](#9-security-analysis)
10. [Risk Register and Mitigation](#10-risk-register-and-mitigation)
11. [Implementation Sequencing](#11-implementation-sequencing)
12. [Appendix: Architecture Decisions](#12-appendix-architecture-decisions)

---

## 1. Executive Summary

This plan describes the incremental decomposition of the Apache DayTrader 7 monolith into independently deployable microservices running on Kubernetes with an Istio service mesh. The migration follows the **Strangler Fig pattern**: new services are built and routed incrementally while the monolith continues to handle unextracted traffic. At no point is the platform fully offline.

Five primary constraints drive the design beyond standard decomposition:

| Constraint | Key Implication |
|---|---|
| Real-time market data streaming | Dedicated Quote Streaming service with sub-100ms regional fan-out |
| GDPR / EU data residency | Topology-aware data placement, erasure orchestration service |
| COBOL settlement adapter | Anti-corruption layer with file-exchange protocol bridge |
| Zero-downtime migration | Strangler Fig + feature flags + dual-write during cutover |
| Kubernetes + Istio | mTLS mesh, circuit breakers, OTEL tracing mandatory from day 1 |

---

## 2. Service Decomposition

### 2.1 Domain Boundary Analysis

DayTrader 7's `daytrader-ee7-ejb` EJB layer maps to the following bounded contexts:

| Bounded Context | Entities Owned | Volatility | Scale Driver |
|---|---|---|---|
| Account Service | `AccountDataBean`, `AccountProfileDataBean` | Low | Registration spikes |
| Portfolio Service | `HoldingDataBean` | Medium | Trade completion events |
| Quote Service | `QuoteDataBean` | **Very High** | Market-hours read traffic |
| Order Service | `OrderDataBean` | **High** | Trading hours write traffic |
| Market Simulation Service | `MarketSummaryDataBean` | Medium | Scheduled simulation jobs |
| Settlement Adapter Service | (stateless; proxies COBOL) | Low | End-of-day batch |
| Notification Service | Email / in-app alerts | Low | Order status changes |

### 2.2 Target Service Inventory

```
┌─────────────────────────────────────────────────────────────────────┐
│                         API Gateway (Istio Ingress + Kong/APISIX)   │
└──────────┬──────────┬──────────┬──────────┬──────────┬─────────────┘
           │          │          │          │          │
     ┌─────▼─┐  ┌─────▼─┐ ┌─────▼─┐ ┌─────▼─┐ ┌─────▼──────────┐
     │Account│  │Quote  │ │Order  │ │Portf. │ │Market Sim      │
     │Service│  │Service│ │Service│ │Service│ │Service         │
     └───┬───┘  └───┬───┘ └───┬───┘ └───┬───┘ └────────────────┘
         │          │         │          │
         └──────────┴────┬────┴──────────┘
                         │  Event Bus (Kafka)
                    ┌────▼────────────┐
                    │Settlement Adapter│  ←→  COBOL System (file exchange)
                    └─────────────────┘
```

### 2.3 Service Responsibilities

**Account Service**
- REST API: CRUD on accounts and profiles
- Owns: user credentials (hashed), contact data, account balances
- Emits: `AccountCreated`, `AccountUpdated`, `AccountClosed` events
- GDPR controller for personal data

**Quote Service**
- REST + WebSocket/SSE API: real-time and snapshot quotes
- Owns: current price, volume, market cap per ticker
- Publishes: `QuoteUpdated` events to Kafka topic `market.quotes`
- Stateless read path — cache-heavy (Redis Cluster per region)

**Order Service**
- REST API: buy/sell order placement and status tracking
- Owns: `OrderDataBean` lifecycle (open → processing → completed/cancelled)
- Consumes: `QuoteUpdated` (for fill-price capture)
- Emits: `OrderPlaced`, `OrderCompleted`, `OrderCancelled`
- Highest write throughput service; must be horizontally scalable

**Portfolio Service**
- REST API: holdings queries, P&L calculations
- Owns: `HoldingDataBean` records
- Consumes: `OrderCompleted` to update holdings
- Read-heavy; eventual consistency from Order Service acceptable

**Market Simulation Service**
- Scheduled job: generates random quote fluctuations during bench runs
- Not user-facing; internal only
- Calls Quote Service write API (admin-authenticated)

**Settlement Adapter Service**
- Bridges Kafka `OrderCompleted` stream to COBOL fixed-width file protocol
- Runs as a Kubernetes CronJob for batch schedule compatibility
- Stateless; idempotent file generation

**Notification Service**
- Consumes domain events; sends email/push notifications
- No persistent PII storage beyond transient delivery state

---

## 3. Data Strategy

### 3.1 Database per Service

Each service owns its schema and database instance. No cross-service direct SQL joins. Integration is exclusively through:
1. Synchronous REST calls (for query-time data composition)
2. Asynchronous Kafka events (for state propagation)

| Service | Database | Rationale |
|---|---|---|
| Account | PostgreSQL (primary + replica) | ACID compliance for financial data |
| Quote | TimescaleDB + Redis | Time-series quotes; low-latency reads |
| Order | PostgreSQL | ACID, audit trail mandatory |
| Portfolio | PostgreSQL | Eventual consistency from events acceptable |
| Market Sim | PostgreSQL (embedded / shared dev only) | Low criticality |
| Settlement Adapter | No persistent store | File-based + Kafka offset tracking |

### 3.2 Data Migration Approach

**Phase 1 (Parallel Writes)**: Monolith continues writing to the legacy schema. New services write to their own schemas via CDC (Debezium on the legacy DB). New service reads are validated against monolith reads via shadow-mode comparison.

**Phase 2 (Read Cutover)**: Traffic routed to new services for reads. Monolith continues writes. Inconsistency window is bounded and monitored.

**Phase 3 (Write Cutover)**: New services become write owners. Monolith reads from new service APIs. Legacy schema becomes read-only then decommissioned.

**Phase 4 (Legacy Decommission)**: Legacy schema dropped after a validation window.

### 3.3 Eventual Consistency Boundaries

| Boundary | Consistency Model | Max Lag SLA |
|---|---|---|
| Order → Portfolio | Eventual (Kafka consumer) | 2 seconds |
| Quote → Order (fill price) | Strong (synchronous read at placement time) | < 50ms |
| Account → Portfolio | Eventual | 5 seconds |

### 3.4 Regional Data Partitioning (GDPR)

EU user data (accounts, orders, portfolios) must reside exclusively in EU-West Kubernetes cluster. This is enforced at the data layer:
- Account Service: `eu_resident` boolean flag; EU records use EU-West PostgreSQL instance
- Order Service: routes writes to regional DB based on account's `region` claim in JWT
- Cross-region queries disallowed for EU data except for anonymized aggregates

---

## 4. Deployment Architecture

### 4.1 Kubernetes Cluster Topology

Three regional clusters, each an independent Istio mesh with cross-cluster mesh federation:

```
US-East Cluster          EU-West Cluster          APAC Cluster
├── All services         ├── All services          ├── All services
├── US user data         ├── EU user data (GDPR)   ├── APAC user data
├── Quote cache (US)     ├── Quote cache (EU)      ├── Quote cache (APAC)
└── Settlement Adapter   └── (no settlement)       └── (no settlement)
```

**Quote data replication**: Quotes are not PII and can replicate freely across regions. A Kafka MirrorMaker 2 replication topology fans out `market.quotes` from a primary US-East Kafka cluster to EU-West and APAC within the 100ms latency budget.

### 4.2 Istio Configuration

**mTLS**: `PeerAuthentication` set to `STRICT` across all namespaces. No plaintext inter-service communication permitted.

**Circuit Breakers** (`DestinationRule`):
```yaml
# Example for Order Service
trafficPolicy:
  outlierDetection:
    consecutiveGatewayErrors: 5
    interval: 10s
    baseEjectionTime: 30s
  connectionPool:
    http:
      http2MaxRequests: 1000
      pendingRequests: 100
```

**Retry policies**: Configured per service; Order Service retries are idempotency-key gated to prevent duplicate orders.

**Distributed Tracing**: Envoy sidecars emit OTLP spans to a regional OpenTelemetry Collector, forwarded to a central Jaeger/Tempo backend. Sampling rate: 100% for errors, 5% for successful calls (adjustable).

### 4.3 Health Checks

All services expose:
- `/health/live` — liveness (JVM alive, no deadlock)
- `/health/ready` — readiness (DB connection pool warm, Kafka consumer lag < threshold)
- `/metrics` — Prometheus format for HPA and alerting

---

## 5. Migration Approach (Strangler Fig)

### 5.1 Traffic Routing via Istio VirtualService

The API gateway and Istio `VirtualService` resources handle traffic splitting. The monolith runs as a legacy deployment in the mesh during transition.

```
Phase A: 100% monolith
Phase B: 10% new service / 90% monolith (canary)
Phase C: 50% / 50% (shadow + live validation)
Phase D: 100% new service / 0% monolith
```

Each transition gate requires:
- Error rate < 0.1% on new service
- p99 latency ≤ monolith p99 + 20%
- Zero data divergence in shadow comparison

### 5.2 Feature Flags

A lightweight feature-flag service (or environment ConfigMap) controls per-feature routing. Flags are scoped to `(service, user_cohort, region)`. EU users can be excluded from flag rollouts pending DPO sign-off.

### 5.3 Dual-Write Period

During phases B/C, the monolith writes to the legacy schema AND publishes change events. New services consume events via Debezium CDC. The Portfolio and Account services validate their state matches legacy via reconciliation jobs running every 5 minutes. Discrepancies trigger alerts and rollback.

### 5.4 Extraction Order (Dependency-Driven)

Extract in reverse dependency order (lowest coupling first):

1. **Market Simulation Service** — pure outbound, no inbound dependencies
2. **Quote Service** — read-heavy, high value, bounded interface
3. **Account Service** — foundational, but enables GDPR isolation early
4. **Portfolio Service** — depends on Orders (use events)
5. **Order Service** — highest risk, last to cut over
6. **Settlement Adapter** — can be built in parallel (no monolith coupling)
7. **Notification Service** — event-driven, no blocking dependencies

---

## 6. Real-Time Streaming Architecture

### 6.1 Quote Update Pipeline

```
Market Feed Ingestor (US-East)
  └─► Kafka topic: market.quotes (US-East)
        ├─► Quote Service (US-East) → Redis cache → WebSocket fan-out
        ├─► Kafka MirrorMaker 2 ──► market.quotes (EU-West)
        │     └─► Quote Service (EU-West) → Redis cache → WebSocket fan-out
        └─► Kafka MirrorMaker 2 ──► market.quotes (APAC)
              └─► Quote Service (APAC) → Redis cache → WebSocket fan-out
```

**Latency budget breakdown** (target: < 100ms within region):
- Kafka produce + replicate to regional broker: ~10ms
- Quote Service consumer processing: ~5ms
- Redis write: ~2ms
- WebSocket push to client: ~20ms (p99 within region)
- Total budget consumption: ~37ms (healthy margin)

Inter-region replication (US-East → EU-West via MirrorMaker 2 over dedicated Kafka inter-cluster link): ~60–80ms additional. The 100ms SLA applies *within* a region, not cross-region.

### 6.2 WebSocket / SSE Management

Quote Service exposes:
- `GET /quotes/{symbol}/stream` (SSE) — for REST-friendly clients
- `WS /quotes/stream?symbols=IBM,AAPL` — multiplexed WebSocket

Connections are handled by dedicated WebSocket pods (separate from REST pods) to prevent head-of-line blocking. Istio handles load balancing at the TCP level for WebSocket upgrades.

---

## 7. GDPR Compliance Strategy

### 7.1 Data Residency Enforcement

**Account Service** is the GDPR data controller. At account registration:
- EU-resident flag set from IP geolocation + explicit user declaration
- EU accounts stored only in EU-West PostgreSQL (enforced by application-level routing + DB-level row security)
- Kubernetes `NodeAffinity` and `PodAntiAffinity` ensure EU-West pods do not run outside the EU region

**Cross-border data movement**: Quote data (non-PII) flows freely. Order and holding data for EU users remains in EU-West; aggregated, anonymized analytics may be replicated.

### 7.2 Right to Erasure Implementation

A dedicated **Data Erasure Orchestrator** (internal service, not user-facing) handles GDPR Article 17 requests:

```
DELETE /internal/gdpr/erasure/{userId}
  → Account Service:  anonymize profile fields, nullify PII columns
  → Order Service:    replace user identifiers with pseudonym token
  → Portfolio Service: replace user identifiers with pseudonym token
  → Notification Service: purge all delivery records
  → Kafka:            produce tombstone message on user-keyed compacted topics
  → Audit log:        immutable erasure completion record (without PII)
  → Response:         202 Accepted + erasure job ID (completed within 30 days per GDPR)
```

**Implementation details**:
- Each service exposes an internal erasure endpoint (not exposed externally)
- Erasure is **pseudonymization** for order records (required for financial audit trail under EU accounting law — conflicts with GDPR resolved per recital 65, legitimate legal obligation)
- Backup retention: Backups are encrypted; EU user backups are tagged and excluded from restore-for-other-purposes workflows. Backups expire per retention schedule (max 90 days)
- Erasure is saga-orchestrated with compensating transactions if any step fails

### 7.3 Data Minimization

- Account Service does not forward full profile objects to other services; only `accountId` + `region` claim in JWT
- Quote Service collects no PII
- Kafka consumer groups must not log message payloads containing PII (enforced via linting rules in CI)

---

## 8. COBOL Settlement Integration

### 8.1 Architecture Overview

The COBOL settlement system is treated as an immutable external system. The Settlement Adapter Service acts as an anti-corruption layer:

```
Order Service
  └─► Kafka topic: orders.completed
        └─► Settlement Adapter Service (Kubernetes CronJob)
              ├─► Aggregates completed orders for settlement window
              ├─► Generates fixed-width COBOL input file (EBCDIC or ASCII per spec)
              ├─► Deposits file to shared volume or SFTP endpoint
              └─► COBOL system processes file (batch)
                    └─► Produces settlement result file
                          └─► Settlement Adapter ingests result
                                └─► Emits: SettlementCompleted events → Order/Portfolio
```

### 8.2 File Exchange Protocol

- **Input file format**: Fixed-width records, configurable field layout (stored in ConfigMap, not hardcoded)
- **Output file**: Settlement confirmations + rejected trade records
- **Transport**: SFTP to a demilitarized zone volume, or Kubernetes `PersistentVolume` with access restricted to the adapter pod and the COBOL host via NFS
- **Schedule**: CronJob runs at `0 18 * * 1-5` (6 PM on trading days) to produce end-of-day file; result ingestion at `0 07 * * 2-6`
- **Idempotency**: Each settlement file includes a UUID batch ID; duplicate files are rejected by a deduplication check against a processed-batch table

### 8.3 Failure Handling

- If the COBOL system fails to produce a result file within the SLA window, the adapter raises a `SettlementDelayed` alert
- Orders remain in `SETTLEMENT_PENDING` state; Portfolio service treats such orders as not-yet-applied
- Manual intervention runbook is documented for next-day re-runs

---

## 9. Security Analysis

> **Focus**: Confidentiality, Integrity, Authentication, Accountability — attack surfaces, access control gaps, and data-protection risks.

### 9.1 Attack Surface Inventory

| Attack Surface | Exposed To | Risk Level |
|---|---|---|
| API Gateway (external ingress) | Internet | **CRITICAL** |
| Inter-service REST calls (internal mesh) | Compromised pod / lateral movement | HIGH |
| Kafka brokers | Internal services | HIGH |
| PostgreSQL instances | Internal services | HIGH |
| SFTP / file exchange (COBOL boundary) | COBOL host | HIGH |
| WebSocket connections (Quote streaming) | Internet clients | MEDIUM |
| Kubernetes API server | Cluster operators | **CRITICAL** |
| OpenTelemetry Collector | Internal mesh | MEDIUM |
| Redis caches | Internal services | MEDIUM |
| CI/CD pipeline | Developer machines + registry | HIGH |

---

### 9.2 Confidentiality

#### 9.2.1 Data in Transit
- **mTLS mandatory** across all Istio-meshed services (`PeerAuthentication: STRICT`). Any pod without a sidecar is blocked by default `NetworkPolicy`.
- **TLS 1.3 minimum** on all external-facing ingresses. TLS 1.0/1.1 disabled. Cipher suite restricted to AEAD ciphers.
- **WebSocket upgrades**: TLS enforced; `wss://` only. Istio passthrough mode with TLS origination at the sidecar.
- **SFTP for COBOL file exchange**: SFTP over SSH with host key pinning. File contents encrypted at rest using AES-256 before writing to shared volume.

#### 9.2.2 Data at Rest
- PostgreSQL: encryption at rest via cloud provider KMS (AWS RDS / Azure PostgreSQL) or LUKS on self-hosted nodes.
- Redis: TLS + AUTH. Sentinel/Cluster mode with per-key encryption for PII-adjacent caches (e.g., session tokens).
- Kafka: broker-level encryption at rest; topic-level ACLs.

#### 9.2.3 Gaps and Flags

> **FLAG — Sensitive data in Kafka payloads**: Order events may contain `accountId`, symbol, quantity, and price. If a Kafka consumer is compromised, all historical topic data is exposed. **Mitigation**: Apply field-level encryption (FLE) on PII fields within Kafka messages using a shared key managed via HashiCorp Vault. Alternatively, use a reference-only pattern (emit only `orderId`; consumers query the Order Service for full details).

> **FLAG — Log scrubbing**: OpenTelemetry traces and application logs must not capture PII (account numbers, names, order amounts). Missing log-scrubbing middleware is a common gap. **Mitigation**: Enforce a structured logging policy with a deny-list filter for PII field names applied at the OpenTelemetry SDK layer before export.

> **FLAG — Quote Redis cache exposure**: Redis does not contain PII, but a misconfigured Redis AUTH or absent `NetworkPolicy` would allow any pod in the cluster to read/write quote data, enabling market manipulation (integrity attack, not just confidentiality). **Mitigation**: Restrict Redis access with Kubernetes `NetworkPolicy` to Quote Service pods only.

---

### 9.3 Integrity

#### 9.3.1 Order Processing Integrity
- Order Service enforces **idempotency keys** on all buy/sell endpoints. Duplicate submissions within a 24-hour window return the original response without double-processing.
- **Optimistic locking** (database version column) prevents race conditions on account balance deductions.
- Order state machine enforced in code + DB check constraints: only valid transitions allowed (e.g., `OPEN → PROCESSING → COMPLETED`; no direct `OPEN → COMPLETED`).

#### 9.3.2 Settlement File Integrity
- Generated COBOL input files are SHA-256 hashed and the hash stored in a `settlement_files` audit table.
- The Settlement Adapter verifies the result file's expected record count matches submitted orders before emitting `SettlementCompleted` events.

> **FLAG — COBOL file tampering**: Fixed-width files on a shared SFTP server or NFS volume are a high-integrity-risk surface. If an attacker gains access to the shared volume, they could modify settlement files to alter trade records. **Mitigation**: (1) Sign files with HMAC-SHA256 using a shared secret exchanged out-of-band with the COBOL system owner. (2) SFTP directory permissions: write-only for the adapter, read-only for the COBOL host — no modification permitted after write. (3) Immutable file naming: `settlement-{batchId}-{timestamp}.dat`; COBOL system rejects re-used names.

> **FLAG — Kafka message injection**: Without producer authentication, any internal pod could publish fabricated `OrderCompleted` events that cause Portfolio Service to incorrectly record holdings. **Mitigation**: Enable Kafka ACLs with SASL/SCRAM or mTLS. Only the Order Service pod's service account is authorized to produce to `orders.completed`. Kafka Schema Registry with Avro enforces message schema, blocking malformed events.

#### 9.3.3 API Input Validation
- All REST endpoints enforce strict JSON schema validation (JSR 380 Bean Validation or equivalent).
- Numeric fields (order quantity, price) validated for positive non-zero values and maximum bounds.
- Ticker symbols validated against a known whitelist maintained in Quote Service.

> **FLAG — Mass assignment / over-posting**: If Account or Order services use ORM entities directly as request DTOs, attacker-supplied extra fields (e.g., `accountBalance`, `orderStatus`) could be persisted. **Mitigation**: Enforce separate DTO and entity classes; never use JPA entities as REST request/response objects.

---

### 9.4 Authentication

#### 9.4.1 External Authentication (User-Facing)
- **OAuth 2.0 + OIDC** via a dedicated Identity Provider (Keycloak or Auth0).
- JWTs issued with short expiry (15 minutes) + refresh tokens (24 hours, rotated on use).
- JWT contains: `sub` (accountId), `region` (US/EU/APAC), `roles` (trader, admin, readonly), `jti` (for revocation).
- The API Gateway validates JWT signatures on every request using the IDP's JWKS endpoint. Downstream services **trust gateway-injected headers** (signed by the gateway's internal key) rather than re-validating JWT signatures on every hop.

> **FLAG — JWT forwarding without re-validation**: If downstream services accept the `X-User-*` headers without verifying they originated from the gateway (not a spoofed internal caller), a compromised pod could forge user context. **Mitigation**: Use Istio `RequestAuthentication` on each service namespace to require that forwarded JWTs are valid. Alternatively, sign the forwarded claims header with the API gateway's private key; services verify the signature.

#### 9.4.2 Service-to-Service Authentication
- Istio mTLS with SPIFFE/SPIRE identities (X.509 SVIDs). Each service has a unique SPIFFE identity (`spiffe://cluster.local/ns/<namespace>/sa/<serviceaccount>`).
- `AuthorizationPolicy` resources restrict which services can call which endpoints. Example: Portfolio Service may only be called by the API Gateway and the Order Service (event-driven), not by Market Simulation Service.

> **FLAG — Overly permissive `AuthorizationPolicy`**: Default Istio behavior without explicit policies is ALLOW ALL. If `AuthorizationPolicy` is not applied to every namespace from day 1, lateral movement between services is trivial. **Mitigation**: Adopt a deny-by-default posture — apply a catch-all deny policy to all namespaces at cluster bootstrap; explicitly permit only required communication paths. Enforce this via OPA Gatekeeper policy.

#### 9.4.3 Admin and Operational Authentication
- Kubernetes API server: RBAC with least-privilege service accounts. No wildcard `*` verbs in production cluster roles.
- kubectl access: short-lived credentials via SSO integration (no shared static kubeconfig files).
- Market Simulation Service (admin-only): requires an `admin` role claim in JWT; separate admin OIDC client with MFA enforced.

> **FLAG — Settlement Adapter SFTP credentials**: Static SFTP credentials for the COBOL file exchange are a significant risk if stored as plaintext in Kubernetes Secrets (which are base64-encoded, not encrypted, by default). **Mitigation**: Store SFTP credentials in HashiCorp Vault or cloud KMS; inject via Vault Agent or External Secrets Operator. Enable Kubernetes Secrets encryption at rest (KMS plugin). Rotate SFTP keys on a defined schedule (90 days max).

---

### 9.5 Accountability (Audit Trail)

#### 9.5.1 Immutable Audit Log
- Every state-changing operation (account creation, order placement, settlement) emits a structured audit event to a dedicated Kafka topic `audit.trail` with `retention.ms=-1` (infinite retention, compaction disabled).
- Audit events include: `timestamp`, `actorId`, `actorType` (user/service), `action`, `resourceType`, `resourceId`, `correlationId`, `sourceIP` (for user actions).
- The audit topic is consumed by an Audit Service that writes to an immutable append-only store (e.g., AWS QLDB, Azure Immutable Blob, or PostgreSQL with row-level security preventing UPDATE/DELETE by application roles).

#### 9.5.2 GDPR Erasure Audit
- Erasure requests are logged with: requester ID, timestamp, affected services, pseudonymization token mapping (kept encrypted and separate from operational data).
- The erasure completion record itself must be retained for legal accountability even after PII deletion.

> **FLAG — Correlation ID propagation**: Without mandatory correlation ID propagation across all services and the Kafka event bus, tracing a specific user's action through distributed logs becomes forensically impossible. **Mitigation**: API Gateway generates a `X-Correlation-ID` for every request. All services must propagate this header in downstream calls and embed it in every log line and Kafka message header. Enforce via OpenTelemetry span context propagation (W3C TraceContext format).

> **FLAG — Settlement Adapter audit gap**: File-based COBOL integration produces no real-time event stream for settlement actions. If a settlement file is modified or rejected by the COBOL system without a corresponding event, the discrepancy may not be detected. **Mitigation**: The adapter must log every file write, checksum, COBOL result ingestion, and reconciliation outcome to the audit topic. Discrepancies between submitted orders and confirmed settlements must generate PagerDuty alerts within 1 hour of result file processing.

#### 9.5.3 Access Logging
- Istio Envoy sidecars emit access logs (including source service identity, destination, HTTP status, latency) to a centralized logging system (ELK / Loki).
- Retention: 90 days hot, 7 years cold (financial regulation requirement).
- SIEM integration: failed authentication attempts, 4xx/5xx spikes, and unusual inter-service call patterns trigger automated alerts.

---

### 9.6 Additional Security Controls

#### 9.6.1 Supply Chain Security
- Container images built from minimal base images (Distroless or UBI-minimal).
- All images scanned with Trivy in CI; critical/high CVEs block deployment.
- Image signing with Sigstore/Cosign; Kubernetes admission controller (Kyverno) rejects unsigned images.

#### 9.6.2 Secrets Management
- No secrets in environment variables or ConfigMaps. All secrets via Vault Agent sidecar injection or External Secrets Operator syncing from cloud KMS.
- Secret rotation: database passwords rotated every 30 days; Vault handles re-injection without pod restart via dynamic secrets.

#### 9.6.3 Network Segmentation
- Kubernetes `NetworkPolicy` enforces namespace-level isolation. Services in different namespaces communicate only via explicitly permitted policies.
- Egress policies restrict outbound traffic; Quote Service pods may not initiate connections to the internet (only the Market Feed Ingestor may).

#### 9.6.4 Rate Limiting and DDoS Protection
- API Gateway enforces rate limits per user/IP: 100 requests/minute for trading endpoints, 1000/minute for quote reads.
- WebSocket connections: max 10 concurrent connections per authenticated user.
- Circuit breakers at Istio level protect downstream services from cascade failures caused by traffic floods.

#### 9.6.5 OWASP API Top 10 Mitigations

| OWASP Risk | DayTrader Manifestation | Mitigation |
|---|---|---|
| Broken Object Level Authorization | User A accessing User B's orders via `/orders/{id}` | Order Service enforces `accountId == JWT.sub` on every request |
| Broken Authentication | Stolen JWT, session fixation | Short-lived JWTs, token revocation list, mTLS for service identity |
| Broken Object Property Level Authorization | Over-posting to Account Service | Separate DTO/entity classes; explicit field allowlists |
| Unrestricted Resource Consumption | Quote streaming WebSocket flood | Per-user connection limits; rate limiting at gateway |
| Broken Function Level Authorization | Non-admin calling Market Sim trigger | Role-based `AuthorizationPolicy` at API Gateway + service level |
| Unrestricted Access to Sensitive Business Flows | Spoofing `OrderCompleted` events | Kafka producer ACLs; schema enforcement |
| Server-Side Request Forgery | Crafted URLs in webhook callbacks | Notification Service URL allowlist; no user-supplied redirect URLs |
| Security Misconfiguration | Default Istio ALLOW_ALL, open Redis | Deny-by-default policies; hardened baseline `NetworkPolicy` |
| Improper Inventory Management | Undocumented internal endpoints | API catalog via OpenAPI; ingress rules whitelist explicit paths only |
| Unsafe API Consumption | Trusting COBOL result files without validation | Checksum + record count validation before processing |

---

## 10. Risk Register and Mitigation

| ID | Risk | Probability | Impact | Mitigation | Owner |
|---|---|---|---|---|---|
| R1 | Data divergence during dual-write phase causes incorrect portfolio balances | Medium | **Critical** | Automated reconciliation job; divergence triggers rollback | Data Engineering |
| R2 | COBOL system unavailable on settlement day | Medium | High | Retry mechanism; manual re-run runbook; settlement delay alert SLA | Integration Team |
| R3 | EU data accidentally replicated to US-East | Low | **Critical** (GDPR fine) | DB-level row security; integration tests validating data locality; DLP alerts | Platform + Legal |
| R4 | Quote streaming latency exceeds 100ms during market open | Medium | High | Pre-scale Quote Service pods at market open; Redis pipeline batching; HPA tuned for p99 latency | SRE |
| R5 | Kafka consumer lag on OrderCompleted causes stale Portfolio | Medium | Medium | Consumer lag alerting (<5s threshold); Portfolio Service exposes staleness indicator to UI | Platform |
| R6 | JWT secret compromise enables mass account access | Low | **Critical** | Short JWT expiry; JWK rotation; anomaly detection on token usage patterns | Security |
| R7 | Lateral movement via compromised internal service pod | Low | High | Deny-by-default `AuthorizationPolicy`; pod security standards (restricted); runtime threat detection (Falco) | Security |
| R8 | Strangler Fig rollback leaves inconsistent state | Medium | High | Write cutover only after full reconciliation; automated rollback scripts tested in staging | Migration Team |
| R9 | Settlement file tampered on shared volume | Low | **Critical** | HMAC signing; immutable file permissions; integrity check before COBOL consumption | Security + Integration |
| R10 | OpenTelemetry Collector becomes PII data lake | Low | High | Log scrubbing middleware; Collector pipeline configured to drop PII fields before export | Observability |

---

## 11. Implementation Sequencing

### Phase 0 — Foundation (Weeks 1–4)
- [ ] Provision three regional Kubernetes clusters (US-East, EU-West, APAC)
- [ ] Deploy Istio with `PeerAuthentication: STRICT` and deny-by-default `AuthorizationPolicy`
- [ ] Deploy Kafka clusters + MirrorMaker 2 inter-cluster replication
- [ ] Deploy Vault + External Secrets Operator; migrate DB credentials from environment variables
- [ ] Configure OpenTelemetry Collector pipeline with PII scrubbing
- [ ] Establish CI/CD pipelines with image signing and Trivy scanning
- [ ] Deploy API Gateway with JWT validation and rate limiting
- [ ] **Security gate**: Red team review of cluster baseline configuration

### Phase 1 — Low-Risk Services (Weeks 5–8)
- [ ] Extract **Market Simulation Service** (no user traffic, easy rollback)
- [ ] Extract **Settlement Adapter Service** (built alongside monolith; no monolith dependency)
- [ ] Deploy **Notification Service** (event-driven, no user data store)
- [ ] Validate Kafka ACLs, schema registry for new topics
- [ ] **Security gate**: Penetration test of exposed internal admin endpoints

### Phase 2 — Quote Service (Weeks 9–12)
- [ ] Extract **Quote Service** with Redis caching layer
- [ ] Deploy to all three regions; configure MirrorMaker 2 fan-out
- [ ] Enable SSE/WebSocket streaming endpoints
- [ ] Strangler Fig: route 10% → 50% → 100% of quote traffic to new service
- [ ] Latency validation: confirm <100ms within-region p99
- [ ] **Security gate**: WebSocket DoS testing; Redis ACL audit

### Phase 3 — Account and GDPR Foundation (Weeks 13–16)
- [ ] Extract **Account Service** with EU-West data residency enforcement
- [ ] Implement Data Erasure Orchestrator
- [ ] Configure DB row-level security for EU data locality
- [ ] Strangler Fig: account read → write cutover
- [ ] DPO sign-off on GDPR technical controls
- [ ] **Security gate**: GDPR data-flow audit; cross-region data-leak test

### Phase 4 — Portfolio Service (Weeks 17–20)
- [ ] Extract **Portfolio Service** consuming Kafka `orders.completed`
- [ ] Dual-write validation vs. monolith portfolio calculations
- [ ] Deploy reconciliation job; monitor for divergence
- [ ] Strangler Fig: portfolio read → write cutover
- [ ] **Security gate**: Authorization check — users cannot read other users' portfolios

### Phase 5 — Order Service (Weeks 21–26)
- [ ] Extract **Order Service** with idempotency keys and optimistic locking
- [ ] Implement saga for multi-step order flow (account debit → order create → portfolio update)
- [ ] Extensive load testing at 2× expected market-open traffic
- [ ] Strangler Fig: canary (10%) → staged rollout with automated rollback triggers
- [ ] Settlement Adapter integration test with Order Service Kafka events
- [ ] **Security gate**: Full OWASP API Top 10 assessment on Order Service

### Phase 6 — Monolith Decommission (Weeks 27–30)
- [ ] 100% traffic on all new services; monolith in read-only shadow mode
- [ ] Legacy schema migration complete; legacy DB read-only
- [ ] 4-week observation window with full monitoring
- [ ] Decommission monolith deployment and legacy schema
- [ ] Final audit: access log review, data residency verification, erasure end-to-end test
- [ ] **Security gate**: Post-migration penetration test of full microservices surface

---

## 12. Appendix: Architecture Decisions

### ADR-001: Kafka over REST for Inter-Service Events
**Decision**: Use Kafka for all asynchronous domain event propagation.
**Rationale**: Decouples producers and consumers; enables replay for new consumers; provides natural audit trail. REST-based event webhooks rejected due to reliability concerns (at-least-once delivery is harder to guarantee).
**Security implication**: Kafka ACLs are mandatory; treat the event bus as a sensitive boundary, not a trusted internal channel.

### ADR-002: Saga Pattern for Order Processing
**Decision**: Order placement uses a choreography-based saga via Kafka events rather than a distributed transaction.
**Rationale**: Distributed 2PC is fragile; saga provides eventual consistency with compensating transactions.
**Security implication**: Compensating transactions (order cancellation on payment failure) must be authenticated identically to original operations to prevent replay attacks.

### ADR-003: Pseudonymization over Full Erasure for Order Records
**Decision**: GDPR erasure of EU users replaces PII identifiers with a pseudonym token in order records; actual order data is retained for financial regulatory compliance (EU Accounting Directive requires 7-year retention).
**Rationale**: Legal obligation under financial regulation overrides erasure right per GDPR Recital 65 and Article 17(3)(b).
**Security implication**: The pseudonym token mapping table (linking original `accountId` to pseudonym) must be stored in an HSM-backed key store and accessible only to the Data Erasure Orchestrator. Compromise of this table re-identifies users.

### ADR-004: Deny-by-Default Istio Authorization Policy
**Decision**: Bootstrap all namespaces with a deny-all `AuthorizationPolicy`; add explicit allow rules per required communication path.
**Rationale**: Defense in depth; prevents lateral movement if a pod is compromised.
**Security implication**: Requires a maintained policy-as-code repository (e.g., in Git, applied via GitOps/ArgoCD). Policy drift detection must be part of the security pipeline.

### ADR-005: SFTP over NFS for COBOL File Exchange
**Decision**: Use SFTP with host-key pinning rather than shared NFS volume for COBOL file delivery.
**Rationale**: SFTP provides authentication, transport encryption, and access logging. NFS provides none of these natively.
**Security implication**: SFTP private keys managed in Vault; key rotation documented in runbook; SFTP server access logs shipped to SIEM.

---

*End of Plan*

---

### Sources

- [How to Use the Strangler Fig Pattern to Migrate Monoliths to Microservices](https://oneuptime.com/blog/post/2026-02-17-how-to-implement-the-strangler-fig-pattern-to-migrate-monoliths-to-microservices-on-gke/view)
- [Strangler Fig Pattern: Modernizing It Without Losing It - Swimm](https://swimm.io/learn/legacy-code/strangler-fig-pattern-modernizing-it-without-losing-it)
- [Microservices Security - OWASP Cheat Sheet Series](https://cheatsheetseries.owasp.org/cheatsheets/Microservices_Security_Cheat_Sheet.html)
- [OWASP API Security Top 10](https://owasp.org/www-project-api-security/)
- [GDPR Art. 17 – Right to erasure](https://gdpr-info.eu/art-17-gdpr/)
- [Architecting for Compliance: GDPR, CCPA, and Data Sovereignty in Distributed Systems](https://developersvoice.com/blog/secure-coding/architecting-for-compliance/)
- [Istio / Distributed Tracing](https://istio.io/latest/docs/tasks/observability/distributed-tracing/)
- [Istio / OpenTelemetry](https://istio.io/latest/docs/tasks/observability/distributed-tracing/opentelemetry/)
- [File Transfer - Enterprise Integration Patterns](https://www.enterpriseintegrationpatterns.com/patterns/messaging/FileTransferIntegration.html)
- [Updating OWASP's Microservice Security Cheat Sheet: Authorization Patterns](https://www.innoq.com/en/blog/2025/06/owasp-microservice-security-cheat-sheet-update-authorization-patterns/)
