# Plan

## DayTrader 7 Monolith-to-Microservices Migration: Security & Compliance Perspective

### 1. Executive Summary

This plan addresses the security and GDPR compliance dimensions of decomposing Apache DayTrader 7 from a Java EE monolith into Kubernetes-hosted microservices. The current monolith has a minimal security posture: HTTP BASIC authentication, plaintext password storage in the database (`AccountProfileDataBean.passwd` column), session-based identity propagation via `HttpSession.getAttribute("uidBean")`, no audit logging, no encryption at rest, and hardcoded database credentials in `server.xml`. The migration to microservices dramatically expands the attack surface but also provides the opportunity to implement proper security controls from the ground up.

---

### 2. Current Security Posture Assessment

#### 2.1 Authentication Mechanisms (As Found in Codebase)

| Mechanism | Location | Vulnerability |
|-----------|----------|---------------|
| HTTP BASIC auth | `web.xml` line 304: `<auth-method>BASIC</auth-method>` | Credentials sent base64-encoded (not encrypted) per request |
| Application-level login | `TradeSLSBBean.login()` -- calls `AccountDataBean.login(password)` which does `profile.getPassword().equals(password)` | Plaintext password comparison; passwords stored unencrypted in DB |
| Session identity | `TradeAppServlet.performTask()` reads `session.getAttribute("uidBean")` | Session fixation risk; no CSRF protection; no session binding |
| Security roles | `web.xml` defines roles: `testing`, `AllAuthenticated`, `grp1-5`, `webSecOnly` | Overly broad `/*` pattern; role mapping unclear |
| Password in error logs | `AccountDataBean.login()` throws `EJBException` containing password: `"Incorrect password-->" + profile.getPassword()` | Password disclosure in logs |
| Password logged at trace level | `TradeSLSBBean.login()` line 556: `Log.trace("...login(" + userID + "," + password + ") success")` | Credential leakage in trace logs |

#### 2.2 Data Access Patterns

| Entity | Table | PII/Sensitive Fields | Accessed By |
|--------|-------|---------------------|-------------|
| `AccountProfileDataBean` | `accountprofileejb` | `userID`, `passwd` (plaintext!), `fullName`, `address`, `email`, `creditCard` | Account Service, Login, Registration |
| `AccountDataBean` | `accountejb` | `accountID`, `balance`, `openBalance`, linked to profile | Account Service, Order Service, Portfolio |
| `OrderDataBean` | `orderejb` | `orderID`, `orderType`, `price`, `quantity`, linked to account | Order Service, Settlement |
| `HoldingDataBean` | `holdingejb` | `holdingID`, `quantity`, `purchasePrice`, linked to account & quote | Portfolio Service |
| `QuoteDataBean` | `quoteejb` | `symbol`, `price`, `volume` (market data, not PII) | Quote Service (public) |

#### 2.3 Infrastructure Security

- **Database credentials**: Hardcoded in `server.xml` as `password="db_password" user="db_username"` with `authData` elements
- **JMS**: No authentication on queue/topic connections (`authenticationType=APPLICATION` but no credentials configured)
- **No TLS configured**: `httpPort="9082"` is plaintext; `httpsPort="9443"` endpoint exists but no keystore configured
- **Single shared DataSource**: All entities share `jdbc/TradeDataSource` -- no data isolation

---

### 3. Proposed Microservice Decomposition (Security View)

#### 3.1 Service Boundaries and Data Classification

| Service | Data Classification | Contains EU PII | GDPR Scope |
|---------|-------------------|-----------------|------------|
| **Account Service** | CONFIDENTIAL -- user profiles, credentials, credit cards | YES | Primary data controller |
| **Portfolio Service** | CONFIDENTIAL -- holdings linked to user accounts | YES (via account reference) | Data processor |
| **Order Service** | CONFIDENTIAL -- trading orders linked to accounts | YES (via account reference) | Data processor |
| **Quote Service** | PUBLIC -- stock market data, no PII | NO | Out of scope |
| **Market Summary Service** | PUBLIC -- aggregated market data | NO | Out of scope |
| **Settlement Adapter** | CONFIDENTIAL -- batch settlement files with account/order data | YES (contains account IDs) | Data processor |
| **API Gateway** | TRANSIT -- routes requests, holds no data | NO (stateless) | N/A |

#### 3.2 Data Ownership Matrix for GDPR

```
User Data Element         Owning Service      Also Present In        Erasure Required
-----------------------   -----------------   --------------------   ----------------
userID                    Account Service     All services (as ref)  Yes - cascade
password (hashed)         Account Service     None                   Yes
fullName, address, email  Account Service     None                   Yes
creditCard                Account Service     None                   Yes
accountID, balance        Account Service     Order, Portfolio       Yes - cascade
orders (history)          Order Service       Settlement Adapter     Yes*
holdings                  Portfolio Service    None                   Yes
quotes                    Quote Service       None                   No (not PII)

* Settlement files may be subject to regulatory retention requirements (see 5.4)
```

---

### 4. Authentication and Authorization Architecture

#### 4.1 Replace BASIC Auth with OAuth2/OIDC

The current BASIC auth mechanism must be replaced entirely:

**Phase 1 -- Identity Provider Setup:**
- Deploy Keycloak (or equivalent OIDC provider) as the Identity Service within the Kubernetes cluster
- Migrate user credentials from `accountprofileejb.PASSWD` (plaintext) to Keycloak with bcrypt hashing
- Issue JWT access tokens with claims: `sub` (userID), `region` (US-East/EU-West/APAC), `roles`

**Phase 2 -- API Gateway as Security Enforcement Point:**
- Deploy an API Gateway (e.g., Kong, Ambassador, or Istio Ingress Gateway) that validates JWT tokens on every request
- The gateway terminates TLS externally and enforces authentication before routing
- Map current security roles (`grp1-5`, `AllAuthenticated`) to OIDC scopes/roles

**Phase 3 -- JWT Propagation Between Services:**
```
Client --> [TLS] --> API Gateway (validate JWT) --> [mTLS] --> Account Service
                                                --> [mTLS] --> Order Service
                                                --> [mTLS] --> Quote Service
```

- JWT tokens propagated in `Authorization: Bearer <token>` header for all inter-service calls
- Services extract `userID` from JWT `sub` claim instead of `session.getAttribute("uidBean")`
- Quote Service can accept unauthenticated requests (public market data) or require minimal auth

#### 4.2 Service-to-Service Authentication (mTLS via Istio)

- **Istio PeerAuthentication** policy: `STRICT` mTLS for all service-to-service communication
- Each service gets a unique SPIFFE identity: `spiffe://daytrader.io/ns/trading/sa/<service-name>`
- **AuthorizationPolicy** rules to restrict which services can call which:

```yaml
# Example: Only Order Service can call Settlement Adapter
apiVersion: security.istio.io/v1
kind: AuthorizationPolicy
metadata:
  name: settlement-adapter-access
spec:
  selector:
    matchLabels:
      app: settlement-adapter
  rules:
  - from:
    - source:
        principals: ["cluster.local/ns/trading/sa/order-service"]
    to:
    - operation:
        methods: ["POST"]
        paths: ["/api/v1/settlements"]
```

- **Deny-by-default**: No service can communicate with another unless explicitly permitted
- Order Service --> Quote Service (read quotes for pricing)
- Order Service --> Account Service (debit/credit balances)
- Order Service --> Portfolio Service (create/remove holdings)
- Order Service --> Settlement Adapter (end-of-day batch)
- Portfolio Service --> Quote Service (get current prices for portfolio valuation)
- Settlement Adapter --> Order Service (mark orders as settled)

#### 4.3 Current Vulnerability Remediation

| Current Issue | Remediation | Migration Phase |
|---------------|-------------|-----------------|
| Plaintext passwords in DB | Bcrypt hashing via Keycloak; drop `PASSWD` column from Account Service DB | Phase 1 |
| Password in error messages (`AccountDataBean.login()` line 247) | Remove; authentication handled by Keycloak | Phase 1 |
| Password in trace logs (`TradeSLSBBean.login()` line 556) | Remove; no passwords flow through services | Phase 1 |
| Session fixation (`TradeAppServlet`) | Stateless JWT tokens; no server-side sessions | Phase 2 |
| No CSRF protection | API Gateway adds CSRF tokens for browser clients; API clients use Bearer tokens | Phase 2 |
| Hardcoded DB credentials (`server.xml`) | Kubernetes Secrets + HashiCorp Vault (see Section 8) | Phase 1 |

---

### 5. GDPR Compliance Architecture

#### 5.1 Data Residency Enforcement

**Requirement**: EU user data must reside in EU data centers.

**Implementation -- Region-Aware Routing:**

1. **User Region Attribute**: During registration, determine user region from regulatory context (not geolocation). Store `region` claim in the OIDC token.

2. **Regional Database Instances**:
   - Account Service: 3 regional PostgreSQL instances (US-East, EU-West, APAC)
   - Order Service: 3 regional instances
   - Portfolio Service: 3 regional instances
   - Quote Service: 1 global instance (no PII, replicated to all regions for low latency)

3. **Routing Enforcement Layer**:
   - API Gateway extracts `region` from JWT and routes to the correct regional cluster
   - Istio `VirtualService` rules direct traffic based on header `X-User-Region`
   - **Hard enforcement**: Regional database credentials are only available in the corresponding regional cluster -- even if routing fails, an EU user request sent to US-East cannot access the EU database

4. **Cross-Region Prevention**:
   - Network policies (`NetworkPolicy` in Kubernetes) prevent EU database pods from being accessible outside EU-West cluster
   - Database-level: PostgreSQL `pg_hba.conf` restricts connections to IP ranges within the regional VPC
   - No cross-region database replication for PII-containing services

5. **Quote Service Exception**: Market data (QuoteDataBean) contains no PII and can be replicated globally via Kafka for the <100ms latency requirement.

#### 5.2 Right to Erasure Implementation

**Challenge**: User data is now distributed across Account Service, Order Service, Portfolio Service, and potentially persisted in Settlement Adapter batch files.

**Architecture -- Choreographed Erasure via Event Sourcing:**

```
1. User requests erasure via Account Service API
2. Account Service publishes "UserErasureRequested" event to Kafka topic
3. Each service with user data subscribes:
   - Account Service: Delete profile, account, credentials from Keycloak
   - Order Service: Delete or anonymize all orders for userID
   - Portfolio Service: Delete all holdings for userID
   - Settlement Adapter: Flag pending settlement records (see 5.4)
4. Each service publishes "UserErasureCompleted" event
5. Account Service aggregates confirmations
6. Audit log records erasure request and completion (retained for compliance)
```

**Erasure Registry Service** (new microservice):
- Tracks all erasure requests with status per downstream service
- Provides admin dashboard for DPO (Data Protection Officer)
- Retains proof of erasure (metadata only, no PII) for regulatory audits
- Implements retry logic for failed erasures with dead-letter queue

**Data Discovery**:
- Every service must register its PII data catalog with the Erasure Registry
- Schema: `{service, table, userID_column, pii_columns[], retention_policy}`
- Automated weekly scan validates no orphaned PII exists

#### 5.3 Data Minimization

- Order Service: After settlement, anonymize `ACCOUNT_ACCOUNTID` foreign key -- replace with hash
- Quote Service: Already contains no PII -- no changes needed
- Logs: Structured logging with PII redaction filters; `userID` logged as `uid:***` in production; full IDs only in secure audit log

#### 5.4 Regulatory Retention vs. Right to Erasure Conflict

Trading records may be subject to financial regulatory retention requirements (e.g., MiFID II requires 5-year retention of transaction records). Resolution:

- **Anonymization over deletion** for Order Service records within retention period: Replace `userID` with irreversible hash, remove direct account linkage
- **Settlement files**: Once processed, encrypt with a per-user key; upon erasure request, destroy the key (crypto-shredding)
- **Audit log**: Erasure request itself is retained (without PII) to prove compliance

---

### 6. Attack Surface Analysis: Monolith vs. Microservices

#### 6.1 New Attack Vectors Introduced by Microservices

| Attack Vector | Monolith Exposure | Microservice Exposure | Mitigation |
|---------------|-------------------|----------------------|------------|
| Network interception | Single process, no network calls | N service-to-service network calls | Istio mTLS (STRICT mode) |
| API endpoint proliferation | 1 servlet (`/app`) | N REST APIs across services | API Gateway with rate limiting, WAF |
| Container escape | N/A (bare metal/VM) | Container runtime vulnerabilities | Pod security standards (restricted), read-only root filesystem, non-root containers |
| Supply chain attacks | 1 EAR deployment | N container images | Image signing (cosign/Notary), vulnerability scanning in CI/CD, base image pinning |
| Secret sprawl | 1 `server.xml` with credentials | N services, each needing DB creds, API keys, TLS certs | HashiCorp Vault with Kubernetes auth (see Section 8) |
| Service impersonation | N/A (in-process calls) | Rogue service could call other services | Istio AuthorizationPolicy (deny-by-default), SPIFFE identities |
| Data exfiltration via sidecar | N/A | Compromised Envoy sidecar could intercept traffic | Istio security updates, sidecar injection policy, read-only sidecar filesystem |
| DNS poisoning | N/A (no service discovery) | Kubernetes DNS manipulation | CoreDNS security, Istio service entries for external services only |

#### 6.2 Attack Surface Reduction Opportunities

- **Quote Service**: Can be exposed publicly with read-only access, reducing auth overhead for the highest-traffic service
- **Settlement Adapter**: No external-facing API -- only internal event-driven communication; can run in an isolated namespace with strict network policies
- **Per-service database**: Compromising one service's database no longer exposes all entities (current monolith shares a single Derby instance for all tables)
- **Principle of least privilege**: Order Service cannot query account profiles; Account Service cannot directly modify orders

---

### 7. COBOL Settlement Adapter Security

#### 7.1 Current Risk Profile

The COBOL settlement system communicates via fixed-width file exchange on a batch schedule. This introduces:
- **Unencrypted files** potentially sitting on shared filesystem
- **No authentication** of file origin -- any process could drop a file
- **No integrity verification** -- files could be tampered with
- **PII in plaintext** -- account IDs, order amounts in settlement files

#### 7.2 Secure Adapter Design

```
Order Service --> [Kafka topic: settlements] --> Settlement Adapter Service
    |
    v
1. Generate fixed-width file from Kafka events
2. Encrypt file with AES-256-GCM using key from Vault
3. Generate HMAC-SHA256 signature of encrypted file
4. Write encrypted file + signature to SFTP staging directory
5. COBOL system retrieves via SFTP (key-based auth, no password)
6. COBOL system decrypts using shared key (rotated quarterly)
7. COBOL system processes and returns result file (also encrypted + signed)
8. Settlement Adapter validates signature, decrypts, processes results
9. Original files deleted after confirmed processing (crypto-shredded if user erasure pending)
```

**Controls**:
- **Encryption at rest**: AES-256-GCM for all settlement files; keys managed by Vault
- **Encryption in transit**: SFTP with Ed25519 host keys; TLS 1.3 for all adapter-to-Kafka communication
- **Integrity**: HMAC-SHA256 signature file accompanies every data file
- **Access control**: Settlement Adapter runs as dedicated Kubernetes ServiceAccount with RBAC restricting Vault access to settlement encryption keys only
- **File lifecycle**: Automated cleanup job deletes processed files after 24 hours; monitoring alerts on files older than 48 hours
- **Audit trail**: Every file exchange logged with timestamp, file hash, record count, and processing status

---

### 8. Secret Management

#### 8.1 Current State

The monolith stores all secrets in `server.xml`:
```xml
<authData id="TradeDataSourceAuthData" password="db_password" user="db_username"/>
<authData id="TradeAdminAuthData" password="db_password" user="db_username"/>
<properties.derby.embedded ... password="db_password" user="db_username"/>
```

These are plaintext, committed to source control, and shared across all components.

#### 8.2 Target Architecture: HashiCorp Vault + Kubernetes

**Vault Configuration**:
- Vault deployed in HA mode within the Kubernetes cluster (dedicated namespace `vault-system`)
- Kubernetes authentication method: each service's ServiceAccount authenticates to Vault
- **Dynamic secrets** for databases: Vault generates short-lived PostgreSQL credentials per service

**Secret Categories and Policies**:

| Secret Type | Vault Path | Authorized Services | Rotation |
|-------------|-----------|-------------------|----------|
| Account DB credentials | `database/creds/account-service` | Account Service only | Dynamic (1-hour TTL) |
| Order DB credentials | `database/creds/order-service` | Order Service only | Dynamic (1-hour TTL) |
| Portfolio DB credentials | `database/creds/portfolio-service` | Portfolio Service only | Dynamic (1-hour TTL) |
| Quote DB credentials | `database/creds/quote-service` | Quote Service only | Dynamic (1-hour TTL) |
| OIDC client secrets | `secret/data/oidc/<service>` | Each service, own secret | 90 days |
| Settlement encryption key | `transit/keys/settlement` | Settlement Adapter only | Quarterly |
| Kafka SASL credentials | `secret/data/kafka/<service>` | Each service | 30 days |
| TLS certificates | Managed by Istio/cert-manager | Automatic | Auto-renewed |

**Injection Method**: Vault Agent Sidecar injector -- secrets mounted as files in `emptyDir` volumes, never in environment variables (prevents exposure via `/proc`).

---

### 9. Audit Logging and Non-Repudiation

#### 9.1 Current State

The monolith uses `com.ibm.websphere.samples.daytrader.util.Log` -- a simple console logger with no structured output, no audit trail, and no tamper protection. Trading operations (buy/sell) are logged only at trace level.

#### 9.2 Target Audit Architecture

**Immutable Audit Log Service**:
- Dedicated microservice backed by append-only storage (e.g., Amazon QLDB or PostgreSQL with `ALTER TABLE ... SET (autovacuum_enabled = false)` and write-only role)
- Every trading operation produces an audit event:

```json
{
  "eventId": "uuid-v4",
  "timestamp": "2026-03-23T03:21:45.123Z",
  "service": "order-service",
  "action": "ORDER_PLACED",
  "userId": "uid:1001",
  "region": "EU-West",
  "details": {
    "orderId": 50423,
    "orderType": "buy",
    "symbol": "s:102",
    "quantity": 100,
    "price": "142.50"
  },
  "traceId": "otel-trace-id",
  "sourceIp": "10.0.2.15",
  "jwtFingerprint": "sha256:abc123..."
}
```

**Non-Repudiation Controls**:
- Each audit event includes the SHA-256 fingerprint of the JWT used, binding the action to an authenticated identity
- OpenTelemetry trace ID links the audit event to the full distributed trace
- Audit events are signed with the service's private key (from Vault) before publishing
- Kafka topic `audit-events` with infinite retention; consumers write to immutable store
- Hash chain: Each audit record includes hash of previous record, enabling tamper detection

**Regulatory Compliance**:
- All buy/sell/cancel operations audited (maps to `TradeSLSBBean.buy()`, `.sell()`, `.cancelOrder()`)
- Account modifications audited (maps to `TradeSLSBBean.updateAccountProfile()`, `.register()`)
- Login/logout events audited (maps to `TradeSLSBBean.login()`, `.logout()`)
- Erasure requests audited with proof of completion
- Retention: 7 years for trading audit records (configurable per regulatory jurisdiction)

---

### 10. Distributed Tracing and Security Monitoring

#### 10.1 OpenTelemetry Integration

- All services instrumented with OpenTelemetry Java agent
- Istio Envoy proxies automatically generate span data for service-to-service calls
- **Security-relevant spans**: Authentication failures, authorization denials, rate limit hits
- Trace context propagated via W3C `traceparent` header through all services

#### 10.2 Security Monitoring and Alerting

| Signal | Detection Method | Alert |
|--------|-----------------|-------|
| Brute-force login | >5 failed logins per userID per minute (Keycloak event) | Block IP, notify SOC |
| Unusual trading volume | Order Service metrics; >10x normal order rate per user | Flag for review |
| Cross-region data access attempt | API Gateway log: user region vs. target cluster mismatch | Block + alert |
| mTLS failure | Istio telemetry: connection_security_policy != "mutual_tls" | Alert, investigate |
| Settlement file tampering | HMAC validation failure in Settlement Adapter | Block processing, alert |
| Secret access anomaly | Vault audit log: unexpected secret path access | Alert SOC |
| Container privilege escalation | Falco runtime detection | Kill pod, alert |

---

### 11. Implementation Sequencing (Security Milestones)

#### Phase 0: Security Foundation (Weeks 1-4)
- [ ] Deploy HashiCorp Vault in Kubernetes
- [ ] Deploy Keycloak with user migration pipeline (bcrypt hash all plaintext passwords)
- [ ] Enable Istio with `PERMISSIVE` mTLS (allows both plain and mTLS during transition)
- [ ] Set up centralized audit logging infrastructure (Kafka topic + immutable store)
- [ ] Establish container image scanning in CI/CD pipeline

#### Phase 1: Extract Quote Service -- Security Validation (Weeks 5-8)
- [ ] Quote Service deployed with Vault-managed database credentials
- [ ] Quote Service has no access to PII databases (verified by network policy)
- [ ] Istio AuthorizationPolicy allows monolith --> Quote Service communication
- [ ] Penetration test: Verify Quote Service cannot access account/order data
- [ ] Market data streaming via Kafka with TLS; no PII in quote events

#### Phase 2: Extract Account Service -- GDPR Critical Path (Weeks 9-14)
- [ ] Account Service owns all PII; regional database deployment (EU-West, US-East, APAC)
- [ ] Keycloak integration: all authentication routed through OIDC
- [ ] API Gateway deployed; JWT validation on all requests
- [ ] Right to erasure API endpoint implemented with Erasure Registry
- [ ] Data residency enforcement: network policies prevent cross-region DB access
- [ ] Remove plaintext password storage from legacy database
- [ ] Security audit: GDPR Article 25 (Data Protection by Design) compliance check

#### Phase 3: Extract Order Service (Weeks 15-20)
- [ ] Order Service with dedicated regional database
- [ ] Audit logging for all buy/sell/cancel operations
- [ ] Settlement Adapter deployed with encrypted file exchange
- [ ] Istio mTLS switched to `STRICT` mode (all plaintext connections rejected)
- [ ] Order Service --> Account Service calls use JWT propagation
- [ ] Erasure handler: Order anonymization pipeline tested

#### Phase 4: Extract Portfolio Service (Weeks 21-24)
- [ ] Portfolio Service with dedicated regional database
- [ ] Erasure handler: Holdings deletion on user erasure event
- [ ] Full distributed tracing operational across all services
- [ ] Penetration test: Full microservices architecture

#### Phase 5: Monolith Decommission & Hardening (Weeks 25-28)
- [ ] Remove monolith; all traffic through API Gateway
- [ ] Network policy audit: verify deny-by-default across all namespaces
- [ ] Secret rotation procedures tested and documented
- [ ] GDPR erasure end-to-end test with DPO sign-off
- [ ] Comprehensive security assessment (OWASP API Security Top 10)
- [ ] Disaster recovery test: regional failover without cross-region PII leakage

---

### 12. Risk Register (Security-Specific)

| Risk | Likelihood | Impact | Mitigation |
|------|-----------|--------|------------|
| Plaintext passwords exposed during migration | HIGH (exist in current DB) | CRITICAL | Priority 0: Hash all passwords before any service extraction; truncate plaintext column |
| JWT token theft enables cross-service access | MEDIUM | HIGH | Short-lived tokens (15 min), refresh token rotation, token binding to client certificate |
| GDPR erasure misses a service | MEDIUM | HIGH | Erasure Registry with service catalog; automated PII scan; DPO audit trail |
| Settlement file decryption key compromise | LOW | HIGH | Vault-managed keys with quarterly rotation; crypto-shredding on erasure |
| Istio control plane compromise | LOW | CRITICAL | Istio hardening guide; separate control plane namespace; RBAC for Istio CRDs |
| Cross-region data leakage during migration | MEDIUM | CRITICAL | Strangler fig with explicit region tagging; no cross-region database links; network policy enforcement from day 1 |
| Log aggregation exposes PII | HIGH | MEDIUM | PII redaction filters in logging pipeline; separate audit log for sensitive data with encryption |

---

### 13. Compliance Checklist Summary

| GDPR Article | Requirement | Implementation |
|--------------|-------------|----------------|
| Art. 5(1)(f) | Integrity and confidentiality | mTLS, encryption at rest (AES-256), Vault secret management |
| Art. 17 | Right to erasure | Erasure Registry Service with choreographed deletion across all services |
| Art. 25 | Data protection by design | Regional databases, per-service data isolation, PII minimization |
| Art. 30 | Records of processing | Audit Log Service with immutable storage |
| Art. 32 | Security of processing | mTLS, JWT auth, network policies, container hardening, WAF |
| Art. 33 | Breach notification | Security monitoring (Section 10.2), incident response runbook |
| Art. 44-49 | Cross-border transfers | Regional database enforcement, no cross-region PII replication |

---

### 14. Summary of Key Security Decisions

1. **Authentication**: Replace BASIC auth + plaintext passwords with Keycloak OIDC + bcrypt; JWT propagation between services
2. **Service-to-service security**: Istio STRICT mTLS with deny-by-default AuthorizationPolicy
3. **GDPR data residency**: Regional database instances per PII-containing service; network-level enforcement preventing cross-region access
4. **Right to erasure**: Event-driven choreography via Kafka; Erasure Registry Service tracks completion across all services; crypto-shredding for settlement files
5. **Secret management**: HashiCorp Vault with dynamic database credentials; no secrets in environment variables or source control
6. **Audit trail**: Immutable audit log with hash chain; OpenTelemetry distributed tracing; non-repudiation via JWT fingerprint + service signature
7. **COBOL adapter**: Encrypted file exchange (AES-256-GCM) with HMAC integrity; SFTP transport; Vault-managed keys
8. **Attack surface**: Mitigated through API Gateway (single entry point), network policies (lateral movement prevention), container hardening (non-root, read-only FS), and image scanning
