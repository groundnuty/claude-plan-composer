# Plan

## DayTrader 7 Monolith-to-Microservices Migration: Security & Compliance Perspective

### Executive Summary

This plan addresses the security and compliance dimensions of decomposing DayTrader 7 into microservices. The current monolith has a rudimentary security posture—plaintext passwords in the database, HTTP BASIC authentication, hardcoded database credentials in `server.xml`, no audit logging, and no encryption at rest. The migration to microservices dramatically expands the attack surface but also provides the opportunity to implement defense-in-depth, GDPR compliance, and regulatory-grade audit controls that the monolith lacks entirely.

---

## 1. Current Security Posture Assessment

### 1.1 Authentication Mechanisms (As Found in Codebase)

**HTTP BASIC Authentication** (`web.xml`, line 304):
```xml
<login-config>
    <auth-method>BASIC</auth-method>
</login-config>
```
The monolith uses HTTP BASIC auth with security roles (`grp1`-`grp5`, `AllAuthenticated`, `webSecOnly`, `testing`). All URLs (`/*`) are protected by a blanket security constraint.

**Application-Level Login** (`TradeDirect.java`, lines 1405-1455, `TradeServletAction.java`, lines 309-349):
- The `login()` method performs a raw SQL lookup against `accountprofileejb`, retrieves the `passwd` column as plaintext, and compares with `String.equals()`.
- Passwords are **stored in plaintext** in the database (`AccountProfileDataBean.java`, line 45: `private String passwd`).
- The `AccountDataBean.login()` method (line 243-253) also does plaintext password comparison and **logs the actual password in error messages**.
- On successful login, only `userID` is stored in the HTTP session (`session.setAttribute("uidBean", userID)`).

**Critical Finding**: No password hashing, no salting, no rate limiting on login attempts, no CSRF protection, and passwords are logged in exception messages.

### 1.2 Authorization Model

- **EJB-level**: `ejb-jar.xml` defines method-level permissions for `DirectSLSBBean` and `TradeSLSBBean` — all methods (buy, sell, login, register, etc.) are authorized for `grp1`-`grp5`. This is effectively a flat authorization model with no differentiation between operations.
- **Web-level**: `web.xml` has overlapping security constraints but all map to the same broad group of roles. No fine-grained access control distinguishes between viewing quotes (public data) and executing trades (sensitive operations).
- **No RBAC**: There is no distinction between admin operations (e.g., `resetTrade`, `createQuote`) and user operations (buy, sell, getHoldings).

### 1.3 Data Access Patterns

The monolith uses a **single shared database** (`jdbc/TradeDataSource`) with the following entity tables:
- `accountejb` — accountID, loginCount, logoutCount, lastLogin, balance, openBalance, profile_userid
- `accountprofileejb` — userID, passwd (plaintext), fullName, address, email, creditCard
- `holdingejb` — holdingID, quantity, purchasePrice, purchaseDate, account_accountid, quote_symbol
- `orderejb` — orderID, orderType, orderStatus, openDate, completionDate, quantity, price, orderFee, account_accountid
- `quoteejb` — symbol, companyName, volume, price, open, low, high, change

**PII/Sensitive Data Mapping**:
| Field | Table | GDPR Relevance | Sensitivity |
|-------|-------|----------------|-------------|
| passwd | accountprofileejb | High — credential | Critical (plaintext!) |
| fullName | accountprofileejb | High — personal data | PII |
| address | accountprofileejb | High — personal data | PII |
| email | accountprofileejb | High — personal data | PII |
| creditCard | accountprofileejb | High — financial | PCI-DSS scope |
| balance/openBalance | accountejb | Medium — financial | Sensitive |
| Trading history | orderejb | High — behavioral data | PII under GDPR |

### 1.4 Credential Management (Current State)

`server.xml` (lines 34-35) contains **hardcoded database credentials**:
```xml
<authData id="TradeDataSourceAuthData" password="db_password" user="db_username"/>
```
The Derby embedded database properties also contain plaintext credentials (line 39). JMS connection factories use `APPLICATION`-level authentication with no explicit credential management.

### 1.5 Communication Security

- HTTP endpoint configured for port 9082 (HTTP) and 9443 (HTTPS), but **no TLS certificate configuration** is present in `server.xml`.
- IIOP endpoint is configured (port 2809/2810) for remote EJB access — **an additional attack surface**.
- WebSocket endpoint (`/marketsummary`) has **no authentication** — it's a `@ServerEndpoint` with no configurator for auth token validation.
- JMS messaging (`TradeBrokerQueue`, `TradeStreamerTopic`) operates without message-level security.

---

## 2. Proposed Microservice Decomposition (Security View)

### 2.1 Service Boundaries and Data Classification

| Service | Data Handled | GDPR Scope | Trust Level |
|---------|-------------|------------|-------------|
| **Account Service** | Accounts, profiles, credentials | **Primary** — all EU user PII | High (identity owner) |
| **Quote Service** | Stock quotes, market data | None — no PII | Low (public data) |
| **Order Service** | Buy/sell orders, trade history | **Secondary** — links to accounts | High (financial) |
| **Portfolio Service** | Holdings | **Secondary** — links to accounts | Medium |
| **Market Summary Service** | Aggregated market data | None | Low |
| **Settlement Adapter** | End-of-day trade files | **Secondary** — contains account refs | High (legacy bridge) |
| **API Gateway** | Auth tokens, routing | Transient only | Critical (perimeter) |
| **Identity Service** | OAuth2/OIDC tokens, user registry | **Primary** — authentication data | Critical |

### 2.2 Data Residency Architecture for GDPR

```
┌─────────────────────────────────────────────────────────────┐
│                    GLOBAL CONTROL PLANE                       │
│  ┌──────────────┐  ┌──────────────┐  ┌───────────────────┐  │
│  │ Quote Service│  │Market Summary│  │ Routing/Discovery │  │
│  │  (replicated)│  │  (replicated)│  │                   │  │
│  └──────────────┘  └──────────────┘  └───────────────────┘  │
└─────────────────────────────────────────────────────────────┘

┌─── EU-West ───────────┐  ┌─── US-East ───────────┐  ┌─── APAC ──────────────┐
│ Account Svc (EU users)│  │ Account Svc (US users)│  │ Account Svc (AP users)│
│ Order Svc (EU orders) │  │ Order Svc (US orders) │  │ Order Svc (AP orders) │
│ Portfolio (EU)        │  │ Portfolio (US)         │  │ Portfolio (AP)         │
│ ┌──────────────────┐  │  │ ┌──────────────────┐  │  │ ┌──────────────────┐  │
│ │ EU Database      │  │  │ │ US Database      │  │  │ │ AP Database      │  │
│ │ (EU PII stays    │  │  │ │ (US PII only)    │  │  │ │ (AP PII only)    │  │
│ │  here ONLY)      │  │  │ │                  │  │  │ │                  │  │
│ └──────────────────┘  │  └──────────────────┘  │  │ └──────────────────┘  │
└───────────────────────┘  └───────────────────────┘  └───────────────────────┘
```

**Data Residency Enforcement Mechanisms**:

1. **User Region Assignment**: At registration time, the Account Service assigns a `region` field based on the user's declared country of residence. This determines the primary data region.

2. **Regional Database Sharding**: Each region operates its own database instances. The Account Service in EU-West holds the authoritative copy of EU user data. Cross-region queries are prohibited at the network level via Kubernetes NetworkPolicy and Istio authorization policies.

3. **Istio-Enforced Data Boundaries**: Configure Istio `AuthorizationPolicy` to prevent EU Account Service pods from communicating with non-EU database endpoints:
   ```yaml
   apiVersion: security.istio.io/v1
   kind: AuthorizationPolicy
   metadata:
     name: eu-data-boundary
     namespace: daytrader-eu
   spec:
     selector:
       matchLabels:
         app: account-service
         region: eu-west
     rules:
     - to:
       - operation:
           hosts: ["account-db-eu.daytrader-eu.svc.cluster.local"]
   ```

4. **Quote Service is Global**: Stock quote data contains no PII and is replicated across all regions without restriction. This aligns with the <100ms latency requirement.

5. **Cross-Region Order Routing**: When a US user buys stock, the order is processed in US-East. The order record stays in the US database. Only anonymized/pseudonymized aggregate data (volume, price) flows to the global Quote Service.

---

## 3. GDPR Right to Erasure Implementation

### 3.1 Data Inventory Per Service

When a user exercises their right to erasure (Article 17), data must be located and deleted across:

| Service | Data to Delete | Retention Exception |
|---------|---------------|---------------------|
| Account Service | `accountprofileejb` (all fields), `accountejb` | None — full deletion |
| Order Service | `orderejb` records for user | **Financial regulations** may require 5-7 year retention of trade records — anonymize instead of delete |
| Portfolio Service | `holdingejb` records for user | None — delete |
| Settlement Adapter | Any pending settlement files referencing user | Anonymize completed settlements |
| Audit Log Service | Audit entries for user actions | **Regulatory retention** — anonymize, do not delete |
| Kafka/Event Store | Events containing userID | Tombstone events or crypto-shredding |

### 3.2 Erasure Orchestration Pattern

```
User Request → API Gateway → Account Service (Data Controller)
                                    │
                    ┌───────────────┼───────────────┐
                    ▼               ▼               ▼
              Order Service   Portfolio Svc    Settlement Adapter
              (anonymize)     (delete)         (anonymize pending)
                    │               │               │
                    ▼               ▼               ▼
              Confirm to Account Service (saga completion)
                    │
                    ▼
              Account Service deletes account + profile
              Publishes "UserErased" event (contains only userID for downstream cleanup)
```

**Implementation Details**:

1. **Erasure Saga Coordinator**: The Account Service acts as the saga coordinator. It sends erasure commands to each service and waits for confirmation before deleting its own records (the profile is the last to go, since it's the identity anchor).

2. **Crypto-Shredding for Event Stores**: All user PII in event streams is encrypted with a per-user key stored in the Account Service. Erasure simply deletes the key, rendering all historical events unreadable without actual deletion (critical for event sourcing integrity).

3. **Anonymization Strategy for Regulated Records**: For trade records that must be retained for regulatory compliance, replace PII fields with:
   - `userID` → `ERASED-{hash}`
   - `account_accountid` → `0`
   - The trade data (symbol, quantity, price, date) is retained for regulatory reporting.

4. **Erasure Audit Trail**: Paradoxically, the erasure itself must be logged (to prove compliance). Store an erasure receipt containing: `erasure_request_id`, `timestamp`, `services_notified`, `services_confirmed`, `completion_timestamp`. No PII in the receipt.

---

## 4. Authentication & Authorization Architecture

### 4.1 Replacing BASIC Auth with OAuth2/OIDC

The current BASIC auth (username:password in every request header) is fundamentally unsuitable for microservices. The target architecture uses:

```
┌──────────┐     ┌────────────┐     ┌──────────────────┐
│  Client  │────▶│ API Gateway│────▶│ Identity Service  │
│ (Browser/│     │ (Kong/     │     │ (Keycloak)        │
│  Mobile) │◀────│  Envoy)    │◀────│                   │
│          │JWT  │            │JWT  │ OAuth2 + OIDC     │
└──────────┘     └────────────┘     └──────────────────┘
                       │ JWT propagation
          ┌────────────┼────────────┐
          ▼            ▼            ▼
    Account Svc   Order Svc   Portfolio Svc
    (validates    (validates   (validates
     JWT claims)   JWT claims)  JWT claims)
```

**Token Design**:
```json
{
  "sub": "uid:0",
  "iss": "https://identity.daytrader.internal",
  "aud": ["account-service", "order-service", "portfolio-service"],
  "exp": 1711234567,
  "iat": 1711230967,
  "scope": "trade:read trade:write account:read account:write",
  "region": "eu-west",
  "roles": ["trader"],
  "account_id": 12345
}
```

**Key Security Properties**:
- Short-lived access tokens (15 min) with refresh tokens (24 hours)
- The `region` claim enables data residency enforcement — services reject requests where `region` doesn't match their deployment region
- The `scope` claim enables fine-grained authorization (separate read vs. write for trading vs. account management)
- Token validation at each service boundary (not just the gateway) — defense in depth

### 4.2 Service-to-Service Authentication (mTLS via Istio)

**Current state**: In the monolith, EJBs call each other in-process. No service-to-service auth exists.

**Target state**: Istio sidecar proxies enforce mTLS for all inter-service communication:

```yaml
apiVersion: security.istio.io/v1
kind: PeerAuthentication
metadata:
  name: default
  namespace: daytrader
spec:
  mtls:
    mode: STRICT
```

**Service Identity**: Each microservice gets a SPIFFE identity (`spiffe://daytrader.cluster.local/ns/daytrader-eu/sa/order-service`) via Istio's Citadel. Authorization policies reference these identities:

```yaml
apiVersion: security.istio.io/v1
kind: AuthorizationPolicy
metadata:
  name: order-service-callers
  namespace: daytrader-eu
spec:
  selector:
    matchLabels:
      app: order-service
  rules:
  - from:
    - source:
        principals:
        - "cluster.local/ns/daytrader-eu/sa/api-gateway"
        - "cluster.local/ns/daytrader-eu/sa/portfolio-service"
    to:
    - operation:
        methods: ["POST", "GET"]
        paths: ["/api/orders/*"]
```

This ensures that only the API Gateway and Portfolio Service can call the Order Service — the Quote Service (which handles only public market data) cannot access order or account data.

### 4.3 Authorization Matrix (Post-Migration)

| Operation | Required Scope | Allowed Callers (mTLS) | Region Constraint |
|-----------|---------------|----------------------|-------------------|
| `GET /quotes/{symbol}` | `quote:read` (or none — public) | Any service, any region | None |
| `POST /orders/buy` | `trade:write` | API Gateway only | User's region |
| `GET /accounts/{id}` | `account:read` | API Gateway, Order Svc | User's region |
| `PUT /accounts/{id}/profile` | `account:write` | API Gateway only | User's region |
| `DELETE /accounts/{id}` (erasure) | `account:admin` | API Gateway only (admin) | User's region |
| `GET /portfolio/{userId}` | `portfolio:read` | API Gateway, Order Svc | User's region |
| `POST /admin/resetTrade` | `admin:write` | API Gateway (admin role) | Any |

---

## 5. Attack Surface Analysis: Monolith vs. Microservices

### 5.1 Attack Surface Comparison

| Attack Vector | Monolith (Current) | Microservices (Target) | Net Change |
|--------------|-------------------|----------------------|------------|
| Network endpoints | 1 (HTTP/HTTPS) + 1 (IIOP) + 1 (WebSocket) | 6+ REST APIs + message brokers | **Increased** |
| Authentication points | 1 (container-managed BASIC) | 1 gateway + per-service JWT validation | **Improved** (defense in depth) |
| Database attack surface | 1 shared DB, all services can access all tables | 4+ databases, each scoped to one service | **Improved** (blast radius reduced) |
| Credential exposure | Plaintext passwords in DB, hardcoded DB creds | Hashed passwords, vault-managed secrets | **Improved** |
| Lateral movement risk | N/A (single process) | High if mTLS not enforced | **Mitigated** by Istio STRICT mTLS |
| Supply chain | 1 deployment artifact | 6+ container images | **Increased** (more dependencies) |
| Secrets sprawl | 1 server.xml with all credentials | Multiple services, each with own secrets | **Mitigated** by centralized vault |
| Insider threat | Full DB access from any code path | Service can only access its own data | **Improved** |

### 5.2 New Threats Introduced by Microservices

1. **Token theft/replay**: JWT tokens in transit between services could be intercepted. **Mitigation**: mTLS encrypts all service-to-service traffic; short token lifetimes limit replay windows.

2. **Confused deputy attacks**: Service A could be tricked into calling Service B with elevated privileges. **Mitigation**: Per-service authorization policies in Istio; each service validates JWT claims independently.

3. **Container escape**: Compromised container could access host or other containers. **Mitigation**: Pod Security Standards (restricted), read-only root filesystem, non-root containers, seccomp profiles.

4. **Image supply chain**: Malicious base images or dependencies. **Mitigation**: Signed images (cosign/Sigstore), vulnerability scanning in CI/CD (Trivy), distroless base images.

5. **Kafka/messaging interception**: Event streams between services contain business data. **Mitigation**: mTLS for Kafka brokers; encrypt PII fields in events with per-user keys (enables crypto-shredding).

---

## 6. COBOL Settlement Adapter Security

### 6.1 Current Risk: File Exchange

The legacy COBOL settlement system communicates via fixed-width file exchange on a batch schedule. This creates several security concerns:

1. **File contents**: Settlement files contain trade data that links to user accounts — includes account IDs, trade amounts, and stock symbols.
2. **Transport**: Batch file transfer (likely FTP/SFTP or shared filesystem) — must verify encryption in transit.
3. **At-rest exposure**: Files sitting on a shared filesystem between batch runs are vulnerable to unauthorized access.

### 6.2 Settlement Adapter Security Architecture

```
┌──────────────────┐     ┌──────────────────────┐     ┌─────────────────┐
│  Order Service   │────▶│  Settlement Adapter   │────▶│ COBOL Settlement│
│  (completed      │ gRPC│  (K8s Pod)            │SFTP │ System          │
│   orders)        │mTLS │                       │     │                 │
└──────────────────┘     │  - Encrypts files     │     │ - Fixed-width   │
                         │  - PGP signs files    │     │   file parser   │
                         │  - SFTP with client   │     │ - Batch schedule│
                         │    cert auth          │     │                 │
                         │  - Audit logs all     │     └─────────────────┘
                         │    file transfers     │
                         │  - Pseudonymizes      │
                         │    account IDs        │
                         └──────────────────────┘
```

**Security Controls**:

1. **Encryption at Rest**: Settlement files are encrypted with AES-256-GCM before writing to the staging filesystem. The encryption key is retrieved from HashiCorp Vault with a short TTL.

2. **Encryption in Transit**: SFTP with mutual certificate authentication (no password-based SFTP). Client certificates are rotated automatically via cert-manager.

3. **PGP Signing**: Each file is PGP-signed by the adapter to provide non-repudiation. The COBOL system verifies the signature before processing.

4. **Pseudonymization**: Account IDs in settlement files are replaced with opaque settlement reference IDs. A mapping table (encrypted, in the adapter's database) links settlement references back to real account IDs. This limits PII exposure to the legacy system.

5. **File Integrity**: SHA-256 checksums accompany each file. The COBOL system verifies checksums before processing.

6. **Audit Trail**: Every file generation and transfer is logged with: timestamp, file hash, record count, transfer status, SFTP session ID.

7. **Network Isolation**: The Settlement Adapter pod runs in a dedicated namespace with NetworkPolicy restricting egress to only the SFTP endpoint IP and the Order Service.

---

## 7. Audit Logging and Non-Repudiation

### 7.1 Current State

The monolith has **no audit logging**. The `Log` utility class (`Log.java`) is a simple trace/debug logger. Trading operations (buy, sell) log parameters at trace level but not in a structured, tamper-evident audit trail. The `toString()` method on `AccountProfileDataBean` **prints the password** — a compliance violation.

### 7.2 Target Audit Architecture

```
┌─────────────┐  ┌─────────────┐  ┌─────────────┐
│Account Svc  │  │Order Svc    │  │Portfolio Svc│
│             │  │             │  │             │
│ Audit Event │  │ Audit Event │  │ Audit Event │
│ Emitter     │  │ Emitter     │  │ Emitter     │
└──────┬──────┘  └──────┬──────┘  └──────┬──────┘
       │                │                │
       ▼                ▼                ▼
┌───────────────────────────────────────────────┐
│         Kafka Audit Topic (immutable)          │
│  - Append-only                                │
│  - Replicated across regions                  │
│  - Encrypted at rest                          │
└───────────────────────────────────────────────┘
       │
       ▼
┌───────────────────────┐     ┌──────────────────┐
│ Audit Log Service     │────▶│ Immutable Storage │
│ (writes to append-    │     │ (S3 with Object   │
│  only store)          │     │  Lock / WORM)     │
└───────────────────────┘     └──────────────────┘
```

**Audit Event Schema**:
```json
{
  "event_id": "uuid-v7",
  "timestamp": "2026-03-24T05:57:50.000Z",
  "service": "order-service",
  "action": "TRADE_EXECUTED",
  "actor": {
    "user_id": "uid:42",
    "ip_address": "10.0.1.15",
    "session_id": "sess-abc123"
  },
  "resource": {
    "type": "order",
    "id": "12345",
    "details": {
      "order_type": "buy",
      "symbol": "AAPL",
      "quantity": 100,
      "price": "150.00"
    }
  },
  "outcome": "SUCCESS",
  "correlation_id": "trace-xyz789",
  "region": "eu-west"
}
```

**Regulatory Requirements Addressed**:
- **MiFID II** (EU): All trade decisions and executions must be recorded with timestamps, prices, and client identifiers. The audit trail retains this for 5+ years.
- **SEC Rule 17a-4** (US): Electronic records must be stored in non-rewritable, non-erasable format. The WORM storage (S3 Object Lock) satisfies this.
- **Non-repudiation**: Each service signs audit events with its service identity key. The Audit Log Service verifies signatures before persisting.

---

## 8. Secret Management

### 8.1 Current State (Critical Vulnerabilities)

- Database credentials hardcoded in `server.xml`: `password="db_password"`, `user="db_username"`
- JMS connection factories use `APPLICATION`-level auth with no external credential store
- No API keys, no certificate management, no rotation

### 8.2 Target Secret Management Architecture

**HashiCorp Vault on Kubernetes** with the Vault Agent Injector:

```yaml
# Pod annotation for secret injection
vault.hashicorp.com/agent-inject: "true"
vault.hashicorp.com/role: "order-service"
vault.hashicorp.com/agent-inject-secret-db: "database/creds/order-service-db"
vault.hashicorp.com/agent-inject-template-db: |
  {{- with secret "database/creds/order-service-db" -}}
  JDBC_URL=jdbc:postgresql://order-db:5432/orders
  JDBC_USER={{ .Data.username }}
  JDBC_PASS={{ .Data.password }}
  {{- end -}}
```

**Secret Categories and Rotation Policies**:

| Secret Type | Storage | Rotation | Access |
|-------------|---------|----------|--------|
| Database credentials | Vault dynamic secrets | Every 1 hour (auto) | Per-service role |
| JWT signing keys | Vault transit engine | Every 30 days | Identity Service only |
| mTLS certificates | Istio Citadel (auto) | Every 24 hours | Automatic via Istio |
| SFTP client certs | Vault PKI engine | Every 90 days | Settlement Adapter only |
| PGP keys | Vault transit engine | Every 180 days | Settlement Adapter only |
| Kafka credentials | Vault dynamic secrets | Every 1 hour | Per-service role |
| Encryption keys (crypto-shredding) | Vault transit engine | Never rotated (per-user) | Account Service only |

**Vault Policy Example** (Order Service):
```hcl
path "database/creds/order-service-db" {
  capabilities = ["read"]
}
path "secret/data/order-service/*" {
  capabilities = ["read"]
}
# Explicitly denied: no access to account-service secrets
path "database/creds/account-service-db" {
  capabilities = ["deny"]
}
```

---

## 9. Encryption Strategy

### 9.1 Encryption in Transit

| Communication Path | Encryption | Managed By |
|-------------------|------------|------------|
| Client → API Gateway | TLS 1.3 (public cert) | cert-manager + Let's Encrypt |
| Gateway → Services | mTLS (Istio) | Istio Citadel (auto-rotated) |
| Service → Service | mTLS (Istio) | Istio Citadel |
| Service → Database | TLS (server cert) | Vault PKI |
| Service → Kafka | mTLS | Vault PKI |
| Settlement Adapter → COBOL | SFTP (mutual cert) | Vault PKI |
| WebSocket (market data) | WSS (TLS) | cert-manager |

### 9.2 Encryption at Rest

| Data Store | Encryption | Key Management |
|-----------|------------|----------------|
| PostgreSQL databases | AES-256 (TDE) + column-level for PII | Vault transit engine |
| Kafka topics | Disk encryption (LUKS) + field-level for PII | Vault transit engine |
| Settlement files (staging) | AES-256-GCM | Vault dynamic key |
| Audit log storage (S3) | SSE-KMS | Cloud KMS |
| Backup volumes | AES-256 | Vault auto-unseal key |

**Column-Level Encryption for PII** (Account Service):
The `passwd`, `creditCard`, `email`, and `address` fields are encrypted at the application level using Vault's transit engine before persistence. This provides defense-in-depth beyond TDE — even a database dump doesn't expose PII without Vault access.

---

## 10. Zero-Downtime Migration Sequencing (Security Focus)

### Phase 0: Security Foundation (Weeks 1-4)
1. Deploy Vault cluster on Kubernetes
2. Deploy Keycloak (Identity Service) with initial user migration from `accountprofileejb`
3. **Hash all existing plaintext passwords** using bcrypt during migration — write a one-time migration job that reads from `accountprofileejb`, hashes each `passwd` value, and updates in-place
4. Deploy Istio service mesh with PERMISSIVE mTLS (allows both plain and mTLS during transition)
5. Set up centralized audit logging infrastructure (Kafka audit topic, WORM storage)
6. Configure OpenTelemetry collector for distributed tracing

### Phase 1: Extract Quote Service (Weeks 5-8)
- **Security rationale**: Quote data is non-PII, lowest risk to extract first
- Quote Service has no GDPR implications
- Deploy with mTLS sidecar, health checks, circuit breakers
- Monolith proxies quote requests to new service (strangler fig)
- WebSocket market data endpoint migrates to Quote Service
- Switch Istio to STRICT mTLS once Quote Service proves stable

### Phase 2: Extract Account/Identity Service (Weeks 9-14)
- **Security rationale**: Highest risk, highest value — centralizes identity and PII management
- Migrate user authentication from plaintext DB lookup to Keycloak OIDC
- Implement OAuth2 authorization code flow for web UI, client credentials for service-to-service
- Deploy Account Service per-region with regional database
- Implement data residency routing (Istio + JWT `region` claim)
- Begin issuing JWTs; monolith validates JWTs in parallel with legacy session auth
- Remove BASIC auth from monolith once JWT flow is proven

### Phase 3: Extract Order Service (Weeks 15-20)
- Deploy with full audit logging (every trade is an audit event)
- Implement saga pattern for order processing (replacing JMS `TradeBrokerQueue`)
- **Critical**: Ensure order-to-account references use pseudonymized IDs for cross-service calls
- Settlement Adapter deployed alongside with SFTP security controls
- Begin GDPR erasure saga testing

### Phase 4: Extract Portfolio Service + Cleanup (Weeks 21-26)
- Portfolio Service with per-region data isolation
- Decommission monolith
- Full penetration test of microservices architecture
- GDPR erasure dry-run with test accounts
- Compliance audit (GDPR, MiFID II/SEC)
- Switch all Istio authorization policies to deny-by-default

---

## 11. Risk Register (Security-Specific)

| Risk | Likelihood | Impact | Mitigation |
|------|-----------|--------|------------|
| Plaintext passwords leaked during migration | Medium | Critical | Hash passwords in Phase 0 before any service extraction |
| JWT signing key compromise | Low | Critical | HSM-backed key in Vault transit; automatic rotation; key revocation capability |
| Cross-region PII leak via misconfigured routing | Medium | High | Istio AuthorizationPolicy + automated tests that assert EU data never reaches non-EU endpoints |
| Settlement file interception | Low | High | PGP encryption + SFTP mutual auth + network isolation |
| Incomplete erasure (GDPR fine risk) | Medium | High | Erasure saga with confirmation; periodic reconciliation job that scans all services for orphaned PII |
| Secret sprawl during migration | High | Medium | Vault from day 1; no secrets in environment variables or config files |
| Service identity spoofing | Low | High | Istio STRICT mTLS + SPIFFE identities; deny-by-default authorization |
| Audit log tampering | Low | Critical | WORM storage; signed audit events; separate audit namespace with restricted access |
| Increased DDoS surface (6+ endpoints) | Medium | Medium | API Gateway rate limiting; Istio circuit breakers; WAF at ingress |
| COBOL adapter as pivot point | Low | High | Dedicated namespace; egress-only network policy; no inbound access from internet |

---

## 12. Compliance Checklist

### GDPR Compliance
- [ ] Data residency: EU user PII stored only in EU-West databases
- [ ] Right to erasure: Orchestrated saga across all services with confirmation
- [ ] Crypto-shredding: Per-user encryption keys for event store data
- [ ] Data minimization: Each service stores only the PII it needs (Account Service owns PII; Order Service uses pseudonymized refs)
- [ ] Consent management: Audit trail of user consent for data processing
- [ ] Data Protection Impact Assessment (DPIA) for the new architecture
- [ ] Data Processing Agreement (DPA) with cloud provider for EU data centers
- [ ] 72-hour breach notification capability with automated PII impact assessment

### Financial Regulatory Compliance
- [ ] Trade audit trail: Immutable, signed, WORM-stored
- [ ] Non-repudiation: Service-signed audit events
- [ ] Record retention: 5-7 years in non-rewritable storage
- [ ] Encryption: All PII and financial data encrypted at rest and in transit
- [ ] Access controls: RBAC with principle of least privilege
- [ ] Penetration testing: Quarterly external pen tests

### Infrastructure Security
- [ ] Container images: Signed, scanned, distroless base
- [ ] Pod security: Restricted PSS, non-root, read-only rootfs
- [ ] Network policies: Default-deny, explicit allow per service
- [ ] Secret management: Vault with dynamic credentials, no hardcoded secrets
- [ ] mTLS: STRICT mode across all services
- [ ] Distributed tracing: OpenTelemetry with PII redaction in trace spans
