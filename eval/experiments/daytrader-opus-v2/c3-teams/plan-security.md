# Plan

## DayTrader 7 Monolith-to-Microservices Migration — Security-Focused Comprehensive Plan

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Current Architecture Analysis](#2-current-architecture-analysis)
3. [Service Decomposition](#3-service-decomposition)
4. [Data Strategy](#4-data-strategy)
5. [Security Architecture & Threat Model](#5-security-architecture--threat-model)
6. [GDPR Compliance Architecture](#6-gdpr-compliance-architecture)
7. [Real-Time Market Data Streaming](#7-real-time-market-data-streaming)
8. [Legacy COBOL Settlement Integration](#8-legacy-cobol-settlement-integration)
9. [Deployment & Infrastructure](#9-deployment--infrastructure)
10. [Zero-Downtime Migration Sequencing](#10-zero-downtime-migration-sequencing)
11. [Risk Mitigation](#11-risk-mitigation)
12. [Security Audit Checklist](#12-security-audit-checklist)

---

## 1. Executive Summary

This plan decomposes the DayTrader 7 Java EE monolith into five core microservices, each independently deployable on Kubernetes with Istio service mesh. The migration follows a strangler fig pattern to ensure zero-downtime operation. The plan places particular emphasis on security controls, GDPR compliance, and data protection given that the system processes financial transactions, personally identifiable information (PII), and credit card data.

**Critical Security Findings in the Current Monolith (to be remediated during migration):**

- **Passwords stored in plaintext** — `AccountProfileDataBean.passwd` is stored as a plain `String` column with no hashing
- **Credit card numbers stored unencrypted** — `AccountProfileDataBean.creditCard` stored as plain text, violating PCI-DSS
- **Password leaked in error messages** — `AccountDataBean.login()` includes the password in the `EJBException` error string
- **Password logged in trace output** — `TradeSLSBBean.login()` logs `userID` and `password` to trace
- **No authentication/authorization framework** — login is a simple string comparison with no session tokens, CSRF protection, or rate limiting
- **No input validation** — symbol lookups, userIDs, and quantities are not sanitized
- **JPA injection risk** — some queries use string concatenation rather than parameterized queries
- **No TLS between components** — all internal communication is unencrypted

---

## 2. Current Architecture Analysis

### 2.1 Codebase Structure

The monolith has a single `TradeServices` interface implemented by:
- **`TradeSLSBBean`** (EJB3 Stateless Session Bean) — primary business logic using JPA `EntityManager`
- **`TradeDirect`** — alternative JDBC-based implementation for direct DB access
- **`TradeAction`** — facade that delegates to either implementation based on `TradeConfig.runTimeMode`

### 2.2 Entity Model & Relationships

| Entity | Table | Key | Relationships |
|--------|-------|-----|---------------|
| `AccountDataBean` | `accountejb` | `accountID` (auto-gen) | OneToMany → Orders, Holdings; OneToOne → Profile |
| `AccountProfileDataBean` | `accountprofileejb` | `userID` (String) | OneToOne → Account |
| `QuoteDataBean` | `quoteejb` | `symbol` (String) | Referenced by Orders, Holdings |
| `OrderDataBean` | `orderejb` | `orderID` (auto-gen) | ManyToOne → Account, Quote; OneToOne → Holding |
| `HoldingDataBean` | `holdingejb` | `holdingID` (auto-gen) | ManyToOne → Account, Quote |

All entities share a single database and use a `KEYGENEJB` table for ID generation with allocation size 1000.

### 2.3 Messaging Infrastructure

- **JMS Queue** (`jms/TradeBrokerQueue`) — async order processing via `DTBroker3MDB`
- **JMS Topic** (`jms/TradeStreamerTopic`) — quote price change notifications via `DTStreamer3MDB`
- **WebSocket** — real-time quote streaming to web clients (`WebSocketJMSMessage`)

### 2.4 Identified Domain Boundaries

Based on the `TradeServices` interface, clear functional groupings emerge:

1. **Account/Identity**: `login`, `logout`, `register`, `getAccountData`, `getAccountProfileData`, `updateAccountProfile`
2. **Quote/Market Data**: `getQuote`, `getAllQuotes`, `createQuote`, `updateQuotePriceVolume`, `getMarketSummary`
3. **Order Processing**: `buy`, `sell`, `queueOrder`, `completeOrder`, `cancelOrder`, `getOrders`, `getClosedOrders`
4. **Portfolio**: `getHoldings`, `getHolding`
5. **Benchmark/Admin**: `resetTrade` (RunStatsDataBean)

---

## 3. Service Decomposition

### 3.1 Target Microservices

```
                    ┌─────────────────┐
                    │   API Gateway   │
                    │  (Istio Ingress)│
                    └────────┬────────┘
                             │
         ┌───────────┬───────┼────────┬──────────────┐
         │           │       │        │              │
    ┌────▼───┐  ┌────▼───┐ ┌▼──────┐ ┌▼─────────┐ ┌─▼──────────┐
    │Account │  │ Quote  │ │Order  │ │Portfolio  │ │ Settlement │
    │Service │  │Service │ │Service│ │ Service   │ │  Adapter   │
    └────┬───┘  └────┬───┘ └──┬────┘ └─────┬─────┘ └─────┬──────┘
         │           │        │             │             │
    ┌────▼───┐  ┌────▼───┐ ┌──▼────┐ ┌─────▼─────┐      │
    │AccountDB│ │QuoteDB │ │OrderDB│ │PortfolioDB│      │
    │(Postgres)│ │(Redis+ │ │(Postgres)│(Postgres)│      │
    └────────┘  │Postgres)│ └───────┘ └───────────┘      │
                └─────────┘                          ┌───▼───────┐
                                                     │COBOL Batch│
                                                     │Settlement │
                                                     └───────────┘
```

### 3.2 Service Definitions

#### 3.2.1 Account Service
- **Owns**: `accountejb`, `accountprofileejb` tables
- **Operations**: register, login, logout, getAccountData, getAccountProfileData, updateAccountProfile, account balance updates
- **API**: REST + gRPC (internal)
- **Security boundary**: Sole issuer of JWT tokens; sole custodian of PII and credentials
- **GDPR scope**: Primary data controller for EU user data

#### 3.2.2 Quote Service
- **Owns**: `quoteejb` table
- **Operations**: getQuote, getAllQuotes, createQuote, updateQuotePriceVolume, getMarketSummary
- **API**: REST + gRPC (internal) + WebSocket (streaming) + Kafka (pub/sub)
- **Scaling**: Horizontally scaled with read replicas; Redis cache layer for hot quotes
- **Security boundary**: Publicly readable (quotes), write-restricted to authorized market simulation

#### 3.2.3 Order Service
- **Owns**: `orderejb` table
- **Operations**: buy, sell, completeOrder, cancelOrder, queueOrder, getOrders, getClosedOrders
- **API**: REST + gRPC (internal) + Kafka (async order processing)
- **Dependencies**: Calls Account Service (balance check/update), Quote Service (price lookup), Portfolio Service (holding creation/removal)
- **Security boundary**: Must verify caller identity; must enforce account ownership for all order operations

#### 3.2.4 Portfolio Service
- **Owns**: `holdingejb` table
- **Operations**: getHoldings, getHolding, createHolding, removeHolding
- **API**: REST + gRPC (internal)
- **Dependencies**: Calls Quote Service (for current quote data on holdings)
- **Security boundary**: Must enforce account ownership; holdings are a financial record of account value

#### 3.2.5 Settlement Adapter Service
- **Owns**: Settlement staging tables, file generation/parsing logic
- **Operations**: generateSettlementFile, parseSettlementResponse, reconcile
- **API**: Internal gRPC only; batch scheduler
- **Dependencies**: Reads from Order Service (completed orders), writes to Account Service (balance adjustments)
- **Security boundary**: Highest sensitivity — bridges to legacy COBOL system; file exchange must be integrity-protected

### 3.3 Cross-Cutting Concerns (Shared Libraries)

- **daytrader-common**: DTOs, API contracts (protobuf definitions), error codes
- **daytrader-security**: JWT validation library, encryption utilities, audit event schema
- **daytrader-observability**: OpenTelemetry auto-instrumentation config, structured logging

---

## 4. Data Strategy

### 4.1 Database-per-Service

Each service owns its database schema. No cross-service direct database access is permitted.

| Service | Database | Type | Rationale |
|---------|----------|------|-----------|
| Account | PostgreSQL (EU-West primary) | Relational | GDPR residency; strong consistency for auth |
| Quote | Redis (cache) + PostgreSQL | Hybrid | Sub-100ms reads from cache; durable storage for quotes |
| Order | PostgreSQL | Relational | ACID guarantees for financial transactions |
| Portfolio | PostgreSQL | Relational | Referential integrity for holdings |
| Settlement | PostgreSQL | Relational | Audit trail for settlement reconciliation |

### 4.2 Data Migration Strategy

**Phase 1: Schema Split** — Create service-specific schemas within the existing database. Add foreign key bridges temporarily.

**Phase 2: Data Sync** — Use Change Data Capture (Debezium) on the monolith's database to stream changes to service databases during the coexistence period.

**Phase 3: Cut Over** — Once all traffic flows through microservices, decommission the monolith database.

### 4.3 Distributed Transaction Handling

The current monolith uses JPA container-managed transactions (CMT) with `REQUIRED` propagation. In the microservices world:

- **Order Processing** (buy/sell) spans Account, Quote, Order, and Portfolio → Use the **Saga pattern** with compensating transactions:
  1. Order Service creates order (status: `pending`)
  2. Account Service reserves funds (status: `reserved`)
  3. Quote Service fetches price
  4. Portfolio Service creates/removes holding
  5. Order Service finalizes (status: `closed`)
  6. On failure at any step: compensating transactions roll back prior steps

- **Saga Orchestrator**: Deployed within the Order Service, backed by a persistent state machine (e.g., Temporal.io or custom Kafka-based orchestration)

### 4.4 ID Generation

Replace the shared `KEYGENEJB` table-based ID generation with:
- **Snowflake IDs** or **ULIDs** generated locally per service — eliminates the cross-service ID generation bottleneck
- During migration, maintain a mapping table between legacy integer IDs and new distributed IDs

### 4.5 Security: Data at Rest

| Data Category | Current State | Target State |
|---|---|---|
| Passwords | **CRITICAL: Plaintext** (`accountprofileejb.PASSWD`) | bcrypt/argon2 hash; migration script hashes all existing passwords |
| Credit Cards | **CRITICAL: Plaintext** (`accountprofileejb.CREDITCARD`) | Tokenized via a dedicated vault (HashiCorp Vault); only tokens stored in DB |
| PII (name, address, email) | Plaintext | AES-256-GCM column-level encryption; encryption keys in Vault |
| Financial data (balances, order amounts) | Plaintext | Encrypted at rest via PostgreSQL TDE; integrity protected via HMAC |
| Quote data | Plaintext | No encryption needed (public market data) |

---

## 5. Security Architecture & Threat Model

### 5.1 Authentication & Authorization

#### 5.1.1 External Authentication (User → API Gateway)

- **OAuth 2.0 / OpenID Connect** with the Account Service as the Identity Provider
- JWT access tokens (short-lived, 15 min) + opaque refresh tokens (stored server-side, 7 days)
- **MFA** for high-value operations (withdrawals, profile changes)
- Token structure:
  ```json
  {
    "sub": "user123",
    "iss": "account-service",
    "aud": "daytrader-api",
    "exp": 1679500000,
    "scope": ["trade", "portfolio:read", "account:self"],
    "region": "EU-West"
  }
  ```

#### 5.1.2 Service-to-Service Authentication

- **mTLS** via Istio service mesh — all inter-service communication encrypted and mutually authenticated
- **SPIFFE IDs** for service identity (e.g., `spiffe://daytrader.io/ns/prod/sa/order-service`)
- Istio `AuthorizationPolicy` to enforce which services can call which endpoints:
  ```yaml
  apiVersion: security.istio.io/v1
  kind: AuthorizationPolicy
  metadata:
    name: order-service-policy
  spec:
    selector:
      matchLabels:
        app: order-service
    rules:
    - from:
      - source:
          principals: ["cluster.local/ns/prod/sa/api-gateway"]
      to:
      - operation:
          methods: ["POST"]
          paths: ["/api/orders/buy", "/api/orders/sell"]
    - from:
      - source:
          principals: ["cluster.local/ns/prod/sa/settlement-adapter"]
      to:
      - operation:
          methods: ["GET"]
          paths: ["/api/orders/completed/*"]
  ```

#### 5.1.3 Authorization Model

- **RBAC** with fine-grained policies:
  - `trader` role: can buy/sell own portfolio, view own account
  - `admin` role: can run benchmarks, reset trades, view all accounts
  - `market-maker` role: can update quote prices (for simulation)
  - `settlement-service` role: can read completed orders, adjust balances
- **Resource-level authorization**: Every request must verify `request.userID == resource.ownerID` — the current monolith has **no such check** (any authenticated user could theoretically access any other user's data by guessing account/holding IDs)

### 5.2 Threat Model (STRIDE Analysis)

| Threat | Category | Attack Surface | Mitigation |
|---|---|---|---|
| Credential theft via plaintext password storage | **Information Disclosure** | Account DB | Hash passwords with argon2id; enforce password complexity |
| Credit card exposure | **Information Disclosure** | Account DB, logs, backups | Tokenize via Vault; never log card numbers |
| Password in error messages | **Information Disclosure** | Application logs, error responses | Remove passwords from all exception messages and logs |
| IDOR on holdings/orders | **Elevation of Privilege** | Order/Portfolio REST APIs | Enforce ownership checks: `holding.account.userID == jwt.sub` |
| Order manipulation (buy on another user's account) | **Spoofing / Tampering** | Order Service API | Extract userID exclusively from JWT token, never from request body |
| Quote price manipulation | **Tampering** | Quote Service write API | Restrict `updateQuotePriceVolume` to `market-maker` role only; add rate limiting |
| Replay attacks on order submissions | **Tampering** | Order Service | Idempotency keys on all mutating operations |
| Man-in-the-middle on inter-service calls | **Information Disclosure / Tampering** | Service mesh | mTLS enforced via Istio `PeerAuthentication` STRICT mode |
| Settlement file tampering | **Tampering** | COBOL integration file exchange | HMAC-SHA256 signatures on settlement files; GPG encryption in transit |
| DDoS on quote streaming | **Denial of Service** | WebSocket/Kafka endpoints | Rate limiting at API gateway; connection limits per client |
| SQL injection via quote symbol | **Tampering** | Quote Service (native query `quoteForUpdate`) | Parameterize all queries; input validation regex `^[A-Z]{1,10}$` |
| Kafka message forgery | **Spoofing** | Order queue, quote topic | Kafka ACLs; message signing; SASL_SSL authentication |
| Cross-region data leak (GDPR) | **Information Disclosure** | Multi-region replication | Istio-enforced network policies; data classification labels |
| Admin function abuse (resetTrade) | **Elevation of Privilege** | Admin/benchmark endpoints | Separate admin namespace; require additional MFA; audit logging |

### 5.3 API Gateway Security Controls

- **Rate Limiting**: Per-user and per-IP rate limits (e.g., 100 req/min for quotes, 10 req/min for orders)
- **WAF Rules**: OWASP CRS ruleset; block SQL injection, XSS, path traversal
- **Request Validation**: OpenAPI schema validation at the gateway; reject malformed requests before they reach services
- **CORS**: Strict origin whitelist; no wildcard origins
- **Security Headers**: HSTS, CSP, X-Content-Type-Options, X-Frame-Options on all responses
- **Bot Detection**: CAPTCHA on registration; fingerprinting on login

### 5.4 Secrets Management

- **HashiCorp Vault** for all secrets (DB credentials, API keys, encryption keys, JWT signing keys)
- Kubernetes CSI secrets driver to inject secrets as ephemeral volumes — never as environment variables
- Automatic rotation of:
  - DB credentials (every 24 hours)
  - JWT signing keys (every 7 days, with 14-day validation window for old keys)
  - mTLS certificates (every 24 hours via Istio Citadel)
- **No secrets in container images, ConfigMaps, or Git repositories**

### 5.5 Audit & Accountability

- **Immutable audit log** for all security-relevant events:
  - Login/logout (success and failure)
  - Registration
  - Password changes
  - Buy/sell orders
  - Account balance changes
  - Admin operations (resetTrade, createQuote)
  - Settlement file generation/processing
- Audit events published to a dedicated Kafka topic → stored in append-only storage (S3 with Object Lock)
- Each audit event includes: timestamp, actor (userID or serviceID), action, resource, outcome, trace ID, source IP
- **Retention**: 7 years for financial transactions (regulatory requirement); GDPR-compliant deletion of PII fields via pseudonymization

---

## 6. GDPR Compliance Architecture

### 6.1 Data Residency

- **EU User Data** (accounts where `region == EU`) must reside in the EU-West data center
- Account Service primary database for EU users: **PostgreSQL in EU-West** (e.g., `eu-west-1`)
- Order and Portfolio data for EU users: co-located in EU-West
- Quote data: global (not PII) — replicated to all regions

### 6.2 Data Classification

| Field | Classification | Residency Constraint | Encryption |
|---|---|---|---|
| userID | PII | Region-bound | Column-encrypted |
| fullName | PII | Region-bound | Column-encrypted |
| address | PII | Region-bound | Column-encrypted |
| email | PII | Region-bound | Column-encrypted |
| creditCard | Sensitive PII | Region-bound | Tokenized (Vault) |
| password | Credential | Region-bound | Hashed (argon2id) |
| accountID | Pseudonymous ID | Cross-region OK | Not encrypted |
| balance | Financial | Region-bound | TDE |
| orderID, orderType, quantity, price | Financial/Transactional | Region-bound for EU users | TDE |
| symbol, companyName, price, volume | Public market data | Global | Not encrypted |

### 6.3 Right to Erasure Implementation

When a user exercises their right to erasure:

1. **Account Service** receives the deletion request, verifies identity (MFA required)
2. **Erasure Orchestrator** (within Account Service) publishes a `UserDeletionRequested` event to Kafka with the user's `accountID`
3. Each subscribing service processes the event:
   - **Account Service**: Pseudonymizes PII (replace name/address/email with hashes), deletes credentials, marks account as `deleted`
   - **Order Service**: Pseudonymizes order records (retain for regulatory period but strip PII linkage)
   - **Portfolio Service**: Removes all holdings (already closed if account is being deleted)
   - **Settlement Adapter**: Pseudonymizes settlement records
4. Each service publishes a `UserDeletionCompleted` event
5. **Account Service** confirms all services have completed within the 30-day GDPR window
6. **Audit**: The erasure itself is logged (without PII) for compliance proof

### 6.4 Data Subject Access Requests (DSAR)

- Account Service acts as the aggregation point
- On DSAR request: queries each service for data associated with the `accountID`, compiles a portable data package (JSON)
- Rate-limited to prevent abuse (1 DSAR per user per 30 days)

### 6.5 Cross-Region Data Flow Controls

- Istio `NetworkPolicy` prevents EU-region pods from sending PII to non-EU endpoints
- Data classification labels in Kafka message headers; consumers validate region compliance before processing
- **Audit trail** on all cross-region data flows

---

## 7. Real-Time Market Data Streaming

### 7.1 Architecture

```
Quote Service ──► Kafka Topic: quote.updates ──► Regional Kafka MirrorMaker
                                                      │
                                          ┌───────────┼───────────┐
                                          ▼           ▼           ▼
                                    US-East       EU-West       APAC
                                    Consumer      Consumer      Consumer
                                       │             │            │
                                    Redis Cache   Redis Cache   Redis Cache
                                       │             │            │
                                    WebSocket     WebSocket     WebSocket
                                    Gateway       Gateway       Gateway
                                       │             │            │
                                    Clients       Clients       Clients
```

### 7.2 Latency Budget (<100ms intra-region)

| Hop | Target Latency |
|-----|---------------|
| Quote Service → Kafka publish | <5ms |
| Kafka → Regional MirrorMaker | <30ms (cross-region) |
| MirrorMaker → Regional consumer | <5ms |
| Consumer → Redis cache update | <2ms |
| Redis → WebSocket push to client | <10ms |
| **Total intra-region** | **<52ms** |

### 7.3 Security Controls for Streaming

- **Kafka**: SASL_SSL with mutual TLS; ACLs restrict producers (only Quote Service) and consumers (only authorized regional services)
- **WebSocket Gateway**: JWT authentication on connection upgrade; per-client rate limiting
- **Data integrity**: Each quote update message includes an HMAC-SHA256 signature; consumers verify before processing
- **Anti-spoofing**: WebSocket connections validated against the API Gateway's session; no direct WebSocket connections to regional services

---

## 8. Legacy COBOL Settlement Integration

### 8.1 Adapter Architecture

```
Order Service ──(gRPC)──► Settlement Adapter ──(cron)──► File Generator
                                                              │
                                                    ┌─────────▼──────────┐
                                                    │ SFTP / MQ Drop Zone│
                                                    │ (fixed-width files)│
                                                    └─────────┬──────────┘
                                                              │
                                                    ┌─────────▼──────────┐
                                                    │ COBOL Settlement   │
                                                    │ System (Legacy)    │
                                                    └─────────┬──────────┘
                                                              │
                                                    ┌─────────▼──────────┐
                                                    │ Response File      │
                                                    └─────────┬──────────┘
                                                              │
                                              Settlement Adapter ◄─(poll)─┘
                                                    │
                                              Account Service (balance adjustments)
```

### 8.2 Settlement File Format

Fixed-width file with header, detail, and trailer records:
- **Header**: File date, sequence number, record count, HMAC signature
- **Detail**: Order ID (20), Account ID (15), Symbol (10), Type (4), Quantity (12), Price (12), Total (15), Status (8)
- **Trailer**: Record count, total value checksum

### 8.3 Security Controls

- **File integrity**: HMAC-SHA256 computed over all detail records; included in header; COBOL system validates
- **File encryption**: GPG encryption with the COBOL system's public key before transfer
- **Transport**: SFTP with SSH key authentication; no password auth; IP whitelist
- **Reconciliation**: Settlement Adapter compares response file against sent file; alerts on any discrepancy
- **Audit**: Every file generation, transfer, and processing event logged with checksums
- **Access control**: Settlement Adapter runs in its own Kubernetes namespace with a dedicated service account; no other service can access the SFTP credentials
- **VULNERABILITY NOTE**: Fixed-width file parsing is susceptible to buffer/field overflow attacks — implement strict field-length validation on all inbound response files

---

## 9. Deployment & Infrastructure

### 9.1 Kubernetes Architecture

```
Kubernetes Cluster (per region)
├── Namespace: daytrader-prod
│   ├── Account Service (Deployment, HPA, PDB)
│   ├── Quote Service (Deployment, HPA, PDB)
│   ├── Order Service (Deployment, HPA, PDB)
│   ├── Portfolio Service (Deployment, HPA, PDB)
│   └── Settlement Adapter (CronJob + Deployment)
├── Namespace: daytrader-infra
│   ├── Kafka (Strimzi operator)
│   ├── Redis (Sentinel)
│   └── PostgreSQL (CloudNativePG operator)
├── Namespace: daytrader-observability
│   ├── OpenTelemetry Collector
│   ├── Jaeger
│   └── Prometheus + Grafana
├── Namespace: daytrader-security
│   ├── HashiCorp Vault
│   ├── cert-manager
│   └── OPA Gatekeeper
└── Namespace: istio-system
    └── Istio control plane
```

### 9.2 Service Mesh Configuration

```yaml
# Enforce mTLS cluster-wide
apiVersion: security.istio.io/v1
kind: PeerAuthentication
metadata:
  name: default
  namespace: daytrader-prod
spec:
  mtls:
    mode: STRICT
---
# Circuit breaker for Order Service
apiVersion: networking.istio.io/v1
kind: DestinationRule
metadata:
  name: order-service-cb
spec:
  host: order-service
  trafficPolicy:
    connectionPool:
      tcp:
        maxConnections: 100
      http:
        h2UpgradePolicy: DEFAULT
        http1MaxPendingRequests: 50
        http2MaxRequests: 100
    outlierDetection:
      consecutive5xxErrors: 3
      interval: 30s
      baseEjectionTime: 60s
      maxEjectionPercent: 50
```

### 9.3 Health Checks

Each service implements:
- **Liveness probe**: `/health/live` — basic process health
- **Readiness probe**: `/health/ready` — database connectivity, Kafka connectivity, dependency availability
- **Startup probe**: `/health/started` — longer timeout for initial DB migration

### 9.4 Distributed Tracing

- **OpenTelemetry SDK** integrated into each service
- Trace context propagated via W3C Trace Context headers (`traceparent`, `tracestate`)
- Istio automatically injects trace headers for service mesh traffic
- **Sensitive data exclusion**: Trace spans must NOT include passwords, credit card numbers, or PII in attributes
- Trace data retention: 30 days; PII-containing span attributes are stripped before export

### 9.5 Container Security

- **Base images**: Distroless or Alpine-based; no shell in production containers
- **Non-root execution**: All containers run as non-root user (UID 1000)
- **Read-only root filesystem**: Writable only for `/tmp` and designated data volumes
- **Security contexts**:
  ```yaml
  securityContext:
    runAsNonRoot: true
    readOnlyRootFilesystem: true
    allowPrivilegeEscalation: false
    capabilities:
      drop: ["ALL"]
    seccompProfile:
      type: RuntimeDefault
  ```
- **Image scanning**: Trivy scan in CI/CD pipeline; block deployment of images with CRITICAL/HIGH CVEs
- **Pod Security Standards**: Enforce `restricted` policy via OPA Gatekeeper
- **Network Policies**: Default-deny ingress/egress per namespace; explicit allowlists per service

---

## 10. Zero-Downtime Migration Sequencing

### Phase 0: Preparation (Weeks 1-4)

**Security remediation in the monolith (do this FIRST):**

1. **Hash all passwords**: Add argon2id hashing to `AccountProfileDataBean`; run migration script to hash existing passwords; update `login()` to compare hashes
2. **Tokenize credit cards**: Integrate Vault; replace plaintext credit card storage with tokens
3. **Remove passwords from logs/errors**: Fix `AccountDataBean.login()` error message; fix `TradeSLSBBean.login()` trace logging
4. **Add input validation**: Symbol regex `^[A-Z0-9.]{1,10}$`; userID length limits; quantity positive-number validation

**Infrastructure setup:**
5. Deploy Kubernetes clusters in US-East, EU-West, APAC
6. Deploy Istio service mesh, Vault, Kafka, monitoring stack
7. Set up CI/CD pipelines with security scanning gates
8. Establish Debezium CDC from monolith database

### Phase 1: Extract Quote Service (Weeks 5-8)

**Why first**: Lowest coupling to other domains; highest read volume; easiest to validate independently.

1. Create Quote Service with its own PostgreSQL + Redis cache
2. Implement REST/gRPC API matching `getQuote`, `getAllQuotes`, `getMarketSummary`
3. Use Debezium CDC to sync `quoteejb` table from monolith → Quote Service DB
4. Deploy API Gateway routing: `/api/quotes/*` → Quote Service; all other routes → monolith
5. Implement Kafka-based quote streaming to regional data centers
6. **Shadow testing**: Run both paths in parallel; compare responses for 2 weeks
7. **Cutover**: Switch read traffic to Quote Service; monolith's `updateQuotePriceVolume` publishes to Kafka, Quote Service consumes

**Security milestone**: mTLS between API Gateway and Quote Service; rate limiting on quote endpoints.

### Phase 2: Extract Account Service (Weeks 9-14)

**Why second**: Required for authentication/authorization of all other services.

1. Create Account Service with its own PostgreSQL (EU-West primary for EU users)
2. Implement OAuth2/OIDC endpoints; JWT token issuance
3. Migrate `accountejb` and `accountprofileejb` data with hashed passwords and tokenized credit cards
4. **Dual-write period**: Monolith and Account Service both write to synced databases
5. Implement GDPR erasure orchestrator
6. Route `/api/accounts/*`, `/api/auth/*` → Account Service
7. Update API Gateway to validate JWTs from Account Service

**Security milestone**: All API endpoints require JWT authentication; RBAC policies enforced.

### Phase 3: Extract Portfolio Service (Weeks 15-18)

1. Create Portfolio Service with its own PostgreSQL
2. Migrate `holdingejb` data; replace account FK with `accountID` reference (resolved via Account Service API)
3. Route `/api/portfolio/*` → Portfolio Service
4. Implement ownership validation (`jwt.sub == holding.ownerAccountID`)

**Security milestone**: IDOR protection on all portfolio endpoints.

### Phase 4: Extract Order Service (Weeks 19-24)

**Why last among core services**: Highest coupling; depends on Account, Quote, and Portfolio services.

1. Create Order Service with its own PostgreSQL
2. Implement Saga orchestrator for buy/sell operations
3. Replace JMS `TradeBrokerQueue` with Kafka topic `orders.commands`
4. Migrate `orderejb` data
5. Route `/api/orders/*` → Order Service
6. Implement idempotency keys for buy/sell operations
7. **Extensive testing**: Financial accuracy validation; edge cases (concurrent buy/sell, insufficient funds, invalid symbols)

**Security milestone**: Saga compensating transactions tested; order integrity guaranteed; audit logging complete.

### Phase 5: Settlement Adapter (Weeks 25-28)

1. Deploy Settlement Adapter in its own namespace
2. Implement fixed-width file generation from Order Service data
3. Implement SFTP transfer with GPG encryption
4. Test end-to-end with COBOL system in staging
5. Run parallel settlement (legacy + new adapter) for 2 weeks

**Security milestone**: File integrity verification; SFTP key rotation; reconciliation alerting.

### Phase 6: Decommission Monolith (Weeks 29-32)

1. Remove all traffic routing to monolith
2. Keep monolith in standby for 4 weeks (emergency rollback)
3. Archive monolith database
4. Decommission monolith infrastructure
5. Final security audit and penetration test

---

## 11. Risk Mitigation

### 11.1 Technical Risks

| Risk | Probability | Impact | Mitigation |
|---|---|---|---|
| Data inconsistency during saga | Medium | High | Extensive integration tests; compensating transaction validation; reconciliation jobs |
| Latency increase from network hops | Medium | Medium | gRPC for internal communication; Redis caching; connection pooling |
| CDC lag during migration | Low | High | Monitor Debezium lag; circuit-break writes if lag > threshold |
| Kafka message loss | Low | Critical | Kafka replication factor 3; acks=all; idempotent producers |
| Cross-region network partition | Low | High | Regional failover; quote cache degradation mode; queue buffering |

### 11.2 Security Risks

| Risk | Probability | Impact | Mitigation |
|---|---|---|---|
| JWT key compromise | Low | Critical | Short expiry; key rotation; revocation list; Vault-managed keys |
| Insider threat (service impersonation) | Low | Critical | mTLS with SPIFFE; strict Istio `AuthorizationPolicy`; audit all service calls |
| Supply chain attack (compromised dependency) | Medium | High | Dependency scanning (Snyk/Dependabot); pinned dependencies; reproducible builds |
| Secrets leak in logs/traces | Medium | High | Structured logging with PII scrubbing; OpenTelemetry sanitization processors |
| Settlement file interception | Low | Critical | GPG encryption; SFTP; file integrity HMAC |
| GDPR violation (cross-region data leak) | Low | Critical | Network policies; data classification; automated compliance testing |

### 11.3 Rollback Strategy

Each phase has an independent rollback plan:
- **API Gateway routing** can be reverted to the monolith within minutes
- **Database CDC** ensures monolith DB stays in sync during the coexistence period
- **Feature flags** control which backend (monolith vs. microservice) serves each request
- **Canary deployments**: New service versions rolled out to 5% → 25% → 50% → 100% of traffic

---

## 12. Security Audit Checklist

### Pre-Migration (Phase 0)

- [ ] All passwords hashed with argon2id (cost factor ≥ 3)
- [ ] All credit cards tokenized via Vault
- [ ] Passwords removed from all log statements and error messages
- [ ] Input validation added to all user-facing parameters
- [ ] Native SQL queries parameterized (especially `quoteForUpdate`)
- [ ] Vulnerability scan of all existing dependencies

### Per-Service (Each Phase)

- [ ] mTLS enabled (Istio `PeerAuthentication: STRICT`)
- [ ] `AuthorizationPolicy` restricts callers to known services
- [ ] JWT validation on all external endpoints
- [ ] Resource-level authorization (ownership checks) on all data access
- [ ] No secrets in environment variables or ConfigMaps
- [ ] Container security context applied (non-root, read-only FS, no privilege escalation)
- [ ] Health check endpoints implemented (liveness, readiness, startup)
- [ ] Circuit breaker configured (Istio `DestinationRule`)
- [ ] Rate limiting applied at API Gateway
- [ ] OpenTelemetry tracing integrated (PII excluded from spans)
- [ ] Structured audit logging for all mutating operations
- [ ] Database connection uses SSL; credentials rotated via Vault
- [ ] Network policies restrict egress to known dependencies only
- [ ] Container image scanned for CVEs; no CRITICAL/HIGH vulnerabilities
- [ ] API documented with OpenAPI spec; request/response validation enabled

### GDPR-Specific

- [ ] EU user data stored exclusively in EU-West region
- [ ] Right to erasure flow tested end-to-end
- [ ] DSAR aggregation tested across all services
- [ ] Cross-region data flow audit enabled
- [ ] Data retention policies configured and automated
- [ ] Privacy Impact Assessment completed

### Post-Migration

- [ ] Penetration test conducted by independent security firm
- [ ] Chaos engineering exercises (service failure, network partition, key rotation)
- [ ] Incident response runbook created for each service
- [ ] Security monitoring dashboards operational
- [ ] Monolith fully decommissioned; no orphaned infrastructure
- [ ] All legacy database backups encrypted and access-logged
