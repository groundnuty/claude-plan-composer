# Plan

## DayTrader 7 Monolith-to-Microservices Migration — Performance-Focused Analysis

---

## 1. Executive Summary

This plan decomposes the DayTrader 7 Java EE monolith into five independently deployable microservices on Kubernetes with Istio, with emphasis on **time behavior, resource utilization, capacity planning, bottleneck identification, and scalability ceilings**. The analysis is grounded in the actual codebase: the `TradeServices` interface, JPA entities (`AccountDataBean`, `OrderDataBean`, `QuoteDataBean`, `HoldingDataBean`, `AccountProfileDataBean`), the EJB/JDBC dual-mode runtime (`TradeSLSBBean`/`TradeDirect`), JMS-based async order processing (`DTBroker3MDB`), and the WebSocket quote streaming (`DTStreamer3MDB`).

---

## 2. Service Decomposition with Performance Profiles

### 2.1 Target Microservices

| # | Service | Source Classes | DB Tables | Traffic Profile |
|---|---------|--------------|-----------|-----------------|
| 1 | **Quote Service** | `QuoteDataBean`, `MarketSummarySingleton`, `DTStreamer3MDB` | `quoteejb`, `KEYGENEJB` | **Highest read volume**: 40% of scenario mix is quote ops. Read-heavy (99:1 read:write). |
| 2 | **Order Service** | `OrderDataBean`, `DTBroker3MDB`, `CompleteOrderThread` | `orderejb`, `KEYGENEJB` | **Write-intensive**: buy+sell = 8% of mix but each triggers DB writes, JMS, and quote price updates. Latency-sensitive. |
| 3 | **Account Service** | `AccountDataBean`, `AccountProfileDataBean` | `accountejb`, `accountprofileejb`, `KEYGENEJB` | **Medium volume**: login/logout/register/account/updateaccount = 20% of mix. Mixed read/write. |
| 4 | **Portfolio Service** | `HoldingDataBean` + holding queries | `holdingejb` | **Read-heavy**: portfolio ops = 12% of mix. Reads join holdings with quotes. |
| 5 | **API Gateway / BFF** | `TradeAction`, `TradeServletAction`, `TradeAppServlet`, `TradeScenarioServlet` | None (stateless) | **All traffic flows through here**. Must handle connection pooling and request routing. |

### 2.2 Performance Rationale for Service Boundaries

The decomposition follows the `TradeConfig.scenarioMixes` workload distribution:
- **Home: 20%, Quote: 40%, Login: 0%, Logout: 4%, Register: 2%, Account: 10%, Portfolio: 12%, Buy: 4%, Sell: 4%, Update: 4%**

Quote retrieval dominates at 40% of all operations, making it the prime candidate for independent scaling. The current `MarketSummarySingleton` already caches with a 20-second `@Schedule` timer — this natural boundary maps directly to a Redis-backed cache tier in the microservice.

---

## 3. Performance Baselines and Benchmarks

### 3.1 Missing Benchmarks (Critical Gaps)

The following benchmarks **must be established before migration begins**:

| Benchmark | Method | Target Metric |
|-----------|--------|---------------|
| **Monolith baseline throughput** | JMeter/Gatling against `TradeScenarioServlet` with 15,000 users, 10,000 quotes | Requests/sec at p50, p95, p99 latency |
| **Database query latency profile** | Enable JPA SQL logging + slow query log on Derby/PostgreSQL | Per-query timing for all named queries in entities |
| **JMS throughput** | Measure `DTBroker3MDB` and `DTStreamer3MDB` message processing rates | Messages/sec, `publishTime`-to-`receiveTime` delta (already instrumented in `TimerStat`) |
| **Market summary computation cost** | Profile `MarketSummarySingleton.updateMarketSummary()` which scans ALL quotes, sorts by `change1` | Query time for `ORDER BY change1 DESC` on 10K quotes |
| **Connection pool saturation** | Monitor `conMgr1` (100 min/max pool) under load | Pool wait time, active connections |
| **GC pause impact** | Enable GC logging on Liberty JVM | p99 tail latency correlation with GC events |

### 3.2 Baseline Performance Estimates

Based on the DayTrader benchmark standard configuration (15K users, 10K quotes):

| Operation | Expected Monolith Latency | Post-Migration Target | Notes |
|-----------|--------------------------|----------------------|-------|
| `getQuote(symbol)` | 1-3ms (single PK lookup) | <5ms (includes network hop) | JPA L2 cache hit should keep this sub-millisecond at DB |
| `getMarketSummary()` | 50-200ms (full table scan + sort) | <20ms (cached in Redis) | Currently cached with 20s interval via `MarketSummarySingleton` |
| `buy()` / `sell()` | 10-50ms (sync), 5-15ms (async+JMS) | <30ms (sync path), <10ms (async ack) | Involves quote lookup + order insert + account debit |
| `getHoldings(userID)` | 5-20ms (indexed by account) | <25ms (cross-service if quote join needed) | JPA `LAZY` fetch on account relationship |
| `login()` | 5-15ms | <20ms | Profile lookup + account update |

---

## 4. Data Strategy with Performance Impact Analysis

### 4.1 Database Decomposition

**Current state**: Single Derby embedded database (`tradedb`) with 5 JPA entity tables sharing `KEYGENEJB` for ID generation.

**Target state**: Each service owns its database (Database-per-Service pattern).

| Service | Database | Schema Tables | Scaling Strategy |
|---------|----------|--------------|-----------------|
| Quote Service | PostgreSQL (read replicas) | `quoteejb` | Read replicas per region; primary in US-East |
| Order Service | PostgreSQL (with WAL replication) | `orderejb`, `KEYGENEJB` | Partitioned by date; archival after settlement |
| Account Service | PostgreSQL (EU primary for GDPR) | `accountejb`, `accountprofileejb`, `KEYGENEJB` | EU-West primary for EU users; US-East primary for non-EU |
| Portfolio Service | PostgreSQL | `holdingejb` | Co-located with Account Service initially |

### 4.2 Key Sequence Migration (Performance Bottleneck)

The current `KEYGENEJB` table-based ID generation (`@TableGenerator` with `allocationSize=1000`) creates a **global contention point**. In the monolith, JPA batches 1000 IDs at a time, but cross-service access to a shared key table would serialize order creation.

**Resolution**: Each service uses its own ID generation:
- **Order Service**: Snowflake-style IDs (timestamp + worker + sequence) — zero DB contention
- **Account Service**: UUID or database sequences — registration is low-volume
- **Quote Service**: Symbol is already the natural key (no generation needed)

**Performance impact**: Eliminates a table-level lock that can stall under high concurrent order volume.

### 4.3 Cross-Service Data Access Patterns

| Pattern | Current (Monolith) | Target (Microservices) | Latency Impact |
|---------|-------------------|----------------------|----------------|
| Order → Quote (price lookup) | JPA `@ManyToOne EAGER` join | Synchronous REST/gRPC call to Quote Service | +2-5ms per order |
| Order → Account (balance debit) | JPA `@ManyToOne LAZY` in same TX | Saga pattern with eventual consistency | +5-15ms for saga coordination |
| Portfolio → Quote (current value) | In-memory join | Batch REST call or local cache of recent prices | +5-10ms if cached, +20-50ms if not |
| Home page → Market Summary | `MarketSummarySingleton` singleton EJB | Redis-cached, refreshed every 20s | -30-100ms improvement (no DB query on hit) |

### 4.4 GDPR Data Residency Performance Impact

EU user data (Account Service) must reside in EU-West. This creates **cross-region latency for order processing** when EU users trade:

- EU user places order → Order Service (could be any region) → Account Service (EU-West): **~80-120ms RTT** for US-East ↔ EU-West
- **Mitigation**: Route EU user orders to EU-West Order Service instance (Istio header-based routing by user region)
- **Cache EU account balances** in Order Service with 1-second TTL for pre-validation (sufficient for "insufficient funds" check; final debit uses saga)

---

## 5. Real-Time Market Data Streaming Architecture

### 5.1 Current Architecture

The `DTStreamer3MDB` consumes from `TradeStreamerTopic` (JMS topic) and fires CDI events to WebSocket endpoints. The `TradeSLSBBean` publishes quote price changes to this topic after each trade.

### 5.2 Target Architecture

```
Quote Price Update Flow:
  Order Service (trade execution)
    → Kafka topic: "quote-price-changes" (partitioned by symbol hash)
      → Quote Service (updates DB + cache)
        → Kafka topic: "quote-stream" (multi-region replicated)
          → Regional WebSocket Gateway (per data center)
            → Client WebSocket connections
```

### 5.3 Latency Budget Analysis (<100ms intra-region)

| Hop | Expected Latency | Cumulative | Notes |
|-----|-----------------|------------|-------|
| Order Service → Kafka (local broker) | 2-5ms | 5ms | Async produce, `acks=1` for speed |
| Kafka → Quote Service (consume + DB update) | 5-15ms | 20ms | Consumer lag critical metric |
| Quote Service → Kafka "quote-stream" | 2-5ms | 25ms | |
| Kafka cross-region replication (MirrorMaker 2) | 40-80ms (US→EU), 60-100ms (US→APAC) | 105ms | **RISK: APAC may exceed 100ms budget** |
| Regional Kafka → WebSocket Gateway | 2-5ms | 110ms | |
| WebSocket push to client | <1ms | 111ms | |

**Bottleneck identified**: Cross-region Kafka replication to APAC will likely violate the 100ms latency budget.

**Mitigations**:
1. **Deploy a Quote Service writer in each region** that receives raw trade events and computes prices locally (eliminates cross-region data dependency for price computation)
2. Use **Kafka Streams** for local materialized views of quote data in each region
3. Accept eventual consistency of ~150ms for APAC with SLA documentation
4. For APAC: consider a dedicated low-latency network link (AWS Direct Connect / Azure ExpressRoute) targeting <60ms one-way

### 5.4 WebSocket Gateway Capacity

Current `DTStreamer3MDB` limits WebSocket updates to 5% of symbols (`TradeConfig.getPercentSentToWebsocket()`). With 10,000 quotes:
- **500 symbols** get real-time WebSocket updates
- At peak trading (100 trades/sec), expect ~100 WebSocket messages/sec
- Each WebSocket Gateway pod should handle **10,000 concurrent connections** with epoll-based Netty
- **At 50,000 concurrent users**: 5 gateway pods per region

---

## 6. Order Processing Performance Deep-Dive

### 6.1 Current Order Processing Modes

From `TradeConfig`:
- `SYNCH` (mode 0): Synchronous completion in the same thread
- `ASYNCH_2PHASE` (mode 1): JMS queue (`TradeBrokerQueue`) → `DTBroker3MDB` completes order
- `ASYNCH_MANAGEDTHREAD` (mode 2): `ManagedThreadFactory` spawns `CompleteOrderThread`

### 6.2 Microservice Order Processing

Replace JMS queue with **Kafka topic `order-commands`** (partitioned by `accountID` for ordering guarantees per user):

```
Buy/Sell Request → Order Service API
  → Validate (quote price, account balance cache)
  → Create order (status: "open")
  → Produce to Kafka "order-commands" partition(accountID)
  → Return order ID immediately (async ack)

Order Processor (consumer group):
  → Consume order command
  → Saga: debit account (Account Service) → create holding (Portfolio Service) → update quote volume (Quote Service)
  → Mark order "completed" or "cancelled"
  → Produce to Kafka "order-events" (for settlement adapter)
```

### 6.3 Order Processing Throughput Analysis

| Metric | Monolith (current) | Microservices (target) | Notes |
|--------|-------------------|----------------------|-------|
| Peak order rate | ~500 orders/sec (limited by single DB) | ~5,000 orders/sec (Kafka + partitioned DBs) | 10x improvement from parallelism |
| Order completion latency (sync) | 10-50ms | N/A (all async) | |
| Order completion latency (async) | 15-100ms (JMS) | 20-80ms (Kafka saga) | Saga adds coordination overhead |
| Order failure handling | JMS redelivery + `mdc.setRollbackOnly()` | Saga compensation + dead letter topic | More complex but more resilient |

### 6.4 Saga Performance Overhead

The buy order saga involves 3 service calls:
1. Account Service: debit balance (~10ms)
2. Portfolio Service: create holding (~5ms)
3. Quote Service: update volume (~5ms)

**Sequential saga**: ~20ms total (simple, correct ordering)
**Choreography saga** (parallel where possible): ~12ms (account debit must precede holding creation)

**Risk**: Saga coordinator (if using orchestration) becomes a bottleneck. Use choreography with Kafka for better throughput at the cost of complexity.

---

## 7. COBOL Settlement System Integration

### 7.1 Adapter Performance Characteristics

The COBOL settlement system processes end-of-day batch files. The adapter must:

1. **Consume from Kafka topic `order-events`** (all completed orders)
2. **Buffer orders in-memory** until batch window
3. **Generate fixed-width files** at scheduled time (e.g., 4:00 PM market close)
4. **Write to shared filesystem** (NFS or SFTP to mainframe)

### 7.2 Batch File Generation Performance

| Metric | Estimate | Concern |
|--------|----------|---------|
| Daily order volume | 100K - 1M orders | At 1M orders, ~200 bytes/order = 200MB file |
| File generation time | 5-30 seconds | Must complete within settlement window |
| File transfer time | 10-60 seconds (200MB over 100Mbps link) | Network to mainframe is the bottleneck |
| COBOL processing time | Not controlled by us | SLA must be agreed with mainframe team |

### 7.3 Adapter Resource Requirements

- **Memory**: Buffer up to 1M order records (~500MB with overhead)
- **CPU**: Minimal (formatting is I/O-bound)
- **Pod spec**: 1 replica, 1 CPU, 1GB RAM, with PersistentVolume for file staging
- **Risk**: If adapter pod crashes before file write, orders are re-read from Kafka (consumer offset management is critical)

---

## 8. Kubernetes Resource Planning

### 8.1 Per-Service Resource Allocation

| Service | Min Replicas | Max Replicas (HPA) | CPU Request/Limit | Memory Request/Limit | HPA Trigger |
|---------|-------------|-------------------|-------------------|---------------------|-------------|
| Quote Service | 3 (one per region) | 15 | 500m / 2000m | 512Mi / 1Gi | CPU > 60% or p95 latency > 10ms |
| Order Service | 2 | 10 | 500m / 2000m | 512Mi / 1Gi | Kafka consumer lag > 1000 or CPU > 70% |
| Account Service | 2 | 6 | 250m / 1000m | 512Mi / 1Gi | CPU > 70% |
| Portfolio Service | 2 | 6 | 250m / 1000m | 256Mi / 512Mi | CPU > 70% |
| API Gateway | 3 | 20 | 250m / 1000m | 256Mi / 512Mi | Requests/sec > 5000/pod |
| WebSocket Gateway | 3 (one per region) | 15 | 500m / 1000m | 512Mi / 2Gi | Connections > 8000/pod |
| Settlement Adapter | 1 | 1 | 250m / 500m | 512Mi / 1Gi | N/A (single instance) |

### 8.2 Database Resource Requirements

| Database | Instance Type | Storage | Connection Pool | Replication |
|----------|-------------|---------|-----------------|-------------|
| Quote DB | db.r6g.xlarge (4 vCPU, 32GB) | 100GB SSD, 3000 IOPS | 100 per service instance | 1 primary + 2 read replicas per region |
| Order DB | db.r6g.xlarge | 500GB SSD, 6000 IOPS | 50 per service instance | 1 primary + 1 replica; partitioned by month |
| Account DB | db.r6g.large (2 vCPU, 16GB) | 50GB SSD, 3000 IOPS | 30 per service instance | 1 primary (EU-West) + 1 replica (US-East) |
| Portfolio DB | db.r6g.large | 100GB SSD, 3000 IOPS | 30 per service instance | Co-located with Account DB initially |

### 8.3 Kafka Cluster Sizing

| Parameter | Value | Rationale |
|-----------|-------|-----------|
| Brokers per region | 3 | Minimum for fault tolerance with `replication.factor=3` |
| `quote-price-changes` partitions | 32 | Allows 32 parallel consumers for quote updates |
| `order-commands` partitions | 64 | Partitioned by accountID hash; allows scaling order processors |
| `order-events` partitions | 16 | Lower volume; consumed by settlement adapter |
| Retention | 7 days | Sufficient for replay; settlement adapter needs same-day only |
| Estimated peak throughput | 10,000 messages/sec | Well within 3-broker cluster capacity |

---

## 9. Istio Service Mesh Performance Overhead

### 9.1 Sidecar Proxy (Envoy) Impact

| Metric | Without Istio | With Istio Sidecar | Overhead |
|--------|--------------|-------------------|----------|
| Latency per hop | 0ms | +0.5-2ms | Envoy proxy adds ~1ms per hop on average |
| Memory per pod | Base | +50-100MB | Envoy sidecar memory consumption |
| CPU per pod | Base | +50-100m | mTLS termination + telemetry |
| End-to-end (3 hops) | Base | +3-6ms | Cumulative sidecar overhead |

### 9.2 Circuit Breaker Configuration

```yaml
# Per-service Istio DestinationRule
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

**Critical tuning**: The `maxConnections: 100` mirrors the current Liberty `conMgr1` pool size. If Quote Service gets 10 pods, each with 100 connections from Envoy, the Quote DB needs to handle 1,000 concurrent connections — **verify PostgreSQL `max_connections` is set appropriately** (default is only 100).

### 9.3 Distributed Tracing Overhead

OpenTelemetry instrumentation adds:
- **~1-2% CPU overhead** for span creation and context propagation
- **~5-10KB per trace** at 5 spans average
- At 10,000 requests/sec → ~100MB/sec of trace data → **sample at 1-5%** for production
- Use **tail-based sampling** to capture 100% of slow/error traces

---

## 10. Scalability Ceilings and Bottlenecks

### 10.1 Identified Bottlenecks

| # | Bottleneck | Component | Ceiling | Mitigation |
|---|-----------|-----------|---------|------------|
| 1 | **Market Summary query** | Quote Service DB | Full table scan of 10K quotes every 20s | Redis cache; increase refresh interval under load; pre-compute with Kafka Streams |
| 2 | **Quote DB write amplification** | Quote Service | Every trade updates quote price+volume (`SELECT FOR UPDATE` in `TradeDirect`) | Batch price updates; use Redis as write buffer, flush to DB asynchronously |
| 3 | **Cross-service saga latency** | Order Service | 20-80ms per order vs. 10-50ms monolith | Accept the tradeoff; optimize with local caching of quote prices and account balances |
| 4 | **Connection pool exhaustion** | All services → PostgreSQL | Limited by DB `max_connections` (typically 200-500) | Use PgBouncer for connection pooling; set per-service limits |
| 5 | **Kafka consumer lag** | Order Service | If consumers can't keep up, order latency degrades | Auto-scale consumers; increase partitions; optimize consumer processing time |
| 6 | **APAC latency for real-time quotes** | WebSocket Gateway (APAC) | Cross-region Kafka replication: 60-100ms | Deploy local quote computation in APAC; accept eventual consistency |
| 7 | **Single KEYGENEJB table** | All ID-generating services | Table-level lock under high concurrency | **Must be eliminated** before migration — switch to distributed ID generation |
| 8 | **Envoy sidecar memory** | All pods | 50-100MB overhead × 50+ pods = 2.5-5GB wasted cluster memory | Use Istio ambient mesh (sidecar-less) if available; or accept the overhead |
| 9 | **Settlement adapter single point** | Settlement Adapter | Single pod; if it crashes, settlement delayed | Use leader-election with standby; Kafka offsets provide recovery |
| 10 | **JPA L2 cache invalidation** | Quote Service | Current `shared-cache-mode` may cause stale reads in distributed setup | Disable JPA L2 cache; use Redis as explicit distributed cache |

### 10.2 Scalability Ceiling Estimates

| Dimension | Ceiling | Limiting Factor | Can Be Raised? |
|-----------|---------|----------------|----------------|
| Concurrent users | 100,000 | WebSocket Gateway + API Gateway pod count | Yes (horizontal scaling) |
| Orders/sec | 10,000 | Order DB write throughput + Kafka partition count | Yes (DB sharding + more partitions) |
| Quotes/sec (reads) | 500,000 | Redis cache throughput | Yes (Redis cluster) |
| Quote updates/sec | 5,000 | Quote DB write throughput | Moderate (batch writes, write buffering) |
| Market Summary | 50 req/sec (cache hit), 1 req/20s (cache miss) | DB full scan cost | Yes (longer cache interval or Kafka Streams pre-computation) |

---

## 11. Migration Sequencing (Strangler Fig) with Performance Validation

### Phase 0: Instrumentation & Baselines (Weeks 1-3)

**Before touching any code**:
1. Deploy OpenTelemetry agent to monolith Liberty server
2. Instrument all `TradeServices` methods with timing spans
3. Run JMeter benchmark suite: 15K users, 10K quotes, standard mix
4. Record baseline p50/p95/p99 for every operation
5. Profile DB query plan for all JPA named queries
6. Measure JMS message latency using existing `TimerStat` infrastructure (`DTBroker3MDB` already tracks this)
7. Establish connection pool utilization baseline

**Performance gate**: All baseline metrics documented and reproducible.

### Phase 1: Quote Service Extraction (Weeks 4-8)

**Why first**: Highest traffic (40% of ops), read-heavy, minimal write coupling, clear domain boundary.

1. Create Quote Service with REST API implementing `getQuote()`, `getAllQuotes()`, `getMarketSummary()`, `updateQuotePriceVolume()`, `createQuote()`
2. Deploy Redis cache for quotes (replaces `MarketSummarySingleton` and JPA L2 cache)
3. Set up Kafka topic `quote-price-changes`
4. Deploy strangler proxy: route `/quote/*` to new service, everything else to monolith
5. **Dual-write period**: Monolith writes to both old DB and Kafka; Quote Service writes to new DB from Kafka

**Performance validation**:
- `getQuote()` latency must be ≤ 5ms p95 (vs. baseline)
- Market summary from Redis must be ≤ 20ms p95
- No increase in error rate
- Load test at 2x baseline traffic to validate headroom

### Phase 2: Account Service Extraction (Weeks 9-13)

**Why second**: GDPR compliance requires data residency; minimal runtime coupling to quotes.

1. Extract Account Service with `login()`, `logout()`, `register()`, `getAccountData()`, `getAccountProfileData()`, `updateAccountProfile()`
2. Deploy EU-West primary database for EU users
3. Implement GDPR right-to-erasure API (cascade delete across services via Kafka event)
4. Strangler proxy: route account endpoints to new service

**Performance validation**:
- `login()` latency ≤ 20ms p95 for same-region users
- Cross-region login (EU user via US-East gateway) ≤ 150ms p95
- Registration throughput ≥ 100/sec

### Phase 3: Order Service Extraction (Weeks 14-20)

**Why third**: Most complex; depends on Quote and Account services being available.

1. Extract Order Service with `buy()`, `sell()`, `completeOrder()`, `cancelOrder()`, `getOrders()`, `getClosedOrders()`
2. Replace JMS (`TradeBrokerQueue`) with Kafka `order-commands`
3. Implement saga for order completion: account debit → holding creation → quote volume update
4. Deploy settlement adapter consuming from `order-events` topic
5. Validate COBOL file exchange integration

**Performance validation**:
- Order submission latency (async ack) ≤ 15ms p95
- Order completion latency ≤ 100ms p95 (end-to-end saga)
- Zero lost orders during failover testing (kill pods during load test)
- Settlement file generated correctly with all daily orders

### Phase 4: Portfolio Service Extraction (Weeks 21-24)

**Why fourth**: Depends on Order and Quote services for data enrichment.

1. Extract Portfolio Service with `getHoldings()`, `getHolding()`
2. Implement batch quote enrichment (call Quote Service for current prices)
3. Cache recent quote prices locally (1-second TTL)

**Performance validation**:
- `getHoldings()` with quote enrichment ≤ 30ms p95
- Portfolio page render time ≤ 200ms p95 (including all data fetches)

### Phase 5: Multi-Region Deployment & Streaming (Weeks 25-32)

1. Deploy Kafka MirrorMaker 2 for cross-region replication
2. Deploy WebSocket Gateways in US-East, EU-West, APAC
3. Implement regional routing in Istio (header-based, geo-based)
4. Deploy Quote Service instances in all three regions
5. Performance-tune cross-region latency

**Performance validation**:
- Intra-region quote streaming latency ≤ 100ms (p95)
- Cross-region replication lag ≤ 200ms (p95)
- Regional failover ≤ 30s (Kafka consumer re-assignment + Istio routing update)

### Phase 6: Monolith Decommission (Weeks 33-36)

1. Route remaining traffic (home page, config, stats) to API Gateway
2. Shut down monolith shadow traffic
3. Decommission Derby database
4. Archive monolith codebase

---

## 12. Health Checks, Observability, and Performance Monitoring

### 12.1 Health Check Endpoints (per service)

```
/health/live    — process is alive (Kubernetes liveness)
/health/ready   — dependencies available (Kubernetes readiness)
/health/startup — initialization complete (Kubernetes startup probe)
```

**Startup probe is critical** for Order Service (Kafka consumer group rebalance can take 10-30 seconds).

### 12.2 Key Performance Indicators (KPIs)

| KPI | Source | Alert Threshold | Dashboard |
|-----|--------|----------------|-----------|
| p99 latency per endpoint | OpenTelemetry → Jaeger | >200ms for reads, >500ms for writes | Grafana per-service panel |
| Error rate (5xx) | Istio telemetry | >0.1% over 5 min | Grafana + PagerDuty |
| Kafka consumer lag | Kafka metrics | >5000 messages on `order-commands` | Grafana + auto-scale trigger |
| DB connection pool utilization | HikariCP metrics | >80% for 2 min | Grafana |
| Redis cache hit ratio | Redis INFO | <90% for quote cache | Grafana |
| Pod restart rate | Kubernetes events | >2 restarts in 5 min | Grafana |
| Cross-region replication lag | MirrorMaker 2 metrics | >200ms sustained | Grafana + APAC team alert |

### 12.3 Load Testing Strategy

| Test Type | Tool | Frequency | Configuration |
|-----------|------|-----------|---------------|
| Baseline regression | Gatling | Every deployment | 15K users, standard mix, 30 min |
| Stress test | Gatling | Weekly | Ramp to 100K users, find breaking point |
| Soak test | Gatling | Monthly | 50K users, 24 hours, detect memory leaks |
| Chaos test | Litmus/Chaos Monkey | Monthly | Kill pods, partition network, exhaust CPU |
| Regional failover | Custom scripts | Quarterly | Simulate full region outage |

---

## 13. Risk Mitigation for Performance Degradation

| Risk | Probability | Impact | Mitigation |
|------|------------|--------|------------|
| **Distributed transaction latency** (saga > monolith TX) | High | Medium | Accept 20-50ms regression; cache hot data locally |
| **Network partition between services** | Medium | High | Circuit breakers (Istio); fallback to cached data; async retry |
| **Thundering herd on cache miss** (e.g., Redis eviction of market summary) | Medium | High | Single-flight pattern (only one request refreshes cache; others wait) |
| **DB migration data inconsistency** during dual-write | Medium | High | Use CDC (Debezium) instead of dual-write; verify with reconciliation jobs |
| **Envoy sidecar OOM** under memory pressure | Low | Medium | Set Envoy memory limits; monitor with `istio_agent_process_resident_memory_bytes` |
| **Kafka partition imbalance** (hot account IDs) | Medium | Medium | Use consistent hashing; monitor partition lag per partition |
| **JPA L2 cache stale data** during migration | High | Medium | Disable L2 cache in Quote Service immediately; use Redis exclusively |
| **Settlement adapter misses orders** | Low | Critical | Use exactly-once semantics (Kafka transactions); reconciliation report |

---

## 14. Capacity Planning Summary

### 14.1 Expected Load Profile

| Metric | Normal | Peak (market open/close) | Growth (1 year) |
|--------|--------|------------------------|-----------------|
| Concurrent users | 20,000 | 80,000 | 150,000 |
| Requests/sec | 5,000 | 20,000 | 40,000 |
| Orders/sec | 200 | 2,000 | 5,000 |
| Quote reads/sec | 2,000 | 10,000 | 20,000 |
| WebSocket connections | 10,000 | 40,000 | 80,000 |
| Kafka messages/sec | 1,000 | 5,000 | 15,000 |

### 14.2 Infrastructure Cost Projection

| Component | Normal (pods) | Peak (pods) | Monthly Cost Estimate |
|-----------|--------------|------------|----------------------|
| Quote Service | 6 (2/region) | 15 | $2,000 |
| Order Service | 4 | 10 | $1,500 |
| Account Service | 4 | 6 | $800 |
| Portfolio Service | 4 | 6 | $800 |
| API Gateway | 6 | 20 | $1,500 |
| WebSocket Gateway | 6 | 15 | $1,200 |
| Kafka (3 regions) | 9 brokers | 9 brokers | $3,000 |
| PostgreSQL (4 databases) | 8 instances | 8 instances | $5,000 |
| Redis (3 regions) | 6 nodes | 6 nodes | $1,500 |
| Istio/monitoring | 6 | 6 | $500 |
| **Total** | | | **~$17,800/month** |

vs. estimated monolith infrastructure: ~$3,000-5,000/month

**Cost increase**: 3-5x — justified by 10x scalability headroom, fault isolation, and independent deployment velocity.

---

## 15. Performance Testing Checklist (Go/No-Go per Phase)

Each phase must pass ALL criteria before proceeding:

- [ ] p95 latency for migrated operations within 120% of monolith baseline
- [ ] p99 latency for migrated operations within 150% of monolith baseline
- [ ] Zero data loss under pod failure scenarios
- [ ] Error rate < 0.1% under normal load
- [ ] Error rate < 1% under 2x peak load
- [ ] Horizontal scaling verified (adding pods reduces latency proportionally)
- [ ] Circuit breakers activate correctly under dependency failure
- [ ] Distributed traces capture end-to-end request flow
- [ ] No memory leaks detected in 4-hour soak test
- [ ] Rollback to previous phase completes in < 5 minutes
