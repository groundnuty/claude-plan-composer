# Merged Plan

## DayTrader 7 Monolith-to-Microservices Migration — Comprehensive Plan

---

## 1. Executive Summary

This plan decomposes the Apache DayTrader 7 Java EE monolith into independently deployable microservices on Kubernetes with Istio service mesh. It synthesizes four analytical lenses — critical review, maintainability, performance, and security — to produce a plan that is honest about risks, actionable in its recommendations, and grounded in the actual codebase.

**Key findings that shape this plan:**

1. **The decomposition must be justified, not assumed.** DayTrader 7 has 5 JPA entities and a modest codebase. A 6-service decomposition introduces distributed systems complexity that may exceed the monolith's total complexity. This plan recommends starting with 2-3 services and expanding only if measurable value is delivered. [Source: critical-review]
2. **Critical security vulnerabilities exist in the monolith and must be fixed before migration.** Passwords are stored in plaintext, credit cards are unencrypted, and passwords are leaked in error messages and logs. These must be remediated in Phase 0. [Source: security]
3. **The `buy()` transaction is the single hardest problem.** It spans 4 entities in a single JTA transaction today. Converting it to a distributed saga is the highest-risk, highest-cost element of the migration. The saga must be prototyped before committing to full decomposition. [Source: critical-review, maintainability]
4. **Performance baselines must be established before any code changes.** Without baselines, there is no way to validate that the migration delivers value. [Source: performance]

---

## 2. Critical Security Remediation (Pre-Migration)

Before any architectural changes, the following vulnerabilities in the current monolith must be fixed. These represent compliance violations (PCI-DSS, GDPR) that exist regardless of the migration. [Source: security]

| Vulnerability | Current State | Remediation |
|---|---|---|
| **Plaintext passwords** | `AccountProfileDataBean.passwd` stored as plain `String` | Hash with argon2id (cost ≥ 3); migration script hashes all existing passwords |
| **Unencrypted credit cards** | `AccountProfileDataBean.creditCard` in plaintext | Tokenize via HashiCorp Vault; store only tokens in DB |
| **Password in error messages** | `AccountDataBean.login()` includes password in `EJBException` | Remove password from all exception messages |
| **Password in trace logs** | `TradeSLSBBean.login()` logs `userID` and `password` | Remove password from all log statements |
| **No input validation** | Symbol lookups, userIDs, quantities unsanitized | Add validation: symbol `^[A-Z0-9.]{1,10}$`, userID length limits, quantity > 0 |
| **JPA injection risk** | Some queries use string concatenation (e.g., `quoteForUpdate`) | Parameterize all native SQL queries |
| **No authorization checks** | Any authenticated user can access any account/holding by ID | Add resource-level ownership checks on all data access endpoints |
| **No TLS internally** | All internal communication unencrypted | Istio mTLS (addressed in deployment phase) |

---

## 3. Service Decomposition

### 3.1 Recommended Approach: Start with 2-3 Services, Expand If Justified

**Rationale**: DayTrader 7 has 5 entities and a handful of business operations. The `buy()` method creates orders, debits accounts, creates holdings, and updates quote volumes in a single JPA transaction. Separating these into 4+ services requires a distributed saga that adds 20-80ms latency, compensating transaction logic, and significant operational complexity. A 2-3 service decomposition achieves the core scaling benefit (independent quote scaling) while avoiding the saga complexity of separating transactionally coupled entities. [Source: critical-review]

**Primary decomposition (recommended):**

| Service | Owns | Key Operations | Traffic Profile |
|---|---|---|---|
| **Trading Core Service** | `AccountDataBean`, `AccountProfileDataBean`, `OrderDataBean`, `HoldingDataBean` | Registration, login, buy, sell, portfolio queries, account management | Write-intensive for orders; mixed for accounts; read-heavy for portfolio. ~44% of traffic. |
| **Market Data Service** | `QuoteDataBean` | Quote retrieval, market summary, price streaming, quote updates | Read-heavy (99:1 read:write). ~40% of traffic. Independently scalable. |
| **Settlement Adapter** | (no owned entity — integration) | COBOL file generation, reconciliation | Batch processing; anti-corruption layer for legacy system |

**Traffic profile basis** [Source: performance]: From `TradeConfig.scenarioMixes` — Home: 20%, Quote: 40%, Login: 0%, Logout: 4%, Register: 2%, Account: 10%, Portfolio: 12%, Buy: 4%, Sell: 4%, Update: 4%. Quote retrieval dominates at 40%, making it the prime candidate for independent scaling. The current `MarketSummarySingleton` already caches with a 20-second `@Schedule` timer — this maps directly to a Redis-backed cache tier in the Market Data Service.

**Extended decomposition (only if decision gates are met after primary):**

| Service | Split From | Trigger for Split |
|---|---|---|
| **Account Service** | Trading Core | If GDPR data residency cannot be achieved within Trading Core; or if authentication needs independent scaling |
| **Order Service** | Trading Core | If order processing throughput exceeds what a single service can handle (>5,000 orders/sec) |
| **Portfolio Service** | Trading Core | If portfolio read queries create contention with order writes |

**Decision gate criteria for expanding decomposition** [Source: critical-review]:
- Prototype the `buy()` saga in isolation and benchmark against monolith JTA transaction
- If saga latency exceeds 100ms p95 or error rates exceed 0.1%, do not split Order from Account/Portfolio
- Measure team velocity — if deployment frequency improves, continue; if not, stop

### 3.2 Full 5-Service Decomposition (If Decision Gates Are Met)

If the decision gates justify further decomposition, the target services are:

| # | Service | Source Entities | DB Tables | Security Boundary |
|---|---|---|---|---|
| 1 | **Quote Service** | `QuoteDataBean`, `MarketSummarySingleton` | `quoteejb` | Publicly readable; write-restricted to `market-maker` role |
| 2 | **Account Service** | `AccountDataBean`, `AccountProfileDataBean` | `accountejb`, `accountprofileejb` | Sole issuer of JWT tokens; sole custodian of PII and credentials |
| 3 | **Order Service** | `OrderDataBean`, `DTBroker3MDB` | `orderejb` | Must verify caller identity; enforce account ownership |
| 4 | **Portfolio Service** | `HoldingDataBean` | `holdingejb` | Must enforce account ownership |
| 5 | **Settlement Adapter** | (adapter — no owned entity) | Settlement staging | Highest sensitivity — bridges to legacy COBOL system |

Supporting infrastructure remains the same regardless of decomposition level.

### 3.3 Coupling Risk Analysis [Source: maintainability]

**Risk 1: Order → Quote price coupling (HIGH)**
The monolith's `buy()` and `sell()` methods call `getQuote()` inline. Splitting into synchronous REST creates temporal coupling — Order cannot function if Quote is down.

*Mitigation*: Order processing maintains a local price cache (event-sourced from Quote Service via Kafka). Orders execute against cached price. This mirrors real exchange behavior where execution price may differ from quoted price.

*Maintainability impact*: Cache adds a component to reason about but removes a cascading failure mode. Net positive.

**Risk 2: Order → Account balance coupling (HIGH)**
`buy()` debits account balance; `sell()` credits it. In the monolith this is a single JPA transaction.

*Mitigation for 2-service approach*: Keep Account and Order in the same service — transaction remains local. This is the primary reason for the 2-service recommendation.

*Mitigation for 5-service approach*: Saga pattern (choreography-based) via domain events:
1. Order Service publishes `OrderCreated` event
2. Account Service reserves funds (`BalanceReserved` / `BalanceReservationFailed`)
3. Order Service confirms or cancels
4. Portfolio Service updates holdings on `OrderCompleted`

Each service must implement compensating actions. Explicit state machines in Order Service: `PENDING → RESERVED → EXECUTED → SETTLED` or `PENDING → RESERVED → CANCELLED`. Alternative to custom choreography: use **Temporal.io** as a durable workflow engine for saga orchestration — this provides built-in retry, compensation, and visibility at the cost of an additional infrastructure dependency. [Source: maintainability, security]

**Saga compensation complexity** [Source: critical-review]: If step 4 (holding creation) fails, steps 1-3 must reverse. But the quote price may have changed between step 1 and compensation. Compensation logic for financial operations is non-trivial. Users may see orders "pending" indefinitely if saga steps fail silently — the monolith's transactional guarantee made this impossible.

**Saga failure handling** [Source: critical-review, maintainability]: Failed saga steps must be routed to a **dead letter topic** (`order-commands-dlq`) for manual investigation. A **manual intervention dashboard** must display:
- Orders stuck in non-terminal states for >5 minutes
- Compensating transaction failures
- Dead letter queue depth and oldest message age
Operators must be able to retry or manually complete/cancel stuck orders from this dashboard. Alert on DLQ depth >0 via PagerDuty.

**Risk 3: Portfolio → Order → Quote join queries (MEDIUM)**
Portfolio views join holdings, orders, and quotes. Post-decomposition requires cross-service aggregation.

*Mitigation*: Start with BFF/API Gateway composition (stateless, simpler). Move to CQRS read model only if latency is unacceptable. [Source: maintainability]

**Risk 4: Market Simulation as orchestrator (LOW for benchmarks)**
`resetTrade` and `TradeBuildDB` reach into all tables. Each service exposes `/admin/reset`. Keep as explicit orchestration (not events) for debuggability. Acceptable because reset is a benchmark operation. [Source: maintainability]

### 3.4 Boundary Clarity Evaluation [Source: maintainability]

| Boundary | Clarity | Issue |
|---|---|---|
| Quote ↔ Order | **Clear** | Well-defined via price events |
| Account ↔ Order | **Moderate** | Saga coupling if separated; trivial if co-located |
| Portfolio ↔ Order | **Moderate** | Holding creation triggered by order completion |
| Account ↔ Portfolio | **Clear** | Portfolio scoped by accountId, no shared state |
| Settlement Adapter ↔ Order | **Clear** | Batch file interface is a natural anti-corruption layer |

### 3.5 Alternative Considered: Modular Monolith [Source: critical-review]

A modular monolith (separate Maven modules with enforced boundaries, deployed as one unit) would achieve fault isolation via bulkheads and independent development at a fraction of the operational cost. Rejected only because the migration requirements explicitly call for microservices on Kubernetes, and because Market Data's independent scaling provides genuine value.

---

## 4. Data Strategy

### 4.1 Database-per-Service

| Service | Database | Encryption | Scaling Strategy |
|---|---|---|---|
| Trading Core (or Account if split) | PostgreSQL (EU-primary for GDPR) | PII: AES-256-GCM column-level; credentials: argon2id hash; credit cards: Vault tokens; financial data: TDE | EU-West primary for EU users; US-East for non-EU |
| Market Data (Quote) | PostgreSQL + Redis cache | Not needed (public market data) | Read replicas per region; Redis per region |
| Order (if split from Trading Core) | PostgreSQL | TDE for financial data | Partitioned by date; archival after settlement |
| Portfolio (if split) | PostgreSQL | TDE | Co-located with Account initially |
| Settlement Adapter | PostgreSQL | TDE + HMAC integrity | Audit trail for reconciliation |

### 4.2 Data Classification [Source: security]

| Field | Classification | Residency Constraint | Encryption |
|---|---|---|---|
| userID, fullName, address, email | PII | Region-bound | Column-encrypted (AES-256-GCM) |
| creditCard | Sensitive PII | Region-bound | Tokenized (Vault) |
| password | Credential | Region-bound | Hashed (argon2id) |
| accountID | Pseudonymous ID | Cross-region OK | Not encrypted |
| balance, order amounts | Financial | Region-bound for EU users | TDE |
| symbol, companyName, price, volume | Public market data | Global | Not encrypted |

### 4.3 Key Sequence Migration [Source: performance]

The `KEYGENEJB` table-based ID generation (`@TableGenerator` with `allocationSize=1000`) creates a global contention point. In the monolith, JPA batches 1000 IDs, but cross-service access would serialize order creation.

**Resolution**: Each service uses its own ID generation:
- **Order processing**: Snowflake-style IDs (timestamp + worker + sequence) — zero DB contention
- **Account**: UUID or database sequences — registration is low-volume
- **Quote**: Symbol is already the natural key (no generation needed)

**Performance impact**: Eliminates a table-level lock that stalls under high concurrent order volume.

### 4.4 Data Synchronization

- **Event-driven**: Services publish domain events to Kafka. Cross-service queries use eventual consistency.
- **Saga pattern**: Multi-step transactions (e.g., buy order → debit account → create holding) use choreography-based sagas via Kafka, or optionally **Temporal.io** for durable workflow orchestration. Choreography distributes logic and allows independent deployment, avoiding a god-service coordinator. Temporal.io provides built-in retry and visibility but adds infrastructure. Compensate for debugging difficulty with a saga visualization dashboard and dead letter queue monitoring. [Source: maintainability, security]
- **CQRS**: Read-heavy services (Quote, Portfolio) maintain materialized views only if BFF latency proves unacceptable.
- **Schema versioning**: Kafka topic schemas versioned via Avro + Schema Registry with backward compatibility enforcement. Breaking schema changes are the #1 cause of cross-service breakage. [Source: maintainability]
- **Kafka as transport, not database**: Use Kafka for event transport only. Each service materializes state into PostgreSQL. Kafka is not optimized for random-access queries. [Source: maintainability]

### 4.5 Dual-Write Strategy During Migration [Source: critical-review]

The dual-write transition period is the core technical challenge of the migration. The plan does not hand-wave this.

**Recommended approach: Synchronous cutover per entity (Option 4)**
- Route 100% of traffic for one entity at a time to the new service
- Requires monolith modification to call the microservice for that entity during transition
- This is the least bad option — avoids CDC lag, avoids application-level dual-write inconsistencies

**Alternative: Change Data Capture (Debezium)** [Source: security]
- Use Debezium CDC from monolith database to stream changes to service databases
- Acceptable for read-only services (Quote Service) where eventual consistency is tolerable
- Not acceptable for transactional services (Account, Order) where stale reads could cause financial errors

**What to avoid**:
- Application-level dual-write (guaranteed inconsistencies without 2PC)
- Shared database long-term (defeats purpose of decomposition)
- Shared database access via views/synonyms must be strictly time-boxed and eliminated by phase end [Source: maintainability]

### 4.6 GDPR Data Residency

**Architecture decision**: Account Service (or Trading Core if not split) is the **single owner** of PII. EU user data resides in EU-West PostgreSQL. Non-EU users in US-East.

**Design principle**: Use pseudonymous user tokens across all services from day one. Only the Account Service maps tokens to PII. This makes right-to-erasure trivial: delete the mapping and all other data becomes anonymized. [Source: critical-review]

**Right to Erasure implementation** [Source: security]:
1. Account Service receives erasure request, verifies identity (**MFA required**)
2. Erasure Orchestrator publishes `UserDeletionRequested { accountID }` to Kafka
3. Each subscribing service processes the event:
   - Account Service: pseudonymizes PII (replace name/address/email with hashes), deletes credentials, marks account `deleted`
   - Order Service/Trading Core: pseudonymizes order records (retain for regulatory period but strip PII linkage)
   - Portfolio Service/Trading Core: removes holdings
   - Settlement Adapter: pseudonymizes settlement records
4. Each service publishes `UserDeletionCompleted { accountID, serviceName }`
5. Account Service confirms all services completed within 30-day GDPR window
6. Erasure itself logged (without PII) for compliance proof
7. Use **transactional outbox pattern** for guaranteed delivery of erasure events. Erasure events are idempotent (re-anonymizing already-anonymized data is a no-op). [Source: maintainability]

**Maintainability safeguard**: Maintain a **data lineage registry** — a config file listing which services hold PII fields. CI pipeline validates that every service in the registry has an erasure event handler. [Source: maintainability]

**Cross-region data flow enforcement** [Source: security]:
- Istio `NetworkPolicy` prevents EU-region pods from sending PII to non-EU endpoints
- Data classification labels embedded in Kafka message headers (e.g., `data-classification: PII`, `data-region: EU-West`); consumers validate region compliance before processing and reject messages that violate residency constraints
- Audit trail on all cross-region data flows for compliance verification

**Hard problems acknowledged** [Source: critical-review]:
- Kafka events are immutable — erasure requires log compaction with tombstones (only for keyed topics, only eventually)
- The COBOL settlement system is not under our control — erasure requires contractual agreement with the legacy system owner
- Distributed tracing data (Jaeger/Tempo) has no user-level deletion API — use pseudonymous IDs in spans from day one
- Database backups require "pending erasure" list applied on restore

### 4.7 Data Subject Access Requests (DSAR) [Source: security]

- Account Service acts as aggregation point
- On DSAR request: queries each service for data associated with `accountID`, compiles portable data package (JSON)
- Rate-limited: 1 DSAR per user per 30 days

---

## 5. Security Architecture & Threat Model

### 5.1 Authentication & Authorization [Source: security]

#### External Authentication (User → API Gateway)
- **OAuth 2.0 / OpenID Connect** with Account Service (or Trading Core) as Identity Provider
- JWT access tokens (short-lived, 15 min) + opaque refresh tokens (stored server-side, 7 days)
- MFA for high-value operations (withdrawals, profile changes)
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

#### Service-to-Service Authentication
- **mTLS** via Istio service mesh — all inter-service communication encrypted and mutually authenticated
- **SPIFFE IDs** for service identity (e.g., `spiffe://daytrader.io/ns/prod/sa/order-service`)
- Istio `AuthorizationPolicy` enforces which services can call which endpoints:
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

#### Authorization Model
- **RBAC** with fine-grained policies:
  - `trader`: buy/sell own portfolio, view own account
  - `admin`: run benchmarks, reset trades, view all accounts
  - `market-maker`: update quote prices (for simulation)
  - `settlement-service`: read completed orders, adjust balances
- **Resource-level authorization**: Every request verifies `request.userID == resource.ownerID`. The current monolith has no such check — any authenticated user could access any other user's data by guessing IDs.

### 5.2 Threat Model (STRIDE) [Source: security]

| Threat | Category | Mitigation |
|---|---|---|
| Credential theft via plaintext storage | Information Disclosure | argon2id hashing; Vault tokenization for credit cards |
| Password in error messages/logs | Information Disclosure | Remove from all exception messages and trace output |
| IDOR on holdings/orders | Elevation of Privilege | Ownership checks: `holding.account.userID == jwt.sub` |
| Order manipulation (buy on another's account) | Spoofing/Tampering | Extract userID exclusively from JWT, never from request body |
| Quote price manipulation | Tampering | Restrict `updateQuotePriceVolume` to `market-maker` role; rate limiting |
| Replay attacks on orders | Tampering | Idempotency keys on all mutating operations |
| Man-in-the-middle on inter-service calls | Information Disclosure/Tampering | mTLS via Istio `PeerAuthentication` STRICT mode |
| Settlement file tampering | Tampering | HMAC-SHA256 signatures; GPG encryption in transit |
| DDoS on quote streaming | Denial of Service | Rate limiting at gateway; connection limits per client |
| SQL injection via quote symbol | Tampering | Parameterize all queries; input validation |
| Kafka message forgery | Spoofing | Kafka ACLs; SASL_SSL authentication |
| Cross-region data leak (GDPR) | Information Disclosure | Istio network policies; data classification labels in Kafka headers |
| Admin function abuse | Elevation of Privilege | Separate admin namespace; additional MFA; audit logging |

### 5.3 API Gateway Security Controls [Source: security]

- **Rate Limiting**: Per-user and per-IP (100 req/min quotes, 10 req/min orders)
- **WAF Rules**: OWASP CRS ruleset; block SQL injection, XSS, path traversal
- **Request Validation**: OpenAPI schema validation at gateway; reject malformed requests
- **CORS**: Strict origin whitelist; no wildcard
- **Security Headers**: HSTS, CSP, X-Content-Type-Options, X-Frame-Options
- **Bot Detection**: CAPTCHA on registration; fingerprinting on login

### 5.4 Secrets Management [Source: security]

- **HashiCorp Vault** for all secrets (DB credentials, API keys, encryption keys, JWT signing keys)
- Kubernetes CSI secrets driver — inject as ephemeral volumes, never environment variables
- Automatic rotation: DB credentials (24h), JWT signing keys (7d with 14d validation window), mTLS certs (24h via Istio Citadel)
- **No secrets in container images, ConfigMaps, or Git repositories**

### 5.5 Audit & Accountability [Source: security]

- **Immutable audit log** for all security-relevant events: login/logout, registration, password changes, buy/sell orders, balance changes, admin operations, settlement file generation
- Audit events to dedicated Kafka topic → append-only storage (S3 Object Lock)
- Each event: timestamp, actor (userID or serviceID), action, resource, outcome, trace ID, source IP
- **Retention**: 7 years for financial transactions; GDPR-compliant deletion of PII fields via pseudonymization

---

## 6. Real-Time Market Data Streaming

### 6.1 Current Architecture [Source: performance]

The `DTStreamer3MDB` consumes from `TradeStreamerTopic` (JMS topic) and fires CDI events to WebSocket endpoints. `TradeSLSBBean` publishes quote price changes to this topic after each trade. Current streaming is limited to 5% of symbols (`TradeConfig.getPercentSentToWebsocket()`).

### 6.2 Target Architecture

```
Quote Price Update Flow:
  Order/Trading Service (trade execution)
    → Kafka topic: "quote-price-changes" (partitioned by symbol hash)
      → Quote/Market Data Service (updates DB + Redis cache)
        → Kafka topic: "quote-stream" (multi-region replicated)
          → Regional WebSocket Gateway (per data center)
            → Client WebSocket connections
```

### 6.3 Latency Budget Analysis [Source: performance, critical-review]

| Hop | Expected Latency | Cumulative |
|---|---|---|
| Trade execution → Kafka (local broker) | 2-5ms | 5ms |
| Kafka → Quote Service (consume + DB update) | 5-15ms | 20ms |
| Quote Service → Kafka "quote-stream" | 2-5ms | 25ms |
| Regional Kafka → WebSocket Gateway | 2-5ms | 30ms |
| WebSocket push to client | <1ms | 31ms |
| **Total intra-region** | | **~31ms** ✅ |

Cross-region replication adds:
- US-East → EU-West: 40-80ms (physics: ~80-90ms network RTT)
- US-East → APAC: 60-100ms (physics: ~150-200ms network RTT)

**Realistic SLA** [Source: critical-review]: The <100ms target is achievable intra-region (P99) but physically impossible cross-region for APAC if the source is US-East. The plan must specify whether the SLA is P50, P99, or P99.9 — at P99.9, even intra-region Kafka can breach 100ms under GC pressure.

**Revised targets**:
- Intra-region: <100ms P99
- US-East → EU-West: <200ms P99
- US-East → APAC: <300ms P99

**Mitigation for APAC**: Deploy independent quote computation per region (each region's Quote Service receives raw trade events and computes prices locally) to eliminate cross-region data dependency. Accept that quotes may briefly diverge between regions. [Source: critical-review, performance]

### 6.4 WebSocket Gateway Capacity [Source: performance]

With 10,000 quotes and 5% streaming:
- 500 symbols get real-time WebSocket updates
- At peak trading (~100 trades/sec): ~100 WebSocket messages/sec
- Each gateway pod handles 10,000 concurrent connections (epoll-based Netty)
- At 50,000 concurrent users: 5 gateway pods per region

### 6.5 Streaming Security Controls [Source: security]

- **Kafka**: SASL_SSL with mutual TLS; ACLs restrict producers (only Quote Service) and consumers
- **WebSocket Gateway**: JWT authentication on connection upgrade; per-client rate limiting
- **Data integrity**: Each quote update includes HMAC-SHA256 signature; consumers verify before processing
- **Anti-spoofing**: WebSocket connections validated against API Gateway session

---

## 7. Legacy COBOL Settlement Integration

### 7.1 Adapter Architecture

```
Order/Trading Service → Kafka topic: "completed-orders"
  → Settlement Adapter (K8s CronJob, runs at EOD)
    → Reads completed orders from topic
    → Transforms to fixed-width file format
    → Signs with HMAC-SHA256, encrypts with GPG
    → Writes to SFTP mount
    → COBOL system picks up file
    → COBOL writes settlement confirmations
    → Settlement Adapter reads confirmations (polls)
    → Validates file integrity, parses response
    → Publishes "OrderSettled" events to Kafka
```

### 7.2 Settlement File Format [Source: security]

Fixed-width file with header, detail, and trailer records:
- **Header**: File date, sequence number, record count, HMAC signature
- **Detail**: Order ID (20), Account ID (15), Symbol (10), Type (4), Quantity (12), Price (12), Total (15), Status (8)
- **Trailer**: Record count, total value checksum

File format defined in a schema file within the adapter's repo (not hardcoded). Changes to COBOL field widths only require adapter changes. [Source: maintainability]

### 7.3 Critical Issues [Source: critical-review]

1. **Reconciliation conflict resolution**: If the Order Service saga marks an order as "failed" (compensation triggered) while COBOL has settled it — who is the source of truth? **Rule**: COBOL settlement confirmation is authoritative for settled orders. The adapter must detect and flag this conflict for manual resolution.

2. **Idempotency**: Batch files may be re-processed. The adapter must ensure re-processing doesn't double-count settlements. Use order ID as idempotency key; the fixed-width format must include it.

3. **Settlement freeze window**: If orders are still flowing through saga processing at EOD cutoff, the adapter's snapshot may be inconsistent. **Mitigation**: Implement a point-in-time snapshot — adapter reads only orders completed before a defined cutoff timestamp.

### 7.4 Security Controls [Source: security]

- File integrity: HMAC-SHA256 over all detail records
- File encryption: GPG with COBOL system's public key
- Transport: SFTP with SSH key authentication; no password auth; IP whitelist
- Fixed-width file parsing: strict field-length validation on inbound response files (buffer overflow defense)
- Settlement Adapter runs in its own Kubernetes namespace with dedicated service account
- Access: no other service can access SFTP credentials
- **Audit**: Every file generation, transfer, and processing event logged with checksums [Source: security]

### 7.5 Performance Characteristics [Source: performance]

| Metric | Estimate |
|---|---|
| Daily order volume | 100K - 1M orders |
| File size | ~200MB at 1M orders (~200 bytes/order) |
| File generation time | 5-30 seconds |
| File transfer time | 10-60 seconds (200MB over 100Mbps) |
| Pod spec | 1 replica, 1 CPU, 1GB RAM, PersistentVolume for staging |
| Memory for buffering | Up to ~500MB with overhead for 1M records |

Risk: If adapter pod crashes before file write, orders re-read from Kafka (consumer offset management critical). Use leader-election with standby. [Source: performance]

---

## 8. Performance Baselines and Capacity Planning

### 8.1 Pre-Migration Benchmarks (REQUIRED) [Source: performance]

These must be established before migration begins:

| Benchmark | Method | Target Metric |
|---|---|---|
| Monolith baseline throughput | JMeter/Gatling against `TradeScenarioServlet` with 15K users, 10K quotes | Requests/sec at p50, p95, p99 |
| Database query latency profile | JPA SQL logging + slow query log | Per-query timing for all named queries |
| JMS throughput | Measure `DTBroker3MDB` and `DTStreamer3MDB` rates using existing `TimerStat` infrastructure | Messages/sec, `publishTime`-to-`receiveTime` delta |
| Market summary cost | Profile `MarketSummarySingleton.updateMarketSummary()` which scans ALL quotes, sorts by `change1` | Query time for `ORDER BY change1 DESC` on 10K quotes |
| Connection pool saturation | Monitor `conMgr1` (100 min/max pool) | Pool wait time, active connections |
| GC pause impact | GC logging on Liberty JVM | p99 tail latency correlation with GC |

### 8.2 Baseline Latency Estimates [Source: performance]

| Operation | Monolith Latency | Post-Migration Target | Notes |
|---|---|---|---|
| `getQuote(symbol)` | 1-3ms | <5ms | Network hop added; JPA L2 cache → Redis |
| `getMarketSummary()` | 50-200ms | <20ms | Redis cache replaces full table scan + sort |
| `buy()` / `sell()` | 10-50ms (sync), 5-15ms (async+JMS) | <30ms (2-svc), <100ms (5-svc saga) | Saga adds coordination overhead |
| `getHoldings(userID)` | 5-20ms | <25ms | Cross-service if quote join needed |
| `login()` | 5-15ms | <20ms | Profile lookup + account update |

### 8.3 Order Processing Performance Deep-Dive [Source: performance]

**Current order processing modes** (from `TradeConfig`):
- `SYNCH` (mode 0): Synchronous completion in same thread
- `ASYNCH_2PHASE` (mode 1): JMS queue (`TradeBrokerQueue`) → `DTBroker3MDB` completes order
- `ASYNCH_MANAGEDTHREAD` (mode 2): `ManagedThreadFactory` spawns `CompleteOrderThread`

**Microservice order processing**: Replace JMS with Kafka topic `order-commands` (partitioned by `accountID` for ordering guarantees per user):
1. Buy/Sell request → Order Service API → Validate → Create order (status: "open") → Produce to Kafka → Return order ID immediately (async ack)
2. Order Processor consumes → Saga: debit account → create holding → update quote volume → Mark order completed/cancelled → Produce to `order-events`
3. Failed saga steps → **Dead letter topic** (`order-commands-dlq`) for manual investigation and retry

| Metric | Monolith | Microservices Target |
|---|---|---|
| Peak order rate | ~500/sec (single DB) | ~5,000/sec (Kafka + partitioned DBs) |
| Order completion (sync) | 10-50ms | N/A (all async) |
| Order completion (async) | 15-100ms (JMS) | 20-80ms (Kafka saga) |

**Saga performance**: Sequential saga ~20ms (account debit → holding creation → quote update). Choreography with partial parallelism ~12ms (account debit must precede holding creation). [Source: performance]

### 8.4 Scalability Ceilings [Source: performance]

| Dimension | Ceiling | Limiting Factor | Can Be Raised? |
|---|---|---|---|
| Concurrent users | 100,000 | WebSocket + API Gateway pods | Yes (horizontal) |
| Orders/sec | 10,000 | Order DB writes + Kafka partitions | Yes (sharding + partitions) |
| Quote reads/sec | 500,000 | Redis cache throughput | Yes (Redis cluster) |
| Quote updates/sec | 5,000 | Quote DB writes | Moderate (batch writes, buffering) |

### 8.5 Identified Bottlenecks and Mitigations [Source: performance]

| # | Bottleneck | Mitigation |
|---|---|---|
| 1 | Market Summary full table scan (10K quotes every 20s) | Redis cache; Kafka Streams pre-computation; increase refresh interval under load |
| 2 | Quote DB write amplification (`SELECT FOR UPDATE` per trade) | Batch price updates; Redis write buffer, async flush |
| 3 | Cross-service saga latency (20-80ms vs 10-50ms monolith) | Accept in 5-svc model; avoid entirely in 2-svc model |
| 4 | Connection pool exhaustion | PgBouncer; per-service limits; verify PostgreSQL `max_connections` matches Envoy pool × pod count |
| 5 | Kafka consumer lag | Auto-scale consumers; increase partitions; optimize consumer processing |
| 6 | JPA L2 cache stale data in distributed setup | Disable JPA L2 cache; use Redis as explicit distributed cache |
| 7 | `KEYGENEJB` table-level lock | Snowflake IDs (eliminated before migration) |
| 8 | Envoy sidecar memory (50-100MB × pods) | Accept overhead or evaluate Istio ambient mesh (sidecar-less) |
| 9 | Thundering herd on cache miss (e.g., Redis eviction of market summary) | Single-flight pattern: one request refreshes cache, others wait [Source: performance] |
| 10 | GDPR cross-region latency for EU user orders | Route EU users to EU-West Order Service via Istio header-based routing; cache EU balances with 1s TTL for pre-validation [Source: performance] |

### 8.6 Kubernetes Resource Planning [Source: performance]

| Service | Min Replicas | Max Replicas (HPA) | CPU Req/Limit | Memory Req/Limit | HPA Trigger |
|---|---|---|---|---|---|
| Market Data (Quote) | 3 (per region) | 15 | 500m/2000m | 512Mi/1Gi | CPU >60% or p95 >10ms |
| Trading Core / Order | 2 | 10 | 500m/2000m | 512Mi/1Gi | Kafka lag >1000 or CPU >70% |
| Account (if split) | 2 | 6 | 250m/1000m | 512Mi/1Gi | CPU >70% |
| Portfolio (if split) | 2 | 6 | 250m/1000m | 256Mi/512Mi | CPU >70% |
| API Gateway | 3 | 20 | 250m/1000m | 256Mi/512Mi | Req/sec >5000/pod |
| WebSocket Gateway | 3 (per region) | 15 | 500m/1000m | 512Mi/2Gi | Connections >8000/pod |
| Settlement Adapter | 1 | 1 | 250m/500m | 512Mi/1Gi | N/A |

### 8.7 Kafka Cluster Sizing [Source: performance]

| Parameter | Value | Rationale |
|---|---|---|
| Brokers per region | 3 | Minimum for `replication.factor=3` |
| `quote-price-changes` partitions | 32 | 32 parallel consumers |
| `order-commands` partitions | 64 | Partitioned by accountID hash |
| `order-events` partitions | 16 | Lower volume; settlement adapter |
| Retention | 7 days | Sufficient for replay |
| Peak throughput | 10,000 messages/sec | Within 3-broker capacity |

### 8.8 Database Resource Requirements [Source: performance]

| Database | Instance Type | Storage | Connection Pool | Replication |
|---|---|---|---|---|
| Quote DB | db.r6g.xlarge (4 vCPU, 32GB) | 100GB SSD, 3000 IOPS | 100 per service instance | 1 primary + 2 read replicas per region |
| Order DB | db.r6g.xlarge | 500GB SSD, 6000 IOPS | 50 per service instance | 1 primary + 1 replica; partitioned by month |
| Account DB | db.r6g.large (2 vCPU, 16GB) | 50GB SSD, 3000 IOPS | 30 per service instance | 1 primary (EU-West) + 1 replica (US-East) |
| Portfolio DB | db.r6g.large | 100GB SSD, 3000 IOPS | 30 per service instance | Co-located with Account initially |

### 8.9 Capacity Planning Growth Projections [Source: performance]

| Metric | Normal | Peak (market open/close) | 1-Year Growth |
|---|---|---|---|
| Concurrent users | 20,000 | 80,000 | 150,000 |
| Requests/sec | 5,000 | 20,000 | 40,000 |
| Orders/sec | 200 | 2,000 | 5,000 |
| Quote reads/sec | 2,000 | 10,000 | 20,000 |
| WebSocket connections | 10,000 | 40,000 | 80,000 |
| Kafka messages/sec | 1,000 | 5,000 | 15,000 |

### 8.10 Infrastructure Cost Projection [Source: performance]

| Component | Monthly Cost |
|---|---|
| Quote/Market Data Service pods | $2,000 |
| Order/Trading Core pods | $1,500 |
| Account + Portfolio pods | $1,600 |
| API + WebSocket Gateways | $2,700 |
| Kafka (3 regions) | $3,000 |
| PostgreSQL (4 databases) | $5,000 |
| Redis (3 regions) | $1,500 |
| Istio/monitoring | $500 |
| **Total** | **~$17,800/month** |

vs. monolith: ~$3,000-5,000/month. Cost increase of 3-5x, justified by 10x scalability headroom and fault isolation.

---

## 9. Deployment Architecture

### 9.1 Kubernetes Namespace Layout [Source: security]

```
Kubernetes Cluster (per region)
├── daytrader-prod (service deployments)
├── daytrader-infra (Kafka via Strimzi, Redis Sentinel, PostgreSQL via CloudNativePG)
├── daytrader-observability (OpenTelemetry Collector, Jaeger, Prometheus, Grafana)
├── daytrader-security (HashiCorp Vault, cert-manager, OPA Gatekeeper)
└── istio-system (Istio control plane)
```

### 9.2 Per-Service Deployment Requirements

Each service Helm chart includes:
- **Liveness probe**: `/health/live` (process alive?)
- **Readiness probe**: `/health/ready` (DB, Kafka connectivity)
- **Startup probe**: `/health/started` (for slow JVM warmup; Kafka consumer rebalance can take 10-30s) [Source: performance]
- **Circuit breaker**: Istio `DestinationRule` with outlier detection (5xx threshold, ejection)
- **PodDisruptionBudget**: For rolling updates
- **HorizontalPodAutoscaler**: Demand-based scaling

Circuit breaker configuration:
```yaml
apiVersion: networking.istio.io/v1beta1
kind: DestinationRule
spec:
  trafficPolicy:
    connectionPool:
      tcp:
        maxConnections: 100
      http:
        h2UpgradePolicy: DEFAULT
        maxRequestsPerConnection: 1000
    outlierDetection:
      consecutive5xxErrors: 5
      interval: 10s
      baseEjectionTime: 30s
      maxEjectionPercent: 50
```

### 9.3 Istio Service Mesh Performance Overhead [Source: performance]

| Metric | Overhead |
|---|---|
| Latency per hop | +0.5-2ms (Envoy proxy) |
| Memory per pod | +50-100MB |
| CPU per pod | +50-100m (mTLS + telemetry) |
| End-to-end (3 hops) | +3-6ms cumulative |

**Note on Istio necessity** [Source: critical-review]: Istio may be overkill for 2-3 services. Consider Linkerd (lighter weight) or Spring Cloud + resilience4j for the initial deployment. Move to Istio only when service count or traffic management complexity warrants it. The plan chose the most complex mesh without justifying why.

**Critical tuning**: `maxConnections: 100` per service mirrors Liberty `conMgr1` pool. If Quote Service scales to 10 pods, each with 100 Envoy connections, Quote DB needs 1,000 concurrent connections — verify PostgreSQL `max_connections`. [Source: performance]

### 9.4 Container Security [Source: security]

- **Base images**: Distroless or Alpine; no shell in production
- **Non-root execution**: UID 1000
- **Read-only root filesystem**: Writable only `/tmp` and data volumes
- **Security context**:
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
- **Image scanning**: Trivy in CI/CD; block CRITICAL/HIGH CVEs
- **Pod Security Standards**: `restricted` policy via OPA Gatekeeper
- **Network Policies**: Default-deny ingress/egress per namespace; explicit allowlists

### 9.5 Observability Stack

| Concern | Tool | Rationale |
|---|---|---|
| Distributed tracing | OpenTelemetry → Jaeger/Tempo | Critical for debugging saga flows; **PII excluded from spans** [Source: security] |
| Metrics | Prometheus + Grafana | Per-service dashboards; alert on saga failure rates |
| Logging | Structured JSON → Loki/ELK | Correlation IDs (trace ID) in every log line |
| Service mesh | Istio telemetry | mTLS, traffic shifting, retry policies |

**Trace sampling** [Source: performance]: At 10,000 req/sec → ~100MB/sec trace data (~5-10KB per trace at 5 spans average). Sample at 1-5% with **tail-based sampling** to capture 100% of slow/error traces.

**Sensitive data exclusion** [Source: security]: Trace spans must NOT include passwords, credit card numbers, or PII in attributes. OpenTelemetry sanitization processors strip sensitive fields. Retention: 30 days.

**Key Performance Indicators** [Source: performance]:

| KPI | Alert Threshold |
|---|---|
| p99 latency per endpoint | >200ms reads, >500ms writes |
| Error rate (5xx) | >0.1% over 5 min |
| Kafka consumer lag | >5000 on `order-commands` |
| DB connection pool utilization | >80% for 2 min |
| Redis cache hit ratio | <90% for quote cache |
| Pod restart rate | >2 in 5 min |
| Cross-region replication lag | >200ms sustained |
| Dead letter queue depth | >0 (alert immediately) |

---

## 10. API Contracts and Shared Libraries

### 10.1 Interface Design [Source: maintainability]

Each service exposes:
1. **Synchronous REST API** (OpenAPI 3.0) — for request/response queries
2. **Async event API** (AsyncAPI 2.0) — for domain events via Kafka
3. **gRPC** (optional, internal high-throughput paths)

**Principle**: REST for external/UI consumption, events for cross-service state propagation. Avoid using events for request/response (creates invisible coupling and nightmarish debugging).

### 10.2 Shared Libraries [Source: maintainability]

**Create shared libraries for**:
- Event schema definitions (Avro schemas in `daytrader-events` repo, versioned with Schema Registry + backward compatibility enforcement)
- OpenTelemetry instrumentation bootstrap
- Health check endpoint boilerplate
- JWT validation library, encryption utilities, audit event schema [Source: security]

**Do NOT create shared libraries for**:
- Domain models (each service defines own DTOs; sharing `AccountDataBean` reintroduces monolith coupling)
- Database access utilities (each service owns its persistence layer)
- "Common utilities" grab-bag libraries (coupling magnets)

**Versioning**: The shared event schema library is the riskiest shared component. Version strictly (SemVer). Each service pins to a specific version. Never force simultaneous upgrades. [Source: maintainability]

### 10.3 API Gateway Routing [Source: maintainability]

Istio ingress with path-based routing:
- `/api/quotes/**` → Market Data Service
- `/api/accounts/**` → Account/Trading Core Service
- `/api/orders/**` → Order/Trading Core Service
- `/api/portfolio/**` → Portfolio/Trading Core Service

Existing monolith endpoints (`/TradeApp/*`) continue during migration. New endpoints at `/api/*`.

**Principle**: Dumb routing only. No business logic in the gateway — keeps logic testable within services. [Source: maintainability]

---

## 11. Migration Sequencing (Strangler Fig)

### Phase 0: Security Remediation & Foundation (Weeks 1-6)

**Security remediation in the monolith (do this FIRST)** [Source: security]:
1. Hash all passwords with argon2id; run migration script
2. Tokenize credit cards via Vault
3. Remove passwords from all logs/error messages
4. Add input validation to all user-facing parameters
5. Parameterize all native SQL queries
6. Vulnerability scan of all existing dependencies

**Infrastructure setup**:
7. Deploy K8s clusters in US-East, EU-West, APAC
8. Deploy Istio (or lighter mesh), Vault, Kafka, monitoring stack
9. Set up CI/CD pipelines with security scanning gates (Trivy)
10. Deploy OpenTelemetry agent to monolith; instrument all `TradeServices` methods [Source: performance]
11. Run baseline benchmarks: 15K users, 10K quotes, record p50/p95/p99 for every operation
12. Profile DB query plans for all JPA named queries [Source: performance]
13. Create shared event schema repository [Source: maintainability]
14. Deploy monolith as-is in container on K8s (validate infra) [Source: maintainability]

**Performance gate**: All baseline metrics documented and reproducible.

**Risk level**: Low

### Phase 1: Extract Market Data (Quote) Service (Weeks 7-12)

**Why first**: Cleanest boundary. `QuoteDataBean` has no foreign keys to other entities. Highest traffic (40% of ops), read-heavy, benefits from independent scaling. No saga required. [Source: maintainability, performance]

Steps:
1. Create Market Data Service with PostgreSQL + Redis cache (replaces `MarketSummarySingleton` and JPA L2 cache)
2. Migrate `quoteejb` data; use Debezium CDC for transition period (acceptable here — read-heavy, eventual consistency OK)
3. Service exposes REST API + publishes price events to Kafka
4. Set up Kafka MirrorMaker for regional replication (US-East → EU-West, APAC)
5. Monolith's `TradeAction.getQuote()` modified to call Market Data Service REST
6. Route `/api/quotes/**` via Istio ingress
7. **Shadow testing**: Both paths in parallel for 2 weeks; compare responses [Source: security]
8. Remove quote-related code from monolith

**Performance validation** [Source: performance]:
- `getQuote()` ≤ 5ms p95 (vs. baseline)
- Market summary from Redis ≤ 20ms p95
- No increase in error rate
- Load test at 2x baseline traffic to validate headroom

**Security milestone**: mTLS between gateway and service; rate limiting on endpoints; `updateQuotePriceVolume` restricted to `market-maker` role. [Source: security]

**Testability**: Fully testable in isolation with local PostgreSQL + embedded Kafka. [Source: maintainability]

**Risk level**: Low

### Phase 2: Extract Account Service (Weeks 13-18)

**Why second**: Required for JWT-based authentication of all other services. GDPR compliance requires it as PII owner. [Source: security]

Steps:
1. Create Account Service with EU-West primary PostgreSQL (or implement GDPR routing within Trading Core)
2. Implement OAuth2/OIDC endpoints; JWT token issuance
3. Migrate data with hashed passwords and tokenized credit cards
4. Implement GDPR erasure orchestrator and DSAR endpoint
5. **Synchronous cutover**: Monolith delegates authentication to Account Service
6. Route `/api/accounts/*`, `/api/auth/*` to Account Service
7. Update API Gateway to validate JWTs

**Performance validation**:
- `login()` ≤ 20ms p95 same-region
- Cross-region login ≤ 150ms p95
- Registration throughput ≥ 100/sec

**Security milestone**: All API endpoints require JWT; RBAC enforced; IDOR protection on account endpoints. [Source: security]

**Testability**: GDPR erasure tests with stub consumers; contract tests (Pact) for API compatibility. [Source: maintainability]

**Risk level**: Medium

### Decision Gate: Evaluate Decomposition Strategy (Week 19)

Before proceeding to further decomposition, evaluate [Source: critical-review]:
1. Has the 2-service split (Market Data + remaining monolith with Account extracted) delivered measurable value?
2. **Prototype the `buy()` saga**: Benchmark against monolith JTA transaction
3. If saga latency >100ms p95 or error rate >0.1%: **STOP** — keep Order, Portfolio in Trading Core
4. If saga performs acceptably: proceed
5. Measure deployment frequency, incident rate, team velocity vs. baseline
6. Document decision rationale either way

**Kill criteria**: If latency regression >200% of baseline, error rates >1%, or team velocity decreases — do not proceed.

### Phase 3: Extract Order Service (Weeks 20-28) — Only if decision gate passed

**Why third**: Most complex extraction due to saga. By now, Quote and Account are stable. [Source: maintainability]

Steps:
1. Create Order Service with own PostgreSQL
2. Implement saga state machine: `PENDING → RESERVED → EXECUTED → SETTLED` or `PENDING → RESERVED → CANCELLED`
3. Replace JMS (`TradeBrokerQueue`) with Kafka `order-commands` (partitioned by accountID)
4. Implement dead letter topic (`order-commands-dlq`) for failed saga steps with manual intervention dashboard
5. Connect to Quote Service price cache (Kafka consumer)
6. Build Settlement Adapter as separate deployable (can parallelize)
7. Extensive saga testing: happy path, insufficient funds, Quote Service unavailable, partial failures, DLQ retry
8. Remove order code from monolith

**Performance validation** [Source: performance]:
- Order submission (async ack) ≤ 15ms p95
- Order completion (end-to-end saga) ≤ 100ms p95
- Zero lost orders during failover testing (kill pods during load test)
- Settlement file generated correctly

**Security milestone**: Idempotency keys on buy/sell; saga compensating transactions tested; audit logging complete. [Source: security]

**Risk level**: **High** — this phase should have its timeline doubled from initial estimates. The 8-12 week allocation is almost certainly insufficient for saga complexity. [Source: critical-review]

### Phase 4: Extract Portfolio Service (Weeks 29-32) — Only if needed

Steps:
1. Create Portfolio Service with own PostgreSQL
2. Consume `OrderCompleted` events to maintain holdings
3. Cache recent quote prices (1-second TTL) for enrichment
4. Implement ownership validation (`jwt.sub == holding.ownerAccountID`) [Source: security]
5. Remove portfolio code from monolith

**Performance validation**: `getHoldings()` with enrichment ≤ 30ms p95; portfolio page render ≤ 200ms p95.

**Risk level**: Medium

### Phase 5: Settlement Adapter Deployment (Weeks 25-28, parallelizable with Phase 3-4)

1. Deploy Settlement Adapter in own namespace
2. Implement fixed-width file generation + HMAC signing + GPG encryption
3. Implement SFTP transfer; test with COBOL system in staging
4. Run parallel settlement (legacy + new adapter) for 2 weeks
5. Implement reconciliation alerting

**Security milestone**: File integrity verification; SFTP key rotation. [Source: security]

### Phase 6: Cleanup, Optimization, Decommission (Weeks 33-38)

1. Remove monolith deployment (keep in standby 4 weeks for emergency rollback)
2. Optimize Kafka partitioning based on observed traffic
3. Implement CQRS read models if BFF latency unacceptable
4. Conduct chaos engineering tests (kill Quote Service, partition Kafka, corrupt settlement file, EU failover)
5. Final security audit and penetration test by independent firm [Source: security]
6. Document all service contracts, data flows, operational runbooks
7. Archive monolith codebase and database [Source: performance]

### Timeline Reality Check [Source: critical-review]

**Optimistic estimate**: 9-10 months (experienced K8s/Kafka team)
**Realistic estimate**: 14-18 months (typical team)
**Budget for**: 18-24 months

Industry data shows Java EE migrations of comparable scope take 18-24 months. Phase 0 alone (K8s + Istio + Kafka in 3 regions) is 4-6 weeks only with experienced platform engineers — for a team new to K8s, this is 3-4 months.

Include 20% contingency buffer for distributed systems unknown-unknowns.

---

## 12. Testing Strategy

### 12.1 Test Pyramid per Service [Source: maintainability]

```
                    /  E2E (saga flows)  \           ← Few, slow, high-value
                   /  Contract (Pact/PactFlow) \      ← Medium count
                  /  Integration (Testcontainers) \   ← DB + Kafka
                 /  Unit (domain logic, state machines)\← Many, fast
```

### 12.2 Critical Test Scenarios [Source: maintainability, performance, security]

| Scenario | Services Involved | Validates |
|---|---|---|
| Buy order happy path | Order, Account, Portfolio, Quote | Full saga completes, holdings updated |
| Buy with insufficient funds | Order, Account | Saga compensates, order cancelled |
| Quote Service down during buy | Order (cached price) | Order executes against cached price |
| GDPR erasure across services | Account, Order, Portfolio | All PII anonymized, completion tracked |
| Settlement file generation | Order, Settlement Adapter | Correct fixed-width format, COBOL-parseable |
| Regional quote latency | Quote (multi-region) | <100ms intra-region |
| IDOR attack on holdings | Portfolio | Ownership check rejects access |
| Password hash migration | Account | Old plaintext → argon2id works |
| Idempotent order submission | Order | Duplicate order ID rejected |
| Canary deployment | Order (v1 + v2) | Istio traffic splitting, no corruption |
| Cross-region login (EU user) | Account | GDPR data residency maintained |
| Saga step failure → DLQ | Order | Failed step routes to DLQ; manual retry works |

### 12.3 Contract Testing [Source: maintainability]

Every inter-service API boundary must have **consumer-driven contract tests** (Pact):
- Order Service defines what it expects from Quote Service
- Account Service defines what it expects from Order events
- Contract tests run in CI for both consumer and provider
- Breaking changes caught before deployment

**This is the single most important maintainability investment.** Without contract tests, a Quote Service response format change silently breaks Order Service's price cache.

### 12.4 Performance Testing [Source: performance]

| Test Type | Tool | Frequency | Configuration |
|---|---|---|---|
| Baseline regression | Gatling | Every deployment | 15K users, standard mix, 30 min |
| Stress test | Gatling | Weekly | Ramp to 100K users, find breaking point |
| Soak test | Gatling | Monthly | 50K users, 24 hours, detect memory leaks |
| Chaos test | Litmus/Chaos Monkey | Monthly | Kill pods, partition network, exhaust CPU |
| Regional failover | Custom scripts | Quarterly | Simulate full region outage |

### 12.5 Performance Go/No-Go Criteria (per phase) [Source: performance]

- [ ] p95 latency within 120% of monolith baseline
- [ ] p99 latency within 150% of monolith baseline
- [ ] Zero data loss under pod failure
- [ ] Error rate <0.1% under normal load
- [ ] Error rate <1% under 2x peak load
- [ ] Horizontal scaling verified (adding pods reduces latency proportionally)
- [ ] Circuit breakers activate correctly
- [ ] Distributed traces capture end-to-end flow
- [ ] No memory leaks in 4-hour soak test
- [ ] Rollback to previous phase completes in <5 minutes

### 12.6 Chaos Testing [Source: maintainability]

Post-migration regular chaos experiments:
- Kill Quote Service → verify Order uses cached prices
- Partition Kafka → verify services buffer and recover
- Corrupt settlement file → verify adapter rejects and alerts
- Simulate EU data center failover → verify GDPR compliance maintained

### 12.7 Security Audit Checklist (per phase) [Source: security]

- [ ] mTLS enabled (Istio `PeerAuthentication: STRICT`)
- [ ] `AuthorizationPolicy` restricts callers to known services
- [ ] JWT validation on all external endpoints
- [ ] Resource-level authorization (ownership checks)
- [ ] No secrets in env vars or ConfigMaps
- [ ] Container security context applied (non-root, read-only FS, no privilege escalation)
- [ ] Health probes implemented (liveness, readiness, startup)
- [ ] Circuit breaker configured
- [ ] Rate limiting at API gateway
- [ ] OpenTelemetry tracing (PII excluded from spans)
- [ ] Audit logging for all mutations
- [ ] DB connection uses SSL; credentials rotated via Vault
- [ ] Network policies restrict egress to known dependencies
- [ ] Container image scanned; no CRITICAL/HIGH CVEs
- [ ] OpenAPI spec with request/response validation

### 12.8 GDPR-Specific Checklist [Source: security]

- [ ] EU user data stored exclusively in EU-West region
- [ ] Right to erasure flow tested end-to-end
- [ ] DSAR aggregation tested across all services
- [ ] Cross-region data flow audit enabled
- [ ] Data retention policies configured and automated
- [ ] Privacy Impact Assessment completed

---

## 13. Risk Mitigation

### 13.1 Technical Risks

| Risk | Probability | Impact | Mitigation |
|---|---|---|---|
| Saga complexity unmanageable | Medium | High | Explicit state machines, saga dashboard, dead letter queue with manual intervention, compensating action tests; or stay with 2-service model |
| Data inconsistency during dual-write | Medium | High | Synchronous cutover per entity; CDC only for read services |
| Kafka message loss | Low | Critical | Replication factor 3; acks=all; idempotent producers |
| Cross-region network partition | Low | High | Regional failover; cache degradation mode |
| Shared event schema breaks consumers | Medium | High | Schema Registry with backward compatibility; consumer-driven contracts |
| GDPR erasure misses a service | Low | High | Data lineage registry validated in CI |
| Timeline overrun | High | Medium | Decision gates; budget 18-24 months; stop-and-reassess option |
| Confirmation bias (plan assumes success) | High | High | Decision gates with kill criteria after each phase [Source: critical-review] |
| Kafka partition imbalance (hot accounts) | Medium | Medium | Consistent hashing; monitor per-partition lag [Source: performance] |

### 13.2 Security Risks [Source: security]

| Risk | Probability | Impact | Mitigation |
|---|---|---|---|
| JWT key compromise | Low | Critical | Short expiry; rotation; revocation list; Vault-managed keys |
| Service impersonation | Low | Critical | mTLS with SPIFFE; strict AuthorizationPolicy |
| Supply chain attack | Medium | High | Dependency scanning (Snyk/Dependabot); pinned deps; reproducible builds |
| Secrets leak in logs/traces | Medium | High | Structured logging with PII scrubbing; OTel sanitization processors |
| Settlement file interception | Low | Critical | GPG encryption; SFTP; HMAC |
| GDPR violation (cross-region leak) | Low | Critical | Network policies; data classification labels in Kafka headers; automated compliance testing |

### 13.3 Rollback Strategy

Each phase has independent rollback:
- API Gateway routing reverted to monolith within minutes
- Database CDC keeps monolith DB in sync during coexistence
- Feature flags control which backend serves each request
- Canary deployments: 5% → 25% → 50% → 100%
- **Explicit rollback procedures documented per phase, including data reconciliation steps** [Source: critical-review]

### 13.4 Kill Criteria [Source: critical-review]

**The plan must define when to stop.** At any decision gate, if:
- Latency regression exceeds 200% of baseline and cannot be optimized
- Error rates exceed 1% under normal load for more than 2 weeks
- Team velocity decreases (deployment frequency drops)
- Operational overhead (incident response time) increases by >50%

Then: **stop decomposition**, consolidate to current service count, and re-evaluate in 6 months. A migration plan that can't answer "what would make us stop?" is not a plan — it's a hope.

---

## 14. Monitoring the Monolith-Microservice Boundary [Source: critical-review]

During transition, requests cross the boundary between monolith and microservices. The plan must address:

1. **Trace correlation**: Deploy OpenTelemetry in the Liberty monolith (Phase 0) to correlate traces across old and new systems
2. **A/B comparison metrics**: For each migrated endpoint, compare latency/error rate between monolith path and microservice path using shadow traffic during the 2-week validation period
3. **Rollback data reconciliation**: For each phase, document how to re-route traffic back to monolith AND how to reconcile data if rollback is needed after dual-write

---

## 15. Alternatives Considered [Source: critical-review]

| Alternative | Description | Why Rejected (or Deferred) |
|---|---|---|
| **Modular monolith** | Separate Maven modules, enforced boundaries, single deployment | Rejected only because requirements mandate K8s microservices; recommended as Phase -1 if requirements are flexible |
| **Two services only** | Trading Core + Market Data (no further decomposition) | **Recommended starting point** — further decomposition only after decision gates |
| **Serverless for Market Data** | Lambda/Knative for quote retrieval | Deferred: cold-start latency incompatible with <100ms target |
| **Keep monolith, fix database** | Read replicas + Redis + CQRS at DB level | Considered as implicit Phase -1; Quote Service extraction is this approach deployed separately |

---

## 16. Key Architectural Decisions Summary

| Decision | Chosen | Alternative | Reason |
|---|---|---|---|
| Initial decomposition | 2-3 services | 5-6 services immediately | Avoids saga for transactionally coupled entities [Source: critical-review] |
| Saga pattern (if needed) | Choreography (event-driven) | Orchestration (Temporal.io) | No god-service; independent deployment. Temporal.io is viable alternative if team prefers built-in retry/visibility [Source: maintainability] |
| Data consistency | Eventual + saga compensation | 2PC | 2PC doesn't scale; couples availability [Source: maintainability] |
| Dual-write strategy | Synchronous cutover per entity | CDC for writes | Least inconsistency risk [Source: critical-review] |
| Quote distribution | Kafka + MirrorMaker | Direct WebSocket fan-out | Durability, replay, decoupling [Source: maintainability] |
| GDPR design | Pseudonymous tokens from day one | PII in all services | Simplifies erasure to mapping deletion [Source: critical-review, security] |
| Service mesh | Start lighter (Linkerd); Istio when justified | Istio from day one | Istio overkill for 2-3 services [Source: critical-review] |
| Shared code | Event schemas + security utils only | Shared entity library | Shared entities = coupling [Source: maintainability] |
| API Gateway | Dumb routing only | Smart gateway with transforms | Business logic untestable in gateway [Source: maintainability] |
| Migration order | Quote → Account → (gate) → Order → Portfolio | Big-bang | Strangler fig + decision gate [Source: critical-review] |
| ID generation | Snowflake/UUID per service | Shared KEYGENEJB | Eliminates table-level lock [Source: performance] |
| Market summary | Redis cache | DB query per request | 10x latency improvement [Source: performance] |
| Password storage | argon2id | bcrypt, plaintext | GPU-resistant; current best practice [Source: security] |
| Credit card storage | Vault tokenization | Column encryption | Reduces PCI scope [Source: security] |
| Timeline | Budget 18-24 months | 9-13 months | Industry data; learning curve [Source: critical-review] |
| Kafka treatment | Event transport only | Event sourcing (Kafka as DB) | Kafka not optimized for random-access [Source: maintainability] |

---

## Sources

- [WASdev/sample.daytrader7 - GitHub](https://github.com/WASdev/sample.daytrader7)
- [How to Break a Monolith into Microservices - Martin Fowler](https://martinfowler.com/articles/break-monolith-into-microservices.html)
- [Strangler Fig Pattern - AWS](https://docs.aws.amazon.com/prescriptive-guidance/latest/cloud-design-patterns/strangler-fig.html)
- [Saga Pattern - microservices.io](https://microservices.io/patterns/data/saga.html)
- [Event Sourcing Pattern - microservices.io](https://microservices.io/patterns/data/event-sourcing.html)
- [Istio Distributed Tracing](https://istio.io/latest/docs/tasks/observability/distributed-tracing/)
- [Architecting for GDPR Compliance](https://developersvoice.com/blog/secure-coding/architecting-for-compliance/)
- [Seven Lessons Learned - InfoQ](https://www.infoq.com/articles/lessons-learned-monolith-microservices/)
- [Legacy Adapter Microservice Pattern](https://kgb1001001.github.io/cloudadoptionpatterns/Microservices/Legacy-Adapter-Microservice/)
- [Implementing Microservicilities with Istio - InfoQ](https://www.infoq.com/articles/microservicilities-istio/)
