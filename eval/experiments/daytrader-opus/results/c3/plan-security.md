# Plan

## DayTrader 7 Monolith-to-Microservices Migration — Security-Focused Analysis

---

## 1. Service Decomposition

### 1.1 Target Microservices

Decompose the DayTrader 7 monolith into six bounded-context services plus supporting infrastructure:

| Service | Source Components | Primary Responsibility |
|---------|------------------|----------------------|
| **Account Service** | `AccountDataBean`, `AccountProfileDataBean`, login/logout in `TradeAction` | User registration, authentication, profile management, account balances |
| **Quote Service** | `QuoteDataBean`, `MarketSummaryDataBean`, `getQuote()` in `TradeSLSBBean` | Stock quote retrieval, market summary, real-time price streaming |
| **Order Service** | `OrderDataBean`, `buy()`/`sell()`/`completeOrder()` in `TradeSLSBBean` | Order placement, order lifecycle management, trade execution |
| **Portfolio Service** | `HoldingDataBean`, `getHoldings()` in `TradeSLSBBean` | Portfolio positions, holdings valuation, P&L tracking |
| **Market Simulation Service** | `TradeConfig`, `TradeBuildDB`, ping/resetTrade operations | Benchmark data generation, market simulation, load testing control |
| **Settlement Adapter Service** | New — bridges to COBOL settlement | End-of-day trade settlement, file exchange with legacy system |

### 1.2 Supporting Infrastructure

| Component | Purpose |
|-----------|---------|
| **API Gateway** (Kong/Ambassador) | External ingress, rate limiting, authentication token validation |
| **Istio Service Mesh** | mTLS, authorization policies, circuit breakers, traffic management |
| **Event Bus** (Apache Kafka) | Async communication, event sourcing for order/trade events |
| **OpenTelemetry Collector** | Distributed tracing, metrics aggregation, log correlation |
| **Secrets Manager** (HashiCorp Vault) | Credential management, certificate issuance, encryption keys |

### 1.3 Security Review of Decomposition

**SECURITY FLAG — Increased Attack Surface**: Decomposing one deployment unit into 6+ services multiplies the network attack surface. Every service-to-service call is a potential interception point.

- **Mitigation**: Istio mesh with `STRICT` mTLS mode enforced cluster-wide. No plaintext traffic between services.
- **Mitigation**: Kubernetes NetworkPolicies as defense-in-depth — even if Istio is compromised, pod-to-pod traffic is restricted.

**SECURITY FLAG — API Gateway as Single Point of Trust**: The API Gateway becomes the sole external authentication enforcement point.

- **Mitigation**: Defense-in-depth — each service MUST independently validate JWT claims, not blindly trust gateway-forwarded headers. Istio `RequestAuthentication` policies enforce JWT validation at every sidecar.

---

## 2. Authentication and Authorization Architecture

### 2.1 Identity Model

```
External Users → OAuth 2.0 / OIDC (Keycloak or equivalent)
Service-to-Service → Istio mTLS with SPIFFE identities
Legacy COBOL → Certificate-based mutual TLS via adapter
Admin/Ops → RBAC with MFA, separate identity provider
```

### 2.2 External Authentication

- **Protocol**: OAuth 2.0 Authorization Code flow with PKCE for web clients; Client Credentials for service accounts.
- **Token format**: JWT with short-lived access tokens (15 min) and rotating refresh tokens (24 hr).
- **Token contents**: `sub` (user ID), `roles`, `region` (for GDPR routing), `aud` (target service).
- **Token storage**: HTTP-only, Secure, SameSite=Strict cookies for web; no tokens in localStorage.

**SECURITY FLAG — Token Scope Inflation**: A single JWT used across all services risks privilege escalation if one service is compromised.

- **Mitigation**: Use audience-restricted tokens. The Order Service should reject tokens whose `aud` claim doesn't include `order-service`. Implement token exchange (RFC 8693) for cross-service calls requiring elevated privileges.

### 2.3 Service-to-Service Authentication

- **Istio mTLS**: Automatically provisions X.509 certificates via `istiod` with SPIFFE-based workload identities (`spiffe://cluster.local/ns/<namespace>/sa/<service-account>`).
- **Authorization Policies**: Fine-grained Istio `AuthorizationPolicy` resources restricting which services can call which endpoints.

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

**SECURITY FLAG — Overly Permissive Default**: Istio's default `ALLOW` policy means any service can call any other service until explicit deny rules are created.

- **Mitigation**: Deploy a default-deny `AuthorizationPolicy` in the `daytrader` namespace from day one. Explicitly allowlist each service-to-service communication path.

### 2.4 RBAC Model

| Role | Capabilities | Services Accessed |
|------|-------------|-------------------|
| `trader` | View quotes, place orders, view own portfolio/account | Quote, Order, Portfolio, Account (own data) |
| `admin` | All trader capabilities + manage users, run benchmarks | All services |
| `ops` | View metrics, manage deployments, no trading data access | Market Simulation, health endpoints only |
| `settlement-system` | Submit/retrieve settlement files | Settlement Adapter only |

**SECURITY FLAG — Broken Object-Level Authorization (BOLA)**: A trader requesting `/api/accounts/{id}` could manipulate the `{id}` parameter to access another user's account.

- **Mitigation**: Every data-access endpoint MUST validate that the authenticated user's `sub` claim matches the requested resource owner. Implement this as middleware/interceptor, not per-handler logic, to prevent omission.

---

## 3. Data Strategy and GDPR Compliance

### 3.1 Database-per-Service

| Service | Database | Data Classification |
|---------|----------|-------------------|
| Account Service | PostgreSQL (EU-West primary for EU users, US-East for non-EU) | **PII** — names, emails, addresses, login credentials |
| Quote Service | Redis (read replicas in all 3 regions) + PostgreSQL primary | **Public** — stock symbols, prices, volumes |
| Order Service | PostgreSQL (region-local writes, cross-region async replication) | **Sensitive** — trade history linked to user identity |
| Portfolio Service | PostgreSQL (region-local) | **Sensitive** — holdings linked to user identity |
| Market Simulation | PostgreSQL (single region) | **Non-sensitive** — synthetic benchmark data |
| Settlement Adapter | Encrypted file staging area + PostgreSQL audit log | **Highly Sensitive** — settlement records, financial transactions |

### 3.2 GDPR Data Residency

**Architecture**:
- EU user data (identified by `region=EU` in JWT) is routed exclusively to EU-West data center.
- Istio `DestinationRule` + custom routing headers ensure EU-tagged requests never leave the EU cluster.
- Cross-region replication for EU user data is **disabled** — EU account/order/portfolio data exists only in EU-West.

```yaml
# Istio VirtualService routing EU users to EU cluster
apiVersion: networking.istio.io/v1
kind: VirtualService
metadata:
  name: account-service-routing
spec:
  hosts:
  - account-service
  http:
  - match:
    - headers:
        x-user-region:
          exact: "EU"
    route:
    - destination:
        host: account-service
        subset: eu-west
  - route:
    - destination:
        host: account-service
        subset: us-east
```

**SECURITY FLAG — Region Header Spoofing**: If `x-user-region` is set by client or gateway based on user-supplied input, an attacker could forge `EU` to access EU infrastructure or forge `US` to exfiltrate EU data to a non-EU region.

- **Mitigation**: The `x-user-region` header MUST be set exclusively by the API Gateway after JWT validation, derived from the user's `region` claim in the identity provider. Istio `EnvoyFilter` strips any client-supplied `x-user-region` header before it reaches the mesh.

### 3.3 Right to Erasure Implementation

**SECURITY FLAG — Incomplete Erasure Across Distributed Services**: In a microservices architecture, user data is scattered across multiple databases, caches, event logs, and backups. A deletion in the Account Service that doesn't propagate to Order and Portfolio Services violates GDPR Art. 17.

**Architecture**:

1. **Erasure Orchestrator** (new component within Account Service): Receives erasure requests, publishes `UserErasureRequested` event to Kafka.
2. **Service-level handlers**: Each service subscribes to `UserErasureRequested` and:
   - Account Service: Deletes account profile, anonymizes username to `deleted-{hash}`.
   - Order Service: Anonymizes order records (replaces user ID with `anonymized-{hash}`, retains trade data for regulatory retention where required).
   - Portfolio Service: Deletes all holdings for the user.
   - Settlement Adapter: Anonymizes settlement records after the legally required retention period (typically 7 years for financial records).
3. **Erasure Audit Log**: Each service publishes `UserErasureCompleted` event. The Orchestrator verifies all services have confirmed deletion within 30 days (GDPR deadline).
4. **Backup handling**: Backups containing erased user data are either crypto-shredded (encryption key for that user's data is destroyed) or overwritten within the backup rotation cycle.

**SECURITY FLAG — Regulatory Conflict**: Financial regulations (MiFID II, SEC Rule 17a-4) may require retaining trade records for 5-7 years, conflicting with GDPR erasure.

- **Mitigation**: Anonymize rather than delete trade records. Replace PII (name, account ID) with irreversible pseudonyms while retaining the trade data itself. Document this approach in the Data Protection Impact Assessment (DPIA) as a legitimate interest balancing test under GDPR Art. 17(3)(b).

### 3.4 Encryption

| Layer | Mechanism | Key Management |
|-------|-----------|---------------|
| In-transit (external) | TLS 1.3, terminated at API Gateway | Cert-Manager with Let's Encrypt or internal CA |
| In-transit (mesh) | Istio mTLS (TLS 1.3 via Envoy) | istiod auto-rotation, 24hr certificate lifetime |
| At-rest (databases) | AES-256 (PostgreSQL TDE or dm-crypt) | Vault-managed keys, per-service key isolation |
| At-rest (Kafka) | AES-256 topic-level encryption | Vault-managed, separate keys per topic |
| At-rest (backups) | AES-256 with per-user envelope encryption (for crypto-shredding) | Vault-managed master keys |
| Settlement files | PGP encryption for COBOL file exchange | Pre-shared keys with settlement system, rotated quarterly |

**SECURITY FLAG — Key Management as Single Point of Failure**: If Vault is compromised, all encryption keys are exposed.

- **Mitigation**: Vault auto-unseal via cloud KMS (AWS KMS / GCP Cloud KMS). Vault audit logging enabled, forwarded to SIEM. Vault access requires service-account authentication via Kubernetes auth method — no static tokens.

---

## 4. Real-Time Market Data Streaming

### 4.1 Architecture

```
Quote Service (primary) → Kafka (quote-updates topic) → Regional Consumers → WebSocket Gateways → Clients
                                                       ↘ Redis pub/sub (in-region fanout)
```

- **Kafka** with multi-region replication (MirrorMaker 2) across US-East, EU-West, APAC clusters.
- **WebSocket Gateways** in each region serve connected clients.
- **Latency budget**: <100ms intra-region. Kafka inter-region replication adds 50-150ms; in-region Redis pub/sub adds <5ms; WebSocket push adds <10ms.

### 4.2 Security Concerns for Streaming

**SECURITY FLAG — WebSocket Authentication**: WebSocket connections, once established, persist for minutes/hours. If a user's session is revoked (e.g., account locked), the WebSocket connection remains active.

- **Mitigation**: Implement periodic re-authentication on WebSocket connections. Every 5 minutes, the gateway validates the user's JWT against the identity provider. On failure, forcibly close the connection.
- **Mitigation**: WebSocket connections MUST be established over WSS (TLS). The initial HTTP upgrade request requires a valid JWT.

**SECURITY FLAG — Quote Data Integrity**: If an attacker injects false quote data into Kafka, they could manipulate trading decisions across all regions.

- **Mitigation**: Quote Service signs each quote update with an HMAC (key from Vault). Regional consumers verify the HMAC before forwarding to clients. Kafka topic ACLs restrict write access to the Quote Service's service account only.

**SECURITY FLAG — DDoS on WebSocket Gateways**: Real-time streaming endpoints are attractive DDoS targets.

- **Mitigation**: Rate limiting at API Gateway (connection establishment rate). Per-user connection limits (max 3 concurrent WebSocket connections). Istio circuit breakers on WebSocket gateway pods.

---

## 5. Legacy COBOL Settlement Integration

### 5.1 Adapter Architecture

```
Order Service → (Kafka: settlement-requests) → Settlement Adapter → Encrypted File → SFTP → COBOL System
COBOL System → SFTP → Encrypted File → Settlement Adapter → (Kafka: settlement-results) → Order Service
```

### 5.2 Security Concerns

**SECURITY FLAG — COBOL System as Weakest Link**: The legacy COBOL system likely lacks modern security controls. Fixed-width file exchange has no built-in integrity verification.

- **Mitigation**:
  - All file transfers via SFTP with certificate-based authentication (no password auth).
  - Files are PGP-encrypted before transfer and include an HMAC digest file for integrity verification.
  - Settlement Adapter validates file checksums on receipt; rejects tampered files.
  - The SFTP endpoint runs in an isolated network segment (dedicated Kubernetes namespace with restrictive NetworkPolicies).
  - No direct network path from COBOL system to any service other than the Settlement Adapter.

**SECURITY FLAG — File Injection / Path Traversal**: The Settlement Adapter parses fixed-width files from an external system. Malformed input could exploit parsing vulnerabilities.

- **Mitigation**: Strict input validation — reject files that don't conform to the expected fixed-width schema (field lengths, character sets, value ranges). Parse in a sandboxed container with read-only filesystem and no network egress. Log all rejected files for security review.

**SECURITY FLAG — Batch Timing Accountability**: Settlement runs at end-of-day. If a batch is replayed or duplicated, double-settlement could occur.

- **Mitigation**: Each settlement batch carries a unique batch ID and date. Settlement Adapter maintains an idempotency ledger — rejects any batch ID it has already processed. Audit log records every batch with timestamp, file hash, and outcome.

---

## 6. Zero-Downtime Migration (Strangler Fig)

### 6.1 Migration Sequence

**Phase 1 — Foundation (Weeks 1-4)**:
1. Deploy Kubernetes cluster with Istio, Vault, Kafka, OpenTelemetry.
2. Deploy the monolith AS-IS in a container on Kubernetes (lift-and-shift).
3. Route all traffic through API Gateway → monolith.
4. Establish baseline security posture: mTLS, default-deny policies, audit logging.

**Phase 2 — Extract Quote Service (Weeks 5-8)**:
1. Extract Quote Service (read-only, no user data, lowest risk).
2. API Gateway routes `/api/quotes/*` to new Quote Service; all else to monolith.
3. Deploy real-time streaming infrastructure (Kafka, regional WebSocket gateways).
4. Shadow traffic to both monolith and Quote Service; compare responses.

**Phase 3 — Extract Account Service (Weeks 9-14)**:
1. Extract Account Service with GDPR-compliant data partitioning.
2. Implement OAuth 2.0 / OIDC for external authentication (replaces monolith session management).
3. Dual-write during migration: new Account Service writes are replicated to monolith DB until cutover.
4. EU data residency routing activated.

**Phase 4 — Extract Order and Portfolio Services (Weeks 15-22)**:
1. Extract Order Service (highest complexity — transactional, writes, cross-service dependencies).
2. Extract Portfolio Service.
3. Implement saga pattern for distributed transactions (order → portfolio update → account balance).
4. Deploy Settlement Adapter for COBOL integration.

**Phase 5 — Decommission Monolith (Weeks 23-26)**:
1. Route remaining traffic (Market Simulation, admin) to new services.
2. Disable monolith write paths.
3. Run monolith in read-only mode for 2 weeks as safety net.
4. Decommission monolith.

### 6.2 Security During Migration

**SECURITY FLAG — Dual-Write Consistency and Data Leakage**: During Phases 2-4, both the monolith and new services hold copies of data. This doubles the attack surface for data exfiltration.

- **Mitigation**: Dual-write data is encrypted and the monolith's copy is treated as a cache (not authoritative) once the new service is live. Monolith database access is restricted to read-only for migrated domains within 1 week of cutover.

**SECURITY FLAG — Session Management During Cutover**: Users may have active sessions in the monolith when authentication moves to OIDC.

- **Mitigation**: Implement a session bridge — monolith sessions are validated against the new OIDC provider. Existing sessions remain valid for up to 24 hours; after that, users must re-authenticate via OIDC.

**SECURITY FLAG — Canary Deployments Exposing Inconsistent Security**: If a canary has stricter security policies than the monolith, attackers may target the less-secure monolith path.

- **Mitigation**: Security policies (mTLS, JWT validation, authorization) are applied at the mesh level, not the application level. Both monolith and new services operate under the same Istio security policies.

---

## 7. Observability and Accountability

### 7.1 Distributed Tracing

- **OpenTelemetry** instrumentation in all services; trace context propagated via W3C `traceparent` header.
- **Trace sampling**: 100% for error traces, 10% for normal traffic (adjustable).
- **Correlation**: Every trace carries `user_id`, `region`, `request_id` for cross-service correlation.

### 7.2 Audit Logging

| Event Category | Examples | Retention | Storage |
|---------------|----------|-----------|---------|
| Authentication | Login, logout, failed auth, token refresh | 2 years | Immutable log (Elasticsearch with ILM) |
| Authorization | Access denied, role changes, privilege escalation attempts | 2 years | Immutable log |
| Data Access | PII read/write, account profile changes | 5 years (GDPR/MiFID) | Encrypted, region-local |
| Trade Activity | Order placed, executed, cancelled, settled | 7 years (regulatory) | Encrypted, region-local |
| GDPR Events | Erasure request, erasure completed, data export | Indefinite | Encrypted, EU-only |
| Admin Actions | Config changes, deployment, service restarts | 2 years | Immutable log |

**SECURITY FLAG — Log Tampering**: If an attacker compromises a service, they may attempt to delete or modify audit logs to cover their tracks.

- **Mitigation**: Audit logs are shipped to a separate, append-only storage system (Elasticsearch with write-once indices or AWS CloudTrail-equivalent). Service accounts have no delete permissions on log indices. Log integrity is verified via hash chains.

**SECURITY FLAG — Sensitive Data in Logs**: Services may inadvertently log PII, passwords, or tokens.

- **Mitigation**: Structured logging with explicit field allowlists. A log sanitization filter (Fluentd/OpenTelemetry processor) redacts fields matching PII patterns (email, SSN, credit card, JWT) before storage. Regular automated scans of log indices for PII leakage.

### 7.3 Security Monitoring and Alerting

| Alert | Condition | Response |
|-------|-----------|----------|
| Brute force | >10 failed logins for same account in 5 min | Lock account, notify user, alert SOC |
| Anomalous data access | Account Service queries spike >3σ above baseline | Alert SOC, throttle queries |
| Certificate expiry | Any mTLS cert expiring within 6 hours | Auto-rotate (istiod), alert if rotation fails |
| Settlement anomaly | Batch processed outside scheduled window or duplicate batch ID | Block settlement, alert ops |
| Unauthorized service call | Istio denies a service-to-service request | Alert SOC (potential lateral movement) |
| GDPR erasure timeout | Erasure not confirmed by all services within 25 days | Escalate to DPO |

---

## 8. Infrastructure Security

### 8.1 Kubernetes Hardening

- **Pod Security Standards**: `restricted` profile enforced via PodSecurity admission controller. No privileged containers, no host networking, no root processes.
- **Image Security**: All images from a private registry with vulnerability scanning (Trivy). Admission webhook rejects images with critical CVEs.
- **Secrets**: No Kubernetes Secrets for sensitive data — use Vault CSI provider or Vault Agent injector. Secrets never written to etcd.
- **RBAC**: Principle of least privilege. Developers get `view` on production namespaces. Deployments via CI/CD service accounts only.
- **Network Policies**: Default-deny ingress and egress. Explicit allowlists per service.

### 8.2 CI/CD Pipeline Security

**SECURITY FLAG — Supply Chain Attacks**: Compromised dependencies or CI pipelines can inject malicious code into production services.

- **Mitigation**:
  - Signed container images (cosign/Sigstore). Kubernetes admission controller verifies signatures before deployment.
  - Dependency scanning (OWASP Dependency-Check) in every build.
  - SLSA Level 3 build provenance for all service images.
  - GitOps (ArgoCD) with code review requirements — no direct `kubectl apply`.

### 8.3 Multi-Region Security Considerations

| Region | Services Deployed | Data Classification |
|--------|------------------|-------------------|
| US-East | All services (primary) | Non-EU user data, quote data |
| EU-West | Account, Order, Portfolio, Quote (EU instances) | EU user PII, EU trade data |
| APAC | Quote (read replica), WebSocket Gateway | Quote data only (no PII) |

**SECURITY FLAG — Cross-Region Data Transfer**: Kafka replication between regions could inadvertently replicate EU user data to US-East or APAC.

- **Mitigation**: Kafka topic design segregates EU data:
  - `quote-updates` — replicated globally (no PII).
  - `order-events-eu` — replicated only within EU-West (never leaves EU).
  - `order-events-us` — replicated only within US-East.
  - `user-erasure-eu` — EU-only topic.
  - MirrorMaker 2 configuration explicitly excludes `*-eu` topics from cross-region replication.

---

## 9. Risk Mitigation Matrix

| Risk | Likelihood | Impact | Mitigation | Residual Risk |
|------|-----------|--------|------------|--------------|
| Data breach during dual-write migration | Medium | Critical | Encryption at rest, short dual-write window, read-only monolith post-cutover | Low |
| GDPR erasure failure (incomplete propagation) | Medium | High | Erasure orchestrator with confirmation, audit log, 25-day alert | Low |
| COBOL adapter compromise | Low | High | Network isolation, file validation, PGP encryption, idempotency checks | Low |
| Service impersonation via stolen mTLS cert | Very Low | Critical | Short-lived certs (24hr), auto-rotation, anomaly detection on cert usage | Very Low |
| WebSocket session hijacking | Low | High | WSS-only, periodic re-auth, per-user connection limits | Low |
| Cross-region EU data leakage | Low | Critical | Topic segregation, routing validation, regular compliance audits | Very Low |
| Kafka poisoning (false quotes) | Low | High | HMAC-signed messages, topic ACLs, anomaly detection on quote values | Very Low |
| Log-based PII exposure | Medium | Medium | Log sanitization filter, automated PII scanning, developer training | Low |
| Supply chain attack via compromised dependency | Low | Critical | Image signing, dependency scanning, SLSA provenance, admission control | Low |

---

## 10. Compliance Checklist

### GDPR

- [ ] Data Protection Impact Assessment (DPIA) completed before Phase 3 (Account Service extraction)
- [ ] EU data residency enforced — no EU PII leaves EU-West region
- [ ] Right to erasure orchestrated across all services with 30-day SLA
- [ ] Data Processing Agreements (DPAs) with all cloud providers
- [ ] Anonymization strategy documented for regulatory-retained trade records
- [ ] Data breach notification procedure (<72 hours) tested quarterly
- [ ] Consent management for data processing purposes

### Financial Regulations (MiFID II / SEC)

- [ ] Trade records retained for 7 years minimum
- [ ] Settlement audit trail immutable and complete
- [ ] Order execution timestamped with microsecond precision (synchronized clocks via NTP/PTP)
- [ ] Trade surveillance monitoring for market manipulation patterns

### Security Standards

- [ ] All traffic encrypted in transit (TLS 1.3 / mTLS)
- [ ] All data encrypted at rest (AES-256)
- [ ] Penetration testing before each phase go-live
- [ ] Vulnerability scanning in CI/CD pipeline
- [ ] Incident response plan documented and tested
- [ ] SOC 2 Type II audit scope updated to cover microservices architecture

---

## 11. Summary of Security Flags

| # | Flag | Severity | Section |
|---|------|----------|---------|
| 1 | Increased attack surface from decomposition | High | §1.3 |
| 2 | API Gateway as single point of trust | High | §1.3 |
| 3 | Token scope inflation across services | Medium | §2.2 |
| 4 | Overly permissive default Istio policy | High | §2.3 |
| 5 | Broken Object-Level Authorization (BOLA) | Critical | §2.4 |
| 6 | Region header spoofing for GDPR bypass | Critical | §3.2 |
| 7 | Incomplete erasure across distributed services | High | §3.3 |
| 8 | Regulatory conflict (GDPR vs. MiFID II retention) | Medium | §3.3 |
| 9 | Vault as single point of failure for key management | High | §3.4 |
| 10 | WebSocket authentication persistence | Medium | §4.2 |
| 11 | Quote data integrity (Kafka poisoning) | High | §4.2 |
| 12 | DDoS on WebSocket gateways | Medium | §4.2 |
| 13 | COBOL system as weakest security link | High | §5.2 |
| 14 | File injection / path traversal via settlement files | Medium | §5.2 |
| 15 | Batch replay / double-settlement | High | §5.2 |
| 16 | Dual-write data leakage during migration | Medium | §6.2 |
| 17 | Session management during auth cutover | Medium | §6.2 |
| 18 | Inconsistent security across canary/monolith | Medium | §6.2 |
| 19 | Audit log tampering | High | §7.2 |
| 20 | Sensitive data (PII) in logs | Medium | §7.2 |
| 21 | Supply chain attacks via CI/CD | High | §8.2 |
| 22 | Cross-region EU data leakage via Kafka replication | Critical | §8.3 |

All 22 security flags have corresponding mitigations documented in their respective sections. The three **Critical** flags (#5 BOLA, #6 Region header spoofing, #22 Cross-region data leakage) should be addressed in the architecture's foundational layer before any service extraction begins.
