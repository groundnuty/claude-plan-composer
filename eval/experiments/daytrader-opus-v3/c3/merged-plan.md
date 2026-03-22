# Merged Plan

## DayTrader 7 Monolith-to-Microservices Migration — Comprehensive Plan

---

## 1. Executive Summary

This plan details the decomposition of Apache DayTrader 7 from a single-deployment Java EE 7 monolith into independently deployable microservices on Kubernetes with Istio service mesh. It synthesizes insights from four specialized assessments — critical review, maintainability, performance, and security — to produce an actionable migration strategy that addresses service decomposition, data migration, real-time streaming, COBOL settlement integration, GDPR compliance, and multi-region deployment.

**Key architectural decision**: We recommend a **3-service decomposition** (Account Service, Trading Service, Market Data Service) rather than the conventional 5-7 service split. DayTrader has only ~20 business methods and 5 JPA entities. The 3-service model keeps the critical `buy()`/`sell()` transaction within a single service boundary, dramatically reducing distributed transaction complexity while still achieving independent deployability and fault isolation. [Source: critical-review]

**Should this migration happen at all?** The plan honestly acknowledges that operational complexity increases by an order of magnitude while business logic remains identical. The migration is justified only if organizational scaling, team autonomy, regulatory mandates, or independent scaling requirements demand it. If proceeding, the 3-service decomposition with a platform-first approach is the lowest-risk path. The first 6 months will make things worse before they get better. [Source: critical-review]

---

## 2. Current Architecture Analysis

### 2.1 Monolith Structure

The monolith is organized as a Maven multi-module project with a single deployment EAR:

| Module | Responsibility | Key Classes |
|---|---|---|
| `daytrader-ee7-ejb` | Business logic, JPA entities, JMS, EJB session beans | `TradeAction`, `TradeServices` (interface), `TradeSLSBBean` (EJB), `TradeDirect` (JDBC), entity beans |
| `daytrader-ee7-web` | Servlets, JSPs, JSF, WebSockets, REST | `TradeAppServlet`, `TradeScenarioServlet`, `TradeServletAction`, `OrdersAlertFilter`, WebSocket handlers |
| `daytrader-ee7-wlpcfg` | Liberty server config | `server.xml`, JNDI, datasource config |
| `daytrader-ee7` | Parent/assembly POM | EAR packaging |

### 2.2 Core Interface — `TradeServices`

The `TradeServices` interface is the central coupling point — a God interface spanning 4 bounded contexts with 22 methods: [Source: maintainability]

- **Market/Quote**: `getMarketSummary()`, `getQuote()`, `getAllQuotes()`, `createQuote()`, `updateQuotePriceVolume()`
- **Trading**: `buy()`, `sell()`, `queueOrder()`, `completeOrder()`, `cancelOrder()`, `orderCompleted()`
- **Portfolio**: `getOrders()`, `getClosedOrders()`, `getHoldings()`, `getHolding()`
- **Account**: `getAccountData()`, `getAccountProfileData()`, `updateAccountProfile()`, `login()`, `logout()`, `register()`
- **Admin**: `resetTrade()`

### 2.3 Entity Model

Five JPA entities share a single relational database:

- `AccountDataBean` — user account (balance, creation date, login count)
- `AccountProfileDataBean` — user profile (name, address, email, credit card)
- `HoldingDataBean` — stock positions (quantity, purchase price, purchase date)
- `OrderDataBean` — trade orders (type, status, open/completion dates, quantity, price, fee)
- `QuoteDataBean` — stock quotes (symbol, company, price, volume, change)

### 2.4 Identified Coupling Problems

| Coupling Type | Location | Impact |
|---|---|---|
| **God interface** | `TradeServices` spans 4 bounded contexts | Any change forces recompilation of all implementations; violates ISP |
| **Shared database** | All 5 entities in one persistence unit | Schema changes cascade across unrelated domains |
| **Transactional coupling** | `buy()`/`sell()` update orders, holdings, quotes, and accounts in one JTA transaction | Cannot extract without distributed transaction strategy |
| **JMS tight binding** | `TradeBrokerMDB` and `TradeStreamerMDB` share deployment | Message contracts are implicit, not versioned |
| **Web-to-EJB coupling** | Servlets directly look up EJBs via JNDI | Presentation layer cannot be tested independently |

---

## 3. Target Service Decomposition

### 3.1 Recommended: 3-Service Decomposition

**Rationale**: The `buy()` operation in the monolith performs a single JPA transaction that (1) debits the account balance, (2) creates an order, (3) creates a holding, and (4) updates the quote volume. Splitting this across 4 services requires a distributed saga with compensation logic across 2^4 = 16 failure combinations per transaction type. `OrderDataBean` has a `@OneToOne` to `HoldingDataBean` and a `@ManyToOne` to `AccountDataBean` — orders and holdings are deeply coupled (a sell order *deletes* the holding). Merging them into a single Trading Service reduces distributed transaction scope dramatically. [Source: critical-review]

```
┌───────────────────────────────────────────────────────────────┐
│                  API Gateway (Istio Ingress)                   │
├──────────────────┬──────────────────┬─────────────────────────┤
│  Account Service │  Trading Service │  Market Data Service    │
│                  │                  │                         │
│  - Registration  │  - Buy/Sell      │  - Quote CRUD           │
│  - Login/Logout  │  - Order lifecycle│  - Market Summary      │
│  - Profile CRUD  │  - Holdings mgmt │  - Real-time streaming  │
│  - GDPR erasure  │  - Portfolio views│  - WebSocket gateway    │
│                  │  - Saga (local)  │                         │
├──────────────────┼──────────────────┼─────────────────────────┤
│  AccountDB       │  TradingDB       │  MarketDB + Redis       │
│  (PostgreSQL)    │  (PostgreSQL)    │  (PostgreSQL + cache)   │
└──────────────────┴────────┬─────────┴─────────────────────────┘
                            │
                   ┌────────┴────────┐
                   │   Event Bus     │
                   │   (Kafka)       │
                   └────────┬────────┘
                            │
                   ┌────────┴────────┐
                   │ COBOL Settlement│
                   │ Adapter Service │
                   └─────────────────┘
```

#### Service Definitions

**1. Account Service**
- Operations: `register`, `login`, `logout`, `getAccountData`, `getAccountProfileData`, `updateAccountProfile`, GDPR erasure orchestration
- Entities owned: `AccountDataBean`, `AccountProfileDataBean`
- Database: Dedicated PostgreSQL (EU-resident instance for EU users)
- Auth: Issues JWT on login; all other services validate JWT locally
- API: REST (external) + gRPC (internal)

**2. Trading Service** (merged Orders + Portfolios)
- Operations: `buy`, `sell`, `queueOrder`, `completeOrder`, `cancelOrder`, `orderCompleted`, `getOrders`, `getClosedOrders`, `getHoldings`, `getHolding`
- Entities owned: `OrderDataBean`, `HoldingDataBean`
- Database: Dedicated PostgreSQL
- Key benefit: The `buy()`/`sell()` transaction remains **local** — account balance debit is the only cross-service call (to Account Service), and quote volume update can be handled via async event
- Messaging: Kafka topics `order.placed`, `order.completed`, `order.cancelled`
- API: REST + gRPC internal
- **OrdersAlertFilter migration**: The monolith's `OrdersAlertFilter` (web layer) directly queries orders from EJB. In microservices, this becomes a REST call to Trading Service via the gateway — added network hop. **Mitigation**: Replace polling with WebSocket push for order alerts instead of request-per-page-load polling. [Source: maintainability]

**3. Market Data Service**
- Operations: `getQuote`, `getAllQuotes`, `createQuote`, `updateQuotePriceVolume`, `getMarketSummary`
- Entity owned: `QuoteDataBean`
- Database: PostgreSQL (source of truth) + Redis (read cache, <10ms reads)
- Streaming: Kafka topic `quote.updates` with regional consumers; WebSocket gateway for real-time client streaming
- API: REST + WebSocket + gRPC internal

**4. COBOL Settlement Adapter** (isolated service)
- Consumes: `order.completed` events from Kafka
- Produces: Fixed-width settlement files on EOD schedule via SFTP
- Ingests: Settlement confirmation files, publishes `settlement.confirmed` events
- Database: Own PostgreSQL for tracking batch submissions
- Design: File format defined as declarative YAML config (not hardcoded); idempotent via batch IDs [Source: maintainability]

### 3.2 Trade-off: 3-Service vs 5-Service Decomposition

| Factor | 3 Services | 5 Services |
|--------|-----------|-----------|
| Distributed transaction complexity | LOW — buy/sell stays local in Trading Service | HIGH — saga across 4 services with 16 failure modes |
| Team autonomy | Moderate — 3 teams | High — 5 teams |
| Independent scaling | Orders and Holdings scale together (usually appropriate) | Can scale Orders and Holdings independently (rarely needed) |
| Deployment risk | Lower — fewer moving parts | Higher — more coordination needed |
| Future evolution | Can split Trading Service later if needed | Already split but may need to merge if consistency too hard |

**Recommendation**: Start with 3 services. If the Trading Service team grows beyond 8-10 engineers or if orders and holdings genuinely need independent scaling, split at that point. You can always decompose further, but it's very hard to re-merge. [Source: critical-review]

### 3.3 The `buy()` Transaction Flow (3-Service Model)

```
Client → API Gateway → Trading Service
                            │
                            ├─ 1. Validate order (local)
                            ├─ 2. Sync call: Account Service → reserve funds
                            ├─ 3. Create order record (local DB)
                            ├─ 4. Create/update holding (local DB)
                            ├─ 5. Commit local transaction
                            ├─ 6. Async event: order.completed → Kafka
                            │       └─ Market Data Service updates quote volume
                            └─ 7. If step 2 fails: reject order (no compensation needed)
                               If steps 3-4 fail: call Account Service → release funds
```

**Key insight**: With the 3-service model, only one cross-service synchronous call is needed (Account balance reservation). Quote volume update is eventually consistent via async events — acceptable since volume is a best-effort metric. This eliminates the need for a full saga orchestrator. [Source: critical-review]

### 3.4 Market Summary — Cross-Service Query

`getMarketSummary()` queries quotes (top gainers/losers) and aggregates portfolio data. In the 3-service model:

- Market Data Service owns quote data directly and computes gainers/losers locally
- Portfolio aggregation (total market volume) is handled via a locally cached materialized view refreshed every 15 seconds from `order.completed` events
- **Rationale**: Market summary is a best-effort display metric — 15-second staleness is acceptable. This avoids a distributed query or separate aggregation service. [Source: critical-review, maintainability]

---

## 4. Security Architecture

### 4.1 Authentication & Identity

#### 4.1.1 Service-to-Service Authentication
- **Mechanism**: Istio mTLS in STRICT mode mesh-wide via `PeerAuthentication` at root namespace
- **Identity**: SPIFFE-based workload identities (`spiffe://cluster.local/ns/<namespace>/sa/<service-account>`)
- **Certificate rotation**: Automated by Istio; default 24-hour TTL
- **Migration risk**: During strangler fig transition, some services may temporarily run in PERMISSIVE mTLS mode to allow the monolith (outside the mesh) to communicate. **Mitigation**: Minimize permissive windows to <2 weeks per phase; use Kubernetes NetworkPolicies as secondary enforcement; log and alert on any non-mTLS connections. [Source: security]

#### 4.1.2 End-User Authentication
- **Mechanism**: OAuth 2.0 / OIDC via external Identity Provider (e.g., Keycloak)
- **Token format**: JWT with short-lived access tokens (15 min) and refresh tokens (sliding window)
- **Gateway enforcement**: Istio `RequestAuthentication` + `AuthorizationPolicy` at ingress gateway validates JWTs before routing
- **Critical pre-requisite**: Implement JWT-based auth **before extracting the first service** to avoid session-sharing complexity during coexistence. The monolith currently uses `HttpSession`; a session-to-JWT bridge is needed during transition. [Source: critical-review, security]
- **Bridge security**: Bridge issues short-lived JWTs from validated sessions; binds tokens to client fingerprint (IP + User-Agent hash); invalidates session upon JWT issuance to prevent replay. [Source: security]

#### 4.1.3 Per-Service JWT Validation
- Account Service issues JWTs on login. All other services validate JWTs locally using a shared validation library — no callback to Account Service required. This prevents Account Service from becoming a runtime bottleneck. [Source: maintainability]
- Each service independently validates JWT claims (defense-in-depth, not just gateway). Istio `AuthorizationPolicy` can additionally enforce `request.auth.claims` matching. [Source: security]

#### 4.1.4 COBOL Settlement System Authentication
- SFTP with client certificate auth for file transfer (never plain FTP or NFS)
- Digital signatures (HMAC-SHA256) on settlement files; adapter validates before processing
- File integrity monitoring (e.g., OSSEC/Wazuh) on the exchange directory
- Append-only audit log of all files received/sent with timestamps and checksums
- **Risk**: File injection/tampering, unauthorized file placement. [Source: security]

### 4.2 Authorization & Access Control

#### 4.2.1 Zero-Trust Service-Level Authorization
Default-deny posture across all namespaces. Each service only accepts calls from explicitly allowed source principals:

```yaml
# Default-deny
apiVersion: security.istio.io/v1
kind: AuthorizationPolicy
metadata:
  name: default-deny
  namespace: daytrader
spec: {}
---
# Example: Only Trading Service may call Account Service's reserve-funds endpoint
apiVersion: security.istio.io/v1
kind: AuthorizationPolicy
metadata:
  name: allow-trading-to-account
  namespace: daytrader
spec:
  selector:
    matchLabels:
      app: account-service
  action: ALLOW
  rules:
  - from:
    - source:
        principals: ["cluster.local/ns/daytrader/sa/trading-service"]
    to:
    - operation:
        methods: ["POST"]
        paths: ["/api/accounts/*/reserve-funds", "/api/accounts/*/release-funds"]
```

[Source: security]

#### 4.2.2 User-Level Authorization
- RBAC model with roles: `TRADER`, `ADMIN`, `AUDITOR`, `SYSTEM`
- Role claims embedded in JWT; enforced at each service (not just gateway)
- **Risk**: If role validation only occurs at the gateway, a compromised internal service could forge requests with elevated privileges [Source: security]

#### 4.2.3 Kubernetes RBAC
- Principle of least privilege for all service accounts
- Restrict who can create/modify Istio security resources (`AuthorizationPolicy`, `PeerAuthentication`) to platform SREs only
- OPA/Gatekeeper policies to validate Istio resource creation
- GitOps-only deployment (ArgoCD) with PR review requirements for security resources [Source: security]

### 4.3 Confidentiality & Data Protection

| Layer | Mechanism | Notes |
|-------|-----------|-------|
| In-transit (east-west) | Istio mTLS (TLS 1.3) | Automatic for all mesh traffic |
| In-transit (north-south) | TLS 1.3 at ingress gateway | Certificate managed via cert-manager |
| At-rest (databases) | AES-256 TDE or filesystem encryption | Per-database encryption keys in Vault |
| At-rest (secrets) | HashiCorp Vault with CSI driver | Never use default K8s Secrets (base64, not encrypted) |
| At-rest (settlement files) | GPG/PGP encryption | Files encrypted before placement on shared storage |

**Hard-coded credentials risk**: DayTrader monolith has database credentials in `server.xml` (Liberty config). These must NOT be carried into container images. All credentials externalized to Vault; inject via environment variables or mounted volumes at runtime. Container images must be scannable and credential-free. [Source: security]

### 4.4 PII Classification [Source: security]

| Data Element | Classification | Services Holding | GDPR Relevant |
|-------------|---------------|------------------|---------------|
| User name, email, address | PII - High | Account Service | Yes |
| Account balance | PII - High | Account Service, Trading Service | Yes |
| Trading history | PII - Medium | Trading Service | Yes |
| Stock quotes | Public | Market Data Service | No |
| Session tokens | Sensitive | API Gateway | No (ephemeral) |
| Settlement records | PII - Medium | Settlement Adapter | Yes |

### 4.5 Integrity

#### 4.5.1 Transaction Integrity in the 3-Service Model
With the 3-service decomposition, the buy/sell transaction scope is dramatically reduced:
- Orders + Holdings are local to Trading Service (single ACID transaction)
- Account balance reservation is a synchronous cross-service call with simple compensation (release funds on failure)
- Quote volume update is async (eventual consistency, acceptable for this metric)

**No full saga orchestrator needed.** The only "saga" is a two-step pattern: reserve funds → execute trade (or release funds on failure). [Source: critical-review]

#### 4.5.2 Event Integrity
- Events on the Kafka bus must be tamper-proof: use signed event payloads (HMAC) with source principal verification via event metadata
- Idempotency keys prevent replay attacks
- **Saga poisoning risk**: A compromised service could emit fraudulent compensating events (e.g., false `FundsCredited` to inflate balances). **Mitigation**: Event schema validation at consumer side; source principal verification; reconciliation jobs to detect discrepancies. [Source: security]

#### 4.5.3 Container Image Integrity
- All images signed with cosign (Sigstore)
- Kubernetes admission controller (Kyverno or OPA) rejects unsigned images
- Base images from curated, scanned internal registry only
- SBOM generation for every image; Dependabot/Snyk for dependency scanning; pin specific image digests (not tags) [Source: security]

### 4.6 Accountability & Audit

- **Distributed tracing**: OpenTelemetry SDK in each service; traces exported to Jaeger/Tempo. Authentication failures, authorization denials, and data access logged with trace IDs.
- **PII in traces**: PII scrubbing in the OpenTelemetry collector pipeline before storage; retention policies aligned with GDPR. [Source: security]
- **Immutable audit log**: Financial operations (orders, balance changes, account modifications) written to append-only storage (S3 with object lock or dedicated audit database). Audit events sent to a dedicated, independently secured audit service — a compromised service cannot tamper with its own audit trail. [Source: security]
- **GDPR audit trail**: All PII access logged (who, what, when, why). DSARs and erasure requests tracked in a dedicated GDPR compliance ledger. [Source: security]

### 4.7 Network Security

#### 4.7.1 Network Segmentation
```
┌─────────────────────────────────────────────────┐
│                 Kubernetes Cluster               │
│  ┌──────────────┐  ┌─────────────────────────┐  │
│  │ ingress-ns   │  │    daytrader-ns          │  │
│  │ (Gateway)    │──│  Account, Trading,       │  │
│  │              │  │  Market Data Services    │  │
│  └──────────────┘  └────────────┬────────────┘  │
│                                  │               │
│  ┌──────────────┐  ┌────────────▼────────────┐  │
│  │ monitoring-ns│  │  settlement-ns           │  │
│  │ (Prometheus, │  │  (Settlement Adapter,    │  │
│  │  Grafana)    │  │   SFTP endpoint)         │  │
│  └──────────────┘  └────────────────────────┘   │
│                                                  │
│  ┌──────────────┐  ┌────────────────────────┐   │
│  │ data-ns      │  │  kafka-ns               │   │
│  │ (Databases)  │  │  (Event Bus)            │   │
│  └──────────────┘  └────────────────────────┘   │
└─────────────────────────────────────────────────┘
```

- Kubernetes `NetworkPolicy` enforces namespace-level isolation as defense-in-depth behind Istio
- Database namespace only accepts connections from application service pods (specific labels)
- Settlement namespace is further isolated; only Settlement Adapter pod can reach the SFTP endpoint
- **Egress control**: Istio `ServiceEntry` + egress gateway to whitelist external destinations; alert on unexpected egress traffic [Source: security]

#### 4.7.2 DDoS and Rate Limiting
- Istio rate limiting at ingress gateway (global and per-user)
- Market Data Service gets dedicated rate-limit policy (high baseline, adaptive)
- WebSocket/SSE streaming endpoints: per-connection message rate limits; connection count limits per user; circuit breaker [Source: security]

### 4.8 Flagged Security Concerns Summary [Source: security]

| # | Concern | Category | Mitigation |
|---|---------|----------|------------|
| F1 | Permissive mTLS during migration | Authentication | Time-box to <2 weeks; NetworkPolicy backup |
| F2 | Session-to-JWT bridge vulnerabilities | Authentication | Short-lived tokens; client fingerprinting |
| F3 | COBOL file exchange lacks crypto auth | Authentication | SFTP + HMAC-SHA256 + GPG encryption |
| F4 | Gateway-only auth → privilege escalation | Authorization | Per-service JWT validation |
| F5 | Developer access to Istio security resources | Authorization | OPA/Gatekeeper + GitOps-only |
| F6 | K8s Secrets base64 exposure | Confidentiality | Vault with CSI driver |
| F7 | Hard-coded credentials in Liberty config | Confidentiality | Externalize to Vault |
| F8 | Event bus poisoning | Integrity | SASL auth + ACLs + event signing |
| F9 | Supply chain attacks via container images | Integrity | cosign + admission control + SBOM |
| F10 | PII in distributed traces | Confidentiality | Collector-side PII scrubbing |
| F11 | Audit log tampering | Accountability | Append-only storage; dedicated audit service |
| F12 | Cross-region EU data leakage | Compliance | Region-aware routing; reject cross-region writes |
| F13 | Incomplete erasure across services | Compliance | Service registry + compliance tests |
| F14 | Erasure of data in backups | Compliance | Crypto-shredding (per-user encryption keys) |
| F15 | WebSocket hijacking | Confidentiality | JWT on upgrade; periodic re-validation; wss:// only |
| F16 | Quote manipulation via Kafka | Integrity | Event signing; anomaly detection on price changes |
| F17 | Settlement file injection | Integrity | Strict parsing; fuzz testing; sandboxed parser |
| F18 | Health endpoint information disclosure | Confidentiality | Minimal response; detailed info on management port only |
| F19 | CI/CD pipeline compromise | Integrity | Signed images; branch protection; separate prod credentials |
| F20 | Unrestricted egress | Confidentiality | Istio ServiceEntry + egress gateway |
| F21 | Schema migration dual-write window | Integrity | Single-writer semantics; time-box to 2 weeks |
| F22 | Batch timing attack on settlement files | Integrity | Sequence numbers; expected file count; alerting on anomalies |

---

## 5. Data Strategy

### 5.1 Database-per-Service

| Service | Tables Owned | Database Technology | Rationale |
|---|---|---|---|
| Account Service | `accountejb`, `accountprofileejb` | PostgreSQL (per-region for GDPR) | Relational integrity for financial data; encryption at rest |
| Trading Service | `orderejb`, `holdingejb` | PostgreSQL | ACID for order state machine + holding lifecycle in single transaction |
| Market Data Service | `quoteejb` | PostgreSQL + Redis | Redis for hot-path reads (<10ms); PostgreSQL for durability |
| Settlement Adapter | `settlements` (new) | PostgreSQL | Track batch submissions independently |

**Anti-pattern avoided**: Do NOT use event sourcing. DayTrader entities are simple mutable state — account balances change, order statuses change. Retrofitting event sourcing onto a system not designed for it is massive over-engineering. Use CDC (Debezium) for cross-service data propagation if needed, but keep per-service data models as straightforward CRUD. [Source: critical-review]

### 5.2 Per-Service Database Sizing [Source: performance]

| Service | Estimated Size (10M users) | IOPS Profile | Connection Pool |
|---|---|---|---|
| Market Data Service | Redis: 2 GB (10K symbols × 200B), PG: 500 MB | 30K reads/s, 100 writes/s | Redis: 200, PG: 20 |
| Trading Service | 70 GB (100M orders + 50M holdings) | 4K writes/s peak, 4K reads/s | 100 per replica |
| Account Service | 10 GB | 500 reads/s, 100 writes/s | 50 |
| Settlement Adapter | 5 GB | Batch only | 20 |

### 5.3 Scalability Ceilings [Source: performance]

| Component | Ceiling | Symptom | Escape Hatch |
|---|---|---|---|
| PostgreSQL (Trading DB) | ~8K write TPS per primary | Replication lag, connection exhaustion | Shard by account ID hash; use Citus or partition tables |
| Redis (Quote cache) | ~100K ops/s per node | Latency spike >5ms | Redis Cluster with 3+ shards |
| Kafka (per partition) | ~10K msg/s (single consumer bound) | Consumer lag growth | Increase partitions (rebalance disruption) |
| Istio control plane | ~1000 services / 5000 pods | Config push latency >5s | Unlikely to hit with 3-4 services |

### 5.4 Event-Driven Data Synchronization

Services that need data from other services use **events**, not direct queries:

- **Trading → Market Data**: `order.completed` event triggers `updateQuotePriceVolume` (volume update)
- **Trading → Account**: Synchronous call for fund reservation/release during buy/sell; `order.completed` event for balance confirmation
- **Market Data → Streaming**: `quote.updated` event fans out to regional Kafka clusters

**Kafka topic schema governance**: All events use Avro schemas registered in a Schema Registry. Schema evolution follows backward-compatible rules only (new optional fields, no field removal). Breaking schema changes are the #1 cause of cascading failures in event-driven systems. [Source: maintainability]

**Kafka security**: SASL/SCRAM or mTLS for client auth; per-service ACLs (each service can only produce to its own topics and consume from explicitly allowed topics); TLS for in-transit; at-rest encryption for log segments. [Source: security]

### 5.5 Data Migration Approach

**Phase 1 — Logical separation**: Introduce schema-per-domain in the monolith's single database (no code changes required).

**Phase 2 — Physical separation per extracted service**:
1. **Dual-write phase** (time-boxed to 2 weeks max): Monolith writes to both old shared DB and new service DB. Maintain single-writer semantics — monolith writes proxied through the microservice API. [Source: security]
2. **Backfill**: Historical data migrated via batch job to new service DB
3. **Validation**: Automated comparison of query results between old and new DB. Hourly reconciliation jobs detect drift. [Source: maintainability]
4. **Cutover**: Monolith stops writing to extracted tables; new service is sole owner
5. **Cleanup**: Drop extracted tables from monolith DB after 2-week grace period

**Phase 3**: Decommission shared database once all services own their data.

### 5.6 Foreign Key Integrity Across Services

`OrderDataBean.QUOTE_SYMBOL` (now in Trading Service) references `QuoteDataBean` (now in Market Data Service). This becomes a soft reference. [Source: critical-review]

- **Mitigation**: Trading Service caches quote symbols locally (refreshed from `quote.updated` events). Quote deletion is prohibited in production (only via `resetTrade()`).
- **The `resetTrade()` problem**: This benchmarking method nukes all data across all entities. In a decomposed system, this becomes a distributed operation. Since DayTrader is primarily a benchmark, losing this capability defeats its purpose. Solution: Each service exposes a `/test/reset` endpoint (disabled in production via feature flag). An orchestration script calls them in dependency order: Trading → Account → Market Data. [Source: critical-review]

### 5.7 GDPR Data Residency and Right to Erasure

#### Data Residency
- Account Service deploys a dedicated PostgreSQL instance in EU-West for EU users
- User-region binding at registration, stored as immutable attribute; region stored in JWT claims
- API Gateway routes EU users exclusively to EU-West services using geo-IP + user region claim in JWT
- **Non-EU services never persist EU PII** — they receive only opaque user IDs
- **Failover policy**: EU users experience degraded availability rather than compliance violation — failover to non-EU regions disabled for EU user data paths. Services reject writes for users whose region doesn't match the service's deployment region. [Source: security]
- **Cross-region order processing**: If an EU user submits an order and the Trading Service primary is in US-East, the write must be routed to the EU-West Trading Service instance. This adds 70-80ms of latency. **Solution**: Deploy full Trading and Account service replicas in EU-West with local databases. Use Istio locality-aware routing to pin EU users to EU-West instances. [Source: performance]

#### Right to Erasure (Article 17)

Erasure orchestration flow:
1. User requests erasure → Account Service
2. Account Service publishes `user.erasure.requested` event
3. All services holding user-linked data (Trading, Settlement Adapter) subscribe and purge within 72 hours
4. Each service publishes `user.erasure.completed` event
5. Account Service aggregates confirmations; marks erasure complete in GDPR Compliance Ledger

**Per-service erasure strategy**:

| Service | Strategy | Retention Exception |
|---------|----------|-------------------|
| Account Service | Hard delete profile; anonymize account (replace PII with hash) | Financial regulatory retention (anonymized) |
| Trading Service | Anonymize user reference in order/holding records | 7-year retention with anonymized user ID (MiFID II) |
| Settlement Adapter | Anonymize user reference in settled trade files | Regulatory retention of anonymized records |
| Market Data Service | No user PII stored | N/A |
| Audit logs | Pseudonymize user identifiers | Retain anonymized logs per regulation |
| Kafka topics | Publish tombstone records keyed by user ID | Log compaction removes after retention |
| Backups | **Crypto-shredding**: Encrypt per-user PII with user-specific key; on erasure, destroy key | Backup data unreadable without key |

[Source: security, maintainability]

**Regulatory tension**: GDPR "right to erasure" conflicts with financial record-keeping regulations (MiFID II requires trade records for 5-7 years). Resolution: Anonymize rather than delete financial records — replace PII with irreversible hashes while retaining the transaction data. **Perform legal review before finalizing this approach.** [Source: critical-review]

**Incomplete erasure prevention**: Service registry with mandatory PII declaration; `daytrader-gdpr-commons` shared library provides standard erasure handler interface. CI/CD pipeline checks that any service with user-data annotations implements the erasure handler. Automated compliance test: create synthetic user → erasure request → verify no data across all databases and Kafka topics. [Source: maintainability, security]

---

## 6. Performance and Scalability

### 6.1 Latency Budget Allocation [Source: performance]

The 100ms latency budget for real-time quote updates must be decomposed:

| Segment | Budget |
|---|---|
| Market Data Service internal processing | 5 ms |
| Istio sidecar proxy (both hops) | 6–10 ms |
| Intra-region network (pod-to-pod) | 1–2 ms |
| Cross-region replication (US-East → EU-West) | 70–80 ms |
| Serialization / deserialization | 2–3 ms |
| **Total** | **84–100 ms** |

**Critical finding**: The <100ms budget is **physically impossible for APAC** if data originates from US-East (~120-160ms network latency alone). The requirement must be clarified as **intra-region** latency. **Recommendation**: Renegotiate APAC SLA to <200ms, or deploy independent market data ingestion endpoints in each region. [Source: critical-review, performance]

### 6.2 Service Mesh Overhead [Source: performance]

| Metric | Value |
|---|---|
| p50 latency added per hop | 3 ms (at 1000 RPS) |
| p99 latency added per hop | 10 ms (at 1000 RPS) |
| CPU per sidecar | 0.20 vCPU at 1000 RPS |
| Memory per sidecar | 60 MB |
| mTLS overhead (sidecar mode) | +166% latency |

A `buy()` order in the 3-service model traverses: Ingress → Trading Service → Account Service → back = ~2 mesh hops = +20ms p99. This is significantly better than the 5-service model (~4 hops = +40ms). [Source: performance, critical-review]

**Recommendation**: Consider Istio Ambient Mesh (ztunnel-based, no sidecars) for Market Data Service to reduce mTLS latency from +166% to +8%. [Source: performance]

### 6.3 Portfolio Fan-Out Mitigation

A user with 50 holdings needs current quote prices for all 50 symbols. Without batching, this is 50 network calls.

**Solution**: Market Data Service exposes a **batch quote API** (`POST /quotes/batch` with array of symbols). Trading Service calls this once for portfolio views. Implement before the migration proceeds past Phase 2. [Source: performance]

### 6.4 Circuit Breaker Configuration [Source: performance]

| Service | Max Connections | Max Pending Requests | Max Retries | Outlier Detection |
|---|---|---|---|---|
| Market Data Service | 1000 | 500 | 1 (idempotent reads) | 3 consecutive 5xx → 30s ejection |
| Trading Service | 500 | 200 | 0 (non-idempotent writes — never retry financial operations) | 5 consecutive 5xx → 60s ejection |
| Account Service | 200 | 100 | 2 | 3 consecutive 5xx → 30s ejection |

**Critical note**: Circuit breakers achieve *availability* isolation (Market Data Service stays up when Trading Service is down), but they don't address *data consistency*. If a quote volume update fails because Trading Service is down, the quote volume becomes stale. This is acceptable — volume is a best-effort metric. [Source: critical-review]

### 6.5 Kubernetes Resource Planning [Source: performance]

| Service | Replicas (steady) | Replicas (peak) | CPU Request | CPU Limit | Memory Request | Memory Limit | HPA Target |
|---|---|---|---|---|---|---|---|
| Market Data Service | 5 | 15 | 500m | 2000m | 512 Mi | 1 Gi | 60% CPU |
| Trading Service | 4 | 12 | 500m | 2000m | 512 Mi | 1 Gi | 70% CPU |
| Account Service | 2 | 5 | 250m | 1000m | 256 Mi | 512 Mi | 70% CPU |
| Settlement Adapter | 1 | 1 | 250m | 500m | 256 Mi | 512 Mi | N/A (CronJob) |
| WebSocket Gateway | 10 | 20 | 1000m | 4000m | 1 Gi | 2 Gi | Connection count |
| Istio Ingress GW | 3 | 6 | 1000m | 2000m | 512 Mi | 1 Gi | 60% CPU |

**Per-region cluster sizing**:

| Resource | Steady State | Peak |
|---|---|---|
| Total CPU requests | ~16 vCPU | ~50 vCPU |
| Total memory requests | ~9 Gi | ~27 Gi |
| Node count (8 vCPU, 32 Gi) | 3 nodes | 8 nodes |

**Pre-warm node pools to 5 nodes minimum** to handle burst scenarios without waiting for cluster autoscaler (2-3 min provisioning time). [Source: performance]

### 6.6 HPA Responsiveness [Source: performance]

| Parameter | Value | Rationale |
|---|---|---|
| HPA sync period | 15 s (default) | Acceptable for gradual ramp |
| Scale-up stabilization | 0 s | Fast reaction to burst |
| Scale-down stabilization | 300 s | Prevent flapping |
| Custom metric: order queue depth | >100 pending | Scale Trading Service on backpressure, not just CPU |

**JVM cold start concern**: 30-90 seconds before new pod serves traffic. Consider GraalVM native images for Market Data Service to achieve <2s startup. [Source: performance]

### 6.7 Infrastructure Cost Comparison [Source: performance]

| Configuration | Monthly Cost (per region) | Monthly Cost (3 regions) |
|---|---|---|
| Monolith (single Liberty + DB) | ~$2,000 | ~$6,000 |
| 3-service microservices | ~$9,000-$12,000 | ~$27,000-$36,000 |

The microservices architecture is **4.5-6× more expensive** in infrastructure. Break-even requires traffic variability exceeding 3:1 (peak:steady) since microservices scale dynamically while monolith provisions for peak. [Source: performance]

### 6.8 Required Benchmarks (Must Complete Before Migration) [Source: performance]

| # | Benchmark | Purpose | Method |
|---|---|---|---|
| 1 | Monolith baseline throughput/latency | Comparison point | JMeter at 1K, 5K, 10K concurrent users |
| 2 | Market Data Service: Redis vs direct DB | Validate cache benefit | A/B test at 10K RPS |
| 3 | Istio Ambient vs sidecar mode | Quantify mesh overhead reduction | Fortio at 1K–30K RPS |
| 4 | Buy/sell with cross-service account call | Measure distributed overhead | Synthetic order flow |
| 5 | WebSocket gateway pod capacity | Connections-per-pod ceiling | Gatling WebSocket at 10K/25K/50K |
| 6 | Cross-region Kafka MirrorMaker 2 lag | Quote freshness validation | Timestamped messages, measure consumer lag |
| 7 | PostgreSQL connection pool saturation | Per-service ceiling | Increase RPS until wait time > 50ms |
| 8 | GDPR erasure cascade performance | Time to delete all user data | Erasure for user with 1000 orders, 100 holdings |

**Performance regression threshold**: Define maximum acceptable regression before migration begins (recommended: <20% latency increase for buy/sell, <10% for quote reads). Establish baselines with existing JMeter suite. [Source: critical-review, performance]

---

## 7. Real-Time Streaming Architecture

### 7.1 Multi-Region Kafka Topology

```
                    US-East DC                EU-West DC               APAC DC
                   ┌──────────┐            ┌──────────┐            ┌──────────┐
                   │ Kafka    │            │ Kafka    │            │ Kafka    │
                   │ Cluster  │◄──Mirror──►│ Cluster  │◄──Mirror──►│ Cluster  │
                   │ (source) │  Maker 2   │ (replica)│  Maker 2   │ (replica)│
                   └────┬─────┘            └────┬─────┘            └────┬─────┘
                        │                       │                       │
                   ┌────┴─────┐            ┌────┴─────┐            ┌────┴─────┐
                   │ Market   │            │ Market   │            │ Market   │
                   │ Data Svc │            │ Data Svc │            │ Data Svc │
                   │ (WS GW)  │            │ (WS GW)  │            │ (WS GW)  │
                   └──────────┘            └──────────┘            └──────────┘
```

Each regional gateway is the same Docker image with region-specific config (ConfigMap). No region-specific code branches. [Source: maintainability]

### 7.2 Kafka Cluster Sizing (per region) [Source: performance]

| Parameter | Value |
|---|---|
| Message rate | 10,000 msg/s (10K symbols × 1 update/s) |
| Message size | ~200 bytes |
| Throughput | 2 MB/s inbound, 6 MB/s with replication factor 3 |
| Partitions | 50 (hash by symbol for per-symbol ordering) |
| Cluster spec | 3 brokers, 4 vCPU, 16 GB RAM, 500 GB SSD each |

### 7.3 WebSocket Fan-Out [Source: performance]

| Parameter | Value |
|---|---|
| Concurrent connections per region | 50,000 (estimated) |
| Updates per connection | 10/s (~10 symbols watched) |
| Total outbound messages | 500,000 msg/s per region |
| Gateway pods needed | 10-20 per region (10K-30K connections each) |

### 7.4 Cross-Region Latency Matrix [Source: performance]

| Route | Expected Latency | Within 100ms Budget? |
|---|---|---|
| US-East ↔ US-East (intra-region) | 1–5 ms | Yes |
| US-East → EU-West | 70–85 ms | Marginal |
| US-East → APAC (Tokyo) | 120–160 ms | **No** |
| EU-West → APAC | 180–220 ms | **No** |

**Decision**: 100ms SLA applies intra-region only. APAC SLA is <200ms. If unacceptable, deploy market data ingestion endpoints in each region.

### 7.5 Streaming Source Migration

DayTrader's `updateQuotePriceVolume()` is a synchronous JPA update. Converting to streaming requires application-level event emission from Market Data Service on every quote write. CDC (Debezium) from the per-service database is an alternative but adds operational complexity. **Recommendation**: Application-level events emitted directly from the write path. [Source: critical-review]

### 7.6 WebSocket Security [Source: security]
- Validate JWT on WebSocket upgrade handshake
- Re-validate token periodically (piggyback on heartbeat)
- Use `wss://` exclusively
- Market Data Service signs quote events; validates signature before broadcasting
- Anomaly detection on quote price changes (flag >10% jumps for manual review)

### 7.7 Volume Estimation Gap [Source: critical-review]

DayTrader has a configurable number of quotes (default ~400). The streaming architecture must be sized based on actual production configuration. At 400 symbols × N updates/second × 3 regions × M subscribers, throughput requirements vary dramatically. A Kafka cluster for 1,000 events/sec is very different from one for 1,000,000 events/sec. The sizing in §7.2 assumes 10K symbols — validate this against actual deployment configuration.

---

## 8. COBOL Settlement Adapter

### 8.1 Architecture

```
┌──────────────────────────────────────────────────────┐
│                 Settlement Adapter Service            │
│                                                      │
│  ┌──────────────┐  ┌─────────────┐  ┌────────────┐ │
│  │Kafka Consumer│  │File         │  │SFTP        │ │
│  │(order.       │─►│Formatter    │─►│Writer      │ │
│  │ completed)   │  │(fixed-width)│  │(cert auth) │ │
│  └──────────────┘  └─────────────┘  └────────────┘ │
│                                                      │
│  ┌──────────────┐  ┌─────────────┐  ┌────────────┐ │
│  │SFTP          │  │File Parser  │  │Kafka       │ │
│  │Reader       │─►│(fixed-width)│─►│Producer    │ │
│  │             │  │+ HMAC verify│  │(settlement.│ │
│  └──────────────┘  └─────────────┘  │ confirmed) │ │
│                                      └────────────┘ │
└──────────────────────────────────────────────────────┘
```

### 8.2 Design Decisions

- **File format as code**: Fixed-width field definitions in declarative YAML config, not hardcoded. When COBOL layouts change, only config changes — no recompilation. [Source: maintainability]
- **Idempotency**: Each settlement file includes a batch ID. Reprocessing the same file is a no-op.
- **Isolation**: The adapter is the only service that knows about the COBOL system. If the settlement system is replaced, only this adapter changes.
- **Settlement cutoff**: Use a timestamp-based cutoff. Orders completed before cutoff go to current batch; orders after go to next batch. Implement as PostgreSQL `REPEATABLE READ` snapshot read. [Source: performance]
- **New order state**: The adapter introduces a "pending settlement" state between trade execution and settlement confirmation. This state doesn't exist in the current `OrderDataBean` state machine (open, processing, completed, cancelled, closed). The Trading Service data model must add this state. [Source: critical-review]
- **Transactional outbox**: If the adapter crashes after generating the batch file but before recording submissions, orders will be double-settled or never settled. Use the transactional outbox pattern for tracking submitted orders. [Source: critical-review]
- **Batch timing attack protection**: Sequence numbers in file headers; expected file count per batch; alerting on missing or duplicate files. [Source: security]

### 8.3 Testing

- Test with sample fixed-width files in CI without the actual COBOL system (mock SFTP server)
- Fuzz testing of the file parser for injection vulnerabilities [Source: security]
- Input validation with allowlists for field values; sandboxed parsing environment [Source: security]
- **Acknowledge**: This adapter will be the least-tested, most fragile component. Testing the actual COBOL integration is nearly impossible in CI (options: mock COBOL with high mock-drift risk, or real COBOL in staging with slow feedback). Invest in daily automated reconciliation against the settlement system as a safety net. [Source: critical-review]

### 8.4 Batch File Performance [Source: performance]

| Parameter | Value |
|---|---|
| Daily trade volume (peak) | 500,000 trades |
| Fixed-width record size | ~500 bytes |
| Total file size | 250 MB |
| Generation target | <15 minutes |
| Required throughput | ~280 KB/s (no bottleneck) |

**Data consistency window**: The adapter must query completed orders while new orders may still be arriving. **Mitigation**: Use settlement cutoff timestamp with `REPEATABLE READ` isolation. Orders after cutoff go to next batch. Validate: measure query time for extracting 500K order records — should complete in <60 seconds on properly indexed PostgreSQL. [Source: performance]

---

## 9. Deployment and Migration Sequencing

### 9.1 Key Principle: Platform First, Then Decompose

Containerize the monolith on Kubernetes **before** extracting services. This separates infrastructure risk from architecture risk. Running the monolith in a container validates the Kubernetes/Istio/observability stack without changing any application architecture. [Source: critical-review]

### 9.2 Migration Phases

| Phase | Duration | Activity | Risk |
|---|---|---|---|
| **Phase 0** | 4 weeks | **Platform setup + monolith containerization**: K8s clusters (3 regions), Istio mesh (strict mTLS), Kafka clusters, observability stack (OpenTelemetry, Prometheus, Jaeger), Vault, CI/CD pipelines. Containerize monolith and deploy on K8s. **Security gate**: Pen test containerized monolith. | Low |
| **Phase 1** | 4 weeks | **Implement JWT auth**: Replace HTTP session auth with OAuth2/OIDC + JWT. Session-to-JWT bridge for backward compatibility. This must happen before any service extraction. **Security gate**: Pen test auth flows. | Medium |
| **Phase 2** | 4 weeks | **Extract Market Data Service**: Lowest coupling, highest scaling need, no PII, read-heavy. Route `/api/quotes/*` via Istio VirtualService. Deploy Redis cache + batch quote API. Implement WebSocket streaming. **Performance gate**: Quote lookup p99 < 20ms at 10K RPS. **Rollback trigger**: p99 > 50ms or error rate > 0.1%. | Low |
| **Phase 3** | 4 weeks | **Extract Account Service**: Self-contained auth/profile domain. Database split via Debezium CDC. EU data residency enforcement. GDPR erasure for Account Service in isolation. **Security gate**: GDPR compliance audit; pen test of auth flows. | Low-Medium |
| **Phase 4** | 6 weeks | **Extract Trading Service**: Highest complexity — combined Orders + Holdings with cross-service account call for fund reservation. Replace JMS MDB processing with Kafka consumers. **Performance gate**: Order placement p99 < 100ms. **Security gate**: Fund reservation/release integrity testing; circuit breaker validation. | High |
| **Phase 5** | 3 weeks | **Settlement Adapter**: Build COBOL bridge. Test with production-format files. Shadow mode — monolith + adapter both produce settlement files, diff results. **Security gate**: Fuzz test parser; verify HMAC; pen test SFTP. | Low-Medium |
| **Phase 6** | 3 weeks | **Monolith decommission**: Remove legacy routing, final data migration, decommission EAR. **Security gate**: Full pen test of complete architecture; GDPR erasure across all services; disaster recovery drill. | Medium |
| **Phase 7** | 4 weeks | **Hardening & Optimization**: Performance tuning based on production metrics. Chaos engineering (Litmus/Chaos Monkey) to validate fault isolation across all services. Final security audit and compliance certification. Establish production runbooks and on-call procedures. [Source: security] | Low |

**Total estimated duration**: ~32 weeks (8 months)

**Hard deadline and kill criteria**: If the migration isn't complete within 12 months, evaluate whether to continue or revert. The hybrid state (monolith + some microservices) is often *worse* than either pure approach because it combines the operational complexity of both. Define explicit kill criteria: if two consecutive phases exceed their planned duration by >100%, convene a go/no-go decision. [Source: critical-review]

### 9.3 Strangler Fig Routing with Istio

During each phase, Istio VirtualService rules route traffic with gradual shift:

```yaml
# Phase 2 example: Market Data Service extraction
apiVersion: networking.istio.io/v1beta1
kind: VirtualService
metadata:
  name: quote-routing
spec:
  hosts:
  - daytrader.example.com
  http:
  - match:
    - uri:
        prefix: /api/quotes
    route:
    - destination:
        host: market-data-service
      weight: 10          # Start at 10%
    - destination:
        host: monolith-legacy
      weight: 90
```

Traffic shifts: 10% → 25% → 50% → 90% → 100% over each phase duration, validated by comparing response bodies between old and new implementations (shadow testing). [Source: maintainability]

### 9.4 Data Migration Per Phase [Source: maintainability]

For each extracted service:

1. **Dual-write phase** (2 weeks max): Monolith writes via microservice API (single-writer semantics)
2. **Backfill**: Historical data migrated via batch job
3. **Validation**: Automated comparison; hourly reconciliation
4. **Cutover**: Monolith stops writing to extracted tables
5. **Cleanup**: Drop extracted tables after 2-week grace period

### 9.5 Why Market Data First, Not Account Profiles

**Trade-off identified**: Account Profiles (`AccountProfileDataBean`) has only a single `@OneToOne` relationship and no transactional coupling — lowest risk. [Source: critical-review] Market Data has highest scaling need and no PII — highest value. [Source: maintainability, performance]

**Decision**: Extract Market Data Service first. Rationale:
- Highest independent scaling value (read-heavy, cache-friendly)
- No PII reduces GDPR risk for first extraction
- WebSocket streaming is a new capability benefiting from early deployment
- Provides more learning value than the simpler Account Profiles extraction

However, **implement JWT auth first** (Phase 1) — this addresses the session-sharing concern by establishing the auth foundation before any service extraction.

---

## 10. Testing Strategy

### 10.1 Testing Pyramid per Service [Source: maintainability]

```
                    ┌───────────┐
                    │  E2E      │  ← 5% — Full flows, COBOL adapter
                    │  Tests    │    Run nightly, not on every PR
                    ├───────────┤
                    │ Contract  │  ← 15% — Pact/Spring Cloud Contract
                    │ Tests     │    API + event schema compatibility
                    ├───────────┤
                    │Integration│  ← 30% — Testcontainers (DB, Kafka)
                    │ Tests     │    Per-service, run on every PR
                    ├───────────┤
                    │  Unit     │  ← 50% — Pure business logic
                    │  Tests    │    Fast, no I/O
                    └───────────┘
```

### 10.1.1 Test Environments [Source: performance]

| Environment | Purpose | Scale | Data Volume |
|---|---|---|---|
| Dev | Functional correctness | 1 replica per service | 1K accounts, 100 symbols |
| Staging | Performance validation | Production-like replicas | 100K accounts, 10K symbols |
| Pre-prod (shadow) | Production traffic replay | Full production scale | Production data copy (anonymized for GDPR) |

### 10.1.2 Test Data Seeding [Source: maintainability]

The monolith's `TradeBuildDB` directly inserts into all 5 tables. In microservices, test data generation must call service APIs. Each service exposes a `/test/seed` endpoint (disabled in production via feature flag) to populate test data independently. This allows per-service integration testing without cross-service dependencies. Combined with `/test/reset` (§5.6), these endpoints provide complete test lifecycle management.

### 10.2 Contract Testing

Contract tests are the **most important maintainability safeguard** in microservices. They prevent "works locally, breaks in production" when services evolve independently. [Source: maintainability]

- **API contracts**: Each service publishes an OpenAPI spec. Consumer services write contract tests against it. Breaking changes detected before merge.
- **Event contracts**: Each Kafka event has an Avro schema. Schema Registry enforces backward compatibility. Consumer services write deserialization tests against published schemas.
- **COBOL file contracts**: Settlement Adapter includes file format validation tests. Sample files versioned in the repo.

### 10.3 Load Testing [Source: performance]

| Scenario | Tool | RPS | Duration | Success Criteria |
|---|---|---|---|---|
| Quote lookup throughput | JMeter | 10K–30K | 30 min | p99 < 20ms, 0% errors |
| Order burst (market open) | Gatling | 2K → 8K ramp in 60s | 10 min | p99 < 100ms, 0 lost orders |
| Mixed workload (realistic) | JMeter | 5K | 2 hr | All SLAs met, no memory leaks |
| Chaos: Market Data down | Chaos Mesh + JMeter | 5K | 15 min | Trading Service uses cached quotes, no cascade |
| Chaos: DB failover | Chaos Mesh | 2K | 10 min | Failover < 30s, no data loss |
| WebSocket storm | Custom k6 script | 50K connections in 60s | 5 min | All connected, <1% drops |

**Continuous performance regression**: Run abbreviated load tests (5 min, 2K RPS) on every PR merge to main. Track p50/p95/p99 trends. Alert on >10% regression. [Source: performance]

### 10.4 Security Testing [Source: security]

- **SAST**: SonarQube in CI pipeline for every PR
- **DAST**: OWASP ZAP scheduled scans against staging weekly
- **Dependency scanning**: Snyk/Dependabot daily
- **Container scanning**: Trivy in CI; nightly scans of running images
- **Infrastructure scanning**: kube-bench (CIS benchmarks) + Falco (runtime threat detection)
- **Pen testing**: External pen test at each phase gate (6 tests total)
- **Compliance testing**: Automated GDPR erasure verification; data residency validation (create EU users, verify no data in non-EU databases)

### 10.5 Chaos Engineering (Post Phase 4) [Source: maintainability]

- **Istio fault injection**: 5% of requests to Trading Service get 500 errors → verify circuit breaker activates and Market Data Service stays healthy
- **Kafka partition leader failover**: Kill a Kafka broker → verify events are not lost
- **Database failover**: Trigger PostgreSQL failover → verify services reconnect, no data loss

---

## 11. Observability

### 11.1 Distributed Tracing [Source: maintainability, performance]

Every service propagates trace context via W3C TraceContext headers. Key SLOs:

| Trace | Spans Involved | SLO |
|---|---|---|
| `quote.get` | Gateway → Market Data Service → Redis/PostgreSQL | p99 < 20ms |
| `order.buy` | Gateway → Trading Service → Account Service (fund reservation) | p99 < 100ms |
| `portfolio.view` | Gateway → Trading Service → Market Data Service (batch quote) | p99 < 200ms |
| `settlement.batch` | Adapter → File write → SFTP | Complete within 15 min |

### 11.2 Sampling Strategy [Source: performance]

Use tail-based sampling in production: always capture traces for requests >p95 latency or with errors; sample 10% of normal requests. This keeps overhead under 3% CPU and generates ~10 GB/day.

### 11.3 Trace Context Propagation Across Boundaries [Source: critical-review]

- **Synchronous (REST/gRPC)**: W3C TraceContext headers propagated automatically by OpenTelemetry SDK
- **Asynchronous (Kafka)**: Trace context embedded in Kafka message headers; consumer creates child span linked to producer span
- **COBOL batch processing**: No OpenTelemetry support. Embed trace ID in settlement file header. When confirmation files return, adapter creates new span linked to original trace via header. This provides end-to-end visibility despite the COBOL gap.

### 11.4 Service-Level Metrics [Source: maintainability]

Each service exposes Prometheus metrics:
- `request_duration_seconds` (histogram, by endpoint)
- `kafka_consumer_lag` (gauge, by topic and consumer group)
- `circuit_breaker_state` (gauge: 0=closed, 1=half-open, 2=open)
- `db_connection_pool_active` (gauge)

Grafana dashboards per service + cross-service dashboard.

### 11.5 Health Checks [Source: performance]

| Probe | Interval | Timeout | Failure Threshold |
|---|---|---|---|
| Liveness (`/health/live`) | 10s | 3s | 3 (restart after 30s) |
| Readiness (`/health/ready`) | 5s | 3s | 2 (remove from LB after 10s) |
| Startup (`/health/started`) | 5s | 3s | 24 (allow 120s for JVM startup) |

Health endpoints return minimal information (UP/DOWN). Detailed health data on separate management port only. [Source: security]

**Degraded mode definition**: If the COBOL adapter is unreachable, Trading Service is still "healthy" — orders can be placed but not settled. Health check reports UP with a `settlement_adapter_status: degraded` metric. [Source: critical-review]

### 11.6 Observability Stack [Source: security]

| Tool | Purpose | Security Consideration |
|------|---------|----------------------|
| Prometheus + Grafana | Metrics | Auth required; no PII in metrics labels |
| Jaeger / Tempo | Distributed tracing | PII scrubbing in collector; access restricted to SREs |
| Fluentd / Loki | Log aggregation | PII masking; immutable storage for audit logs |
| Kiali | Service mesh visualization | RBAC-restricted; read-only for most users |
| Alertmanager | Alerting | Sensitive alert content redacted |

---

## 12. JMS/MDB Migration [Source: critical-review]

DayTrader uses JMS extensively — this must be explicitly addressed:

| JMS Destination (Monolith) | Microservices Equivalent | Service Owner |
|---|---|---|
| `TradeBrokerQueue` (async order processing) | Kafka topic `order.placed` | Trading Service |
| `TradeStreamerTopic` (market data streaming) | Kafka topic `quote.updated` | Market Data Service |
| `TradeBrokerMDB` (consumer) | Kafka consumer group in Trading Service | Trading Service |
| `TradeStreamerMDB` (consumer) | Kafka consumer in WebSocket Gateway | Market Data Service |

Message format changes from JMS `ObjectMessage` (Java serialization) to Avro-encoded Kafka messages. This is a mandatory change — Java serialization across service boundaries is a security vulnerability and a coupling vector.

**Migration strategy for JMS → Kafka**: During the strangler fig transition, both JMS and Kafka run in parallel. The monolith continues publishing to JMS; a bridge consumer reads from JMS and republishes to Kafka. When a service is fully extracted, it switches to direct Kafka production. The bridge is decommissioned with the monolith. [Source: critical-review]

---

## 13. Shared Libraries Strategy [Source: maintainability]

| Library | Contents | Consumers |
|---|---|---|
| `daytrader-common-events` | Avro schema definitions for all Kafka events | All services |
| `daytrader-gdpr-commons` | Erasure handler interface, PII annotation, audit logger | Account, Trading, Settlement |
| `daytrader-observability` | OpenTelemetry config, health check base classes, metrics exporter | All services |
| `daytrader-test-support` | Testcontainers configs, Kafka test harness, mock data factories | All services (test scope only) |

**Critical rule**: Shared libraries contain **cross-cutting concerns only** (observability, security, event schemas). Business logic must NEVER be in a shared library. If two services need the same business logic, the service boundary is wrong. **Enforcement**: CI pipeline rejects any shared library PR that imports domain-specific entity classes. [Source: maintainability]

**Versioning**: Semantic versioning with backward-compatible changes only. Separate packages per domain within `daytrader-common-events` to avoid forcing all services to update when one domain's events change. [Source: maintainability]

---

## 14. CI/CD Pipeline [Source: security]

Pipeline stages for each service:
1. **Lint** → static analysis
2. **Unit test** → business logic
3. **SAST** → SonarQube security scan
4. **Build** → container image
5. **Image scan** → Trivy/Grype vulnerability scan
6. **Sign** → cosign (Sigstore)
7. **Contract test** → Pact/Schema Registry compatibility
8. **Deploy to staging** → via ArgoCD (GitOps)
9. **Integration test** → Testcontainers + staging environment
10. **Performance regression test** → abbreviated load test (5 min)
11. **Deploy to production** → canary rollout via Istio traffic shifting

All deployments via Git commits (auditable). Branch protection rules; required code reviews; signed commits. Separate credentials for staging vs production. Break-glass procedures for emergency deploys.

---

## 15. Decisions That Will Be Expensive to Change Later [Source: maintainability]

| Decision | Lock-in Cost | Recommendation |
|---|---|---|
| **Kafka as event bus** | High — all services depend on Kafka | Accept; wrap Kafka client in thin abstraction per service |
| **3-service vs 5-service decomposition** | Medium — splitting Trading Service later is feasible | Accept 3-service; split if justified by team/scale |
| **PostgreSQL for all services** | Low — each service can migrate independently | Good polyglot persistence readiness |
| **Avro for event schemas** | Medium — all producers/consumers use Avro tooling | Accept; schema evolution support worth it |
| **Istio as service mesh** | High — deep integration with auth, routing, observability | Accept; evaluate Ambient Mesh for hot paths |
| **Redis for quote caching** | Low — cache is optimization, not data store | Good isolation; can swap or remove |
| **gRPC for internal communication** | Medium — requires protobuf schema management alongside Avro | Use REST for internal calls in Phases 1-3; introduce gRPC only for latency-critical paths (Market Data reads) in Phase 4+ |

---

## 16. Team Topology [Source: maintainability]

| Service | Team Size | Reasoning |
|---|---|---|
| Market Data Service | 2-3 engineers | First extraction; builds team skills; highest scaling need |
| Account Service | 2 engineers + 1 security specialist | GDPR requirements need security expertise |
| Trading Service | 3-4 engineers (largest team) | Highest complexity; combined orders + holdings |
| Settlement Adapter | 1-2 engineers | Low complexity; isolated; COBOL domain knowledge needed |
| Platform/SRE | 2-3 engineers | Kubernetes, Istio, Kafka, CI/CD, observability |

**Key principle**: Teams own services end-to-end (build, deploy, operate). Conway's Law is an asset when boundaries are clean.

**Cognitive overload mitigation**: Extract one service at a time; monolith team splits gradually as each service is extracted, with engineers moving to the new service team. [Source: maintainability]

---

## 17. Risk Matrix

| Risk | Likelihood | Impact | Mitigation |
|------|-----------|--------|------------|
| Cross-service transaction bugs in buy/sell | MEDIUM (reduced by 3-service model) | CRITICAL | 3-service model keeps order+holding local; only account call is cross-service |
| Migration stalls in hybrid state | HIGH | HIGH | Hard deadline (12 months); dedicated team; kill criteria |
| COBOL adapter data loss | MEDIUM | CRITICAL | Transactional outbox; daily reconciliation; batch ID idempotency |
| <100ms streaming latency unachievable (APAC) | HIGH | MEDIUM | Clarify as intra-region; renegotiate APAC to <200ms |
| GDPR/MiFID II regulatory conflict | MEDIUM | HIGH | Legal review; anonymize rather than delete financial records |
| Performance regression vs monolith | HIGH | MEDIUM | Define thresholds (<20%); benchmark early; continuous regression tests |
| K8s/Istio learning curve | HIGH | MEDIUM | Platform-first approach; monolith on K8s before decomposition |
| EU data leakage during failover | LOW | CRITICAL | Region-aware routing; reject cross-region writes; degrade availability |
| Kafka topic poisoning | LOW | CRITICAL | SASL auth + ACLs + event signing + schema validation |
| Session/auth breakage during coexistence | MEDIUM | MEDIUM | JWT auth implemented before first extraction (Phase 1) |
| CI/CD pipeline compromise | LOW | CRITICAL | Signed images; admission control; branch protection; separate prod creds |
| Incomplete GDPR erasure | MEDIUM | HIGH | Service registry; gdpr-commons library; automated compliance tests |
| Settlement file tampering | LOW | HIGH | HMAC-SHA256 signatures; GPG encryption; file integrity monitoring |
| Distributed monolith via shared libraries | MEDIUM | HIGH | CI rejects business logic in shared libs; quarterly audit |
| WebSocket connection management at scale | LOW | MEDIUM | Sticky sessions; client reconnection logic; per-user limits |
| JMS-to-Kafka message loss during migration | MEDIUM | HIGH | Bridge consumer with deduplication; parallel operation until cutover |

---

## 18. Summary Checklist

- [ ] Phase 0: K8s clusters, Istio, Kafka, observability, Vault operational; monolith containerized and running on K8s
- [ ] Phase 1: JWT auth implemented; session-to-JWT bridge operational; HTTP session auth deprecated
- [ ] Phase 2: Market Data Service extracted, 100% quote traffic, Redis cache warm, WebSocket streaming to 3 regions, quote latency p99 < 20ms, batch quote API operational
- [ ] Phase 3: Account Service extracted, GDPR data residency enforced, right-to-erasure operational for Account Service
- [ ] Phase 4: Trading Service extracted, fund reservation/release with Account Service validated, JMS replaced with Kafka, portfolio views < 200ms, circuit breakers tested
- [ ] Phase 5: Settlement Adapter processing batch files, HMAC validation operational, shadow mode validated against monolith
- [ ] Phase 6: Monolith EAR decommissioned, legacy DB tables dropped, all traffic through microservices
- [ ] Phase 7: Chaos engineering validated, performance tuned, final security audit passed, compliance certified
- [ ] All 8 pre-migration benchmarks completed (§6.8)
- [ ] Contract tests covering all service APIs and Kafka event schemas
- [ ] Chaos testing validating fault isolation between services
- [ ] GDPR erasure flow tested end-to-end across all services
- [ ] <100ms quote update latency validated in US-East and EU-West; <200ms in APAC
- [ ] Security pen test completed at each phase gate
- [ ] Performance regression < 20% for buy/sell, < 10% for quote reads
- [ ] Hard deadline and kill criteria documented and agreed upon
- [ ] Legal review of GDPR vs MiFID II completed
- [ ] JMS-to-Kafka bridge operational during transition phases
