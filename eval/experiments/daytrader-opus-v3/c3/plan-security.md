# Plan

## DayTrader 7 Monolith-to-Microservices Migration — Security-Focused Analysis

---

## 1. Executive Summary

This plan details the decomposition of the DayTrader 7 Java EE 7 monolith into independently deployable microservices on Kubernetes with Istio service mesh. Beyond the standard migration concerns, this document provides a thorough security review covering confidentiality, integrity, authentication, accountability, GDPR compliance, and attack-surface analysis. The migration follows the Strangler Fig pattern for zero-downtime cutover and addresses real-time market data streaming, COBOL settlement integration, and multi-region data residency.

---

## 2. Service Decomposition

### 2.1 Target Microservices

| # | Service | Source Domain | Key Entities | Scaling Profile |
|---|---------|--------------|--------------|-----------------|
| 1 | **Account Service** | Account management, profiles | `AccountEJB`, `AccountProfileEJB` | Low-moderate; spiky during market open |
| 2 | **Portfolio Service** | Portfolio & holdings tracking | `HoldingEJB` | Moderate; read-heavy |
| 3 | **Quote Service** | Stock quote retrieval, market data | `QuoteEJB` | High; real-time streaming, read-heavy |
| 4 | **Order Service** | Buy/sell order processing | `OrderEJB` | High; burst during volatile markets |
| 5 | **Market Simulation Service** | Benchmark load generation | TradeScenarioServlet logic | On-demand; isolated from production |
| 6 | **Settlement Adapter Service** | COBOL bridge, EOD batch | New adapter code | Batch; scheduled |
| 7 | **API Gateway / BFF** | Routing, aggregation | — | High; proportional to total traffic |

### 2.2 Bounded Context Mapping

```
┌─────────────┐     ┌──────────────┐     ┌──────────────┐
│  Account BC  │────▶│  Portfolio BC │◀────│   Order BC   │
│  (user data) │     │  (holdings)  │     │ (buy/sell)   │
└──────┬───────┘     └──────────────┘     └──────┬───────┘
       │                                         │
       │          ┌──────────────┐               │
       └─────────▶│   Quote BC   │◀──────────────┘
                  │ (market data)│
                  └──────┬───────┘
                         │
                  ┌──────▼───────┐     ┌──────────────────┐
                  │  Market Sim  │     │ Settlement Adapter│
                  │     BC       │     │       BC          │
                  └──────────────┘     └──────────────────┘
```

### 2.3 Security Concern: Service Boundary Integrity

**FLAGGED**: In the monolith, `TradeAction.java` is a god-class that orchestrates buy/sell/quote/account operations with direct in-process calls. Decomposition creates network boundaries that must be secured:

- **Attack Surface Expansion**: Each new service exposes network endpoints. Without strict authorization, lateral movement between compromised services becomes possible.
- **Mitigation**: Istio strict mTLS + per-service `AuthorizationPolicy` resources (default-deny posture). Each service only accepts calls from explicitly allowed source principals.

---

## 3. Security Architecture

### 3.1 Authentication & Identity

#### 3.1.1 Service-to-Service Authentication
- **Mechanism**: Istio mTLS in STRICT mode mesh-wide via `PeerAuthentication` at root namespace.
- **Identity**: SPIFFE-based workload identities (`spiffe://cluster.local/ns/<namespace>/sa/<service-account>`).
- **Certificate rotation**: Automated by Istio agent/istiod; default 24-hour TTL.
- **FLAGGED — Permissive Mode Risk**: During migration, some services may temporarily run in PERMISSIVE mTLS mode to allow the monolith (outside the mesh) to communicate. This creates a window where unencrypted traffic is accepted. **Mitigation**: Minimize permissive windows; use Kubernetes NetworkPolicies as a secondary enforcement layer during transition. Log and alert on any non-mTLS connections.

#### 3.1.2 End-User Authentication
- **Mechanism**: OAuth 2.0 / OIDC via an external Identity Provider (e.g., Keycloak).
- **Token format**: JWT with short-lived access tokens (15 min) and refresh tokens (sliding window).
- **Gateway enforcement**: Istio `RequestAuthentication` + `AuthorizationPolicy` at the ingress gateway validates JWTs before routing to backend services.
- **FLAGGED — Legacy Session Migration**: The monolith uses HTTP session-based auth (`HttpSession` in servlets). During coexistence, a session-to-JWT bridge is needed. **Risk**: Session fixation or token replay if the bridge is poorly implemented. **Mitigation**: Bridge issues short-lived JWTs from validated sessions; bind tokens to client fingerprint (IP + User-Agent hash); invalidate session upon JWT issuance.

#### 3.1.3 COBOL Settlement System Authentication
- **FLAGGED — Weak Authentication Surface**: The legacy COBOL system uses file exchange (fixed-width files on shared storage). This has no cryptographic authentication.
- **Risks**: File injection/tampering, unauthorized file placement, man-in-the-middle on shared storage.
- **Mitigations**:
  - SFTP with client certificate auth for file transfer (never plain FTP or NFS).
  - Digital signatures (HMAC-SHA256) on settlement files; adapter validates before processing.
  - File integrity monitoring (e.g., OSSEC/Wazuh) on the exchange directory.
  - Append-only audit log of all files received/sent with timestamps and checksums.

### 3.2 Authorization & Access Control

#### 3.2.1 Service-Level Authorization (Zero Trust)
```yaml
# Default-deny across all namespaces
apiVersion: security.istio.io/v1
kind: AuthorizationPolicy
metadata:
  name: default-deny
  namespace: daytrader
spec: {}
---
# Example: Only Order Service may call Account Service's debit endpoint
apiVersion: security.istio.io/v1
kind: AuthorizationPolicy
metadata:
  name: allow-order-to-account
  namespace: daytrader
spec:
  selector:
    matchLabels:
      app: account-service
  action: ALLOW
  rules:
  - from:
    - source:
        principals: ["cluster.local/ns/daytrader/sa/order-service"]
    to:
    - operation:
        methods: ["POST"]
        paths: ["/api/accounts/*/debit"]
```

#### 3.2.2 User-Level Authorization
- RBAC model with roles: `TRADER`, `ADMIN`, `AUDITOR`, `SYSTEM`.
- Role claims embedded in JWT; enforced at each service (defense-in-depth, not just gateway).
- **FLAGGED — Privilege Escalation**: If role validation only occurs at the gateway, a compromised internal service could forge requests with elevated privileges. **Mitigation**: Each service independently validates JWT claims. Istio `AuthorizationPolicy` can also enforce `request.auth.claims` matching.

#### 3.2.3 Kubernetes RBAC
- Principle of least privilege for all service accounts.
- No service account should have `cluster-admin`.
- Restrict who can create/modify Istio `AuthorizationPolicy`, `PeerAuthentication`, `Gateway`, and `VirtualService` resources to platform SREs only.
- **FLAGGED**: Developers with access to create `AuthorizationPolicy` resources could inadvertently (or maliciously) open access paths. **Mitigation**: OPA/Gatekeeper policies to validate Istio resource creation; GitOps-only deployment (ArgoCD) with PR review requirements for security resources.

### 3.3 Confidentiality & Data Protection

#### 3.3.1 Encryption
| Layer | Mechanism | Notes |
|-------|-----------|-------|
| In-transit (east-west) | Istio mTLS (TLS 1.3) | Automatic for all mesh traffic |
| In-transit (north-south) | TLS 1.3 at ingress gateway | Certificate managed via cert-manager + Let's Encrypt or internal CA |
| At-rest (databases) | AES-256 TDE or filesystem encryption | Per-database encryption keys in Vault |
| At-rest (secrets) | HashiCorp Vault or Kubernetes Secrets (encrypted etcd) | Vault preferred for production |
| At-rest (settlement files) | GPG/PGP encryption | Files encrypted before placement on shared storage |

#### 3.3.2 Secrets Management
- **FLAGGED — Kubernetes Secrets Risk**: Default K8s Secrets are base64-encoded, not encrypted. If etcd is compromised, all secrets are exposed.
- **Mitigation**: Enable etcd encryption at rest; prefer HashiCorp Vault with CSI driver or Vault Agent injector. Database credentials, API keys, and HMAC keys for settlement files all stored in Vault with dynamic secret generation where possible.
- **FLAGGED — Hard-coded Credentials**: DayTrader monolith typically has database credentials in `server.xml` (Liberty config). These must NOT be carried into container images.
- **Mitigation**: Externalize all credentials to Vault; inject via environment variables or mounted volumes at runtime. Container images must be scannable and credential-free.

#### 3.3.3 PII Classification
| Data Element | Classification | Services Holding | GDPR Relevant |
|-------------|---------------|------------------|---------------|
| User name, email, address | PII - High | Account Service | Yes |
| Account balance | PII - High | Account Service, Portfolio Service | Yes |
| Trading history | PII - Medium | Order Service, Portfolio Service | Yes |
| Stock quotes | Public | Quote Service | No |
| Session tokens | Sensitive | API Gateway | No (ephemeral) |
| Settlement records | PII - Medium | Settlement Adapter | Yes |

### 3.4 Integrity

#### 3.4.1 Transaction Integrity
- **FLAGGED — Distributed Transaction Risk**: The monolith uses JTA 2-phase commit for buy/sell operations spanning orders, holdings, and account balance updates. Microservices cannot trivially replicate 2PC across network boundaries.
- **Pattern**: Saga pattern (choreography-based) with compensating transactions.
  - Order Service creates order → emits `OrderCreated` event.
  - Account Service debits funds → emits `FundsDebited` event.
  - Portfolio Service creates/removes holding → emits `HoldingUpdated` event.
  - On failure at any step, compensating events reverse prior steps.
- **Security of Saga**: Events must be tamper-proof. Use signed event payloads (HMAC or digital signature) on the event bus. Idempotency keys prevent replay attacks on compensating transactions.
- **FLAGGED — Saga Poisoning**: A compromised service could emit fraudulent compensating events (e.g., false `FundsCredited` to inflate balances). **Mitigation**: Event schema validation at consumer side; source principal verification via event metadata; reconciliation jobs to detect balance discrepancies.

#### 3.4.2 Data Consistency
- Event sourcing for Order Service to maintain an immutable audit trail.
- CQRS for Quote Service (write model: market simulation; read model: cached quotes).
- **FLAGGED**: Eventual consistency means a brief window where an order appears executed but the account balance hasn't been debited. **Mitigation**: UI shows "pending" state until saga completes; timeouts trigger automatic investigation/rollback.

#### 3.4.3 Container Image Integrity
- All images signed with cosign (Sigstore).
- Kubernetes admission controller (Kyverno or OPA) rejects unsigned images.
- Base images from a curated, scanned internal registry only.
- **FLAGGED**: Supply chain attacks via compromised base images or dependencies. **Mitigation**: SBOM generation for every image; Dependabot/Snyk for dependency scanning; pin specific image digests (not tags).

### 3.5 Accountability & Audit

#### 3.5.1 Distributed Tracing
- OpenTelemetry SDK in each service; traces exported to Jaeger/Tempo.
- Trace context propagated via W3C `traceparent` headers.
- **Security traces**: Authentication failures, authorization denials, and data access logged with trace IDs.
- **FLAGGED**: Trace data may contain PII (user IDs, account numbers in spans). **Mitigation**: PII scrubbing in the OpenTelemetry collector pipeline before storage; retention policies aligned with GDPR.

#### 3.5.2 Audit Logging
- Structured JSON logs with: timestamp, service, action, actor (user ID or service identity), resource, outcome, trace ID.
- Immutable audit log for financial operations (orders, balance changes, account modifications) written to append-only storage (e.g., S3 with object lock or dedicated audit database with restricted DELETE permissions).
- **FLAGGED**: If audit logs are stored in the same database as operational data, a compromised service could tamper with its own audit trail. **Mitigation**: Audit events sent to a dedicated, independently secured audit service with its own data store; write-only access from application services (no read/delete API).

#### 3.5.3 GDPR Audit Trail
- All data access to PII must be logged (who accessed what, when, why).
- Data Subject Access Requests (DSAR) and erasure requests tracked in a dedicated GDPR compliance ledger.
- Retention: Audit logs retained for regulatory minimum (varies by jurisdiction; typically 5-7 years for financial services), but PII within logs must be pseudonymized after the operational need expires.

### 3.6 Network Security

#### 3.6.1 Network Segmentation
```
┌─────────────────────────────────────────────────┐
│                 Kubernetes Cluster               │
│  ┌──────────────┐  ┌─────────────────────────┐  │
│  │ ingress-ns   │  │    daytrader-ns          │  │
│  │ (Gateway)    │──│  Account, Portfolio,     │  │
│  │              │  │  Quote, Order Services   │  │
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

- Kubernetes `NetworkPolicy` enforces namespace-level isolation as defense-in-depth behind Istio.
- Database namespace only accepts connections from application service pods (specific labels).
- Settlement namespace is further isolated; only the Settlement Adapter pod can reach the SFTP endpoint.
- **FLAGGED — Egress Control**: Services should not have unrestricted internet access. **Mitigation**: Istio `ServiceEntry` + egress gateway to whitelist external destinations. Alert on unexpected egress traffic.

#### 3.6.2 DDoS and Rate Limiting
- Istio rate limiting at ingress gateway (global and per-user).
- Quote Service gets dedicated rate-limit policy (high baseline, adaptive).
- **FLAGGED**: Without rate limiting, the real-time quote streaming endpoint (WebSocket/SSE) could be abused to exhaust server resources. **Mitigation**: Per-connection message rate limits; connection count limits per user; circuit breaker on Quote Service.

---

## 4. GDPR Compliance Architecture

### 4.1 Data Residency

#### 4.1.1 Multi-Region Topology
```
US-East Region           EU-West Region           APAC Region
┌──────────────┐     ┌──────────────────┐     ┌──────────────┐
│ Quote Service│     │ Quote Service    │     │ Quote Service │
│ Order Service│     │ Order Service    │     │ Order Service │
│ Portfolio Svc│     │ Portfolio Svc    │     │ Portfolio Svc │
│ Account Svc  │     │ Account Svc     │     │ Account Svc   │
│              │     │                  │     │               │
│ DB (US users)│     │ DB (EU users)   │     │ DB (APAC usrs)│
└──────┬───────┘     └──────┬──────────┘     └──────┬────────┘
       │                     │                       │
       └─────────┬───────────┴───────────┬───────────┘
                 │   Kafka (multi-region) │
                 │   Quote streaming      │
                 └────────────────────────┘
```

#### 4.1.2 EU Data Isolation
- EU user accounts, profiles, trading history, and holdings stored exclusively in EU-West database instances.
- **User-region binding**: At registration, user assigned to a region based on declared residency. Region stored as immutable attribute on account.
- **FLAGGED — Cross-Region Data Leakage**: If Order Service in US-East processes an EU user's trade (e.g., during failover), EU PII could land in US data stores. **Mitigation**:
  - Region-aware routing: API Gateway routes EU users exclusively to EU-West services using geo-IP + user region claim in JWT.
  - Failover to non-EU regions disabled for EU user data paths. EU users experience degraded availability rather than compliance violation.
  - Data residency validation: Services reject writes for users whose region doesn't match the service's deployment region.

#### 4.1.3 Quote Data (Non-PII)
- Market quotes are not PII; they can be replicated freely across all regions via Kafka MirrorMaker 2 or Confluent Cluster Linking.
- Latency target: <100ms for quote updates within a region achieved via regional Kafka clusters with local consumer groups.

### 4.2 Right to Erasure (Article 17)

#### 4.2.1 Erasure Orchestration
```
User Request ──▶ Account Service ──▶ GDPR Erasure Orchestrator
                                          │
                    ┌─────────────────────┼────────────────────┐
                    ▼                     ▼                    ▼
              Account Service      Order Service        Portfolio Service
              (delete profile,     (anonymize order     (delete holdings,
               anonymize account)   history)              anonymize records)
                    │                     │                    │
                    ▼                     ▼                    ▼
              Settlement Adapter   Audit Service         Kafka Topics
              (anonymize settled   (pseudonymize         (tombstone records
               trade records)       PII in logs)          for user)
                    │
                    ▼
              Confirmation ──▶ GDPR Compliance Ledger
```

#### 4.2.2 Erasure Strategy per Service
| Service | Strategy | Retention Exception |
|---------|----------|-------------------|
| Account Service | Hard delete profile; soft-delete + anonymize account (replace PII with hash) | Financial regulatory retention (anonymized) |
| Order Service | Anonymize user reference in order records; retain order for financial audit | 7-year retention with anonymized user ID |
| Portfolio Service | Hard delete current holdings; anonymize historical records | None for current; regulatory for historical |
| Settlement Adapter | Anonymize user reference in settled trade files | Regulatory retention of anonymized records |
| Quote Service | No user PII stored | N/A |
| Audit logs | Pseudonymize user identifiers | Retain anonymized logs per regulation |
| Kafka topics | Publish tombstone records keyed by user ID | Log compaction removes after retention |
| Backups | Flag user for exclusion in restore procedures | Backup retention policy aligned |

#### 4.2.3 Security Concerns in Erasure
- **FLAGGED — Incomplete Erasure**: If a new service is added and the erasure orchestrator isn't updated, PII persists. **Mitigation**: Service registry with mandatory PII declaration; automated compliance tests that verify erasure across all registered services.
- **FLAGGED — Erasure of Backups**: Database backups may contain PII of erased users. **Mitigation**: Crypto-shredding — encrypt per-user PII with a user-specific key; on erasure, destroy the key. Backup data becomes unreadable for that user without re-encryption of the entire backup.
- **FLAGGED — Erasure Verification**: How to prove erasure occurred? **Mitigation**: GDPR Compliance Ledger records erasure confirmation from each service with timestamp and trace ID. External audit can verify completeness.

---

## 5. Data Strategy

### 5.1 Database-per-Service

| Service | Database | Schema Ownership | Shared Data Access |
|---------|----------|------------------|--------------------|
| Account Service | PostgreSQL (per region) | `accounts`, `account_profiles` | None — canonical source |
| Portfolio Service | PostgreSQL (per region) | `holdings` | Reads account ID via API |
| Quote Service | Redis (cache) + PostgreSQL (persistence) | `quotes` | Publishes to Kafka |
| Order Service | PostgreSQL (per region) + Event Store | `orders` | Reads quotes via API; reads account via API |
| Settlement Adapter | PostgreSQL | `settlements` | Reads completed orders via events |

### 5.2 Data Migration from Shared Database

- **Phase 1**: Logical separation — introduce schema-per-domain in the monolith's single database.
- **Phase 2**: Physical separation — migrate each schema to its own database instance using CDC (Debezium) for zero-downtime migration.
- **Phase 3**: Decommission shared database once all services own their data.

- **FLAGGED — Schema Migration Window**: During Phase 2, both monolith and microservice write to overlapping datasets. **Mitigation**: Monolith writes proxied through the microservice API (or vice versa) to maintain single-writer semantics. CDC used for read replicas only.

### 5.3 Event Bus (Apache Kafka)

- Topics: `orders.created`, `orders.completed`, `orders.cancelled`, `funds.debited`, `funds.credited`, `holdings.updated`, `quotes.updated`, `user.erasure.requested`.
- **FLAGGED — Event Bus Security**:
  - **Authentication**: SASL/SCRAM or mTLS for Kafka client authentication.
  - **Authorization**: Kafka ACLs — each service can only produce to its own topics and consume from explicitly allowed topics.
  - **Encryption**: TLS for in-transit; at-rest encryption for Kafka log segments.
  - **Schema validation**: Confluent Schema Registry with Avro/Protobuf schemas; reject messages that don't conform (prevents injection of malformed events).
  - **PII in events**: Minimize PII in event payloads. Use user ID references, not full PII. Quote update events contain no PII.

---

## 6. Real-Time Market Data Streaming

### 6.1 Architecture
```
Market Simulation ──▶ Kafka (quotes.updated) ──▶ Regional Kafka Clusters
                                                       │
                                              ┌────────┼────────┐
                                              ▼        ▼        ▼
                                          US-East   EU-West   APAC
                                          Quote Svc Quote Svc Quote Svc
                                              │        │        │
                                          WebSocket WebSocket WebSocket
                                          Gateway   Gateway   Gateway
                                              │        │        │
                                          Clients  Clients  Clients
```

### 6.2 Latency Budget (<100ms intra-region)
- Kafka inter-region replication: ~50-70ms (dedicated network links).
- Quote Service processing: ~5-10ms.
- WebSocket push to client: ~5-15ms.
- **Total**: ~60-95ms, within budget.

### 6.3 Security Concerns
- **FLAGGED — WebSocket Hijacking**: WebSocket connections bypass some HTTP security mechanisms. **Mitigation**: Validate JWT on WebSocket upgrade handshake; re-validate token periodically (piggyback on heartbeat); use `wss://` exclusively.
- **FLAGGED — Quote Manipulation**: If the Kafka topic `quotes.updated` is compromised, fake quotes could be streamed to all regions. **Mitigation**: Market Simulation Service signs quote events; Quote Service validates signature before broadcasting. Anomaly detection on quote price changes (flag >10% jumps for manual review).

---

## 7. COBOL Settlement Adapter

### 7.1 Architecture
```
Order Service ──(events)──▶ Settlement Adapter ──(SFTP)──▶ COBOL System
                                    │
                              ┌─────┴─────┐
                              │ File Gen  │  (fixed-width format)
                              │ HMAC Sign │
                              │ Encrypt   │
                              │ SFTP Push │
                              └───────────┘
                                    │
COBOL System ──(SFTP)──▶ Settlement Adapter ──(events)──▶ Order Service
                              │
                        ┌─────┴─────┐
                        │ SFTP Pull │
                        │ Decrypt   │
                        │ Verify    │
                        │ Parse     │
                        └───────────┘
```

### 7.2 Security Controls
- File format validation: strict parsing of fixed-width format; reject malformed files.
- HMAC-SHA256 signature file accompanying each data file.
- GPG encryption for files at rest and in transit on shared storage.
- Dedicated Kubernetes namespace with restricted network policies.
- **FLAGGED — Injection via Settlement Files**: Maliciously crafted file content could exploit parsing vulnerabilities. **Mitigation**: Input validation with allowlists for field values; fuzz testing of the parser; sandboxed parsing environment.
- **FLAGGED — Batch Timing Attack**: If an attacker can delay or reorder settlement files, they could manipulate end-of-day positions. **Mitigation**: Sequence numbers in file headers; expected file count per batch; alerting on missing or duplicate files.

---

## 8. Deployment & Infrastructure

### 8.1 Kubernetes Architecture
- **Clusters**: 3 regional Kubernetes clusters (US-East, EU-West, APAC) managed via fleet management (Rancher or GKE Fleet).
- **Namespaces**: `daytrader-services`, `daytrader-data`, `daytrader-settlement`, `daytrader-monitoring`, `istio-system`.
- **Service Mesh**: Istio with strict mTLS, `AuthorizationPolicy` default-deny, distributed tracing via OpenTelemetry.

### 8.2 Health Checks & Resilience
- Liveness probes: HTTP `/health/live` on each service.
- Readiness probes: HTTP `/health/ready` (includes downstream dependency checks).
- Circuit breakers: Istio `DestinationRule` with outlier detection (consecutive 5xx errors trigger ejection).
- Retry policies: Istio `VirtualService` retries for idempotent GET requests only (never retry POST/PUT for financial operations to prevent double-execution).
- **FLAGGED — Health Endpoint Information Disclosure**: Health endpoints that reveal internal state (database connection strings, version numbers) aid attackers. **Mitigation**: Health endpoints return minimal information (UP/DOWN). Detailed health data available only on a separate management port accessible within the cluster.

### 8.3 CI/CD Security
- GitOps with ArgoCD; all deployments via Git commits (auditable).
- Pipeline stages: lint → unit test → SAST (SonarQube) → build → image scan (Trivy/Grype) → sign (cosign) → deploy to staging → integration test → deploy to production.
- **FLAGGED — Pipeline Compromise**: A compromised CI/CD pipeline could deploy malicious code. **Mitigation**: Branch protection rules; required code reviews; signed commits; image signing and admission control; separate credentials for staging vs. production; break-glass procedures for emergency deploys.

### 8.4 Observability Stack
| Tool | Purpose | Security Consideration |
|------|---------|----------------------|
| Prometheus + Grafana | Metrics | Auth required; no PII in metrics labels |
| Jaeger / Tempo | Distributed tracing | PII scrubbing in collector; access restricted to SREs |
| Fluentd / Loki | Log aggregation | PII masking; immutable storage for audit logs |
| Kiali | Service mesh visualization | RBAC-restricted; read-only for most users |
| Alertmanager | Alerting | Sensitive alert content (e.g., user IDs) redacted |

---

## 9. Migration Sequencing (Strangler Fig)

### Phase 0: Foundation (Weeks 1-4)
- Set up Kubernetes clusters in 3 regions.
- Deploy Istio service mesh with strict mTLS.
- Set up Kafka clusters (regional + cross-region replication).
- Deploy observability stack (OpenTelemetry, Prometheus, Jaeger).
- Deploy Vault for secrets management.
- Containerize the existing monolith and deploy it on Kubernetes (lift-and-shift as baseline).
- **Security gate**: Penetration test of the containerized monolith; fix any findings before proceeding.

### Phase 1: Extract Quote Service (Weeks 5-10)
- **Rationale**: Highest read volume, no PII, lowest coupling — safest first extraction.
- Extract `QuoteEJB` logic into a standalone Quarkus/Spring Boot service.
- Deploy Quote Service alongside monolith; Istio `VirtualService` routes `/api/quotes/*` to new service.
- Implement real-time streaming via Kafka + WebSocket gateway.
- Monolith continues to serve all other traffic.
- **Security gate**: Verify mTLS between monolith and Quote Service; validate no PII leakage in quote events; load test WebSocket endpoint with rate limiting.

### Phase 2: Extract Account Service (Weeks 11-18)
- **Rationale**: Core identity domain; establishes the authentication/authorization foundation for all other services.
- Extract `AccountEJB` and `AccountProfileEJB` into Account Service.
- Implement OAuth 2.0 / OIDC; session-to-JWT bridge for monolith coexistence.
- Database split: Account data migrated to per-region PostgreSQL via Debezium CDC.
- EU data residency enforcement: routing rules ensure EU user data stays in EU-West.
- **Security gate**: GDPR compliance audit of data residency; pen test of auth flows; verify right-to-erasure for Account Service in isolation.

### Phase 3: Extract Order Service (Weeks 19-26)
- **Rationale**: High business value; enables independent scaling during market volatility.
- Extract `OrderEJB` and order processing logic.
- Implement saga pattern for distributed transactions (order → debit → holding update).
- Replace JMS MDB-based async processing with Kafka consumers.
- **Security gate**: Saga integrity testing (inject failures at every step; verify compensating transactions); validate event signing; verify no privilege escalation in order placement flow.

### Phase 4: Extract Portfolio Service (Weeks 27-32)
- Extract `HoldingEJB` and portfolio tracking logic.
- CQRS read model for portfolio views (optimized for high-read traffic).
- **Security gate**: Verify portfolio data isolation; ensure holdings cannot be viewed cross-user without authorization.

### Phase 5: Settlement Adapter (Weeks 33-38)
- Build COBOL bridge adapter service.
- Implement file generation, signing, encryption, and SFTP transfer.
- End-to-end testing with COBOL system in staging environment.
- **Security gate**: Fuzz testing of file parser; verify HMAC validation; pen test SFTP endpoint; validate file encryption.

### Phase 6: Decommission Monolith (Weeks 39-44)
- Migrate Market Simulation to standalone service.
- Remove all traffic routing to monolith.
- Decommission monolith containers and shared database.
- **Security gate**: Full penetration test of complete microservices architecture; GDPR compliance audit (erasure across all services); disaster recovery drill.

### Phase 7: Hardening & Optimization (Weeks 45-48)
- Performance tuning based on production metrics.
- Chaos engineering (Litmus/Chaos Monkey) to validate fault isolation.
- Final security audit and compliance certification.

---

## 10. Risk Register

| # | Risk | Likelihood | Impact | Mitigation | Security Relevance |
|---|------|-----------|--------|------------|-------------------|
| R1 | Distributed transaction inconsistency causes financial discrepancy | Medium | Critical | Saga pattern + reconciliation jobs + event signing | Integrity |
| R2 | EU data leaks to non-EU region during failover | Low | Critical | Region-aware routing + data residency validation + crypto-shredding | Confidentiality, Compliance |
| R3 | COBOL settlement file tampering | Low | High | HMAC signing + encryption + file integrity monitoring | Integrity |
| R4 | Service-to-service lateral movement after compromise | Medium | High | Default-deny AuthorizationPolicy + NetworkPolicy + mTLS | Confidentiality, Integrity |
| R5 | Secrets exposure in container images or logs | Medium | High | Vault integration + image scanning + log PII scrubbing | Confidentiality |
| R6 | Incomplete GDPR erasure across services | Medium | High | Erasure orchestrator + service registry + compliance tests | Compliance |
| R7 | WebSocket quote stream abuse (DDoS) | Medium | Medium | Rate limiting + connection limits + circuit breaker | Availability |
| R8 | Audit log tampering by compromised service | Low | High | Append-only storage + dedicated audit service + immutable log | Accountability |
| R9 | CI/CD pipeline compromise deploying malicious code | Low | Critical | Signed images + admission control + code review + branch protection | Integrity |
| R10 | Kafka topic poisoning with fake events | Low | Critical | SASL auth + ACLs + event signing + schema validation | Integrity |
| R11 | Session-to-JWT bridge exploitation during migration | Medium | High | Short-lived tokens + client fingerprinting + session invalidation | Authentication |
| R12 | DNS/service mesh misconfiguration exposing internal APIs | Medium | High | Istio peer/request authentication + regular config audits | Confidentiality |

---

## 11. Security Testing Strategy

### 11.1 Continuous Security Testing
- **SAST**: SonarQube in CI pipeline for every PR.
- **DAST**: OWASP ZAP scheduled scans against staging environment weekly.
- **Dependency scanning**: Snyk/Dependabot daily.
- **Container scanning**: Trivy in CI pipeline; nightly scans of running images.
- **Infrastructure scanning**: kube-bench (CIS benchmarks) + Falco (runtime threat detection).

### 11.2 Penetration Testing
- External pen test at each phase gate (6 tests total).
- Specific focus areas: auth bypass, privilege escalation, data exfiltration, injection via settlement files, cross-region data leakage.

### 11.3 Compliance Testing
- Automated GDPR erasure verification: synthetic user creation → erasure request → verification scan across all databases and Kafka topics.
- Data residency validation: automated test that creates EU users and verifies no data appears in non-EU databases.

---

## 12. Summary of Flagged Security Concerns

| # | Concern | Category | Section |
|---|---------|----------|---------|
| F1 | Permissive mTLS during migration window | Authentication | 3.1.1 |
| F2 | Legacy session-to-JWT bridge vulnerabilities | Authentication | 3.1.2 |
| F3 | COBOL file exchange lacks cryptographic auth | Authentication | 3.1.3 |
| F4 | Privilege escalation via gateway-only auth | Authorization | 3.2.2 |
| F5 | Developer access to Istio security resources | Authorization | 3.2.3 |
| F6 | Kubernetes Secrets base64 exposure | Confidentiality | 3.3.2 |
| F7 | Hard-coded credentials in Liberty config | Confidentiality | 3.3.2 |
| F8 | Distributed transaction integrity (Saga poisoning) | Integrity | 3.4.1 |
| F9 | Supply chain attacks via container images | Integrity | 3.4.3 |
| F10 | PII in distributed traces | Confidentiality | 3.5.1 |
| F11 | Audit log tampering | Accountability | 3.5.2 |
| F12 | Cross-region EU data leakage | Compliance | 4.1.2 |
| F13 | Incomplete erasure across services | Compliance | 4.2.3 |
| F14 | Erasure of data in backups | Compliance | 4.2.3 |
| F15 | Event bus security (Kafka) | Integrity | 5.3 |
| F16 | WebSocket hijacking | Confidentiality | 6.3 |
| F17 | Quote manipulation via Kafka | Integrity | 6.3 |
| F18 | Settlement file injection | Integrity | 7.2 |
| F19 | Health endpoint information disclosure | Confidentiality | 8.2 |
| F20 | CI/CD pipeline compromise | Integrity | 8.3 |
| F21 | Unrestricted egress traffic | Confidentiality | 3.6.1 |
| F22 | Schema migration dual-write window | Integrity | 5.2 |

Each flagged concern includes specific mitigations in the referenced section. These should be tracked as security requirements with acceptance criteria in the project backlog and verified at each phase gate.

---

## 13. References & Sources

- [DayTrader 7 Source Code — WASdev/sample.daytrader7](https://github.com/WASdev/sample.daytrader7)
- [IBM Mono2Micro — Transform monolithic Java applications](https://developer.ibm.com/tutorials/transform-monolithic-java-applications-into-microservices-with-the-power-of-ai/)
- [Istio Security Concepts](https://istio.io/latest/docs/concepts/security/)
- [Istio Security Best Practices](https://istio.io/latest/docs/ops/best-practices/security/)
- [GDPR Article 17 — Right to Erasure](https://gdpr-info.eu/art-17-gdpr/)
- [GDPR Data Residency Requirements](https://www.kiteworks.com/gdpr-compliance/understand-and-adhere-to-gdpr-data-residency-requirements/)
- [Strangler Fig Pattern — AWS Prescriptive Guidance](https://docs.aws.amazon.com/prescriptive-guidance/latest/modernization-decomposing-monoliths/strangler-fig.html)
- [Microservices Patterns — microservices.io](https://microservices.io/patterns/microservices.html)
- [Kubernetes Security Best Practices 2025](https://john-pratt.com/kubernetes-security-best-practices/)
- [Istio Zero-Trust Security](https://www.redhat.com/en/blog/istio-security-running-microservices-on-zero-trust-networks)
