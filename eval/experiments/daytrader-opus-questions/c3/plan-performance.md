# Plan

## DayTrader 7 Monolith-to-Microservices Migration: Performance & Scalability Perspective

---

## 1. Executive Summary

This plan addresses the decomposition of DayTrader 7 from a performance-critical standpoint. The monolith currently operates with a single Derby/DB2 database, JPA entity manager, JMS queues/topics, and WebSocket-based market data streaming — all within a single JVM. Decomposition introduces network hops, serialization overhead, and distributed data access patterns that must be carefully managed to meet the <100ms regional latency budget for quote updates, sustain high-throughput order processing, and maintain the existing market summary caching semantics.

The plan identifies two **hot paths** that dominate performance characteristics:
1. **Quote retrieval and market data streaming** — read-heavy, latency-sensitive, fan-out to 3 regions
2. **Order processing (buy/sell)** — write-heavy, transactional, requires consistency guarantees across account balance, holdings, orders, and quote price updates

---

## 2. Current Performance-Critical Code Path Analysis

### 2.1 Hot Path: Quote Retrieval

**Current implementation** (`TradeSLSBBean.getQuote`):
```java
return entityManager.find(QuoteDataBean.class, symbol);  // Single PK lookup
```
- Simple primary key lookup on `QUOTEEJB` table (PK: `SYMBOL VARCHAR(250)`)
- JPA L2 shared cache is **disabled** (`<shared-cache-mode>NONE</shared-cache-mode>` in persistence.xml)
- Every `getQuote()` call hits the database — no application-level caching in EJB3 mode
- Quote data: symbol, companyName, volume, price, open, low, high, change (8 fields, ~200 bytes)

**Current implementation** (`TradeSLSBBean.updateQuotePriceVolume`):
```java
TypedQuery<QuoteDataBean> q = entityManager.createNamedQuery("quoteejb.quoteForUpdate", QuoteDataBean.class);
// Uses: SELECT * FROM quoteejb q WHERE q.symbol=? FOR UPDATE
```
- Uses `SELECT ... FOR UPDATE` — row-level lock during price update
- Called on every buy/sell to update price and volume
- Publishes price change to JMS topic (`TradeStreamerTopic`) via `publishQuotePriceChange()`

**Market Summary** (`MarketSummarySingleton`):
- Singleton EJB with `@Schedule(second = "*/20")` — refreshes every 20 seconds
- Fetches ALL quotes ordered by change, computes TSIA index, top 5 gainers/losers
- `@Lock(LockType.READ)` for reads, `@Lock(LockType.WRITE)` for updates — read-write lock pattern
- In non-EJB3 mode: `TradeAction.getMarketSummary()` uses time-based caching with `synchronized` block

### 2.2 Hot Path: Order Processing (Buy/Sell)

**Buy flow** (`TradeSLSBBean.buy`):
1. `entityManager.find(AccountProfileDataBean.class, userID)` — PK lookup
2. `profile.getAccount()` — lazy-loaded `@OneToOne` fetch
3. `entityManager.find(QuoteDataBean.class, symbol)` — PK lookup
4. `createOrder()` — `entityManager.persist(order)` with `@TableGenerator` ID allocation (batch size 1000)
5. Debit account balance: `account.setBalance(balance.subtract(total))`
6. If SYNCH mode: `completeOrder()` inline — creates holding, closes order
7. If ASYNCH mode: `entityManager.flush()` + JMS message to `TradeBrokerQueue`

**Key observation**: A single buy operation involves 3 entity lookups, 1 persist, 1 balance update, and potentially a JMS publish — all within a single CMT `REQUIRED` transaction. This is the tightest coupling in the codebase.

**Sell flow** (`TradeSLSBBean.sell`): Similar but also involves `entityManager.find(HoldingDataBean.class, holdingID)` and `entityManager.remove(holding)` on completion.

### 2.3 Async Order Completion Pipeline

```
TradeAction.buy() → TradeSLSBBean.buy() → queueOrder()
    ↓ JMS Queue (TradeBrokerQueue)
DTBroker3MDB.onMessage() → TradeSLSBBean.completeOrder()
    ↓ JMS Topic (TradeStreamerTopic, for price changes)
DTStreamer3MDB.onMessage() → CDI Event → MarketSummaryWebSocket → WebSocket sessions
```

This pipeline is the backbone of the streaming architecture. The `DTStreamer3MDB` filters messages (only ~5% of symbols are sent to WebSocket clients based on `percentSentToWebsocket`).

### 2.4 Database Schema Performance Characteristics

| Table | PK | Key Indexes | Access Pattern |
|-------|-----|-------------|----------------|
| `QUOTEEJB` | `SYMBOL` (varchar) | None additional | Read-heavy (getQuote), write on trades |
| `ACCOUNTEJB` | `ACCOUNTID` (int, generated) | `ACCOUNT_USERID` on `PROFILE_USERID` | Read on every operation via profile join |
| `ACCOUNTPROFILEEJB` | `USERID` (varchar) | None additional | PK lookup on every authenticated operation |
| `ORDEREJB` | `ORDERID` (int, generated) | `ORDER_ACCOUNTID`, `ORDER_HOLDINGID`, `CLOSED_ORDERS` composite | High write volume, queries for closed orders |
| `HOLDINGEJB` | `HOLDINGID` (int, generated) | `HOLDING_ACCOUNTID` | Created on buy, deleted on sell |
| `KEYGENEJB` | `KEYNAME` | None | Hot contention point for ID generation |

**Critical performance concern**: `KEYGENEJB` is a contention bottleneck — the `@TableGenerator` with `allocationSize=1000` mitigates this, but under high concurrency the table-based ID generation can still serialize writes.

---

## 3. Service Decomposition — Performance-Optimized Boundaries

### 3.1 Proposed Services

| Service | Entities Owned | Primary Access Pattern | Scaling Profile |
|---------|---------------|----------------------|-----------------|
| **Quote Service** | `QUOTEEJB` | Read-heavy, low-latency, fan-out streaming | Horizontal: many read replicas, cache-fronted |
| **Order Service** | `ORDEREJB`, `KEYGENEJB` (order keys) | Write-heavy, transactional, async completion | Horizontal: partitioned by symbol or account range |
| **Account Service** | `ACCOUNTEJB`, `ACCOUNTPROFILEEJB`, `KEYGENEJB` (account keys) | Read-moderate, write on login/register/balance | Moderate: session-affinity possible |
| **Portfolio Service** | `HOLDINGEJB`, `KEYGENEJB` (holding keys) | Read on portfolio view, write on buy/sell completion | Moderate: correlated with order throughput |
| **Market Summary Service** | No owned tables (aggregates from Quote Service) | Compute-heavy, periodic refresh, read-many | Low: singleton-like with cache, replicated for reads |

### 3.2 Rationale for Boundary Choices (Performance-Driven)

**Why separate Quote Service?**
- `getQuote()` is the highest-frequency operation (called on every page load, every trade)
- Quote data is small, cache-friendly, and has a natural cache key (symbol)
- Separating quotes allows aggressive caching without invalidation complexity from account/order writes
- Stream publishing (`publishQuotePriceChange`) naturally belongs here — eliminates cross-service JMS dependency

**Why separate Order from Account?**
- Order creation is the write-hot-path; account balance updates are a side effect
- Separation allows Order Service to scale independently under load spikes
- Account balance update can be done via async event (eventual consistency acceptable for display, strict consistency for order validation)

**Why separate Portfolio from Account?**
- `getHoldings()` involves a query with join through account to profile — in the monolith this is `criteriaBuilder.equal(holdings.get("account").get("profile").get("userID"), ...)`
- Portfolio is read-heavy (portfolio view page) but write-correlated with order completion
- Separation allows portfolio reads to be served from a read-optimized store without contending with account balance writes

---

## 4. Inter-Service Communication Strategy

### 4.1 Communication Pattern Decision Matrix

| Interaction | Current (Monolith) | Proposed Pattern | Justification |
|-------------|-------------------|-----------------|---------------|
| `getQuote(symbol)` | JPA PK lookup | **gRPC unary** (service-to-service) / **Redis cache** (API gateway) | Sub-millisecond requirement; gRPC binary protocol ~10x less overhead than REST JSON |
| `buy(userID, symbol, quantity)` | Single JPA transaction | **Choreography-based saga** via Kafka events | Cannot maintain distributed XA transaction; eventual consistency with compensation |
| `updateQuotePriceVolume()` | JPA update + JMS topic publish | **Kafka topic** (`quote-price-changes`) | Natural event; replaces JMS `TradeStreamerTopic`; enables multi-region replication |
| `getMarketSummary()` | Singleton EJB with scheduled refresh | **Dedicated service** polling Quote Service + in-memory aggregation | Decouples compute from data ownership |
| `completeOrder()` | JMS Queue → MDB | **Kafka consumer group** | Replaces `TradeBrokerQueue`; partitioned by orderID for ordering guarantees |
| `getHoldings(userID)` | JPA criteria query | **gRPC unary** (Portfolio Service) | Read path; moderate frequency |
| `getAccountData(userID)` | JPA PK lookup | **gRPC unary** (Account Service) | Read path; cacheable |
| `login/logout` | JPA update (loginCount, lastLogin) | **gRPC unary** (Account Service) | Low frequency relative to trades |

### 4.2 Synchronous vs. Asynchronous Decision Framework

**Use synchronous (gRPC) when:**
- The caller blocks on the response to render a page or return an API result
- Latency budget is tight (<10ms service-to-service within a region)
- The data is read-only in context of the call

**Use asynchronous (Kafka events) when:**
- The operation has side effects across service boundaries (balance update after trade)
- Fan-out is required (price change → market summary, WebSocket clients, settlement adapter)
- Failure in the downstream should not fail the upstream (order placed → portfolio update can retry)

### 4.3 The Buy/Sell Saga — Detailed Performance Analysis

Current monolith buy in a single transaction:
```
[1] Find profile → [2] Get account → [3] Find quote → [4] Create order → [5] Debit balance → [6] Complete order → [7] Update quote price
```

Proposed saga (performance-optimized):

```
Client → API Gateway → Order Service
  [1] Order Service: validate request, call Quote Service (gRPC, ~2ms) to get current price
  [2] Order Service: call Account Service (gRPC, ~2ms) to validate sufficient balance
  [3] Order Service: persist order as "open" in local DB (~3ms)
  [4] Order Service: publish OrderCreated event to Kafka (~1ms async)

Account Service (consumer):
  [5] Debit/credit balance, publish BalanceUpdated event (~5ms)

Portfolio Service (consumer):
  [6] Create/remove holding, publish HoldingUpdated event (~5ms)

Quote Service (consumer):
  [7] Update price/volume, publish QuotePriceChanged event (~3ms)
  [8] Stream to regional Kafka topics for WebSocket fan-out
```

**Latency analysis:**
- Synchronous path (steps 1-3): ~7ms (2 gRPC calls + 1 DB write) — this is the user-facing latency
- Asynchronous path (steps 4-8): ~50ms end-to-end via Kafka — invisible to user, achieves eventual consistency
- **Improvement**: User sees order confirmation in ~7ms vs. monolith's full transactional path

**Consistency trade-off**: The monolith debits balance atomically with order creation. In the microservices version, a "reservation" pattern is used — Account Service reserves funds on the gRPC call (step 2), and the reservation is confirmed or released based on saga outcome. This maintains financial correctness while allowing async completion.

---

## 5. Real-Time Market Data Streaming Architecture

### 5.1 Current State

```
TradeSLSBBean.updateQuotePriceVolume()
  → publishQuotePriceChange() → JMS Topic (TradeStreamerTopic)
    → DTStreamer3MDB.onMessage() → CDI Event
      → MarketSummaryWebSocket.onJMSMessage() → WebSocket sessions
```

- Single JVM, single region
- WebSocket endpoint at `/marketsummary` with `CopyOnWriteArrayList<Session>`
- Scheduled broadcast every 2 seconds (`SCHEDULER_PERIOD`)
- Only 5% of symbols forwarded to WebSocket (`percentSentToWebsocket`)

### 5.2 Target Architecture for <100ms Multi-Region Streaming

```
                    ┌──────────────────────────────────────────────────────┐
                    │              Quote Service (US-East)                  │
                    │  updateQuotePriceVolume() → Kafka Producer           │
                    │  Topic: quote-price-changes (partitioned by symbol)  │
                    └──────────────┬───────────────────────────────────────┘
                                   │
              ┌────────────────────┼────────────────────┐
              ▼                    ▼                     ▼
    ┌─────────────────┐  ┌─────────────────┐  ┌─────────────────┐
    │ Kafka MirrorMaker│  │    Kafka Cluster │  │ Kafka MirrorMaker│
    │   US-East        │  │    US-East       │  │   APAC           │
    │   (local)        │  │    → EU-West     │  │                  │
    └────────┬────────┘  └────────┬────────┘  └────────┬────────┘
             ▼                    ▼                     ▼
    ┌─────────────────┐  ┌─────────────────┐  ┌─────────────────┐
    │ Streaming Gateway│  │ Streaming Gateway│  │ Streaming Gateway│
    │ US-East          │  │ EU-West          │  │ APAC             │
    │ (WebSocket/gRPC) │  │ (WebSocket/gRPC) │  │ (WebSocket/gRPC) │
    └─────────────────┘  └─────────────────┘  └─────────────────┘
```

### 5.3 Technology Choices and Latency Budget Breakdown

**Total budget: <100ms from price change to client within a region**

| Segment | Technology | Target Latency | Notes |
|---------|-----------|---------------|-------|
| Quote Service → Kafka | Kafka producer (acks=1, linger.ms=0) | 2-5ms | Local cluster, async send with callback |
| Kafka → Regional mirror | Kafka MirrorMaker 2 / Cluster Linking | 30-60ms | Inter-region network (US-East → EU-West ~70ms RTT, US-East → APAC ~150ms RTT) |
| Regional Kafka → Streaming Gateway | Kafka consumer (fetch.min.bytes=1) | 1-5ms | Local consumption, minimal batching |
| Streaming Gateway → WebSocket client | WebSocket push | 1-3ms | Within-region to client |
| **Total (same region)** | | **4-13ms** | Well within budget |
| **Total (cross-region, EU-West)** | | **34-73ms** | Within budget |
| **Total (cross-region, APAC)** | | **~80-120ms** | **Risk: may exceed 100ms** |

**APAC mitigation strategies:**
1. Deploy Quote Service write replicas in each region — quotes are updated from the closest region
2. Use Kafka geo-replication with compressed topics to minimize cross-region payload
3. Consider Confluent Cluster Linking (lower latency than MirrorMaker) or direct gRPC streaming from regional Quote Service replicas
4. For APAC: Place a Kafka cluster in APAC and run a regional Quote Service instance that applies price changes locally via CRDT-style merge (last-writer-wins by timestamp is safe for quote prices)

### 5.4 Kafka Topic Design

```
Topic: quote-price-changes
  Partitions: 100 (aligned with "top 100 quotes" for market summary)
  Partition key: symbol
  Retention: 1 hour (streaming data, not audit log)
  Replication factor: 3 (within region)

Topic: order-events
  Partitions: 50
  Partition key: orderID
  Retention: 7 days
  Replication factor: 3

Topic: account-events
  Partitions: 20
  Partition key: userID
  Retention: 7 days
  Replication factor: 3
```

**Why Kafka over gRPC streaming for inter-service quote distribution?**
- Kafka provides durable, replayable event log — if a streaming gateway crashes, it resumes from offset
- Kafka's consumer group semantics enable multiple gateway instances per region
- MirrorMaker handles cross-region replication natively
- gRPC streaming would require custom reconnection logic and lacks built-in fan-out

**Why WebSocket (not gRPC) for client-facing streaming?**
- Browser clients cannot use gRPC natively (would require gRPC-Web proxy, adding latency)
- Existing DayTrader frontend uses WebSocket (`/marketsummary` endpoint)
- WebSocket has lower per-message overhead than HTTP/2 for high-frequency small messages

### 5.5 Streaming Gateway Pod Design

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: streaming-gateway
spec:
  replicas: 3  # per region
  template:
    spec:
      containers:
      - name: streaming-gateway
        resources:
          requests:
            memory: "512Mi"
            cpu: "500m"
          limits:
            memory: "1Gi"
            cpu: "1000m"
        env:
        - name: KAFKA_BOOTSTRAP_SERVERS
          value: "kafka-regional:9092"
        - name: MAX_WEBSOCKET_SESSIONS
          value: "10000"  # per pod
        readinessProbe:
          httpGet:
            path: /health/ready
            port: 8080
          initialDelaySeconds: 5
        livenessProbe:
          httpGet:
            path: /health/live
            port: 8080
```

Each gateway pod handles up to 10,000 WebSocket connections. With 3 pods per region, the system supports 30,000 concurrent streaming clients per region.

---

## 6. Database Per Service Strategy

### 6.1 Database Ownership and Technology Selection

| Service | Database | Technology | Rationale |
|---------|----------|-----------|-----------|
| Quote Service | `quote_db` | PostgreSQL + Redis (read-through cache) | Read-heavy; Redis provides sub-ms reads, PostgreSQL for durability |
| Order Service | `order_db` | PostgreSQL | Write-heavy, transactional, needs ACID for order state machine |
| Account Service | `account_db` | PostgreSQL | Moderate load; ACID for balance updates |
| Portfolio Service | `portfolio_db` | PostgreSQL | Moderate load; could use read replicas for portfolio views |
| Market Summary Service | None (stateless) | In-memory (Redis) | Computed from Quote Service data; cached in Redis |

### 6.2 Distributed Query Impact Analysis

**Current monolith queries that cross service boundaries:**

1. **Buy operation**: `find(AccountProfileDataBean, userID)` → `profile.getAccount()` → `find(QuoteDataBean, symbol)` — crosses Account and Quote boundaries
   - **Migration**: Two gRPC calls (~4ms total) replace single JPA transaction
   - **Mitigation**: Quote data is cached in Order Service (symbol → price, TTL 1s)

2. **getClosedOrders**: `WHERE orderStatus = 'closed' AND account.profile.userID = :userID` — joins Order → Account → Profile
   - **Migration**: Order Service stores `userID` denormalized in order record (eliminates join)
   - **Schema change**: Add `USER_ID VARCHAR(250)` column to `ORDEREJB`, populate from account at order creation time

3. **getHoldings**: `WHERE account.profile.userID = :userID` — joins Holding → Account → Profile
   - **Migration**: Portfolio Service stores `userID` denormalized in holding record
   - **Schema change**: Add `USER_ID VARCHAR(250)` column to `HOLDINGEJB`

4. **Market Summary**: `SELECT * FROM quoteejb ORDER BY change1` — full table scan with sort
   - **Migration**: Market Summary Service queries Quote Service via gRPC `GetAllQuotes` streaming RPC, or consumes `quote-price-changes` Kafka topic to maintain in-memory sorted structure
   - **Recommendation**: Maintain an in-memory sorted set (e.g., Redis ZSET keyed by change value) updated by consuming quote change events. This eliminates the expensive full-table-scan query entirely.

### 6.3 CQRS for Portfolio Views

The portfolio view is the most complex cross-domain query in DayTrader — it requires holdings, current quote prices, and account balance. In the monolith, this is assembled via JPA relationship traversal.

**CQRS approach:**
```
                    Write Side                          Read Side
                    ─────────                           ─────────
Order completed →   Portfolio Service                   Portfolio Read Model
                    (HOLDINGEJB write)                  (Materialized view:
                         │                               holding + latest price
                         ▼                               + gain/loss)
                    HoldingUpdated event →                    ▲
                                                             │
                    Quote price changed →               Kafka Streams /
                    (from Quote Service)                KTable join
```

The Portfolio Read Model is a denormalized view that joins holdings with latest quote prices, pre-computed for fast retrieval. This avoids the N+1 query pattern of fetching each holding's quote price individually.

**Implementation**: Kafka Streams application that joins `holding-events` with `quote-price-changes` topics using a KTable-KTable foreign-key join on `symbol`. The result is materialized to a Redis hash: `portfolio:{userID}` → `{holdingID: {symbol, quantity, purchasePrice, currentPrice, gain}}`.

### 6.4 Quote Service Caching Strategy

Quote data is the highest-read-frequency entity. Current monolith has JPA L2 cache **disabled**.

**Multi-layer caching:**

| Layer | Technology | TTL | Scope | Invalidation |
|-------|-----------|-----|-------|-------------|
| L1: In-process | Caffeine (JVM local) | 500ms | Per pod | Time-based expiry |
| L2: Distributed | Redis Cluster | 5s | Per region | Write-through on `updateQuotePriceVolume` |
| L3: Database | PostgreSQL with connection pool | N/A | Source of truth | N/A |

**Cache hit rate estimation:**
- 10,000 symbols (MAX_QUOTES), ~200 bytes each = ~2MB total quote data
- Fits entirely in Redis; fits entirely in JVM heap
- With 500ms L1 TTL: under 1000 req/s per pod, >99% hit rate (each symbol accessed multiple times within 500ms during benchmark)
- Effective latency: L1 hit = <0.1ms, L2 hit (Redis) = ~0.5ms, L3 miss (PostgreSQL) = ~2ms

**Cache invalidation on price update:**
```
Quote Service: updateQuotePriceVolume(symbol, changeFactor, sharesTraded)
  1. UPDATE PostgreSQL (source of truth)
  2. PUT Redis (write-through, same region)
  3. Publish QuotePriceChanged to Kafka (cross-region invalidation)
  4. Regional Quote Service instances consume event and update their local Redis
```

---

## 7. Independent Scaling Strategy

### 7.1 Horizontal Pod Autoscaler (HPA) Configuration

| Service | Scaling Metric | Min Replicas | Max Replicas | Target | Scale-Up Trigger |
|---------|---------------|-------------|-------------|--------|-----------------|
| Quote Service | CPU utilization + custom: requests/sec | 3 | 20 | 60% CPU / 5000 rps | Sustained >70% CPU for 30s |
| Order Service | CPU utilization + Kafka consumer lag | 3 | 15 | 60% CPU / lag < 1000 | Consumer lag > 5000 for 60s |
| Account Service | CPU utilization | 2 | 8 | 70% CPU | Sustained >80% CPU for 60s |
| Portfolio Service | CPU utilization | 2 | 8 | 70% CPU | Sustained >80% CPU for 60s |
| Market Summary Service | CPU utilization | 2 | 4 | 60% CPU | N/A (rarely scales) |
| Streaming Gateway | WebSocket connections / memory | 3 | 12 | 8000 connections/pod | >9000 connections/pod |

### 7.2 Pod Resource Sizing

Based on DayTrader benchmark characteristics (15,000 users, 10,000 quotes):

```yaml
# Quote Service — CPU-light, memory for cache
resources:
  requests: { cpu: "250m", memory: "512Mi" }
  limits:   { cpu: "1000m", memory: "1Gi" }

# Order Service — CPU for transaction processing
resources:
  requests: { cpu: "500m", memory: "512Mi" }
  limits:   { cpu: "2000m", memory: "1Gi" }

# Account Service — moderate
resources:
  requests: { cpu: "250m", memory: "256Mi" }
  limits:   { cpu: "1000m", memory: "512Mi" }

# Portfolio Service — moderate, memory for CQRS materialized view
resources:
  requests: { cpu: "250m", memory: "512Mi" }
  limits:   { cpu: "1000m", memory: "1Gi" }

# Streaming Gateway — memory-bound (WebSocket sessions)
resources:
  requests: { cpu: "500m", memory: "512Mi" }
  limits:   { cpu: "1000m", memory: "2Gi" }
```

### 7.3 Scaling Limits and Bottleneck Analysis

| Bottleneck | Component | Limit | Mitigation |
|-----------|-----------|-------|-----------|
| Database connections | All services | PostgreSQL default 100 connections; with 20 pods = 2000 connections | PgBouncer connection pooler (transaction-mode pooling), max 50 connections per service database |
| Kafka partition count | Order events topic | 50 partitions = max 50 consumer instances | Sufficient for projected load; increase partitions if order throughput exceeds 50,000/s |
| `KEYGENEJB` contention | Order/Account/Portfolio | Table-based ID generation serializes under high write load | **Replace with Snowflake IDs** (service-local, no DB contention) or UUID. This is a critical migration step. |
| `SELECT ... FOR UPDATE` on quotes | Quote Service | Row lock contention under high trade volume | Replace with optimistic locking (`@Version` column) or CAS-style update; acceptable for quote prices where last-writer-wins |
| WebSocket session memory | Streaming Gateway | ~50KB per session × 10,000 = 500MB per pod | Enforce max sessions per pod; scale horizontally |

---

## 8. Istio Service Mesh Performance Configuration

### 8.1 Circuit Breaker Configuration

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
        h2UpgradePolicy: UPGRADE  # Force HTTP/2 for gRPC
        maxRequestsPerConnection: 100
    outlierDetection:
      consecutive5xxErrors: 3
      interval: 10s
      baseEjectionTime: 30s
      maxEjectionPercent: 30
    loadBalancer:
      simple: LEAST_REQUEST  # Better for latency-sensitive services than ROUND_ROBIN
```

**Order Service circuit breaker** — more conservative (financial transactions):
```yaml
outlierDetection:
  consecutive5xxErrors: 2
  interval: 5s
  baseEjectionTime: 60s
  maxEjectionPercent: 20
```

### 8.2 Retry and Timeout Configuration

```yaml
apiVersion: networking.istio.io/v1beta1
kind: VirtualService
metadata:
  name: quote-service
spec:
  hosts:
  - quote-service
  http:
  - route:
    - destination:
        host: quote-service
    timeout: 500ms  # Quote lookups should be <10ms; 500ms is a generous ceiling
    retries:
      attempts: 2
      perTryTimeout: 200ms
      retryOn: 5xx,reset,connect-failure
```

**Order Service** — no automatic retries (non-idempotent writes):
```yaml
timeout: 5s
retries:
  attempts: 0  # Do NOT retry buy/sell operations
```

### 8.3 Distributed Tracing (OpenTelemetry)

```yaml
# Sidecar injection for all DayTrader services
apiVersion: v1
kind: Namespace
metadata:
  name: daytrader
  labels:
    istio-injection: enabled
```

Key trace spans to instrument:
1. `quote-service/getQuote` — with cache hit/miss attribute
2. `order-service/buy` — with saga step identifiers
3. `order-service/completeOrder` — Kafka consumer processing time
4. `streaming-gateway/broadcast` — WebSocket fan-out latency
5. `account-service/reserveBalance` — balance reservation for saga

Trace sampling rate: 1% in production (high throughput), 100% in staging.

---

## 9. COBOL Settlement System Adapter — Performance Considerations

### 9.1 Adapter Architecture

```
Order Service → Kafka topic: completed-orders
  → Settlement Adapter Service (Kafka consumer)
    → Accumulate orders in-memory (time window: until EOD batch)
    → At batch trigger: serialize to fixed-width file
    → Transfer file to COBOL system (SFTP/MQ)
    → Receive settlement response file
    → Parse and publish settlement-confirmed events
```

### 9.2 Performance Impact

- **Zero impact on hot path**: Settlement is fully asynchronous, end-of-day batch
- **Adapter Service sizing**: Minimal resources (1-2 pods, 256Mi memory, 250m CPU)
- **File generation performance**: 100,000 orders × ~200 bytes/record = ~20MB file — trivial
- **Risk**: If COBOL system returns errors, compensating transactions must flow back through Order Service. This is a cold path and does not affect trading latency.

---

## 10. GDPR Data Residency — Performance Impact

### 10.1 EU Data Residency Requirement

Account Service and Order Service must deploy EU-specific instances backed by EU-hosted databases for EU users.

**Routing approach**: Istio `VirtualService` with header-based routing:
```yaml
http:
- match:
  - headers:
      x-user-region:
        exact: "EU"
  route:
  - destination:
      host: account-service-eu
      port: 8080
- route:
  - destination:
      host: account-service-default
```

### 10.2 Performance Implications

- **Additional hop for region detection**: API Gateway inspects user token for region attribute — adds ~1ms
- **Cross-region queries eliminated**: EU user data is only in EU database — no cross-region DB queries
- **Right to erasure**: Requires coordinated deletion across Account, Order, and Portfolio services in EU. Use a `UserDeletionRequested` Kafka event consumed by all services. Performance impact: cold path, can take minutes.

**Quote Service is region-agnostic** — quote data is not PII, can be replicated globally without GDPR constraints. This is critical: it means the hottest read path has no data residency overhead.

---

## 11. Zero-Downtime Migration Sequencing (Strangler Fig)

### Phase 1: Extract Quote Service (Weeks 1-4)

**Why first**: Highest read volume, simplest entity (no relationships), enables caching immediately.

1. Create Quote Service with its own PostgreSQL + Redis
2. Replicate `QUOTEEJB` data from monolith DB to Quote Service DB (CDC via Debezium)
3. Deploy Quote Service alongside monolith
4. Route `getQuote()` and `getAllQuotes()` to new service via API Gateway
5. Keep `updateQuotePriceVolume()` in monolith initially (writes still go to monolith)
6. **Performance validation**:
   - Benchmark `getQuote` latency: target p99 < 5ms (vs. monolith baseline)
   - Verify Redis cache hit rate > 95%
   - Load test with JMeter (existing `jmeter_files` in repo)

### Phase 2: Extract Market Data Streaming (Weeks 5-8)

1. Deploy Kafka cluster (3 regions)
2. Replace JMS `TradeStreamerTopic` with Kafka `quote-price-changes`
3. Deploy Streaming Gateway (replaces `MarketSummaryWebSocket`)
4. Deploy Market Summary Service (replaces `MarketSummarySingleton`)
5. Route `updateQuotePriceVolume` writes to Quote Service
6. **Performance validation**:
   - Measure end-to-end streaming latency per region
   - Target: <100ms p99 for US-East and EU-West, <120ms p95 for APAC
   - Verify Kafka consumer lag stays < 100 messages under peak load

### Phase 3: Extract Account Service (Weeks 9-12)

1. Create Account Service with own PostgreSQL
2. Migrate `ACCOUNTEJB` + `ACCOUNTPROFILEEJB` via CDC
3. Implement `login`, `logout`, `register`, `getAccountData`, `updateAccountProfile`
4. **Performance validation**:
   - Login latency p99 < 20ms
   - Benchmark account-to-quote cross-service call during buy flow

### Phase 4: Extract Order Service (Weeks 13-18)

1. Create Order Service with own PostgreSQL
2. Implement saga-based buy/sell (most complex migration step)
3. Replace JMS `TradeBrokerQueue` with Kafka `order-events`
4. Replace `DTBroker3MDB` with Kafka consumer in Order Service
5. **Replace `KEYGENEJB` table-based ID generation with Snowflake IDs**
6. **Performance validation**:
   - Buy/sell user-facing latency p99 < 50ms (synchronous portion)
   - Order completion (saga) p99 < 200ms
   - Throughput: sustain 5,000 orders/second
   - Verify no lost orders under failure injection (chaos testing)

### Phase 5: Extract Portfolio Service (Weeks 19-22)

1. Create Portfolio Service with own PostgreSQL
2. Implement CQRS read model (Kafka Streams)
3. Denormalize `USER_ID` into holdings table
4. **Performance validation**:
   - Portfolio view latency p99 < 30ms
   - CQRS read model staleness < 2 seconds

### Phase 6: Decommission Monolith (Weeks 23-26)

1. Remove monolith from routing
2. Tear down legacy database (after full data verification)
3. Remove Liberty server configuration
4. **Final performance validation**: Full benchmark suite against decomposed system

---

## 12. Performance Testing Strategy

### 12.1 Baseline Metrics (Capture Before Migration)

Using existing JMeter scripts (`jmeter_files/` in repo):
- `getQuote` p50/p95/p99 latency and throughput
- `buy` + `sell` p50/p95/p99 latency and throughput
- `getMarketSummary` p50/p95/p99 latency
- `getHoldings` p50/p95/p99 latency
- `login` p50/p95/p99 latency
- Database connection pool utilization
- JMS queue depth (TradeBrokerQueue)
- WebSocket message delivery latency

### 12.2 Post-Migration Performance Gates

| Metric | Baseline (Monolith) | Target (Microservices) | Regression Threshold |
|--------|--------------------|-----------------------|---------------------|
| `getQuote` p99 | ~5ms (JPA + DB) | <3ms (Redis cache hit) | Must improve or match |
| `buy` user-facing p99 | ~20ms (single txn) | <50ms (saga sync path) | Up to 2.5x acceptable due to network hops |
| `getMarketSummary` p99 | ~10ms (singleton cache) | <15ms (Redis) | Up to 1.5x acceptable |
| Quote streaming latency (same region) | ~50ms (WebSocket) | <15ms (Kafka + WS) | Must improve |
| Quote streaming latency (cross-region) | N/A (single region) | <100ms (EU-West), <120ms (APAC) | New SLA |
| Order throughput | ~2000 orders/s | >5000 orders/s | Must improve (independent scaling benefit) |
| System availability | 99.9% | 99.95% | Must improve (fault isolation benefit) |

### 12.3 Performance Test Types

1. **Smoke test** (per PR/deploy): 100 virtual users, 5 minutes, verify no regressions >20%
2. **Load test** (weekly): 5,000 concurrent users, 30 minutes, measure all latency percentiles
3. **Stress test** (per phase completion): Ramp to 20,000 users, find breaking point
4. **Soak test** (per phase completion): 5,000 users, 4 hours, monitor for memory leaks and connection pool exhaustion
5. **Chaos test** (per phase completion): Inject pod failures, network partitions, Kafka broker failures — verify circuit breakers activate, no data loss, recovery time < 30s
6. **Cross-region latency test**: Dedicated test measuring quote streaming end-to-end latency from US-East origin to EU-West and APAC consumers

### 12.4 Observability Stack

```
OpenTelemetry Collector → Jaeger (traces) + Prometheus (metrics) + Grafana (dashboards)
```

Key dashboards:
- **Service Latency**: p50/p95/p99 per service per endpoint, with comparison to baseline
- **Kafka Health**: Consumer lag, partition throughput, replication lag
- **Cache Performance**: Redis hit rate, Caffeine hit rate, eviction rate
- **Saga Completion**: Success rate, compensation rate, mean completion time
- **Regional Streaming**: Per-region end-to-end latency heatmap
- **Resource Utilization**: CPU/memory per service, HPA scaling events

---

## 13. Risk Mitigation

### 13.1 Performance Risks

| Risk | Probability | Impact | Mitigation |
|------|------------|--------|-----------|
| Inter-service latency exceeds budget due to serialization overhead | Medium | High | Use gRPC (protobuf) not REST (JSON); binary encoding is 3-10x smaller |
| APAC streaming latency exceeds 100ms | High | Medium | Deploy regional Quote Service + Kafka in APAC; accept 120ms p95 SLA for APAC or negotiate SLA |
| Kafka consumer lag spikes during peak trading | Medium | High | Over-provision partitions; auto-scale consumers; set consumer `max.poll.records` to control batch size |
| Database connection exhaustion with many service instances | Medium | High | PgBouncer per database; connection limits per service in pool config |
| Saga compensations cause inconsistent account balances | Low | Critical | Implement idempotent operations; use outbox pattern for reliable event publishing; automated reconciliation job |
| `KEYGENEJB` table contention during migration (both monolith and services writing) | High | Medium | Migrate to Snowflake IDs early (Phase 4, step 5); partition ID ranges during coexistence period |
| JPA L2 cache miss storm after Quote Service cutover | Medium | Low | Pre-warm Redis cache before routing traffic; use CDC to populate cache from monolith DB before cutover |

### 13.2 Rollback Strategy

Each phase has a rollback trigger and mechanism:
- **Trigger**: p99 latency exceeds 3x baseline OR error rate exceeds 1% for >5 minutes
- **Mechanism**: API Gateway routing switch — redirect traffic back to monolith for the affected service
- **Requirement**: Monolith remains operational and receiving CDC updates throughout migration
- **Data consistency**: During rollback, any writes to the new service since cutover must be replayed to monolith (via event sourcing from Kafka)

---

## 14. Summary of Key Performance Decisions

1. **gRPC over REST** for all synchronous inter-service communication (protobuf encoding, HTTP/2 multiplexing, ~50% less latency than JSON/REST)
2. **Kafka over JMS** for all asynchronous messaging (replaces `TradeBrokerQueue` and `TradeStreamerTopic`; enables multi-region replication, consumer groups, exactly-once semantics)
3. **Redis + Caffeine** multi-layer caching for Quote Service (eliminates per-request DB access for reads)
4. **Snowflake IDs** to replace `KEYGENEJB` table-based generation (eliminates write contention bottleneck)
5. **CQRS for Portfolio** read model using Kafka Streams (eliminates expensive cross-domain joins)
6. **Denormalize `userID`** into Order and Holding tables (eliminates join through Account → Profile for queries)
7. **Saga with balance reservation** for buy/sell (maintains financial correctness without distributed XA transactions; user-facing latency <50ms)
8. **Optimistic locking** for quote price updates (replaces `SELECT ... FOR UPDATE` row-level locks; reduces contention under high trade volume)
9. **Regional Kafka clusters** with MirrorMaker/Cluster Linking for <100ms streaming SLA
10. **PgBouncer** connection pooling per database to handle scaling beyond 100 database connections
