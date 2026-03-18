# Plan

## DayTrader 7 Monolith-to-Microservices Migration: Security-Focused Architecture Plan

**Perspective**: Security (Confidentiality, Integrity, Authentication, Accountability)
**Date**: 2026-03-18
**Version**: 1.0

---

## Executive Summary

The migration of Apache DayTrader 7 from monolith to microservices introduces a dramatically expanded attack surface. What was a single authentication boundary with in-process function calls becomes a distributed system with dozens of network-exposed service endpoints, shared message buses, cross-regional data flows, and a legacy COBOL bridge. Each decomposition boundary is a potential breach point.

This plan prioritizes security as a first-class design constraint — not a post-hoc control layer. The recommendations cover zero-trust service identity, end-to-end encryption, GDPR data residency enforcement, settlement system integrity controls, audit logging, and the specific risks introduced by the Strangler Fig coexistence period.

---

## 1. Threat Model Overview

### 1.1 Attack Surface Expansion

| Monolith Surface | Microservices Surface | Risk Delta |
|---|---|---|
| 1 HTTP ingress point | N service ingress points + mesh APIs | **+High** |
| In-process EJB calls | mTLS inter-service calls across network | **+Medium** |
| Single DB with local auth | Per-service databases + cross-DB queries | **+High** |
| 1 auth boundary | Per-service auth enforcement required | **+High** |
| Local file for COBOL batch | Network-exposed adapter + file transfer | **+Medium** |
| Single audit log | Distributed logs requiring correlation | **+Medium** |

### 1.2 Primary Threat Actors

1. **External adversary** — targeting trading accounts, portfolio data, financial transactions
2. **Compromised microservice** — lateral movement via service-to-service trust abuse
3. **Insider threat** — privileged access to databases or settlement files
4. **Supply-chain threat** — compromised container images, dependency vulnerabilities
5. **Nation-state targeting GDPR data** — EU user data exfiltration or coerced access

### 1.3 Critical Assets

- Account credentials and PII (GDPR scope)
- Portfolio holdings and trading history
- Real-time market quote feed (manipulation could enable market abuse)
- Order state (integrity breach = financial loss)
- Settlement files (COBOL interface — integrity critical)

---

## 2. Service Decomposition with Security Boundaries

### 2.1 Proposed Microservices

The monolith decomposes into six primary services, each with a distinct trust level and data sensitivity:

```
┌─────────────────────────────────────────────────────────┐
│                    API Gateway / Ingress                │
│              (Auth enforcement, rate limiting)           │
└──────┬─────────┬────────┬────────┬──────────┬───────────┘
       │         │        │        │          │
  ┌────▼──┐ ┌───▼───┐ ┌──▼───┐ ┌──▼───┐ ┌───▼────────┐
  │Account│ │Quote  │ │Order │ │Port- │ │Settlement  │
  │Service│ │Service│ │Svc   │ │folio │ │Adapter Svc │
  │(PII)  │ │(High  │ │(High │ │Svc   │ │(COBOL      │
  │       │ │traffic│ │integ)│ │      │ │bridge)     │
  └───┬───┘ └───┬───┘ └──┬───┘ └──┬───┘ └────────────┘
      │         │        │        │
  ┌───▼─────────▼────────▼────────▼───┐
  │         Message Bus (Kafka)        │
  │   (encrypted, partitioned by      │
  │    sensitivity level)              │
  └───────────────────────────────────┘
```

### 2.2 Security Classification Per Service

| Service | Data Sensitivity | GDPR Scope | Network Exposure | Auth Required |
|---|---|---|---|---|
| Account Service | PII, credentials | YES | Internal only | Full OIDC + MFA |
| Quote Service | Market data (public) | NO | Public (read-only) | API key or JWT |
| Order Service | Financial transactions | YES (EU users) | Internal only | Full OIDC + HMAC signing |
| Portfolio Service | Account holdings | YES (EU users) | Internal only | Full OIDC |
| Settlement Adapter | Settlement records | YES (EU users) | Air-gapped DMZ | Service account + mTLS |
| Market Simulator | Synthetic data | NO | Internal only | Service account |

---

## 3. Authentication and Authorization Architecture

### 3.1 Identity Foundation

**Problem with the monolith**: DayTrader's existing auth is session-cookie-based (HttpSession in servlet container). Microservices cannot share session state without a centralized store — which becomes a single point of failure and a high-value target.

**Recommended approach**: OAuth 2.0 + OpenID Connect (OIDC) with short-lived JWTs.

```
User → API Gateway → Keycloak (OIDC Provider)
                   ↓
              JWT issued (15-min access token, 8h refresh)
                   ↓
         Gateway validates JWT, forwards with X-User-ID header
                   ↓
         Each microservice validates JWT signature (public key)
         — does NOT call Keycloak on every request (no SPOF)
```

**Critical controls**:
- JWT `aud` claim must be service-specific — a token for Quote Service must be rejected by Order Service
- JWT `iss` pinned to internal Keycloak instance — reject tokens from any other issuer
- Keycloak deployed in HA mode (3+ replicas) with separate DB from application services
- Refresh token rotation: each use invalidates and reissues (prevents theft replay)

### 3.2 Service-to-Service Authentication (mTLS)

Istio service mesh provides mTLS between all services with SPIFFE/SPIRE as the workload identity provider.

```yaml
# Istio PeerAuthentication — enforce strict mTLS cluster-wide
apiVersion: security.istio.io/v1beta1
kind: PeerAuthentication
metadata:
  name: default
  namespace: daytrader
spec:
  mtls:
    mode: STRICT  # No plaintext inter-service traffic
```

**Certificate management**:
- Certificates issued by cluster-internal SPIRE server (not shared with external PKI)
- Certificate TTL: 1 hour (auto-rotated by Istio)
- SVID (SPIFFE Verifiable Identity Document) encodes `spiffe://daytrader.internal/ns/prod/sa/<service-name>`
- No service may assume another service's identity

### 3.3 Authorization — Service-Level RBAC

Each service enforces its own authorization; the API gateway is NOT the sole enforcement point (defense in depth).

```yaml
# Istio AuthorizationPolicy — Order Service
apiVersion: security.istio.io/v1beta1
kind: AuthorizationPolicy
metadata:
  name: order-service-policy
  namespace: daytrader
spec:
  selector:
    matchLabels:
      app: order-service
  rules:
  - from:
    - source:
        principals:
        - "cluster.local/ns/daytrader/sa/api-gateway"
        - "cluster.local/ns/daytrader/sa/portfolio-service"
    to:
    - operation:
        methods: ["POST", "GET"]
        paths: ["/api/orders/*"]
  # Settlement adapter may only call status endpoint, not create orders
  - from:
    - source:
        principals:
        - "cluster.local/ns/daytrader/sa/settlement-adapter"
    to:
    - operation:
        methods: ["GET"]
        paths: ["/api/orders/*/status"]
```

**Attack surface flagged**: Without per-service AuthorizationPolicy, a compromised Quote Service (which handles external traffic) could issue requests to Order Service and create fraudulent orders. The Istio policy above prevents this.

### 3.4 Human Access Controls

| Role | Access | Controls |
|---|---|---|
| SRE / Ops | Pod logs, metrics, no data | kubectl RBAC + MFA + bastion |
| Developer | Non-prod namespaces only | Namespace isolation + MFA |
| DBA | DB access via jump host | Just-In-Time access (Teleport or similar) |
| Settlement Operator | Settlement adapter config | Separate privileged namespace + MFA |
| Security Auditor | Read-only audit logs | Dedicated log aggregation role |

**Gap flagged**: The monolith likely has shared DB credentials in config files. All credentials must migrate to Kubernetes Secrets backed by an external secrets manager (HashiCorp Vault or AWS Secrets Manager). Rotation must be automated — static credentials are a persistent breach risk.

---

## 4. Confidentiality Controls

### 4.1 Data Encryption at Rest

| Component | Encryption | Key Management |
|---|---|---|
| Account/Portfolio DB (PostgreSQL) | AES-256 TDE | Vault-managed keys, per-environment |
| Order DB | AES-256 TDE | Vault-managed keys |
| Kafka topics (PII data) | Confluent Schema Registry + field-level encryption for PII fields | Vault Transit secrets engine |
| Kubernetes etcd | AES-CBC-256 (kube-apiserver encryption config) | KMS provider integration |
| Settlement files | GPG encryption at rest | HSM-backed key for settlement operator |
| Log storage (GDPR-scope logs) | Volume-level encryption | Cloud KMS |

**Gap flagged**: Kafka message encryption is often overlooked. If an attacker gains access to a Kafka broker, plaintext messages containing order details or PII would be exposed. Topic-level ACLs plus field-level encryption for sensitive fields (user ID, account numbers) is required.

### 4.2 Data Encryption in Transit

- All external traffic: TLS 1.3 minimum (TLS 1.2 allowed only for legacy COBOL adapter connection if unavoidable — document as accepted risk)
- All internal traffic: mTLS via Istio (see §3.2)
- Kafka producer/consumer: TLS with client certificates
- COBOL settlement file transfer: SFTP with key-based auth (password auth disabled)

**Gap flagged**: The COBOL settlement system communicates via fixed-width file exchange. If files are transferred over an unencrypted channel (e.g., legacy FTP or NFS mount), this is a critical gap. Even if files are GPG-encrypted at the application level, the transfer channel must also be encrypted. Recommend SFTP or SCP; if the COBOL system cannot support these, a DMZ relay host with encryption wrapping is required.

### 4.3 Data Classification and Handling

```
RESTRICTED (EU PII — GDPR Article 9 equivalent)
├── Account: email, name, address, DOB, SSN/tax ID
├── Trading history with timestamps (identifiable pattern)
└── Controls: field-level encryption, EU residency enforcement, access logging

CONFIDENTIAL (Financial)
├── Portfolio holdings, account balance
├── Order details, prices, quantities
└── Controls: DB encryption, audit logging, need-to-know access

INTERNAL
├── Market simulation parameters
├── System configuration
└── Controls: standard access controls

PUBLIC
├── Market quotes (once published)
└── Controls: integrity checks (tampering would be harmful even for public data)
```

---

## 5. Integrity Controls

### 5.1 Order Integrity

Order processing is the highest-integrity domain. A compromised or buggy service must not be able to create, modify, or cancel orders it is not authorized to affect.

**Controls**:
1. **Idempotency keys**: Each order submission includes a client-generated idempotency key. The Order Service deduplicates based on this key + user ID, preventing double-execution of orders.
2. **Optimistic locking**: Order state transitions (PENDING → OPEN → FILLED → SETTLED) use versioned updates; stale writes are rejected.
3. **Event sourcing** (recommended): Order state is derived from an immutable append-only event log (Kafka topic with retention and compaction). This makes tampering detectable — any modification of past events breaks the derived state.
4. **HMAC request signing**: Client-side order requests are signed with a user-specific secret (derived from the auth session). The Order Service verifies the HMAC before accepting the order, preventing replay attacks or parameter tampering at the gateway layer.

**Gap flagged**: If order creation flows through multiple hops (API Gateway → Order Service → Kafka → Portfolio Service), each hop must validate that the user identity on the event matches the authenticated principal. A compromised intermediate service must not be able to alter the `userId` or `quantity` fields in the event payload.

### 5.2 Quote Data Integrity

Market quote data, even though public, must have integrity controls. A manipulated quote feed could enable market abuse (a service writes fake prices that clients act on).

**Controls**:
1. **Publisher signing**: The Quote Service signs each quote update with an ECDSA private key. Consumers verify before acting on data.
2. **Sequence numbers**: Each quote stream includes monotonically increasing sequence numbers per symbol. Gaps indicate dropped or replayed messages.
3. **Cross-regional consistency check**: Each regional data center independently validates incoming quotes against a threshold (e.g., >10% price movement in <1s triggers alert and hold).

### 5.3 Settlement File Integrity

The COBOL settlement system is the highest-risk integrity boundary because it operates outside the Kubernetes trust domain.

**Controls**:
1. **SHA-256 manifest**: Every outbound settlement file is accompanied by a SHA-256 manifest file. The COBOL system verifies the hash before processing.
2. **GPG signature**: Settlement files are signed with the Settlement Adapter's private key. The COBOL system verifies the signature using a pre-shared public key.
3. **File naming convention with timestamp**: Prevents replay of old settlement files.
4. **Inbound validation**: Results returned by the COBOL system (settlement confirmations) are validated against expected order IDs and amounts before being committed to the Order Service database.
5. **Reconciliation job**: A daily reconciliation job compares the Settlement Adapter's records against the COBOL system's acknowledgment records. Discrepancies are flagged as P1 incidents.

**Gap flagged**: The COBOL system likely runs on a mainframe or legacy server outside the Kubernetes cluster. Network access from the Settlement Adapter to the COBOL system must be restricted to a dedicated VLAN or private network segment. The adapter pod must run in a separate Kubernetes namespace with NetworkPolicy blocking all egress except to the COBOL endpoint and the internal message bus.

### 5.4 Container and Supply Chain Integrity

- All container images signed with Cosign (Sigstore)
- OPA/Gatekeeper admission controller rejects unsigned or unverified images
- Trivy vulnerability scanner in CI pipeline; builds fail on CRITICAL CVEs
- SBOM (Software Bill of Materials) generated and stored for each release
- Base images pinned to digest (not tag) to prevent tag-mutable attacks

---

## 6. Accountability and Audit Logging

### 6.1 Audit Log Architecture

Distributed systems require centralized, tamper-evident audit logging. Each service emits structured audit events to a dedicated Kafka topic, which is consumed by a centralized audit log service.

```
Service → Kafka (audit-events topic, restricted ACL) → Audit Log Service → Immutable store
```

**Immutable store options**:
- AWS CloudTrail-style append-only S3 with Object Lock
- OpenSearch with index lifecycle management (no delete policy)
- Dedicated PostgreSQL with WAL archiving and no DELETE grants to app users

### 6.2 Required Audit Events

Every security-relevant event must be logged with: timestamp (UTC), service ID, user ID (or service account), resource type, resource ID, action, outcome, and request trace ID.

| Category | Events to Log |
|---|---|
| Authentication | Login success/failure, token issue/revoke, MFA event |
| Account | Create, update, delete (GDPR erasure), PII field access |
| Orders | Create, cancel, fill, rejection |
| Portfolio | View holdings (for access audit), update |
| Settlement | File generated, file transmitted, confirmation received, reconciliation result |
| Administrative | Config change, secret rotation, node join/leave |
| Security | Auth failure spike, policy violation, certificate expiry warning |

### 6.3 GDPR-Specific Accountability

Under GDPR Article 30, a Record of Processing Activities (RoPA) must be maintained. The audit log must support answering:
- What data does a specific EU user have in the system? (Subject Access Request)
- Who accessed a specific EU user's data, when, and why?
- Was the right to erasure executed completely across all services?

**Right to Erasure Implementation**:
```
DELETE request → Account Service
  → emit UserDeletionRequested event (Kafka)
  → Order Service: anonymize user_id in historical orders (replace with pseudonymous ID)
  → Portfolio Service: delete holdings record
  → Quote Service: no user data held
  → Settlement Adapter: mark settlement records for erasure in next batch cycle
  → Audit Log Service: retain audit events (legal obligation overrides erasure for audit logs)
  → Emit UserDeletionCompleted event with per-service confirmation
  → Account Service: delete account record, issue completion certificate
```

**Gap flagged**: Kafka messages containing PII cannot simply be "deleted" from a topic. This is a known GDPR-Kafka tension. Two mitigation strategies:
1. **Tombstone records**: Publish a tombstone (null value) for the user's key on compacted topics. After compaction, the message is removed.
2. **Crypto-shredding**: Encrypt PII fields with a user-specific key stored in Vault. Deletion = key destruction. The ciphertext remains but is permanently unreadable.
Crypto-shredding is preferred because it is immediate and auditable.

### 6.4 Non-Repudiation for Orders

For financial orders, non-repudiation (a user cannot deny placing an order) requires:
1. Order creation request logged with authenticated user identity and HMAC signature
2. Signature stored in the order record (not just in transit)
3. Log entry is write-once and countersigned by the Order Service's ECDSA key
4. Stored in tamper-evident audit log accessible to compliance team

---

## 7. GDPR Data Residency and Compliance

### 7.1 EU Data Residency Enforcement

EU user data must reside in EU data centers. This is a hard constraint that must be enforced at multiple layers:

**Layer 1 — Routing**:
```yaml
# Istio VirtualService — EU users routed to EU-West cluster
apiVersion: networking.istio.io/v1alpha3
kind: VirtualService
metadata:
  name: account-service
spec:
  http:
  - match:
    - headers:
        x-user-region:
          exact: "EU"
    route:
    - destination:
        host: account-service.eu-west.svc.cluster.local
  - route:
    - destination:
        host: account-service.us-east.svc.cluster.local
```

**Layer 2 — Database partitioning**:
- EU users stored in EU-West PostgreSQL instance only
- Cross-region replication disabled for GDPR-scope tables
- Application-level check: Account Service queries EU DB cluster when `userRegion == EU`

**Layer 3 — Kafka data residency**:
- EU-specific Kafka cluster in EU-West
- Cross-cluster mirroring (MirrorMaker 2) disabled for PII topics
- Market data (non-PII) mirrored globally

**Gap flagged**: The Market Simulator generates synthetic user data for benchmarking. If this simulator is deployed globally and generates EU-region synthetic accounts, those accounts' data must also follow residency rules — even for synthetic data if it could identify real individuals. Synthetic data generators must use clearly fake, non-identifiable profiles.

### 7.2 Data Minimization

Each service should hold only the PII it needs:
- Quote Service: zero PII (market data only)
- Order Service: user ID (pseudonymous reference), order details — no name/email
- Portfolio Service: user ID, holdings — no name/email
- Account Service: all PII — is the single source of truth, other services reference user ID only

**Gap flagged**: In the current monolith, entity beans likely join across account and order data freely. In the microservices design, services must not replicate PII into their own databases for convenience. API composition (API gateway aggregates responses from Account + Order service) should replace data duplication.

### 7.3 Consent and Purpose Limitation

The trading history data is used for benchmarking (DayTrader's primary purpose). Using EU user's real trading history for benchmarking load tests would violate GDPR's purpose limitation principle. The Market Simulator must use synthetic data exclusively for load testing. Real data may only be used for regulatory reporting where there is a legal basis.

---

## 8. Real-Time Streaming Security

### 8.1 Threat Model for Market Data Streaming

The <100ms quote streaming to 3 regional data centers creates specific risks:
1. **Feed injection**: An attacker who gains access to the Kafka producer can inject fake prices
2. **Feed denial**: DDoS on the streaming path disrupts quote delivery — clients trade on stale data
3. **Regional isolation failure**: A compromised EU-West node could receive data from US consumers, violating residency rules

### 8.2 Controls for Streaming

**Producer controls**:
- Only Quote Service pods (identified by service account) can write to the `market-quotes` Kafka topic
- Kafka ACLs: `WRITE` on `market-quotes` granted only to `CN=quote-service,OU=daytrader`
- Quote Service uses a dedicated Vault-managed Kafka client certificate (not the service's general mTLS cert)

**Consumer controls**:
- Consumer groups use separate certificates per region
- Regional consumer can only read from topics in its region or the global market data topic
- No cross-region consumer group IDs are permitted

**Integrity in transit**:
- Kafka TLS with certificate pinning on consumers (prevents MITM at regional handoff)
- Each message includes a producer signature (see §5.2)
- Consumers verify signature before forwarding to regional clients

**Availability**:
- Kafka replication factor 3 per region (tolerates 1 broker loss)
- Circuit breaker in regional data center: if quote stream is interrupted >5s, UI shows "stale data" warning and disables order placement until feed resumes
- Fallback: read-only snapshot of last known prices (cached, clearly labeled as stale)

---

## 9. Legacy COBOL Integration Security

### 9.1 Settlement Adapter Architecture

The Settlement Adapter is a dedicated microservice acting as the sole bridge between the Kubernetes ecosystem and the COBOL settlement system. It is deployed in a hardened namespace.

```
┌─────────────────────────────────────────────────────┐
│              Kubernetes Cluster (prod)              │
│                                                     │
│  ┌────────────┐          ┌──────────────────────┐  │
│  │Order Svc   │ ──────→  │Settlement Adapter    │  │
│  │(Kafka emit)│ (Kafka)  │                      │  │
│  └────────────┘          │ - Reads orders from  │  │
│                          │   Kafka               │  │
│                          │ - Generates fixed-    │  │
│                          │   width files         │  │
│                          │ - Signs + encrypts    │  │
│                          │ - Transfers via SFTP  │  │
│                          └──────────┬───────────┘  │
│                                     │               │
│              NetworkPolicy:         │ SFTP          │
│              ONLY this pod          │               │
│              can reach             ▼               │
└─────────────────────────────────────────────────────┘
                                  COBOL Host
                            (DMZ / dedicated VLAN)
                            ┌──────────────────────┐
                            │ SFTP server          │
                            │ COBOL batch jobs     │
                            │ Fixed-width files    │
                            └──────────────────────┘
```

### 9.2 File Transfer Security

```yaml
# NetworkPolicy — restrict Settlement Adapter egress
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: settlement-adapter-egress
  namespace: daytrader-settlement
spec:
  podSelector:
    matchLabels:
      app: settlement-adapter
  policyTypes:
  - Egress
  egress:
  - to:
    - ipBlock:
        cidr: 10.20.30.0/24  # COBOL DMZ subnet only
    ports:
    - protocol: TCP
      port: 22  # SFTP only
  - to:
    - namespaceSelector:
        matchLabels:
          name: daytrader  # Kafka in main namespace
    ports:
    - protocol: TCP
      port: 9093  # Kafka TLS
```

**Gap flagged**: SSH host key verification for the COBOL SFTP server must be pinned in the adapter configuration. If host key checking is disabled (a common shortcut), an attacker could perform a MITM and receive settlement files. The COBOL host's SSH fingerprint must be stored in a Kubernetes Secret and verified by the adapter on every connection.

### 9.3 Inbound Result Validation

When the COBOL system returns settlement results:
1. File received via SFTP → hash verified against manifest
2. GPG signature of the result file verified against COBOL system's public key
3. Each settlement record cross-referenced against pending settlement orders in the adapter's local state
4. Unexpected settlement records (IDs not in pending list) are rejected and flagged as alerts
5. Amount discrepancies beyond threshold trigger hold and human review

---

## 10. Zero-Downtime Migration Security (Strangler Fig)

### 10.1 Coexistence Attack Surface

During the migration, both the monolith and microservices will be running simultaneously. This is the highest-risk period from a security perspective.

**Critical risks during coexistence**:
1. **Dual authentication state**: Monolith uses session cookies; new services use JWT. A user authenticated to one must not gain unintended access to the other.
2. **Database sharing**: If monolith and microservices temporarily share the same database, one compromised component can access the other's data.
3. **Inconsistent authorization**: A security control added to the microservice layer may not exist in the monolith for the same operation — attackers can route through the monolith.
4. **Credential confusion**: Both systems may have separate credentials for the same upstream resources (DB, Kafka).

### 10.2 Migration Phase Security Controls

**Phase 1 — Routing Layer**:
Deploy Istio ingress before any service extraction. All traffic flows through the mesh from day one. This establishes the mTLS boundary and audit logging foundation before any decomposition begins.

**Phase 2 — Extract Read-Only Services First**:
Quote Service is the safest first extraction — it holds no PII and no writable state. This bounds risk while establishing deployment patterns.

**Phase 3 — Session Bridge**:
```
During coexistence:
  Monolith session → session bridge service → JWT issued → forwarded to new services
```
The session bridge is a temporary adapter that validates monolith session tokens against the monolith's session store and issues short-lived JWTs for the new services. This bridge must:
- Expire with the migration (not become permanent infrastructure)
- Be rate-limited to prevent abuse
- Log all session-to-JWT conversions for audit

**Phase 4 — Database Strangling**:
Use the Strangler Fig at the database level:
1. New service reads from its own DB (migrated data)
2. Write-through: new service writes to both its DB and the monolith's DB (dual-write)
3. Validation: compare reads from both to detect divergence
4. Cut over: disable monolith DB access once consistency is verified

**Gap flagged**: Dual-write creates a consistency window where the two databases may diverge. During this window, a transaction that fails in the new service but succeeds in the monolith (or vice versa) leaves data inconsistent. Saga pattern with compensating transactions or Debezium CDC (Change Data Capture) for one-way sync is safer than application-level dual-write.

### 10.3 Feature Flag Security

Strangler Fig routing decisions must be controlled by feature flags. These flags must be:
- Stored in a secured configuration service (not in code or plain ConfigMaps)
- Changeable only by authorized operators
- Audited: every flag change logged with operator identity and timestamp
- Rollback-capable: reversing a flag instantly reverts to monolith

---

## 11. Kubernetes and Istio Security Hardening

### 11.1 Pod Security Standards

```yaml
# Pod Security Admission — enforce restricted profile
apiVersion: v1
kind: Namespace
metadata:
  name: daytrader
  labels:
    pod-security.kubernetes.io/enforce: restricted
    pod-security.kubernetes.io/enforce-version: v1.28
```

Every pod must:
- Run as non-root (`runAsNonRoot: true`)
- Use read-only root filesystem (`readOnlyRootFilesystem: true`)
- Drop all Linux capabilities (`capabilities.drop: [ALL]`)
- Not mount service account tokens unless needed (`automountServiceAccountToken: false`)

### 11.2 Secrets Management

**Gap flagged (Critical)**: Kubernetes Secrets are base64-encoded, not encrypted, by default. Without etcd encryption, any user who can read etcd (or any backup) has access to all secrets.

Required controls:
1. Enable etcd encryption with AES-CBC-256 using a KMS provider
2. Use External Secrets Operator (ESO) to sync from HashiCorp Vault → Kubernetes Secrets
3. Vault dynamic secrets for database credentials (lease TTL 1 hour, auto-renewed)
4. No hardcoded credentials in container images, Helm values files, or environment variables in pod specs

### 11.3 Network Segmentation

```yaml
# Default deny all ingress/egress in daytrader namespace
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: default-deny-all
  namespace: daytrader
spec:
  podSelector: {}
  policyTypes:
  - Ingress
  - Egress
```

Per-service NetworkPolicies explicitly allow only required communication. This ensures that if Quote Service is compromised, it cannot reach Order Service databases.

### 11.4 OpenTelemetry and Distributed Tracing — Privacy Considerations

Distributed tracing is required for operational visibility, but traces may contain sensitive data.

**Gap flagged**: OpenTelemetry traces that include request body sampling may capture PII (e.g., account creation requests with email address). Controls required:
- Trace sampling: headers and status only, no request body capture
- Attribute filtering: `otel.resource.attributes` scrubber to remove PII fields before export
- Trace storage: separate access control from logs; only SREs with need-to-know access
- Retention: traces purged after 30 days (operational need), logs retained per compliance schedule

---

## 12. Incident Response and Security Operations

### 12.1 Detection Capabilities

| Threat | Detection Mechanism | Response |
|---|---|---|
| Auth brute force | Failed login rate alert (>10/min per IP) | Istio rate limit + IP block |
| Lateral movement | Unexpected service-to-service call (Istio telemetry) | AuthorizationPolicy auto-quarantine |
| Data exfiltration | Anomalous data volume from Account or Portfolio service | Alert + circuit break |
| Settlement file tampering | Hash/signature mismatch | Hold settlement, alert P1 |
| Kafka producer injection | Unknown client certificate | Reject at broker, alert |
| Container escape | Falco runtime detection (privileged syscalls) | Pod kill + alert |

### 12.2 Secret Rotation Plan

All secrets must be rotatable without downtime:
- Database passwords: Vault dynamic secrets (rotation is implicit — new lease = new password)
- JWT signing keys: dual-key support in Keycloak (old key validates existing tokens while new key signs new ones; overlap window = max token TTL)
- mTLS certificates: Istio auto-rotation (1-hour TTL)
- Kafka client certificates: cert-manager with auto-renewal at 80% lifetime

### 12.3 Penetration Testing Requirements

Before each major migration phase cutover:
1. External pentest of new service endpoints
2. Internal lateral movement test (assume Quote Service is compromised, attempt to reach Order DB)
3. Settlement adapter integrity test (attempt file injection via SFTP)
4. GDPR data exfiltration test (verify EU data cannot be read from US-East cluster)

---

## 13. Implementation Sequencing — Security-Ordered Phases

Security controls must be established before service extraction, not after.

### Phase 0: Security Foundation (Weeks 1–4)
- Deploy Istio with strict mTLS (cluster-wide default deny)
- Deploy Keycloak in HA mode
- Configure etcd encryption + External Secrets Operator + Vault
- Establish audit log pipeline (Kafka audit topic → Elasticsearch)
- Configure Falco runtime security
- Apply Pod Security Admission (restricted profile) to all namespaces
- **Deliverable**: Security foundation verified; penetration test of empty-service mesh

### Phase 1: Extract Quote Service (Weeks 5–8)
- Lowest risk (no PII, read-only)
- Establishes deployment, mTLS, JWT validation patterns
- Publisher signing for market quotes implemented
- **Security gate**: Confirm JWT audience restriction, mTLS enforcement, producer ACLs

### Phase 2: Extract Account Service (Weeks 9–14)
- Highest PII risk — requires most care
- GDPR residency routing implemented and tested
- Crypto-shredding for erasure implemented
- **Security gate**: Data residency test (EU user data verified to stay in EU), erasure test

### Phase 3: Extract Order Service + Portfolio Service (Weeks 15–22)
- Order HMAC signing, idempotency keys, event sourcing implemented
- Portfolio service data minimization verified
- **Security gate**: Order integrity test, lateral movement test

### Phase 4: Settlement Adapter (Weeks 23–28)
- Most isolated service — separate namespace, restrictive NetworkPolicy
- File signing, SFTP key pinning, reconciliation job implemented
- **Security gate**: File tampering test, COBOL boundary penetration test

### Phase 5: Monolith Decommission (Weeks 29–34)
- Session bridge removed
- Dual-write consistency verified and disabled
- Final audit of any remaining monolith auth paths
- **Security gate**: Full penetration test, GDPR compliance audit

---

## 14. Risk Register

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| JWT secret leaked in container image | Medium | Critical | External secrets, image scanning |
| EU data written to US cluster during coexistence | Medium | High | Residency routing tests in CI/CD |
| COBOL file intercepted during transfer | Low | Critical | SFTP + GPG + host key pinning |
| Compromised Quote Service escalates to Order Service | Medium | Critical | Istio AuthorizationPolicy, network segmentation |
| Kafka topic ACL misconfiguration exposes PII | Medium | High | ACL automation + weekly audit |
| Stale JWT accepted after account deletion | Low | High | JWT blocklist on logout/delete + short TTL |
| OpenTelemetry traces leak PII | High | Medium | Attribute filtering enforced in collector |
| etcd backup contains unencrypted secrets | Medium | Critical | KMS encryption, backup encryption |
| Settlement reconciliation bypass | Low | Critical | Dual-confirmation requirement for settlement commit |

---

## Self-Assessment

### Blind Spots

1. **Application-layer business logic vulnerabilities**: This plan focused heavily on infrastructure and transport security (mTLS, AuthorizationPolicy, encryption). It did not deeply analyze the DayTrader application code itself for injection vulnerabilities (SQL injection, business logic bypasses in EJB methods), which are equally important attack vectors. A code security review of the legacy EJBs being migrated is essential before wrapping them in microservices.

2. **Operational security and human factors**: The plan specifies controls but underweights the risk from authorized humans — developers with excessive permissions, SREs sharing credentials, or operators who disable controls under incident pressure. A mature security program requires security training, separation of duties reviews, and periodic access recertification that this plan only touches on briefly.

3. **Cost and operational complexity of security controls**: Every recommended control (Vault, SPIRE, Falco, OPA, Keycloak HA, per-field encryption) adds operational overhead. The plan may have proposed a defense-in-depth stack that exceeds the team's operational capacity to manage. Security controls that are too complex to operate correctly often get disabled or misconfigured, which is worse than not having them.

### Low Confidence Areas

1. **COBOL settlement system capabilities**: The plan assumes the COBOL system can support SFTP and GPG-based file verification. Legacy mainframe COBOL systems often have severe constraints on cryptographic capabilities and network protocols. If the COBOL system cannot support SFTP or GPG verification, the recommended controls collapse and a more complex DMZ relay architecture is needed. This needs investigation.

2. **Kafka crypto-shredding operational behavior**: Crypto-shredding (encrypt PII with user-specific key, delete key for erasure) is theoretically sound but operationally tricky. Key management at per-user granularity at scale is complex, and Kafka compaction behavior after tombstone publishing has edge cases. The GDPR compliance of this approach should be validated with legal counsel.

3. **Istio performance impact under <100ms latency constraint**: mTLS adds handshake latency. For the real-time quote streaming path with a <100ms latency budget across regional data centers, Istio sidecar overhead may be significant. The plan assumes this is acceptable; benchmarking is needed.

### Suggestions for Other Perspectives

1. **Performance perspective** should examine: whether mTLS and JWT validation overhead is compatible with <100ms quote latency; Kafka producer signing CPU cost at high quote throughput; and whether per-field encryption in Kafka adds unacceptable serialization overhead.

2. **Maintainability perspective** should examine: the operational burden of Vault + SPIRE + Keycloak + OPA + Falco — whether a simpler security stack (cloud-native IAM, managed Kafka with built-in auth) could provide equivalent security with lower operational cost; and the long-term maintenance of the settlement adapter's cryptographic dependencies.

3. **Architecture/decomposition perspective** should examine: whether the proposed service boundaries correctly align with data ownership (particularly whether Portfolio Service should own any PII or delegate entirely to Account Service), and whether the event sourcing recommendation for Order Service is realistic given the migration timeline.
