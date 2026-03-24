# Plan

## DayTrader 7 Monolith-to-Microservices Migration: Critical Review & Migration Plan

---

## 1. Executive Summary

This document is a critical-review migration plan for decomposing the DayTrader 7 Java EE monolith into microservices. Unlike an uncritical decomposition blueprint, this plan stress-tests every major architectural decision against known failure modes, identifies where conventional microservices wisdom clashes with the realities of the DayTrader codebase, and makes explicit trade-off justifications. The plan is grounded in analysis of the actual source code — `TradeSLSBBean`, `TradeDirect`, the five JPA entities, the two MDBs (`DTBroker3MDB`, `DTStreamer3MDB`), and the `MarketSummarySingleton` — not just the abstract domain model.

**Key findings from the critical review:**

1. The buy/sell operation is a **single ACID transaction** in the monolith that touches 4 entity types across what would be 3 different service boundaries. Naive decomposition breaks this transaction with no free lunch — every distributed alternative (saga, 2PC, local-first) introduces failure modes that don't exist today.
2. The monolith **already has async order processing** via JMS MDBs (`DTBroker3MDB`). Plans that "introduce" async messaging are re-implementing what exists, not innovating.
3. The `AccountDataBean` conflates authentication data and financial data — but the plan to separate them creates a distributed balance-check problem for every trade.
4. **Five services is likely over-decomposed** for a system of this size. Portfolio Service as a separate bounded context is questionable given that holdings are created/deleted exclusively within the order completion flow.
5. GDPR data residency and the <100ms streaming constraint interact in ways that most decomposition plans ignore.

---

## 2. Current State Analysis (Codebase-Grounded)

### 2.1 The Actual Transaction Flow (buy/sell)

From `TradeSLSBBean.java`, the buy operation executes as a **single container-managed transaction** (`@TransactionAttribute(REQUIRED)` at the class level):

```
buy(userID, symbol, quantity, orderProcessingMode):
  1. accountProfile = em.find(AccountProfileDataBean, userID)     // auth lookup
  2. account = accountProfile.getAccount()                         // account + balance
  3. quote = em.find(QuoteDataBean, symbol)                        // current price
  4. order = createOrder(account, quote, "buy", quantity)          // new OrderDataBean
  5. balance -= (quantity * quote.price + orderFee)                // debit balance
  6. account.setBalance(balance)                                   // update account
  7. if SYNCH: completeOrder(order) → createHolding()              // immediate completion
  8. if ASYNCH: em.flush() → queueOrder(orderID, twoPhase)        // JMS to DTBroker3MDB
```

**Critical observation**: Steps 1-6 are one JPA flush within one DB transaction. The `completeOrder` step (which creates the `HoldingDataBean` and sets order status to `closed`) is also within the same transaction when synchronous. When asynchronous, the order creation + balance debit are committed first, then `DTBroker3MDB.onMessage()` calls `completeOrder()` in a new transaction.

This means the monolith **already** has a partial saga-like pattern for async mode: balance is debited optimistically, and holding creation happens later. If `completeOrder` fails in async mode, the order stays in "open" status with balance already debited — a known inconsistency that the monolith accepts.

**Implication for decomposition**: Any plan that introduces a saga for buy/sell must be compared against the consistency model that **already exists** in async mode. The monolith is not fully ACID for async orders — it's closer to "local-first with deferred completion."

### 2.2 Entity Relationship Reality

| Entity | Table | Key FKs | Write Frequency |
|--------|-------|---------|-----------------|
| `AccountDataBean` | `accountejb` | FK to `accountprofileejb` | Every trade (balance), every login (loginCount) |
| `AccountProfileDataBean` | `accountprofileejb` | FK from `accountejb` | Rare (profile updates) |
| `QuoteDataBean` | `quoteejb` | None (referenced by orders, holdings) | Every trade (volume, price) |
| `OrderDataBean` | `orderejb` | FK to `accountejb`, `quoteejb`, `holdingejb` | Every trade (created + completed) |
| `HoldingDataBean` | `holdingejb` | FK to `accountejb`, `quoteejb` | Every completed buy (create), every sell (delete) |

**Critical observation**: `QuoteDataBean` has **no declared JPA relationships** — it's referenced via `@ManyToOne` from `OrderDataBean` and `HoldingDataBean`, but `QuoteDataBean` itself has no `@OneToMany` back-references. This is a natural seam. The Quote entity is genuinely independent, making it the cleanest extraction candidate.

However, `OrderDataBean` has FKs to **three other entities** across three proposed service boundaries. This entity is the hardest to extract.

### 2.3 JMS Infrastructure

The monolith uses two JMS destinations:
- **TradeBrokerQueue** (Queue): Receives `neworder` commands, processed by `DTBroker3MDB` calling `completeOrder()`
- **TradeStreamerTopic** (Topic): Receives quote price updates, processed by `DTStreamer3MDB` which forwards ~5% to WebSocket clients

The `queueOrder()` method in `TradeSLSBBean` either:
- Uses `javax.enterprise.concurrent.ManagedThreadFactory` to run completion in a managed thread
- Sends a JMS message to `TradeBrokerQueue`

**Implication**: The async order processing path is already decoupled from the order creation path via JMS. A migration to Kafka essentially replaces the JMS broker, not the pattern.

### 2.4 Market Summary Computation

`MarketSummarySingleton` is a `@Singleton` EJB that:
- Runs a scheduled timer every 20 seconds
- Queries ALL quotes via JPA Criteria API (full table scan of `quoteejb`)
- Computes TSIA (average price), top 5 gainers/losers
- Caches the result in memory with `@Lock(READ/WRITE)`

**Critical observation**: This is a **full table scan every 20 seconds** over up to 10,000 quotes. In the monolith, this is fine — it's a local DB query. In a microservices architecture, this becomes either: (a) a remote API call to Quote Service fetching all 10,000 quotes (terrible), (b) a CQRS materialized view rebuilt from events (correct but complex), or (c) moved into the Quote Service itself (coupling concern). Any plan must address this explicitly.

---

## 3. Service Decomposition: Critical Analysis

### 3.1 Proposed Decomposition (4 services, not 5)

Based on codebase analysis, I recommend **4 services** rather than the commonly proposed 5. The rationale follows.

| Service | Entities Owned | Key Operations |
|---------|---------------|----------------|
| **Account Service** | `AccountDataBean`, `AccountProfileDataBean` | register, login, logout, profile CRUD, balance queries |
| **Quote Service** | `QuoteDataBean` | getQuote, getAllQuotes, createQuote, updateQuotePriceVolume, market summary, WebSocket streaming |
| **Trading Service** | `OrderDataBean`, `HoldingDataBean` | buy, sell, completeOrder, cancelOrder, getOrders, getHoldings |
| **Settlement Adapter** | None (file-based) | EOD settlement file generation, COBOL integration |

### 3.2 Why Not a Separate Portfolio Service?

Most decomposition plans extract `HoldingDataBean` into a separate Portfolio Service. This is a mistake for DayTrader because:

1. **Holdings are created and deleted exclusively within `completeOrder()`**. In `TradeSLSBBean.completeOrder()`, a buy creates a new `HoldingDataBean`, and a sell removes it. There is no independent holding lifecycle.

2. **Separating holdings from orders creates a distributed transaction for every completed trade**. The `completeOrder` method updates the order status AND creates/removes a holding in one transaction. Splitting these into two services means every trade completion requires a saga step.

3. **`getHoldings` is a simple query** — it returns all holdings for an account. This does not justify a separate service. It can be a REST endpoint on the Trading Service.

4. **The coupling metric is decisive**: In the Mono2Micro methodology (FSE 2021), classes that are always invoked together in runtime traces should be in the same service. `HoldingDataBean` is only ever accessed through `TradeSLSBBean` methods — it has zero independent access paths.

**Counter-argument**: If holdings queries become extremely high-volume (e.g., mobile portfolio dashboards polling every second), a read replica or CQRS read model is warranted. But this is a scaling optimization, not a service boundary.

### 3.3 Why Market Summary Belongs in Quote Service

`MarketSummarySingleton` computes aggregates over `QuoteDataBean` data. Its sole data dependency is the quote table. Moving it into a separate service means:
- It needs access to all quote data (10,000 records)
- It publishes no events that other services consume (it's read-only)
- It has no write operations on any entity

Placing it within Quote Service as a CQRS read model (materialized by consuming its own `QuotePriceUpdated` events) is simpler, has no cross-service dependency, and matches the data ownership principle.

### 3.4 Transaction Boundary Analysis for Buy/Sell

**This is the single most important architectural decision in the entire migration.**

In the monolith, `buy()` touches: Account (balance debit) + Quote (price lookup) + Order (creation) + Holding (via completeOrder). In the proposed 4-service decomposition:

| Step | Service | Data Modified | Consistency Requirement |
|------|---------|--------------|------------------------|
| 1. Get current price | Quote Service | None (read-only) | Can tolerate staleness (price may change) |
| 2. Reserve/debit balance | Account Service | account.balance | Must be ACID locally |
| 3. Create order | Trading Service | order record | Must be ACID locally |
| 4. Complete order (create holding) | Trading Service | holding record, order status | Must be ACID locally (same DB) |

**Chosen model: Choreography-based saga with local-first semantics.**

Justification for this choice over alternatives:

**Why not 2PC?** Two-phase commit across Account Service and Trading Service would guarantee atomicity but: (a) requires XA-capable resources on all participants, (b) holds locks across network hops, increasing latency by 10-50ms per hop, (c) reduces availability — if either participant is down, no trades execute. For a trading system where throughput matters, this is unacceptable.

**Why not synchronous orchestration saga?** An orchestrator that calls Account Service synchronously to reserve funds, then creates the order, then calls Account Service again to confirm the debit works but creates tight temporal coupling. If Account Service is slow, every trade is slow.

**Why choreography?** The monolith's async mode already works this way: order + balance debit happen together, then a message triggers holding creation. The proposed saga mirrors this:

```
Buy Saga (Choreography):
1. Trading Service: Validate order params, fetch quote price (sync call to Quote Service with circuit breaker + fallback to cached price)
2. Trading Service: Send ReserveBalance command to Account Service (async via Kafka)
3. Account Service: Reserve funds (local ACID), emit BalanceReserved event
4. Trading Service: On BalanceReserved, create order + holding in local transaction, emit OrderCompleted
5. Account Service: On OrderCompleted, confirm debit (release reservation)

Compensation:
- If step 3 fails (insufficient funds): Account Service emits BalanceReservationFailed → Trading Service marks order CANCELLED
- If step 4 fails (Trading Service error): Trading Service emits OrderFailed → Account Service releases reservation
- If step 5 times out: Reconciliation job detects orphaned reservations and releases them after TTL
```

**Explicit trade-off acknowledgment**: This model means there is a window (between steps 2 and 3) where the user's balance appears debited but no order exists yet. The UI must handle this state. The monolith's async mode has the same window — balance is debited before `DTBroker3MDB` processes the completion.

**What about the quote price changing between lookup and execution?** This is a reality in any trading system. The monolith has the same issue — even within a single transaction, the price in `quoteejb` could be updated by a concurrent transaction. The `quoteejb.quoteForUpdate` named native query uses `SELECT ... FOR UPDATE` to lock the quote row during a trade. In the microservices version, we cannot lock across services. Instead:
- Quote Service provides a "quoted price" with a short TTL (e.g., 5 seconds)
- Trading Service uses the quoted price for the trade
- If the actual price deviates beyond a threshold (configurable, e.g., 1%), the trade is rejected and must be re-quoted
- This matches real brokerage behavior

### 3.5 Cross-Service Data References

The `OrderDataBean` has FK references to `accountejb` (Account Service) and `quoteejb` (Quote Service). In the decomposed architecture:

| Reference | Resolution Strategy | Trade-off |
|-----------|-------------------|-----------|
| `order.account_accountid` | Store `accountId` as a denormalized string field in Trading Service DB. No FK constraint. Validated at order creation via the saga (Account Service confirms the account exists when reserving balance). | Loss of referential integrity — orphaned orders possible if Account Service deletes an account without notifying Trading Service. Mitigated by the GDPR erasure workflow which handles this explicitly. |
| `order.quote_symbol` | Store `symbol` as a denormalized string field. Quote data is immutable (symbols don't change), so no sync needed. | No significant downside. Symbols are natural keys and stable. |
| `order.holding_holdingid` | Both order and holding are in Trading Service — local FK preserved. | **This is why holdings must stay with orders.** Separating them would break this FK. |

**Key insight**: By keeping orders and holdings in the same service, we preserve the most important FK relationship and avoid the most complex distributed reference problem.

### 3.6 ID Generation Strategy

The monolith uses `@TableGenerator` with `allocationSize=1000` for `accountID`, `orderID`, and `holdingID`. `QuoteDataBean` uses the symbol string as a natural key (`@Id`).

In the decomposed system:
- **Quote Service**: No change needed — `symbol` remains the natural key
- **Account Service**: Switch to UUIDs for `accountId`. Justification: accounts are created infrequently, UUID generation has no contention, and UUIDs work across regions for GDPR multi-region deployment
- **Trading Service**: Use **Snowflake IDs** for `orderID` and `holdingID`. Justification: orders are created at high frequency; Snowflake IDs are monotonic (preserving insert performance on B-tree indexes), globally unique, and embed a timestamp for debugging. The Twitter Snowflake algorithm or equivalent (e.g., TSID) with a per-pod worker ID works well in Kubernetes.

---

## 4. Data Strategy

### 4.1 Database-per-Service

| Service | Database | Justification |
|---------|----------|---------------|
| Account Service | PostgreSQL (EU-West for EU users, US-East for others) | Transactional PII data, GDPR residency requirement |
| Quote Service | PostgreSQL + Redis cache | Read-heavy (10,000 quotes queried frequently), Redis for sub-ms reads on hot path |
| Trading Service | PostgreSQL with transactional outbox | High write volume, event publishing must be atomic with order writes |
| Settlement Adapter | No persistent store (stateless file processor) | Reads from Trading Service event stream, generates files |

### 4.2 Data Migration Approach

**Phase 1: Shadow database population**
- Deploy new service databases alongside monolith
- Use Debezium CDC to replicate from monolith's tables into service-specific databases
- CDC source connectors: one per source table, filtered by service ownership
- Validate: reconciliation job compares row counts and checksums nightly

**Phase 2: Dual-write verification**
- New services write to their own DB; CDC also writes from monolith DB
- Compare both copies; alert on divergence
- This phase catches bugs in service logic before cutover

**Phase 3: Cutover**
- Route traffic to new service
- Stop CDC from monolith → service DB
- Service DB is now source of truth
- Keep monolith DB as read-only backup for 30 days

**Critical gap most plans miss**: During the coexistence period, some requests go to the monolith and some to the new service. If a user's order is created via the new Trading Service but their account is still in the monolith, the saga must call back to the monolith for balance reservation. This requires the **monolith to expose the same API contract** that Account Service will eventually implement. This is the "anti-corruption layer" — a REST adapter wrapping the monolith's EJB methods, deployed as part of the monolith.

### 4.3 The Reporting Problem

In the monolith, `RunStatsDataBean` runs queries that JOIN across all tables (accounts, orders, holdings, quotes) for benchmarking statistics. In the decomposed system, this requires either:

**Option A: Dedicated analytics database** — Each service publishes change events to Kafka. A Kafka Connect sink writes all events into a single analytical store (e.g., PostgreSQL read replica or ClickHouse). Reporting queries run against this store.

**Option B: API composition** — A reporting endpoint calls each service and composes the result. Unacceptable for complex queries with JOINs.

**Recommendation**: Option A. The analytical store is eventually consistent (seconds behind) but sufficient for benchmarking and admin dashboards. This is the same pattern as Market Summary (CQRS read model), generalized.

---

## 5. Real-Time Market Data Streaming

### 5.1 Architecture

The existing `DTStreamer3MDB` receives quote price updates via JMS Topic and forwards ~5% to WebSocket clients. The replacement architecture:

```
Quote Service (US-East, primary writer)
    │
    │ produce QuotePriceUpdated events
    ▼
Kafka US-East (topic: quotes.price-updates)
    │
    ├── MirrorMaker 2 ──► Kafka EU-West ──► Quote Service EU-West (read replica)
    │                                            │
    │                                            ▼
    │                                       WebSocket/SSE → EU clients
    │
    └── MirrorMaker 2 ──► Kafka APAC ──► Quote Service APAC (read replica)
                                              │
                                              ▼
                                         WebSocket/SSE → APAC clients
```

### 5.2 Latency Budget Analysis

The <100ms requirement is for **within-region** quote updates. Let me break this down honestly:

| Segment | Latency | Notes |
|---------|---------|-------|
| Price change → Kafka produce (US-East) | 2-5ms | Async batched producer, `linger.ms=5` |
| MirrorMaker 2 US→EU | 70-90ms | Physical network latency NYC→Frankfurt |
| MirrorMaker 2 US→APAC | 150-200ms | Physical network latency NYC→Tokyo |
| Regional Kafka → consumer | 2-5ms | Local network |
| Consumer → WebSocket push | 1-2ms | In-memory, local |

**Critical problem**: The US→APAC path is **150-200ms minimum** due to physics (speed of light in fiber). No software optimization can fix this. The <100ms budget is **physically impossible** for cross-region replication from a single US-East primary.

**Solutions (pick one):**

1. **Redefine the requirement**: <100ms applies to intra-region latency only. Quote Service writes happen in each region independently (each region generates its own market simulation). This changes the domain model — each region has its own "market."

2. **Multi-primary writes**: Quote Service instances in each region can accept price updates. Use conflict-free replicated data types (CRDTs) or last-writer-wins for quote prices (acceptable since prices are overwritten frequently). This requires Kafka with multi-region active-active topology (Confluent Cluster Linking or similar).

3. **Accept >100ms for APAC**: Document the latency reality and negotiate the SLA. EU-West can likely meet 100ms from US-East; APAC cannot.

**Recommendation**: Option 3 for honesty, combined with option 2 if the business truly needs sub-100ms everywhere. Option 1 is a domain model change that may not be acceptable.

### 5.3 WebSocket Replacement

The existing `MarketSummaryWebSocket` + `DTStreamer3MDB` pattern is replaced by:
- Quote Service exposes a WebSocket/SSE endpoint per region
- Clients connect to their regional Quote Service instance (Istio locality-aware routing)
- Quote Service reads from local Kafka consumer and pushes to connected WebSockets
- The 5% filtering logic (`TradeConfig.getPercentSentToWebsocket()`) is preserved as a server-side configuration

---

## 6. GDPR Compliance Strategy

### 6.1 Data Residency Architecture

**This cannot be an afterthought — it determines deployment topology.**

EU user data must reside in EU data centers. This means:

| Service | EU User Deployment | Non-EU User Deployment |
|---------|-------------------|----------------------|
| Account Service | EU-West (exclusive) | US-East |
| Trading Service | EU-West (exclusive) | US-East |
| Quote Service | All regions (market data is not PII) | All regions |
| Settlement Adapter | Both (settlement is region-specific) | Both |

**Routing mechanism**: Istio VirtualService with header-based routing:
1. At login, Account Service sets `x-user-region: eu-west` or `x-user-region: us-east` header based on user's registration locale
2. Istio propagates this header across the service mesh
3. VirtualService rules route to the correct regional instance

**Critical gap in most plans**: The Trading Service holds orders with `accountId` references. If an EU user's orders are in EU-West, but the user trades a US stock whose quote is primarily in US-East, the Trading Service must fetch the quote cross-region. This adds latency to the trade execution path.

**Mitigation**: Quote data is not PII — the Trading Service can read from a local Quote Service replica (which exists in EU-West for the streaming requirement anyway). The quote price used for the trade comes from the EU-West Quote Service read replica. The price may be slightly stale (by the MirrorMaker replication lag), but this is the same staleness issue discussed in section 3.4.

### 6.2 Right to Erasure

**Data inventory per service:**

| Service | PII Fields | Erasure Action |
|---------|-----------|----------------|
| Account Service | `fullName`, `address`, `email`, `creditCard`, `passwd`, `userID` | Hard delete account + profile. Retain anonymized audit log entry. |
| Trading Service | `accountId` on orders and holdings | Pseudonymize: replace `accountId` with `DELETED-<hash>`. Retain order records for regulatory compliance (MiFID II requires 5-year retention). |
| Quote Service | None | No action |
| Kafka topics | `userId` in event payloads | Produce tombstone records for compacted topics. For non-compacted topics, rely on retention period (configure to 90 days max). |
| Settlement Adapter files | `accountId` in settlement files | Files already delivered to COBOL system are outside our control. Document this in GDPR data processing agreement with settlement provider. |

**Erasure orchestration**: Account Service receives deletion request, validates identity, emits `UserDeletionRequested` event. Each service processes independently and emits `UserDataErased` confirmation. Account Service tracks completions and reports status. Timeout after 72 hours triggers alert for manual intervention.

**Critical consideration**: The COBOL settlement system receives flat files containing `accountId`. We cannot enforce deletion in the legacy system. This must be documented as a **data processor responsibility** — the settlement system operator must have their own GDPR deletion process. The adapter should include the `accountId` in a "deletion pending" list and exclude it from future settlement files.

### 6.3 Data Tagging

Each record containing PII must carry a `dataRegion` field (enum: `EU_WEST`, `US_EAST`, `APAC`). This enables:
- Automated compliance scanning (query all records where `dataRegion = EU_WEST` and verify they're stored in EU-West)
- Prevention of accidental cross-region data leakage (middleware rejects writes where `dataRegion` doesn't match the deployment region)
- Audit trail for GDPR auditors

---

## 7. Legacy COBOL Settlement Integration

### 7.1 Adapter Design

The COBOL system expects fixed-width flat files on a batch schedule (end-of-day). The adapter:

```
Trading Service
    │ OrderCompleted events
    ▼
Settlement Adapter (Kafka consumer)
    │
    │ Accumulates completed orders throughout the day
    │ Stores in local buffer (PostgreSQL or file system)
    │
    │ At scheduled time (e.g., 17:00 ET):
    ▼
Fixed-Width File Generator
    │
    │ Writes files to SFTP drop location
    ▼
COBOL Settlement System
    │
    │ Processes overnight
    │ Returns settlement confirmations via response file
    ▼
Settlement Adapter (file watcher)
    │
    │ Parses response file
    │ Emits SettlementCompleted events
    ▼
Trading Service (updates order records)
```

### 7.2 File Format Specification

The adapter must generate fixed-width records. Example format (based on common settlement conventions):

```
Positions  Field               Type      Length
001-012    Order ID            Numeric   12
013-024    Account ID          Alphanumeric 12
025-032    Symbol              Alphanumeric 8
033-033    Side (B/S)          Alpha     1
034-046    Quantity            Numeric   13 (10.3)
047-062    Price               Numeric   16 (13.3)
063-078    Total Amount        Numeric   16 (13.3)
079-086    Trade Date          Date      8 (YYYYMMDD)
087-094    Settlement Date     Date      8 (YYYYMMDD)
095-100    Status              Alpha     6
```

### 7.3 Error Handling

- **File delivery failure**: Retry with exponential backoff. Alert after 3 failures. Trading can continue — settlement is T+2 so there's a buffer.
- **Malformed response file**: Parse errors logged with full file content. Manual investigation required. Do not auto-retry parsing.
- **Missing settlements**: Reconciliation job compares orders sent vs settlements received. Orphaned orders after T+3 trigger alerts.
- **Adapter failure**: The adapter is stateless (replays from Kafka offset). If it crashes, restart and replay from last committed offset. Idempotency ensured by checking order ID in the settlement file against already-processed orders.

### 7.4 Encapsulation

The adapter is the only component that knows about the COBOL file format. If the format changes, only the adapter changes. The Trading Service emits standard `OrderCompleted` events — it doesn't know or care about the settlement mechanism.

---

## 8. Migration Sequencing (Strangler Fig)

### 8.1 Migration Order with Justification

| Phase | Duration | What | Why This Order |
|-------|----------|------|----------------|
| **Phase 0** | 4 weeks | Infrastructure: K8s cluster, Istio, Kafka, CI/CD pipelines, observability (OpenTelemetry) | Everything depends on this. Cannot deploy services without the platform. |
| **Phase 1** | 6 weeks | API Gateway + Anti-Corruption Layer on monolith | Establishes the routing layer. Monolith gets a REST API wrapper. All traffic flows through the gateway. This is the prerequisite for strangler fig. |
| **Phase 2** | 6 weeks | Quote Service extraction | **Leaf service with zero inbound data dependencies.** No other service writes to `quoteejb`. Clean extraction. Validates the entire pipeline (CDC, Kafka, K8s deployment, Istio routing) on the simplest possible service. |
| **Phase 3** | 8 weeks | Account Service extraction | **Second-simplest extraction.** Account data has no FK dependencies on other entities (it's referenced BY orders and holdings, not the reverse). GDPR geo-routing implemented here. |
| **Phase 4** | 10 weeks | Trading Service extraction (orders + holdings) | **Most complex extraction.** Requires saga implementation, integration with Account Service and Quote Service. Done last because it depends on both Phase 2 and Phase 3 services being stable. |
| **Phase 5** | 4 weeks | Settlement Adapter deployment | Can only be deployed after Trading Service (its event source). Low risk — additive, doesn't replace anything in the monolith. |
| **Phase 6** | 4 weeks | Monolith decommissioning, cleanup, performance tuning | Remove anti-corruption layer, tear down monolith, validate all flows. |

**Total estimated duration**: 42 weeks (~10 months)

### 8.2 The Mid-Migration Problem

**During Phase 4**, the Trading Service depends on both:
- Account Service (Phase 3, already extracted) for balance operations
- Quote Service (Phase 2, already extracted) for price lookups
- The monolith is still running for any operations not yet migrated

This means the Trading Service must integrate with two microservices AND potentially fall back to the monolith for edge cases. The anti-corruption layer (Phase 1) handles this: it provides a unified API surface that routes to either the monolith or the appropriate microservice based on what's been migrated.

**Traffic splitting strategy during Phase 4:**
1. Deploy Trading Service in shadow mode — receives copies of all trading requests, processes them, but results are discarded
2. Compare shadow results with monolith results (reconciliation)
3. Gradually shift traffic: 1% → 5% → 25% → 50% → 100%
4. Rollback at any point by routing 100% back to monolith

### 8.3 Database Schema Migration

Each phase includes database migration with the **expand-contract pattern**:

1. **Expand**: Add new columns/tables to monolith DB without removing old ones. New service DB schema is a superset.
2. **Migrate**: CDC copies data to new service DB. Both databases are kept in sync.
3. **Contract**: After cutover, drop deprecated columns from monolith DB (or more practically, decommission the monolith tables when Phase 6 completes).

**Critical detail**: During the expand phase, the monolith's JPA entities must remain backward-compatible. No column renames, no type changes. New columns added with defaults or nullable.

---

## 9. Kubernetes + Istio: Operational Complexity Assessment

### 9.1 Honest Evaluation

Kubernetes + Istio is specified as a constraint, but the plan must acknowledge the operational cost:

**What Istio provides that we need:**
- mTLS between services (GDPR encryption in transit requirement)
- Traffic splitting for canary deployments (zero-downtime migration requirement)
- Header-based routing for GDPR geo-routing
- Circuit breakers and retries (fault isolation requirement)
- Distributed tracing integration (OpenTelemetry requirement)

**What Istio costs:**
- Envoy sidecar proxy adds ~50MB memory per pod and 1-3ms latency per hop
- Istio control plane (istiod) requires dedicated resources and monitoring
- Configuration complexity: VirtualService, DestinationRule, PeerAuthentication, AuthorizationPolicy CRDs
- Debugging is harder — network issues may be in the application, Envoy sidecar, or Istio control plane
- Upgrade cycles: Istio releases every quarter, with breaking changes

**Would a simpler alternative suffice?** For the migration phase, a simpler setup (Kubernetes Ingress + application-level circuit breakers via Resilience4j + Linkerd instead of Istio) would reduce operational burden. However, Istio's header-based routing is genuinely needed for GDPR geo-routing, and its traffic splitting is needed for zero-downtime migration. The constraint is justified, but the team must invest in Istio training and operational runbooks.

### 9.2 Required Kubernetes Resources per Service

| Service | Replicas (per region) | CPU Request | Memory Request | HPA Trigger |
|---------|----------------------|-------------|----------------|-------------|
| Account Service | 2-4 | 500m | 512Mi | CPU > 70% |
| Quote Service | 3-8 | 1000m | 1Gi | CPU > 60%, request rate > 5000/s |
| Trading Service | 2-6 | 1000m | 1Gi | CPU > 70%, queue depth > 1000 |
| Settlement Adapter | 1-2 | 250m | 256Mi | N/A (batch) |
| Kafka (per region) | 3 brokers | 2000m | 4Gi | Disk > 70% |

### 9.3 Health Checks and Observability

Every service must implement:
- **Liveness probe**: `/health/live` — process is running, not deadlocked
- **Readiness probe**: `/health/ready` — service can accept traffic (DB connected, Kafka consumer active)
- **Startup probe**: `/health/started` — initial bootstrap complete (important for JVM services with slow startup)

**Distributed tracing**: OpenTelemetry Java agent auto-instruments Spring Boot/Quarkus applications. Trace context (`traceparent` header) propagated via Istio's Envoy sidecar. Traces exported to Jaeger or Grafana Tempo.

**Metrics**: Micrometer → Prometheus → Grafana. Key metrics per service:
- Request rate, error rate, latency (p50, p95, p99)
- Kafka consumer lag (critical for streaming and saga)
- Database connection pool utilization
- Circuit breaker state (open/closed/half-open)

### 9.4 Circuit Breaker Configuration

| Call Path | Timeout | Failure Threshold | Recovery | Fallback |
|-----------|---------|-------------------|----------|----------|
| Trading → Quote (price lookup) | 500ms | 5 failures in 10s | 30s half-open | Use cached price (Redis, TTL 30s) |
| Trading → Account (balance reserve) | 1000ms | 3 failures in 10s | 60s half-open | Reject order with "service unavailable" |
| Gateway → any service | 3000ms | 10 failures in 30s | 60s half-open | Return 503 with retry-after header |

---

## 10. Risk Assessment

### 10.1 High-Risk Items

| Risk | Impact | Likelihood | Mitigation |
|------|--------|------------|------------|
| Saga implementation bugs cause financial inconsistency | Critical — incorrect balances | High (sagas are hard to get right) | Extensive reconciliation testing. Run shadow mode for 4+ weeks before cutover. Daily reconciliation jobs comparing monolith and microservice balances. |
| Kafka cluster failure causes order processing halt | Critical — no trades | Medium | Multi-AZ Kafka deployment, ISR min=2, unclean.leader.election=false. Fallback to synchronous processing if Kafka is unavailable. |
| GDPR routing misconfiguration leaks EU data to US | Critical — regulatory fine | Medium | Automated compliance tests in CI/CD. Network policies preventing EU pods from talking to US data stores. Regular pen testing. |
| Istio misconfiguration causes service-to-service failures | High — partial outage | High (Istio config is error-prone) | GitOps for all Istio config (ArgoCD). Staging environment that mirrors production topology. Istio config validation in CI. |
| CDC replication lag during migration causes data divergence | High — inconsistent reads | Medium | Monitor replication lag. Alert if lag > 5 seconds. Automated reconciliation with checksum comparison. |

### 10.2 What Could Make This Migration Fail

1. **Team skill gap**: If the team has only operated a Java EE monolith on Liberty, the jump to Kubernetes + Istio + Kafka + saga patterns + CDC is enormous. This is not 1 new technology — it's 5+ new technologies simultaneously. **Recommendation**: Hire or contract SREs with Kubernetes/Istio experience for the first 6 months. Pair them with existing developers.

2. **Scope creep**: "While we're migrating, let's also switch to reactive programming / add GraphQL / rewrite the UI." Each addition multiplies risk. **Recommendation**: Freeze scope. The migration itself is the project. Functional changes happen after migration.

3. **Underestimating the coexistence period**: The strangler fig pattern means running two systems in parallel for months. Operational cost doubles. **Recommendation**: Budget for double infrastructure and double monitoring during migration.

4. **Treating this as a benchmark migration**: DayTrader is a benchmark application, not a production system. It has no real users, no real money, no real regulatory oversight. Plans that work for a benchmark may fail for a production trading system. **Recommendation**: If this is being used as a model for migrating a real trading system, add 50% time buffer and conduct formal architecture reviews at each phase gate.

---

## 11. Technology Stack Decisions

| Component | Technology | Justification |
|-----------|-----------|---------------|
| Service framework | Quarkus (preferred) or Spring Boot 3 | Quarkus: faster startup (important for K8s scaling), lower memory footprint, native compilation option. Spring Boot: larger ecosystem, more familiar to Java EE developers. Choose based on team skills. |
| Database | PostgreSQL 16 | Mature, transactional, excellent K8s operators (CloudNativePG), supports row-level security for GDPR. |
| Cache | Redis 7 | Quote cache, market summary materialized view, session store. |
| Message broker | Apache Kafka 3.x (KRaft mode, no ZooKeeper) | Event streaming, saga choreography, CDC via Debezium, cross-region replication via MirrorMaker 2. |
| API Gateway | Istio Ingress Gateway (Envoy-based) | Unified with service mesh. Avoids running a separate gateway. |
| Auth | Keycloak | OIDC/OAuth2 provider, JWT issuance, user management. Replaces monolith's session-based auth. |
| Observability | OpenTelemetry (traces) + Prometheus (metrics) + Grafana (dashboards) + Loki (logs) | Industry standard, CNCF graduated, works with Istio. |
| CI/CD | GitHub Actions or GitLab CI + ArgoCD (GitOps) | ArgoCD for Kubernetes manifest deployment ensures declarative, auditable infrastructure. |
| CDC | Debezium | Kafka Connect source connector for PostgreSQL. Reads WAL, produces change events. |
| Container images | Eclipse Temurin JDK 21 base image | LTS Java, optimized for containers, free. |

---

## 12. API Contracts (Key Endpoints)

### Quote Service

```
GET  /api/v1/quotes/{symbol}          → QuoteResponse
GET  /api/v1/quotes                   → List<QuoteResponse>
GET  /api/v1/quotes/market-summary    → MarketSummaryResponse
PUT  /api/v1/quotes/{symbol}/price    → QuoteResponse (admin/internal only)
WS   /ws/quotes/stream                → Server-push quote updates
```

### Account Service

```
POST /api/v1/accounts                 → AccountResponse (register)
POST /api/v1/accounts/login           → LoginResponse (JWT)
POST /api/v1/accounts/logout          → void
GET  /api/v1/accounts/{id}            → AccountResponse
GET  /api/v1/accounts/{id}/profile    → ProfileResponse
PUT  /api/v1/accounts/{id}/profile    → ProfileResponse
POST /api/v1/accounts/{id}/balance/reserve  → ReservationResponse (internal)
POST /api/v1/accounts/{id}/balance/confirm  → void (internal)
POST /api/v1/accounts/{id}/balance/release  → void (internal)
DELETE /api/v1/accounts/{id}          → void (GDPR erasure)
```

### Trading Service

```
POST /api/v1/trades/buy               → OrderResponse
POST /api/v1/trades/sell              → OrderResponse
GET  /api/v1/trades/orders?accountId= → List<OrderResponse>
GET  /api/v1/trades/orders/closed     → List<OrderResponse>
GET  /api/v1/trades/holdings?accountId= → List<HoldingResponse>
GET  /api/v1/trades/holdings/{id}     → HoldingResponse
```

### Event Contracts (Kafka Topics)

```
quotes.price-updated     → { symbol, price, volume, timestamp }
accounts.balance-reserved → { accountId, reservationId, amount, orderId }
accounts.balance-failed  → { accountId, orderId, reason }
trading.order-completed  → { orderId, accountId, symbol, type, quantity, price, holdingId }
trading.order-cancelled  → { orderId, accountId, reason }
accounts.user-deletion   → { userId, requestTimestamp }
accounts.user-erased     → { userId, serviceId, timestamp }
```

---

## 13. Summary of Critical Review Findings

| Question | Finding |
|----------|---------|
| Is the transaction boundary explicitly justified? | Yes. Choreography saga chosen because the monolith's async mode already has the same eventual consistency model. The saga mirrors existing behavior, not introducing new risk. |
| Is the tension between DB-per-service and cross-service references acknowledged? | Yes. OrderDataBean's 3 FK references are resolved: symbol is denormalized (stable natural key), accountId is denormalized (validated via saga), holdingId stays local (holdings kept in Trading Service). |
| Is the migration order justified? | Yes. Quote Service first (leaf, zero inbound dependencies, validates infrastructure). Account Service second (referenced by Trading but not referencing others). Trading Service last (depends on both). |
| Is the mid-migration dual-dependency addressed? | Yes. Anti-corruption layer on monolith provides unified API. Traffic splitting with shadow mode and gradual cutover. |
| Is sync vs async justified for the trading hot path? | Yes. Async for order completion (matching existing JMS pattern). Sync for quote lookup (with circuit breaker + cached fallback). Async for balance reservation (saga). |
| Are GDPR requirements addressed architecturally? | Yes. Per-region deployments with Istio header-based routing. Data tagging. Erasure workflow with explicit handling of Kafka topics and COBOL settlement files. |
| Is Kubernetes + Istio operational complexity evaluated? | Yes. Acknowledged as expensive but justified by GDPR geo-routing, traffic splitting, and mTLS requirements. Team skill gap identified as a top risk. |
| Is the 5-service decomposition appropriate? | No. Reduced to 4 services — Portfolio Service merged into Trading Service because holdings have no independent lifecycle and separating them creates unnecessary distributed transactions. |
| Is the <100ms streaming requirement achievable? | Partially. Within-region: yes. US→APAC: physically impossible at <100ms. Plan documents this honestly and proposes alternatives. |
