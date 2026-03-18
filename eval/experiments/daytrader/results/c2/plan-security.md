# Plan

## DayTrader 7 Monolith-to-Microservices Migration Plan
**Date**: 2026-03-18
**Classification**: Architectural Design Document
**Version**: 1.0

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Current State Analysis](#2-current-state-analysis)
3. [Service Decomposition](#3-service-decomposition)
4. [Data Strategy](#4-data-strategy)
5. [Real-Time Streaming Architecture](#5-real-time-streaming-architecture)
6. [COBOL Settlement Adapter Layer](#6-cobol-settlement-adapter-layer)
7. [Zero-Downtime Migration (Strangler Fig)](#7-zero-downtime-migration-strangler-fig)
8. [Kubernetes / Istio Deployment Architecture](#8-kubernetes--istio-deployment-architecture)
9. [GDPR Compliance Architecture](#9-gdpr-compliance-architecture)
10. [Security Analysis — Confidentiality, Integrity, Authentication, Accountability](#10-security-analysis)
11. [Risk Mitigation](#11-risk-mitigation)
12. [Implementation Sequencing](#12-implementation-sequencing)
13. [Success Metrics](#13-success-metrics)

---

## 1. Executive Summary

This plan describes a phased, zero-downtime decomposition of the Apache DayTrader 7 monolith into independently deployable microservices running on Kubernetes with an Istio service mesh. The migration uses the **Strangler Fig pattern** — new services are built alongside the monolith, traffic is routed incrementally to them via the Istio ingress, and legacy modules are retired once their replacement is stable.

The five constraint areas — real-time regional streaming (<100 ms intra-region), GDPR/data-residency, COBOL settlement bridging, zero-downtime, and full Kubernetes/Istio observability — each drive distinct architectural decisions and are addressed with dedicated components.

A **security-first lens** is applied throughout: every service boundary is an attack surface, every data store a potential breach vector, and every inter-service call an opportunity for privilege escalation. The plan flags concrete gaps and prescribes controls.

---

## 2. Current State Analysis

### 2.1 Module Inventory

| Module | Role | Key Artifacts |
|--------|------|---------------|
| `daytrader-ee7-ejb` | Business logic: accounts, portfolios, quotes, orders | `@Stateless` EJBs, JPA entity beans (`AccountDataBean`, `OrderDataBean`, `QuoteDataBean`, `HoldingDataBean`) |
| `daytrader-ee7-web` | HTTP surface: servlets, JSP, JAX-RS REST endpoints | `TradeServletAction`, REST resources, JSF beans |
| `daytrader-ee7-wlpcfg` | Liberty server config, datasource, JMS | `server.xml`, JDBC datasource, JMS activation specs |
| `daytrader-ee7` | Maven parent | dependency management |
| `sample.daytrader7` | Root wrapper | Liberty feature pack overlay |

### 2.2 Shared-State Pain Points

- **Single RDBMS**: All entity beans map to one schema. Decomposing requires splitting schemas and dealing with cross-schema joins and distributed transactions.
- **Container-managed transactions (CMT)**: EJBs rely on JTA XA transactions across multiple entity types. Microservices must replace XA with saga / outbox patterns.
- **In-process EJB calls**: `TradeAction` calls `TradeDirect` (JDBC) or `TradeJEEDirect` (EJB remote) within the same JVM. Service boundaries must replace these with async messaging.
- **Stateful session tracking**: HTTP session affinity via Liberty is implicit. A migration to stateless JWT-authenticated services requires explicit session externalisation.

### 2.3 Business Domain Boundaries (Domain-Driven Design)

Using event storming across the codebase, six bounded contexts emerge:

| Bounded Context | Core Aggregates | Commands / Events |
|----------------|-----------------|-------------------|
| Identity & Account | `Account`, `AccountProfile` | RegisterAccount, UpdateProfile, CloseAccount |
| Portfolio | `Holding`, `AccountBalance` | HoldingCreated, HoldingLiquidated |
| Market Data / Quote | `Quote` | QuoteUpdated, MarketOpened, MarketClosed |
| Order Processing | `Order` | OrderPlaced, OrderFilled, OrderCancelled |
| Market Simulation | `MarketDriver` | SimulationStarted, TradesGenerated |
| Settlement | `SettlementRecord` | TradeSettled (EOD batch) |

---

## 3. Service Decomposition

### 3.1 Target Microservice Catalogue

#### 3.1.1 `account-service`
- **Responsibilities**: User registration, authentication credential management (passwords hashed with Argon2id), profile CRUD, account closure.
- **Owns**: `account` schema (PostgreSQL).
- **API**: REST/gRPC. Emits `AccountRegistered`, `AccountClosed` domain events.
- **GDPR sensitivity**: HIGH — stores PII (name, address, email). Must enforce EU-only storage for EU subjects.

#### 3.1.2 `portfolio-service`
- **Responsibilities**: Holdings CRUD, balance queries, portfolio valuation.
- **Owns**: `portfolio` schema. Subscribes to `OrderFilled` events from order-service.
- **API**: REST/gRPC.
- **GDPR sensitivity**: HIGH — holdings are financial personal data linked to account UUID.

#### 3.1.3 `quote-service`
- **Responsibilities**: Real-time quote retrieval, quote publishing to the regional streaming layer, symbol lookup.
- **Owns**: `quote` schema (PostgreSQL with read replicas; hot quotes cached in Redis).
- **API**: REST + WebSocket (server-sent events for push). Publishes `QuoteUpdated` Kafka events.
- **Scaling profile**: Highest read traffic — auto-scales aggressively on CPU/RPS.
- **GDPR sensitivity**: LOW — no PII stored.

#### 3.1.4 `order-service`
- **Responsibilities**: Buy/sell order placement, order state machine (OPEN → PROCESSING → FILLED/CANCELLED), price matching stub.
- **Owns**: `order` schema. Emits `OrderPlaced`, `OrderFilled`, `OrderCancelled`.
- **API**: REST. Consumes quotes from `quote-service` (via Kafka or synchronous gRPC with circuit breaker).
- **GDPR sensitivity**: HIGH — order records contain account UUID, quantities, prices, timestamps.
- **Saga participant**: Order saga coordinates with portfolio-service (reserve balance) and settlement-adapter.

#### 3.1.5 `market-simulation-service`
- **Responsibilities**: Synthetic trade generation for benchmarking and load testing. Calls order-service to inject trades.
- **Owns**: No persistent state beyond ephemeral run configuration.
- **API**: REST admin endpoints (restricted). Not exposed externally.
- **GDPR sensitivity**: NONE — only synthetic data.

#### 3.1.6 `settlement-adapter-service`
- **Responsibilities**: Bridge between microservices and the COBOL settlement system. Assembles fixed-width EOD files, handles file transfer (SFTP or shared mount), ingests settlement confirmations.
- **Owns**: `settlement` schema (ledger of sent/confirmed records).
- **API**: Internal-only REST; exposes a webhook for confirmation ingestion.
- **GDPR sensitivity**: MEDIUM — settlement files contain account IDs and trade amounts.

#### 3.1.7 `api-gateway`
- **Responsibilities**: North-south traffic entry point. TLS termination, JWT validation, rate limiting, path-based routing to internal services.
- **Technology**: Istio Ingress Gateway + Envoy filters (JWT AuthN, rate limit, CORS) or Kong Gateway on Istio.
- **No business logic** — pure routing and cross-cutting policy enforcement.

#### 3.1.8 `identity-provider`  *(optional managed service)*
- Keycloak (or AWS Cognito / Azure AD B2C) for OIDC/OAuth 2.0 token issuance.
- Handles MFA, password policies, token rotation.
- **Dedicated EU instance** for EU user subjects (GDPR data residency).

### 3.2 Service Interaction Diagram (Logical)

```
[Browser / Client]
        |
   [api-gateway]  ← Istio Ingress Gateway (TLS, JWT validation)
        |
  ┌─────┼─────────────────────┐
  │     │                     │
account  portfolio        quote-service ──► Kafka "market-data" topic
service  service               │
  │     │                     ▼
  └──── order-service ◄── QuoteUpdated consumer
           │
           ▼
   settlement-adapter ──► COBOL EOD File Exchange
           │
   market-simulation (admin only, internal)
```

---

## 4. Data Strategy

### 4.1 Database-per-Service

Each service owns its schema and is the **sole writer**. Cross-service data access is via events or synchronous API calls — never direct DB access.

| Service | Database | Notes |
|---------|----------|-------|
| account-service | PostgreSQL `account_db` | Encrypted at rest; EU region for EU subjects |
| portfolio-service | PostgreSQL `portfolio_db` | Partitioned by `account_id` |
| quote-service | PostgreSQL `quote_db` + Redis cache | Cache TTL ≤ 1s for hot symbols |
| order-service | PostgreSQL `order_db` | Append-only orders table; partitioned by date |
| settlement-adapter | PostgreSQL `settlement_db` | Write-once ledger |

### 4.2 Schema Migration Strategy

1. **Phase 1 (Expand)**: Add new tables alongside existing monolith schema. Dual-write from monolith via a `DataBridge` EJB interceptor.
2. **Phase 2 (Sync)**: Run both the monolith and new services in parallel; data bridge keeps both schemas in sync.
3. **Phase 3 (Cutover)**: Switch reads to new service APIs; stop dual-write; monolith reads from its schema as read-only fallback.
4. **Phase 4 (Contract)**: Drop legacy tables once all traffic is on new services.

Tooling: Flyway for schema versioning in each service; each service manages its own migration scripts.

### 4.3 Distributed Transaction Replacement

JTA XA transactions spanning multiple EJBs become **sagas** (orchestration pattern):

- **Order saga** (orchestrated by order-service):
  1. Reserve portfolio balance → portfolio-service (compensable: release)
  2. Validate quote price → quote-service (read-only; no compensation needed)
  3. Persist order record (local TX)
  4. Emit `OrderPlaced` event → Kafka (transactional outbox pattern)
  5. On fill confirmation: emit `OrderFilled`; portfolio-service updates holdings
  6. On failure at any step: emit compensating commands

- **Outbox pattern**: All event emission uses a local `outbox` table written in the same ACID transaction as the business entity. A separate poller/CDC (Debezium) reads the outbox and publishes to Kafka.

### 4.4 Eventual Consistency Tolerance

- Quote prices in order-service may be stale by ≤ 500ms (configurable). A price fence check at fill time rejects stale fills.
- Portfolio balance reflects a last-known value. Balance reservation uses pessimistic locking within portfolio-service.

---

## 5. Real-Time Streaming Architecture

### 5.1 Requirement

Market data (`QuoteUpdated` events) must reach all three regional data centres (US-East, EU-West, APAC) with **<100ms intra-region latency** for quote updates.

### 5.2 Architecture

```
quote-service (US-East primary)
     │
     ▼
Kafka Cluster [US-East]  ─── MirrorMaker 2 ──► Kafka Cluster [EU-West]
     │                                               │
     │                   ─── MirrorMaker 2 ──► Kafka Cluster [APAC]
     │
 topic: market-data.quotes (RF=3, min.insync.replicas=2)
```

- **Intra-region**: quote-service → local Kafka → local consumers. Expected P99 latency: 10–30ms for Kafka round-trip + consumer processing. Budget is comfortably met.
- **Cross-region (MirrorMaker 2)**: async replication. Cross-region latency (50–150ms for EU-West, 150–250ms for APAC) means cross-region subscribers see slightly stale data — this is acceptable since each region serves its own users from its local Kafka cluster.
- **Client delivery**: Clients connect via WebSocket to the regional `quote-service` instance. The regional Kafka consumer drives SSE/WebSocket push.

### 5.3 Regional Quote Service Instances

Each region runs its own `quote-service` deployment:
- US-East: writes quotes to primary Kafka, serves US clients.
- EU-West: consumes from local Kafka (replicated), serves EU clients. **Only EU-West stores EU user personalised data** (watch-lists, alerts).
- APAC: consumes from local Kafka, serves APAC clients.

Regional routing via GeoDNS / Istio multi-cluster federation.

### 5.4 Latency Budget Breakdown (US-East intra-region)

| Segment | Budget |
|---------|--------|
| Price tick ingestion → Kafka producer ACK | ≤ 10ms |
| Kafka consumer lag | ≤ 5ms |
| quote-service processing + push | ≤ 15ms |
| Network to client (same-region CDN edge) | ≤ 20ms |
| **Total** | **≤ 50ms** (50ms headroom to 100ms SLA) |

### 5.5 Kafka Security

- **Encryption in transit**: TLS 1.3 for all producer/consumer connections and inter-broker replication.
- **Authentication**: SASL/SCRAM-SHA-512 per service identity; mTLS for MirrorMaker 2 inter-cluster links.
- **Authorisation**: Kafka ACLs per topic. `quote-service` is the only producer on `market-data.quotes`. Other services are read-only consumers.
- **Schema registry**: Confluent Schema Registry with subject-level ACLs; Avro schemas versioned. Prevents schema-poisoning attacks.

---

## 6. COBOL Settlement Adapter Layer

### 6.1 Problem

The COBOL settlement system operates on a batch schedule (end-of-day). It expects **fixed-width flat files** (EBCDIC-encoded records) delivered to a specific directory, and writes back settlement confirmations in the same format.

### 6.2 Adapter Architecture

```
order-service
    │  OrderFilled events (Kafka)
    ▼
settlement-adapter-service
    │  1. Aggregate filled orders for the trading day
    │  2. Generate fixed-width file (EBCDIC, COBOL COPYBOOK layout)
    │  3. Write to secure shared mount (NFS/SFTP-based drop zone)
    │
    ▼
[COBOL Settlement System] ── reads file, processes, writes confirmation
    │
    ▼
settlement-adapter-service
    │  4. Poll/receive confirmation file
    │  5. Parse EBCDIC fixed-width confirmation
    │  6. Emit SettlementConfirmed events → Kafka
    ▼
order-service / portfolio-service update final settlement state
```

### 6.3 Implementation Details

- **File generation**: Java library (`JAXB`-style COBOL COPYBOOK mapper, or Legstar/CobolCopyBookParser) generates fixed-width EBCDIC records byte-exactly matching the COBOL layout.
- **File transfer**: Kubernetes `CronJob` triggers the EOD file drop at a scheduled time. File delivered via SFTP (key-based, no passwords) to the COBOL system's landing zone.
- **Integrity**: SHA-256 checksum file accompanies each settlement file. COBOL system must validate checksum before processing. Confirmation file also includes checksum.
- **Idempotency**: Each settlement file is named with `YYYYMMDD-{sequence}`. Settlement adapter tracks sent files in its DB; duplicates are detected and rejected.
- **Retry with backoff**: If the COBOL system does not produce a confirmation file within a configurable window, the adapter alerts via PagerDuty and retries at the next scheduled window.

### 6.4 Security Considerations for COBOL Adapter

- **Integrity**: Fixed-width file poisoning is a real attack. If an attacker can write to the drop zone, they can manipulate settlement records.
  - **Control**: SFTP private key stored in Kubernetes `Secret` (encrypted at rest via KMS); least-privilege SFTP user with write-only access to the drop zone directory. COBOL system reads with a separate read-only credential.
- **Authenticity**: Checksum alone is insufficient if the network path is compromised.
  - **Control**: GPG-sign settlement files with a key held in a Hardware Security Module (HSM) or cloud KMS. COBOL wrapper script verifies signature before handing off to mainframe job.
- **Audit trail**: Every file send/receive event is logged to the settlement-adapter's `settlement_db` with timestamps, checksums, file names, and operator identities (for manual overrides).

---

## 7. Zero-Downtime Migration (Strangler Fig)

### 7.1 Pattern Overview

The Strangler Fig pattern places a routing layer (Istio Ingress + VirtualService) in front of both the monolith and the emerging microservices. Traffic is incrementally shifted; the monolith is strangled service by service.

### 7.2 Phase Plan

#### Phase 0 — Infrastructure Bootstrapping (Weeks 1–4)
- Provision Kubernetes clusters in US-East, EU-West, APAC.
- Install Istio, deploy Kafka clusters, configure MirrorMaker 2.
- Deploy the monolith **as-is** into Kubernetes (Liberty on OpenJ9). This is the "strangler host."
- Configure Istio Ingress to forward 100% of traffic to the monolith.
- Establish Flyway migration baseline; enable Debezium CDC on the existing DB.
- Stand up Keycloak (identity provider) but do not yet enforce JWT at the gateway.

#### Phase 1 — Quote Service Extraction (Weeks 5–10)
*Lowest risk: quote data is read-heavy, no PII, no distributed transaction.*
- Deploy `quote-service` with its own schema populated via CDC from the monolith's `QUOTEEJB` table.
- Route `/api/quotes/**` → `quote-service` (Istio VirtualService weight: 10% → 50% → 100% over two weeks with canary analysis).
- Monolith's quote EJB becomes a thin proxy to `quote-service` REST API (for internal EJB calls still in the monolith).
- Enable WebSocket push; deploy Kafka `market-data.quotes` topic; begin replicating to EU-West/APAC.

#### Phase 2 — Account Service Extraction (Weeks 11–18)
*Higher complexity: PII data, GDPR residency, authentication refactoring.*
- Deploy `account-service` + Keycloak. Dual-write accounts from monolith.
- Introduce JWT validation at the Istio gateway. Monolith updated to accept JWT Bearer tokens (Liberty JWT feature) as well as its legacy session mechanism.
- Route `/api/accounts/**` to `account-service`.
- EU users: route to EU-West cluster; enforce data residency via namespace isolation + Kubernetes network policy.

#### Phase 3 — Order Service Extraction (Weeks 19–28)
*Highest complexity: saga pattern, outbox, settlement integration.*
- Deploy `order-service` with Kafka outbox. Deploy `portfolio-service`.
- Implement the order saga with Kafka-based choreography.
- Deploy `settlement-adapter-service`. Run in shadow mode (generates EOD files but does not send) while monolith's COBOL batch bridge continues operating.
- At go-live: route `/api/orders/**` and `/api/portfolios/**` to new services. Switch settlement-adapter to active mode.
- Monolith's order and portfolio EJBs become read-only facades.

#### Phase 4 — Market Simulation & Decommission (Weeks 29–34)
- Extract `market-simulation-service`.
- Validate all traffic on new services for 4 weeks.
- Remove monolith deployment. Drop legacy schema tables.

### 7.3 Rollback Strategy

At each phase, the Istio `VirtualService` retains the ability to shift 100% traffic back to the monolith within seconds. Database dual-write ensures monolith data is never stale during the transition window. Rollback is documented as a runbook and tested during phase gate reviews.

---

## 8. Kubernetes / Istio Deployment Architecture

### 8.1 Cluster Topology

```
us-east-cluster (primary)
  Namespaces: daytrader-prod, kafka, monitoring, istio-system

eu-west-cluster (EU data residency)
  Namespaces: daytrader-eu, kafka, monitoring, istio-system

apac-cluster
  Namespaces: daytrader-apac, kafka, monitoring, istio-system
```

### 8.2 Istio Configuration

- **mTLS mode**: `STRICT` mesh-wide. All pod-to-pod communication is mutually authenticated and encrypted. No plaintext inter-service traffic permitted.
- **PeerAuthentication**: Default `STRICT` in all namespaces.
- **AuthorizationPolicies**: Whitelist-only. Each service declares which other services (by Kubernetes `ServiceAccount` + principal) may call it. Default-deny for unspecified paths.
- **Circuit Breakers** (via `DestinationRule`):
  - `consecutiveGatewayErrors: 5`
  - `interval: 30s`, `baseEjectionTime: 30s`
  - Applied to: quote-service, order-service, portfolio-service
- **Retry policies**: Max 3 retries with exponential backoff on 503/504. Retries are idempotency-safe (GET and idempotent POSTs only).
- **Timeouts**: Per-route timeouts (5s default; 30s for settlement-adapter COBOL file ops).

### 8.3 Health Checks

Every service exposes:
- `GET /health/live` — liveness probe (is the process alive?)
- `GET /health/ready` — readiness probe (can it serve traffic? checks DB connectivity, Kafka producer status)
- `GET /health/started` — startup probe (longer timeout during JVM warmup)

### 8.4 OpenTelemetry Distributed Tracing

- Istio Envoy sidecars automatically inject and propagate `traceparent` / `b3` headers.
- Services instrument business-critical spans via the OpenTelemetry Java SDK.
- Traces exported to Jaeger (per-cluster) with cross-cluster trace ID stitching.
- Trace sampling: 100% for errors; 1% for non-error traffic in production.

### 8.5 Resource Governance

- All pods have CPU and memory `requests` and `limits` defined.
- `PodDisruptionBudget`: minAvailable=2 for all stateless services.
- `HorizontalPodAutoscaler`: quote-service scales on custom Kafka consumer lag metric; order-service scales on RPS.
- Node pools: dedicated node pools for Kafka brokers (I/O optimised); separate pools for stateless services.

---

## 9. GDPR Compliance Architecture

### 9.1 Data Residency for EU Users

**Mechanism**: At account registration, the user's country code determines their data residency region. EU users (EEA countries) are assigned `region=eu-west`.

- `account-service` and `portfolio-service` in EU-West hold all PII for EU users.
- US-East holds a non-PII reference record (account UUID, region tag only) for routing purposes.
- Istio `VirtualService` uses a custom header `X-User-Region` (set by the API gateway after JWT validation) to route EU users to EU-West instances.
- EU cluster has `NetworkPolicy` preventing egress of PII data to US-East or APAC namespaces.

### 9.2 Right to Erasure (Art. 17 GDPR)

**Challenge**: Data is spread across multiple services and Kafka event logs.

**Implementation**:
1. **Erasure request intake**: `account-service` receives `DELETE /accounts/{id}` (authenticated, authorised). Emits `AccountErasureRequested` event (containing only account UUID — not PII) to a dedicated `gdpr.erasure` Kafka topic.
2. **Service-level erasure handlers**: Each service (portfolio, order, settlement-adapter) subscribes to `gdpr.erasure` and deletes or pseudonymises its PII fields for that account UUID. Pseudonymisation: names/addresses replaced with `[ERASED]`; email replaced with a one-way hash of the original (for deduplication only).
3. **Kafka log compaction / tombstones**: A Kafka tombstone record (null payload for account UUID key) is published to `gdpr.erasure`. Kafka log compaction removes the PII from the event log over time. Downstream event logs (market-data) contain no PII; no action required.
4. **Backups**: Database backups older than the erasure date are flagged for pseudonymisation before the backup TTL expires. Backup pseudonymisation scripts run on a 30-day schedule.
5. **Audit trail**: Every erasure operation is logged to a WORM (write-once) audit store with timestamps, operator, and confirmation of deletion from each service. This audit record itself contains no PII — only the account UUID and a completion status.
6. **Completion deadline**: Full erasure must complete within 30 days (GDPR Art. 17(2)). The `account-service` orchestrates confirmation receipts from all services; alerts if any service fails to confirm within 25 days.

### 9.3 Data Minimisation

- Services only store the fields they actually require. Order-service stores `account_id` (UUID), not name or email.
- Quote-service stores no user PII whatsoever.
- Logs (application logs, access logs) are scrubbed of PII via a log scrubbing sidecar that replaces patterns matching email/name regexes with `[REDACTED]`.

### 9.4 Data Processing Agreement (DPA) Obligations

- Third-party services (managed Kafka, Keycloak hosting) operating in EU-West must have signed DPAs.
- Data transfer from EU-West to APAC or US-East must use Standard Contractual Clauses (SCCs) or equivalent adequacy mechanism; EU user PII is not transferred cross-region.

---

## 10. Security Analysis

> **Scope**: This section provides a systematic review of Confidentiality, Integrity, Authentication, and Accountability (CIAA) concerns across all architectural layers. Each subsection identifies attack surfaces, missing controls, and prescribes remediations.

### 10.1 Confidentiality

#### 10.1.1 Inter-Service Communication

| Attack Surface | Risk | Control |
|---------------|------|---------|
| Pod-to-pod traffic (HTTP) | Man-in-the-middle, traffic sniffing by compromised pod | **Istio mTLS STRICT mode** — all east-west traffic encrypted and mutually authenticated. No plaintext allowed. |
| Kafka producer/consumer channels | Broker impersonation; topic snooping | TLS 1.3 + SASL/SCRAM-SHA-512 per service; topic-level ACLs. |
| SFTP drop zone (COBOL adapter) | File interception; credential leak | Key-based SFTP only; private key in Kubernetes Secret encrypted via cloud KMS; network-policy restricts SFTP egress to the COBOL system's IP. |
| WebSocket streams (quote push) | Eavesdropping on market data | TLS at the Istio Ingress; WebSocket subprotocol requires a valid JWT before upgrade. |

**Gap — Missing**: Kubernetes Secrets are base64-encoded by default, not encrypted. **Remediation**: Enable Kubernetes Secret encryption at rest (`EncryptionConfiguration` with AES-256-GCM or KMS provider). Use a secret management solution (HashiCorp Vault or AWS Secrets Manager with the Vault Agent sidecar) for runtime secret injection, eliminating Secrets from etcd for sensitive credentials.

#### 10.1.2 Data at Rest

| Store | Risk | Control |
|-------|------|---------|
| PostgreSQL databases | Data theft if PVC or snapshot is exfiltrated | Transparent Data Encryption (TDE) at the storage layer (cloud provider disk encryption, AES-256). |
| Redis cache (hot quotes) | In-memory PII exposure | Quote data has no PII; low residual risk. If alert/watchlist data is cached, Redis AUTH + TLS must be enabled. |
| Kafka topics | Retained personal data in event logs | Kafka built-in encryption at rest (cloud-managed Kafka). GDPR erasure handled via tombstones + compaction (see §9.2). |
| Settlement files (SFTP) | Fixed-width files contain trade details | GPG encryption of files before drop; COBOL system decrypts with a pre-shared key managed in HSM. |

**Gap — Missing**: Backup encryption. Database backups (pg_dump / cloud snapshots) must be encrypted before storage. **Remediation**: Use cloud provider's backup encryption with a customer-managed key (CMK); store CMKs in a dedicated KMS with IAM-controlled access.

#### 10.1.3 Secrets Management

**Gap**: Service-to-service secrets (DB passwords, Kafka credentials, SFTP keys) managed as Kubernetes Secrets are accessible to anyone with `kubectl get secret` in the namespace.

**Remediation**:
- Use **HashiCorp Vault with the Vault Agent Injector** (or equivalent) to inject secrets as files into pod filesystems at runtime.
- Apply `RBAC` to restrict `get/list/watch` on Secrets in production namespaces to the CI/CD service account and Vault agent only.
- Rotate all secrets on a 90-day schedule; shorter rotation (30 days) for inter-service JWTs and Kafka credentials.

---

### 10.2 Integrity

#### 10.2.1 API Input Validation

| Attack Surface | Risk | Control |
|---------------|------|---------|
| Order placement (`POST /api/orders`) | Negative quantities, negative prices, price manipulation | Server-side validation: quantity > 0, price within ±10% of last quoted price (business rule fence). Reject anything outside bounds with HTTP 422. |
| Account registration | SQL injection, XSS via name fields | Parameterised queries (JPA prevents SQL injection); output encoding for JSP/HTML. |
| Quote symbol lookup | Path traversal, SSRF via symbol name | Allowlist validation: symbol must match `[A-Z]{1,8}`. Reject anything non-matching. |
| Settlement file ingestion (confirmation) | Malformed EBCDIC; buffer overflow in parser | Parse in a sandboxed JVM (separate container); strict COPYBOOK field-length validation before processing; reject file if checksum fails. |

**Gap — Missing**: No mention of rate limiting on order placement. **Remediation**: Apply Istio/Envoy rate limiting (e.g., 10 orders/second per account JWT) to prevent market manipulation via high-frequency order flooding.

**Gap — Missing**: No mention of idempotency keys on order creation. **Remediation**: Clients must send a `X-Idempotency-Key` header (UUID). Order-service stores the key with a TTL; duplicate requests return the existing order response without creating a new order.

#### 10.2.2 Event Integrity (Kafka)

- **Kafka schema enforcement**: Avro schemas in the Schema Registry enforce field types and required fields. Producers that attempt to publish malformed events are rejected by the registry before the message reaches the broker.
- **At-least-once delivery with idempotent consumers**: All Kafka consumers are idempotent (track processed event UUIDs). Duplicate events are deduplicated before any state mutation.
- **Outbox pattern integrity**: The outbox table is written in the same ACID transaction as the business entity. Debezium CDC ensures the event is published if and only if the DB commit succeeds. This prevents "ghost events" (event published but DB rolled back) or "lost events" (DB committed but event not published).

**Gap — Missing**: No message-level signing. A compromised Kafka producer (e.g., a pod with a stolen SASL credential) could publish fraudulent `OrderFilled` events, causing portfolio-service to credit shares without a legitimate order.

**Remediation**: Critical domain events (`OrderFilled`, `SettlementConfirmed`) should be signed with a private key held by the originating service. Consumers verify the signature using the service's public key (distributed via Vault or a trust store). This provides cryptographic proof of event origin.

#### 10.2.3 COBOL File Integrity

- SHA-256 checksum file accompanies each settlement file.
- GPG signature (HSM-backed) on the file.
- COBOL wrapper verifies both before processing.
- **Gap**: No sequence number validation. A replay attack could re-submit a valid previous day's file.
  - **Remediation**: Settlement file header includes a monotonic sequence number and processing date. COBOL wrapper rejects any file whose date does not match the current processing date or whose sequence number has already been seen.

---

### 10.3 Authentication

#### 10.3.1 External (North-South) Authentication

- **Protocol**: OAuth 2.0 / OIDC with Keycloak as the identity provider.
- **Token type**: Short-lived JWTs (15-minute access token, 24-hour refresh token).
- **Token validation**: Performed at the Istio Ingress Gateway via `RequestAuthentication` (JWKS endpoint). Services receive pre-validated claims in forwarded headers.
- **MFA**: Required for all account registration and trade execution flows.

**Gap — Missing**: Token revocation. If a user's refresh token is stolen, they have up to 24 hours of unauthorised access.

**Remediation**:
- Implement a token revocation list (Redis-backed) checked by the gateway. On logout or account compromise, add the `jti` (JWT ID) to the revocation list.
- Set refresh token rotation (each use issues a new refresh token; previous is invalidated).
- On `AccountClosed` event, immediately invalidate all active tokens for that account.

#### 10.3.2 Internal (East-West) Authentication

- Istio mTLS provides service-identity authentication via SPIFFE X.509 certificates (issued by Istio's built-in CA or an external CA via `cert-manager`).
- Services do not need application-level passwords for inter-service calls; the mTLS certificate chain is the identity proof.
- **AuthorizationPolicies** enforce that only `order-service`'s `ServiceAccount` may call `portfolio-service`'s balance reservation endpoint.

**Gap — Missing**: No human operator authentication to production services. Direct `kubectl exec` into pods or direct DB access without audit.

**Remediation**:
- Disable `kubectl exec` in production namespaces via an OPA/Gatekeeper admission controller policy.
- All DB access requires routing through a bastion/jump host that logs all queries (see §10.4).
- Break-glass access (emergency DB access) is a documented runbook requiring two-person approval, logged in the SIEM.

#### 10.3.3 Kafka Authentication per Service

| Service | Kafka Role | SASL User |
|---------|-----------|-----------|
| quote-service | Producer: `market-data.quotes` | `quote-svc` |
| order-service | Producer: `orders.events` | `order-svc` |
| portfolio-service | Consumer: `orders.events` | `portfolio-svc` |
| settlement-adapter | Consumer: `orders.events` | `settlement-svc` |
| MirrorMaker 2 | Replication | `mirrormaker` (dedicated) |

ACLs deny any service from producing to topics it doesn't own. `portfolio-svc` cannot produce to `orders.events`.

**Gap**: Compromised `order-svc` SASL credential gives an attacker write access to the `orders.events` topic.

**Remediation**: Rotate SASL credentials automatically via Vault's Kafka secrets engine. Credentials are dynamically generated per pod startup and revoked on pod termination. Combined with the event signing from §10.2.2, even a stolen credential cannot produce a valid signed `OrderFilled` event.

---

### 10.4 Accountability (Audit and Non-Repudiation)

#### 10.4.1 Audit Log Architecture

Every user-facing action that modifies state must produce an immutable audit record:

| Event | Required Audit Fields |
|-------|----------------------|
| Account registration | timestamp, account_uuid, source_ip, region, user_agent |
| Login / token issuance | timestamp, account_uuid, source_ip, MFA_used |
| Order placement | timestamp, account_uuid, order_id, symbol, direction, quantity, price_at_submission, idempotency_key |
| Order fill | timestamp, order_id, fill_price, fill_quantity, market_timestamp |
| Settlement file sent | timestamp, filename, checksum, sequence_number, record_count |
| Settlement confirmed | timestamp, filename, sequence_number, cobol_system_id |
| Account erasure | timestamp, account_uuid, requesting_ip, confirmation_from_each_service |

Audit logs are written to a **WORM (Write Once Read Many)** store — S3 Object Lock / Azure Immutable Blob with a 7-year retention policy (EU financial regulation minimum).

**Gap**: Application logs and audit logs mixed in the same sink creates a risk of audit log tampering (a developer with log-sink access could delete entries).

**Remediation**: Separate audit log pipeline (different Kafka topic `audit.events` → dedicated WORM sink). CI/CD pipelines and operators have **no write access** to the audit topic or sink. Audit consumers are append-only.

#### 10.4.2 Distributed Tracing for Accountability

- Every API request carries a `traceparent` header propagated through all services.
- The `trace_id` is stored in every audit log record, enabling correlation of a user action across all services.
- A compliance officer can reconstruct the full chain of events for a given order (account lookup → balance check → order write → Kafka event → portfolio update) via Jaeger using the `trace_id`.

#### 10.4.3 Privileged Access

- All `kubectl` commands in production are logged via a Kubernetes audit policy (audit all `watch`, `get`, `create`, `delete`, `update` verbs at the `RequestResponse` level).
- Kubernetes audit logs forwarded to the SIEM (Splunk / OpenSearch) and retained for 12 months.
- Database operator queries routed through an audited bastion; queries logged with operator identity, timestamp, and full SQL text.

**Gap — Missing**: No alerting on anomalous access patterns.

**Remediation**: SIEM rules alert on:
- More than 3 failed login attempts per account within 5 minutes (credential stuffing).
- Order volume > 200% of the user's 30-day average (market manipulation signal).
- Any direct database write outside of the service's own schema.
- Any access to the `gdpr.erasure` topic by an unauthorised consumer.

#### 10.4.4 Non-Repudiation for Financial Transactions

The combination of:
1. JWT claims (account identity, MFA status) embedded in the order request.
2. Idempotency key stored with the order record.
3. Signed Kafka events (`OrderPlaced`, `OrderFilled`).
4. WORM audit log entry with `trace_id`.

...provides a multi-layer non-repudiation chain for every trade. A user cannot deny placing an order: the JWT proves identity, the idempotency key proves intentionality, and the signed event proves the system processed it without tampering.

---

### 10.5 Additional Attack Surfaces and Gaps Summary

| # | Gap | Severity | Remediation |
|---|-----|----------|-------------|
| S-01 | Kubernetes Secrets not encrypted at rest in etcd | HIGH | Enable `EncryptionConfiguration` or migrate to Vault |
| S-02 | No rate limiting on order placement | HIGH | Envoy rate filter: 10 orders/s per JWT subject |
| S-03 | No idempotency key enforcement on order creation | MEDIUM | Require `X-Idempotency-Key` header; deduplicate in order-service |
| S-04 | JWT refresh token revocation not implemented | HIGH | Redis revocation list; token rotation on each refresh |
| S-05 | Kafka event signing absent for critical events | HIGH | ECDSA P-256 signatures on `OrderFilled`, `SettlementConfirmed` |
| S-06 | Settlement file replay attack possible | MEDIUM | Monotonic sequence + date validation in COBOL wrapper |
| S-07 | `kubectl exec` into production pods permitted | HIGH | OPA/Gatekeeper policy to block exec in `daytrader-prod` namespace |
| S-08 | Audit and application logs share same sink | MEDIUM | Separate `audit.events` Kafka topic → WORM sink; no dev write access |
| S-09 | No SIEM alerting on anomalous access | MEDIUM | Define and deploy detection rules for credential stuffing, unusual order volume, unauthorised topic access |
| S-10 | Backup encryption not mandated | HIGH | Enforce CMK-encrypted backups; CMK access restricted to DBA role |
| S-11 | EU PII egress to non-EU clusters not technically blocked | HIGH | Kubernetes `NetworkPolicy` + Istio `AuthorizationPolicy` deny egress of EU namespace to non-EU cluster endpoints |
| S-12 | COBOL SFTP private key accessible if namespace is compromised | MEDIUM | Rotate SFTP key via Vault on a 30-day schedule; key never written to disk (Vault Agent memory injection) |
| S-13 | Log scrubbing for PII not enforced | HIGH | Mandatory log-scrubbing sidecar (Fluent Bit with LUA filter) in all pods |
| S-14 | market-simulation-service accessible externally | HIGH | Restrict to `ClusterIP` only; no Ingress route; `AuthorizationPolicy` allows only CI/CD `ServiceAccount` and admin namespace |
| S-15 | No supply chain security (container image signing) | MEDIUM | Sign all images with Sigstore/Cosign; enforce admission via Connaisseur/Kyverno policy |

---

## 11. Risk Mitigation

### 11.1 Technical Risks

| Risk | Likelihood | Impact | Mitigation |
|------|------------|--------|-----------|
| Saga failure leaving inconsistent state | MEDIUM | HIGH | Saga orchestrator with compensating transactions; dead-letter queue for unresolvable failures; ops runbook for manual compensation |
| Kafka consumer lag causing stale quote data | MEDIUM | MEDIUM | Consumer lag alerts (Prometheus); auto-scaling consumers; circuit breaker falls back to last known good price |
| Cross-region replication delay >100ms | LOW | MEDIUM | MirrorMaker 2 tuning (`replication.factor`, `linger.ms`); alert if P99 replication lag >80ms; fallback to local cluster for market data |
| COBOL file format incompatibility | LOW | HIGH | Integration test suite that generates files and validates them against a COBOL test harness before each deployment; byte-exact comparison |
| Schema migration causing downtime | MEDIUM | HIGH | Flyway migrations run before pod rollout; backward-compatible schema changes only during strangler phase; feature flags to activate new columns |
| mTLS certificate expiry causing service outage | LOW | HIGH | `cert-manager` with automatic renewal at 80% TTL; alert at 70% TTL; tested rotation runbook |

### 11.2 Organisational Risks

| Risk | Mitigation |
|------|-----------|
| Team unfamiliarity with Istio | Dedicated platform team owns Istio; dev teams interact via curated `VirtualService` / `DestinationRule` templates |
| GDPR compliance gaps at launch | Legal review of data flows before Phase 2 go-live; DPO sign-off on EU data residency architecture |
| COBOL team unavailability | Shadow mode in Phase 3 gives 8-week validation window; COBOL interface documented in immutable spec |

---

## 12. Implementation Sequencing

### 12.1 High-Level Timeline

```
Weeks  1– 4:  Phase 0 — Infrastructure (K8s, Istio, Kafka, monitoring, Keycloak)
Weeks  5–10:  Phase 1 — Quote Service extraction + streaming
Weeks 11–18:  Phase 2 — Account Service + GDPR architecture + JWT auth
Weeks 19–28:  Phase 3 — Order + Portfolio Services + Settlement Adapter
Weeks 29–34:  Phase 4 — Market Simulation + Monolith decommission
```

### 12.2 Phase Gate Criteria

Each phase requires all of the following before traffic cutover:

1. **Functional equivalence**: New service passes the DayTrader benchmark suite (TradeScenario01–07) with results within 5% of monolith baseline.
2. **Performance**: P99 latency ≤ monolith P99 under equivalent load.
3. **Security**: All phase-specific security controls from §10 are implemented and validated (penetration test or automated DAST scan).
4. **Rollback tested**: Rollback procedure executed in staging; traffic restored to monolith within 60 seconds.
5. **GDPR (Phase 2+)**: DPO sign-off on data flow diagrams; erasure tested end-to-end.
6. **Observability**: Dashboards show RED (Rate, Errors, Duration) metrics; alerts firing correctly in staging.

### 12.3 Team Structure

| Team | Responsibility |
|------|---------------|
| Platform Team | Kubernetes, Istio, Kafka, Vault, CI/CD pipelines |
| Account Squad | `account-service`, `identity-provider` integration, GDPR erasure |
| Market Data Squad | `quote-service`, streaming architecture, regional replication |
| Trading Squad | `order-service`, `portfolio-service`, saga implementation |
| Integration Squad | `settlement-adapter-service`, COBOL interface, file tooling |
| Security Guild | Cross-cutting: threat modelling, SIEM rules, penetration testing, supply chain security |

---

## 13. Success Metrics

### 13.1 Operational

| Metric | Target |
|--------|--------|
| Deployment frequency | ≥ 1 deploy/service/week (vs. monthly monolith releases) |
| Mean Time to Recovery (MTTR) | < 15 minutes per service (vs. full-stack restart for monolith) |
| Quote update latency (P99, intra-region) | < 100ms |
| Order placement P99 latency | < 500ms |
| System availability | 99.95% (< 4.4h downtime/year) |

### 13.2 Security

| Metric | Target |
|--------|--------|
| All gaps from §10.5 resolved | By Phase 2 go-live for S-01 to S-07; all by Phase 3 |
| DAST scan — zero critical findings | Each phase gate |
| Secret rotation compliance | 100% of secrets rotated within policy TTL |
| Audit log completeness | 100% of financial transactions audited; zero gaps in WORM store |

### 13.3 Compliance

| Metric | Target |
|--------|--------|
| GDPR erasure completion | 100% within 30 days of request |
| EU PII stored in EU-West only | Verified by network policy + quarterly penetration test |
| Settlement reconciliation accuracy | 100% match between `order-service` records and COBOL confirmations |

---

## Appendix A: Technology Decision Log

| Decision | Option Chosen | Rationale |
|----------|--------------|-----------|
| Service mesh | Istio | mTLS, traffic management, observability out of the box; Kubernetes-native |
| Message broker | Apache Kafka | Durable, ordered, replayable; MirrorMaker 2 for cross-region; industry standard for financial event streaming |
| Identity provider | Keycloak | Open-source, OIDC/OAuth 2.0 compliant, EU-deployable for data residency; avoids vendor lock-in |
| Database | PostgreSQL | ACID compliance; Flyway compatible; strong partitioning support; enterprise support available |
| Secret management | HashiCorp Vault | Dynamic secrets, lease-based rotation, Kubernetes integration; HSM backend for highest-sensitivity keys |
| Tracing | OpenTelemetry + Jaeger | Vendor-neutral; Istio native integration; low overhead |
| COBOL bridge | Custom Java adapter (Legstar) | Precise COPYBOOK mapping; GPG signing; no COBOL source modification required |
| Schema versioning | Flyway | Code-first migrations; compatible with blue/green schema expansion pattern |

---

## Appendix B: References

- [Strangler Fig Pattern — AWS Prescriptive Guidance](https://docs.aws.amazon.com/prescriptive-guidance/latest/modernization-decomposing-monoliths/strangler-fig.html)
- [OWASP Microservices Security Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Microservices_Security_Cheat_Sheet.html)
- [Istio Distributed Tracing](https://istio.io/latest/docs/tasks/observability/distributed-tracing/)
- [GDPR Right to Erasure — EDPB Coordinated Enforcement 2025](https://www.edpb.europa.eu/news/news/2025/cef-2025-launch-coordinated-enforcement-right-erasure_en)
- [Architecting for Compliance: GDPR in Distributed Systems](https://developersvoice.com/blog/secure-coding/architecting-for-compliance/)
- [Fine-Tuning Kafka for Multi-Region Deployments](https://www.codefro.com/2024/08/28/fine-tuning-kafka-for-multi-region-deployments-advanced-configuration-techniques/)
- [IBM Mono2Micro: Transform Monolithic Java to Microservices](https://developer.ibm.com/tutorials/transform-monolithic-java-applications-into-microservices-with-the-power-of-ai/)
- [Kong: 10 Microservices Security Challenges](https://konghq.com/blog/engineering/10-ways-microservices-create-new-security-challenges)
- [Strangler Fig on Kubernetes — OneUptime](https://oneuptime.com/blog/post/2026-02-17-how-to-implement-the-strangler-fig-pattern-to-migrate-monoliths-to-microservices-on-gke/view)
