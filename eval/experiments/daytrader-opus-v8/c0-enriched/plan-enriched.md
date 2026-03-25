# Plan

## DayTrader 7 Monolith-to-Microservices Migration Plan

### Executive Summary

This plan decomposes the Apache DayTrader 7 Java EE 7 monolithic stock trading benchmark into independently deployable microservices on Kubernetes with Istio service mesh. The migration is grounded in deep analysis of the actual codebase — its JPA entities, EJB session beans, JMS message-driven beans, WebSocket endpoints, and JDBC key generation — and addresses four critical quality dimensions: security and GDPR compliance, maintainability and modularity, performance and scalability, and a critical review of trade-offs and risks.

---

## 1. Service Decomposition

### 1.1 Bounded Context Analysis from Codebase

Analysis of the DayTrader source reveals five JPA entities (`AccountDataBean`, `AccountProfileDataBean`, `QuoteDataBean`, `OrderDataBean`, `HoldingDataBean`), one stateless session EJB (`TradeSLSBBean`), one singleton EJB (`MarketSummarySingleton`), two message-driven beans (`DTBroker3MDB` on `TradeBrokerQueue`, `DTStreamer3MDB` on `TradeStreamerTopic`), and a WebSocket endpoint (`MarketSummaryWebSocket`). The `TradeAction` class serves as the facade dispatching to either EJB3 or JDBC-direct implementations.

**Entity relationship graph (from JPA annotations):**
- `AccountProfileDataBean` (PK: `userID` string) ↔ 1:1 ↔ `AccountDataBean` (PK: `accountID` auto-generated integer, FK: `PROFILE_USERID`)
- `AccountDataBean` ← 1:N → `OrderDataBean` (PK: `orderID` auto-generated)
- `AccountDataBean` ← 1:N → `HoldingDataBean` (PK: `holdingID` auto-generated)
- `QuoteDataBean` (PK: `symbol` string) ← N:1 → `OrderDataBean` (FK: `QUOTE_SYMBOL`)
- `QuoteDataBean` ← N:1 → `HoldingDataBean` (FK: `QUOTE_SYMBOL`)
- `OrderDataBean` → 1:1 → `HoldingDataBean` (FK: `HOLDING_HOLDINGID`)

**The critical tension in `AccountDataBean`:** This single entity holds both authentication data (`loginCount`, `logoutCount`, `lastLogin`, `profile` reference with `passwd`) AND financial data (`balance`, `openBalance`, `orders`, `holdings`). The `login()` method on AccountDataBean directly modifies `loginCount` and `lastLogin`, while the `buy()`/`sell()` methods in `TradeSLSBBean` modify `balance`. These have fundamentally different write patterns and coupling implications:
- Authentication writes: low-frequency, user-initiated (login/logout)
- Financial writes: high-frequency, business-critical, require ACID guarantees

Keeping them together couples the authentication service to the trading hot path. Separating them requires a strategy for displaying complete account information (cross-service read).

### 1.2 Proposed Service Decomposition (5 Services)

#### Service 1: **Account Service** (Identity & Profile)
- **Owns:** `AccountProfileDataBean` (userID, passwd, fullName, address, email, creditCard) + authentication subset of `AccountDataBean` (loginCount, logoutCount, lastLogin, creationDate)
- **Source mapping:** `TradeSLSBBean.login()`, `TradeSLSBBean.logout()`, `TradeSLSBBean.register()`, `TradeSLSBBean.getAccountProfileData()`, `TradeSLSBBean.updateAccountProfile()`
- **Database:** PostgreSQL per-region (EU data stays in EU — see GDPR section)
- **Justification:** Separating identity from financial data enables independent scaling of auth (typically lower throughput) and avoids coupling login operations to the trading transaction path. Login/logout are self-contained operations on `AccountProfileDataBean` + auth fields of `AccountDataBean`.

#### Service 2: **Quote Service** (Market Data)
- **Owns:** `QuoteDataBean` (symbol, companyName, volume, price, open1, low, high, change1)
- **Source mapping:** `TradeSLSBBean.getQuote()`, `TradeSLSBBean.getAllQuotes()`, `TradeSLSBBean.createQuote()`, `TradeSLSBBean.updateQuotePriceVolume()`, `MarketSummarySingleton` (market summary computation), `DTStreamer3MDB` (quote price change streaming)
- **Database:** PostgreSQL with read replicas per region
- **Justification:** QuoteDataBean is the only entity with no FK dependency on Account. It's a natural leaf service. The `quoteejb.quoteForUpdate` named native query (`SELECT ... FOR UPDATE`) shows it already has optimistic/pessimistic locking patterns. The `MarketSummarySingleton` scheduled computation (every 20 seconds) naturally belongs here. The `DTStreamer3MDB` which fires CDI events for WebSocket price updates belongs here.

#### Service 3: **Trading Service** (Order Processing & Portfolio)
- **Owns:** `OrderDataBean` (orderID, orderType, orderStatus, price, quantity, orderFee, dates) + `HoldingDataBean` (holdingID, quantity, purchasePrice, purchaseDate) + financial subset of `AccountDataBean` (balance, openBalance)
- **Source mapping:** `TradeSLSBBean.buy()`, `TradeSLSBBean.sell()`, `TradeSLSBBean.completeOrder()`, `TradeSLSBBean.cancelOrder()`, `TradeSLSBBean.getOrders()`, `TradeSLSBBean.getClosedOrders()`, `TradeSLSBBean.getHoldings()`, `TradeSLSBBean.getHolding()`, `DTBroker3MDB` (async order completion)
- **Database:** PostgreSQL (ACID required for financial transactions)
- **Justification:** The buy/sell operation in `TradeSLSBBean.buy()` performs: profile lookup → account retrieval → quote lookup → order creation → balance debit → holding creation, all in one `@TransactionAttribute(REQUIRED)` boundary. By co-locating Order, Holding, and the financial balance in one service, the critical transaction stays local. The quote price lookup becomes a synchronous remote call (tolerable because price can be cached with short TTL). The `DTBroker3MDB` which processes `TradeBrokerQueue` messages for async order completion stays with this service.

#### Service 4: **API Gateway / Web BFF**
- **Owns:** Routing, authentication token validation, request composition
- **Source mapping:** `TradeServletAction`, `TradeAppServlet`, `TradeScenarioServlet`, JSF beans (`AccountDataJSF`, `PortfolioJSF`, `QuoteJSF`, etc.), `MarketSummaryWebSocket`
- **Technology:** Spring Cloud Gateway or Envoy-based gateway (Istio ingress)
- **Justification:** The current web layer (`TradeServletAction.doAccount()`) composes responses from multiple data sources (account data + profile data + orders). This becomes the BFF that aggregates responses from Account Service and Trading Service.

#### Service 5: **Settlement Adapter Service** (COBOL Bridge)
- **Owns:** End-of-day trade settlement file generation, batch scheduling, file format transformation
- **Source mapping:** No direct source mapping in current codebase (new requirement)
- **Database:** Own staging database for settlement batches
- **Justification:** Encapsulating the COBOL integration behind a dedicated service ensures changes to the fixed-width file format don't cascade through trading services. Uses the Anti-Corruption Layer pattern.

### 1.3 Decomposition Methodology Justification

This decomposition is informed by:
1. **Domain-Driven Design bounded contexts** — identifying aggregates (Quote as standalone, Order+Holding+Balance as transactional aggregate, Profile+Auth as identity aggregate)
2. **IBM Mono2Micro analysis patterns** — examining class-level dependencies through JPA relationship annotations reveals Quote is the least coupled entity (no FK to Account), making it the ideal first extraction candidate
3. **Write-pattern analysis** — separating entities by write frequency and transaction requirements (auth writes vs. financial writes vs. read-heavy quote lookups)
4. **The actual `TradeSLSBBean` transaction boundaries** — the `@TransactionAttribute(REQUIRED)` annotation on the class means all methods run in a CMT transaction; the buy/sell methods access Account, Quote, Order, and Holding in a single transaction

---

## 2. Security and Compliance Architecture

### 2.1 Current Authentication Analysis

**Finding from codebase:** DayTrader's current authentication is rudimentary and insecure:

1. **Password storage:** `AccountProfileDataBean.passwd` is stored as plaintext (no hashing). The `login()` method on `AccountDataBean` does a direct `profile.getPassword().equals(password)` comparison (line 245-246 of AccountDataBean.java).
2. **Web security:** `web.xml` declares BASIC authentication (`<auth-method>BASIC</auth-method>`) with multiple security roles (`testing`, `AllAuthenticated`, `grp1-5`, `webSecOnly`). No HTTPS enforcement is configured at the application level.
3. **Session management:** `HttpSession` with 30-minute timeout. Session state is stored server-side (JSF `STATE_SAVING_METHOD=server`).
4. **No service-to-service auth:** The monolith has no concept of inter-service authentication. The `TradeSLSBLocal`/`TradeSLSBRemote` interfaces are trusted internal EJB calls.
5. **Database credentials:** Hardcoded in `server.xml` (`user="db_username" password="db_password"`) and in `TradeConfig` (`JDBC_UID`/`JDBC_PWD` fields).

### 2.2 Target Authentication Architecture

#### External Authentication (User → API Gateway)
- **OAuth2/OIDC** with Keycloak or Auth0 as Identity Provider
- Replace BASIC auth with JWT bearer tokens
- JWT claims carry: `sub` (userID), `region` (for GDPR routing), `roles`, `exp`
- Token lifetime: 15 minutes access token, 24-hour refresh token
- **Password hashing:** Migrate from plaintext to bcrypt during account service extraction. Migration strategy: on first login post-migration, re-hash password and store; reject logins against un-migrated accounts until password reset

#### Service-to-Service Authentication
- **Istio mTLS** (automatic with `PeerAuthentication` policy set to `STRICT` mode)
- All inter-service communication encrypted via Istio sidecar proxies
- Istio `AuthorizationPolicy` resources to restrict which services can call which endpoints:
  ```yaml
  apiVersion: security.istio.io/v1
  kind: AuthorizationPolicy
  metadata:
    name: trading-service-policy
  spec:
    selector:
      matchLabels:
        app: trading-service
    rules:
    - from:
      - source:
          principals: ["cluster.local/ns/daytrader/sa/api-gateway"]
      - source:
          principals: ["cluster.local/ns/daytrader/sa/settlement-adapter"]
    - to:
      - operation:
          methods: ["POST"]
          paths: ["/api/v1/orders/*"]
  ```
- **JWT propagation:** API Gateway validates the user JWT and forwards it as `Authorization` header. Internal services extract `userID` and `region` claims for data routing. Services do NOT re-validate the JWT signature (trust the mesh), but DO check claims for authorization.

### 2.3 GDPR Data Residency Architecture

#### Which Services Handle EU User Data?

| Service | EU PII Data | Residency Requirement |
|---------|------------|----------------------|
| Account Service | userID, passwd, fullName, address, email, creditCard, loginCount, lastLogin | **YES — must reside in EU for EU users** |
| Trading Service | balance, openBalance, orders (with accountID FK), holdings | **YES — financial data linked to user** |
| Quote Service | symbol, companyName, price, volume | **NO — market data is not PII** |
| Settlement Adapter | settlement files referencing accountIDs | **YES — contains user financial references** |
| API Gateway | Transient JWT tokens only | **NO — stateless** |

#### Data Residency Enforcement

**Architecture: Per-region deployment with geo-routing**

1. **Three Kubernetes clusters** in US-East, EU-West, APAC, each running Account Service and Trading Service instances with their own regional databases
2. **Quote Service** runs globally (market data is not PII) with read replicas in each region
3. **User-to-region mapping:** At registration time, the Account Service tags the user with a `region` claim (derived from address or explicit consent). This claim is embedded in the JWT.
4. **Geo-routing at Istio ingress:** Based on the `region` claim in the JWT, Istio `VirtualService` routes requests to the correct regional service instance:
   ```yaml
   apiVersion: networking.istio.io/v1
   kind: VirtualService
   metadata:
     name: account-routing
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
5. **Database isolation:** EU Account Service connects ONLY to EU PostgreSQL. No cross-region database access. The Settlement Adapter in EU processes only EU user settlements.
6. **Enforcement verification:** Quarterly audit of database access logs; Istio access logs prove no EU data leaves EU cluster.

#### Right to Erasure (GDPR Article 17) Implementation

The decomposition creates a data lineage challenge: user data exists in Account Service (profile, auth), Trading Service (orders, holdings, balance), and Settlement Adapter (historical settlement files).

**Erasure workflow:**

1. **User initiates deletion** via Account Service API (`DELETE /api/v1/accounts/{userID}`)
2. **Account Service** publishes `UserDeletionRequested` event to Kafka topic `user-lifecycle-events` with payload: `{userID, accountID, region, requestTimestamp}`
3. **Trading Service** subscribes to this event:
   - Anonymizes orders: replaces `ACCOUNT_ACCOUNTID` with a hash, retains order data for regulatory reporting (trades must be retained for 5-7 years per MiFID II / SEC regulations)
   - Deletes holdings
   - Zeros out balance
   - Publishes `UserDataAnonymized` confirmation event
4. **Settlement Adapter** subscribes:
   - Marks historical settlement records with anonymized accountID
   - Publishes `SettlementDataAnonymized` confirmation event
5. **Account Service** waits for confirmations (with timeout), then:
   - Deletes `AccountProfileDataBean` (email, address, creditCard, fullName, password)
   - Deletes auth data (loginCount, etc.)
   - Records erasure completion in audit log
6. **Erasure registry:** A lightweight table tracks deletion requests, per-service acknowledgments, and completion status. If a service fails to acknowledge within 72 hours, alerts fire.

**Critical nuance:** Financial regulations require retaining trade records. The erasure strategy is *anonymization* of the link between user identity and trades, not deletion of trade records themselves. The `userID` in the JWT claim is replaced with a one-way hash in order records, making it impossible to re-identify the user.

### 2.4 Attack Surface Analysis: Monolith vs. Microservices

**Monolith attack surface:**
- Single ingress point (HTTP/HTTPS on port 9082/9443)
- Single database connection (Derby embedded, credentials in `server.xml`)
- JMS messaging internal to the JVM (wasJmsServer)
- No inter-service network traffic to intercept

**Microservices expanded attack surface:**
| New Attack Vector | Mitigation |
|-------------------|------------|
| Inter-service network traffic (5+ services communicating) | Istio mTLS (automatic encryption and identity) |
| Multiple database instances (5 PostgreSQL) | Per-service database credentials, rotated via Vault |
| Kafka/message broker (external to services) | SASL/SCRAM authentication, TLS encryption |
| Multiple container images (more software to patch) | Image scanning in CI/CD (Trivy/Snyk), base image pinning |
| Kubernetes API server | RBAC, network policies, Pod Security Standards |
| Service account tokens | Projected service account tokens with audience binding |
| Increased configuration surface | GitOps (ArgoCD), policy-as-code (OPA/Gatekeeper) |

**Net assessment:** The microservices architecture significantly increases the attack surface but provides better *blast radius containment* — a compromised Quote Service cannot access Account Service data. The monolith's all-or-nothing security model means any vulnerability grants access to everything including plaintext passwords and financial data.

### 2.5 COBOL Adapter Security

The Settlement Adapter bridges the COBOL batch settlement system via fixed-width file exchange:

1. **File transfer:** SFTP with mutual certificate authentication (not password-based FTP)
2. **Encryption at rest:** Files encrypted with AES-256 before writing to the staging directory; COBOL system receives an encryption key via a separate secure channel (HSM-backed key management)
3. **Encryption in transit:** SFTP provides TLS encryption; additionally, file contents are PGP-encrypted as defense-in-depth
4. **File integrity:** SHA-256 checksums accompany each file; COBOL system validates checksum before processing
5. **Access control:** The Settlement Adapter runs with a dedicated Kubernetes service account that has RBAC permissions only for the settlement staging PVC; no other service can access the files
6. **Audit trail:** Every file generation event logged with: timestamp, number of records, accountIDs included (hashed), file size, checksum

### 2.6 Audit Logging and Non-Repudiation

Trading operations require immutable audit trails for regulatory compliance (SEC Rule 17a-4, MiFID II):

1. **Every trade event** (buy, sell, cancel, complete) generates an immutable audit record containing: orderID, userID, action, timestamp, price, quantity, source IP, JWT token ID
2. **Append-only audit log:** Kafka topic `trade-audit-log` with infinite retention (or regulatory minimum). Immutability enforced by Kafka topic configuration (`cleanup.policy=compact`, `min.compaction.lag.ms` set to retention period)
3. **Tamper detection:** Each audit record includes a hash chain (hash of previous record + current record content), enabling detection of record deletion or modification
4. **OpenTelemetry integration:** Distributed trace IDs (`traceID`, `spanID`) included in every audit record, enabling end-to-end request reconstruction across services

### 2.7 Secret Management

- **HashiCorp Vault** (or Kubernetes-native external secrets operator) for all credentials
- Database passwords, JMS credentials, API keys injected as Kubernetes Secrets via Vault Agent sidecar
- **Secret rotation:** Database credentials rotated every 30 days; Vault generates new credentials, Kubernetes secret updated, pods restarted with rolling deployment
- **No secrets in code:** The current `server.xml` pattern of hardcoded `password="db_password"` is replaced with Vault-injected environment variables
- **Certificate management:** Istio's built-in Citadel handles mTLS certificates with automatic rotation; external-facing TLS certificates managed by cert-manager with Let's Encrypt

---

## 3. Data Strategy

### 3.1 Database-per-Service Design

| Service | Database | Schema | Justification |
|---------|----------|--------|---------------|
| Account Service | PostgreSQL | `account_profiles`, `account_auth` | PII isolation, regional deployment |
| Quote Service | PostgreSQL + Redis cache | `quotes` | Read-heavy, cacheable, no PII |
| Trading Service | PostgreSQL | `orders`, `holdings`, `account_balances` | ACID required for financial transactions |
| Settlement Adapter | PostgreSQL | `settlement_batches`, `settlement_records` | Staging for batch processing |

### 3.2 Key Generation Strategy

**Problem:** The monolith uses a shared `KEYGENEJB` table with `@TableGenerator` (allocation size 1000) for `accountID`, `orderID`, and `holdingID`. The `KeySequenceDirect` class uses `SELECT ... FOR UPDATE` to allocate blocks of 1000 keys. Moving to per-service databases means this shared sequence breaks.

**Solution:** Hybrid approach by entity type:

1. **accountID:** Switch to UUID v7 (time-ordered, globally unique). Rationale: accounts are created infrequently; UUID overhead is acceptable. During migration, existing integer accountIDs are preserved; new accounts get UUIDs. APIs accept both formats during transition.
2. **orderID:** Snowflake IDs (64-bit: timestamp + service-instance-ID + sequence). Rationale: orders are created at high frequency and need monotonic ordering for time-series queries. Snowflake IDs provide both uniqueness and sortability.
3. **holdingID:** Snowflake IDs (same rationale as orders — holdings are created during order completion).
4. **symbol (QuoteDataBean PK):** Already a natural string key — no change needed.
5. **userID (AccountProfileDataBean PK):** Already a natural string key — no change needed.

**Migration:** During the transition period, the shared `KEYGENEJB` table remains authoritative. New services allocate from non-overlapping key ranges (e.g., new Order Service starts at key value 10,000,000). After monolith retirement, switch to Snowflake/UUID generators.

### 3.3 Cross-Service Data References

**The fundamental tension:** In the monolith, `OrderDataBean` has JPA `@ManyToOne` relationships to both `AccountDataBean` (via `ACCOUNT_ACCOUNTID` FK) and `QuoteDataBean` (via `QUOTE_SYMBOL` FK). In the microservices world, these become cross-service references.

**Resolution by reference type:**

| Reference | Strategy | Justification |
|-----------|----------|---------------|
| Order → Account | Store `accountID` as a denormalized field (not a live FK). Trading Service owns the balance; it doesn't need to resolve account details. | Eliminates sync call for the hot path. Account details needed only for display (handled by API Gateway composition). |
| Order → Quote | Store `symbol` as a string reference + `price` snapshot at order time. Quote Service called only for current price lookup (cacheable, <10ms). | Price at trade time is captured in Order; current price is a separate concern. The `quote.getPrice()` call in `TradeSLSBBean.buy()` becomes a REST call with Redis-cached response. |
| Holding → Account | Store `accountID` as denormalized field. | Same rationale as Order → Account. |
| Holding → Quote | Store `symbol` as string + `purchasePrice` snapshot. | Same as Order → Quote. |

**Trade-off acknowledgment:** This introduces data duplication (the `symbol` and `price` exist in both Quote Service and Trading Service). This is intentional: the Trading Service records the price *at the time of trade*, while the Quote Service maintains the *current* price. These are semantically different values. No synchronization is needed.

### 3.4 Consistency Model for Trading Operations

**The buy/sell transaction in the monolith** (from `TradeSLSBBean.buy()`, lines 125-162):
```
1. Find AccountProfile by userID
2. Get Account from profile
3. Find Quote by symbol
4. Create Order (persist)
5. Calculate total = quantity * price + orderFee
6. Debit account balance
7. If SYNCH: completeOrder() inline (creates Holding, closes Order)
8. If ASYNCH: flush EntityManager, queue order via JMS to DTBroker3MDB
```

All of steps 1-6 are within a single `@TransactionAttribute(REQUIRED)` EJB transaction. Step 7 is also in the same transaction (completeOrder creates the Holding and updates Order status). Step 8 sends a JMS message that triggers async completion in a *separate* transaction.

**Target consistency model: Local-first with saga for edge cases**

In the decomposed architecture:
- **Steps 1-2** (account lookup): Trading Service holds `accountID` and `balance` locally — no remote call needed for the critical path
- **Step 3** (quote lookup): Synchronous REST call to Quote Service OR local cache (Redis, 5-second TTL). The price can change between lookup and execution — this is acceptable (the monolith has the same race condition between `entityManager.find(QuoteDataBean.class, symbol)` and `account.setBalance()`)
- **Steps 4-6** (order creation, balance debit): Single local ACID transaction in Trading Service's database — this is the key design decision
- **Step 7/8** (order completion — create Holding, close Order): Also local to Trading Service

**Why this works:** By placing `balance`, `orders`, and `holdings` in the same service, the critical transaction remains ACID-local. The only cross-service call is the quote price lookup, which is idempotent and cacheable.

**Saga needed only for:** The `updateQuotePriceVolume()` call that `TradeAction.buy()` makes AFTER the buy (line 261 of TradeAction.java) — this updates the quote's price and volume. If this fails, the trade still succeeds; the quote update can be retried asynchronously. This is a compensatable side effect, not a critical transaction participant.

**Explicitly rejected alternatives:**
- **Two-phase commit (2PC):** The current codebase already has optional 2PC (`twoPhase` parameter in `queueOrder`/`completeOrder`), but it couples service availability. Rejected for the target architecture due to latency and availability impact.
- **Full saga for buy/sell:** Unnecessary because the decomposition keeps the transactional aggregate together. A saga would be needed only if Account balance and Order were in different services — our decomposition avoids this.

---

## 4. Inter-Service Communication

### 4.1 Communication Patterns

| Interaction | Pattern | Protocol | Justification |
|-------------|---------|----------|---------------|
| Gateway → Quote Service (get quote) | Synchronous | REST/JSON over HTTP/2 | Low-latency, cacheable, simple |
| Gateway → Trading Service (buy/sell) | Synchronous | REST/JSON over HTTP/2 | User expects immediate feedback |
| Gateway → Account Service (login) | Synchronous | REST/JSON over HTTP/2 | Auth must be synchronous |
| Trading Service → Quote Service (price lookup during trade) | Synchronous | gRPC (binary, lower latency) | Hot path — needs <5ms |
| Trading Service → internal order completion | Asynchronous | Kafka topic `order-events` | Replaces JMS `TradeBrokerQueue`; the monolith already processes orders asynchronously via `DTBroker3MDB` |
| Quote Service → all regions (price updates) | Asynchronous | Kafka with MirrorMaker 2 | Replaces JMS `TradeStreamerTopic` for cross-region streaming |
| Account Service → all services (user lifecycle) | Asynchronous | Kafka topic `user-lifecycle-events` | GDPR erasure, account creation events |
| Trading Service → Settlement Adapter (EOD) | Asynchronous | Kafka topic `settlement-events` | Batch scheduling, decoupled from trading |

### 4.2 Why Kafka Replaces JMS

The monolith uses embedded WAS JMS (`wasJmsServer-1.0`) with:
- `TradeBrokerQueue` (point-to-point, order processing by `DTBroker3MDB`)
- `TradeStreamerTopic` (pub/sub, quote price changes consumed by `DTStreamer3MDB` → WebSocket)

Kafka replaces both because:
1. **Durability:** JMS `NonPersistent` delivery mode (configured in `server.xml`) means messages are lost on server restart. Kafka provides durable, replayable logs.
2. **Cross-region replication:** Kafka MirrorMaker 2 enables the <100ms streaming requirement. JMS has no native cross-region replication.
3. **Consumer groups:** Multiple Trading Service instances can consume from `order-events` with exactly-once semantics (Kafka transactions), replacing the single `DTBroker3MDB` instance.
4. **Audit trail:** Kafka's append-only log serves as the audit trail for regulatory compliance.

### 4.3 Real-Time Market Data Streaming (<100ms Latency)

**Architecture:**

```
Quote Service (primary, US-East)
  ↓ writes to
Kafka Cluster (US-East)
  ↓ MirrorMaker 2
Kafka Cluster (EU-West)    Kafka Cluster (APAC)
  ↓                          ↓
Quote Service (EU replica)  Quote Service (APAC replica)
  ↓                          ↓
WebSocket Gateway           WebSocket Gateway
  ↓                          ↓
Clients (EU)                Clients (APAC)
```

**Technology choices:**
1. **Kafka MirrorMaker 2** for cross-region topic replication with <50ms added latency (typical for inter-region Kafka replication on AWS/GCP dedicated interconnects)
2. **WebSocket** at the edge (replacing current `MarketSummaryWebSocket` endpoint) for push-based price updates to browser clients
3. **gRPC streaming** for service-to-service price feeds where a persistent connection is preferred over Kafka consumer overhead

**Latency budget breakdown:**
- Quote price change generated in Trading Service: 0ms (origin)
- Kafka produce to local cluster: ~5ms
- MirrorMaker 2 replication to remote region: ~40-60ms (AWS us-east-1 to eu-west-1)
- Kafka consume in remote region: ~5ms
- WebSocket push to client: ~10-20ms
- **Total: ~60-90ms** (within 100ms budget)

**Partitioning:** Kafka topic `quote-price-changes` partitioned by `symbol` (hash partitioning) — ensures ordering per stock symbol, enables parallel consumption across Trading Service instances.

### 4.4 Caching Strategy

| Data | Cache Location | TTL | Invalidation |
|------|---------------|-----|-------------|
| Quote prices | Redis (per-region) | 5 seconds | Kafka consumer updates cache on price change event |
| Market summary | In-memory (per Quote Service pod) | 20 seconds (matching current `@Schedule(second="*/20")` in `MarketSummarySingleton`) | Timer-based refresh |
| Account profile (non-sensitive) | Redis (per-region) | 5 minutes | Invalidated on profile update event |
| Session/JWT validation | API Gateway local cache | Token lifetime (15min) | N/A (stateless JWT) |

**Quote Service specifically:** The current `MarketSummarySingleton` fetches ALL quotes from the database every 20 seconds (`SELECT q FROM quoteejb q ORDER BY change1`). This full-table-scan pattern must be optimized:
- Maintain an in-memory materialized view of top gainers/losers
- Update incrementally on each price change event rather than full recalculation
- CQRS: write path (price updates) separate from read path (market summary, quote lookups with read replicas)

---

## 5. Deployment Architecture

### 5.1 Kubernetes + Istio Topology

**Three regional clusters:** `us-east-1`, `eu-west-1`, `ap-southeast-1`

Each cluster runs:
- Account Service (2-10 pods, HPA on CPU 70%)
- Trading Service (3-20 pods, HPA on Kafka consumer lag)
- Quote Service (3-15 pods, HPA on requests/second)
- Settlement Adapter (1-2 pods, scheduled scaling for EOD)
- API Gateway (Istio Ingress Gateway, 3-10 pods, HPA on connections)
- Kafka cluster (3 brokers per region)
- PostgreSQL (managed service: RDS/CloudSQL, multi-AZ)
- Redis cluster (managed service: ElastiCache/Memorystore)

**Pod sizing (initial estimates):**
| Service | CPU Request | CPU Limit | Memory Request | Memory Limit |
|---------|------------|-----------|---------------|-------------|
| Account Service | 250m | 1000m | 512Mi | 1Gi |
| Quote Service | 500m | 2000m | 1Gi | 2Gi |
| Trading Service | 500m | 2000m | 1Gi | 2Gi |
| Settlement Adapter | 250m | 500m | 256Mi | 512Mi |

### 5.2 Istio Service Mesh Configuration

```yaml
# PeerAuthentication: enforce mTLS cluster-wide
apiVersion: security.istio.io/v1
kind: PeerAuthentication
metadata:
  name: default
  namespace: daytrader
spec:
  mtls:
    mode: STRICT

---
# DestinationRule: circuit breaker for Quote Service
apiVersion: networking.istio.io/v1
kind: DestinationRule
metadata:
  name: quote-service
spec:
  host: quote-service
  trafficPolicy:
    connectionPool:
      tcp:
        maxConnections: 100
      http:
        h2UpgradePolicy: UPGRADE
        maxRequestsPerConnection: 1000
    outlierDetection:
      consecutive5xxErrors: 5
      interval: 30s
      baseEjectionTime: 60s
      maxEjectionPercent: 50
```

**Health checks:** Every service exposes:
- `/health/live` (Kubernetes liveness probe — process is running)
- `/health/ready` (Kubernetes readiness probe — database connected, Kafka consumer active)
- `/health/startup` (Kubernetes startup probe — initial data load complete)

**Distributed tracing:** OpenTelemetry SDK integrated into each service. Trace context propagated via W3C `traceparent` header. Traces exported to Jaeger/Tempo backend.

### 5.3 Operational Complexity Assessment

**The honest evaluation:** Kubernetes + Istio is a significant operational undertaking. The team must be capable of:
- Managing Istio control plane upgrades (breaking changes between minor versions)
- Debugging sidecar proxy issues (connection timeouts, resource exhaustion)
- Understanding Envoy filter chains when requests fail unexpectedly
- Operating Kafka (topic management, consumer group rebalancing, ISR management)

**Mitigation:**
- Use managed Kubernetes (EKS/GKE/AKS) to reduce control plane burden
- Use managed Kafka (MSK/Confluent Cloud) to reduce broker operations
- Start with Istio's ambient mesh mode (reduces sidecar overhead)
- Establish runbooks for common failure scenarios before production deployment
- If the team lacks Kubernetes/Istio experience, consider a phased approach: start with simple Kubernetes services without Istio, add Istio after the first service is stable

**Simpler alternative evaluated and rejected:** Docker Compose or ECS Fargate would reduce operational complexity but lack: mTLS automation, traffic splitting for canary deployments, and fine-grained authorization policies. Given GDPR requirements and the regulatory audit trail needs, the Istio feature set justifies its complexity.

---

## 6. Migration Strategy (Strangler Fig)

### 6.1 Migration Phases

#### Phase 0: Foundation (Weeks 1-4)
**Deliverables:** API Gateway, CI/CD pipeline, monitoring stack, Kafka clusters

1. Deploy Istio Ingress Gateway in front of the existing monolith
2. All traffic flows through the gateway — the gateway proxies 100% to the monolith initially
3. Set up Kafka clusters in all 3 regions with MirrorMaker 2
4. Deploy OpenTelemetry collectors and Jaeger
5. Deploy Vault for secret management
6. Set up CI/CD pipeline (container builds, Helm charts, integration tests)
7. Establish database-per-service PostgreSQL instances (empty, schema ready)

**Risk:** The gateway introduces a new network hop. Mitigate by benchmarking latency before/after.

#### Phase 1: Extract Quote Service (Weeks 5-10)
**Justification for starting here:** QuoteDataBean has NO foreign key to Account. It's a leaf dependency — Orders and Holdings reference Quotes, but Quotes reference nothing. This makes it the lowest-risk extraction.

1. Create Quote Service with endpoints: `GET /api/v1/quotes/{symbol}`, `GET /api/v1/quotes`, `GET /api/v1/market-summary`, `PUT /api/v1/quotes/{symbol}/price`
2. Migrate `quoteejb` table data to Quote Service PostgreSQL
3. Implement Change Data Capture (Debezium) from monolith's quote table to Kafka, feeding the new Quote Service database during transition
4. Implement `MarketSummarySingleton` equivalent as a scheduled task in the new service
5. Move `DTStreamer3MDB` logic (price change streaming) to a Kafka consumer in Quote Service
6. Gateway routes `GET /quotes/*` to new Quote Service; all other traffic to monolith
7. **Coexistence strategy:** Monolith continues to write to its local quote table. Debezium CDC replicates changes to Quote Service. Quote Service handles reads. The `updateQuotePriceVolume()` in the monolith is the last write path to migrate.

**API versioning during coexistence:**
```
/api/v1/quotes/{symbol}  → Quote Service (new)
/daytrader/app?action=quotes → Monolith (legacy, deprecated)
```
The gateway maintains both routes. Legacy clients (JSP pages still served by monolith) continue calling the monolith. New API consumers use v1 endpoints.

#### Phase 2: Extract Account Service (Weeks 11-18)
1. Create Account Service with: `POST /api/v1/auth/login`, `POST /api/v1/auth/logout`, `POST /api/v1/accounts` (register), `GET /api/v1/accounts/{userID}/profile`, `PUT /api/v1/accounts/{userID}/profile`
2. **Critical migration:** Hash all plaintext passwords (bcrypt, cost factor 12) during data migration
3. Implement OAuth2/OIDC token issuance (Keycloak integration)
4. Split `AccountDataBean`: auth fields → Account Service DB; financial fields → remain in monolith (migrated to Trading Service in Phase 3)
5. Implement GDPR regional routing: EU users' accounts stored in EU PostgreSQL instance
6. Gateway routes auth endpoints to Account Service; trading endpoints still to monolith
7. **Coexistence challenge:** The monolith's `TradeSLSBBean.login()` method does `entityManager.find(AccountProfileDataBean.class, userID)` which now lives in Account Service. Options:
   - **Option A (chosen):** During transition, Account Service DB and monolith DB are dual-written via CDC. Monolith reads from its local copy. Account Service is the write authority.
   - **Option B (rejected):** Monolith calls Account Service REST API for profile lookups — introduces coupling and latency into the monolith.

#### Phase 3: Extract Trading Service (Weeks 19-28)
1. Create Trading Service with: `POST /api/v1/orders` (buy/sell), `GET /api/v1/orders/{userID}`, `GET /api/v1/holdings/{userID}`, `GET /api/v1/accounts/{userID}/balance`
2. Migrate `orderejb`, `holdingejb` tables and `balance`/`openBalance` columns from `accountejb`
3. Implement Kafka consumer replacing `DTBroker3MDB` for async order processing
4. Implement gRPC client for Quote Service price lookups
5. **Transaction boundary:** buy/sell operates locally on Trading Service DB (order + holding + balance in one ACID transaction)
6. Post-trade quote price update (`updateQuotePriceVolume`) becomes an async Kafka event to Quote Service
7. Gateway routes all traffic to microservices; monolith handles only legacy JSP pages

**Mid-migration dependency challenge:** During Phase 3, the Trading Service depends on both Account Service (for userID validation) and Quote Service (for price). The monolith still serves some JSP pages. Resolution:
- Trading Service calls Account Service for `userID` validation (lightweight, cached)
- Trading Service calls Quote Service for price (cached with 5s TTL in Redis)
- Monolith is gradually drained of traffic via gateway percentage-based routing (90/10 → 70/30 → 0/100)

#### Phase 4: Extract Settlement Adapter (Weeks 29-32)
1. Create Settlement Adapter consuming `settlement-events` Kafka topic
2. Implement fixed-width file generator matching COBOL system's expected format
3. Implement SFTP transfer with mutual certificate authentication
4. Schedule EOD batch processing (Kubernetes CronJob)
5. **Anti-Corruption Layer:** The adapter translates between the microservices domain model (JSON events) and the COBOL system's fixed-width file format. Changes to the COBOL file format require only adapter changes, not Trading Service changes.

#### Phase 5: Decommission Monolith (Weeks 33-36)
1. Migrate remaining JSP/JSF UI to a modern SPA (React/Angular) calling the API Gateway
2. Remove CDC replication from monolith database
3. Shut down monolith application server
4. Archive monolith database (retain for 7 years per financial regulations)
5. Remove legacy routes from API Gateway

### 6.2 Data Migration Strategy

**Schema changes use expand-contract pattern:**
1. **Expand:** Add new columns/tables alongside existing ones
2. **Migrate:** Dual-write during transition (write to both old and new schema)
3. **Contract:** Remove old columns/tables after all consumers migrated

**Database migration tooling:** Flyway for all services with version-controlled migration scripts.

**Data synchronization during transition:** Debezium CDC connectors on the monolith's Derby/DB2 database, publishing change events to Kafka. New services consume these events to maintain synchronized copies. This enables zero-downtime migration — no big-bang cutover.

### 6.3 Rollback Strategy

Each phase has an explicit rollback plan:
- **Phase 1 rollback:** Gateway reroutes all quote traffic back to monolith. Quote Service data is discarded (monolith remains source of truth).
- **Phase 2 rollback:** Gateway reroutes auth traffic to monolith. Re-enable monolith login endpoint. Account Service data synchronized back via reverse CDC.
- **Phase 3 rollback:** Gateway reroutes trading traffic to monolith. Trading Service data discarded (monolith DB still has latest data via dual-write).

Feature flags (LaunchDarkly or Kubernetes ConfigMap) control routing percentages per-endpoint, enabling gradual rollout and instant rollback.

---

## 7. Performance and Scalability

### 7.1 Hot Path Optimization

**Quote retrieval (highest frequency):**
- Current: `entityManager.find(QuoteDataBean.class, symbol)` — single DB read
- Target: Redis cache (5s TTL) → PostgreSQL read replica → primary. Expected: <2ms cache hit, <10ms cache miss
- HPA scaling trigger: >1000 req/s per pod (scale to 15 pods max)

**Order processing (highest business value):**
- Current: Single ACID transaction in `TradeSLSBBean.buy()` spanning 6 database operations
- Target: Single ACID transaction in Trading Service (same operations, same database, different service boundary)
- Quote price lookup adds ~5ms network overhead (gRPC + Redis cache in Quote Service)
- Net latency impact: ~5-10ms increase per trade (acceptable for non-HFT trading)
- HPA scaling trigger: Kafka consumer lag >100 messages (scale to 20 pods max)

### 7.2 Scaling Characteristics

| Service | Scaling Dimension | Scaling Trigger | Min/Max Pods |
|---------|------------------|----------------|-------------|
| Quote Service | Read throughput | CPU > 70% OR req/s > 1000/pod | 3/15 |
| Trading Service | Transaction throughput | Kafka lag > 100 OR CPU > 70% | 3/20 |
| Account Service | Auth request rate | CPU > 70% | 2/10 |
| Settlement Adapter | Batch window | CronJob (no HPA — fixed schedule) | 1/2 |
| API Gateway | Connection count | Active connections > 5000/pod | 3/10 |

### 7.3 Database Performance

**PostgreSQL optimizations:**
- Connection pooling: PgBouncer sidecar (transaction mode) — avoids the 100-connection pool size from the monolith's `server.xml` connectionManager being multiplied by pod count
- Read replicas for Quote Service (read-heavy, write-infrequent)
- Partitioning: `orderejb` table partitioned by month (orders accumulate; the monolith's `getLongRun()` mode already deletes completed orders to prevent table growth)
- Indexes: Existing named queries (e.g., `orderejb.closedOrders` with WHERE on `orderStatus` and `userID`) need composite indexes on `(orderStatus, account_accountid)`

**Query pattern changes:**
- `getClosedOrders` in the monolith does a join through `account.profile.userID` — in Trading Service, this becomes a direct query on `account_id` (denormalized), eliminating the join
- `getHoldings` similarly traverses `account.profile.userID` — simplified to direct `account_id` lookup

### 7.4 Performance Testing Strategy

1. **Baseline:** Run existing JMeter load tests (`jmeter_files/` in the repo) against the monolith to establish throughput/latency baselines
2. **Per-phase validation:** After each migration phase, run the same JMeter tests through the API Gateway. Compare:
   - p50, p95, p99 latency per operation (quote, buy, sell, login)
   - Throughput (transactions/second)
   - Error rate
3. **Regression threshold:** No operation's p99 latency may increase by more than 20% post-migration
4. **Chaos testing:** Inject failures (pod kills, network partitions) via Istio fault injection to validate circuit breakers and graceful degradation:
   ```yaml
   apiVersion: networking.istio.io/v1
   kind: VirtualService
   metadata:
     name: quote-service-fault
   spec:
     hosts:
     - quote-service
     http:
     - fault:
         abort:
           httpStatus: 503
           percentage:
             value: 10
       route:
       - destination:
           host: quote-service
   ```
5. **Regional latency testing:** Synthetic traffic generators in each region measuring quote update propagation latency (target: <100ms)

---

## 8. Risk Mitigation

### 8.1 Technical Risks

| Risk | Likelihood | Impact | Mitigation |
|------|-----------|--------|------------|
| Distributed transaction inconsistency (balance/order mismatch) | Medium | Critical | Balance and orders co-located in Trading Service; reconciliation job runs hourly comparing order totals to balance changes |
| Kafka MirrorMaker 2 replication lag >100ms | Medium | High | Monitor replication lag; alert at 80ms; fallback to direct gRPC streaming if Kafka lag exceeds budget |
| Istio sidecar resource overhead | High | Medium | Start with Istio ambient mesh (no sidecar); measure overhead; switch to sidecar mode only where mTLS is required |
| Database migration data loss | Low | Critical | Dual-write period with reconciliation; automated data comparison scripts; point-in-time recovery capability |
| COBOL settlement file format change during migration | Medium | Medium | Anti-Corruption Layer absorbs changes; format version field in file header; settlement adapter supports multiple format versions |

### 8.2 Organizational Risks

| Risk | Mitigation |
|------|------------|
| Team lacks Kubernetes/Istio expertise | Training budget in Phase 0; pair with platform engineering team; managed services reduce operational burden |
| Migration takes longer than 36 weeks | Each phase delivers independently valuable functionality; the system can operate indefinitely in a hybrid state |
| Scope creep (adding features during migration) | Feature freeze on monolith during migration; new features built only in extracted services |

### 8.3 Synchronous REST vs Asynchronous Messaging Decision

**Critical trade-off for the trading hot path:**

The monolith already has async order processing via JMS (`DTBroker3MDB`). The question is whether to keep this pattern or switch to synchronous REST for simplicity.

**Decision: Keep asynchronous processing for order completion, use synchronous REST for order submission.**

Rationale:
- **Order submission** (user clicks "Buy"): Synchronous — user expects immediate confirmation of order acceptance. The Trading Service creates the order, debits balance, and returns the order status synchronously.
- **Order completion** (create holding, update order status): Asynchronous via Kafka — same pattern as the current JMS-based `DTBroker3MDB`. This decouples the user-facing response from the back-end processing, enabling burst handling.
- **Quote price update after trade**: Asynchronous via Kafka event — the current `TradeAction.buy()` calls `updateQuotePriceVolume()` after the trade; this becomes a fire-and-forget event.

This matches the monolith's existing `orderProcessingMode` configuration (`SYNCH` vs `ASYNCH_2PHASE` vs `ASYNCH_MANAGEDTHREAD`) — the microservices architecture simply makes the async path the default.

---

## 9. Implementation Sequencing Summary

```
Week  1-4:   Phase 0 — Foundation (Gateway, Kafka, CI/CD, Vault, Monitoring)
Week  5-10:  Phase 1 — Quote Service extraction (leaf dependency, lowest risk)
Week 11-18:  Phase 2 — Account Service extraction (GDPR compliance, auth modernization)
Week 19-28:  Phase 3 — Trading Service extraction (highest complexity, core business logic)
Week 29-32:  Phase 4 — Settlement Adapter (COBOL bridge, new capability)
Week 33-36:  Phase 5 — Monolith decommissioning (cleanup, UI modernization)
```

**Dependencies:**
- Phase 1 is independent (Quote has no inbound dependencies from other services)
- Phase 2 depends on Phase 0 (needs Keycloak/OAuth2 infrastructure)
- Phase 3 depends on Phase 1 (Trading Service calls Quote Service for price) and Phase 2 (needs Account Service for auth validation)
- Phase 4 depends on Phase 3 (Settlement Adapter consumes Trading Service events)
- Phase 5 depends on all others

**Parallel workstreams:**
- Phase 0 and Phase 1 design can overlap
- Phase 2 Account Service development can begin while Phase 1 Quote Service is in testing
- Settlement Adapter design can begin in Phase 2 (COBOL integration analysis)

---

## 10. API Contracts (Key Endpoints)

### Quote Service API (v1)
```
GET    /api/v1/quotes/{symbol}          → QuoteDataBean JSON
GET    /api/v1/quotes                   → Collection<QuoteDataBean> JSON
GET    /api/v1/market-summary           → MarketSummaryDataBean JSON
PUT    /api/v1/quotes/{symbol}/price    → Updated QuoteDataBean JSON
  Body: { "changeFactor": 1.05, "sharesTraded": 100.0 }
```

### Account Service API (v1)
```
POST   /api/v1/auth/login               → { "accessToken": "...", "refreshToken": "..." }
  Body: { "userID": "uid:0", "password": "xxx" }
POST   /api/v1/auth/logout              → 204 No Content
POST   /api/v1/accounts                 → AccountDataBean JSON (register)
GET    /api/v1/accounts/{userID}/profile → AccountProfileDataBean JSON
PUT    /api/v1/accounts/{userID}/profile → Updated AccountProfileDataBean JSON
DELETE /api/v1/accounts/{userID}         → 202 Accepted (GDPR erasure)
```

### Trading Service API (v1)
```
POST   /api/v1/orders                    → OrderDataBean JSON (buy/sell)
  Body: { "userID": "uid:0", "symbol": "s:0", "quantity": 100.0, "orderType": "buy" }
GET    /api/v1/orders/{userID}           → Collection<OrderDataBean> JSON
GET    /api/v1/orders/{userID}/closed    → Collection<OrderDataBean> JSON
GET    /api/v1/holdings/{userID}         → Collection<HoldingDataBean> JSON
GET    /api/v1/accounts/{userID}/balance → { "balance": 10000.00, "openBalance": 10000.00 }
```

### API Versioning Strategy
- URL-based versioning (`/api/v1/`, `/api/v2/`)
- During strangler fig migration, the gateway maps legacy monolith URLs to new API versions
- Backward compatibility guaranteed within a major version (v1)
- Breaking changes require new major version with 6-month deprecation period
- Content negotiation (`Accept` header) for response format changes within a version

---

## 11. Monitoring and Observability

### 11.1 Three Pillars

1. **Metrics:** Prometheus + Grafana
   - RED metrics per service: Rate, Errors, Duration
   - Business metrics: trades/second, order completion time, market summary freshness
   - Infrastructure: pod CPU/memory, Kafka consumer lag, PostgreSQL connections

2. **Logs:** Structured JSON logging → Fluentd → Elasticsearch/Loki
   - Replace current `Log.trace()` / `Log.error()` with structured logger
   - Correlation ID (OpenTelemetry traceID) in every log line

3. **Traces:** OpenTelemetry → Jaeger/Tempo
   - End-to-end trace from API Gateway through all service calls
   - Critical path tracking: buy operation should show Gateway → Trading Service → Quote Service → DB calls

### 11.2 Alerting

| Alert | Condition | Severity |
|-------|-----------|----------|
| Trade latency p99 > 500ms | Trading Service | Critical |
| Quote replication lag > 80ms | Kafka MirrorMaker | Warning |
| Quote replication lag > 100ms | Kafka MirrorMaker | Critical |
| GDPR erasure not completed in 72h | Account Service | Critical |
| Circuit breaker open | Any service | Warning |
| Pod crash loop | Any service | Critical |
| Database connection pool exhaustion | Any service | Critical |

---

## 12. Testing Strategy

### 12.1 Per-Service Testing

- **Unit tests:** Business logic in isolation (mock database, mock inter-service calls)
- **Integration tests:** Service + its database (Testcontainers for PostgreSQL)
- **Contract tests:** Pact/Spring Cloud Contract between consumer and provider services
  - Example: Trading Service (consumer) ↔ Quote Service (provider) contract for `GET /api/v1/quotes/{symbol}` response shape

### 12.2 System Testing

- **End-to-end tests:** Full flow through API Gateway → all services (use existing JMeter `TradeScenarioServlet` patterns adapted for REST API)
- **Chaos tests:** Istio fault injection (latency, errors, connection resets)
- **Performance tests:** Load testing at 2x expected production traffic
- **GDPR compliance tests:** Verify erasure propagation; verify EU data never appears in non-EU database

### 12.3 Migration-Specific Testing

- **Shadow traffic:** During each phase, mirror production traffic to the new service and compare responses with the monolith (diff testing)
- **Canary releases:** Route 5% → 25% → 50% → 100% traffic to new service, monitoring error rates at each stage
- **Data reconciliation:** Automated scripts comparing monolith database with service databases during dual-write period
