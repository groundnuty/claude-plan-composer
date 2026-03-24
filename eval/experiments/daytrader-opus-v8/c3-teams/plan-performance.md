# Plan

## DayTrader 7 Monolith-to-Microservices Migration: Performance & Scalability Perspective

### Table of Contents
1. [Current Performance Architecture Analysis](#1-current-performance-architecture-analysis)
2. [Service Decomposition with Performance Optimization](#2-service-decomposition-with-performance-optimization)
3. [The Hot Path: Quote Retrieval & Order Processing](#3-the-hot-path-quote-retrieval--order-processing)
4. [Real-Time Market Data Streaming Architecture](#4-real-time-market-data-streaming-architecture)
5. [Inter-Service Communication Design](#5-inter-service-communication-design)
6. [Database-per-Service: Performance Implications](#6-database-per-service-performance-implications)
7. [Caching Strategy](#7-caching-strategy)
8. [Kubernetes Resource Sizing & Autoscaling](#8-kubernetes-resource-sizing--autoscaling)
9. [GDPR Data Residency: Performance Impact](#9-gdpr-data-residency-performance-impact)
10. [Legacy COBOL Settlement Integration](#10-legacy-cobol-settlement-integration)
11. [Migration Sequencing (Strangler Fig)](#11-migration-sequencing-strangler-fig)
12. [Performance Testing Strategy](#12-performance-testing-strategy)
13. [Risk Mitigation](#13-risk-mitigation)

---

## 1. Current Performance Architecture Analysis

### 1.1 Identified Performance-Critical Code Paths

From codebase analysis, the following are the hot paths ranked by frequency and latency sensitivity:

**Path 1: Quote Retrieval (40% of scenario mix)**
- `TradeAction.getQuote()` -> `TradeSLSBBean.getQuote()` -> `entityManager.find(QuoteDataBean.class, symbol)`
- Single primary-key lookup on `quoteejb` table by `symbol` (VARCHAR PK)
- Currently a JPA L1 cache hit within a transaction, but `shared-cache-mode` is set to `NONE` in `persistence.xml`, meaning NO L2 cache
- In JDBC/Direct mode: `SELECT * FROM quoteejb q WHERE q.symbol=?`
- **Current latency**: ~1-2ms (single indexed PK lookup)
- **Bottleneck risk**: No L2 cache means every request hits the database

**Path 2: Buy/Sell Order Processing (4%+4% = 8% of mix, but highest write contention)**
- `TradeSLSBBean.buy()`: profile lookup -> account lookup -> quote lookup -> create order -> debit balance -> complete or queue order
- Involves 3 entity lookups + 2 writes (order insert, balance update) in a single JTA transaction
- `updateQuotePriceVolume()` uses `SELECT ... FOR UPDATE` (pessimistic lock on quoteejb row), then updates price/volume and publishes to JMS topic
- The quote price update via `publishQuotePriceChange()` uses `REQUIRES_NEW` transaction — a separate DB+JMS 2PC transaction per trade
- **Current latency**: ~10-50ms depending on sync vs async mode
- **Bottleneck**: `SELECT ... FOR UPDATE` on the quote row creates a serialization point for all trades on the same symbol

**Path 3: Market Summary (20% of mix — home page)**
- `MarketSummarySingleton` runs every 20 seconds via `@Schedule`
- Executes: `SELECT * FROM quoteejb ORDER BY change1 DESC` — **full table scan of all quotes, sorted**
- In JDBC mode: 3 additional aggregate queries (AVG price, AVG open, SUM volume)
- Cached in a Singleton EJB with `@Lock(LockType.READ)` for reads, `@Lock(LockType.WRITE)` for updates
- **Current latency**: Cached read ~0ms; refresh ~50-200ms depending on quote count (default 10,000 quotes)

**Path 4: Portfolio/Holdings (12% of mix)**
- `TradeSLSBBean.getHoldings()`: JPA CriteriaQuery joining holdings -> account -> profile, filtered by userID
- SQL: `SELECT h.* FROM holdingejb h JOIN accountejb a ON h.account_accountid = a.accountid JOIN accountprofileejb ap ON a.profile_userid = ap.userid WHERE ap.userid = ?`
- **Current latency**: ~5-15ms (indexed join, max 10 holdings per user by default)

**Path 5: Closed Orders Alert (on every page via `OrdersAlertFilter`)**
- `TradeSLSBBean.getClosedOrders()`: CriteriaQuery filtered by status='closed' AND userID, then iterates and updates each to 'completed'
- **Read+Write in same operation** — performance anti-pattern for read-heavy workload

### 1.2 Current Database Query Patterns

| Table | Read Pattern | Write Pattern | Contention |
|-------|-------------|---------------|------------|
| `quoteejb` | PK lookup by symbol; full table scan+sort for market summary | `FOR UPDATE` lock + price/volume update on every trade | **HIGH** — serialized per-symbol writes |
| `orderejb` | By account_accountid; by orderstatus | Insert on buy/sell; status update on complete | MEDIUM — per-account partitioned |
| `holdingejb` | By account_accountid | Insert on buy; delete on sell | LOW — per-account partitioned |
| `accountejb` | By profile_userid | Balance update on every trade; login/logout counters | **HIGH** — per-user serialized |
| `accountprofileejb` | By userid (PK) | Profile updates (rare) | LOW |
| `keygenejb` | By keyname | Atomic increment for ID generation (allocationSize=1000) | LOW with batching |

### 1.3 Current JMS Messaging Patterns

- **TradeBrokerQueue**: Order completion messages (async order processing mode). `DTBroker3MDB` consumes and calls `completeOrder()`
- **TradeStreamerTopic**: Quote price change events. `DTStreamer3MDB` consumes, filters (5% of symbols), and fires CDI events to `MarketSummaryWebSocket`
- WebSocket endpoint at `/marketsummary` pushes price changes to connected browser clients every 2 seconds via `ManagedScheduledExecutorService`

---

## 2. Service Decomposition with Performance Optimization

### 2.1 Proposed Services (Performance-Driven Boundaries)

The decomposition is driven by two principles: (a) minimize cross-service calls on the hot path, and (b) enable independent scaling of high-throughput components.

#### Service 1: Quote Service
- **Owns**: `quoteejb` table
- **Operations**: `getQuote()`, `getAllQuotes()`, `createQuote()`, `updateQuotePriceVolume()`
- **Why separate**: Quotes are the highest-frequency read (40% of workload). Quote data is referenced by orders and holdings but never modified by them — only the trading flow updates price/volume. Separating quotes allows aggressive read caching and independent horizontal scaling.
- **Database**: PostgreSQL with read replicas per region
- **Scaling profile**: Read-heavy (100:1 read/write ratio), horizontally scalable

#### Service 2: Order/Trading Service
- **Owns**: `orderejb`, `holdingejb` tables, and the financial portion of `accountejb` (balance, openBalance)
- **Operations**: `buy()`, `sell()`, `completeOrder()`, `cancelOrder()`, `getOrders()`, `getClosedOrders()`, `getHoldings()`, `getHolding()`
- **Why combined**: The buy/sell operation touches orders, holdings, and account balance in a single ACID transaction. Splitting these into separate services would require a distributed saga for every trade — an unacceptable latency penalty on the hot path. Keeping them together preserves the local transaction boundary.
- **Database**: PostgreSQL with strong consistency (synchronous replication)
- **Scaling profile**: Write-heavy, but partitionable by account/user

#### Service 3: Account/Identity Service
- **Owns**: `accountprofileejb` table, and non-financial account fields (loginCount, logoutCount, lastLogin, creationDate)
- **Operations**: `login()`, `logout()`, `register()`, `getAccountProfileData()`, `updateAccountProfile()`, `getAccountData()` (read-only facade with balance from Trading Service)
- **Why separate**: Authentication and profile management have completely different write patterns from trading. Login/logout updates (counter increments) should not contend with balance updates. Profile data changes rarely but is read on every page.
- **Database**: PostgreSQL
- **Scaling profile**: Low-write, moderate-read, can scale independently for login storms

#### Service 4: Market Data Service
- **Owns**: Market summary computation and real-time price streaming
- **Operations**: `getMarketSummary()`, WebSocket streaming, regional data replication
- **Why separate**: Market summary is a computationally expensive aggregate (full table scan + sort of all quotes). Currently it's a Singleton EJB that caches results for 20 seconds. As a separate service, it can maintain its own materialized view of quote data, compute summaries without impacting the quote database, and independently handle WebSocket connections for thousands of streaming clients.
- **Database**: Read-only materialized view of quote data (updated via events from Quote Service)
- **Scaling profile**: CPU-intensive for computation, connection-heavy for WebSocket clients

#### Service 5: API Gateway
- **Operations**: Request routing, authentication, rate limiting, response aggregation
- **Why needed**: The monolith's `TradeAppServlet`/`TradeServletAction` currently aggregates data from multiple domains (market summary + closed orders alert on every page). The gateway handles this composition to minimize client round-trips.
- **Technology**: Istio ingress gateway + thin BFF (Backend for Frontend) layer

### 2.2 Data Ownership Matrix

| Data Entity | Owner Service | Read By | Consistency Requirement |
|-------------|--------------|---------|------------------------|
| Quote price/volume | Quote Service | Trading, Market Data | Eventual (short TTL) |
| Order records | Trading Service | Account (via API) | Strong |
| Holdings | Trading Service | Account (via API) | Strong |
| Account balance | Trading Service | Account (via API) | Strong |
| Account profile | Account Service | Trading (for auth validation) | Eventual |
| Login/logout counters | Account Service | Reporting | Eventual |
| Market summary | Market Data Service | API Gateway | Eventual (20s refresh) |

---

## 3. The Hot Path: Quote Retrieval & Order Processing

### 3.1 Quote Retrieval Optimization

**Current path**: HTTP request -> Servlet -> TradeAction -> TradeSLSBBean -> EntityManager.find() -> DB query -> response

**Optimized path**:
```
Client -> Istio Ingress -> Quote Service (gRPC or REST)
                           |
                           +-> L1: In-process Caffeine cache (TTL: 1s)
                           |     HIT -> return immediately (<1ms)
                           |
                           +-> L2: Redis cluster (TTL: 5s)
                           |     HIT -> return, populate L1 (<2ms)
                           |
                           +-> L3: PostgreSQL read replica
                                   HIT -> return, populate L1+L2 (<5ms)
```

**Key optimizations**:
1. **Caffeine in-process cache**: Each Quote Service pod maintains a local cache of recently accessed quotes. With 10,000 total quotes and Zipfian access distribution, a cache of 2,000 entries achieves >90% hit rate. TTL of 1 second is acceptable because quote prices change at trade frequency, and clients expect near-real-time, not exact-real-time prices.

2. **Redis shared cache**: Prevents cache stampede when multiple pods simultaneously miss on the same quote. TTL of 5 seconds provides cross-pod deduplication of DB reads.

3. **Cache invalidation via events**: When `updateQuotePriceVolume()` writes a new price, it publishes a Kafka event. Quote Service pods consume this event and invalidate their L1 cache entry. Redis is updated with the new value. This gives sub-second cache freshness for actively traded symbols.

4. **Read replicas per region**: For the 3-region deployment (US-East, EU-West, APAC), each region has a local PostgreSQL read replica. Quote reads are served from the local replica, eliminating cross-region database latency.

**Expected performance**: p50 <1ms, p99 <5ms (vs current ~2ms uncached)

### 3.2 Order Processing Optimization

**Current path (synchronous mode)**:
```
buy(userID, symbol, quantity)
  -> entityManager.find(AccountProfileDataBean, userID)     // PK lookup
  -> profile.getAccount()                                     // lazy load
  -> entityManager.find(QuoteDataBean, symbol)               // PK lookup
  -> createOrder(account, quote, holding, "buy", quantity)   // INSERT + ID gen
  -> account.setBalance(balance - total)                     // UPDATE
  -> completeOrder(orderID, false)                           // UPDATE order status
       -> createHolding(account, quote, quantity, price)     // INSERT
       -> order.setOrderStatus("closed")                     // UPDATE
```

**Optimized path**:
```
Order/Trading Service:
  buy(userID, symbol, quantity)
    -> Local DB: get account+balance (single query, owned table)
    -> gRPC to Quote Service: getQuote(symbol)  [cached, <2ms]
    -> Local DB transaction:
         INSERT order
         UPDATE balance
         INSERT holding (if sync mode)
         UPDATE order status
    -> Publish Kafka event: OrderCompleted{symbol, quantity, price}
    -> Quote Service consumes event: updateQuotePriceVolume()
```

**Key optimizations**:

1. **Decouple quote price update from trade transaction**: In the monolith, `updateQuotePriceVolume()` with `SELECT ... FOR UPDATE` is called synchronously within the buy/sell flow. This creates a serialization bottleneck — all trades on the same symbol are serialized by the database row lock. By moving the price update to an async event consumed by the Quote Service, the trading transaction only needs to lock its own account/order rows, eliminating cross-domain contention.

2. **Quote lookup is a cached read, not a transactional participant**: The trading service needs the current price to calculate the order total. This is a read-only operation that can use a cached (slightly stale) price. The price used for the trade is recorded in the order record. The actual quote price update happens asynchronously. This is consistent with real trading systems where the execution price may differ from the displayed price.

3. **Batch order ID generation**: The current `KeySequenceDirect` with `allocationSize=1000` already pre-allocates 1000 IDs per batch. In the microservice version, use UUID v7 (time-sortable) to eliminate the need for a centralized key table entirely, removing a potential bottleneck.

4. **Optimistic locking on account balance**: Replace the implicit JPA optimistic lock (`optLock` column) with explicit `UPDATE accountejb SET balance = balance - ? WHERE accountid = ? AND balance >= ?` (conditional update). This avoids the read-before-write pattern and reduces the number of DB round-trips from 2 (SELECT + UPDATE) to 1 (conditional UPDATE).

**Expected performance**: p50 <15ms, p99 <50ms for synchronous completion (vs current ~10-50ms, but now without the FOR UPDATE bottleneck on quotes)

### 3.3 Eliminating the OrdersAlertFilter Bottleneck

The current `OrdersAlertFilter` calls `getClosedOrders()` on **every HTTP request**, which executes a query + update loop. This is a significant performance tax.

**Solution**:
- The Trading Service publishes `OrderClosed` events to Kafka
- The BFF/Gateway maintains a per-user in-memory set of pending closed order IDs (via a small Redis sorted set with TTL)
- On page load, the gateway checks Redis for pending alerts — no database query needed
- When the user acknowledges alerts, the gateway removes them from Redis and calls Trading Service to mark as 'completed'

---

## 4. Real-Time Market Data Streaming Architecture

### 4.1 Architecture for <100ms Latency to 3 Regions

The constraint requires quote price changes to reach all 3 regional data centers (US-East, EU-West, APAC) within 100ms. This rules out synchronous replication from a single-region database. The architecture uses Kafka as the event backbone with regional topic mirroring.

```
                        US-East (Primary)
                        ┌──────────────────────┐
Trading Service ──────> │ Kafka Cluster         │
  (OrderCompleted)      │  topic: quote-updates │
                        │                       │
Quote Service ────────> │ Consumes & updates    │
  (price update)        │ quote DB + publishes  │
                        │ to topic: price-stream│
                        └──────┬───────┬────────┘
                               │       │
                    MirrorMaker2│       │MirrorMaker2
                               │       │
              ┌────────────────▼┐    ┌─▼────────────────┐
              │  EU-West Kafka   │    │  APAC Kafka       │
              │  price-stream    │    │  price-stream     │
              │  (replica topic) │    │  (replica topic)  │
              └───────┬──────────┘    └───────┬───────────┘
                      │                       │
              ┌───────▼──────────┐    ┌───────▼───────────┐
              │ Regional Market  │    │ Regional Market   │
              │ Data Service     │    │ Data Service      │
              │ (WebSocket push) │    │ (WebSocket push)  │
              └──────────────────┘    └───────────────────┘
```

### 4.2 Technology Choices and Latency Budget

| Segment | Technology | Expected Latency | Notes |
|---------|-----------|-----------------|-------|
| Trade -> Kafka (US-East) | Kafka producer, acks=1 | 2-5ms | Local datacenter |
| Quote Service processes event | Kafka consumer + DB write | 5-10ms | Batched writes |
| Price change -> price-stream topic | Kafka producer | 2-5ms | Same cluster |
| US-East -> EU-West mirror | Kafka MirrorMaker 2 | 40-60ms | Transatlantic network (~70ms RTT, MM2 adds ~5ms) |
| US-East -> APAC mirror | Kafka MirrorMaker 2 | 60-80ms | Transpacific network (~120ms RTT, MM2 adds ~5ms) |
| Regional Kafka -> Market Data Service | Kafka consumer | 2-5ms | Local datacenter |
| Market Data Service -> WebSocket clients | WebSocket push | 1-2ms | In-region |
| **Total US-East** | | **~12-27ms** | Well within 100ms |
| **Total EU-West** | | **~52-87ms** | Within 100ms budget |
| **Total APAC** | | **~72-107ms** | **Tight** — may exceed 100ms |

### 4.3 APAC Latency Mitigation

The APAC region is at risk of exceeding the 100ms budget. Mitigation strategies:

1. **Co-located Kafka cluster**: Deploy the primary trading Kafka cluster in a US-West region to reduce the transpacific hop by ~20ms
2. **Direct producer replication**: Instead of MirrorMaker2, have the Quote Service produce directly to all 3 regional Kafka clusters (fan-out at the producer). This eliminates the MM2 consumer-producer overhead (~10ms)
3. **Dedicated low-latency network**: Use cloud provider's premium network tier (e.g., AWS Global Accelerator, GCP Premium Tier) for inter-region Kafka traffic
4. **Accept p99 > 100ms for APAC**: If the business can tolerate p95 <100ms with p99 <150ms for APAC, the standard architecture suffices

### 4.4 Kafka Topic Design

```
Topics:
  trade-events          # OrderCompleted, OrderCancelled — partitioned by symbol (compact, 7d retention)
  quote-updates         # Price/volume changes — partitioned by symbol (compact)
  price-stream          # Streaming to regional consumers — partitioned by symbol, 1h retention
  account-events        # Login, registration, profile updates — partitioned by userID
```

**Partition strategy for `quote-updates`**: Partition by symbol hash. With 10,000 quotes and 32 partitions, each partition handles ~312 symbols. This ensures all updates for a given symbol are ordered (important for price consistency) while allowing parallel processing across symbols.

### 4.5 WebSocket Scaling

The current monolith's `MarketSummaryWebSocket` maintains a static `CopyOnWriteArrayList<Session>` of all connected clients — this doesn't scale beyond a single JVM.

**Microservice approach**:
- Each Market Data Service pod handles up to 10,000 WebSocket connections (tuned via OS file descriptor limits and Netty event loops)
- Market Data Service subscribes to regional Kafka `price-stream` topic
- On receiving a price update, broadcasts to all connected WebSocket sessions
- No inter-pod communication needed — each pod independently reads from Kafka and pushes to its own clients
- Horizontal scaling: add pods as WebSocket connection count grows
- Use Istio's session affinity (consistent hashing on client IP) for WebSocket upgrade routing

---

## 5. Inter-Service Communication Design

### 5.1 Communication Pattern Selection

| Call Path | Pattern | Protocol | Justification |
|-----------|---------|----------|---------------|
| Gateway -> Quote Service (getQuote) | Sync | gRPC unary | Hot path, <5ms budget, strongly typed, streaming support for batch quotes |
| Gateway -> Account Service (login) | Sync | REST/JSON | Lower frequency, compatibility with existing JSP-based clients |
| Trading Service -> Quote Service (get price for trade) | Sync | gRPC unary | Hot path, needs immediate response, cached at Quote Service |
| Trading Service -> Quote Service (update price) | Async | Kafka event | Decouples trade transaction from price update, eliminates FOR UPDATE contention |
| Trading Service -> Account Service (validate user exists) | Sync | gRPC unary | Required before trade execution, but cacheable (user existence rarely changes) |
| Quote Service -> Market Data Service (price changes) | Async | Kafka event | Fan-out to all regional instances, no response needed |
| Account Service -> Trading Service (get balance for account page) | Sync | gRPC unary | Needed for account page display, <10ms budget |
| OrdersAlert (closed orders notification) | Async | Kafka event + Redis | Eliminates per-request DB query |

### 5.2 gRPC Service Definitions (Performance-Critical)

```protobuf
service QuoteService {
  rpc GetQuote(QuoteRequest) returns (QuoteResponse);           // Unary, <5ms
  rpc GetQuotes(QuotesRequest) returns (QuotesResponse);        // Batch, <10ms
  rpc StreamQuotes(StreamRequest) returns (stream QuoteUpdate); // Server streaming
}

service TradingService {
  rpc Buy(BuyRequest) returns (OrderResponse);                  // Unary, <50ms
  rpc Sell(SellRequest) returns (OrderResponse);                // Unary, <50ms
  rpc GetHoldings(HoldingsRequest) returns (HoldingsResponse);  // Unary, <15ms
  rpc GetOrders(OrdersRequest) returns (OrdersResponse);        // Unary, <20ms
}
```

### 5.3 Circuit Breaker Configuration (Istio)

```yaml
apiVersion: networking.istio.io/v1beta1
kind: DestinationRule
metadata:
  name: quote-service
spec:
  host: quote-service
  trafficPolicy:
    connectionPool:
      tcp:
        maxConnections: 1000
      http:
        h2UpgradePolicy: UPGRADE  # HTTP/2 for gRPC
        maxRequestsPerConnection: 100
    outlierDetection:
      consecutiveErrors: 3
      interval: 10s
      baseEjectionTime: 30s
      maxEjectionPercent: 50
```

### 5.4 Retry and Timeout Budget

The end-to-end latency budget for the buy operation:

```
Client request (network)         ~20ms
Gateway routing                  ~1ms
Auth token validation            ~2ms  (cached JWT verification)
Trading Service:
  Get account (local DB)         ~3ms
  Get quote (gRPC to Quote Svc)  ~5ms  (with cache hit)
  DB transaction (INSERT+UPDATE) ~10ms
  Kafka produce (trade event)    ~5ms
Response serialization           ~1ms
Client response (network)        ~20ms
─────────────────────────────────
Total                            ~67ms
```

Retry policy: 1 retry with 50ms timeout for quote service calls. No retry for trading service writes (non-idempotent). Total timeout budget: 200ms per request.

---

## 6. Database-per-Service: Performance Implications

### 6.1 Schema Decomposition

**Quote Service Database** (PostgreSQL):
```sql
CREATE TABLE quotes (
    symbol VARCHAR(10) PRIMARY KEY,
    company_name VARCHAR(250),
    volume DOUBLE PRECISION NOT NULL DEFAULT 0,
    price NUMERIC(14,2),
    open_price NUMERIC(14,2),
    low NUMERIC(14,2),
    high NUMERIC(14,2),
    price_change DOUBLE PRECISION NOT NULL DEFAULT 0,
    last_updated TIMESTAMP DEFAULT NOW()
);
-- No optimistic lock needed: single-writer (Quote Service owns all writes)
```

**Trading Service Database** (PostgreSQL):
```sql
CREATE TABLE accounts_financial (
    account_id BIGINT PRIMARY KEY,  -- maps to original accountid
    user_id VARCHAR(250) NOT NULL UNIQUE,
    balance NUMERIC(14,2) NOT NULL,
    open_balance NUMERIC(14,2) NOT NULL,
    version INTEGER NOT NULL DEFAULT 0  -- optimistic lock
);

CREATE TABLE orders (
    order_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),  -- UUID v7 in app
    order_type VARCHAR(10) NOT NULL,
    order_status VARCHAR(20) NOT NULL,
    open_date TIMESTAMP NOT NULL,
    completion_date TIMESTAMP,
    quantity DOUBLE PRECISION NOT NULL,
    price NUMERIC(14,2),
    order_fee NUMERIC(14,2),
    account_id BIGINT NOT NULL REFERENCES accounts_financial(account_id),
    symbol VARCHAR(10) NOT NULL,  -- denormalized from quote
    holding_id UUID
);
CREATE INDEX idx_orders_account ON orders(account_id);
CREATE INDEX idx_orders_status ON orders(order_status);

CREATE TABLE holdings (
    holding_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    purchase_price NUMERIC(14,2),
    quantity DOUBLE PRECISION NOT NULL,
    purchase_date TIMESTAMP,
    account_id BIGINT NOT NULL REFERENCES accounts_financial(account_id),
    symbol VARCHAR(10) NOT NULL  -- denormalized
);
CREATE INDEX idx_holdings_account ON holdings(account_id);
```

**Account Service Database** (PostgreSQL):
```sql
CREATE TABLE account_profiles (
    user_id VARCHAR(250) PRIMARY KEY,
    password_hash VARCHAR(250) NOT NULL,  -- bcrypt, not plaintext
    full_name VARCHAR(250),
    address VARCHAR(250),
    email VARCHAR(250),
    credit_card VARCHAR(250),  -- encrypted at rest
    created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE account_sessions (
    user_id VARCHAR(250) PRIMARY KEY REFERENCES account_profiles(user_id),
    login_count INTEGER NOT NULL DEFAULT 0,
    logout_count INTEGER NOT NULL DEFAULT 0,
    last_login TIMESTAMP
);
```

### 6.2 Handling Cross-Service Data References

**Problem**: The monolith JOINs `holdingejb` -> `accountejb` -> `accountprofileejb` to get holdings by userID. In the microservice architecture, holdings are in the Trading Service DB and profiles are in the Account Service DB.

**Solution**: The Trading Service stores `user_id` directly in `accounts_financial`, `orders`, and `holdings` tables (denormalization). This eliminates the need for cross-service JOINs on the read path. The `user_id` is a stable identifier that doesn't change, so denormalization is safe.

**Problem**: Portfolio page needs to display current quote prices alongside holdings. Holdings are in Trading Service; quotes are in Quote Service.

**Solution**: API composition at the gateway level:
1. Gateway calls Trading Service: `getHoldings(userID)` -> returns holdings with symbol
2. Gateway calls Quote Service: `getQuotes(symbols[])` -> returns current prices (batch call)
3. Gateway merges results and returns to client

This adds one extra network hop vs the monolith's JOIN, but both calls can be parallelized (Gateway makes both calls concurrently). Expected overhead: ~5ms (vs saving the FOR UPDATE contention on the hot path).

### 6.3 CQRS for Market Summary

The Market Summary query (`SELECT * FROM quoteejb ORDER BY change1 DESC` — full table scan) is expensive and currently runs every 20 seconds. In the microservice architecture:

- **Write side**: Quote Service handles all quote updates
- **Read side**: Market Data Service maintains a pre-computed materialized view

```
Quote Service                        Market Data Service
  ┌────────┐     Kafka event          ┌──────────────┐
  │ quotes │ ──> quote-updates ──────>│ sorted_quotes│ (in-memory sorted structure)
  │  table │     {symbol, price,      │              │
  └────────┘      change, volume}     │ Pre-computed:│
                                      │  - TSIA      │
                                      │  - Top 5 gain│
                                      │  - Top 5 loss│
                                      │  - Volume    │
                                      └──────────────┘
```

The Market Data Service maintains a sorted in-memory data structure (e.g., a ConcurrentSkipListMap keyed by change value). On each quote update event:
1. Update the entry in the sorted map — O(log n) per update
2. Recompute TSIA incrementally: `newTSIA = oldTSIA + (newPrice - oldPrice) / numQuotes` — O(1)
3. Top 5 gainers/losers are always available from the map endpoints — O(1)

This eliminates the full table scan entirely. Market summary is always fresh (updated per-event, not on a 20-second schedule).

### 6.4 Read Replica Strategy

| Service | Primary Region | Read Replicas | Replication | Lag Tolerance |
|---------|---------------|---------------|-------------|---------------|
| Quote Service | US-East | EU-West, APAC | Async streaming | <1s (quote reads) |
| Trading Service | US-East (with EU shard) | None per region | Sync within region | 0 (financial data) |
| Account Service | Per-region (GDPR) | None | N/A | N/A |
| Market Data Service | N/A (event-driven) | N/A | Via Kafka | <100ms (streaming) |

---

## 7. Caching Strategy

### 7.1 Cache Layers

```
Layer 0: Client-side   Browser cache / CDN for static assets (JSP images, JS, CSS)
Layer 1: API Gateway   Istio-level response cache for immutable data (company names)
Layer 2: Service-level Caffeine in-process cache per pod
Layer 3: Shared cache  Redis cluster (shared across pods of same service)
Layer 4: Database      PostgreSQL buffer pool / query cache
```

### 7.2 Cache Configuration by Data Type

| Data | Cache Location | TTL | Invalidation | Max Size | Hit Rate Target |
|------|---------------|-----|--------------|----------|----------------|
| Quote (by symbol) | L2 Caffeine + L3 Redis | 1s / 5s | Kafka event on price change | 2000 / 10000 entries | >90% |
| Market Summary | L2 Caffeine (Market Data Svc) | N/A (event-driven) | Recomputed per event | 1 entry | 100% |
| Account Profile | L2 Caffeine (Account Svc) | 60s | On profile update (rare) | 5000 entries | >95% |
| Holdings | No cache | N/A | N/A | N/A | N/A (changes with every trade) |
| JWT token validation | L2 Caffeine (Gateway) | Token expiry | On logout event | 10000 tokens | >99% |

### 7.3 Cache Stampede Prevention

For the Quote Service, a cache miss on a popular symbol could cause hundreds of concurrent requests to hit the database simultaneously (thundering herd). Mitigation:

1. **Caffeine's `LoadingCache`**: Built-in coalescing — only one thread loads a missing entry while others wait
2. **Redis `SETNX`-based lock**: For the Redis layer, use a distributed lock with 100ms TTL. First requester loads from DB and populates Redis; others wait and retry from Redis
3. **Stale-while-revalidate**: Serve the expired cached value while asynchronously refreshing in the background

---

## 8. Kubernetes Resource Sizing & Autoscaling

### 8.1 Pod Resource Allocation

| Service | CPU Request | CPU Limit | Memory Request | Memory Limit | Min Replicas | Max Replicas |
|---------|-----------|----------|---------------|-------------|-------------|-------------|
| Quote Service | 500m | 1000m | 512Mi | 1Gi | 3 | 20 |
| Trading Service | 1000m | 2000m | 1Gi | 2Gi | 3 | 10 |
| Account Service | 250m | 500m | 256Mi | 512Mi | 2 | 6 |
| Market Data Service | 500m | 1000m | 1Gi | 2Gi | 2 per region | 10 per region |
| API Gateway (BFF) | 500m | 1000m | 512Mi | 1Gi | 3 | 15 |

**Rationale**:
- Quote Service: Low CPU per request (cache lookups), but needs many replicas for connection handling. Memory for Caffeine cache (2000 entries * ~500 bytes = ~1MB, negligible).
- Trading Service: Higher CPU (DB transaction processing, gRPC serialization). Higher memory for connection pools and transaction state. Fewer replicas needed because writes are the bottleneck, not CPU.
- Market Data Service: Higher memory for in-memory sorted quote data structure (10,000 quotes * ~200 bytes = ~2MB data + overhead) and WebSocket connection buffers (~10KB per connection, 10,000 connections = ~100MB).

### 8.2 Horizontal Pod Autoscaler Configuration

```yaml
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: quote-service-hpa
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: quote-service
  minReplicas: 3
  maxReplicas: 20
  metrics:
  - type: Resource
    resource:
      name: cpu
      target:
        type: Utilization
        averageUtilization: 60
  - type: Pods
    pods:
      metric:
        name: http_requests_per_second
      target:
        type: AverageValue
        averageValue: "1000"
  behavior:
    scaleUp:
      stabilizationWindowSeconds: 30
      policies:
      - type: Pods
        value: 2
        periodSeconds: 60
    scaleDown:
      stabilizationWindowSeconds: 300
      policies:
      - type: Pods
        value: 1
        periodSeconds: 120
```

**Scaling triggers**:
- Quote Service: Scale on request rate (>1000 RPS per pod) or CPU >60%
- Trading Service: Scale on queue depth (Kafka consumer lag >1000) or CPU >70%
- Market Data Service: Scale on WebSocket connection count (>8000 per pod)
- Account Service: Scale on CPU >60% (login storms during market open)

### 8.3 JVM Tuning for Containers

```
# Common JVM flags for all services
-XX:+UseContainerSupport
-XX:MaxRAMPercentage=75.0
-XX:InitialRAMPercentage=50.0
-XX:+UseG1GC
-XX:MaxGCPauseMillis=50
-XX:+UseStringDeduplication

# Trading Service (larger heap for transaction state)
-XX:MaxRAMPercentage=75.0
-Xss256k  # Smaller thread stacks, more threads

# Market Data Service (large off-heap for Netty WebSocket buffers)
-XX:MaxDirectMemorySize=512m
-Dio.netty.allocator.type=pooled
```

### 8.4 Connection Pool Sizing

| Service | DB Pool Size | Formula | Notes |
|---------|-------------|---------|-------|
| Quote Service | 20 per pod | `(2 * CPU cores) + 1` | Read-only, fast queries |
| Trading Service | 30 per pod | `(2 * CPU cores) + effective_spindle_count` | Writes need more connections for lock waits |
| Account Service | 10 per pod | Minimal writes, fast queries | Most requests served from cache |

---

## 9. GDPR Data Residency: Performance Impact

### 9.1 Regional Data Routing

EU user data must reside in EU data centers. This affects the Account Service and Trading Service (which hold PII and financial data).

**Architecture**:
- Account Service is deployed per-region with region-specific databases
- User registration includes a `data_region` attribute (US, EU, APAC) stored in a global routing table
- API Gateway inspects `data_region` from the JWT token and routes requests to the correct regional service instance
- Istio `VirtualService` rules perform header-based routing

```yaml
apiVersion: networking.istio.io/v1beta1
kind: VirtualService
metadata:
  name: account-service-routing
spec:
  hosts:
  - account-service
  http:
  - match:
    - headers:
        x-data-region:
          exact: "EU"
    route:
    - destination:
        host: account-service-eu
  - match:
    - headers:
        x-data-region:
          exact: "APAC"
    route:
    - destination:
        host: account-service-apac
  - route:
    - destination:
        host: account-service-us
```

### 9.2 Performance Impact of Regional Routing

- **Same-region requests**: No latency impact. EU users hitting the EU gateway are routed to EU Account Service.
- **Cross-region requests**: An EU user accessing the platform via a US endpoint incurs an additional 70ms round-trip to the EU Account Service. Mitigation: use GeoDNS to route users to their nearest gateway, and cache non-PII data (like login status) in JWT tokens to minimize cross-region calls.
- **Trading Service**: EU users' trades must be processed by the EU Trading Service instance to keep financial data in the EU. The Quote Service (non-PII) can be shared globally.

### 9.3 Right to Erasure Implementation

For GDPR Article 17 compliance, a user erasure request must propagate across all services:

1. Account Service receives erasure request -> publishes `UserErasureRequested` event to Kafka
2. Trading Service consumes event -> anonymizes orders (replace userID with hash), deletes holdings, zeroes balance
3. Market Data Service: no user data stored
4. Quote Service: no user data stored
5. Kafka topics: user-specific events are deleted via topic compaction with tombstone records
6. Account Service confirms erasure completion after all services acknowledge

**Performance impact**: Erasure is a batch operation, not on the hot path. Expected latency: <30 seconds for complete propagation.

---

## 10. Legacy COBOL Settlement Integration

### 10.1 Adapter Architecture

The COBOL-based settlement system communicates via fixed-width file exchange on a batch schedule. An adapter service bridges this:

```
Trading Service                    Settlement Adapter             COBOL System
┌──────────────┐    Kafka event    ┌─────────────────┐  Fixed-   ┌────────────┐
│ OrderCompleted│ ──────────────>  │ Batch Aggregator │  width   │ End-of-day │
│ events       │                  │                   │  file    │ settlement │
└──────────────┘                  │ - Accumulates     │ ──────>  │            │
                                  │   orders by EOD   │          │            │
                                  │ - Generates fixed │  Response│            │
                                  │   width file      │  file    │            │
                                  │ - Parses response │ <──────  │            │
                                  └─────────┬─────────┘          └────────────┘
                                            │ Settlement
                                            │ Confirmed events
                                            ▼
                                  Trading Service (reconciliation)
```

### 10.2 Performance Considerations

- The adapter is NOT on the hot path — it's a batch process
- Kafka consumer with manual offset commit ensures no orders are lost between batches
- File generation runs at configurable intervals (default: end of trading day)
- Adapter pod resource: 250m CPU, 512Mi memory (minimal, batch workload)
- Health check: monitors last successful file exchange timestamp

---

## 11. Migration Sequencing (Strangler Fig)

### 11.1 Phase Sequencing

The migration order is driven by two factors: (a) minimize risk to the trading hot path, and (b) establish the event infrastructure early.

**Phase 0: Foundation (Weeks 1-4)**
- Deploy Kafka cluster and Istio service mesh
- Set up OpenTelemetry collector for distributed tracing
- Deploy API Gateway/BFF as a thin proxy in front of the monolith
- All traffic flows: Client -> Gateway -> Monolith (no behavior change)
- **Performance validation**: Measure baseline latency with the proxy layer

**Phase 1: Extract Quote Service (Weeks 5-10)**
- Lowest risk: Quote data is read-heavy, no cross-domain transactions
- Deploy Quote Service with its own PostgreSQL database
- Implement CDC (Change Data Capture) from monolith's `quoteejb` table to populate Quote Service DB
- Gateway routes `getQuote()` and `getAllQuotes()` to new service; all other traffic to monolith
- Monolith continues to write quotes; Quote Service is read-only initially
- **Performance validation**: Compare quote retrieval latency (should improve with caching layer)
- **Rollback**: Gateway routes back to monolith for quote reads

**Phase 2: Extract Market Data Service (Weeks 11-14)**
- Depends on Phase 1 (needs quote events from Quote Service)
- Deploy Market Data Service with WebSocket support
- Market summary computation moves from MarketSummarySingleton to Market Data Service
- Connect regional Kafka mirroring
- **Performance validation**: Measure streaming latency to all 3 regions

**Phase 3: Extract Account Service (Weeks 15-20)**
- Separate authentication/profile from the monolith
- Deploy Account Service with its own database
- Implement JWT-based authentication to replace session-based auth
- Gateway handles login/register via Account Service; trading still on monolith
- GDPR regional routing enabled at this phase
- **Performance validation**: Login latency, JWT verification overhead

**Phase 4: Extract Trading Service (Weeks 21-30)**
- Highest risk: core business logic with ACID transaction requirements
- Deploy Trading Service with financial account data, orders, and holdings
- Migrate buy/sell operations from monolith to Trading Service
- Implement async price update flow (trade event -> Quote Service)
- Deploy Settlement Adapter for COBOL integration
- Run shadow mode: both monolith and microservice process trades, compare results
- **Performance validation**: End-to-end trade latency, throughput under load, consistency validation

**Phase 5: Decommission Monolith (Weeks 31-36)**
- Gradual traffic shift from monolith to microservices (10% -> 50% -> 100%)
- Remove CDC feeds from monolith database
- Shut down monolith
- **Performance validation**: Full load test at production scale

### 11.2 Data Migration Strategy

During the transition, the monolith and microservices coexist. Data consistency is maintained via:

1. **Phase 1-2**: CDC from monolith DB -> Quote Service DB (read-only replica). Monolith is source of truth for quotes.
2. **Phase 3**: Dual-write for account data: registration writes to both monolith DB and Account Service DB. Account Service becomes source of truth after validation period.
3. **Phase 4**: Most complex — order/holding data must be migrated. Strategy:
   - Bulk migration of historical orders/holdings during a maintenance window (read-only mode, not downtime)
   - New orders written to Trading Service only
   - Old orders served from monolith until fully migrated
   - Gateway routes based on order creation timestamp

---

## 12. Performance Testing Strategy

### 12.1 Test Levels

**Level 1: Component Benchmarks (per service)**
- Use the existing JMeter test plan (`daytrader7.jmx`) as a baseline, adapted per service
- Quote Service: 10,000 concurrent getQuote requests, measure p50/p95/p99 latency
- Trading Service: 1,000 concurrent buy/sell operations, measure throughput and consistency
- Market Data Service: 5,000 concurrent WebSocket connections, measure push latency

**Level 2: Integration Load Test (full system)**
- Replicate the DayTrader scenario mix: 20% home, 40% quote, 12% portfolio, 8% buy/sell, etc.
- Use 15,000 simulated users (MAX_USERS default) with 10,000 quotes (MAX_QUOTES default)
- Target throughput: 10,000 operations/second sustained for 1 hour
- Measure: end-to-end latency per operation type, error rate, Kafka consumer lag

**Level 3: Regional Streaming Test**
- Deploy to 3 cloud regions
- Generate 1,000 trades/second from US-East
- Measure time from trade completion to WebSocket push in each region
- Validate <100ms p95 for US-East and EU-West, document APAC latency

**Level 4: Chaos Engineering**
- Kill Quote Service pods during trading load — verify circuit breaker activates and stale cache is served
- Partition Kafka cluster — verify Trading Service continues processing (local DB transactions) and events are replayed on reconnect
- Kill a regional Market Data Service — verify WebSocket clients reconnect to another pod

### 12.2 Performance Acceptance Criteria

| Operation | p50 Latency | p95 Latency | p99 Latency | Throughput |
|-----------|-----------|-----------|-----------|-----------|
| getQuote | <2ms | <5ms | <10ms | 50,000 RPS |
| buy/sell | <20ms | <50ms | <100ms | 5,000 TPS |
| getMarketSummary | <1ms | <2ms | <5ms | 20,000 RPS |
| getHoldings | <10ms | <20ms | <50ms | 10,000 RPS |
| login | <20ms | <50ms | <100ms | 2,000 RPS |
| WebSocket quote push (in-region) | <30ms | <60ms | <100ms | N/A |
| WebSocket quote push (cross-region) | <80ms | <100ms | <150ms | N/A |

### 12.3 Observability Stack

```
OpenTelemetry Collector
  ├── Traces -> Jaeger/Tempo (distributed trace visualization)
  ├── Metrics -> Prometheus -> Grafana dashboards
  │     - Request latency histograms per service
  │     - Kafka consumer lag per partition
  │     - Cache hit ratios (Caffeine + Redis)
  │     - DB connection pool utilization
  │     - WebSocket connection count per pod
  │     - JVM GC pause times
  └── Logs -> Loki (structured JSON logs with trace IDs)
```

**Key Grafana dashboards**:
1. "Trading Hot Path" — end-to-end latency from gateway to trade completion, broken down by segment
2. "Quote Cache Effectiveness" — hit rates at L1 (Caffeine), L2 (Redis), L3 (DB)
3. "Regional Streaming Latency" — time from price update to WebSocket delivery per region
4. "Kafka Health" — producer/consumer rates, lag, partition distribution

---

## 13. Risk Mitigation

### 13.1 Performance Risks

| Risk | Likelihood | Impact | Mitigation |
|------|-----------|--------|-----------|
| Cross-service call latency accumulates on portfolio page | HIGH | MEDIUM | Parallel calls from gateway; aggressive caching of quote data |
| Kafka consumer lag during traffic spikes causes stale market data | MEDIUM | HIGH | Auto-scale consumer pods; increase partition count; monitor lag with alerts at >500ms |
| Database connection pool exhaustion under load | MEDIUM | HIGH | Connection pool monitoring; circuit breaker on DB calls; async processing for non-critical writes |
| APAC streaming latency exceeds 100ms budget | HIGH | MEDIUM | Direct producer replication; premium network tier; adjust SLA if needed |
| Cache invalidation storm when market opens (all quotes update rapidly) | MEDIUM | MEDIUM | Rate-limit cache invalidation; batch updates; stale-while-revalidate |
| Distributed tracing overhead impacts latency | LOW | LOW | Sample at 10% for traces; always propagate trace context; 100% for errors |
| GC pauses in Trading Service cause transaction timeouts | LOW | HIGH | G1GC with 50ms target; monitor GC logs; right-size heap |

### 13.2 Data Consistency Risks

| Risk | Mitigation |
|------|-----------|
| Trade executes with stale quote price | Record execution price in order; reconcile with actual price post-trade; alert on large discrepancies |
| Account balance inconsistency during migration | Shadow mode: run both monolith and microservice, compare balance after each trade |
| Lost Kafka events during broker failure | Kafka replication factor=3, min.insync.replicas=2; idempotent producers |
| Duplicate order processing on Kafka rebalance | Idempotent order processing (check order status before completing); exactly-once semantics with Kafka transactions |

### 13.3 Capacity Planning

For production deployment supporting 15,000 concurrent users:

| Component | Instance Count | Total Resources |
|-----------|---------------|----------------|
| Quote Service | 6 pods (3 per region) | 6 CPU, 6Gi RAM |
| Trading Service | 4 pods | 8 CPU, 8Gi RAM |
| Account Service | 4 pods (2 per region) | 2 CPU, 2Gi RAM |
| Market Data Service | 6 pods (2 per region) | 6 CPU, 12Gi RAM |
| API Gateway | 4 pods | 4 CPU, 4Gi RAM |
| Kafka | 3 brokers per region | 12 CPU, 48Gi RAM |
| Redis | 3-node cluster | 3 CPU, 12Gi RAM |
| PostgreSQL | 3 instances (primary+replicas) | 8 CPU, 32Gi RAM |
| **Total** | | **~49 CPU, ~124Gi RAM** |

This represents approximately 5-6x the resource footprint of the monolith (current: 500m CPU, 2Gi RAM single instance). The increase is justified by:
- Independent scaling capability (scale quote service without scaling trading)
- Fault isolation (quote service failure doesn't affect trading)
- Regional deployment for latency requirements
- Kafka and Redis infrastructure for real-time streaming

The per-transaction cost decreases as throughput scales horizontally, whereas the monolith would require vertical scaling with diminishing returns.
