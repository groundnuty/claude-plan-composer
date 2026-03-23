# Plan

## DayTrader 7 Monolith-to-Microservices Migration — Performance Hotspot Analysis & Comprehensive Migration Plan

---

## 1. Performance-Critical Path Analysis

### 1.1 Hotspot Inventory

The following six performance hotspots were identified from the DayTrader 7 EJB and web tiers:

| # | Hotspot | Current Location | Concern |
|---|---------|-----------------|---------|
| H1 | `TradeSLSBBean.buy()/sell()` | `daytrader-ee7-ejb` | Single CMT transaction spanning Account debit + Order create + Quote update + JMS queue |
| H2 | `MarketSummarySingleton` | `daytrader-ee7-ejb` | `@Schedule` every 20s, full-table scan of ALL quotes with ORDER BY, computes TSIA |
| H3 | `TradeSLSBBean.updateQuotePriceVolume()` | `daytrader-ee7-ejb` | `SELECT FOR UPDATE` + JMS publish in `REQUIRES_NEW` |
| H4 | `TradeSLSBBean.getClosedOrders()` | `daytrader-ee7-ejb` | CriteriaQuery with 3-level navigation `account.profile.userID` |
| H5 | `OrdersAlertFilter` | `daytrader-ee7-web` | Creates new `TradeAction` per HTTP request, calls `getClosedOrders()` |
| H6 | `MarketSummaryWebSocket` | `daytrader-ee7-web` | Broadcasts to all sessions via `CopyOnWriteArrayList`, synchronized per-session send |

---

## 2. Target Service Decomposition

### 2.1 Proposed Microservices

| Service | Owns | Database |
|---------|------|----------|
| **Account Service** | `AccountDataBean`, `AccountProfileDataBean` | account-db (Postgres) |
| **Portfolio Service** | `HoldingDataBean` | portfolio-db (Postgres) |
| **Quote Service** | `QuoteDataBean` | quote-db (Postgres + Redis cache) |
| **Order Service** | `OrderDataBean` | order-db (Postgres) |
| **Market Summary Service** | Materialized summary (read model) | summary-db (Redis) |
| **Gateway / BFF** | API routing, WebSocket fan-out | — |

### 2.2 Data Ownership Boundaries

```
┌──────────────┐    ┌──────────────┐    ┌──────────────┐
│ Account Svc  │    │ Quote Svc    │    │ Order Svc    │
│ account-db   │    │ quote-db     │    │ order-db     │
│  - account   │    │  - quote     │    │  - order     │
│  - profile   │    │              │    │              │
└──────┬───────┘    └──────┬───────┘    └──────┬───────┘
       │                   │                   │
       │         ┌─────────┴─────────┐         │
       └─────────┤ Portfolio Svc     ├─────────┘
                 │ portfolio-db      │
                 │  - holding        │
                 └───────────────────┘
```

---

## 3. Hotspot-by-Hotspot Latency Impact Analysis

### 3.1 H1: `buy()/sell()` — Cross-Service Saga

**Current (Monolith):**
```
[Single JTA Transaction ~5-15ms]
  em.find(AccountProfile)     ~1ms
  em.find(Quote)              ~1ms
  account.setBalance(debit)   ~1ms
  em.persist(Order)           ~1ms
  em.flush()                  ~2ms
  queueOrder(JMS)             ~2ms
─────────────────────────────────
Total: ~8-15ms (single DB, single JVM)
```

**After Decomposition (Choreography Saga):**
```
[Step 1] Order Service: Create order (PENDING)          ~3ms (local DB write)
[Step 2] Account Service: Reserve funds (via event)     ~8ms (network + DB write)
[Step 3] Quote Service: Update price/volume (via event) ~8ms (network + DB write)
[Step 4] Order Service: Confirm order (OPEN)            ~3ms (local DB write)
─────────────────────────────────────────────────────────
Total: ~22-35ms (sequential saga)
  - Network hops: 3 inter-service calls (~2-5ms each within cluster)
  - No single ACID transaction; eventual consistency via Saga
```

**Latency Budget:**

| Step | Component | Budget | Notes |
|------|-----------|--------|-------|
| Order creation | Order Service (local) | 5ms | gRPC from Gateway |
| Fund reservation | Account Service | 10ms | Async event or sync call |
| Quote update | Quote Service | 10ms | Async event (fire-and-forget OK) |
| Order confirmation | Order Service (local) | 5ms | Saga completion |
| **End-to-end** | **Client-visible** | **30ms p99** | Orchestrator pattern preferred |

**Recommendation:** Use an **Orchestrator Saga** (Order Service as coordinator) rather than choreography. This gives deterministic timeout handling and simpler compensation logic. The order creation can return to the client immediately (optimistic), with saga completing asynchronously. Client sees ~5ms response time; saga completes in ~30ms.

**Compensation flows:**
- Account debit fails → Cancel order, no quote update needed
- Quote update fails → Non-critical, order can still complete (quote update is best-effort)
- Partial failure → Order moves to `CANCELLED` state, account credit issued

### 3.2 H2: `MarketSummarySingleton` Full-Table Scan

**Current (Monolith):**
```
@Schedule(second="*/20")
  SELECT q FROM QuoteDataBean q ORDER BY q.change1 DESC  → full table scan
  Iterate ALL quotes → sum prices, compute TSIA
  Cache result in singleton (READ lock for getters, WRITE lock for refresh)
  Total: ~50-200ms depending on quote count (default: 400 quotes)
```

**After Decomposition:**
The Quote Service owns all quote data. Market Summary Service must either:

**Option A: Query Quote Service API (Bad)**
```
Market Summary Service → GET /quotes?orderBy=change&limit=ALL → Quote Service
  Network: ~5ms
  Quote Service DB query: ~50-200ms
  Transfer payload (all quotes): ~10-50ms (400 quotes × ~200 bytes)
  Compute TSIA: ~1ms
  Total: ~70-260ms every 20 seconds
```
This creates a hot dependency and couples scaling.

**Option B: CQRS with Event-Driven Materialized View (Recommended)**
```
Quote Service publishes QuotePriceChanged events → Kafka topic
Market Summary Service consumes events, maintains:
  - Running TSIA sum (incremental update, not full scan)
  - Top/bottom gainers (sorted set in Redis)
  - Pre-computed MarketSummary JSON

Refresh latency: ~0ms (always current, event-driven)
Query latency: ~1-2ms (read from Redis)
Event propagation lag: ~5-20ms (Kafka consumer lag)
```

**Latency Budget:**

| Component | Budget | Notes |
|-----------|--------|-------|
| Event propagation (Kafka) | 20ms | Quote change → Summary update |
| Summary read (Redis) | 2ms | Pre-computed, cached |
| **End-to-end staleness** | **<25ms** | vs. current 20s staleness |

**Key insight:** The decomposed version is actually **better** than the monolith. The current 20-second `@Schedule` means data is up to 20s stale. An event-driven approach updates within milliseconds of each trade.

### 3.3 H3: `updateQuotePriceVolume()` — SELECT FOR UPDATE Across Boundaries

**Current (Monolith):**
```
@TransactionAttribute(REQUIRES_NEW)
  Named query "quoteejb.quoteForUpdate" → SELECT ... FOR UPDATE  ~2ms
  quote.setPrice(newPrice)                                       ~1ms
  quote.setVolume(newVolume)                                     ~1ms
  em.merge(quote)                                                ~2ms
  publishQuotePriceChange(TopicConnectionFactory)                ~3ms
─────────────────────────────────────────────────────────
Total: ~9ms, holds row lock for full duration
```

**After Decomposition:**
`SELECT FOR UPDATE` cannot span service boundaries. The Quote Service must own this exclusively.

**Replacement Strategy: Optimistic Concurrency + Idempotent Updates**
```
Quote Service API: PUT /quotes/{symbol}/price
  - Read current version (optimistic lock via @Version column)
  - Apply price/volume delta
  - Write with version check (retry on conflict)
  - Publish QuotePriceChanged event to Kafka

  Latency: ~5-8ms (single service, local DB)
  Conflict rate: Low (each symbol updated independently)
```

**For high-contention symbols (e.g., heavily traded stocks):**
- Use Redis atomic operations: `INCRBYFLOAT` for volume, compare-and-swap for price
- Batch price updates in 100ms windows to reduce DB write amplification
- Event publish is async (Kafka producer, batched)

**Latency Budget:**

| Step | Budget | Notes |
|------|--------|-------|
| API call (from Order Service) | 3ms | gRPC, in-cluster |
| Optimistic lock read + write | 4ms | Local Postgres |
| Kafka event publish | 2ms | Async, batched |
| **Total** | **9ms** | Comparable to monolith |

**Cross-region quote streaming (constraint: <100ms):**
```
Quote Service (primary, US-East)
  → Kafka MirrorMaker 2 / Confluent Replicator
    → EU-West Kafka cluster (~40-60ms transatlantic)
    → APAC Kafka cluster (~70-90ms transpacific)
  → Regional Quote Service replicas consume local Kafka
  → WebSocket push to regional clients: ~2-5ms

  Total: US-East: <10ms, EU-West: <70ms, APAC: <95ms ✓
```

### 3.4 H4: `getClosedOrders()` — Cross-Entity Navigation

**Current (Monolith):**
```
CriteriaQuery: SELECT o FROM OrderDataBean o
  WHERE o.account.profile.userID = :userID
  AND o.orderStatus = 'closed'

  JPA navigation: Order → Account → Profile → userID
  Implicit JOINs: 3 tables in single query
  Latency: ~3-8ms
```

**After Decomposition:**
Orders, Accounts, and Profiles live in different services/databases. The 3-level JOIN is impossible.

**Replacement Strategy: Denormalize userID into Order**
```
OrderDataBean adds: String userID (denormalized, set at order creation)

Order Service query becomes:
  SELECT o FROM Order o WHERE o.userID = :userID AND o.status = 'closed'

  Single table, indexed on (userID, status)
  Latency: ~2-4ms (simpler query, no joins)
```

**Data consistency:** `userID` is immutable for an order — set once at creation, never changes. No sync concern.

**Latency Budget:**

| Step | Budget | Notes |
|------|--------|-------|
| Gateway → Order Service | 3ms | gRPC |
| DB query (denormalized) | 3ms | Single table, indexed |
| **Total** | **6ms** | Better than monolith's 3-table join |

### 3.5 H5: `OrdersAlertFilter` — Per-Request Overhead

**Current (Monolith):**
```
Every request to /app:
  new TradeAction()          → EJB lookup ~1ms
  getClosedOrders(userID)    → DB query ~3-8ms
  Store in request attribute

  Overhead per request: ~4-9ms
  At 1000 req/s: 1000 DB queries/s just for alerts
```

**After Decomposition:**
This becomes a cross-service call on every request — unacceptable.

**Replacement Strategy: Push-Based Alerts**
```
Option A: Server-Sent Events (SSE) / WebSocket
  - Order Service publishes OrderClosed event → Kafka
  - Gateway/BFF consumes, pushes to connected client via WebSocket
  - Zero per-request overhead for HTTP requests

Option B: Client-Side Polling with Cache
  - Gateway caches closed orders per user in Redis (TTL: 30s)
  - Filter reads from Redis: ~1ms
  - Order Service pushes updates to Redis on order close

Option C: Edge-Side Include
  - Envoy/Istio sidecar caches alert data
  - Refreshed via background subscription
```

**Recommendation:** Option B (Redis cache) for simplicity during migration. Migrate to Option A (WebSocket push) post-migration.

**Latency Budget:**

| Approach | Per-Request Cost | Notes |
|----------|-----------------|-------|
| Current (monolith) | 4-9ms | DB query every request |
| Redis cache (Option B) | 1ms | Read-through cache |
| WebSocket push (Option A) | 0ms | No per-request cost |

### 3.6 H6: `MarketSummaryWebSocket` — Broadcast Scaling

**Current (Monolith):**
```
CopyOnWriteArrayList<Session> — all sessions on single JVM
Synchronized per-session send
JMS CDI observer triggers broadcast
At 1000 connected clients: sequential send ~1000 × 0.5ms = 500ms
```

**After Decomposition:**
WebSocket connections distribute across multiple Gateway pods.

**Replacement Strategy: Pub/Sub Fan-Out**
```
Quote Service → Kafka "quote-updates" topic
  → Each Gateway pod subscribes (consumer group per pod)
  → Gateway pod broadcasts to its local WebSocket sessions

Scaling: N gateway pods, each handles ~200 sessions
  Per-pod broadcast: 200 × 0.1ms = 20ms (non-blocking async)
  Total system capacity: N × 200 concurrent WebSocket clients
```

**For 3 regional data centers:**
```
US-East Gateway pods ← US-East Kafka replica
EU-West Gateway pods ← EU-West Kafka replica
APAC Gateway pods    ← APAC Kafka replica

Regional latency: <5ms (local Kafka → local Gateway → local client)
Cross-region replication: handled by Kafka MirrorMaker (background)
```

---

## 4. Messaging Infrastructure: Replacing JMS

### 4.1 Current JMS Topology

| JMS Destination | Type | Producer | Consumer | Purpose |
|----------------|------|----------|----------|---------|
| `jms/TradeBrokerQueue` | Queue | `buy()/sell()` | `TradeBrokerMDB` | Async order completion |
| `jms/TradeStreamerTopic` | Topic | `updateQuotePriceVolume()` | `MarketSummaryWebSocket` | Real-time quote updates |

### 4.2 Kafka Replacement

| Kafka Topic | Partitioning | Producer | Consumer(s) | Retention |
|------------|--------------|----------|-------------|-----------|
| `orders.pending` | By `orderID` | Order Service | Order Processor (saga orchestrator) | 7 days |
| `orders.events` | By `accountID` | Order Service | Account Service, Portfolio Service | 30 days |
| `quotes.price-changes` | By `symbol` | Quote Service | Market Summary Service, Gateway (WebSocket) | 24 hours |
| `accounts.events` | By `accountID` | Account Service | Order Service (saga), GDPR erasure handler | 30 days |
| `settlement.batch` | Single partition | Order Service | COBOL Settlement Adapter | 24 hours |

**Partitioning strategy for `quotes.price-changes`:**
- 400 symbols across 12 partitions (default)
- Keyed by symbol → ensures ordering per symbol
- Enables parallel consumption across Gateway pods

### 4.3 Latency Comparison

| Path | Monolith (JMS) | Microservices (Kafka) | Delta |
|------|---------------|----------------------|-------|
| Order queue | ~2ms | ~5ms (Kafka produce + consume) | +3ms |
| Quote topic broadcast | ~3ms | ~8ms (Kafka + consumer lag) | +5ms |
| End-to-end buy | ~15ms | ~30ms (saga) | +15ms |
| Market summary freshness | 20,000ms (schedule) | ~25ms (event-driven) | -19,975ms |

---

## 5. Data Strategy

### 5.1 Database-Per-Service Split

**Migration sequence (database first, code second):**

1. **Phase 1:** Create schema views in monolith DB that mirror future service boundaries
2. **Phase 2:** Set up Change Data Capture (Debezium) on monolith tables
3. **Phase 3:** Create service-specific databases, replicate via CDC
4. **Phase 4:** Switch service reads to new DB (dual-write period)
5. **Phase 5:** Cut over writes, decommission monolith tables

### 5.2 GDPR Data Residency

```
EU User Account Data:
  Account Service → EU-West Postgres (primary for EU users)
  Order Service   → EU-West Postgres (EU user orders)

  Routing: Account Service inspects user region at creation
  Istio: DestinationRule routes EU userIDs to EU-West pods

Right to Erasure:
  1. GDPR Erasure Service receives deletion request
  2. Publishes "user.erasure.requested" event (accountID)
  3. Each service with user data:
     - Account Service: delete account + profile
     - Order Service: anonymize orders (retain for regulatory, hash PII)
     - Portfolio Service: delete holdings
     - Market Summary: no PII stored
     - Quote Service: no PII stored
  4. Each service publishes "user.erasure.completed" confirmation
  5. GDPR Erasure Service aggregates confirmations, logs audit trail
```

### 5.3 Denormalization Requirements

| Field | Source Service | Denormalized Into | Sync Mechanism |
|-------|---------------|-------------------|----------------|
| `userID` | Account Service | Order Service (`OrderDataBean.userID`) | Set at creation (immutable) |
| `symbol`, `companyName` | Quote Service | Portfolio Service (holding display) | Event-driven update |
| `accountBalance` | Account Service | Gateway (UI cache) | Event-driven, Redis |

---

## 6. COBOL Settlement Adapter

### 6.1 Architecture

```
Order Service
  → Kafka "settlement.batch" topic
    → Settlement Adapter Service
      → Transforms orders to fixed-width format
      → Writes to shared NFS/SFTP mount
      → COBOL system picks up file at EOD batch window

COBOL response file (settlement confirmations)
  → Settlement Adapter reads from NFS/SFTP
  → Publishes "settlement.confirmed" events
  → Order Service updates order status to SETTLED
```

### 6.2 File Format Bridge

```
Settlement Adapter responsibilities:
  - JSON/Protobuf → Fixed-width field mapping
  - Character encoding (EBCDIC ↔ UTF-8)
  - Batch window scheduling (configurable cron)
  - Idempotent file generation (sequence numbers)
  - Reconciliation reporting (missing settlements)
```

---

## 7. Kubernetes & Istio Deployment Architecture

### 7.1 Service Mesh Configuration

```yaml
# Per-service Istio configuration pattern
apiVersion: networking.istio.io/v1beta1
kind: DestinationRule
metadata:
  name: quote-service
spec:
  host: quote-service
  trafficPolicy:
    connectionPool:
      http:
        h2UpgradePolicy: UPGRADE  # gRPC
        maxRequestsPerConnection: 100
    circuitBreaker:
      consecutive5xxErrors: 5
      interval: 30s
      baseEjectionTime: 60s
    outlierDetection:
      consecutiveGatewayErrors: 3
      interval: 10s
```

### 7.2 Health Checks & Observability

| Service | Liveness | Readiness | Startup Probe |
|---------|----------|-----------|---------------|
| Account Service | `/health/live` (DB ping) | `/health/ready` (DB + cache) | 30s grace |
| Quote Service | `/health/live` | `/health/ready` (DB + Redis + Kafka producer) | 30s grace |
| Order Service | `/health/live` | `/health/ready` (DB + Kafka + saga state) | 45s grace |
| Market Summary | `/health/live` | `/health/ready` (Redis + Kafka consumer lag < 1000) | 60s grace |

**Distributed Tracing (OpenTelemetry):**
- All services instrumented with OpenTelemetry Java agent
- Trace context propagation via W3C `traceparent` header
- Istio sidecar adds mesh-level spans automatically
- Critical traces: buy/sell saga (end-to-end), market summary refresh cycle
- Export to Jaeger/Tempo for trace storage and visualization

### 7.3 Scaling Targets

| Service | Min Replicas | Max Replicas | Scale Metric | Notes |
|---------|-------------|-------------|--------------|-------|
| Quote Service | 3 | 20 | CPU 60%, req/s | Highest read traffic |
| Order Service | 2 | 15 | Queue depth, CPU | Burst during market hours |
| Account Service | 2 | 8 | CPU 70% | Moderate, steady |
| Portfolio Service | 2 | 8 | CPU 70% | Read-heavy |
| Market Summary | 1 | 3 | Kafka consumer lag | Single writer, multiple readers |
| Gateway | 3 | 30 | Connection count, CPU | WebSocket session bound |

---

## 8. Zero-Downtime Migration Sequence (Strangler Fig)

### Phase 0: Foundation (Weeks 1-3)
- Set up Kubernetes cluster with Istio in all 3 regions
- Deploy Kafka clusters (US-East primary, MirrorMaker to EU-West, APAC)
- Set up OpenTelemetry collector and Jaeger
- Deploy monolith as-is into Kubernetes (containerize Liberty)
- Establish CI/CD pipelines for all future services

### Phase 1: Extract Quote Service (Weeks 4-7)
**Why first:** Read-only, no saga complexity, highest traffic, validates streaming infrastructure.

```
Monolith ──[Istio route]──→ Quote Service (new)
   │                              │
   └── Still handles buy/sell ────┘ (calls Quote Service for price)
```

- Extract `QuoteDataBean` to dedicated Postgres
- Implement Kafka `quotes.price-changes` topic
- Set up Redis cache for hot quotes
- Configure MirrorMaker for cross-region replication
- Istio traffic splitting: 5% → 25% → 50% → 100%
- **Validation:** Compare quote latency, verify <100ms cross-region streaming

### Phase 2: Extract Market Summary Service (Weeks 8-10)
**Why second:** Depends on Quote Service events, validates CQRS pattern.

- Deploy Market Summary Service consuming `quotes.price-changes`
- Replace `MarketSummarySingleton` with event-driven materialized view
- Migrate WebSocket endpoint to Gateway service
- **Validation:** Compare TSIA accuracy, verify staleness < 25ms

### Phase 3: Extract Account Service (Weeks 11-14)
**Why third:** Required before Order Service, contains GDPR-sensitive data.

- Extract `AccountDataBean` + `AccountProfileDataBean`
- Implement EU data residency routing
- Set up GDPR erasure event pipeline
- Implement denormalized `userID` in order records
- **Validation:** Login flow, balance accuracy, GDPR deletion test

### Phase 4: Extract Order Service + Portfolio Service (Weeks 15-20)
**Why last:** Most complex — requires saga orchestration, depends on all other services.

- Extract `OrderDataBean` and `HoldingDataBean`
- Implement buy/sell saga orchestrator
- Replace JMS `TradeBrokerQueue` with Kafka `orders.pending`
- Implement COBOL Settlement Adapter
- Replace `OrdersAlertFilter` with Redis-cached push model
- **Validation:** Full buy/sell flow, saga compensation, settlement file generation

### Phase 5: Decommission Monolith (Weeks 21-24)
- Verify zero traffic to monolith via Istio metrics
- Run parallel validation suite for 2 weeks
- Decommission monolith pods
- Clean up legacy database schemas

---

## 9. Consolidated Latency Budget

### 9.1 Buy Order — End-to-End Path

```
Client Request
  │
  ├─[1] Gateway receives HTTP POST /orders/buy         2ms
  ├─[2] Gateway → Order Service (gRPC)                 3ms
  ├─[3] Order Service: create order (PENDING)           3ms  ← DB write
  ├─[4] Order Service → Account Service: reserve funds  8ms  ← gRPC + DB
  ├─[5] Order Service → Quote Service: update price     8ms  ← gRPC + DB (parallel with 4)
  ├─[6] Order Service: confirm order (OPEN)             3ms  ← DB write
  ├─[7] Order Service → Kafka: publish events           2ms  ← async
  ├─[8] Gateway → Client: response                     2ms
  │
  └─ Client-visible latency: ~18ms (steps 1-3, return immediately)
     Saga completion: ~25ms (steps 4-6, background)
     Total end-to-end: ~31ms p50, ~45ms p99
```

### 9.2 Quote Retrieval — End-to-End Path

```
Client Request
  │
  ├─[1] Gateway receives GET /quotes/{symbol}           1ms
  ├─[2] Redis cache hit                                 1ms
  │     (cache miss: Gateway → Quote Service gRPC)     +5ms
  ├─[3] Gateway → Client: response                     1ms
  │
  └─ Total: 3ms (cache hit), 8ms (cache miss)
```

### 9.3 Market Summary — End-to-End Path

```
Client WebSocket subscription
  │
  ├─[1] Quote update event (Kafka)                      5ms  (producer → broker)
  ├─[2] Market Summary Service consumes                 3ms  (consumer poll)
  ├─[3] Redis update (TSIA, gainers/losers)             1ms
  ├─[4] Gateway consumes summary update (Kafka/Redis)   3ms
  ├─[5] WebSocket push to client                        1ms
  │
  └─ Total propagation: ~13ms (vs. 20,000ms monolith schedule)
```

### 9.4 Cross-Region Quote Streaming

```
Quote update in US-East
  │
  ├─ US-East clients: ~10ms (direct Kafka → Gateway)
  ├─ EU-West clients: ~65ms (Kafka MirrorMaker ~55ms + local ~10ms)
  ├─ APAC clients: ~90ms (Kafka MirrorMaker ~80ms + local ~10ms)
  │
  └─ All within 100ms budget ✓
```

---

## 10. Risk Mitigation

| Risk | Impact | Mitigation |
|------|--------|------------|
| Saga failure mid-buy | Inconsistent account/order state | Saga orchestrator with timeout + compensation; idempotent operations |
| Kafka lag spike | Stale market summary, delayed alerts | Monitor consumer lag; auto-scale consumers; alert at >500ms lag |
| Cross-region replication delay >100ms | SLA violation for quote streaming | Pre-warm Kafka MirrorMaker; dedicated network links; fallback to HTTP long-poll |
| COBOL adapter file corruption | Settlement failures | Checksum validation; dual-write with reconciliation; manual override workflow |
| Data inconsistency during CDC migration | Dual-write conflicts | Shadow reads comparing monolith vs. new DB; automated reconciliation jobs |
| Circuit breaker cascade | Multiple services unavailable | Istio retry budgets (max 2 retries); bulkhead isolation; graceful degradation (cached data) |
| GDPR erasure incomplete | Regulatory violation | Erasure saga with mandatory confirmations; audit log; weekly sweep for orphaned PII |

---

## 11. Summary of Key Architectural Decisions

1. **Saga pattern over distributed transactions:** Accept eventual consistency for buy/sell; the monolith's single-JTA advantage is replaced by an orchestrator saga with ~15ms additional latency, offset by independent scaling.

2. **CQRS for Market Summary:** Replace the pathological full-table scan `@Schedule` with event-driven materialized views. This turns the worst hotspot into the best-performing component.

3. **Kafka over JMS:** Replace `TradeBrokerQueue` and `TradeStreamerTopic` with Kafka topics. Kafka provides cross-region replication (MirrorMaker), replay capability, and natural partitioning by symbol/account.

4. **Optimistic locking over SELECT FOR UPDATE:** The `quoteForUpdate` pessimistic lock is replaced with `@Version`-based optimistic concurrency in the Quote Service. Conflict rate is low (symbol-level partitioning).

5. **Denormalize to eliminate cross-service JOINs:** The 3-level `order.account.profile.userID` navigation becomes a denormalized `userID` column on orders — simpler, faster, and service-boundary-clean.

6. **Push over pull for alerts:** `OrdersAlertFilter`'s per-request DB query is replaced with event-driven Redis cache or WebSocket push, eliminating thousands of unnecessary queries per second.

7. **Quote Service extracted first:** Highest traffic, read-only, validates streaming infrastructure and cross-region replication before tackling transactional services.
