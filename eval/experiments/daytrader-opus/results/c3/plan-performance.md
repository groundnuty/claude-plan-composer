# Plan

## DayTrader 7 Monolith-to-Microservices Migration — Performance Lens

This plan evaluates the DayTrader 7 migration through the lens of time behavior, resource utilization, capacity under expected/peak loads, bottleneck identification, missing benchmarks, and scalability ceilings.

---

## 1. Service Decomposition — Performance-Driven Boundaries

### 1.1 Proposed Service Topology

Based on the `TradeServices` interface and entity model (`AccountDataBean`, `QuoteDataBean`, `OrderDataBean`, `HoldingDataBean`, `AccountProfileDataBean`), decompose into five services aligned to traffic profiles and scaling needs:

| Service | Key Operations | Expected RPS (normal / peak) | Latency Target (p99) |
|---------|---------------|------------------------------|----------------------|
| **Quote Service** | `getQuote`, `getAllQuotes`, `getMarketSummary`, `updateQuotePriceVolume` | 10,000 / 50,000 | ≤15ms |
| **Order Service** | `buy`, `sell`, `queueOrder`, `completeOrder`, `cancelOrder` | 1,000 / 10,000 | ≤100ms |
| **Portfolio Service** | `getHoldings`, `getHolding`, `getOrders`, `getClosedOrders` | 2,000 / 8,000 | ≤50ms |
| **Account Service** | `login`, `logout`, `register`, `getAccountData`, `updateAccountProfile` | 500 / 2,000 | ≤80ms |
| **Market Data Streaming Service** | Real-time quote fan-out to 3 regions | N/A (push-based) | ≤100ms intra-region |

**Performance rationale**: Quote retrieval is the highest-frequency read path — isolating it allows independent horizontal scaling and aggressive caching. Order processing requires transactional guarantees and JMS integration, so isolating it prevents slow-path operations from degrading fast-path reads.

### 1.2 Ancillary Services

| Service | Purpose | Performance Concern |
|---------|---------|---------------------|
| **Settlement Adapter** | Bridge to COBOL batch system via fixed-width file exchange | Batch-only; no latency SLA but must not hold locks on Order DB |
| **GDPR Controller** | Orchestrate right-to-erasure across services | Async; no latency SLA; must not degrade trading path |
| **API Gateway** | Ingress routing, rate limiting, auth | Adds 2-5ms per request; must not become bottleneck |

---

## 2. Performance Budgets and Latency Analysis

### 2.1 End-to-End Latency Budget (Order Placement — Buy)

The monolith executes `buy()` as an in-process call chain: `TradeAction → TradeSLSBBean → TradeDirect/JPA → DB`. In the microservices architecture, the same flow crosses service boundaries:

| Step | Monolith Latency | Microservice Latency | Delta |
|------|-----------------|----------------------|-------|
| API Gateway ingress | 0ms | 2-5ms (Istio sidecar + routing) | +2-5ms |
| Auth/session validation | 1ms (in-process) | 5-10ms (Account Service call or JWT validation) | +4-9ms |
| Quote lookup (price check) | 1ms (local cache/DB) | 3-8ms (Quote Service call via gRPC) | +2-7ms |
| Order creation + DB write | 5-10ms | 5-10ms (same — local DB) | 0ms |
| JMS queue (async order processing) | 2ms | 3-5ms (Kafka produce) | +1-3ms |
| Istio mTLS overhead per hop | 0ms | 1-2ms × 3 hops | +3-6ms |
| **Total** | **~10-15ms** | **~20-45ms** | **+10-30ms** |

**Finding**: Order placement latency approximately doubles. This is acceptable given the 100ms target but must be monitored.

**Bottleneck risk**: The 3-hop chain (Gateway → Order Service → Quote Service) with mTLS adds ~6ms of pure network/crypto overhead. Using gRPC with HTTP/2 connection pooling mitigates connection setup costs.

### 2.2 Quote Retrieval Latency Budget

| Step | Monolith | Microservice | Delta |
|------|----------|--------------|-------|
| Gateway ingress | 0ms | 2-3ms | +2-3ms |
| Quote DB lookup | 3-5ms | 3-5ms | 0ms |
| Response serialization | <1ms | 1-2ms (protobuf/JSON) | +1ms |
| **Total** | **~4-6ms** | **~7-10ms** | **+3-5ms** |

**Optimization**: Deploy a Redis/Valkey cache in front of the Quote Service database. Quote data is highly cacheable (update frequency ~seconds). Cache hit should yield ≤2ms response, making total ≤5ms.

### 2.3 Real-Time Market Data Streaming Budget

The <100ms intra-region constraint is the tightest performance requirement.

| Segment | Expected Latency |
|---------|-----------------|
| Quote update written to DB | 3-5ms |
| Change Data Capture (CDC) or Kafka produce | 2-5ms |
| Kafka broker processing | 1-3ms |
| Cross-region replication (within region: 0ms; US→EU: 80-120ms; US→APAC: 120-180ms) | 0ms (intra-region) |
| Consumer processing + WebSocket push | 2-5ms |
| **Total (intra-region)** | **~8-18ms** ✅ |
| **Total (cross-region, e.g., US→EU)** | **~90-135ms** ⚠️ |

**Critical finding**: Cross-region streaming will exceed the 100ms budget for US→EU (80-120ms network RTT alone). Two mitigations:

1. **Regional Kafka clusters with MirrorMaker 2**: Each region has its own Kafka cluster. Quote updates originate in the region where the Quote Service instance runs. Deploy Quote Service writers in each region with active-active replication.
2. **Edge caching with last-value semantics**: Consumers in remote regions accept slightly stale data (100-200ms) for the initial push, with catch-up via the regional Kafka cluster.

**Missing benchmark**: No baseline measurement of current monolith quote update propagation latency. Must establish this before migration.

---

## 3. Resource Utilization and Capacity Planning

### 3.1 Compute Resource Estimates per Service

| Service | CPU Request/Limit | Memory Request/Limit | Min Replicas | Max Replicas (HPA) |
|---------|-------------------|---------------------|--------------|---------------------|
| Quote Service | 500m / 2000m | 512Mi / 1Gi | 3 | 20 |
| Order Service | 500m / 2000m | 512Mi / 2Gi | 3 | 15 |
| Portfolio Service | 250m / 1000m | 256Mi / 512Mi | 2 | 10 |
| Account Service | 250m / 1000m | 256Mi / 512Mi | 2 | 8 |
| Market Data Streamer | 1000m / 4000m | 1Gi / 2Gi | 3 (per region) | 10 |
| Settlement Adapter | 250m / 500m | 256Mi / 512Mi | 1 | 2 |
| GDPR Controller | 100m / 500m | 128Mi / 256Mi | 1 | 2 |
| API Gateway (Istio ingress) | 1000m / 4000m | 1Gi / 2Gi | 3 | 10 |

**Istio sidecar overhead**: Each service pod runs an Envoy sidecar consuming ~50-100MB RAM and ~50m CPU. For a cluster with 20 service pods, this adds ~1-2GB RAM and ~1 CPU core of overhead.

**Total cluster baseline** (3 regions × minimum replicas):
- Per region: ~14 pods × ~750MB avg = ~10.5GB RAM, ~7 CPU cores (service workload) + ~1.4GB / 700m (sidecars)
- All regions: ~36GB RAM, ~23 CPU cores minimum

### 3.2 Database Resource Planning

| Database | Engine | Size Estimate | IOPS Target | Replication |
|----------|--------|--------------|-------------|-------------|
| Quote DB | PostgreSQL | Small (10K quotes) | 5,000 read / 500 write | Read replicas per region |
| Order DB | PostgreSQL | Large (grows with trades) | 2,000 write / 3,000 read | Primary-replica, single region with async cross-region |
| Account DB | PostgreSQL (EU-primary for GDPR) | Medium | 500 read / 100 write | EU-primary, read replicas in other regions |
| Portfolio DB | PostgreSQL | Medium | 1,000 read / 500 write | Co-located with Order DB initially |

**Bottleneck risk — Order DB write contention**: The monolith's `buy()`/`sell()` operations use JPA/JDBC transactions with row-level locks on `AccountDataBean.balance` and `HoldingDataBean`. Under peak load (10K orders/sec), the Order DB becomes the bottleneck.

**Mitigation**:
- Use optimistic locking (version columns) instead of pessimistic locks
- Partition the Order table by `userID` hash to distribute write load
- Consider CQRS: separate write model (Order Service) from read model (Portfolio Service query)

### 3.3 Kafka Cluster Sizing

| Metric | Value |
|--------|-------|
| Topics | `quote-updates`, `order-events`, `order-completion`, `settlement-batch` |
| Partitions (`quote-updates`) | 12 per region (parallelism for consumers) |
| Partitions (`order-events`) | 24 (keyed by userID for ordering guarantees) |
| Retention | 7 days (order-events), 1 hour (quote-updates) |
| Throughput | ~50K msg/sec peak (quote updates × symbols × regions) |
| Broker count | 3 per region minimum |

**Missing benchmark**: Kafka end-to-end latency under the expected 50K msg/sec load with mTLS enabled must be measured. Confluent reports that a Tier-1 bank achieved sub-5ms p99 at 1.6M msg/sec, but this requires careful tuning of `linger.ms`, `batch.size`, and `acks` configuration.

---

## 4. Scalability Ceilings and Bottleneck Analysis

### 4.1 Identified Scalability Ceilings

| # | Ceiling | Trigger Condition | Impact | Mitigation |
|---|---------|-------------------|--------|------------|
| C1 | **Quote DB connection pool exhaustion** | >20 Quote Service replicas × 20 connections = 400 concurrent connections | DB refuses connections, cascading failures | PgBouncer connection pooler; limit pool to 10/replica |
| C2 | **Order DB write throughput** | >5,000 orders/sec sustained | Transaction queue growth, timeout failures | Partition by user hash; async order completion via Kafka |
| C3 | **Istio control plane memory** | >500 service endpoints | Pilot OOM, config push delays | Sidecar scoping; namespace isolation; consider Istio Ambient mode |
| C4 | **Kafka consumer lag — Market Data** | Consumer processing >5ms/message at 50K msg/sec | Stale market data pushed to clients | Scale consumer group; batch WebSocket pushes |
| C5 | **API Gateway rate** | >100K RPS ingress | Envoy CPU saturation | Multiple ingress gateways; edge CDN for static content |
| C6 | **Cross-region Kafka replication** | Physical network latency >80ms | Quote updates arrive stale in remote regions | Regional Kafka clusters with local producers |
| C7 | **GDPR erasure cascade** | Erasure request touching 6+ services | Long-running saga; risk of partial completion | Async choreography with compensation; idempotent delete operations |

### 4.2 Hot Path Analysis

The critical hot path is: **Client → Gateway → Quote Service → Quote DB/Cache → Client**

This path serves the highest RPS and must be optimized:

1. **Cache hit ratio target**: >95% for `getQuote()`, >80% for `getMarketSummary()`
2. **Connection pooling**: HikariCP with `maximumPoolSize=10`, `connectionTimeout=3000ms`
3. **Serialization**: Use Protocol Buffers for inter-service communication (13.6% faster than JSON for same payload)
4. **JVM tuning**: G1GC with `-XX:MaxGCPauseMillis=15` to avoid GC pauses on the hot path
5. **Readiness probes**: 2s interval, 3 failure threshold — ensures traffic only routes to warm instances

### 4.3 Cold Path Concerns

The **Settlement Adapter** runs on a batch schedule (end-of-day). Performance concern: if it reads the Order DB during peak trading hours, it will contend for read IOPS.

**Mitigation**: Settlement Adapter reads from a read replica, never from the primary. Batch window runs during off-peak hours (after market close).

---

## 5. Strangler Fig Migration — Performance-Aware Sequencing

### 5.1 Migration Phases

Each phase must include performance regression testing before traffic cutover.

#### Phase 1: Quote Service Extraction (Weeks 1-4)
- **Why first**: Highest RPS, read-heavy, stateless-friendly, no transactional coupling to other domains
- **Performance gate**: p99 latency ≤15ms at 10K RPS; throughput ≥50K RPS
- **Benchmark**: JMeter load test comparing monolith vs. microservice at same RPS levels
- **Rollback trigger**: p99 > 25ms or error rate > 0.1%
- **Traffic migration**: Istio VirtualService weighted routing: 10% → 25% → 50% → 100% over 2 weeks

#### Phase 2: Account Service Extraction (Weeks 5-8)
- **Why second**: Low RPS, well-bounded domain, GDPR data locality requirement drives early extraction
- **Performance gate**: Login p99 ≤80ms; must handle 2K concurrent sessions
- **GDPR data residency**: Deploy Account Service exclusively in EU-West region; read replicas (anonymized profiles only) in other regions
- **Benchmark**: Login storm test — 2K simultaneous login requests

#### Phase 3: Portfolio Service Extraction (Weeks 9-12)
- **Why third**: Read-heavy queries over holdings/orders; benefits from CQRS read model
- **Performance gate**: `getHoldings` p99 ≤50ms; `getOrders` p99 ≤50ms
- **Data dependency**: Portfolio reads from both Order and Holding tables. Must implement an async materialized view updated via Kafka events from Order Service.
- **Missing benchmark**: Current monolith latency for `getHoldings()` with 1000+ holdings per user is unknown — must baseline.

#### Phase 4: Order Service Extraction (Weeks 13-20)
- **Why last**: Most complex — transactional writes, JMS→Kafka migration, 2-phase commit
- **Performance gate**: Order placement p99 ≤100ms; order completion p99 ≤200ms; zero lost orders
- **Key risk**: The monolith uses JMS MDBs for async order processing with 2-phase commit. Replacing with Kafka requires exactly-once semantics (Kafka transactions) or idempotent consumers.
- **Benchmark suite**:
  - Sustained throughput: 5K orders/sec for 10 minutes
  - Burst test: 10K orders/sec for 30 seconds
  - Failure injection: Kill 1 of 3 Order Service replicas during load; verify zero message loss
  - Database failover: Promote read replica to primary; measure recovery time and data consistency

#### Phase 5: Market Data Streaming + Settlement Adapter (Weeks 21-26)
- **Performance gate**: Quote update propagation ≤100ms within region; ≤200ms cross-region (relaxed from initial target based on physics constraints)
- **Settlement adapter**: Batch file generation ≤5 minutes for 1M orders; file format validation 100%
- **Benchmark**: Simulate 10K quote updates/sec fan-out to 3 regions; measure p50/p95/p99 consumer latency

### 5.2 Coexistence Architecture During Migration

```
                    ┌─────────────┐
                    │ Istio Ingress│
                    │   Gateway    │
                    └──────┬──────┘
                           │
                    ┌──────┴──────┐
            ┌───────┤ VirtualService├───────┐
            │       │   Router     │       │
            │       └─────────────┘       │
            ▼                              ▼
   ┌────────────────┐           ┌─────────────────┐
   │   Monolith     │           │  Microservices   │
   │  (Liberty)     │           │  (K8s pods)      │
   │                │           │                  │
   │ /quotes ──────►│──route──► │ Quote Service    │
   │ /accounts      │           │ Account Service  │
   │ /orders        │           │ (future phases)  │
   │ /portfolio     │           │                  │
   └────────┬───────┘           └────────┬─────────┘
            │                            │
            ▼                            ▼
   ┌────────────────┐           ┌─────────────────┐
   │  Shared DB     │           │  Service DBs     │
   │  (during       │           │  (after data     │
   │   migration)   │           │   migration)     │
   └────────────────┘           └─────────────────┘
```

**Dual-write risk during migration**: When both monolith and microservice access the same database, there's risk of write conflicts. Mitigate by:
- Phase 1 (Quote Service): Read-only from shared DB; writes still go through monolith
- Phase 4 (Order Service): Use database-level CDC (Debezium) to sync data until cutover is complete

---

## 6. Observability and Performance Monitoring

### 6.1 Required Instrumentation

| Layer | Tool | Key Metrics |
|-------|------|-------------|
| Distributed tracing | OpenTelemetry + Jaeger | Trace duration, span count, cross-service latency |
| Metrics | Prometheus + Grafana | Request rate, error rate, duration (RED), saturation |
| Logging | Fluentd → Elasticsearch | Structured logs with trace IDs |
| Service mesh | Istio telemetry (Kiali) | mTLS handshake time, circuit breaker trips, retry rate |
| Database | pg_stat_statements | Query duration p99, lock wait time, connection pool utilization |
| Kafka | Kafka Exporter | Consumer lag, produce latency, partition skew |
| JVM | Micrometer | GC pause time, heap usage, thread pool saturation |

### 6.2 Performance SLOs

| SLO | Target | Measurement Window | Alert Threshold |
|-----|--------|-------------------|-----------------|
| Quote retrieval p99 | ≤15ms | 5-minute rolling | >20ms for 3 consecutive windows |
| Order placement p99 | ≤100ms | 5-minute rolling | >150ms for 2 consecutive windows |
| Quote streaming latency (intra-region) | ≤100ms | 1-minute rolling | >120ms for 5 consecutive windows |
| Error rate (all services) | ≤0.1% | 5-minute rolling | >0.5% for 1 window |
| Kafka consumer lag (quote-updates) | ≤1000 messages | 1-minute rolling | >5000 messages |
| Database connection pool utilization | ≤80% | 1-minute rolling | >90% for 3 consecutive windows |

### 6.3 Missing Benchmarks Checklist

The following benchmarks **must be established before migration begins**:

1. **Monolith baseline under load**: Run JMeter DayTrader scenario at 1K, 5K, 10K concurrent users. Record p50/p95/p99 for all `TradeServices` operations.
2. **Database query profile**: Capture `pg_stat_statements` for top 20 queries by total time. Identify N+1 queries in `getHoldings()` and `getOrders()`.
3. **JMS throughput**: Measure current MDB processing rate for async orders. This is the floor the Kafka replacement must exceed.
4. **Memory footprint**: Profile the monolith's heap usage under load. Compare against sum of microservice footprints to validate that migration doesn't 3x resource consumption.
5. **Network bandwidth between regions**: Measure actual RTT between US-East, EU-West, APAC data centers. This determines feasibility of the <100ms streaming SLA.
6. **Istio sidecar latency in target cluster**: Deploy a synthetic service pair and measure added latency from Envoy proxy at various RPS levels (1K, 10K, 50K).

---

## 7. Data Strategy — Performance Implications

### 7.1 Database-per-Service Migration

| From (Monolith) | To (Microservice) | Migration Strategy | Performance Impact |
|-----------------|-------------------|-------------------|-------------------|
| `AccountDataBean` + `AccountProfileDataBean` tables | Account Service DB (EU-West) | Bulk export/import during low-traffic window | Read latency increases for non-EU users (+40-80ms for APAC) |
| `QuoteDataBean` table | Quote Service DB (per-region replicas) | CDC with Debezium for live sync | Read latency improves with local replicas |
| `OrderDataBean` table | Order Service DB | Last to migrate; dual-write period | Write latency unchanged; read queries may hit stale replica |
| `HoldingDataBean` table | Portfolio Service DB (materialized view) | Event-sourced from Order events | Eventually consistent; p99 staleness ≤500ms |

### 7.2 GDPR Data Residency — Performance Trade-offs

- EU user account data resides exclusively in EU-West. Non-EU services needing account info must call the Account Service cross-region.
- **Performance impact**: US-East or APAC services calling Account Service in EU-West add 80-180ms per call.
- **Mitigation**: Cache non-PII account data (user preferences, display name) locally. Only PII (address, email, credit card) requires cross-region calls, and these are infrequent (login, profile update).

---

## 8. Resilience Patterns — Performance Trade-offs

### 8.1 Circuit Breakers (Istio DestinationRule)

```yaml
outlierDetection:
  consecutive5xxErrors: 3
  interval: 10s
  baseEjectionTime: 30s
  maxEjectionPercent: 50
```

**Performance trade-off**: Ejecting 50% of endpoints during a partial failure reduces capacity by 50%. Remaining pods must absorb the load. HPA must react within 30-60s to scale up replacements.

**Risk**: If HPA is too slow (e.g., JVM startup time is 15-20s for Liberty), the remaining pods may be overwhelmed. **Mitigation**: Use GraalVM native images or lightweight runtimes (Quarkus) for Quote Service to achieve <2s startup.

### 8.2 Retry and Timeout Configuration

| Service | Timeout | Retries | Retry Budget |
|---------|---------|---------|--------------|
| Quote Service | 5s | 2 (idempotent GETs) | 20% of requests |
| Order Service | 10s | 0 (non-idempotent writes) | 0% |
| Account Service | 8s | 1 | 10% |
| Portfolio Service | 5s | 2 | 20% |

**Performance concern with retries**: At 10K RPS on the Quote Service with 2 retries and 1% error rate, retries add 200 RPS (2% amplification). At 5% error rate, amplification reaches 10% (1K additional RPS). **Retry budgets** cap this at 20% of total requests.

### 8.3 Rate Limiting

| Tier | Limit | Scope |
|------|-------|-------|
| Global | 100K RPS | API Gateway |
| Per-user | 100 RPS | Account token |
| Per-service | 50K RPS | Quote Service |
| Per-service | 10K RPS | Order Service |

---

## 9. Performance Testing Strategy

### 9.1 Test Types

| Test Type | Tool | Frequency | Success Criteria |
|-----------|------|-----------|-----------------|
| Load test | k6 / JMeter | Every deployment | All SLOs met at expected load |
| Stress test | k6 | Weekly | Graceful degradation at 2x expected load |
| Soak test | k6 | Pre-release | No memory leaks or connection leaks over 4 hours |
| Chaos test | Litmus Chaos | Bi-weekly | Circuit breakers trigger correctly; zero data loss |
| Latency profiling | Jaeger | Continuous | No span >50ms in Quote hot path |
| Cross-region latency | Custom probe | Continuous | Streaming SLA met intra-region |

### 9.2 Load Test Scenarios

1. **Market open surge**: Ramp from 0 to 50K RPS over 60 seconds (simulates market opening)
2. **Sustained trading**: 10K orders/sec + 30K quote lookups/sec for 30 minutes
3. **Flash crash**: 100K quote updates/sec for 5 seconds followed by 50K orders/sec for 30 seconds
4. **Region failover**: Kill all pods in US-East; verify EU-West and APAC absorb traffic within 30 seconds
5. **Database failover**: Promote PostgreSQL read replica; measure order processing recovery time

### 9.3 Performance Regression Gate

Every PR/deployment must pass:
- p99 latency within 10% of baseline for all endpoints
- Error rate ≤0.1%
- No new N+1 query patterns (detected via OpenTelemetry span count)
- Memory usage within 20% of baseline after 10-minute soak

---

## 10. Capacity Planning Summary

### 10.1 Resource Comparison: Monolith vs. Microservices

| Resource | Monolith (current) | Microservices (projected) | Overhead Factor |
|----------|-------------------|--------------------------|-----------------|
| CPU cores | 8 (single server) | 23 (min across 3 regions) | 2.9x |
| RAM | 8GB | 36GB (min across 3 regions) | 4.5x |
| DB instances | 1 | 4 per region × 3 = 12 | 12x |
| Network hops per request | 1 (client→server) | 3-4 (client→gateway→service→DB) | 3-4x |
| Ops complexity | Low | High (K8s + Istio + Kafka + multi-region) | Significant |

**Critical trade-off**: The microservices architecture requires ~3-5x more compute resources and ~12x more database instances. This is justified by independent scaling (Quote Service can scale to 20 replicas while Account Service stays at 2) and fault isolation, but the cost must be budgeted.

### 10.2 Cost Projection

| Component | Monthly Cost (estimated) | Notes |
|-----------|------------------------|-------|
| K8s cluster (3 regions) | $15,000-25,000 | Managed K8s (EKS/GKE/AKS) |
| PostgreSQL (12 instances) | $8,000-15,000 | Managed RDS/CloudSQL |
| Kafka (3 regional clusters) | $5,000-10,000 | Managed Kafka (Confluent/MSK) |
| Istio control plane | Included in K8s | CPU/memory overhead only |
| Observability stack | $3,000-5,000 | Managed Prometheus/Grafana or Datadog |
| **Total** | **$31,000-55,000/month** | vs. ~$5,000-10,000 for monolith |

---

## 11. Risk Register — Performance Risks

| # | Risk | Probability | Impact | Mitigation | Monitoring |
|---|------|------------|--------|------------|------------|
| R1 | Istio sidecar adds >5ms latency under load | Medium | High — breaks Quote SLO | Benchmark Istio Ambient mode (no sidecar); fall back to Linkerd | Envoy proxy latency histogram |
| R2 | Kafka consumer lag causes stale market data | Medium | High — regulatory/UX impact | Auto-scale consumer groups; batch processing | Consumer lag metric |
| R3 | Database connection pool exhaustion | High | Critical — cascading failure | PgBouncer; aggressive connection limits; HPA ceiling | Pool utilization metric |
| R4 | JVM cold start during HPA scale-up | Medium | Medium — temporary SLO violation | GraalVM native image for stateless services; pod warm-up | Readiness probe + latency spike correlation |
| R5 | Cross-region streaming >100ms | High | Medium — constraint relaxation needed | Regional Kafka producers; accept 200ms cross-region SLA | Streaming latency percentiles |
| R6 | Order DB write contention at peak | Medium | High — failed trades | Optimistic locking; partitioned tables; CQRS | Lock wait time; transaction retry rate |
| R7 | Retry amplification during partial outage | Low | High — thundering herd | Retry budgets; circuit breakers; exponential backoff | Retry rate vs. error rate correlation |
| R8 | Memory leak in long-lived WebSocket connections (Market Data Streamer) | Medium | Medium — OOM pod restarts | Connection idle timeout; periodic reconnect; heap monitoring | JVM heap trend; pod restart count |

---

## 12. Recommendations and Prioritized Actions

### 12.1 Immediate (Before Migration Starts)

1. **Establish monolith performance baseline** using JMeter DayTrader scripts at 1K/5K/10K users
2. **Measure cross-region network latency** between target data centers to validate streaming SLA feasibility
3. **Profile top 20 database queries** — identify and fix N+1 patterns before they're inherited by microservices
4. **Benchmark Istio sidecar overhead** in target K8s cluster at expected RPS
5. **Define SLO contracts** between all service pairs with documented latency budgets

### 12.2 During Migration

6. **Implement connection pooling (PgBouncer)** from Phase 1 — this is the #1 scalability ceiling
7. **Use gRPC for inter-service communication** — 13.6% latency reduction vs. REST for same payloads
8. **Deploy Redis cache for Quote Service** — target >95% cache hit ratio
9. **Instrument every service with OpenTelemetry** from day one — distributed tracing is essential for debugging cross-service latency
10. **Run load tests in CI/CD pipeline** — every deployment must pass performance regression gate

### 12.3 Post-Migration Optimization

11. **Evaluate Istio Ambient mode** to eliminate sidecar overhead (40-60% network overhead reduction reported with eBPF)
12. **Consider GraalVM native images** for Quote Service to achieve <2s startup and lower memory footprint
13. **Implement adaptive rate limiting** based on real traffic patterns
14. **Optimize Kafka partitioning** based on observed traffic skew across user segments
