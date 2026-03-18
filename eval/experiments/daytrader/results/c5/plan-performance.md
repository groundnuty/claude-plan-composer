# Plan

## DayTrader 7 Monolith-to-Microservices Migration Plan
### Performance, Scalability, and Capacity Lens

**Date**: 2026-03-18
**Focus**: Time behavior, resource utilization, bottleneck identification, and scalability ceilings under expected and peak trading loads

---

## 1. Executive Summary

The DayTrader 7 migration from a Java EE 7 monolith to microservices on Kubernetes/Istio introduces both opportunities and risks from a performance standpoint. The monolith's single JVM collocates compute, avoids network hops between domains, and benefits from shared in-process caches. Decomposition eliminates these advantages while adding sidecar proxy overhead (~3ms p50, ~10ms p99 per Istio hop at 1000 RPS), cross-service serialization cost, and eventual-consistency delays.

The five constraint dimensions (real-time streaming, GDPR, COBOL integration, zero-downtime migration, Kubernetes/Istio) each carry distinct performance implications that compound. A naive decomposition without explicit capacity targets, benchmark gates, and autoscaling boundaries will reproduce monolith bottlenecks at higher operational cost while adding new failure modes.

**Critical finding**: The quote-retrieval path is the highest-volume, most latency-sensitive operation in the system. It must be treated as a first-class performance citizen from day one of decomposition, not retrofitted after migration completes.

---

## 2. Workload Characterization and Baseline

### 2.1 Operation Taxonomy

| Operation | Frequency | Latency Budget | Consistency Requirement |
|-----------|-----------|----------------|------------------------|
| Get Quote | Very High (80–90% of reads) | <50ms p99 | Eventual (seconds stale OK) |
| Account Login/Lookup | High | <200ms p99 | Strong |
| Portfolio View | Medium | <300ms p99 | Near-real-time |
| Place Order (Buy/Sell) | Medium-High at market open/close | <500ms p99 | Strong (ACID) |
| Market Simulation (populate) | Low (batch) | Best-effort | Eventual |
| Order Settlement (COBOL) | Low (batch, EOD) | Minutes | Strong |
| Account Registration | Very Low | <1s p99 | Strong |

### 2.2 Temporal Load Profile

Stock trading systems exhibit sharp, predictable load spikes:

- **Pre-market open** (30 min window): 3–5× baseline quote reads, order queuing
- **Market open** (first 30 min): 8–12× baseline spike — the dominant stress event
- **Midday lull**: ~0.6× baseline
- **Market close** (last 30 min): 5–8× baseline, surge in settlement-bound orders
- **After-hours**: <0.2× baseline, COBOL settlement batch runs
- **Weekend**: Near-zero, maintenance windows available

**Implication**: Autoscaling must be predictive (scheduled HPA pre-scaling), not purely reactive. A cold-start scaling delay of 60–120 seconds during market open is unacceptable.

### 2.3 Missing Benchmarks (Current State)

Before decomposition begins, the following baselines **must** be captured from the monolith:

1. **Throughput ceiling**: Max sustained RPS on Liberty with acceptable p99 latency, by operation type
2. **Database connection pool saturation point**: At what RPS do DB wait times exceed 20ms?
3. **JVM GC profile**: Pause frequency and duration under load (G1GC vs. ZGC baseline)
4. **Memory working set**: Heap usage under sustained peak load — informs pod memory limits
5. **CPU saturation curve**: Where does CPU% vs. throughput degrade non-linearly?
6. **Session data volume**: Size of `HttpSession` objects under peak concurrent users
7. **EJB thread pool exhaustion point**: When does the EJB container queue requests?

**Tooling**: Apache JMeter with the DayTrader built-in trade scenario script, plus Prometheus/Grafana on Liberty metrics endpoint, for 30-minute sustained + spike tests.

---

## 3. Service Decomposition — Performance-First Ordering

### 3.1 Proposed Microservices

```
quote-service          — Real-time quote retrieval and market data streaming
order-service          — Buy/sell order lifecycle, validation, execution
account-service        — User accounts, authentication, GDPR subject of data
portfolio-service      — Positions, P&L, holdings (read-heavy, derived data)
market-sim-service     — Benchmark population, market simulation (non-critical path)
settlement-adapter     — COBOL bridge, EOD settlement orchestration
api-gateway            — Edge routing, rate limiting, auth token validation
```

### 3.2 Extraction Sequence (Performance-Justified)

**Phase 1 — Quote Service (Weeks 1–6)**

Quote retrieval dominates read traffic. Extracting it first gives the biggest horizontal scalability gain while the monolith remains the authority for writes. The strangler fig facade (Istio VirtualService) routes `GET /quote/*` to the new service while all other traffic continues to the monolith.

*Performance targets for go-live of Phase 1*:
- Quote read p99 < 20ms within region (cache hit path)
- Quote read p99 < 80ms within region (cache miss, DB fetch path)
- Intra-region streaming fanout latency < 100ms (multi-DC)
- Horizontal scale: 0→20 replicas within 90 seconds (pre-scaled at market open)

**Phase 2 — Account Service (Weeks 7–12)**

Account lookup accompanies most authenticated operations. Extracting it centralizes the GDPR data boundary (EU data residency). Lower throughput than quote service; correctness over raw speed.

*Performance targets*:
- Login p99 < 150ms (includes JWT issuance)
- GDPR erasure workflow: cascade fan-out < 30 seconds across all services

**Phase 3 — Order Service (Weeks 13–20)**

Highest complexity, strongest consistency requirements. Must maintain ACID semantics for buy/sell. Outbox pattern + Kafka for downstream notification to portfolio/settlement.

*Performance targets*:
- Order placement p99 < 400ms (includes validation, persistence, outbox write)
- Market-open burst: sustain 10× baseline for 10 minutes without queue backup
- Kafka consumer lag for portfolio updates < 500ms during peak

**Phase 4 — Portfolio Service (Weeks 21–26)**

CQRS read model, rebuilt from Kafka events. Cache-heavy.

*Performance targets*:
- Portfolio view p99 < 200ms (Redis cache hit)
- Portfolio view p99 < 500ms (cache miss, event-replay path)

**Phase 5 — Settlement Adapter + Market-Sim (Weeks 27–32)**

Non-critical-path. Settlement is batch; market-sim is load-generation only.

---

## 4. Data Architecture and Database Performance

### 4.1 Database-per-Service Strategy

| Service | Primary Store | Cache Layer | Write Pattern | Read Pattern |
|---------|--------------|-------------|---------------|--------------|
| Quote | PostgreSQL (time-series optimized) | Redis Cluster (TTL: 1s) | Low freq (price updates) | Very high (hot reads) |
| Account | PostgreSQL (EU-geo-replicated) | Redis (session tokens) | Low | Medium |
| Order | PostgreSQL (ACID) | None (consistency-first) | High at peaks | Medium |
| Portfolio | PostgreSQL (read replica) | Redis (materialized view) | Event-driven | High |
| Settlement | PostgreSQL (audit log) | None | Batch | Low |

### 4.2 Connection Pool Sizing

Each microservice pod maintains its own connection pool. With Kubernetes HPA, connection counts scale horizontally:

```
Total DB connections = (pods per service) × (pool size per pod)
```

**Risk**: At 20 quote-service pods × 10 connections = 200 connections to PostgreSQL. With 7 services potentially scaling, peak connection count could reach 500–800. PostgreSQL default `max_connections = 100` is a **hard ceiling**.

**Mitigation**: PgBouncer connection pooler as a sidecar or DaemonSet, targeting transaction-mode pooling. Configure per-service pool: quote-service gets 50 connections total (pooled), order-service gets 30 (strict), others share the remainder.

**Benchmark gate**: Test PostgreSQL + PgBouncer under 500 simultaneous connections with mixed read/write workload before Phase 1 go-live.

### 4.3 Quote Service Cache Architecture

The quote service Redis layer is the most performance-critical component in the system:

```
Quote Read Path:
  Client → Istio Ingress → quote-service pod → Redis Cluster
                                              ↓ (miss)
                                         PostgreSQL → Redis (write-through)
```

- **Redis key**: `quote:{symbol}`, TTL = 1 second (matches quote update frequency)
- **Redis Cluster**: 3 primary + 3 replica shards, 2 availability zones minimum per region
- **Expected cache hit rate**: 95%+ during normal operation (symbols accessed repeatedly)
- **Hot key risk**: Major index stocks (AAPL, GOOG, etc.) will have 10–100× read rate vs. tail symbols. Use Redis Cluster hash tags to distribute; consider local in-process LFU cache (Caffeine) as L1 for the top 100 symbols by access frequency.

**Scalability ceiling without mitigation**: A single Redis primary for a hot symbol can handle ~100,000 read ops/sec. With in-process L1 cache, this extends by ~10×. Monitor keyspace hit rate and eviction events.

### 4.4 Order Service — Write Path Bottleneck

Order placement is synchronous and ACID. The critical path:

```
Client → api-gateway → order-service → PostgreSQL (BEGIN)
                                      → validate (account-service call)
                                      → persist order + outbox event (COMMIT)
                                      → respond to client
                     ← Kafka producer (async, after response)
```

The synchronous call to account-service for validation adds one inter-service network hop (~5ms p50 with Istio). At 1000 orders/sec, this is acceptable. At 5000 orders/sec (market open), the account-service becomes a shared dependency under load.

**Mitigation**: Cache account validation state (account active/suspended status) in the order-service with a 30-second TTL. Reduces cross-service calls by ~90% at peak.

**Scalability ceiling**: PostgreSQL write throughput with ACID semantics tops out at roughly 5,000–10,000 TPS on modern hardware. DayTrader is a benchmark tool, not a real exchange — its order volume should not approach this ceiling. But if it does, sharding by user-account range is the next lever.

---

## 5. Real-Time Streaming Architecture (Multi-DC, <100ms Constraint)

### 5.1 Architecture

```
Price Source (external or market-sim)
  │
  ▼
quote-service (US-East, EU-West, APAC)
  │  ← Kafka MirrorMaker 2 cross-DC replication
  ▼
Kafka Topic: market.quotes (per-region cluster)
  │
  ├── quote-service consumers (local region) → Redis update
  ├── portfolio-service consumers (local region) → P&L update
  └── WebSocket push → connected clients
```

### 5.2 Latency Budget Breakdown for <100ms Intra-Region Target

| Segment | Budget | Notes |
|---------|--------|-------|
| Price source → Kafka produce | 5ms | Kafka linger.ms=1, batch.size=16KB |
| Kafka replication (intra-region) | 5ms | sync replicas=2 |
| Kafka → consumer (quote-service) | 5ms | max.poll.interval.ms tuned |
| Consumer → Redis write | 3ms | Redis pipeline, async |
| Redis → API read | 2ms | Local read |
| **Total intra-region** | **~20ms** | Well within 100ms |
| **Cross-DC (MirrorMaker 2)** | 40–80ms | Physical distance (e.g., US→EU ~90ms RTT) |

**Risk**: Cross-DC replication via MirrorMaker 2 adds 40–80ms of physical network latency (US-East to EU-West physical RTT is ~85ms). Achieving the 100ms budget cross-DC is feasible but requires:
- MirrorMaker 2 deployed in high-throughput mode (`tasks.max` tuned per partition count)
- Kafka producers in source cluster configured: `acks=1` (not `all`) for price data (eventual OK)
- Use `linger.ms=0` or `linger.ms=1` — do not batch cross-DC

**Missing benchmark**: End-to-end latency from price source to regional Redis must be measured with synthetic load at 10,000 quote updates/min before Phase 1 production.

### 5.3 WebSocket Fan-Out Capacity

If the quote service pushes real-time updates to browser clients via WebSocket:

- 10,000 connected clients × 1 update/second = 10,000 WebSocket frames/second per region
- Each quote-service pod can sustain ~2,000–5,000 concurrent WebSocket connections (JVM NIO)
- HPA target: WebSocket connection count custom metric, not CPU

**Scalability ceiling**: WebSocket state is sticky per pod. Istio can route `Upgrade: websocket` to consistent pods using consistent-hash load balancing. But pod restart during HPA scale-down severs connections — clients must implement exponential-backoff reconnect.

---

## 6. Kubernetes Autoscaling Strategy

### 6.1 HPA Configuration by Service

| Service | HPA Metric | Min Replicas | Max Replicas | Scale-Out Threshold |
|---------|-----------|-------------|-------------|---------------------|
| quote-service | Custom: quotes_rps | 3 | 30 | 500 RPS/pod |
| order-service | CPU 60% | 2 | 20 | Also: order queue depth |
| account-service | CPU 50% | 2 | 10 | Also: p99 latency > 200ms |
| portfolio-service | Memory 70% (cache) | 2 | 15 | Cache eviction rate |
| api-gateway | CPU 40%, RPS | 3 | 20 | 1000 RPS/pod |
| settlement-adapter | Manual/scheduled | 1 | 3 | EOD batch window |

### 6.2 Predictive Pre-Scaling (Market Open)

Standard HPA reacts to observed load — but market open spikes happen faster than the HPA reaction loop (default 15-second scrape interval + 60-second stabilization window = up to 75 seconds of under-provisioning at peak).

**Solution**: Kubernetes CronJob triggers pre-scaling 10 minutes before market open:
```bash
# 09:20 ET daily (40 min before market open)
kubectl scale deployment quote-service --replicas=15
kubectl scale deployment order-service --replicas=10
```

After market-open spike subsides (~10:00 ET), HPA regains control and scales down.

### 6.3 Cluster Autoscaler Configuration

- Node pool: Separate node pools for latency-sensitive (quote, order) and batch (settlement, market-sim) workloads
- Latency-sensitive pool: `--scale-down-delay-after-add=10m` (avoid premature scale-down after market-open surge)
- Node instance type: CPU-optimized, 8–16 vCPUs per node
- Pod topology spread: anti-affinity for quote-service replicas across AZs

### 6.4 VPA for Right-Sizing

Run VPA in recommendation mode for 4 weeks before switching to auto mode. Expected findings:
- Order-service pods likely over-provisioned on memory (JVM heap tuning needed)
- Quote-service pods likely CPU-bound at peak (needs larger CPU request to avoid throttling)

---

## 7. Istio Service Mesh — Performance Impact

### 7.1 Sidecar Proxy Overhead

At the measured Istio baseline (1000 RPS, 16 connections):
- p50 added latency: **3ms per hop**
- p99 added latency: **10ms per hop**

For a quote read traversing: `client → ingress → api-gateway → quote-service → Redis`

That's 2 Istio hops (ingress + service-to-service). Worst case p99 addition: **20ms**. This fits within the 80ms budget for quote reads but leaves only 60ms for actual application logic and Redis I/O.

**Optimization**: Enable `meshConfig.accessLogFile: ""` (disable access logging in production Envoy) to reduce per-request overhead. Access logs are 3–5% of Envoy CPU at high RPS.

### 7.2 Circuit Breaker Configuration

Istio DestinationRule circuit breakers must be tuned per service, not left at defaults:

```yaml
# order-service → account-service dependency
trafficPolicy:
  connectionPool:
    tcp:
      maxConnections: 100
    http:
      http2MaxRequests: 1000
      pendingHttpRequests: 100     # queue depth before circuit opens
  outlierDetection:
    consecutive5xxErrors: 5        # open after 5 consecutive errors
    interval: 10s
    baseEjectionTime: 30s
    maxEjectionPercent: 50        # eject at most 50% of endpoints
```

**Missing configuration**: Default Istio circuit breakers use `consecutive5xxErrors: 5` with `interval: 1m` — far too slow for a trading system. Market-open failures should trigger within 10 seconds, not 1 minute.

### 7.3 Distributed Tracing Sampling Rate

At 10,000 RPS, 100% trace sampling generates ~10,000 traces/second — this creates significant overhead in both Envoy (trace serialization) and the trace backend (Jaeger/Tempo ingestion).

**Recommended sampling strategy**:
- Normal operation: 1% trace sampling
- Canary deployments (strangler fig transition): 10% sampling
- Incident investigation: 100% sampling (triggered via header `x-force-trace: 1`)
- Always-sample: errors, p99+ latency outliers (tail-based sampling via OpenTelemetry Collector)

---

## 8. Strangler Fig Migration — Performance During Transition

### 8.1 Dual-Write / Dual-Read Overhead

During the transition period, the strangler fig proxy layer adds latency and complexity:

```
Client → Istio VirtualService (header-based routing)
         ├── [weight=90] → Monolith (Liberty)
         └── [weight=10] → New Microservice
```

The routing decision itself adds <1ms. The overhead comes from:
1. **Shadow traffic mode** (read verification): Duplicate requests to both old and new, compare responses. CPU doubles temporarily.
2. **Data synchronization**: During transition, changes in the monolith's DB must propagate to the microservice's DB (Change Data Capture via Debezium). This adds a replication lag of 50–500ms.

### 8.2 Canary Traffic Progression

| Phase | Monolith % | New Service % | Duration | Gate Criteria |
|-------|-----------|--------------|----------|---------------|
| Shadow | 100% | 0% (dark) | 1 week | Response equivalence >99.9% |
| Canary 1 | 90% | 10% | 3 days | p99 ≤ monolith p99 × 1.1 |
| Canary 2 | 50% | 50% | 3 days | p99 ≤ monolith p99 × 1.05 |
| Full | 0% | 100% | — | p99 ≤ monolith p99 |

**Gate criteria are performance-enforced**: Automated rollback if p99 exceeds threshold. Flagger (or Argo Rollouts) configured with Prometheus-based analysis templates.

### 8.3 Database Migration Performance

When cutting over from the shared monolith DB to service-owned DBs:

1. **Debezium CDC**: Capture changes from monolith DB → Kafka → target DB. Lag during initial snapshot of large tables (orders history could be millions of rows) may take hours. Schedule during off-peak.
2. **Index-rebuild cost**: Target DB schema may differ from monolith. Index creation on large tables is I/O intensive — do it during business hours with `max_parallel_maintenance_workers=2` to avoid I/O saturation.
3. **Cutover window**: The final cutover (stop writes to monolith DB, verify lag=0, switch writes to new DB) targets a 5-minute window during the lowest-traffic period (Sunday 02:00 ET).

---

## 9. COBOL Settlement Adapter — Batch Performance

### 9.1 Adapter Architecture

```
order-service
  │ (Kafka: orders.settled topic, EOD batch)
  ▼
settlement-adapter (Kubernetes Job, nightly)
  │
  ├── Consume settled orders from Kafka (since last run)
  ├── Format → fixed-width flat file (COBOL input format)
  ├── SFTP → COBOL system
  ├── Wait for COBOL output file (polling or push)
  ├── Parse output → update order-service via API
  └── Emit settlement-complete events → Kafka
```

### 9.2 Performance Constraints

- **File size**: A full day's orders (worst case: 500,000 orders) as fixed-width records at ~200 bytes each = 100MB file. SFTP transfer at 100Mbps = ~8 seconds. Acceptable.
- **COBOL batch window**: Settlement runs nightly. The adapter must not begin file generation until after market close. A Kubernetes CronJob at 18:00 ET handles this.
- **Retry behavior**: COBOL system unavailability should trigger exponential backoff (15min, 30min, 60min) with alert at 2 hours. Settlement must complete before pre-market at 04:00 ET.
- **Reconciliation latency**: After COBOL output returns, order-service portfolio updates must propagate within 10 minutes (batch consumer, not real-time critical).

### 9.3 Missing Benchmark

- **COBOL throughput**: What is the COBOL system's maximum settlement records/hour? If it cannot process 500,000 records overnight, the adapter must chunk the file and batch by symbol or account range.

---

## 10. GDPR Erasure — Performance of Right-to-Erasure Cascade

GDPR Article 17 requires erasure within 1 month. The cascade performance matters for operational throughput, not user-facing latency.

### 10.1 Erasure Fan-Out Design

```
GDPR request received → account-service
  │
  ├── Pseudonymize account record (retain for audit, replace PII with hash)
  ├── Publish: user.erasure.requested (Kafka, key=userId)
  │
  ├── order-service consumer: pseudonymize user fields in order history
  ├── portfolio-service consumer: delete portfolio records
  ├── quote-service consumer: no user data — no action
  └── settlement-adapter consumer: redact user fields in settlement log
  │
  └── Publish: user.erasure.complete (after all consumers ACK)
```

### 10.2 Performance Concerns

- **Order history volume**: A user with 10 years of trading history may have 100,000+ order records. Batch UPDATE with pseudonymization should be chunked (1,000 records/transaction) to avoid long-running transactions blocking table access.
- **Expected duration**: Full erasure cascade for a heavy user: 5–30 minutes. This is acceptable given the 1-month legal deadline.
- **EU data residency enforcement**: Account-service instances in EU-West are the authority for EU user data. Non-EU services that received derived data (e.g., APAC portfolio-service received EU user's portfolio replication) must also participate in the erasure cascade. Kafka topic partitioning by `userId.region` ensures EU erasure events are consumed by all regional instances.

---

## 11. API Gateway — Rate Limiting and Edge Performance

### 11.1 Rate Limiting Strategy

| Client Type | Limit | Window | Action on Exceed |
|------------|-------|--------|-----------------|
| Anonymous | 10 req/s | 1s sliding | 429, retry-after header |
| Authenticated user | 100 req/s | 1s sliding | 429 |
| Internal service | Unlimited (mesh-internal) | — | — |
| Market data feed | 500 req/s | 1s | 429 with backoff |

Rate limiting state stored in Redis (token bucket per user). At 50,000 concurrent users, Redis rate-limit key set is 50,000 entries — trivial memory footprint.

### 11.2 TLS Termination

TLS handshake cost at the ingress gateway: ~1–5ms for TLS 1.3 with session resumption. Configure `ssl_session_cache` with `ssl_session_timeout 10m` to amortize across repeated connections from the same client. At 10,000 RPS, new TLS handshakes should be <5% of connections (keep-alive + HTTP/2 multiplexing).

---

## 12. Observability for Performance

### 12.1 Golden Signal Dashboards (per Service)

Every service must export and dashboard:
- **Latency**: p50, p95, p99, p999 by operation
- **Traffic**: RPS in/out
- **Errors**: 4xx/5xx rate, circuit-breaker open events
- **Saturation**: CPU%, memory%, connection pool utilization, queue depth

### 12.2 SLOs and Error Budgets

| Service | Availability SLO | Latency SLO |
|---------|-----------------|------------|
| quote-service | 99.95% | p99 < 80ms |
| order-service | 99.99% | p99 < 400ms |
| account-service | 99.99% | p99 < 200ms |
| portfolio-service | 99.9% | p99 < 500ms |
| settlement-adapter | 99.5% (batch) | EOD complete by 04:00 ET |

SLO burn rate alerts: 2% burn rate over 1 hour triggers page; 5% burn rate triggers incident.

### 12.3 Load Testing Integration

Performance regression gates must be automated in CI/CD:

1. **Pre-merge**: Synthetic load test (JMeter, k6) against staging — 5-minute ramp to 150% of target RPS
2. **Post-deploy canary**: Automated p99 comparison (new vs. previous) via Prometheus query
3. **Weekly**: Full 30-minute soak test at 200% target load against production-like environment
4. **Quarterly**: Chaos engineering (pod kill, network partition) under load — verify circuit breakers and graceful degradation

---

## 13. Identified Bottlenecks and Scalability Ceilings

### 13.1 High-Risk Bottlenecks

| Bottleneck | Component | Risk Level | Mitigation |
|-----------|-----------|-----------|------------|
| PostgreSQL connection exhaustion | All services | **Critical** | PgBouncer, enforce pool limits |
| Quote Redis hot-key | quote-service | **High** | In-process L1 cache (Caffeine) |
| HPA reaction time at market open | quote, order | **High** | Predictive pre-scaling CronJob |
| Istio sidecar overhead on quote path | quote-service | **Medium** | Access log disable, mTLS offload |
| Kafka consumer lag at market surge | order→portfolio | **Medium** | Partition count tuning, consumer group scaling |
| COBOL file size growth | settlement-adapter | **Medium** | Chunked file batching |
| Cross-DC quote lag >100ms | Multi-region | **Medium** | MirrorMaker 2 tuning, linger.ms=0 |
| WebSocket connection loss at scale-down | quote-service | **Medium** | Consistent-hash LB, graceful drain |
| GDPR cascade blocking long transactions | order-service | **Low** | Chunked pseudonymization |

### 13.2 Absolute Scalability Ceilings

1. **PostgreSQL ACID ceiling**: ~5,000–10,000 TPS per instance for order writes. Sharding required beyond this.
2. **Kafka topic partition ceiling**: Number of parallel consumer instances = number of partitions. Set partitions for `orders` topic to 30 at creation (cannot reduce later).
3. **Redis single-node throughput**: ~100,000 ops/sec per primary shard. With 3-shard cluster: ~300,000 ops/sec aggregate.
4. **Kubernetes node pool ceiling**: Each node pool has a hard quota. Set cluster autoscaler max nodes conservatively (e.g., 50 nodes × 8 vCPUs = 400 vCPUs) and alert at 70% usage.
5. **JVM cold-start**: Each new pod takes 15–30 seconds to reach full request-handling capacity (JVM JIT warm-up). Quarkus native or GraalVM native image reduces this to <1 second but requires build pipeline changes.

---

## 14. Risk Mitigation for Performance During Migration

| Risk | Probability | Impact | Mitigation |
|------|------------|--------|------------|
| New service slower than monolith at canary | Medium | High | Automated rollback gate on p99 |
| Shared DB becomes bottleneck during dual-write | High | Medium | Read replica routing, connection quotas |
| Istio upgrade breaks performance profile | Medium | Medium | Version pin, benchmark before upgrade |
| COBOL adapter misses EOD deadline | Low | High | Mock COBOL in staging, retry budget |
| Redis cluster split-brain during maintenance | Low | High | Redis Sentinel, circuit breaker on cache miss surge |
| Market data latency spike during DC failover | Medium | Medium | Regional read caches, stale-while-revalidate |

---

## 15. Implementation Sequencing Summary

```
Weeks 1–3:    Baseline benchmarking (monolith) — establish all KPIs
Weeks 4–6:    Kubernetes cluster + Istio setup, observability stack
Weeks 7–12:   Phase 1 — Quote Service (strangler fig, shadow → canary → full)
Weeks 13–18:  Phase 2 — Account Service + GDPR data boundary
Weeks 19–26:  Phase 3 — Order Service (highest risk, most careful canary)
Weeks 27–32:  Phase 4 — Portfolio Service (CQRS read model)
Weeks 33–36:  Phase 5 — Settlement Adapter + Market Sim
Weeks 37–40:  Monolith decommission, full performance validation
```

Each phase gate requires: load test results meeting SLO targets, zero open P1 bugs, p99 within 10% of baseline.

---

## 16. Key Recommendations

1. **Benchmark first**: Do not start decomposition without monolith baselines. Without a performance baseline, you cannot prove the migration improved anything.
2. **Quote service is the critical path**: It must be extracted first, built for horizontal scale, with a local L1 cache (Caffeine) + L2 (Redis) architecture before any other service.
3. **Pre-scale for market open**: HPA is reactive; trading systems need predictive scaling. Implement CronJob-driven pre-scaling at T-10 minutes.
4. **PgBouncer is non-negotiable**: Without connection pooling, PostgreSQL will be overwhelmed by the multiplied connection count from pod autoscaling.
5. **Tune Istio before production**: Disable access logging, set sensible circuit breaker intervals (10s not 1m), and budget for 10–20ms of mesh overhead.
6. **Kafka partition sizing**: Set partitions at creation based on 5-year growth projection. For `market.quotes`: 60 partitions (20 per region). For `orders`: 30 partitions. You cannot reduce partitions after creation.
7. **GDPR erasure is a batch performance problem**: Design chunked pseudonymization from day one. Do not implement record-by-record deletion under a lock.

---

## Self-Assessment

### 1. Blind Spots

1. **Security and AuthN overhead**: This analysis treated authentication token validation (JWT, mTLS) as a rounding error on latency. In practice, distributed JWT validation across every service-to-service call, SPIFFE/SPIRE identity, and mTLS handshake cost may add measurable latency and CPU overhead at high RPS — especially in the API gateway and account-service. The cryptographic cost of TLS 1.3 session establishment was mentioned but not deeply profiled.

2. **Developer experience and deployment velocity impact**: The plan is entirely focused on runtime performance. It does not address the performance of the *development cycle* itself — how long it takes a team to deploy, test, and validate changes across 7 microservices versus 1 monolith. Deployment pipeline latency (build times, test times, image push times) directly affects mean-time-to-recovery (MTTR) during incidents. A slower deployment cycle is a form of performance degradation in incident response.

3. **Network egress cost and bandwidth throttling**: Cloud provider network egress fees between AZs and across regions can become significant at high quote update rates. Multi-region Kafka MirrorMaker 2 replication at 10,000 updates/minute × 200 bytes = 2MB/min = ~3GB/day per DC pair. While not operationally crippling, this has cost and network bandwidth implications that were not modeled.

### 2. Low Confidence Areas

1. **COBOL system throughput**: The settlement adapter design assumes the COBOL system can process 500,000 records per nightly batch. This is entirely unverified. COBOL mainframe batch processing varies enormously (from 10,000 to 10,000,000 records/hour depending on the system). If the COBOL system is the bottleneck, the entire EOD settlement timeline must be re-planned.

2. **Cross-DC latency budget for <100ms**: The analysis shows the budget is achievable (~20ms intra-region, ~80ms cross-DC) but the numbers are theoretical. Real physical latency between US-East and EU-West data centers on commodity cloud infrastructure varies between 70–120ms depending on provider and routing. The 100ms budget may be marginal and should be validated with actual network probes before committing to it in SLAs.

3. **JVM warm-up behavior of new microservices**: The recommendation to use pre-scaling assumes pods warm up quickly. If the order-service or account-service has a JVM warm-up time of 30–60 seconds (JIT compilation of hot paths), pre-scaling at T-10 minutes may still leave a performance cliff at market open during the first 30–60 seconds. Native compilation (Quarkus/GraalVM) is recommended but was not quantified.

### 3. Suggestions for Other Analytical Perspectives

1. **Security perspective**: Examine the threat model of the multi-region data flow — particularly whether market data streaming exposes any side-channel for front-running (where knowing a quote update is in-flight 50ms before it appears in a region could be exploitable). Also examine the COBOL SFTP bridge as a high-value attack surface with poor audit logging.

2. **Maintainability/operations perspective**: Evaluate the operational complexity ceiling — 7 services × 3 regions × 2 environments = 42 deployment targets. Assess whether the team has the organizational maturity (on-call rotation, runbook coverage, incident management tooling) to operate this at scale. Conway's Law suggests the org structure must mirror the service architecture.

3. **Data consistency perspective**: Examine the eventual consistency windows more carefully — particularly: (a) what happens when a user places an order and immediately views their portfolio before the Kafka event has propagated? (b) what is the user-visible impact of a Kafka consumer lag spike during market-open? The performance plan treats consistency as a constraint but does not model the user experience impact of consistency violations.

---

*Sources consulted: [WASdev/sample.daytrader7](https://github.com/WASdev/sample.daytrader7), [Istio Performance Best Practices](https://istio.io/latest/blog/2019/performance-best-practices/), [Istio AKS Scaling](https://learn.microsoft.com/en-us/azure/aks/istio-scale), [Kafka Latency Numbers](https://dev.to/david_kjerrumgaard_d31d7e/latency-numbers-every-data-streaming-engineer-should-know-h91), [CQRS Event Sourcing FinTech](https://dev.to/lukasniessen/event-sourcing-cqrs-and-micro-services-real-fintech-example-from-my-consulting-career-1j9b), [Strangler Fig on GKE](https://oneuptime.com/blog/post/2026-02-17-how-to-implement-the-strangler-fig-pattern-to-migrate-monoliths-to-microservices-on-gke/view), [COBOL to Microservices](https://dev.to/semperfitodd/from-mainframe-to-microservice-modernizing-cobol-data-processing-blf), [HPA vs VPA 2025](https://scaleops.com/blog/hpa-vs-vpa-understanding-kubernetes-autoscaling-and-why-its-not-enough-in-2025/)*
