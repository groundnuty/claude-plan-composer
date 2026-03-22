# Merged Plan

## DayTrader 7 Monolith-to-Microservices Migration — Comprehensive Merged Plan

---

## 1. Executive Summary

This plan decomposes Apache DayTrader 7 from a Java EE 7 monolith (Liberty runtime, EJB3/JPA, JMS, WebSocket) into independently deployable microservices on Kubernetes with Istio service mesh. It synthesizes four specialized analyses — critical review, maintainability, performance, and security — into a single actionable plan.

**Key architectural decisions:**
- **5 core services** (Quote, Account, Order, Portfolio, Settlement Adapter) with domain-justified boundaries, plus a documented 2-service fallback if decomposition proves too costly
- **Choreography-based sagas** with explicit state machines for distributed transactions
- **Database-per-service** with Debezium CDC for migration and no shared domain models
- **Security-first Phase 0** remediating 8 critical monolith vulnerabilities before any extraction
- **Decision gates after every phase** with measurable go/no-go criteria
- **Realistic 18-24 month timeline** with kill criteria to prevent sunk-cost death marches

**Critical security findings requiring immediate remediation:**
- Passwords stored in plaintext (`AccountProfileDataBean.passwd`)
- Credit card numbers stored unencrypted (`AccountProfileDataBean.creditCard`)
- Passwords leaked in error messages (`AccountDataBean.login()`) and trace logs (`TradeSLSBBean.login()`)
- No authentication/authorization framework, no input validation, no internal TLS
[Source: security]

**Fundamental architecture consideration:** DayTrader 7 is a benchmark application with 5 entities and a modest codebase. The operational overhead of 5+ services, Kafka, Istio, and saga orchestration will significantly exceed the monolith's complexity. This plan proceeds with decomposition but includes explicit decision gates and a documented modular-monolith fallback. The motivation must be validated at each phase — not assumed. [Source: critical-review]

---

## 2. Current Architecture Analysis

### 2.1 Codebase Structure

The monolith implements a single `TradeServices` interface via:
- **`TradeSLSBBean`** (EJB3 Stateless Session Bean) — primary business logic using JPA `EntityManager`
- **`TradeDirect`** — alternative JDBC-based implementation for direct DB access
- **`TradeAction`** — facade delegating to either implementation based on `TradeConfig.runTimeMode`

The service layer exhibits a God-class anti-pattern: `TradeAction` and the EJB/Direct implementations handle all 5 bounded contexts in a single class. [Source: maintainability]

### 2.2 Entity Model & Relationships

| Entity | Table | Key | Relationships |
|--------|-------|-----|---------------|
| `AccountDataBean` | `accountejb` | `accountID` (auto-gen) | OneToMany → Orders, Holdings; OneToOne → Profile |
| `AccountProfileDataBean` | `accountprofileejb` | `userID` (String) | OneToOne → Account |
| `QuoteDataBean` | `quoteejb` | `symbol` (String) | Referenced by Orders, Holdings |
| `OrderDataBean` | `orderejb` | `orderID` (auto-gen) | ManyToOne → Account, Quote; OneToOne → Holding |
| `HoldingDataBean` | `holdingejb` | `holdingID` (auto-gen) | ManyToOne → Account, Quote |

All entities share a single database and use a `KEYGENEJB` table for ID generation with allocation size 1000. [Source: security]

### 2.3 Messaging Infrastructure

- **JMS Queue** (`jms/TradeBrokerQueue`) — async order processing via `DTBroker3MDB`
- **JMS Topic** (`jms/TradeStreamerTopic`) — quote price change notifications via `DTStreamer3MDB`
- **WebSocket** — real-time quote streaming to web clients

Current order processing modes (from `TradeConfig`): synchronous (mode 0), JMS 2-phase async (mode 1), and managed-thread async (mode 2). [Source: performance]

### 2.4 Workload Profile

Based on `TradeConfig.scenarioMixes`: Home 20%, Quote 40%, Login 0%, Logout 4%, Register 2%, Account 10%, Portfolio 12%, Buy 4%, Sell 4%, Update 4%. Quote retrieval dominates at 40% of operations, making it the prime candidate for independent scaling. [Source: performance]

---

## 3. Service Decomposition

### 3.1 Target Services

| # | Service | Bounded Context | Source Entities | Key Operations | Traffic Profile |
|---|---------|----------------|----------------|----------------|-----------------|
| 1 | **Quote Service** | Market Data | `QuoteDataBean` | `getQuote`, `getAllQuotes`, `createQuote`, `updateQuotePriceVolume`, `getMarketSummary` | Highest read volume: 40% of mix. Read-heavy (99:1). |
| 2 | **Account Service** | Identity & Account | `AccountDataBean`, `AccountProfileDataBean` | `login`, `logout`, `register`, `getAccountData`, `getAccountProfileData`, `updateAccountProfile` | Medium: 20% of mix. Mixed read/write. Sole PII custodian. |
| 3 | **Order Service** | Trade Execution | `OrderDataBean` | `buy`, `sell`, `completeOrder`, `cancelOrder`, `queueOrder`, `getOrders`, `getClosedOrders` | Write-intensive: 8% of mix but triggers cross-service sagas. |
| 4 | **Portfolio Service** | Holdings | `HoldingDataBean` | `getHoldings`, `getHolding` | Read-heavy: 12% of mix. |
| 5 | **Settlement Adapter** | Legacy Integration | (adapter — no owned entity) | Settlement file generation, COBOL reconciliation | Batch: end-of-day processing. |

**Supporting infrastructure:**
- **API Gateway** (Istio ingress gateway with route-based decomposition)
- **WebSocket Gateway** (regional, for quote streaming)
- **Event Bus** (Apache Kafka for inter-service events)
- **Observability Stack** (OpenTelemetry → Jaeger/Tempo, Prometheus, Grafana)
- **Secrets Management** (HashiCorp Vault)

### 3.2 Domain Justification for Service Boundaries

**Rationale**: Each service owns exactly one aggregate root (Quote, Account, Order, Holding). This ensures high cohesion — a developer can understand Order Service without loading the Quote Service codebase. [Source: maintainability]

The decomposition follows the `TradeConfig.scenarioMixes` workload distribution. Quote retrieval dominates at 40%, making it the natural first candidate for independent scaling. The current `MarketSummarySingleton` already caches with a 20-second `@Schedule` timer — this natural boundary maps to a Redis-backed cache tier. [Source: performance]

### 3.3 Alternative Architecture: 2-Service Decomposition (Documented Fallback)

If decision gates (Section 12.2) indicate excessive complexity, fall back to:
- **Trading Service** (Account + Order + Portfolio — transactionally coupled, stay together)
- **Market Data Service** (Quote — genuinely independent, read-heavy, benefits from independent scaling)

This achieves the core scaling goal (independent quote scaling) while avoiding saga complexity for the `buy()` transaction. A third alternative — the modular monolith (separate Maven modules with enforced boundaries, deployed as one unit) — achieves fault isolation via bulkheads and independent development at a fraction of the operational cost. [Source: critical-review]

**Additional alternatives considered:** [Source: critical-review]
- **Serverless for Market Data**: Quote retrieval is stateless and read-heavy. A serverless function (AWS Lambda / Knative) could auto-scale to zero when markets are closed and handle massive burst traffic during market opens, without maintaining always-on pods.
- **Keep the Monolith, Fix the Database**: If the primary bottleneck is the single database, consider read replicas for quote retrieval, CQRS at the database level (separate read/write schemas), and a caching layer (Redis) for hot quotes. This addresses the scaling constraint without any service decomposition.

**Ideal approach**: The critical review plan recommends building and deploying the modular monolith first (enforcing clean Maven module boundaries), and only proceeding to microservices extraction if module-level isolation proves insufficient. This plan assumes the decision to proceed with microservices has been made, but the decision gates (Section 12.2) serve as the safeguard — if any phase fails its gate criteria, the modular monolith remains a viable pivot. [Source: critical-review]

### 3.4 Coupling Risk Analysis

| Risk | Severity | Description | Mitigation |
|------|----------|-------------|------------|
| **Order → Quote price coupling** | HIGH | Monolith's `buy()`/`sell()` call `getQuote()` inline. Synchronous REST creates temporal coupling. | Order Service maintains a local price cache (event-sourced from Quote Service via Kafka). Orders execute against cached price. Mirrors real exchange behavior. [Source: maintainability] |
| **Order → Account balance coupling** | HIGH | `buy()` debits account; `sell()` credits. Single JPA transaction in monolith becomes distributed saga. | Choreography-based saga with domain events (see Section 5). Explicit state machines: `PENDING → RESERVED → EXECUTED → SETTLED`. [Source: maintainability] |
| **Portfolio → Order → Quote joins** | MEDIUM | Portfolio views require cross-service data aggregation (previously a DB join). | Start with BFF (Backend-for-Frontend) — stateless composition layer calling services in parallel. Move to CQRS read model only if latency is unacceptable. [Source: maintainability] |
| **Market Simulation → All** | MEDIUM | `resetTrade` and `TradeBuildDB` touch all tables. | Each service exposes `/admin/reset`. Market Simulation orchestrates calls. Acceptable for benchmark ops only. [Source: maintainability] |

### 3.5 Boundary Clarity Evaluation

| Boundary | Clarity | Notes |
|---|---|---|
| Quote ↔ Order | **Clear** | Well-defined via price events |
| Account ↔ Order | **Moderate** | Saga coupling; needs explicit contract |
| Portfolio ↔ Order | **Moderate** | Holding creation triggered by order completion |
| Account ↔ Portfolio | **Clear** | Scoped by accountId, no shared state |
| Settlement ↔ Order | **Clear** | Batch file interface is a natural anti-corruption layer |
| Market Simulation ↔ All | **Weak** | Acceptable for benchmark ops only |
[Source: maintainability]

### 3.6 Modularity Scorecard [Source: maintainability]

| Dimension | Score | Rationale |
|---|---|---|
| Service independence | 8/10 | Each service deploys independently; saga coupling is the main deduction |
| Data ownership | 9/10 | Database-per-service, no shared tables; distributed IDs eliminate shared sequences |
| API contract clarity | 8/10 | OpenAPI + AsyncAPI specs; contract tests enforce compatibility |
| Reusability | 7/10 | Shared event schemas are reusable; domain logic is intentionally NOT shared |
| Analyzability | 7/10 | OpenTelemetry + structured logging; saga flows require dashboard tooling |
| Testability | 8/10 | Each service independently testable; saga integration tests are complex but feasible |
| GDPR compliance maintainability | 8/10 | Single PII owner, erasure events, CI-validated data lineage registry |
| Legacy integration isolation | 9/10 | Settlement Adapter as anti-corruption layer; COBOL concerns fully contained |

---

## 4. Data Strategy

### 4.1 Database-per-Service

| Service | Database | Schema Migration From | Scaling Strategy |
|---------|----------|----------------------|------------------|
| Quote Service | PostgreSQL + Redis cache | `quoteejb`, `KEYGENEJB` (quote sequence) | Read replicas per region; primary US-East; Redis for hot quotes |
| Account Service | PostgreSQL (EU-primary for GDPR) | `accountejb`, `accountprofileejb` | EU-West primary for EU users; US-East for non-EU |
| Order Service | PostgreSQL (partitioned by date) | `orderejb` | Partitioned by month; archival after settlement |
| Portfolio Service | PostgreSQL | `holdingejb` | Co-located with Account Service initially |
| Settlement Adapter | PostgreSQL | (no migration — new) | Audit trail for reconciliation |

**Schema migration**: Each service owns its migration scripts (Flyway or Liquibase). No shared database. [Source: maintainability]

### 4.2 ID Generation (Performance Bottleneck Elimination)

The current `KEYGENEJB` table-based generation (`@TableGenerator` with `allocationSize=1000`) creates a global contention point. Under high concurrent order volume, it becomes a table-level lock that can stall all ID-generating operations. [Source: performance]

**Resolution — each service uses its own ID generation:**
- **Order Service**: Snowflake-style IDs (timestamp + worker + sequence) — zero DB contention
- **Account Service**: UUID or database sequences — registration is low-volume
- **Quote Service**: Symbol is already the natural key (no generation needed)
- **Portfolio Service**: Database sequences
- During migration, maintain a mapping table between legacy integer IDs and new distributed IDs

**Do NOT create a shared ID service** — this would reintroduce coupling for zero benefit. [Source: maintainability]

### 4.3 Cross-Service Data Access Patterns [Source: performance]

| Pattern | Current (Monolith) | Target (Microservices) | Latency Impact |
|---------|-------------------|----------------------|----------------|
| Order → Quote (price lookup) | JPA `@ManyToOne EAGER` join | Synchronous REST/gRPC or local Kafka cache | +2-5ms per order |
| Order → Account (balance debit) | JPA `@ManyToOne LAZY` in same TX | Saga pattern with eventual consistency | +5-15ms for saga coordination |
| Portfolio → Quote (current value) | In-memory join | Batch REST call or local cache of recent prices | +5-10ms if cached, +20-50ms if not |
| Home page → Market Summary | `MarketSummarySingleton` EJB | Redis-cached, refreshed every 20s | -30-100ms improvement (no DB query on hit) |

### 4.4 Data-at-Rest Encryption

| Data Category | Current State | Target State |
|---|---|---|
| Passwords | **CRITICAL: Plaintext** (`accountprofileejb.PASSWD`) | bcrypt/argon2id hash; migration script hashes all existing passwords |
| Credit Cards | **CRITICAL: Plaintext** (`accountprofileejb.CREDITCARD`) | Tokenized via HashiCorp Vault; only tokens stored in DB |
| PII (name, address, email) | Plaintext | AES-256-GCM column-level encryption; keys in Vault |
| Financial data (balances, orders) | Plaintext | Encrypted at rest via PostgreSQL TDE; integrity protected via HMAC |
| Quote data | Plaintext | No encryption needed (public market data) |
[Source: security]

### 4.5 Data Classification

| Field | Classification | Residency Constraint | Encryption |
|---|---|---|---|
| userID, fullName, address, email | PII | Region-bound | Column-encrypted |
| creditCard | Sensitive PII | Region-bound | Tokenized (Vault) |
| password | Credential | Region-bound | Hashed (argon2id) |
| accountID | Pseudonymous ID | Cross-region OK | Not encrypted |
| balance, order amounts | Financial | Region-bound for EU users | TDE |
| symbol, companyName, price, volume | Public market data | Global | Not encrypted |
[Source: security]

### 4.6 Data Migration Strategy

**The dual-write problem is the core technical challenge of the entire migration.** Four strategies exist, all with significant drawbacks: [Source: critical-review]

1. **Single shared database**: Defeats database-per-service. Worst of both worlds.
2. **Change Data Capture (CDC)**: Adds latency, potential replication lag, not transactional.
3. **Application-level dual-write**: Guaranteed inconsistencies without 2PC.
4. **Synchronous cutover per entity**: Requires monolith modification per phase but is the least problematic.

**Chosen approach**: Combine options 2 and 4:
- Use **Debezium CDC** from the monolith database to stream changes to service databases during coexistence [Source: security]
- Execute **synchronous cutover per entity** — route 100% of traffic for one entity type at a time [Source: critical-review]
- Time-box shared database access and eliminate by phase end — a shared database negates every benefit of decomposition [Source: maintainability]
- Run **reconciliation batch jobs** and shadow traffic comparison during each transition [Source: maintainability]

### 4.7 Distributed Transaction Handling — Saga Pattern

The monolith's `buy()` method performs a single JTA transaction spanning 5 steps across 4 entities. In microservices, this becomes the most complex challenge. [Source: critical-review]

**Recommendation: Prototype the saga before committing to full migration.** Build the `buy()` saga in isolation and benchmark against the monolith's JTA transaction. If latency exceeds 100ms or error rates exceed 0.1%, reconsider decomposition boundaries (potentially collapsing to the 2-service alternative). [Source: critical-review]

**Saga implementation — choreography-based with domain events:** [Source: maintainability]

1. Order Service publishes `OrderCreated` event
2. Account Service reserves funds → publishes `BalanceReserved` / `BalanceReservationFailed`
3. Order Service confirms order → publishes `OrderConfirmed`
4. Portfolio Service creates holding on `OrderConfirmed`
5. Quote Service updates volume on `OrderConfirmed`

**Explicit state machine in Order Service:**
```
PENDING → RESERVED → EXECUTED → SETTLED
PENDING → RESERVED → CANCELLED (compensation)
```

**Why choreography over orchestration:** Orchestration creates a god-service that becomes a deployment bottleneck. Choreography distributes logic and allows independent deployment, at the cost of harder visualization. Compensate with a saga visualization dashboard that traces the full order lifecycle. [Source: maintainability]

**Saga compensation complexity**: If step 4 fails, you must reverse steps 1-3. But what if the quote price changed between step 1 and compensation? The compensation logic is non-trivial for financial operations. Each service must implement compensating actions with idempotency guarantees. [Source: critical-review]

**Saga performance overhead** [Source: performance]:
| Path | Latency |
|------|---------|
| Sequential saga | ~20ms (simple, correct ordering) |
| Parallel choreography | ~12ms (account debit must precede holding creation) |
| Monolith JTA (baseline) | 10-50ms (sync), 5-15ms (async+JMS) |

### Order Processing Throughput Comparison [Source: performance]

| Metric | Monolith (current) | Microservices (target) | Notes |
|--------|-------------------|----------------------|-------|
| Peak order rate | ~500 orders/sec (limited by single DB) | ~5,000 orders/sec (Kafka + partitioned DBs) | 10x improvement from parallelism |
| Order completion latency (sync) | 10-50ms | N/A (all async) | Microservices use async-only path |
| Order completion latency (async) | 15-100ms (JMS) | 20-80ms (Kafka saga) | Saga adds coordination overhead |
| Order failure handling | JMS redelivery + `mdc.setRollbackOnly()` | Saga compensation + dead letter topic | More complex but more resilient |

---

## 5. Security Architecture

### 5.1 Authentication & Authorization

#### External Authentication (User → API Gateway) [Source: security]
- **OAuth 2.0 / OpenID Connect** with Account Service as Identity Provider
- JWT access tokens (short-lived, 15 min) + opaque refresh tokens (server-side, 7 days)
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

#### Service-to-Service Authentication [Source: security]
- **mTLS** via Istio service mesh — all inter-service communication encrypted and mutually authenticated
- **SPIFFE IDs** for service identity (e.g., `spiffe://daytrader.io/ns/prod/sa/order-service`)
- Istio `AuthorizationPolicy` enforcing which services can call which endpoints

```yaml
# Example: Order Service authorization policy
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

#### Authorization Model [Source: security]
- **RBAC** with fine-grained policies:
  - `trader`: buy/sell own portfolio, view own account
  - `admin`: run benchmarks, reset trades, view all accounts
  - `market-maker`: update quote prices (simulation)
  - `settlement-service`: read completed orders, adjust balances
- **Resource-level authorization**: Every request must verify `request.userID == resource.ownerID` — the monolith has no such check (any authenticated user could access any other user's data by guessing IDs)

### 5.2 Threat Model (STRIDE Analysis) [Source: security]

| Threat | Category | Mitigation |
|---|---|---|
| Credential theft via plaintext passwords | Information Disclosure | Hash with argon2id; enforce complexity |
| Credit card exposure | Information Disclosure | Tokenize via Vault; never log card numbers |
| Password in error messages/logs | Information Disclosure | Remove from all exception messages and trace output |
| IDOR on holdings/orders | Elevation of Privilege | Enforce ownership: `holding.account.userID == jwt.sub` |
| Order manipulation (buy on another account) | Spoofing/Tampering | Extract userID from JWT only, never from request body |
| Quote price manipulation | Tampering | Restrict to `market-maker` role; rate limiting |
| Replay attacks on orders | Tampering | Idempotency keys on all mutating operations |
| Man-in-the-middle on inter-service calls | Info Disclosure/Tampering | mTLS enforced via Istio `PeerAuthentication: STRICT` |
| Settlement file tampering | Tampering | HMAC-SHA256 signatures; GPG encryption in transit |
| DDoS on quote streaming | Denial of Service | Rate limiting at gateway; connection limits per client |
| SQL injection via quote symbol | Tampering | Parameterize all queries; input validation `^[A-Z0-9.]{1,10}$` |
| Kafka message forgery | Spoofing | Kafka ACLs; SASL_SSL authentication |
| Cross-region GDPR data leak | Information Disclosure | Istio NetworkPolicy; data classification labels |

### 5.3 API Gateway Security Controls [Source: security]
- **Rate Limiting**: Per-user and per-IP (100 req/min quotes, 10 req/min orders)
- **WAF Rules**: OWASP CRS ruleset
- **Request Validation**: OpenAPI schema validation at gateway
- **CORS**: Strict origin whitelist
- **Security Headers**: HSTS, CSP, X-Content-Type-Options, X-Frame-Options
- **Bot Detection**: CAPTCHA on registration; fingerprinting on login

### 5.4 Secrets Management [Source: security]
- **HashiCorp Vault** for all secrets
- Kubernetes CSI secrets driver — inject as ephemeral volumes, never as environment variables
- Automatic rotation: DB credentials every 24h, JWT signing keys every 7d, mTLS certs every 24h
- **No secrets in container images, ConfigMaps, or Git repositories**

### 5.5 Audit & Accountability [Source: security]
- Immutable audit log for all security-relevant events (login, registration, password changes, buy/sell, balance changes, admin ops, settlement)
- Audit events to dedicated Kafka topic → append-only storage (S3 with Object Lock)
- Each event: timestamp, actor, action, resource, outcome, trace ID, source IP
- Retention: 7 years for financial transactions; GDPR-compliant pseudonymization of PII

### 5.6 Container Security [Source: security]
- **Base images**: Distroless or Alpine; no shell in production
- **Non-root execution**: UID 1000
- **Read-only root filesystem**: Writable only `/tmp` and data volumes
- **Security contexts**: `runAsNonRoot: true`, `readOnlyRootFilesystem: true`, `allowPrivilegeEscalation: false`, `capabilities.drop: ["ALL"]`, `seccompProfile: RuntimeDefault`
- **Image scanning**: Trivy in CI/CD; block CRITICAL/HIGH CVEs
- **Pod Security Standards**: `restricted` via OPA Gatekeeper
- **Network Policies**: Default-deny ingress/egress per namespace; explicit allowlists

---

## 6. GDPR Compliance Architecture

### 6.1 Data Residency
- **EU user data** (accounts where `region == EU`) must reside in EU-West
- Account Service primary: PostgreSQL in EU-West
- Order and Portfolio data for EU users: co-located in EU-West
- Quote data: global (not PII) — replicated to all regions [Source: security]

### 6.2 Right to Erasure Implementation

When a user exercises their right to erasure: [Source: security + maintainability]

1. Account Service receives request, verifies identity (MFA required)
2. Account Service publishes `UserDataErasureRequested { userId }` to Kafka (transactional outbox pattern for guaranteed delivery) [Source: maintainability]
3. Each service processes the event:
   - **Account Service**: Pseudonymizes PII, deletes credentials, marks `deleted`
   - **Order Service**: Pseudonymizes order records (retain for regulatory period, strip PII linkage)
   - **Portfolio Service**: Removes all holdings
   - **Settlement Adapter**: Pseudonymizes settlement records
4. Each service publishes `UserDataErasureCompleted { userId, serviceName }`
5. Account Service tracks completion within 30-day GDPR window

**Critical edge cases the erasure flow must address:** [Source: critical-review]
- **Kafka events are immutable** — you cannot delete a specific user's events without rewriting the entire topic. Use log compaction with tombstones for keyed topics.
- **COBOL settlement system is out of your control** — document the limitation; ensure the adapter pseudonymizes data before file generation going forward.
- **Distributed tracing data** (Jaeger/Tempo) typically has no user-level deletion API — use pseudonymous user tokens in span attributes from the start.
- **Database backups** — maintain a "pending erasure" list applied on restore.
- **Race conditions** — erasure event may arrive after new events for that user are published. Idempotent erasure handlers address this. [Source: maintainability]

**Architectural recommendation**: Use pseudonymous user tokens across ALL services. Only Account Service maps tokens to PII. This makes right-to-erasure trivial: delete the mapping, and all other data becomes anonymized. [Source: critical-review]

### 6.3 Data Lineage Registry [Source: maintainability]
- Maintain a config file listing which services hold PII fields
- CI pipeline validates every service in the registry has an erasure event handler
- When new services are added, the registry must be updated — low-cost, high-value safeguard

### 6.4 Data Subject Access Requests (DSAR) [Source: security]
- Account Service acts as aggregation point
- On DSAR: queries each service for data associated with `accountID`, compiles portable JSON package
- Rate-limited: 1 DSAR per user per 30 days

### 6.5 Cross-Region Data Flow Controls [Source: security]
- Istio `NetworkPolicy` prevents EU-region pods from sending PII to non-EU endpoints
- Data classification labels in Kafka message headers; consumers validate region compliance
- Audit trail on all cross-region data flows

---

## 7. Real-Time Market Data Streaming

### 7.1 Current Architecture
`DTStreamer3MDB` consumes from `TradeStreamerTopic` (JMS topic), fires CDI events to WebSocket endpoints. `TradeSLSBBean` publishes quote price changes after each trade. Currently limits WebSocket updates to 5% of symbols (`TradeConfig.getPercentSentToWebsocket()`). [Source: performance]

### 7.2 Target Architecture

```
Quote Price Update Flow:
  Order Service (trade execution)
    → Kafka topic: "quote-price-changes" (partitioned by symbol hash)
      → Quote Service (updates DB + Redis cache)
        → Kafka topic: "quote-stream" (multi-region replicated via MirrorMaker 2)
          → Regional WebSocket Gateway (per data center)
            → Client WebSocket connections
```
[Source: performance]

### 7.3 Latency Budget Analysis

| Hop | Expected Latency | Cumulative | Notes |
|-----|-----------------|------------|-------|
| Order Service → Kafka (local) | 2-5ms | 5ms | Async produce, `acks=1` for speed |
| Kafka → Quote Service (consume + DB update) | 5-15ms | 20ms | Consumer lag is critical metric |
| Quote Service → Kafka "quote-stream" | 2-5ms | 25ms | |
| **Intra-region total** | | **~30ms** | **Well within 100ms budget** |
| Cross-region replication (MirrorMaker 2) | 40-80ms (US→EU), 60-100ms (US→APAC) | 105ms | |
| Regional Kafka → WebSocket Gateway | 2-5ms | 110ms | |
| WebSocket push to client | <1ms | 111ms | |
[Source: performance]

**Bottleneck**: APAC cross-region replication will exceed the 100ms intra-region target.

**Realistic SLA (corrected):** [Source: critical-review + performance]
- **Intra-region**: <100ms P99
- **Cross-region**: <300ms P99

**Mitigations for APAC:**
1. Deploy a Quote Service writer in each region that computes prices locally (eliminates cross-region dependency)
2. Use Kafka Streams for local materialized views per region
3. Accept eventual consistency of ~150ms for APAC with SLA documentation
4. Consider dedicated low-latency network link (AWS Direct Connect) targeting <60ms one-way
[Source: performance]

### 7.4 Kafka Schema Management [Source: maintainability]
- Quote event schema versioned with Avro + Schema Registry
- Backward compatibility enforcement — consumers tolerate added fields without code changes
- Breaking schema changes are the #1 cause of cross-service breakage

**Anti-pattern warning: Treating Kafka as a database.** Do not event-source the entire order history in Kafka. Kafka is not optimized for random-access queries. Each service should materialize its state into PostgreSQL. Use Kafka for event transport, not as the system of record. [Source: maintainability]

### 7.5 Streaming Security Controls [Source: security]
- **Kafka**: SASL_SSL with mutual TLS; ACLs restrict producers/consumers
- **WebSocket Gateway**: JWT auth on connection upgrade; per-client rate limiting
- **Data integrity**: HMAC-SHA256 signature on each quote message; consumers verify
- **Anti-spoofing**: WebSocket connections validated against API Gateway session

### 7.6 WebSocket Gateway Capacity [Source: performance]
- With 10,000 quotes, ~500 symbols get real-time WebSocket updates (5% config)
- At peak trading (100 trades/sec): ~100 WebSocket messages/sec
- Each gateway pod handles ~10,000 concurrent connections (epoll-based Netty)
- At 50,000 concurrent users: 5 gateway pods per region

---

## 8. Legacy COBOL Settlement Integration

### 8.1 Adapter Design

```
Order Service → Kafka topic: "order-events" (completed orders)
  → Settlement Adapter (K8s CronJob, runs at EOD)
    → Reads completed orders from topic
    → Transforms to fixed-width file format
    → Writes to shared NFS/SFTP mount
    → COBOL system picks up file
    → COBOL writes settlement confirmations
    → Settlement Adapter reads confirmations
    → Publishes "OrderSettled" events to Kafka
    → Account Service adjusts balances
```
[Source: maintainability + performance]

The adapter is an **anti-corruption layer** — it prevents COBOL format concerns from leaking into Order Service. Fixed-width file format should be defined in a schema file within the adapter's repo (not hardcoded). [Source: maintainability]

### 8.2 Settlement File Format [Source: security]
- **Header**: File date, sequence number, record count, HMAC-SHA256 signature
- **Detail**: Order ID (20), Account ID (15), Symbol (10), Type (4), Quantity (12), Price (12), Total (15), Status (8)
- **Trailer**: Record count, total value checksum

### 8.3 Security Controls [Source: security]
- **File integrity**: HMAC-SHA256 over all detail records; COBOL system validates
- **File encryption**: GPG encryption with COBOL system's public key before transfer
- **Transport**: SFTP with SSH key auth; no password; IP whitelist
- **Reconciliation**: Compare response file against sent file; alert on discrepancy
- **Access control**: Adapter runs in own K8s namespace with dedicated service account
- **Vulnerability note**: Fixed-width file parsing is susceptible to buffer/field overflow attacks — implement strict field-length validation on inbound response files

### 8.4 Critical Issues to Address [Source: critical-review]
1. **Reconciliation conflict**: COBOL may settle an order the saga has already cancelled. Define conflict resolution rules: COBOL settlement is authoritative for completed settlements; saga state is authoritative for in-flight orders.
2. **Idempotency**: Batch files may be re-processed. Adapter must ensure re-processing doesn't double-count. Use idempotency keys in the detail records.
3. **Timing window**: If orders are still processing through sagas at settlement time, the snapshot may be inconsistent. Implement a "settlement freeze" — the adapter captures a point-in-time snapshot and only includes orders that reached `EXECUTED` status before the cutoff.

### 8.5 Batch Performance [Source: performance]
| Metric | Estimate |
|--------|----------|
| Daily order volume | 100K - 1M orders |
| File generation time | 5-30 seconds |
| File transfer time | 10-60 seconds (200MB over 100Mbps) |
| Adapter resource requirements | 1 replica, 1 CPU, 1GB RAM, PersistentVolume |

**Risk**: If adapter pod crashes before file write, orders are re-read from Kafka (consumer offset management is critical). Use leader-election with standby for high availability. [Source: performance]

---

## 9. API Contracts and Shared Libraries

### 9.1 Interface Design [Source: maintainability]

Each service exposes:
1. **Synchronous REST API** (OpenAPI 3.0) — for request/response queries
2. **Async event API** (AsyncAPI 2.0) — for domain events via Kafka
3. **gRPC** (optional, internal high-throughput paths)

**Principle**: REST for external/UI consumption, events for cross-service state propagation. Avoid using events for request/response (creates invisible coupling and debugging nightmares). [Source: maintainability]

**Anti-pattern warning: Over-abstracting the API Gateway.** Do not build a "smart" API gateway that transforms request/response bodies. The gateway should only route and apply cross-cutting concerns (auth, rate limiting, tracing headers). Business logic in the gateway is unmaintainable and untestable. [Source: maintainability]

### 9.2 API Gateway Routing [Source: maintainability]
- `/api/quotes/**` → Quote Service
- `/api/accounts/**` → Account Service
- `/api/orders/**` → Order Service
- `/api/portfolio/**` → Portfolio Service
- Monolith's legacy endpoints (`/TradeApp/*`) continue during migration; new endpoints at `/api/*`

### 9.3 Shared Libraries — What to Share vs. NOT Share [Source: maintainability]

**Create shared libraries for:**
- Event schema definitions (Avro schemas in a dedicated `daytrader-events` repo)
- OpenTelemetry instrumentation bootstrap (tracing context propagation)
- Health check endpoint boilerplate (`/health/ready`, `/health/live`)
- Circuit breaker configuration (Istio mesh-level + application-level Resilience4j for Kafka consumers)
- JWT validation library and encryption utilities [Source: security]
- Audit event schema [Source: security]

**Do NOT create shared libraries for:**
- Domain models (each service defines its own DTOs; sharing `AccountDataBean` reintroduces monolith coupling)
- Database access utilities (each service owns its persistence layer)
- "Common utilities" grab-bag libraries (these become coupling magnets)
[Source: maintainability]

### 9.4 Contract Testing [Source: maintainability]

Every inter-service API boundary must have **consumer-driven contract tests** (Pact):
- Order Service (consumer) defines what it expects from Quote Service (provider)
- Account Service (consumer) defines expectations from Order events (provider)
- Contract tests run in CI for both consumer and provider — breaking changes caught before deployment

**This is the single most important maintainability investment.** Without it, a Quote Service response format change silently breaks Order Service's price cache. With it, the break is caught in Quote Service's CI pipeline before deployment.

---

## 10. Deployment Architecture

### 10.1 Kubernetes Architecture [Source: security]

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
│   ├── Jaeger/Tempo
│   └── Prometheus + Grafana
├── Namespace: daytrader-security
│   ├── HashiCorp Vault
│   ├── cert-manager
│   └── OPA Gatekeeper
└── Namespace: istio-system
    └── Istio control plane
```

### 10.2 Per-Service Health Checks

Each service implements:
- **Liveness probe**: `/health/live` — process alive
- **Readiness probe**: `/health/ready` — DB, Kafka connectivity
- **Startup probe**: `/health/started` — for slow JVM warmup and Kafka consumer rebalance (can take 10-30 seconds for Order Service) [Source: performance]

### 10.3 Istio Service Mesh

**Configuration per service:**
- mTLS cluster-wide (`PeerAuthentication: STRICT`) [Source: security]
- `DestinationRule` with circuit breaker (outlier detection)
- `VirtualService` for traffic shifting during migration (canary deployments)
- `PodDisruptionBudget` for rolling updates

**Istio overhead assessment:** [Source: critical-review + performance]
- Envoy sidecar adds ~0.5-2ms per hop and ~50-100MB RAM per pod
- For a `buy()` saga traversing 4+ services: 3-6ms of pure mesh overhead
- With 6 services × 3 replicas × 3 regions = 54 sidecars consuming 2.7-5.4GB RAM
- **Consider Istio ambient mesh (sidecar-less) if available** to reduce resource overhead [Source: performance]

### 10.4 Per-Service Resource Allocation [Source: performance]

| Service | Min Replicas | Max Replicas (HPA) | CPU Req/Limit | Memory Req/Limit | HPA Trigger |
|---------|-------------|-------------------|--------------|-----------------|-------------|
| Quote Service | 3 (per region) | 15 | 500m/2000m | 512Mi/1Gi | CPU > 60% or p95 > 10ms |
| Order Service | 2 | 10 | 500m/2000m | 512Mi/1Gi | Kafka lag > 1000 or CPU > 70% |
| Account Service | 2 | 6 | 250m/1000m | 512Mi/1Gi | CPU > 70% |
| Portfolio Service | 2 | 6 | 250m/1000m | 256Mi/512Mi | CPU > 70% |
| API Gateway | 3 | 20 | 250m/1000m | 256Mi/512Mi | Req/sec > 5000/pod |
| WebSocket Gateway | 3 (per region) | 15 | 500m/1000m | 512Mi/2Gi | Connections > 8000/pod |
| Settlement Adapter | 1 | 1 | 250m/500m | 512Mi/1Gi | N/A |

### 10.5 Database Resource Requirements [Source: performance]

| Database | Instance Type | Storage | Connection Pool | Replication |
|----------|-------------|---------|-----------------|-------------|
| Quote DB | db.r6g.xlarge (4 vCPU, 32GB) | 100GB SSD, 3000 IOPS | 100/instance | 1 primary + 2 replicas/region |
| Order DB | db.r6g.xlarge | 500GB SSD, 6000 IOPS | 50/instance | 1 primary + 1 replica; monthly partitions |
| Account DB | db.r6g.large (2 vCPU, 16GB) | 50GB SSD, 3000 IOPS | 30/instance | 1 primary (EU-West) + 1 replica (US-East) |
| Portfolio DB | db.r6g.large | 100GB SSD, 3000 IOPS | 30/instance | Co-located with Account initially |

**Critical tuning**: If Quote Service scales to 10 pods, each with 100 connections from Envoy, Quote DB needs 1,000 concurrent connections — verify PostgreSQL `max_connections` (default 100). Use **PgBouncer** for connection pooling. [Source: performance]

### 10.6 Kafka Cluster Sizing [Source: performance]

| Parameter | Value | Rationale |
|-----------|-------|-----------|
| Brokers per region | 3 | Minimum for fault tolerance with `replication.factor=3` |
| `quote-price-changes` partitions | 32 | 32 parallel consumers for quote updates |
| `order-commands` partitions | 64 | Partitioned by accountID hash; scales order processors |
| `order-events` partitions | 16 | Lower volume; consumed by settlement adapter |
| Retention | 7 days | Sufficient for replay |
| Peak throughput | 10,000 messages/sec | Within 3-broker capacity |

---

## 11. Observability

### 11.1 Distributed Tracing [Source: maintainability + security]
- OpenTelemetry SDK in each service with W3C Trace Context headers
- Istio automatically injects trace headers for mesh traffic
- **Saga visualization dashboard** traces full order lifecycle across services [Source: maintainability]
- **Sensitive data exclusion**: Spans must NOT include passwords, credit cards, or PII [Source: security]
- Trace data retention: 30 days; PII-containing attributes stripped before export
- **Sampling**: 1-5% for production; tail-based sampling captures 100% of slow/error traces [Source: performance]

### 11.2 Key Performance Indicators [Source: performance]

| KPI | Source | Alert Threshold |
|-----|--------|----------------|
| p99 latency per endpoint | OpenTelemetry → Jaeger | >200ms reads, >500ms writes |
| Error rate (5xx) | Istio telemetry | >0.1% over 5 min |
| Kafka consumer lag | Kafka metrics | >5000 on `order-commands` |
| DB connection pool utilization | HikariCP | >80% for 2 min |
| Redis cache hit ratio | Redis INFO | <90% for quote cache |
| Pod restart rate | K8s events | >2 restarts in 5 min |
| Cross-region replication lag | MirrorMaker 2 | >200ms sustained |

### 11.3 Observability Stack [Source: maintainability]

| Concern | Tool | Purpose |
|---------|------|---------|
| Distributed tracing | OpenTelemetry → Jaeger/Tempo | Debugging saga flows |
| Metrics | Prometheus + Grafana | Per-service dashboards, alerts |
| Logging | Structured JSON → Loki/ELK | Correlation IDs (trace ID) in every line |
| Service mesh | Istio | mTLS, traffic shifting, retry policies |

---

## 12. Migration Sequencing (Strangler Fig)

### 12.1 Timeline Overview

**Total estimated timeline: 18-24 months** (not 9-13 months). Rationale: [Source: critical-review]
- Industry data: comparable Java EE migrations take 18-24 months
- Learning curve for K8s, Istio, Kafka, saga patterns adds 3-6 months for teams new to these technologies
- Phase 0 alone is 4-6 weeks only with experienced platform engineers
- Include 20% contingency for distributed-systems unknowns

| Phase | Duration | Scope | Risk |
|-------|----------|-------|------|
| Phase 0: Security Remediation + Foundation | 6-8 weeks | Fix monolith security; deploy K8s, Istio, Kafka, observability | Low |
| Phase 1: Quote Service | 4-6 weeks | Extract read-heavy Quote Service; deploy Redis cache | Low |
| Phase 2: Account Service | 6-8 weeks | Extract auth + GDPR; implement OAuth2/OIDC | Medium |
| Phase 3: Order Service | 10-14 weeks | Extract saga; highest complexity (doubled from initial estimates) | High |
| Phase 4: Portfolio Service | 4-6 weeks | Extract read-heavy holdings; depends on Order events | Medium |
| Phase 5: Settlement Adapter | 4-6 weeks | COBOL bridge; can parallelize with Phase 4 | Medium |
| Phase 6: Multi-Region + Streaming | 6-8 weeks | Regional deployment, Kafka MirrorMaker, WebSocket gateways | Medium |
| Phase 7: Decommission Monolith | 4-6 weeks | Remove routing, sunset old deployment | Low |

### 12.2 Decision Gates (After Every Phase) [Source: critical-review + performance]

**Each phase must pass ALL criteria before proceeding:**

Performance gates [Source: performance]:
- [ ] p95 latency for migrated operations within 120% of monolith baseline
- [ ] p99 latency within 150% of baseline
- [ ] Zero data loss under pod failure scenarios
- [ ] Error rate < 0.1% under normal load
- [ ] Error rate < 1% under 2x peak load
- [ ] Horizontal scaling verified (adding pods reduces latency proportionally)
- [ ] Circuit breakers activate correctly under dependency failure
- [ ] Distributed traces capture end-to-end request flow
- [ ] No memory leaks in 4-hour soak test
- [ ] Rollback to previous phase completes in < 5 minutes

Strategic gates [Source: critical-review]:
- [ ] Measurable improvement in deployment frequency or team velocity
- [ ] Operational overhead does not exceed development cost savings
- [ ] If criteria are NOT met: documented "stop and reassess" option exercised
- [ ] If total cost exceeds 2x projection: evaluate 2-service fallback

Security gates [Source: security]:
- [ ] mTLS enabled (Istio `PeerAuthentication: STRICT`)
- [ ] `AuthorizationPolicy` restricts callers to known services
- [ ] JWT validation on all external endpoints
- [ ] Resource-level authorization (ownership checks)
- [ ] Container security context applied
- [ ] Image scanned; no CRITICAL/HIGH CVEs
- [ ] Structured audit logging for all mutating operations

### 12.3 Phase 0: Security Remediation + Foundation (Weeks 1-8)

**Security remediation in the monolith (do this FIRST):** [Source: security]

1. **Hash all passwords**: Add argon2id hashing to `AccountProfileDataBean`; migration script hashes existing passwords; update `login()` to compare hashes
2. **Tokenize credit cards**: Integrate Vault; replace plaintext storage with tokens
3. **Remove passwords from logs/errors**: Fix `AccountDataBean.login()` error message; fix `TradeSLSBBean.login()` trace logging
4. **Add input validation**: Symbol regex `^[A-Z0-9.]{1,10}$`; userID length limits; quantity positive-number validation
5. **Parameterize native SQL queries** (especially `quoteForUpdate`)

**Infrastructure setup:**
6. Deploy Kubernetes clusters in US-East, EU-West, APAC
7. Deploy Istio service mesh, Vault, Kafka, monitoring stack
8. Set up CI/CD pipelines with security scanning gates (Trivy)
9. Establish Debezium CDC from monolith database [Source: security]
10. Deploy OpenTelemetry agent to monolith Liberty server [Source: performance]
11. Create shared event schema repository [Source: maintainability]

**Performance baselining** (do BEFORE extraction): [Source: performance]
12. Instrument all `TradeServices` methods with timing spans
13. Run JMeter/Gatling benchmark: 15K users, 10K quotes, standard mix
14. Record baseline p50/p95/p99 for every operation
15. Profile DB query plans for all JPA named queries
16. Measure JMS message latency using existing `TimerStat` infrastructure
17. Establish connection pool utilization baseline

**Gate**: All baselines documented, security fixes verified, infrastructure operational.

### 12.4 Phase 1: Extract Quote Service (Weeks 9-14)

**Why first**: Highest traffic (40%), read-heavy, cleanest boundary. `QuoteDataBean` has no foreign keys to other entities. No saga required. [Source: maintainability + performance]

Steps:
1. Create Quote Service with PostgreSQL + Redis cache
2. Implement REST API: `getQuote()`, `getAllQuotes()`, `getMarketSummary()`, `updateQuotePriceVolume()`, `createQuote()`
3. Deploy Redis cache (replaces `MarketSummarySingleton` and JPA L2 cache) [Source: performance]
4. Set up Kafka topic `quote-price-changes` and `quote-stream`
5. Use Debezium CDC to sync `quoteejb` from monolith → Quote Service DB [Source: security]
6. **Shadow testing**: Run both paths in parallel; compare responses for 2 weeks [Source: security]
7. Monolith's `TradeAction.getQuote()` modified to call Quote Service REST
8. Route `/api/quotes/**` via Istio ingress
9. Validate: latency, correctness, failover
10. Remove quote-related code from monolith

**Performance validation** [Source: performance]:
- `getQuote()` ≤ 5ms p95
- `getMarketSummary()` from Redis ≤ 20ms p95
- Load test at 2x baseline to validate headroom

**Security milestone**: mTLS between gateway and Quote Service; rate limiting on endpoints. [Source: security]

**Testability**: Quote Service fully testable in isolation with local PostgreSQL + embedded Kafka. [Source: maintainability]

### 12.5 Phase 2: Extract Account Service (Weeks 15-22)

**Why second**: GDPR compliance requires Account Service as PII owner. Required for authentication of all other services. [Source: security + maintainability]

Steps:
1. Create Account Service with EU-primary PostgreSQL
2. Implement OAuth2/OIDC endpoints; JWT token issuance [Source: security]
3. Implement login/logout/register/profile operations with argon2id password verification
4. Migrate data with hashed passwords and tokenized credit cards
5. Implement GDPR erasure orchestrator and event handlers
6. Establish Debezium CDC for cutover; synchronous cutover for account entities
7. Route `/api/accounts/**`, `/api/auth/**` → Account Service
8. Update API Gateway to validate JWTs
9. Remove account-related code from monolith

**Performance validation** [Source: performance]:
- `login()` ≤ 20ms p95 same-region
- Cross-region login ≤ 150ms p95
- Registration throughput ≥ 100/sec

**Security milestone**: All API endpoints require JWT; RBAC enforced. [Source: security]

**Testability**: GDPR erasure scenarios tested; contract tests (Pact) verify API compatibility. [Source: maintainability]

### 12.6 Phase 3: Extract Order Service (Weeks 23-36)

**Why third (and most time allocated)**: Most complex extraction due to saga. The `buy()` method performs an atomic cross-entity transaction spanning 4 services. This is the single hardest problem in the migration. [Source: critical-review]

**Important**: Prototype the saga BEFORE full extraction. If benchmarks show latency > 100ms or error rate > 0.1%, reassess decomposition boundaries. [Source: critical-review]

Steps:
1. Create Order Service with PostgreSQL
2. Implement saga state machine (`PENDING → RESERVED → EXECUTED → SETTLED`) [Source: maintainability]
3. Implement buy/sell with event-driven account balance reservation (choreography)
4. Connect to Quote Service's price cache (Kafka consumer)
5. Replace JMS `TradeBrokerQueue` with Kafka `order-commands` (partitioned by accountID)
6. Implement idempotency keys on all mutating operations [Source: security]
7. Build compensating transactions for all saga failure modes
8. Monolith delegates order operations to Order Service
9. Extensive saga testing (see Section 13.2)
10. Remove order-related code from monolith

**Performance validation** [Source: performance]:
- Order submission (async ack) ≤ 15ms p95
- Order completion (end-to-end saga) ≤ 100ms p95
- Zero lost orders during failover testing
- Settlement file generated correctly

**Security milestone**: Saga compensation tested; order integrity guaranteed; audit logging complete; IDOR protection on all order endpoints. [Source: security]

### 12.7 Phase 4: Extract Portfolio Service (Weeks 37-42)

**Why fourth**: Portfolio is a read-heavy view layer dependent on Order events. Simplest to extract once Order Service events are stable. [Source: maintainability]

Steps:
1. Create Portfolio Service with PostgreSQL
2. Consume `OrderCompleted` events to maintain holdings
3. Implement batch quote enrichment (call Quote Service for current prices)
4. Cache recent quote prices locally (1-second TTL) [Source: performance]
5. Expose portfolio query API with ownership validation (`jwt.sub == ownerAccountID`) [Source: security]
6. Remove portfolio code from monolith

**Performance validation** [Source: performance]:
- `getHoldings()` with enrichment ≤ 30ms p95

### 12.8 Phase 5: Settlement Adapter (Weeks 37-42, parallel with Phase 4)

1. Deploy Settlement Adapter in dedicated namespace
2. Implement fixed-width file generation from Order Service data
3. Implement SFTP transfer with GPG encryption [Source: security]
4. Implement reconciliation with conflict resolution rules
5. Test end-to-end with COBOL system in staging
6. Run parallel settlement (legacy + new adapter) for 2 weeks [Source: security]

**Security milestone**: File integrity verification; SFTP key rotation; reconciliation alerting. [Source: security]

### 12.9 Phase 6: Multi-Region Deployment + Streaming (Weeks 43-50)

1. Deploy Kafka MirrorMaker 2 for cross-region replication
2. Deploy WebSocket Gateways in US-East, EU-West, APAC
3. Implement regional routing in Istio (header-based, geo-based)
4. Deploy Quote Service instances in all regions
5. Route EU user orders to EU-West Order Service (GDPR) [Source: performance]
6. Performance-tune cross-region latency

**Performance validation** [Source: performance]:
- Intra-region quote streaming ≤ 100ms p95
- Cross-region replication lag ≤ 200ms p95
- Regional failover ≤ 30s

### 12.10 Phase 7: Decommission Monolith (Weeks 51-56)

1. Remove all traffic routing to monolith
2. Keep monolith in standby for 4 weeks (emergency rollback) [Source: security]
3. Route remaining traffic (home page, config, stats) to API Gateway [Source: performance]
4. Archive monolith database (encrypted, access-logged) [Source: security]
5. Final security audit and penetration test [Source: security]
6. Decommission monolith infrastructure

### 12.11 Rollback Strategy (Per Phase) [Source: critical-review + security]

Each phase has an independent rollback plan:
- **API Gateway routing** reverted to monolith within minutes
- **Debezium CDC** ensures monolith DB stays in sync during coexistence
- **Feature flags** control which backend serves each request
- **Canary deployments**: 5% → 25% → 50% → 100%
- Data reconciliation verified before each cutover

**Define rollback procedures explicitly**: For each phase, document how to re-route traffic to the monolith and how to reconcile data if rollback is needed. [Source: critical-review]

---

## 13. Testing Strategy

### 13.1 Test Pyramid per Service [Source: maintainability]

```
                    /  E2E (saga flows)  \           ← Few, slow, high-value
                   /  Contract (Pact/PactFlow) \      ← Medium count
                  /  Integration (Testcontainers) \   ← DB + Kafka
                 /  Unit (domain logic, state machines)\← Many, fast
```

### 13.2 Critical Test Scenarios [Source: maintainability]

| Scenario | Services Involved | Validates |
|---|---|---|
| Buy order happy path | Order, Account, Portfolio, Quote | Full saga completes, holdings updated |
| Buy with insufficient funds | Order, Account | Saga compensates, order cancelled |
| Quote Service down during buy | Order (cached price) | Order executes against cached price |
| GDPR erasure across services | Account, Order, Portfolio | All PII anonymized, completion tracked |
| Settlement file generation | Order, Settlement Adapter | Correct fixed-width format |
| Regional quote latency | Quote (multi-region) | <100ms within region |
| Canary deployment of Order Service | Order (v1 + v2) | Istio traffic splitting, no data corruption |
| Concurrent buy/sell on same account | Order, Account | No double-debit; saga serialization |
| IDOR attempts on holdings/orders | Portfolio, Order | Ownership validation blocks access |
[Source: maintainability + security]

### 13.3 Contract Testing [Source: maintainability]

Every inter-service boundary has consumer-driven contract tests (Pact):
- Order Service (consumer) defines expectations from Quote Service (provider)
- Account Service (consumer) defines expectations from Order events
- Tests run in CI for both consumer and provider
- Breaking changes caught before deployment

### 13.4 Load Testing Strategy [Source: performance]

| Test Type | Tool | Frequency | Configuration |
|-----------|------|-----------|---------------|
| Baseline regression | Gatling | Every deployment | 15K users, standard mix, 30 min |
| Stress test | Gatling | Weekly | Ramp to 100K users, find breaking point |
| Soak test | Gatling | Monthly | 50K users, 24 hours, detect memory leaks |
| Chaos test | Litmus/Chaos Monkey | Monthly | Kill pods, partition network, exhaust CPU |
| Regional failover | Custom scripts | Quarterly | Simulate full region outage |

### 13.5 Chaos Testing [Source: maintainability]

Post-migration chaos experiments:
- Kill Quote Service → verify Order Service uses cached prices
- Partition Kafka → verify services buffer events and recover
- Corrupt settlement file → verify adapter rejects and alerts
- Simulate EU data center failover → verify GDPR compliance maintained

### 13.6 Security Audit Checklist [Source: security]

**Pre-Migration (Phase 0):**
- [ ] All passwords hashed with argon2id
- [ ] All credit cards tokenized via Vault
- [ ] Passwords removed from all log statements and error messages
- [ ] Input validation on all user-facing parameters
- [ ] Native SQL queries parameterized
- [ ] Dependency vulnerability scan

**Per-Service (Each Phase):**
- [ ] mTLS enabled; `AuthorizationPolicy` restricts callers
- [ ] JWT validation; resource-level authorization
- [ ] No secrets in env vars or ConfigMaps
- [ ] Container security context applied
- [ ] Image scanned; no CRITICAL/HIGH CVEs
- [ ] Rate limiting applied; circuit breaker configured
- [ ] OpenTelemetry tracing (PII excluded)
- [ ] Audit logging for all mutations
- [ ] DB connection uses SSL; credentials rotated via Vault
- [ ] Network policies restrict egress

**GDPR-Specific:**
- [ ] EU user data stored exclusively in EU-West
- [ ] Right to erasure flow tested end-to-end
- [ ] DSAR aggregation tested
- [ ] Cross-region data flow audit enabled
- [ ] Privacy Impact Assessment completed

**Post-Migration:**
- [ ] Penetration test by independent firm
- [ ] Chaos engineering exercises
- [ ] Incident response runbook per service
- [ ] Security monitoring dashboards operational
- [ ] All legacy backups encrypted and access-logged

---

## 14. Capacity Planning and Cost

### 14.1 Expected Load Profile [Source: performance]

| Metric | Normal | Peak (market open/close) | Growth (1 year) |
|--------|--------|------------------------|-----------------|
| Concurrent users | 20,000 | 80,000 | 150,000 |
| Requests/sec | 5,000 | 20,000 | 40,000 |
| Orders/sec | 200 | 2,000 | 5,000 |
| Quote reads/sec | 2,000 | 10,000 | 20,000 |
| WebSocket connections | 10,000 | 40,000 | 80,000 |
| Kafka messages/sec | 1,000 | 5,000 | 15,000 |

### 14.2 Scalability Ceilings [Source: performance]

| Dimension | Ceiling | Limiting Factor | Can Be Raised? |
|-----------|---------|----------------|----------------|
| Concurrent users | 100,000 | WebSocket + API Gateway pods | Yes (horizontal) |
| Orders/sec | 10,000 | Order DB writes + Kafka partitions | Yes (sharding + partitions) |
| Quote reads/sec | 500,000 | Redis cache throughput | Yes (Redis cluster) |
| Quote writes/sec | 5,000 | Quote DB write throughput | Moderate (batch writes) |
| Market Summary | 50 req/sec (cache hit) | DB full scan cost | Yes (Kafka Streams pre-computation) |

### 14.3 Infrastructure Cost Projection [Source: performance]

| Component | Monthly Cost |
|-----------|-------------|
| Quote Service (6-15 pods) | $2,000 |
| Order Service (4-10 pods) | $1,500 |
| Account Service (4-6 pods) | $800 |
| Portfolio Service (4-6 pods) | $800 |
| API Gateway (6-20 pods) | $1,500 |
| WebSocket Gateway (6-15 pods) | $1,200 |
| Kafka (3 regions, 9 brokers) | $3,000 |
| PostgreSQL (4 databases, 8 instances) | $5,000 |
| Redis (3 regions, 6 nodes) | $1,500 |
| Istio/monitoring | $500 |
| **Total** | **~$17,800/month** |

**vs. monolith: ~$3,000-5,000/month** — 3-5x increase justified by 10x scalability headroom, fault isolation, and independent deployment velocity. [Source: performance]

**Critical consideration**: This cost increase must be validated against actual business value delivered. If the migration does not demonstrably improve deployment frequency, scalability, or reliability, the cost premium is not justified. [Source: critical-review]

---

## 15. Performance Baselines and Targets

### 15.1 Baseline Performance (Monolith) [Source: performance]

| Operation | Expected Monolith Latency | Post-Migration Target | Notes |
|-----------|--------------------------|----------------------|-------|
| `getQuote(symbol)` | 1-3ms | <5ms | JPA L2 cache hit |
| `getMarketSummary()` | 50-200ms | <20ms (Redis cached) | Currently 20s interval cache |
| `buy()` / `sell()` | 10-50ms (sync), 5-15ms (async) | <30ms (sync), <10ms (async ack) | Saga adds coordination |
| `getHoldings(userID)` | 5-20ms | <25ms (cross-service) | Requires quote enrichment |
| `login()` | 5-15ms | <20ms | Profile lookup + update |

### 15.2 Scalability Bottlenecks to Monitor [Source: performance]

| # | Bottleneck | Mitigation |
|---|-----------|------------|
| 1 | Market Summary full table scan (10K quotes) | Redis cache; Kafka Streams pre-computation |
| 2 | Quote DB write amplification (`SELECT FOR UPDATE`) | Batch updates; Redis write buffer |
| 3 | Cross-service saga latency (20-80ms) | Local caching of prices and balances |
| 4 | Connection pool exhaustion | PgBouncer; per-service limits |
| 5 | Kafka consumer lag on order commands | Auto-scale consumers; increase partitions |
| 6 | APAC quote latency (60-100ms replication) | Local quote computation per region |
| 7 | KEYGENEJB table lock | Snowflake IDs (must eliminate before migration) |
| 8 | JPA L2 cache stale data | Disable L2 cache; use Redis exclusively |
| 9 | Envoy sidecar memory (50-100MB × pods) | Consider ambient mesh |
| 10 | Settlement adapter single point of failure | Leader-election with standby |

---

## 16. Risk Summary

### 16.1 Technical Risks

| Risk | Probability | Impact | Mitigation |
|------|------------|--------|------------|
| Saga complexity unmanageable | Medium | High | Explicit state machines, saga dashboard, compensating action tests [Source: maintainability] |
| Shared event schema breaks consumers | Medium | High | Schema Registry with compatibility enforcement; contract tests [Source: maintainability] |
| Data inconsistency during dual-write | Medium | High | Debezium CDC + synchronous cutover; reconciliation jobs [Source: critical-review + security] |
| Distributed transaction latency | High | Medium | Accept 20-50ms regression; cache hot data locally [Source: performance] |
| Network partition between services | Medium | High | Circuit breakers; fallback to cached data; async retry [Source: performance] |
| Thundering herd on cache miss | Medium | High | Single-flight pattern (one request refreshes; others wait) [Source: performance] |
| GDPR erasure misses a service | Low | High | Data lineage registry in CI; erasure integration tests [Source: maintainability] |
| Timeline overrun | High | Medium | Budget 18-24 months; decision gates; 20% contingency [Source: critical-review] |

### 16.2 Security Risks [Source: security]

| Risk | Probability | Impact | Mitigation |
|------|------------|--------|------------|
| JWT key compromise | Low | Critical | Short expiry; rotation; revocation list; Vault-managed |
| Insider threat (service impersonation) | Low | Critical | mTLS with SPIFFE; strict AuthorizationPolicy; audit all calls |
| Supply chain attack | Medium | High | Dependency scanning; pinned deps; reproducible builds |
| Secrets leak in logs/traces | Medium | High | PII scrubbing; OpenTelemetry sanitization |
| Settlement file interception | Low | Critical | GPG encryption; SFTP; HMAC |
| GDPR violation (cross-region leak) | Low | Critical | Network policies; data classification; automated compliance |

### 16.3 Strategic Risks [Source: critical-review]

| Risk | Mitigation |
|------|------------|
| Microservices overhead exceeds monolith complexity for 5-entity system | Decision gates after each phase; 2-service fallback documented |
| Sunk-cost-driven continuation | Kill criteria defined; "stop and reassess" is an explicit option |
| Phase 3 reveals Order+Portfolio too tightly coupled | Saga prototype before full extraction; fallback: keep them together |
| Kafka operational overhead exceeds monolith | Monitor operational cost per phase vs. monolith baseline |

---

## 17. Key Architectural Decisions Summary

| Decision | Chosen | Rejected | Rationale |
|---|---|---|---|
| Service count | 5 services (with 2-service fallback) | 6+ services, monolith | Balance: enough separation for independent scaling; not so many that saga complexity explodes. Decision gates validate. [Source: critical-review + maintainability] |
| Saga pattern | Choreography (event-driven) | Orchestration (Temporal.io) | No god-service; better independent deployability; compensate with saga dashboard [Source: maintainability] |
| Data consistency | Eventual consistency with saga compensation | Distributed 2PC | 2PC doesn't scale and couples service availability [Source: maintainability] |
| Dual-write strategy | Debezium CDC + synchronous cutover per entity | Shared DB, application dual-write | Least-bad option; time-boxed [Source: critical-review + security] |
| Quote distribution | Kafka + MirrorMaker to regions | Direct WebSocket fan-out | Durability, replay, producer-consumer decoupling [Source: maintainability] |
| GDPR erasure | Event-driven with completion tracking + pseudonymous tokens | Synchronous API calls | Resilient, idempotent; token approach simplifies erasure [Source: security + critical-review] |
| Shared code | Event schemas + security utils only; NO shared domain models | Shared entity library | Shared entities reintroduce monolith coupling [Source: maintainability] |
| API Gateway | Dumb routing (Istio ingress) | Smart gateway with transformations | Business logic in services where it's testable [Source: maintainability] |
| Authentication | OAuth2/OIDC + JWT + SPIFFE | Simple session tokens | Industry standard; supports service-to-service auth [Source: security] |
| Timeline | 18-24 months | 9-13 months | Industry data for comparable migrations; includes learning curve [Source: critical-review] |
| Migration order | Quote → Account → Order → Portfolio | Big-bang or other order | Strangler fig; Quote cleanest boundary; Order most complex needs early validation [Source: maintainability + performance] |
| Cross-service queries | BFF first, CQRS if needed | Direct CQRS read models | Start simple; avoid premature optimization [Source: maintainability] |

---

## 18. Comparison Table — Winner Per Dimension

| Dimension | Weight | Winner | Justification |
|-----------|--------|--------|---------------|
| **Architecture & Service Decomposition** | 3 | Critical Review + Maintainability | Critical review questions necessity and proposes alternatives with decision gates. Maintainability provides coupling analysis and boundary clarity. Combined: decompose with eyes open. |
| **Security & Compliance** | 2 | Security | Uncontested. Only plan with threat model, auth architecture, container hardening, secrets management, audit logging. Augmented by critical review's GDPR erasure edge cases. |
| **Performance & Scalability** | 2 | Performance | Only plan with quantitative analysis: baselines, latency budgets, resource sizing, capacity/cost projections, performance gates. Augmented by critical review's cross-region realism. |
| **Data Migration & Persistence** | 1 | Maintainability + Critical Review | Maintainability for schema migration details and shared library guidance. Critical review for dual-write complexity analysis. Security for encryption requirements. |
| **Testing & Deployment** | 1 | Maintainability + Performance + Security | Maintainability for test pyramid and contract testing. Performance for load testing and gates. Security for audit checklists. All three layers needed. |

---

## Sources

- [WASdev/sample.daytrader7 - GitHub](https://github.com/WASdev/sample.daytrader7)
- [How to Break a Monolith into Microservices - Martin Fowler](https://martinfowler.com/articles/break-monolith-into-microservices.html)
- [Strangler Fig Pattern](https://www.baeldung.com/cs/microservices-strangler-pattern)
- [Saga Pattern - microservices.io](https://microservices.io/patterns/data/saga.html)
- [Istio Distributed Tracing](https://istio.io/latest/docs/tasks/observability/distributed-tracing/)
- [OpenTelemetry with Istio Integration](https://oneuptime.com/blog/post/2026-02-06-integrate-opentelemetry-istio-service-mesh/view)
- [Architecting for GDPR Compliance](https://developersvoice.com/blog/secure-coding/architecting-for-compliance/)
