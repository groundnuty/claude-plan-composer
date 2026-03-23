# Plan

## Adversarial Critical Review: DayTrader 7 Monolith-to-Microservices Migration

---

## 1. Fundamental Challenge: Is Microservices Even Justified?

### 1.1 The Case Against Microservices

DayTrader 7 is a **benchmark application**, not a production trading system. Before investing in a microservices migration, we must honestly evaluate whether the complexity is warranted.

**Evidence from the codebase that a modular monolith could suffice:**

1. **The EJB3/DIRECT dual-mode pattern already provides modularity.** `TradeAction.createTrade()` (lines 109-141) acts as a strategy pattern, switching between `TradeSLSBLocal`/`TradeSLSBRemote` (EJB3 mode) and `TradeDirect` (raw JDBC mode) at runtime via `TradeConfig.runTimeMode`. This is architectural flexibility *within* a monolith — the same flexibility microservices proponents claim requires service decomposition.

2. **The `TradeServices` interface already defines clean domain boundaries.** Both `TradeSLSBBean` and `TradeDirect` implement this interface. A modular monolith could enforce these boundaries with Java module system (JPMS) or build-time enforcement without network hops.

3. **The domain is small.** Five entity types (`AccountDataBean`, `AccountProfileDataBean`, `HoldingDataBean`, `OrderDataBean`, `QuoteDataBean`) with straightforward CRUD operations. This is not the kind of domain complexity that demands microservices.

4. **The MarketSummarySingleton already handles the "hot path" with an EJB `@Singleton` and `@Schedule` (every 20 seconds).** This could be further optimized with a Redis/Hazelcast cache layer without decomposing the application.

**However, the constraints change the calculus:**

- **GDPR data residency** (EU user data in EU data centers) is extremely difficult to enforce in a monolith with a single shared database. This alone may force some degree of decomposition.
- **Real-time streaming to 3 regional data centers** with <100ms latency requires independent scaling of the quote pipeline.
- **Independent scaling of order processing vs. quote retrieval** is a legitimate driver if traffic patterns diverge significantly.

**Verdict:** Microservices migration is conditionally justified, but only for the **Quote Service** and **Order Processing Service** where independent scaling and regional deployment are mandatory. Account management and portfolio tracking should remain in a **modular monolith** until proven otherwise.

### 1.2 Alternative: Hybrid Architecture (Recommended)

| Component | Architecture | Justification |
|-----------|-------------|---------------|
| Quote Service | Standalone microservice | Real-time streaming, regional deployment, independent scaling |
| Order Processing | Standalone microservice | Independent scaling, fault isolation from quotes, COBOL adapter integration |
| Account + Portfolio + Auth | Modular monolith | Tightly coupled in the DB (account→profile→orders→holdings), low change velocity, GDPR can be handled at data layer |
| Market Summary | Sidecar/edge cache | Already computed on a schedule; push to CDN/cache nodes per region |

---

## 2. Risk Register

### RISK-001: TradeAction Static State Breaks in Distributed Deployment

**Likelihood: CERTAIN (5/5) | Impact: CRITICAL (5/5)**

**Evidence:**
```java
// TradeAction.java lines 57-66
private static final Integer marketSummaryLock = new Integer(0);
private static long nextMarketSummary = System.currentTimeMillis();
private static MarketSummaryDataBean cachedMSDB = MarketSummaryDataBean.getRandomInstance();
private static TradeServices trade = null;
private static TradeServices tradeLocal = null;
private static TradeServices tradeRemote = null;
```

`TradeAction` uses **JVM-level static fields** and **synchronized blocks** (lines 188-207) to coordinate market summary caching. In a multi-pod Kubernetes deployment:
- Each pod has its own `nextMarketSummary` timestamp — cache refresh storms or stale data
- `marketSummaryLock` only synchronizes within a single JVM — useless across pods
- `cachedMSDB` is per-JVM — different pods serve different market summaries
- `trade`/`tradeLocal`/`tradeRemote` static references create singleton coupling

**Migration Path:**
1. **Phase 1:** Replace `TradeAction` static state with `MarketSummarySingleton` for all modes (not just EJB3). The singleton already exists and handles caching correctly with `@Lock(LockType.READ/WRITE)`.
2. **Phase 2:** Extract market summary into a dedicated Redis-backed cache. The `@Schedule(second = "*/20")` in `MarketSummarySingleton` becomes a Kubernetes CronJob that writes to Redis.
3. **Phase 3:** Eliminate `TradeAction` entirely. It's a god-class facade that adds no value over direct service calls. Replace with API Gateway routing.

**Alternative Approach:** If staying monolithic, use Hazelcast/Infinispan distributed cache with JCache API to replace static fields without code restructuring.

### RISK-002: Missing Foreign Keys Hide Data Integrity Risks During Decomposition

**Likelihood: HIGH (4/5) | Impact: CRITICAL (5/5)**

**Evidence from `daytrader.sql`:**
```sql
-- holdingejb has account_accountid and quote_symbol columns but NO FK constraints
-- orderejb has account_accountid, quote_symbol, holding_holdingid but NO FK constraints
-- accountejb has PROFILE_USERID but NO FK constraint
```

Only primary keys are defined. The JPA entity relationships (`@ManyToOne`, `@OneToMany`, `@OneToOne`) exist in Java code but are **not enforced at the database level**.

**Why this matters for decomposition:**

1. **False sense of separability.** The absence of FK constraints might suggest tables can be split into separate databases easily. In reality, the JPA relationships create implicit coupling:
   - `OrderDataBean` → `AccountDataBean` → `AccountProfileDataBean` (3-hop navigation in `TradeSLSBBean.completeOrder()` line 277: `account.getProfile().getUserID()`)
   - `OrderDataBean` → `QuoteDataBean` (cross-domain join)
   - `HoldingDataBean` → `AccountDataBean` + `QuoteDataBean` (straddles account and quote domains)

2. **Orphaned data already exists.** Without FK constraints, the database likely contains orphaned orders, holdings referencing deleted accounts, etc. The `resetTrade()` method (line 610-616 in TradeSLSBBean) delegates to `TradeDirect` and performs manual cleanup — evidence the team knows integrity is fragile.

3. **Decomposition will surface phantom integrity bugs.** When orders and quotes live in separate databases, the currently-silent integrity violations will become visible failures (null references, missing join targets).

**Mitigation:**
1. **Before any decomposition:** Add FK constraints to the monolith database and run data quality audits. Fix all orphaned records.
2. **During decomposition:** Implement the Saga pattern for cross-service operations (buy/sell) with explicit compensating transactions, rather than relying on eventual consistency to "just work."
3. **Data duplication strategy:** Quote symbol/price should be denormalized into the order record at creation time (it already partially is — `OrderDataBean` has a `price` field). Ensure all cross-service references use immutable IDs, not navigable object graphs.

**Alternative Approach:** Use a shared database with schema-level isolation (separate schemas, same instance) during transition. Only split to separate databases when cross-service query patterns are fully understood.

### RISK-003: TradeSLSBBean.completeOrder() Circular Dependency

**Likelihood: CERTAIN (5/5) | Impact: HIGH (4/5)**

**Evidence:**
```java
// TradeSLSBBean.java lines 322-323
TradeAction tradeAction = new TradeAction();
tradeAction.orderCompleted(userID, orderID);
```

Inside `completeOrder()` (a method on `TradeSLSBBean`, which IS the `TradeServices` implementation), the code creates a **new `TradeAction()`** — which in turn calls `createTrade()` to look up... `TradeSLSBBean` again via JNDI. This is a circular dependency:

```
TradeSLSBBean.completeOrder() → new TradeAction() → JNDI lookup → TradeSLSBBean
```

**Why this is critical for microservices:**
- In the monolith, this "works" because both classes are in the same JVM and the `TradeAction.orderCompleted()` method (lines 363-371) is essentially a no-op (just logging). The circular call is tolerated because it does nothing.
- In a microservice, if `completeOrder()` is in the Order Service and `TradeAction` becomes the API Gateway, this creates a synchronous callback from Order Service → API Gateway — a distributed coupling antipattern.

**Migration Path:**
1. **Immediate:** Delete the `TradeAction` instantiation in `completeOrder()`. The `orderCompleted()` method is a no-op. Remove it.
2. **If notifications are needed:** Use an event/message (the JMS infrastructure already exists via `TradeStreamerTopic`). Publish an `OrderCompleted` event instead of a synchronous callback.

### RISK-004: Dual EJB3/DIRECT Runtime Modes — Architectural Indecision

**Likelihood: HIGH (4/5) | Impact: MEDIUM (3/5)**

**Evidence:**
- `TradeConfig.runTimeMode` switches between `EJB3` and `DIRECT` modes
- `TradeDirect.java` is 700+ lines of raw JDBC duplicating all `TradeSLSBBean` logic
- `DTBroker3MDB.getTrade()` (lines 150-159) also switches between EJB and Direct modes
- `TradeSLSBBean.resetTrade()` (line 615) always delegates to `TradeDirect` regardless of mode
- `MarketSummarySingleton.updateMarketSummary()` (line 61) skips execution if not in EJB3 mode

**The risk:** The team will replicate this indecision in the microservices world. Instead of EJB3 vs DIRECT, it becomes "do we use Spring Data JPA or raw SQL? Do we use gRPC or REST? Kafka or RabbitMQ?" — and they'll implement both.

**Mitigation:**
1. **Kill `TradeDirect` during migration.** It exists for benchmarking purposes (bypassing EJB container overhead). In a microservices world with lightweight frameworks (Quarkus, Spring Boot), the overhead that motivated `TradeDirect` no longer exists.
2. **Exception: `resetTrade()`** uses `TradeDirect` because it needs `NOT_SUPPORTED` transaction semantics for batch DDL operations. This should become a separate admin/ops microservice, not part of the trading path.
3. **Establish architectural decision records (ADRs)** for every technology choice. No dual-mode implementations allowed.

**Alternative Approach:** If performance benchmarking of JPA vs. raw SQL is still needed, use JPA with native queries rather than maintaining two complete implementations.

### RISK-005: JMS Tight Coupling in MDBs

**Likelihood: HIGH (4/5) | Impact: HIGH (4/5)**

**Evidence:**
- `DTBroker3MDB` (line 50): `@EJB private TradeSLSBLocal tradeSLSB` — direct EJB injection
- `DTStreamer3MDB` (lines 63-65): `@Inject @WebSocketJMSMessage Event<Message> jmsEvent` — CDI event firing
- `TradeSLSBBean.queueOrder()` (lines 223-251): Direct JMS queue/topic sending with hardcoded destination names
- `TradeSLSBBean.publishQuotePriceChange()` (lines 618-648): JMS topic publishing tightly coupled to quote update logic

**The risk for microservices:**
- MDBs are Java EE container-managed. They cannot be deployed independently without an application server.
- The JMS destinations (`TradeBrokerQueue`, `TradeStreamerTopic`) are shared infrastructure — they become a single point of failure in a distributed system.
- `DTBroker3MDB` can operate in either EJB or Direct mode (line 150-159), meaning message processing has its own dual-mode problem.

**Migration Path:**
1. Replace JMS with Kafka or NATS for inter-service messaging. Kafka provides the durability, ordering, and replay guarantees needed for order processing.
2. `DTBroker3MDB` → Kafka consumer in the Order Processing Service
3. `DTStreamer3MDB` → Kafka consumer feeding WebSocket gateway for real-time streaming
4. `publishQuotePriceChange()` → Kafka producer in the Quote Service

### RISK-006: shared-cache-mode=NONE Disabling L2 Cache

**Likelihood: MEDIUM (3/5) | Impact: MEDIUM (3/5)**

**Evidence:**
```xml
<!-- persistence.xml -->
<shared-cache-mode>NONE</shared-cache-mode>
```

And in `TradeAction.java` static initializer (lines 68-93), the code explicitly parses `persistence.xml` to detect this setting.

**Why this matters:**
- L2 cache is disabled, meaning every JPA query hits the database. In a monolith, this is tolerable. In microservices with a shared database (transition period), this means N services × M pods all hitting the same database with no caching.
- The `MarketSummarySingleton` is a workaround for the missing cache — it implements application-level caching for the most expensive query.

**Migration Path:**
1. **During transition:** Enable L2 cache (EhCache/Infinispan) for read-heavy entities (`QuoteDataBean`) while keeping it disabled for write-heavy entities (`OrderDataBean`).
2. **Post-decomposition:** Each service owns its own cache strategy. Quote Service uses aggressive caching with short TTLs. Order Service uses no caching (strong consistency required).

### RISK-007: Zero-Downtime Migration with Stateful Singleton

**Likelihood: HIGH (4/5) | Impact: HIGH (4/5)**

**Evidence:**
- `MarketSummarySingleton` is a `@Singleton` EJB with `@Schedule` — JVM-bound state
- `TradeAction` static fields — JVM-bound state
- `TradeConfig` runtime mode flag — JVM-bound configuration

**The strangler fig challenge:**
During the transition, the monolith and new microservices must coexist. But:
- If the Quote Service is extracted, `MarketSummarySingleton` still runs in the monolith, querying the same database
- If orders are routed to the new Order Service, the monolith's `DTBroker3MDB` still consumes from the same JMS queue
- Two systems writing to the same tables without coordination = data corruption

**Mitigation:**
1. **Implement feature flags** (not `TradeConfig.runTimeMode` — that's compile-time thinking). Use LaunchDarkly or similar to route traffic per-operation.
2. **Database change data capture (CDC)** with Debezium during transition. Both monolith and microservices observe the same change stream.
3. **Read from new, write to old** pattern: New services read from their own database (populated via CDC), writes go through the monolith until cutover.

### RISK-008: GDPR Compliance Across Service Boundaries

**Likelihood: HIGH (4/5) | Impact: CRITICAL (5/5)**

**Evidence from entity model:**
- `AccountProfileDataBean`: contains `address`, `email`, `creditCard`, `fullName` — all PII
- `AccountDataBean`: contains `balance`, `openBalance`, login timestamps — financial PII
- `OrderDataBean`: trading history linked to account — behavioral PII
- `HoldingDataBean`: portfolio data linked to account — financial PII

**GDPR "right to erasure" challenge:**
Every service holding user data must be able to purge it. With no FK constraints in the database, a `DELETE FROM accountprofileejb WHERE userid = ?` will succeed but leave orphaned records in `accountejb`, `orderejb`, and `holdingejb` — silent data integrity violations.

**Mitigation:**
1. **Central PII registry service** that maps userID → list of services holding their data
2. **Choreographed deletion saga:** Account Service publishes `UserDeletionRequested` event → Order Service deletes/anonymizes orders → Portfolio Service deletes holdings → Account Service deletes account+profile → publishes `UserDeletionCompleted`
3. **Data residency:** EU accounts must be flagged at registration time. Route all their data to EU-region database instances. The `register()` method must accept a region parameter.
4. **Audit trail:** GDPR requires proof of deletion. Log deletion events to an immutable audit log (separate from the data being deleted).

### RISK-009: COBOL Settlement System Integration

**Likelihood: MEDIUM (3/5) | Impact: HIGH (4/5)**

**The constraint:** COBOL-based settlement via fixed-width file exchange on a batch schedule.

**Risk:** The batch file exchange is inherently temporal coupling. If the Order Service produces files on a different schedule than the COBOL system expects, settlements fail silently.

**Mitigation:**
1. **Adapter microservice** (not embedded in Order Service) that:
   - Subscribes to `OrderCompleted` events from Kafka
   - Accumulates completed orders for the day
   - At scheduled time, generates fixed-width files in COBOL-expected format
   - Deposits files via SFTP/MQ to the settlement system
   - Monitors for response files and publishes `SettlementCompleted` events
2. **Idempotency:** Each order must have a unique settlement reference. The COBOL adapter must handle duplicate submissions gracefully.
3. **Reconciliation job:** Daily comparison of orders marked "settled" vs. COBOL settlement confirmations.

### RISK-010: Real-Time Streaming Latency Budget (<100ms)

**Likelihood: MEDIUM (3/5) | Impact: HIGH (4/5)**

**Evidence:**
- `DTStreamer3MDB` currently receives quote updates via JMS Topic and fires CDI events to WebSocket endpoints
- `TradeSLSBBean.publishQuotePriceChange()` publishes to JMS after every quote price update
- Current path: `updateQuotePriceVolume()` → `publishQuotePriceChange()` → JMS Topic → `DTStreamer3MDB` → WebSocket

**Challenge for 3 regions:**
- JMS Topic is single-region. Cross-region replication adds 50-150ms latency depending on geography.
- US-East → EU-West: ~80ms network latency. US-East → APAC: ~150ms. Budget is blown.

**Mitigation:**
1. **Kafka with MirrorMaker 2** for cross-region replication (async, but typically <50ms added latency within well-connected regions)
2. **Regional Quote Service instances** each with their own Kafka consumer, serving local WebSocket connections
3. **Alternative:** Use a purpose-built streaming platform (Confluent Cloud, AWS MSK with cross-region) rather than self-managed Kafka
4. **Measure first:** The <100ms budget may be achievable with a single-region deployment + CDN-accelerated WebSocket connections (e.g., Cloudflare Argo). Don't over-engineer multi-region until measurement proves it's needed.

---

## 3. Service Decomposition Plan (If Proceeding)

### 3.1 Proposed Services

```
┌─────────────────┐     ┌──────────────────┐     ┌─────────────────┐
│  Quote Service  │     │  Order Service   │     │ Account Service │
│  (Stateless)    │     │  (Event-driven)  │     │ (Modular mono)  │
│                 │     │                  │     │                 │
│ - getQuote()    │     │ - buy()          │     │ - login()       │
│ - getAllQuotes() │     │ - sell()         │     │ - logout()      │
│ - updateQuote() │     │ - completeOrder()│     │ - register()    │
│ - marketSummary │     │ - getOrders()    │     │ - getAccount()  │
│                 │     │ - queueOrder()   │     │ - getHoldings() │
│ DB: QuoteDB     │     │ DB: OrderDB      │     │ - getProfile()  │
│ Cache: Redis    │     │ MQ: Kafka        │     │ DB: AccountDB   │
└────────┬────────┘     └────────┬─────────┘     └────────┬────────┘
         │                       │                         │
         └───────────────────────┼─────────────────────────┘
                                 │
                    ┌────────────┴────────────┐
                    │   Settlement Adapter    │
                    │   (Batch, COBOL bridge) │
                    │   File exchange / SFTP  │
                    └─────────────────────────┘
```

### 3.2 Data Ownership

| Table | Owner Service | Cross-Service Access |
|-------|--------------|---------------------|
| `quoteejb` | Quote Service | Order Service reads via API (or denormalized copy) |
| `orderejb` | Order Service | Account Service reads via API for order history |
| `holdingejb` | Account Service | Order Service writes holding references |
| `accountejb` | Account Service | Order Service reads balance via API |
| `accountprofileejb` | Account Service | Auth/login only |
| `keygenejb` | Each service owns its key range | Migrate to UUID or DB sequences |

### 3.3 The `holdingejb` Problem

`HoldingDataBean` straddles domains:
- Created by Order Service during `completeOrder()` (buy)
- Deleted by Order Service during `completeOrder()` (sell)
- Queried by Account Service for portfolio display
- References both `account_accountid` (Account domain) and `quote_symbol` (Quote domain)

**Options:**
1. **Holdings owned by Account Service** — Order Service sends `HoldingCreated`/`HoldingDeleted` events. Account Service materializes holdings. *Risk: eventual consistency means portfolio may lag behind order completion.*
2. **Holdings owned by Order Service** — Account Service queries Order Service for holdings. *Risk: couples Account to Order for read path.*
3. **Holdings as shared CQRS projection** — Both services write events, a shared projection builds the holdings view. *Risk: operational complexity of maintaining the projection.*

**Recommendation:** Option 1. Holdings are fundamentally a portfolio concept (Account domain). The eventual consistency lag is acceptable for portfolio display (users already see "order processing" states).

---

## 4. Migration Sequencing (Strangler Fig)

### Phase 0: Preparedness (4-6 weeks)
1. Add FK constraints to the database. Fix all orphaned data.
2. Add comprehensive integration tests for all `TradeServices` operations.
3. Instrument with OpenTelemetry (distributed tracing in the monolith first).
4. Delete dead code: `TradeAction.orderCompleted()` circular call, unused `queueOrder()`/`completeOrder()`/`cancelOrder()` in `TradeAction`.
5. Containerize the monolith (Liberty Docker image) and deploy to Kubernetes.
6. Set up Istio service mesh around the monolith.

### Phase 1: Extract Quote Service (4-6 weeks)
1. Create standalone Quote Service (Spring Boot or Quarkus) implementing quote operations.
2. Migrate `quoteejb` table to dedicated database.
3. Replace `MarketSummarySingleton` with Redis-backed cache, computed by Quote Service.
4. Set up Kafka topic for quote price changes (replaces JMS `TradeStreamerTopic`).
5. Deploy regional Quote Service instances.
6. Route quote-read traffic via Istio to new service. Monolith still handles writes during transition.
7. **Validation:** Compare responses from monolith and new service (shadow traffic).

### Phase 2: Extract Order Processing (6-8 weeks)
1. Create Order Service implementing buy/sell/completeOrder.
2. Migrate `orderejb` table to dedicated database.
3. Replace JMS `TradeBrokerQueue` with Kafka topic for async order processing.
4. Implement Saga for cross-service buy/sell (Order Service ↔ Account Service for balance, Order Service → Quote Service for price).
5. Build Settlement Adapter service for COBOL integration.
6. **Validation:** Run buy/sell through both paths, compare outcomes.

### Phase 3: Consolidate Account Service (4 weeks)
1. Formalize Account Service API (currently implicit in the monolith).
2. Migrate `accountejb`, `accountprofileejb`, `holdingejb` to dedicated database.
3. Implement GDPR deletion saga.
4. Set up EU-region deployment for EU user data.
5. Decommission monolith.

### Phase 4: Eliminate TradeDirect (2 weeks)
1. Remove `TradeDirect.java` entirely. It has no role in the microservices world.
2. Extract `resetTrade()` into an admin/ops service (for benchmark resets only).

---

## 5. Kubernetes & Istio Deployment Requirements

### Per-Service Requirements

| Requirement | Implementation |
|------------|---------------|
| Health checks | `/health/live` (liveness), `/health/ready` (readiness), `/health/started` (startup) via MicroProfile Health |
| Circuit breakers | Istio `DestinationRule` with `outlierDetection` (consecutive 5xx errors) |
| Distributed tracing | OpenTelemetry SDK auto-instrumentation + Jaeger/Tempo collector |
| Rate limiting | Istio `EnvoyFilter` or API Gateway (Kong/Ambassador) |
| mTLS | Istio PeerAuthentication (STRICT mode) |
| Retry policy | Istio `VirtualService` with retry config (idempotent operations only) |

### Regional Deployment

```
US-East Cluster          EU-West Cluster         APAC Cluster
├── Quote Service        ├── Quote Service       ├── Quote Service
├── Order Service        ├── Account Service*    ├── Order Service (read replica)
├── Account Service      │   (EU user data)      └── Kafka MirrorMaker
├── Settlement Adapter   ├── Order Service
├── Kafka Broker         ├── Kafka Broker
└── Redis Cache          └── Redis Cache

* EU Account Service is authoritative for EU users (GDPR)
```

---

## 6. Summary: What Could Go Wrong

| # | Risk | L | I | Score | Top Mitigation |
|---|------|---|---|-------|----------------|
| 001 | TradeAction static state in multi-pod | 5 | 5 | 25 | Eliminate TradeAction, use distributed cache |
| 002 | No FK constraints hide data corruption | 4 | 5 | 20 | Add FKs before decomposition, audit data |
| 003 | completeOrder() circular dependency | 5 | 4 | 20 | Delete the no-op callback, use events |
| 004 | EJB3/DIRECT dual-mode indecision | 4 | 3 | 12 | Kill TradeDirect, enforce ADRs |
| 005 | JMS tight coupling in MDBs | 4 | 4 | 16 | Replace JMS with Kafka |
| 006 | L2 cache disabled, DB bottleneck | 3 | 3 | 9 | Per-service cache strategy |
| 007 | Singleton state during strangler fig | 4 | 4 | 16 | Feature flags, CDC, read-new/write-old |
| 008 | GDPR across service boundaries | 4 | 5 | 20 | PII registry, choreographed deletion saga |
| 009 | COBOL settlement temporal coupling | 3 | 4 | 12 | Dedicated adapter service, reconciliation |
| 010 | <100ms streaming across 3 regions | 3 | 4 | 12 | Kafka MirrorMaker 2, regional consumers |

**Critical path risks (Score >= 16):** RISK-001, RISK-002, RISK-003, RISK-005, RISK-007, RISK-008. These must be addressed in Phase 0 before any service extraction begins.

---

## 7. Contrarian Recommendation

**Don't do a full microservices migration.** Do this instead:

1. **Extract Quote Service** as a genuine microservice (justified by real-time streaming + regional deployment)
2. **Extract Order Processing** as a genuine microservice (justified by independent scaling + COBOL adapter isolation)
3. **Keep everything else as a modular monolith** deployed on Liberty in Kubernetes, with proper module boundaries enforced by the build system
4. **Eliminate `TradeDirect`** — it's technical debt masquerading as architectural flexibility
5. **Eliminate `TradeAction`** — it's a facade that adds indirection without abstraction
6. **Add the FK constraints** the original developers skipped — this is table stakes for data integrity

The result is a **3-deployment-unit system** (Quote Service, Order Service, Account Monolith) rather than a 5+ microservice sprawl. This gives you 80% of the microservices benefits (independent scaling, fault isolation, regional deployment) at 30% of the operational complexity.

The worst outcome would be decomposing DayTrader into 6-8 microservices, each requiring its own CI/CD pipeline, database, monitoring, and on-call rotation, for a system whose entire entity model fits on a napkin. Don't let architectural ambition outrun domain complexity.
