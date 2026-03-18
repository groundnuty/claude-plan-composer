# Plan

# DayTrader 7 Monolith-to-Microservices Migration Plan
## Security-Focused Architecture Review

**Version**: 1.0
**Date**: 2026-03-18
**Scope**: Apache DayTrader 7 — full decomposition with security threat analysis

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Current Architecture & Threat Surface](#2-current-architecture--threat-surface)
3. [Service Decomposition](#3-service-decomposition)
4. [Data Strategy & GDPR Compliance](#4-data-strategy--gdpr-compliance)
5. [Zero-Downtime Migration: Strangler Fig Approach](#5-zero-downtime-migration-strangler-fig-approach)
6. [Real-Time Streaming Architecture](#6-real-time-streaming-architecture)
7. [COBOL Settlement Adapter](#7-cobol-settlement-adapter)
8. [Kubernetes & Istio Deployment Architecture](#8-kubernetes--istio-deployment-architecture)
9. [Security Architecture: Confidentiality, Integrity, Authentication & Accountability](#9-security-architecture-confidentiality-integrity-authentication--accountability)
10. [Attack Surface Analysis & Risk Mitigation](#10-attack-surface-analysis--risk-mitigation)
11. [Observability & Distributed Tracing](#11-observability--distributed-tracing)
12. [Implementation Sequencing](#12-implementation-sequencing)
13. [Risk Register](#13-risk-register)
14. [Open Issues & Recommendations](#14-open-issues--recommendations)

---

## 1. Executive Summary

This plan describes an incremental, security-first migration of Apache DayTrader 7 from a Java EE 7 monolith to independently deployable microservices running on Kubernetes with Istio service mesh. The migration uses the **Strangler Fig pattern** to ensure zero downtime throughout all phases.

### Key Decisions

| Concern | Decision |
|---|---|
| Migration pattern | Strangler Fig via Istio virtual services (traffic shifting) |
| Service identity | Istio mTLS with SPIFFE/SPIRE for workload identity |
| Data isolation | Per-service database (PostgreSQL) + event streaming (Kafka) |
| GDPR | EU tenant data pinned to EU-West cluster; crypto-erasure for event store |
| COBOL bridge | Settlement Adapter Service — Kubernetes CronJob + file exchange via encrypted SFTP |
| API gateway | Istio ingress gateway + OPA (Open Policy Agent) for fine-grained authz |
| Secrets | HashiCorp Vault with Kubernetes Auth Method; no secrets in etcd |
| Observability | OpenTelemetry Collector → Jaeger (tracing) + Prometheus/Grafana + SIEM |

### Security Posture Summary

The plan enforces **Zero Trust** at every layer: network (mTLS everywhere), identity (SPIFFE), authorization (OPA policies), data (encryption at rest + in transit + crypto-erasure), and audit (tamper-evident NDJSON audit trail forwarded to SIEM). Critical gaps in the **current monolith** (shared DB, no service isolation, no audit log per operation) are closed by the migration itself.

---

## 2. Current Architecture & Threat Surface

### 2.1 Monolith Module Map

```
sample.daytrader7 (root)
└── daytrader-ee7 (parent POM)
    ├── daytrader-ee7-ejb       ← EJBs: TradeBean, TradeSLSBBean, AccountBean, QuoteBean
    ├── daytrader-ee7-web       ← Servlets, JSPs, REST (JAX-RS), WebSocket
    └── daytrader-ee7-wlpcfg    ← Liberty server.xml, datasources, JMS queues
```

All modules deploy to a single Liberty server. A single relational database (DB2 or Derby) holds all tables: `ACCOUNTPROFILE`, `ACCOUNT`, `HOLDING`, `ORDER`, `QUOTE`, `KEYGEANTABLE`.

### 2.2 Current Security Gaps (flagged for migration closure)

| # | Gap | CIA Impact | Severity |
|---|---|---|---|
| G-01 | Single DB credential for all EJBs — no per-domain isolation | C, I | Critical |
| G-02 | No service-to-service authentication — EJBs call each other via local JNDI with no identity propagation | A (Authentication) | High |
| G-03 | `ACCOUNTPROFILE` PII co-mingled with trading data in same schema | C, GDPR | High |
| G-04 | REST endpoints (JAX-RS) rely on container-managed security only; no token-based authz | A, I | High |
| G-05 | No row-level encryption on sensitive columns (`passwd`, `creditcard`) | C | High |
| G-06 | No audit log for individual trade operations — only server access log | Accountability | High |
| G-07 | Benchmark/admin servlets (`/daytrader/config`, `/daytrader/scenario`) accessible if misconfigured | C, I | Medium |
| G-08 | Session tokens use Liberty default (no rotation, no binding) | A | Medium |
| G-09 | JMS queues unencrypted, no consumer authentication | C, I | Medium |
| G-10 | No circuit breaker — a DB slowdown cascades to the entire app | Availability | Medium |

---

## 3. Service Decomposition

### 3.1 Domain-Driven Decomposition

Based on DDD bounded contexts aligned to the DayTrader business domains:

```
┌─────────────────────────────────────────────────────────────────────┐
│                        API Gateway (Istio Ingress + OPA)            │
└────────┬────────┬────────┬────────┬────────┬────────────────────────┘
         │        │        │        │        │
    ┌────▼──┐ ┌───▼───┐ ┌──▼───┐ ┌──▼──┐ ┌──▼──────────┐
    │Account│ │ Quote │ │Order │ │Port-│ │  Market Sim  │
    │Service│ │Service│ │Svc   │ │folio│ │  Service     │
    └───────┘ └───────┘ └──────┘ │Svc  │ └──────────────┘
                                  └─────┘
         │        │        │        │        │
    ┌────▼────────▼────────▼────────▼────────▼────────────┐
    │              Event Bus (Apache Kafka)                 │
    └────────────────────────────┬────────────────────────┘
                                  │
                        ┌─────────▼──────────┐
                        │  Settlement Adapter │
                        │  (COBOL Bridge)     │
                        └────────────────────┘
```

### 3.2 Service Descriptions

#### Account Service
- **Responsibility**: User registration, authentication, profile management, password management
- **Owns**: `ACCOUNTPROFILE`, `ACCOUNT` tables → migrated to `account-db` (PostgreSQL)
- **GDPR Owner**: Handles Right-to-Erasure for EU users; issues crypto-erasure tokens
- **Key APIs**: `POST /accounts`, `GET /accounts/{userId}`, `PUT /accounts/{userId}`, `DELETE /accounts/{userId}` (erasure), `POST /auth/login`, `POST /auth/logout`
- **Security note**: PII storage isolated here only — all other services receive user IDs (opaque references), never PII fields

#### Quote Service
- **Responsibility**: Real-time stock price lookup, market data streaming
- **Owns**: `QUOTE` table → `quote-db` (PostgreSQL) + Redis cache per region
- **Scaling target**: Horizontal scale-out; highest read traffic (99th percentile SLA: <50ms per region)
- **Key APIs**: `GET /quotes/{symbol}`, `GET /quotes?symbols=[]`, WebSocket `/quotes/stream`
- **Regional note**: Read replicas in all 3 regions; canonical writes in US-East only

#### Order Service
- **Responsibility**: Buy/sell order submission, order lifecycle, trade execution
- **Owns**: `ORDER` table → `order-db`
- **GDPR Owner**: Trading history for EU users must stay in EU-West; cross-region sync forbidden for EU orders
- **Key APIs**: `POST /orders`, `GET /orders/{orderId}`, `GET /orders?userId=&status=`
- **Security note**: Financial write path — requires idempotency keys, dual-write prevention, strict authz

#### Portfolio Service
- **Responsibility**: Holdings management, P&L calculation, balance tracking
- **Owns**: `HOLDING` table, account balance denormalization → `portfolio-db`
- **GDPR Owner**: Holdings data for EU users pinned to EU-West
- **Key APIs**: `GET /portfolio/{userId}`, `GET /portfolio/{userId}/holdings`

#### Market Simulation Service
- **Responsibility**: Automated trading simulation, price updates, benchmark load generation
- **Owns**: No persistent state (stateless); drives Quote + Order services
- **Security note**: Must be isolated from production namespace; benchmark endpoints NEVER exposed externally

#### Settlement Adapter Service
- **Responsibility**: Bridge between microservices and COBOL settlement batch system
- **Owns**: `settlement-db` for audit/reconciliation; file staging area (encrypted PVC)
- **Schedule**: End-of-day CronJob
- **Details**: See Section 7

### 3.3 Service Ownership Matrix

| Service | DB | Kafka Topics (produces) | Kafka Topics (consumes) |
|---|---|---|---|
| Account | account-db | `user.registered`, `user.deleted`, `user.updated` | — |
| Quote | quote-db | `quote.updated` | — |
| Order | order-db | `order.created`, `order.completed`, `order.cancelled` | `quote.updated` |
| Portfolio | portfolio-db | `portfolio.updated` | `order.completed`, `user.deleted` |
| Market Sim | (stateless) | `order.created` (simulated) | `quote.updated` |
| Settlement Adapter | settlement-db | `settlement.initiated`, `settlement.confirmed` | `order.completed` |

---

## 4. Data Strategy & GDPR Compliance

### 4.1 Database-per-Service

Each service owns its schema; no cross-service DB joins. Inter-service reads use:
1. **Synchronous**: REST/gRPC for latency-sensitive lookups (e.g., Order Service validating account balance via Account Service)
2. **Asynchronous**: Kafka events for eventual consistency (e.g., Portfolio Service updates on `order.completed`)

**Migration path**: Use the Strangler Fig façade to dual-write to both the monolith DB and the new per-service DB during transition, with the façade validating consistency. Cut over once divergence is zero for 7 consecutive days.

### 4.2 GDPR Data Residency

```
┌─────────────────────┐    ┌──────────────────────┐    ┌─────────────────────┐
│     US-East          │    │      EU-West           │    │       APAC           │
│  (primary writes)    │    │  (EU data sovereign)   │    │  (APAC read replica) │
│                      │    │                        │    │                      │
│  account-db (non-EU) │    │  account-db-eu         │    │  quote-db-apac (RO)  │
│  order-db (non-EU)   │    │  order-db-eu           │    │  No PII stored        │
│  portfolio-db        │    │  portfolio-db-eu       │    │                      │
│  quote-db (primary)  │    │  quote-db-eu (replica) │    │                      │
└─────────────────────┘    └──────────────────────┘    └─────────────────────┘
```

**Rules enforced at the API gateway layer**:
- Requests with `X-User-Region: EU` are routed to EU-West cluster for all writes
- Non-EU personal data NEVER flows to EU-West (only quote market data may replicate)
- EU personal data NEVER flows to US-East or APAC

**Implementation**: Istio `VirtualService` with header-based routing + Kubernetes namespace labels for geo-fencing. OPA policy enforces at the data layer: Account Service checks `user.region` before any cross-region write.

### 4.3 Right to Erasure (GDPR Article 17)

**Challenge**: Kafka event store is append-only; events referencing PII cannot be deleted naively.

**Strategy: Crypto-Erasure**

1. On account creation, generate a per-user **data encryption key (DEK)** via HashiCorp Vault
2. All PII fields in Kafka event payloads are encrypted with the user's DEK before publishing
3. On erasure request:
   - Account Service marks the account `status=DELETED` in `account-db`
   - Vault DEK is revoked and deleted (crypto-erasure — data becomes unreadable)
   - `user.deleted` event published to Kafka (no PII in payload, only opaque `userId`)
   - Portfolio Service and Order Service consume `user.deleted` and purge their EU-pinned records from their DBs
   - Settlement Adapter queues a COBOL-side erasure file for the end-of-day batch
4. **Erasure proof**: Vault audit log + `user.deleted` event timestamp constitute the erasure record
5. **Backup handling**: PostgreSQL PITR backups encrypted; retention policy set to 30 days max for EU DBs; backup decryption keys rotated after each restore test

**⚠️ Security Flag (SF-01)**: Erasure must propagate to ALL services that hold a copy of user data, including the Settlement Adapter's reconciliation DB and any cold-storage analytics exports. A **Data Flow Register** (DFR) is a required deliverable before go-live; any new service adding PII storage must update the DFR and pass a GDPR review gate.

**⚠️ Security Flag (SF-02)**: Redis caches in Quote Service may hold query results that include user-specific watchlists. Cache entries must be tagged by `userId` and invalidated on `user.deleted`. Failure to do so leaks PII after erasure.

### 4.4 Data Classification

| Category | Examples | Controls |
|---|---|---|
| PII (GDPR Article 4) | Name, email, address, national ID | AES-256 at rest, EU-residency pin, crypto-erasure DEK |
| Financial data | Account balance, holdings, order history | AES-256 at rest, field-level encryption for balance |
| Market data | Stock quotes, prices | No PII; freely replicable across regions |
| Credentials | Passwords, session tokens | Bcrypt hash (cost 12+), never stored in plaintext |
| Audit logs | Trade audit, access logs | Tamper-evident (WORM append), 7-year retention (MiFID II) |

---

## 5. Zero-Downtime Migration: Strangler Fig Approach

### 5.1 Migration Phases

```
Phase 0: Foundation (Weeks 1–4)
  - Deploy Kubernetes clusters (3 regions), Istio, Vault, Kafka
  - Install observability stack (OTel Collector, Jaeger, Prometheus, Grafana, SIEM)
  - Establish mTLS mesh with monolith as a mesh participant (Istio sidecar injected into Liberty pod)
  - No functional change; purely infrastructure

Phase 1: Quote Service (Weeks 5–8)
  - Extract Quote Service; dual-read from new service + monolith
  - Istio VirtualService: 10% → 50% → 100% traffic shift with automatic rollback on error-rate spike
  - Monolith Quote EJB becomes a thin proxy to Quote Service

Phase 2: Account Service (Weeks 9–14)
  - Extract Account Service with GDPR data separation
  - Implement Vault DEK issuance for EU users
  - Migrate ACCOUNTPROFILE + ACCOUNT tables with dual-write
  - Implement erasure workflow end-to-end

Phase 3: Order Service (Weeks 15–20)
  - Highest risk — financial write path
  - Shadow mode: new Order Service processes requests in parallel, results compared (dark launch)
  - Gradual shift: 1% → 5% → 20% → 100% with financial reconciliation checks at each step

Phase 4: Portfolio + Settlement Adapter (Weeks 21–26)
  - Portfolio Service extracts HOLDING table
  - Settlement Adapter replaces direct COBOL file generation in monolith
  - COBOL bridge tested end-to-end in staging

Phase 5: Market Simulation Service + Decommission (Weeks 27–30)
  - Extract benchmark/simulation into isolated namespace
  - Verify monolith is no longer receiving traffic
  - Decommission Liberty monolith
```

### 5.2 Traffic Management (Istio VirtualService)

```yaml
# Example: Phase 1 Quote Service canary (10% to new service)
apiVersion: networking.istio.io/v1beta1
kind: VirtualService
metadata:
  name: quote-service-canary
spec:
  hosts:
    - quote-service
  http:
    - match:
        - headers:
            x-canary:
              exact: "true"
      route:
        - destination:
            host: quote-service-new
    - route:
        - destination:
            host: quote-service-new
          weight: 10
        - destination:
            host: daytrader-monolith
          weight: 90
```

**Automatic rollback trigger**: Prometheus alert on `http_request_error_rate > 1%` OR `p99_latency > 200ms` for the new service within 5-minute window → Argo Rollouts controller sets weight back to 0% and pages on-call.

### 5.3 Database Migration Safety

- **Expand/Contract pattern**: add new columns in monolith DB first (expand), backfill, switch reads, then drop old columns (contract)
- **Dual-write period**: both monolith EJB and new service write to their respective DBs; a reconciliation job diffs them daily
- **Cut-over gate**: zero reconciliation divergence for 7 consecutive days AND all integration tests green

---

## 6. Real-Time Streaming Architecture

### 6.1 Market Data Streaming (<100ms regional latency)

```
Quote Service (US-East)
    │  publishes quote.updated events
    ▼
Kafka (US-East primary)  ──MirrorMaker2──▶  Kafka (EU-West replica)
                          ──MirrorMaker2──▶  Kafka (APAC replica)
                                  │
                          ┌───────▼──────────────────────┐
                          │  Regional Quote Cache (Redis) │  ← served to WebSocket clients
                          └──────────────────────────────┘
                          Target: event age < 80ms at consumer (20ms headroom)
```

**Latency budget breakdown**:
- Quote update → Kafka publish: ~2ms
- Kafka replication (US-East → EU-West via dedicated link): ~30–50ms
- Consumer → Redis update: ~3ms
- Redis → WebSocket push: ~2ms
- **Total**: ~37–57ms (comfortably < 100ms budget)

**⚠️ Security Flag (SF-03)**: Kafka MirrorMaker2 replication carries market data, NOT user PII. MirrorMaker2 topic replication rules must explicitly whitelist `quote.*` topics and blacklist `user.*`, `order.*`, `portfolio.*` to prevent accidental cross-region PII egress. Enforced via Kafka ACLs (`ALTER CONFIGS` on MirrorMaker2 topic filter) AND Istio egress policy blocking non-whitelisted Kafka broker hostnames from EU-West.

**⚠️ Security Flag (SF-04)**: WebSocket connections carry a JWT bearer token. The Quote Service must validate the JWT on every connection upgrade (not just on HTTP session establishment). Token expiry during a long-lived WebSocket connection must trigger graceful re-authentication, not silent continuation.

### 6.2 Kafka Security Configuration

```
# Required Kafka broker settings
ssl.endpoint.identification.algorithm=https
security.inter.broker.protocol=SASL_SSL
sasl.mechanism.inter.broker.protocol=SCRAM-SHA-512
authorizer.class.name=kafka.security.authorizer.AclAuthorizer
allow.everyone.if.no.acl.found=false   # CRITICAL — deny-by-default

# Per-service ACL examples
kafka-acls --add --allow-principal User:order-service \
  --operation Write --topic order.created
kafka-acls --add --allow-principal User:portfolio-service \
  --operation Read --topic order.completed
```

**⚠️ Security Flag (SF-05)**: `allow.everyone.if.no.acl.found=false` is a **mandatory** setting. The default Kafka behavior (allow all if no ACL) would allow any compromised service to read financial events from other services' topics. This must be verified in CI via a policy-as-code check (e.g., Conftest with OPA policy).

---

## 7. COBOL Settlement Adapter

### 7.1 Architecture

```
Order Service
    │  publishes order.completed events
    ▼
Settlement Adapter Service (Kubernetes CronJob — 17:30 UTC daily)
    │
    ├── 1. Consume today's order.completed events from Kafka
    ├── 2. Build fixed-width settlement file (FW-FILE-v2.3 format)
    │        Field layout: [ACCOUNT_ID(10)][ORDER_ID(15)][SYMBOL(8)][QTY(9)][PRICE(12)][SIDE(1)][DATE(8)]
    ├── 3. Encrypt file: AES-256-GCM, key from Vault, envelope-encrypt with COBOL system's RSA-4096 pub key
    ├── 4. Transfer via SFTP to COBOL host (dedicated SFTP server, key-based auth only)
    ├── 5. Poll for acknowledgment file (up to 4 hours)
    ├── 6. Parse acknowledgment → publish settlement.confirmed or settlement.failed events
    └── 7. Write reconciliation record to settlement-db; alert on settlement.failed
```

### 7.2 File Exchange Security

**⚠️ Security Flag (SF-06)**: The SFTP channel is the highest-risk integration point — it bridges the new cloud-native system with a legacy COBOL host that likely runs on an isolated network with minimal monitoring. Mitigations:

| Control | Implementation |
|---|---|
| Authentication | SFTP key-based auth only; password auth disabled on SFTP server |
| Encryption in transit | SFTP over SSH-2 (AES-256-CTR cipher negotiated); TLS not available on COBOL host |
| Encryption at rest | Settlement file encrypted before transfer (see above); COBOL host decrypts with its private RSA key |
| File integrity | SHA-256 checksum manifest transmitted alongside settlement file; COBOL system validates before processing |
| Access control | Settlement Adapter pod runs with a dedicated ServiceAccount; SFTP credentials stored in Vault (rotated monthly); no other service has access |
| Network isolation | Kubernetes NetworkPolicy restricts egress from `settlement-adapter` namespace to ONLY the COBOL SFTP host IP/port |
| Replay prevention | Settlement file includes a nonce (UUID) + date; COBOL system rejects duplicate nonces within 48h |

**⚠️ Security Flag (SF-07)**: The COBOL settlement system is a **single point of failure and trust**. If the COBOL host is compromised, it can receive and acknowledge fraudulent settlement files. Recommendation: implement a dual-control check — a human reviewer must approve the settlement file summary report before the CronJob sends it (via a Slack/email approval workflow with a 2-hour window before the COBOL batch cutoff).

### 7.3 Reconciliation

The Settlement Adapter reconciles the next morning:
1. Compare settlement.confirmed events to order-db records
2. Flag any orders in `order-db` with status `COMPLETED` but no corresponding settlement confirmation
3. Alert operations team; escalate to manual reconciliation if unresolved after 24h

---

## 8. Kubernetes & Istio Deployment Architecture

### 8.1 Cluster Layout

```
US-East Cluster (primary)         EU-West Cluster (sovereign)        APAC Cluster (read-heavy)
├── namespace: trading-prod        ├── namespace: trading-eu-prod      ├── namespace: trading-apac-prod
│   ├── account-service            │   ├── account-service-eu          │   ├── quote-service-apac
│   ├── quote-service              │   ├── order-service-eu            │   └── (read-only replicas)
│   ├── order-service              │   ├── portfolio-service-eu        │
│   ├── portfolio-service          │   └── (EU-pinned DBs)             │
│   └── settlement-adapter         │                                   │
├── namespace: market-sim          ├── namespace: infra-eu             ├── namespace: infra-apac
├── namespace: infra               │   ├── kafka-eu (replica)          │   ├── kafka-apac (replica)
│   ├── kafka (primary)            │   ├── vault-eu (secondary)        │   └── redis-apac
│   ├── vault (primary)            │   └── istio system                │
│   ├── redis                      │                                   │
│   └── istio system               │                                   │
└── namespace: observability       └── namespace: observability-eu     └── namespace: observability-apac
    ├── jaeger                          (GDPR-compliant log retention)
    ├── prometheus
    ├── grafana
    └── otel-collector
```

### 8.2 Service Health & Resilience

Every service must define:

```yaml
# Liveness probe
livenessProbe:
  httpGet:
    path: /actuator/health/liveness
    port: 8080
  initialDelaySeconds: 30
  periodSeconds: 10

# Readiness probe
readinessProbe:
  httpGet:
    path: /actuator/health/readiness
    port: 8080
  initialDelaySeconds: 20
  periodSeconds: 5

# Startup probe (for JVM warm-up)
startupProbe:
  httpGet:
    path: /actuator/health/startup
    port: 8080
  failureThreshold: 30
  periodSeconds: 10
```

**Circuit Breakers (Istio DestinationRule)**:

```yaml
apiVersion: networking.istio.io/v1beta1
kind: DestinationRule
metadata:
  name: order-service-circuit-breaker
spec:
  host: order-service
  trafficPolicy:
    outlierDetection:
      consecutiveGatewayErrors: 5
      interval: 30s
      baseEjectionTime: 30s
      maxEjectionPercent: 50
    connectionPool:
      tcp:
        maxConnections: 100
      http:
        http1MaxPendingRequests: 100
        http2MaxRequests: 1000
        maxRetries: 3
```

### 8.3 Resource Isolation & Pod Security

```yaml
# Pod Security Standard: restricted
apiVersion: v1
kind: Namespace
metadata:
  name: trading-prod
  labels:
    pod-security.kubernetes.io/enforce: restricted
    pod-security.kubernetes.io/audit: restricted
    pod-security.kubernetes.io/warn: restricted
```

All pods must:
- Run as non-root (`runAsNonRoot: true`)
- Use read-only root filesystem (`readOnlyRootFilesystem: true`)
- Drop ALL Linux capabilities (`capabilities.drop: [ALL]`)
- Disable privilege escalation (`allowPrivilegeEscalation: false`)
- Use a dedicated `ServiceAccount` (no default SA, no automount of SA token unless needed)

---

## 9. Security Architecture: Confidentiality, Integrity, Authentication & Accountability

### 9.1 Confidentiality

**Data at rest**:
- All PostgreSQL databases: encrypted via cloud provider KMS (AES-256) OR TDE if self-hosted
- Kafka topics: broker-level encryption at rest (AES-256); message-level PII fields additionally encrypted with per-user DEK (Vault)
- Redis: TLS in transit; Redis AUTH token rotated monthly; no PII stored in Redis (only market data + session IDs mapping to opaque tokens)
- Kubernetes Secrets: **NOT stored in etcd as base64** — all secrets injected via HashiCorp Vault Agent Injector; etcd encryption at rest enabled for residual secrets

**Data in transit**:
- All service-to-service: Istio mTLS (STRICT mode enforced mesh-wide via `PeerAuthentication` policy)
- All client-to-gateway: TLS 1.3 minimum (TLS 1.0/1.1/1.2 disabled at Istio ingress gateway)
- Kafka: SASL_SSL with TLS 1.3
- SFTP (COBOL bridge): SSH-2 with AES-256 cipher

**⚠️ Security Flag (SF-08)**: During the Strangler Fig migration, the monolith Liberty pod will be added to the Istio mesh. Ensure the Liberty pod's datasource connections (to the shared monolith DB) go through the Istio sidecar egress path so that DB traffic is also covered by mTLS-enforced egress policies. Legacy Liberty HTTP connections to external JMS must be wrapped in a TLS-terminating sidecar during the transition period.

### 9.2 Integrity

**API request integrity**:
- All state-changing requests (POST/PUT/DELETE) require a valid JWT signed with RS256 (Account Service issues JWTs; Quote Service accepts for WebSocket upgrades)
- **Idempotency keys** required on all Order Service write endpoints (`Idempotency-Key: <UUID>` header); duplicate requests within 24h return the original response without re-executing
- **HMAC request signing** for settlement files: SHA-256 HMAC computed over the fixed-width file body, signed with the Settlement Adapter's private key; COBOL system verifies before processing

**Database integrity**:
- All DB writes in Order Service use optimistic locking (`version` column) to prevent lost updates under concurrent access
- Event Sourcing for the Order Service event log (append-only `ORDER_EVENTS` table); projections rebuilt from events, never mutated directly

**⚠️ Security Flag (SF-09)**: The Order Service is the highest-integrity surface — a lost or duplicated order translates directly to financial loss. The idempotency implementation must be tested with chaos engineering (Chaos Monkey / Chaos Mesh) to verify that network retries, Kafka redeliveries, and pod restarts do not produce duplicate orders. This is a **go/no-go criterion** for Phase 3.

### 9.3 Authentication

**External users (traders)**:
- JWT (RS256) issued by Account Service after credential validation (bcrypt, cost 12)
- Token lifetime: 15 minutes (access token), 7 days (refresh token, stored as HttpOnly Secure SameSite=Strict cookie)
- JWT claims include: `sub` (userId), `region` (for geo-routing), `roles` ([trader, admin]), `jti` (unique ID for revocation)
- Token revocation: JWT revocation list in Redis (keyed by `jti`); checked on every request at the API gateway OPA policy

**Service-to-service (internal)**:
- Istio mTLS with SPIFFE identity (`spiffe://cluster.local/ns/trading-prod/sa/order-service`)
- No service uses username/password for inter-service calls
- Vault AppRole for services that need to fetch secrets at startup; AppRole secret IDs are single-use and short-lived (TTL: 5 minutes)

**COBOL bridge authentication**:
- SFTP: ED25519 key pair for the Settlement Adapter pod; public key pre-installed on COBOL SFTP host
- Key rotation: annually via Vault PKI; old key accepted for 48h overlap period

**⚠️ Security Flag (SF-10)**: The Market Simulation Service must use a restricted JWT role (`market-sim`) that is **never authorized** to call the Order Service in production namespaces. Istio `AuthorizationPolicy` must explicitly deny `spiffe://...sa/market-sim-service` from reaching `order-service.trading-prod.svc.cluster.local`. A misconfigured Market Sim flooding the production Order Service with synthetic trades would be a critical availability AND integrity incident.

### 9.4 Accountability (Audit Trail)

**Trading operations audit**:
- Every order creation, modification, cancellation, and settlement confirmation emits a structured audit event to a dedicated Kafka topic `audit.events`
- Audit events include: `timestamp`, `userId`, `action`, `resourceId`, `sourceIP`, `requestId` (OTel trace ID), `outcome`
- The Audit Sink Service (read-only consumer) writes audit events to an **append-only, WORM-compliant** audit store (e.g., AWS S3 Object Lock or PostgreSQL with trigger-enforced immutability)
- Retention: 7 years (MiFID II Article 25 / RTS 24 requirement for financial instrument records)

**Authentication events audit**:
- All login attempts (success and failure), token issuance, token revocation logged to `audit.auth` topic
- Failed login threshold: 10 attempts in 5 minutes → account soft-lock + security alert

**Administrative actions audit**:
- All Kubernetes RBAC changes, Vault policy changes, Kafka ACL changes must be logged to SIEM (Splunk or equivalent)
- GitOps-only changes to production (ArgoCD); no `kubectl apply` directly in production — enforced by OPA Gatekeeper policy

**⚠️ Security Flag (SF-11)**: The audit log pipeline itself is an attack surface. If the Kafka `audit.events` topic ACL allows any service to write to it (not just designated services), an attacker could flood the topic with false audit records or, worse, suppress real ones (by overwriting a keyed compacted topic). The `audit.events` topic must:
1. Use Kafka ACLs so only explicitly listed services can `Write`
2. Use `cleanup.policy=delete` (NOT `compact`) to prevent key-based suppression
3. Have the Audit Sink Service monitor for gaps in audit sequence numbers

---

## 10. Attack Surface Analysis & Risk Mitigation

### 10.1 Attack Surface Map

```
External Attack Surface
├── Istio Ingress Gateway (public-facing)
│   ├── REST API endpoints
│   ├── WebSocket (quote streaming)
│   └── Admin/benchmark endpoints ← MUST be blocked externally
│
├── SFTP endpoint (COBOL bridge)
│   └── Settlement file upload/download
│
Internal Attack Surface (within mesh)
├── Service-to-service APIs
├── Kafka brokers
├── PostgreSQL instances
├── Redis
├── HashiCorp Vault
└── Kubernetes API server
```

### 10.2 Threat Model (STRIDE)

| Threat | Vector | Mitigation |
|---|---|---|
| **Spoofing** — impersonate a service | Stolen service account token | Istio mTLS + SPIFFE identity; short-lived Vault AppRole tokens |
| **Spoofing** — impersonate a user | Stolen JWT | Short-lived access tokens (15min); token revocation list in Redis; device binding (optional) |
| **Tampering** — modify order in transit | MITM between services | mTLS everywhere (STRICT mode); integrity checks in Order Service (optimistic locking + event sourcing) |
| **Tampering** — modify settlement file | Intercept SFTP transfer | File-level HMAC + AES-256 encryption before transmission; COBOL system validates before processing |
| **Repudiation** — deny submitting an order | No tamper-evident log | Immutable audit log (WORM) with OTel trace ID linking request → audit event |
| **Information Disclosure** — PII data leak | Cross-region replication misconfiguration | Kafka ACLs block PII topic replication; OPA authz blocks cross-region PII reads; geo-fencing at network layer |
| **Information Disclosure** — Redis cache leak | Cache contains post-erasure PII | User-tagged cache invalidation on `user.deleted` event (SF-02) |
| **Denial of Service** — flood Order Service | High-volume synthetic orders | Rate limiting at Istio ingress (EnvoyFilter); circuit breaker on Order Service; Market Sim isolated from prod |
| **Denial of Service** — Kafka topic flooding | Malicious producer | Kafka quotas per producer; ACL `Write` only for authorized service principals |
| **Elevation of Privilege** — container escape | Privileged pod | Pod Security Standard: restricted; no privileged containers; read-only rootfs; capability drop ALL |
| **Elevation of Privilege** — RBAC misconfiguration | Overly permissive ClusterRole | OPA Gatekeeper blocks `ClusterRole` with `*` verbs in prod namespaces; least-privilege RBAC audited monthly |

### 10.3 Additional Security Flags

**⚠️ Security Flag (SF-12) — Admin Endpoint Exposure**:
DayTrader's `/daytrader/config` and `/daytrader/scenario` servlets must be completely removed or blocked at the network level before or during Phase 5. These endpoints reset the database and configure benchmark parameters — if accidentally exposed, they would allow unauthenticated data destruction. Istio `AuthorizationPolicy` with `action: DENY` for these paths should be applied from Phase 0 on the monolith pod.

**⚠️ Security Flag (SF-13) — Supply Chain Security**:
All container images must:
- Be built via a CI pipeline (GitHub Actions / Tekton) — no manual `docker push`
- Be signed with Cosign (Sigstore keyless signing)
- Be scanned with Trivy (CRITICAL CVEs block deployment)
- Be admitted via Kubernetes admission webhook (Kyverno policy: deny unsigned images, deny images with CRITICAL CVEs)
- Use a private registry (not Docker Hub) with image pull secrets from Vault

**⚠️ Security Flag (SF-14) — Secret Sprawl During Migration**:
During the Strangler Fig migration, there is a risk that both the monolith and new services hold copies of DB credentials. Enforce: the monolith's `server.xml` datasource passwords are migrated to Vault on Day 1 of Phase 1 (Vault Agent Sidecar injects them at pod startup). Never commit credentials to `server.xml` in version control.

**⚠️ Security Flag (SF-15) — Service-to-Service Authorization Gaps**:
Istio mTLS proves *identity* but not *authorization*. Every service-to-service call must have a corresponding Istio `AuthorizationPolicy` that explicitly allows it. Use `action: ALLOW` policies with the principle of least privilege; the default mesh-wide policy should be `action: DENY` for all unannotated paths:

```yaml
# Mesh-wide deny-all baseline
apiVersion: security.istio.io/v1beta1
kind: AuthorizationPolicy
metadata:
  name: deny-all-baseline
  namespace: trading-prod
spec: {}  # empty spec = deny all
```

Then add explicit ALLOW policies per service pair. This is safer than implicit allow with selective deny.

**⚠️ Security Flag (SF-16) — Kubernetes Secrets in etcd**:
Default Kubernetes Secrets are base64-encoded, not encrypted. Even with etcd encryption at rest enabled, the Vault Agent Injector pattern must be used for all sensitive values. Regularly audit for any `kubectl create secret` usage via RBAC audit logs; OPA Gatekeeper policy should warn (or deny) `Secret` creation outside of designated infra namespaces.

**⚠️ Security Flag (SF-17) — OpenTelemetry Trace Data**:
OTel traces propagate context between services and may inadvertently include sensitive data in span attributes (e.g., full SQL queries with user IDs, HTTP request bodies). Configure OTel SDKs with attribute filtering: exclude `db.statement`, `http.request.body`, `enduser.id` from exported spans. Jaeger must run within the private observability namespace (not publicly exposed); access gated by SSO.

---

## 11. Observability & Distributed Tracing

### 11.1 OpenTelemetry Stack

```
Each service pod
  │  (OTel Java agent auto-instrumentation)
  ▼
OTel Collector (DaemonSet per node)
  ├── Traces → Jaeger (Elasticsearch backend)
  ├── Metrics → Prometheus
  └── Logs → Loki (or Splunk for SIEM-class audit)
```

**Trace propagation**: W3C `traceparent` header; Istio configured to propagate `x-b3-*` headers for compatibility with any legacy Liberty components during migration.

**Key SLIs/SLOs**:

| Service | SLI | SLO |
|---|---|---|
| Quote Service | p99 latency (per region) | < 100ms |
| Order Service | error rate | < 0.1% |
| Order Service | p99 latency | < 500ms |
| Account Service | login success rate | > 99.9% |
| Settlement Adapter | daily settlement completion | > 99.5% |
| API Gateway | availability | > 99.95% |

### 11.2 Security-Relevant Alerting

| Alert | Trigger | Severity |
|---|---|---|
| `AuthBruteForce` | > 10 failed logins for same userId in 5min | P1 |
| `UnexpectedServiceCall` | AuthorizationPolicy DENY triggered | P2 |
| `AuditGap` | Audit sequence number gap detected | P1 |
| `SettlementFileMismatch` | SHA-256 mismatch on settlement acknowledgment | P1 |
| `ErasureIncomplete` | `user.deleted` event not confirmed by Portfolio/Order within 24h | P1 |
| `mTLSDowngrade` | Plain text traffic detected in STRICT-mode namespace | P1 |
| `VaultSealEvent` | Vault sealed (outage risk) | P1 |
| `AdminEndpointAccess` | Request to `/daytrader/config` or `/daytrader/scenario` | P1 |

---

## 12. Implementation Sequencing

### 12.1 Phase Timeline

| Phase | Duration | Services | Key Security Deliverable |
|---|---|---|---|
| 0 — Foundation | Weeks 1–4 | Infrastructure | mTLS mesh-wide; Vault operational; deny-all baseline AuthorizationPolicy; SIEM ingesting |
| 1 — Quote | Weeks 5–8 | Quote Service | Kafka ACLs; WebSocket JWT validation; Redis PII exclusion verified |
| 2 — Account | Weeks 9–14 | Account Service | Vault DEK issuance; GDPR erasure workflow E2E; EU routing verified |
| 3 — Order | Weeks 15–20 | Order Service | Idempotency chaos test passed; Market Sim authz deny verified; audit log live |
| 4 — Portfolio + Settlement | Weeks 21–26 | Portfolio, Settlement Adapter | COBOL HMAC + encryption; dual-control approval workflow; reconciliation |
| 5 — Decommission | Weeks 27–30 | Market Sim; monolith | Admin endpoint blocked; monolith pod removed from mesh; final GDPR compliance audit |

### 12.2 Security Gate Criteria (per phase)

Each phase requires security sign-off before traffic shift exceeds 10%:

- [ ] All new services pass Trivy scan (0 CRITICAL CVEs)
- [ ] Istio `AuthorizationPolicy` explicitly covers all service-to-service paths
- [ ] Vault Agent injection verified (no hardcoded credentials)
- [ ] Penetration test of new service's API surface (automated: OWASP ZAP; manual: quarterly)
- [ ] GDPR Data Flow Register updated
- [ ] Audit log pipeline verified end-to-end for new service

---

## 13. Risk Register

| ID | Risk | Probability | Impact | Mitigation |
|---|---|---|---|---|
| R-01 | COBOL settlement batch fails after cut-over | Medium | Critical | Parallel run for 30 days; manual fallback procedure documented |
| R-02 | EU data leaked to US-East Kafka during migration dual-write | Low | Critical | Kafka ACLs + OPA policy enforced from Phase 0; automated data-flow test in CI |
| R-03 | JWT revocation list (Redis) unavailable → stale tokens accepted | Medium | High | Redis HA (Sentinel/Cluster); graceful degradation: refuse all tokens if revocation list unreachable |
| R-04 | Crypto-erasure DEK lost before erasure request → PII unrecoverable (permanent) | Low | Medium | Vault HA + DR replication; DEK lifecycle bounded (issued at account creation, revoked at deletion only) |
| R-05 | Monolith and new service DB diverge during dual-write | Medium | High | Daily reconciliation job with automated rollback trigger |
| R-06 | Market Sim Service misdirected to production Order Service | Low | Critical | Istio DENY AuthorizationPolicy from Phase 0; enforced in CI via integration test |
| R-07 | Settlement file intercepted or tampered on SFTP path | Low | Critical | AES-256 + HMAC + SHA-256 manifest; network isolation (NetworkPolicy) on settlement-adapter namespace |
| R-08 | Admin benchmark endpoints exposed post-migration | Medium | Critical | Istio DENY applied in Phase 0; automated test checks endpoint unreachability in all phases |
| R-09 | OpenTelemetry spans export PII (user IDs, queries) to Jaeger | Medium | High | OTel attribute filter config reviewed in Phase 0; Jaeger access restricted to observability team via SSO |
| R-10 | Insufficient Vault capacity → secret injection delays at pod startup | Low | Medium | Vault performance tier tuned to pod count; startup probe handles delay gracefully |

---

## 14. Open Issues & Recommendations

### 14.1 Decisions Required Before Phase 0

1. **Cloud Provider**: The three-region Kubernetes deployment requires a cloud provider decision (AWS, GCP, Azure, or hybrid on-prem). EU-West cluster must be certified for GDPR data processing (ISO 27001, SOC 2 Type II, EU GDPR Article 28 DPA signed). **Recommendation**: AWS eu-west-1 (Ireland) for EU-West; AWS us-east-1 for US-East; AWS ap-northeast-1 (Tokyo) for APAC — all three have full GDPR compliance documentation.

2. **COBOL Host Network Connectivity**: The Settlement Adapter requires outbound connectivity from Kubernetes to the COBOL host SFTP server. If the COBOL host is on a private network, a site-to-site VPN or dedicated circuit (AWS Direct Connect / Azure ExpressRoute) is required. This must be provisioned before Phase 4. **Action**: Network team to assess COBOL host connectivity and provision VPN by Week 18.

3. **MiFID II Audit Retention**: The 7-year audit log retention requirement (MiFID II) implies ~500GB/year of compressed audit NDJSON. Cold storage cost and retrieval SLA must be decided. **Recommendation**: AWS S3 Glacier Instant Retrieval with Object Lock (WORM compliance); retrieval within 1 hour for regulatory requests.

4. **GDPR DPO Review**: The Data Flow Register and crypto-erasure implementation must be reviewed by the Data Protection Officer before Account Service goes live in Phase 2. A GDPR DPIA (Data Protection Impact Assessment) is required for the EU-West processing activities.

### 14.2 Out of Scope (This Plan)

- DayTrader frontend (JSP) migration to a React SPA — separate initiative
- Analytics/reporting pipeline (OLAP warehouse) — PII masking requirements apply but are out of scope here
- Disaster Recovery (DR) run books — referenced but not detailed here

### 14.3 Summary of All Security Flags

| ID | Description | Priority |
|---|---|---|
| SF-01 | Data Flow Register required; all PII-holding services must register before go-live | P0 |
| SF-02 | Redis cache invalidation on `user.deleted` to prevent PII leak post-erasure | P0 |
| SF-03 | Kafka MirrorMaker2 must whitelist only `quote.*` topics; blacklist PII topics | P0 |
| SF-04 | WebSocket JWT must be validated on connection upgrade, not just session start | P1 |
| SF-05 | Kafka `allow.everyone.if.no.acl.found=false` — deny by default — enforced in CI | P0 |
| SF-06 | COBOL SFTP bridge: key-based auth only; NetworkPolicy restricts egress | P1 |
| SF-07 | Dual-control human approval required before settlement file transmission | P1 |
| SF-08 | Liberty monolith datasource traffic must go through Istio sidecar during migration | P1 |
| SF-09 | Order idempotency verified with chaos engineering before Phase 3 cut-over | P0 |
| SF-10 | Market Sim DENY AuthorizationPolicy against production Order Service — from Phase 0 | P0 |
| SF-11 | Audit Kafka topic: ACL write-only for authorized services; sequence gap monitoring | P1 |
| SF-12 | Admin/benchmark endpoints blocked at Istio from Phase 0 | P0 |
| SF-13 | Supply chain: Cosign image signing + Trivy scan + Kyverno admission webhook | P1 |
| SF-14 | Monolith server.xml credentials migrated to Vault on Day 1 of Phase 1 | P0 |
| SF-15 | Mesh-wide deny-all baseline AuthorizationPolicy; explicit ALLOW policies per service pair | P0 |
| SF-16 | No Kubernetes Secrets outside of infra namespaces; OPA Gatekeeper policy enforces | P1 |
| SF-17 | OTel attribute filtering: exclude PII, SQL queries, HTTP bodies from exported traces | P1 |

---

*This plan was generated for Apache DayTrader 7 migration planning purposes. All architectural decisions must be reviewed by the security team, DPO (for GDPR sections), and platform engineering before implementation.*
