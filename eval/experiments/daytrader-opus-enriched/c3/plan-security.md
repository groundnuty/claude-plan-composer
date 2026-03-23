# Plan

## DayTrader 7 Monolith-to-Microservices Migration — Security Analysis & Remediation Plan

---

## 1. Executive Summary

The DayTrader 7 monolith contains critical security vulnerabilities that must be remediated as part of the microservices migration. Decomposing the monolith into independently deployable services dramatically increases the attack surface: every inter-service API call, every new database, and every network hop is a new vector. This plan inventories every vulnerability found in the codebase, maps each to the target microservice boundary, and prescribes concrete remediation steps with implementation sequencing.

---

## 2. Vulnerability Inventory Table

| # | Severity | Vulnerability | Affected File(s) | Line(s) | Current Monolith Module | Target Microservice | Remediation |
|---|----------|--------------|-------------------|---------|------------------------|--------------------|----|
| V1 | **CRITICAL** | Plaintext password storage (`passwd` column, no hashing) | `AccountProfileDataBean.java` | 44-45, 112-113 | `daytrader-ee7-ejb` | **Account Service** | Hash with bcrypt/Argon2id before persistence; migrate existing rows via batch job |
| V2 | **CRITICAL** | Unencrypted credit card storage (`CREDITCARD` column, plain String) | `AccountProfileDataBean.java` | 56-57, 140-146 | `daytrader-ee7-ejb` | **Account Service** | Encrypt at-rest with AES-256-GCM via a dedicated vault/KMS; tokenize for display |
| V3 | **CRITICAL** | Password leaked in exception message on login failure (`profile.getPassword()` concatenated into error string) | `AccountDataBean.java` (login method) | 243-249 | `daytrader-ee7-ejb` | **Account Service** | Remove credential data from all exception messages; log only userID + "auth failed" |
| V4 | **CRITICAL** | Password logged in exception at line 344 (`"with password" + passwd`) | `TradeServletAction.java` (doLogin) | 344 | `daytrader-ee7-web` | **API Gateway / Auth Service** | Remove password from exception message; never log credentials |
| V5 | **HIGH** | `toString()` and `toHTML()` dump password and credit card in plaintext | `AccountProfileDataBean.java` | 86-93 | `daytrader-ee7-ejb` | **Account Service** | Mask/redact sensitive fields in `toString()`/`toHTML()`; return `****` for passwd and last-4 for CC |
| V6 | **HIGH** | Password comparison via `String.equals()` — timing-attack vulnerable, no hashing | `AccountDataBean.java` (login) | 245 | `daytrader-ee7-ejb` | **Account Service** | Replace with `BCrypt.checkpw()` or equivalent constant-time comparison against stored hash |
| V7 | **HIGH** | BASIC authentication over HTTP (no TLS enforcement in web.xml) | `web.xml` | 302-306 | `daytrader-ee7-web` | **API Gateway** | Replace BASIC auth with OAuth2/OIDC + JWT; enforce TLS via Istio mTLS mesh-wide |
| V8 | **HIGH** | Overlapping/conflicting security-constraints with 8 roles (grp1-grp5, AllAuthenticated, webSecOnly, testing) — overly permissive `/*` patterns | `web.xml` | 160-300 | `daytrader-ee7-web` | **API Gateway** | Replace with RBAC via JWT claims; simplify to 3 roles: `trader`, `admin`, `system` |
| V9 | **HIGH** | Hardcoded database credentials in server config (`password="db_password"`) | `server.xml` | 34-35, 38 | `daytrader-ee7-wlpcfg` | **All services** | Use Kubernetes Secrets + external secret store (HashiCorp Vault / AWS Secrets Manager) |
| V10 | **HIGH** | No input validation on TradeAppServlet — raw `req.getParameter()` for all actions (buy quantity, symbols, holdingID, credit card, etc.) | `TradeAppServlet.java` | 120-188 | `daytrader-ee7-web` | **API Gateway + each service** | Add Bean Validation annotations, input sanitization at API gateway, and per-service schema validation |
| V11 | **MEDIUM** | `LoginValidator.java` — static `Matcher` field is **thread-unsafe** (shared mutable state across concurrent requests) | `LoginValidator.java` | 35, 46 | `daytrader-ee7-web` | **Account/Auth Service** | Make `Matcher` a local variable inside `validate()` method; remove static field |
| V12 | **MEDIUM** | No CSRF protection — forms use plain POST with no token | `TradeAppServlet.java`, JSPs | Throughout | `daytrader-ee7-web` | **API Gateway** | Stateless JWT auth eliminates session-based CSRF; add `SameSite=Strict` cookie policy for any residual session cookies |
| V13 | **MEDIUM** | Session fixation — `req.getSession(true)` called after login without prior invalidation | `TradeServletAction.java` | 319 | `daytrader-ee7-web` | **API Gateway** | Invalidate existing session before creating new one on login; in microservices, use stateless JWT |
| V14 | **LOW** | `Integer.parseInt()` on `holdingID` with no try/catch — NumberFormatException returns 500 with stack trace | `TradeAppServlet.java` | 163 | `daytrader-ee7-web` | **Portfolio Service** | Validate and sanitize input; return 400 Bad Request |
| V15 | **LOW** | Action parameter reflected in output without encoding (`"Invalid Action" + action`) | `TradeAppServlet.java` | 187 | `daytrader-ee7-web` | **API Gateway** | HTML-encode all reflected parameters; use Content-Security-Policy headers |
| V16 | **INFO** | No audit logging for authentication events (login success/failure) | Multiple | — | Both modules | **Auth Service** | Implement structured audit logging with OpenTelemetry traces for all auth events |

---

## 3. Target Microservice Architecture (Security View)

### 3.1 Service Decomposition

```
                          ┌─────────────────┐
                          │   Istio Ingress  │
                          │   Gateway (TLS)  │
                          └────────┬─────────┘
                                   │
                          ┌────────▼─────────┐
                          │   API Gateway    │  ← OAuth2/JWT validation
                          │  (rate limiting, │    Input schema validation
                          │   WAF rules)     │    OpenTelemetry tracing
                          └──┬───┬───┬───┬───┘
                 ┌───────────┘   │   │   └──────────────┐
                 ▼               ▼   ▼                  ▼
          ┌─────────────┐ ┌──────────┐ ┌──────────┐ ┌──────────────┐
          │  Account &  │ │  Quote   │ │  Order   │ │  Portfolio   │
          │  Auth Svc   │ │  Service │ │  Service │ │  Service     │
          │             │ │          │ │          │ │              │
          │ • bcrypt pw │ │ • public │ │ • saga   │ │ • read-only  │
          │ • KMS CC    │ │   quotes │ │   orches-│ │   holdings   │
          │ • JWT issue │ │ • stream │ │   trator │ │              │
          │ • GDPR      │ │   to 3   │ │ • debit  │ │              │
          └─────┬───────┘ │  regions │ │   via    │ └──────────────┘
                │         └──────────┘ │  Account │
                │                      │   API    │
                │                      └────┬─────┘
                │                           │
                │         ┌─────────────────▼──────────┐
                │         │  Settlement Adapter Service │
                │         │  (COBOL bridge, file I/O)   │
                │         └────────────────────────────┘
                │
         ┌──────▼───────┐
         │  User Data   │  ← EU-West only for GDPR
         │  Store       │    AES-256 encrypted at rest
         │  (Postgres)  │    Column-level encryption for CC
         └──────────────┘
```

### 3.2 Authentication & Authorization Architecture

**Replacing container-managed BASIC auth:**

| Aspect | Monolith (Current) | Microservices (Target) |
|--------|-------------------|----------------------|
| Auth mechanism | HTTP BASIC (`web.xml` line 304) | OAuth2 Authorization Code + PKCE for users; Client Credentials for service-to-service |
| Token format | Session cookie + container auth cache | Short-lived JWTs (RS256, 15 min TTL) + opaque refresh tokens (24h) |
| Identity provider | Liberty `basicRegistry` / `authData` | Keycloak (or Auth0) deployed in-cluster as OIDC provider |
| Role model | 8 overlapping roles (grp1-5, AllAuthenticated, testing, webSecOnly) | 3 roles in JWT claims: `trader`, `admin`, `system` |
| Session management | Server-side `HttpSession` | Stateless JWT; no server-side session |
| Credential storage | Plaintext in DB | bcrypt (cost 12) for passwords; AES-256-GCM via KMS for credit cards |

**Inter-service authentication (e.g., Order Service → Account Service balance debit):**

1. **Istio mTLS** — All pod-to-pod traffic is encrypted and mutually authenticated via SPIFFE identities. This is the baseline zero-trust layer.
2. **Service-account JWTs** — Each service obtains a short-lived JWT from the OIDC provider using `client_credentials` grant. The JWT contains the service identity and scopes (e.g., `account:debit`).
3. **Authorization policies** — Istio `AuthorizationPolicy` resources restrict which services can call which endpoints. Example:
   ```yaml
   apiVersion: security.istio.io/v1
   kind: AuthorizationPolicy
   metadata:
     name: account-service-policy
   spec:
     selector:
       matchLabels:
         app: account-service
     rules:
     - from:
       - source:
           principals: ["cluster.local/ns/daytrader/sa/order-service"]
       to:
       - operation:
           methods: ["POST"]
           paths: ["/api/v1/accounts/*/debit"]
   ```
4. **User context propagation** — The originating user's JWT is propagated in an `X-User-Token` header through the call chain. The Account Service validates both the service JWT (authZ to call the endpoint) and the user JWT (authZ to operate on this specific account). This prevents confused-deputy attacks.

---

## 4. Detailed Remediation Plans by Vulnerability Class

### 4.1 Credential Storage (V1, V2, V5, V6)

**Password Hashing Migration:**

```java
// NEW: AccountProfileDataBean — password field becomes hash
@Column(name = "PASSWD_HASH", length = 72) // bcrypt output length
private String passwdHash;

// Migration: one-time batch job
// For each row in accountprofileejb:
//   passwdHash = BCrypt.hashpw(passwd, BCrypt.gensalt(12))
//   UPDATE accountprofileejb SET PASSWD_HASH = ?, PASSWD = NULL WHERE USERID = ?
```

**Credit Card Encryption:**
- Store credit cards using envelope encryption: AES-256-GCM with a data encryption key (DEK), and the DEK encrypted by a key encryption key (KEK) in HashiCorp Vault or AWS KMS.
- API responses return only tokenized/masked values (`****-****-****-1234`).
- Full credit card access requires a separate, audited API call with elevated authorization.

**toString()/toHTML() Remediation:**
```java
@Override
public String toString() {
    return "\n\tAccount Profile Data for userID:" + getUserID()
        + "\n\t\t   passwd: [REDACTED]"
        + "\n\t\t   fullName:" + getFullName()
        + "\n\t\t    address:" + getAddress()
        + "\n\t\t      email:" + getEmail()
        + "\n\t\t creditCard: ****" + getCreditCard().substring(Math.max(0, getCreditCard().length() - 4));
}
```

### 4.2 Credential Leakage in Logs/Exceptions (V3, V4)

**AccountDataBean.login() — line 245-248:**
```java
// BEFORE (VULNERABLE):
String error = "AccountBean:Login failure for account: " + getAccountID()
    + "\n\tIncorrect password-->" + profile.getUserID() + ":" + profile.getPassword();

// AFTER (FIXED):
String error = "AccountBean:Login failure for account: " + getAccountID();
Log.warn("Failed login attempt for userID: " + profile.getUserID());
```

**TradeServletAction.doLogin() — line 344:**
```java
// BEFORE (VULNERABLE):
throw new ServletException("TradeServletAction.doLogin(...)"
    + "Exception logging in user " + userID + "with password" + passwd, e);

// AFTER (FIXED):
throw new ServletException("TradeServletAction.doLogin(...)"
    + "Exception logging in user " + userID, e);
```

### 4.3 Input Validation (V10, V14, V15)

**Current state:** `TradeAppServlet.performTask()` reads raw parameters with zero validation:
- `req.getParameter("uid")` — no length/format check
- `req.getParameter("quantity")` — parsed to `double` with no bounds check, could be negative
- `req.getParameter("holdingID")` — `Integer.parseInt()` with no try/catch
- `req.getParameter("symbol")` — no sanitization, potential injection
- `req.getParameter("Credit Card Number")` — no format validation
- `req.getParameter("action")` — reflected in output unencoded (line 187)

**Microservice remediation strategy:**

1. **API Gateway layer** — JSON Schema validation on all inbound requests. Reject malformed payloads before they reach services.
2. **Per-service DTOs with Bean Validation:**
   ```java
   public class BuyOrderRequest {
       @NotBlank @Size(max = 10) @Pattern(regexp = "^[A-Z]{1,5}$")
       private String symbol;

       @NotNull @Positive @Max(1000000)
       private Double quantity;
   }
   ```
3. **Output encoding** — All API responses use JSON serialization (Jackson), which inherently encodes special characters. Any HTML rendering uses OWASP Java Encoder.

### 4.4 Authentication Architecture (V7, V8, V12, V13)

**web.xml security-constraint analysis:**

The current `web.xml` has three overlapping `security-constraint` blocks, all matching `/*`:
- Constraint with role `testing` (line 169-182) — catches everything
- Constraint1 with role `AllAuthenticated` (line 185-202) — catches GET/PUT/POST/DELETE on `/*`
- Constraint2 with roles `grp1-grp5`, `webSecOnly` (line 203-258) — also catches `/*`

Per the Servlet spec, when constraints overlap, the most specific URL pattern wins, but since all use `/*`, the effective policy is ambiguous and container-dependent. This is a security smell.

**Microservice replacement:**

```
┌─────────────────────────────────────────────────┐
│                 Istio Ingress                    │
│  RequestAuthentication (JWT validation)         │
│  AuthorizationPolicy (role-based path access)   │
└──────────────────────┬──────────────────────────┘
                       │
        ┌──────────────▼──────────────┐
        │       Keycloak OIDC         │
        │  Realm: daytrader           │
        │  Clients:                   │
        │   - daytrader-web (public)  │
        │   - order-svc (confidential)│
        │   - account-svc (confid.)   │
        │  Roles: trader, admin, sys  │
        └─────────────────────────────┘
```

Istio-level JWT enforcement:
```yaml
apiVersion: security.istio.io/v1
kind: RequestAuthentication
metadata:
  name: jwt-auth
spec:
  jwtRules:
  - issuer: "https://keycloak.daytrader.svc/realms/daytrader"
    jwksUri: "https://keycloak.daytrader.svc/realms/daytrader/protocol/openid-connect/certs"
    forwardOriginalToken: true
---
apiVersion: security.istio.io/v1
kind: AuthorizationPolicy
metadata:
  name: require-trader-role
spec:
  rules:
  - from:
    - source:
        requestPrincipals: ["*"]
    when:
    - key: request.auth.claims[realm_access.roles]
      values: ["trader", "admin"]
```

### 4.5 Hardcoded Credentials (V9)

**Current `server.xml` (lines 34-35):**
```xml
<authData id="TradeDataSourceAuthData" password="db_password" user="db_username"/>
```

**Microservice remediation:**
- All secrets managed via Kubernetes Secrets, populated by an external secrets operator (e.g., `external-secrets` syncing from Vault).
- Database credentials rotated automatically via Vault database secrets engine.
- No secrets in container images, Helm charts, or Git repos.

```yaml
# ExternalSecret (syncs from Vault → K8s Secret)
apiVersion: external-secrets.io/v1beta1
kind: ExternalSecret
metadata:
  name: account-db-creds
spec:
  refreshInterval: 1h
  secretStoreRef:
    name: vault-backend
    kind: ClusterSecretStore
  target:
    name: account-db-creds
  data:
  - secretKey: username
    remoteRef:
      key: daytrader/account-db
      property: username
  - secretKey: password
    remoteRef:
      key: daytrader/account-db
      property: password
```

### 4.6 Thread Safety (V11)

**Current `LoginValidator.java` (lines 35, 46):**
```java
static Matcher matcher;  // SHARED MUTABLE STATE

public void validate(...) {
    matcher = pattern.matcher(value.toString());  // Race condition
    if (!matcher.matches()) { ... }
}
```

Under concurrent load, Thread A may set `matcher` and then Thread B overwrites it before Thread A calls `matches()`. This causes incorrect validation results — potentially allowing invalid usernames through or rejecting valid ones.

**Fix:**
```java
@Override
public void validate(FacesContext context, UIComponent component, Object value)
        throws ValidatorException {
    Matcher matcher = pattern.matcher(value.toString()); // LOCAL variable
    if (!matcher.matches()) {
        throw new ValidatorException(
            new FacesMessage(FacesMessage.SEVERITY_ERROR,
                "Username validation failed.", null));
    }
}
```

In the microservice world, this JSF validator is replaced by Bean Validation on the Account Service's REST API DTOs.

---

## 5. GDPR Security Considerations

### 5.1 Data Residency

- **Account Service** database for EU users deployed exclusively in EU-West region.
- User data routing determined by a `region` claim in the JWT, set at registration time based on user's declared domicile.
- The API Gateway routes requests to the correct regional Account Service instance.

### 5.2 Right to Erasure

When a GDPR erasure request is received:

1. **Account Service** — Delete profile (password hash, PII, credit card token). Retain anonymized account ID for financial audit (legal obligation override).
2. **Order Service** — Pseudonymize orders: replace `userID` with a one-way hash; retain for regulatory audit trail.
3. **Portfolio Service** — Delete all holdings associated with the user.
4. **Quote Service** — No user data stored; no action needed.
5. **Settlement Adapter** — Flag future settlement files to exclude the user; issue correction record to COBOL system.
6. **Audit trail** — Log the erasure event itself with timestamp and requesting user identity (but not the erased data).

Implementation: An **Erasure Orchestrator** (choreography via Kafka events) publishes a `UserErasureRequested` event. Each service subscribes and performs its domain-specific erasure, then publishes `UserErasureCompleted`. The orchestrator tracks completion across all services and responds to the requestor within the GDPR 30-day window.

---

## 6. Deployment Security on Kubernetes + Istio

### 6.1 Network Policies

```yaml
# Default deny all ingress
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: default-deny
spec:
  podSelector: {}
  policyTypes: [Ingress]
---
# Allow only API Gateway → Account Service
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: allow-gateway-to-account
spec:
  podSelector:
    matchLabels:
      app: account-service
  ingress:
  - from:
    - podSelector:
        matchLabels:
          app: api-gateway
    - podSelector:
        matchLabels:
          app: order-service
```

### 6.2 Security Checklist per Service

| Control | Implementation |
|---------|---------------|
| mTLS | Istio `PeerAuthentication` STRICT mode (mesh-wide) |
| JWT validation | Istio `RequestAuthentication` at ingress; per-service validation for user context |
| Circuit breaker | Istio `DestinationRule` with `outlierDetection` |
| Rate limiting | Envoy rate-limit filter at API Gateway (100 req/s per user) |
| Health checks | `/health/ready` and `/health/live` endpoints (Spring Boot Actuator or MicroProfile Health) |
| Distributed tracing | OpenTelemetry SDK auto-instrumentation; trace context propagated via W3C `traceparent` header |
| Secrets | No secrets in images; all via K8s Secrets + Vault |
| Image scanning | Trivy in CI/CD pipeline; block images with CRITICAL CVEs |
| Pod security | `runAsNonRoot: true`, `readOnlyRootFilesystem: true`, drop all capabilities |
| Audit logging | Structured JSON logs to centralized system (ELK/Loki); all auth events logged |

---

## 7. Implementation Sequencing

### Phase 0: Pre-Migration Security Hardening (in the monolith) — Weeks 1-3

These fixes are applied to the **existing monolith** before any decomposition, reducing risk during the transition:

1. **V1**: Add password hashing (bcrypt) — dual-write: hash on login, store hash, keep plaintext temporarily for rollback.
2. **V3, V4**: Remove credentials from exception messages and logs. **Zero-effort, high-impact.**
3. **V5**: Redact `toString()`/`toHTML()`.
4. **V11**: Fix `LoginValidator` thread safety.
5. **V9**: Move `server.xml` credentials to Liberty's `configDropins` with environment variable substitution.
6. **V10, V14, V15**: Add basic input validation to `TradeAppServlet`.

### Phase 1: Extract Account & Auth Service — Weeks 4-8

- Deploy Keycloak as OIDC provider.
- Extract Account Service with new hashed-password schema and encrypted credit cards.
- Implement JWT-based auth. Run in parallel with monolith BASIC auth (strangler fig: API Gateway routes `/api/v1/accounts/*` to new service).
- **V2**: Credit card encryption in new service from day one.
- **V6**: Constant-time password verification in new service from day one.
- **V7, V8**: New service uses JWT, not BASIC auth. Monolith continues with BASIC auth for unrewritten paths.

### Phase 2: Extract Quote Service — Weeks 6-10 (overlaps Phase 1)

- Lowest security risk — no user data.
- Real-time streaming to 3 regions via Kafka/NATS with Istio mTLS between regional clusters.
- Public quote endpoints still require valid JWT (read-only `trader` scope).

### Phase 3: Extract Order Service — Weeks 9-14

- Saga pattern for buy/sell: Order Service → Account Service (debit) → Portfolio Service (credit holding).
- Inter-service auth via service-account JWTs + user JWT propagation.
- **Settlement Adapter** Service deployed alongside with file-based COBOL bridge.

### Phase 4: Extract Portfolio Service & Decommission Monolith — Weeks 12-18

- Final migration of portfolio operations.
- GDPR erasure orchestrator deployed.
- Monolith shut down; all traffic through microservices.
- **V12, V13**: Session-based vulnerabilities eliminated (fully stateless JWT).

---

## 8. Risk Mitigation During Migration

| Risk | Mitigation |
|------|-----------|
| Credential theft during transition (monolith still has plaintext passwords) | Phase 0 hashing mitigates this before any service extraction begins |
| JWT token theft | Short-lived tokens (15 min); refresh token rotation; token binding to client fingerprint |
| Service-to-service impersonation | Istio mTLS + `AuthorizationPolicy` restricts caller identity per endpoint |
| Database credential leakage from K8s Secrets | Vault dynamic secrets with 1-hour TTL; secrets never written to etcd unencrypted (enable etcd encryption at rest) |
| COBOL adapter as attack vector | Run Settlement Adapter in an isolated namespace with egress-only network policy; no inbound API — only file-system polling |
| Data inconsistency during saga failure reveals partial state | Compensating transactions revert all saga steps; no financial data exposed in error responses |
| Regression during strangler fig — old auth bypassed | Integration tests validate both old and new auth paths; canary deployments with automated rollback |

---

## 9. Answers to Specific Questions

### Q1: How will plaintext passwords/credit cards in `accountprofileejb` be protected when exposed via microservice APIs?

- **Passwords**: Never exposed via any API. Stored as bcrypt hashes (cost factor 12). The Account Service's REST API has no endpoint that returns a password or hash. Authentication is handled by a dedicated `/auth/token` endpoint that accepts credentials and returns a JWT — the password is verified server-side and never included in any response.
- **Credit cards**: Encrypted at-rest using AES-256-GCM with keys managed by Vault/KMS. API responses return only masked values (`****1234`). Full credit card retrieval requires a dedicated, audit-logged, separately-authorized endpoint accessible only to the Settlement Adapter service with `system` role.

### Q2: What replaces container-managed BASIC auth across services — OAuth2/JWT?

Yes. **OAuth2 + OpenID Connect** with **Keycloak** as the identity provider, issuing **RS256-signed JWTs**. The Istio service mesh enforces JWT validation at the ingress gateway. Individual services perform fine-grained authorization by inspecting JWT claims (`roles`, `sub`, `region`). BASIC auth is fully eliminated by the end of Phase 1.

### Q3: How are inter-service calls (e.g., Order → Account balance debit) authenticated?

Three layers:
1. **Istio mTLS** (transport-level identity via SPIFFE)
2. **Service-account JWTs** (application-level identity via OAuth2 `client_credentials` grant, scoped per operation)
3. **User JWT propagation** (the originating user's JWT is forwarded to prevent confused-deputy attacks)

Istio `AuthorizationPolicy` CRDs restrict which service identities can call which endpoints (see Section 3.2 for example YAML).

### Q4: Where is input validation missing (TradeAppServlet accepts raw parameters)?

`TradeAppServlet.performTask()` (lines 120-188) reads **all** parameters with zero validation:
- `uid`, `passwd` — no length/format constraints
- `quantity` — parsed to `double` with no range check (negative quantities, NaN, Infinity)
- `holdingID` — `Integer.parseInt()` with no error handling (line 163)
- `symbol` — no character restrictions
- `Credit Card Number` — no format/Luhn validation
- `action` — reflected in HTML output unencoded (XSS, line 187)
- `fullname`, `address`, `email`, `snail mail` — no length or content restrictions

In the microservices architecture, input validation is enforced at two boundaries: the API Gateway (schema validation, rate limiting, size limits) and each service's DTO layer (Bean Validation annotations). See Section 4.3 for details.

---

## 10. Summary of Security Improvements

| Metric | Monolith (Before) | Microservices (After) |
|--------|-------------------|----------------------|
| Password storage | Plaintext | bcrypt (cost 12) |
| Credit card storage | Plaintext | AES-256-GCM + KMS |
| Authentication | HTTP BASIC | OAuth2/OIDC + JWT |
| Transport encryption | Optional (HTTP + HTTPS) | Mandatory (Istio mTLS mesh-wide) |
| Authorization model | 8 overlapping web.xml roles | 3 clean JWT roles + service-level policies |
| Inter-service auth | N/A (in-process) | mTLS + service JWTs + user JWT propagation |
| Input validation | None | API Gateway schema + Bean Validation DTOs |
| Secret management | Hardcoded in XML | Vault + K8s External Secrets |
| Credential logging | Passwords in exceptions/logs | Zero credential exposure in logs |
| Audit trail | None | OpenTelemetry-based structured audit logging |
| GDPR compliance | Not addressed | EU data residency + cross-service erasure orchestration |
