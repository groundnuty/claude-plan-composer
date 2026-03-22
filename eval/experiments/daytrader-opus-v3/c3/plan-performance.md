# Plan

## DayTrader 7 Monolith-to-Microservices Migration: Performance & Scalability Assessment

---

## 1. Executive Summary

This document evaluates the performance implications of decomposing DayTrader 7—a Java EE 7 benchmark application—into independently deployable microservices on Kubernetes with Istio. It identifies bottlenecks, missing benchmarks, scalability ceilings, and provides concrete capacity planning guidance across each proposed service, the service mesh layer, data tier, and cross-cutting infrastructure.

---

## 2. Service Decomposition — Performance View

### 2.1 Proposed Services and Their Performance Profiles

| Service | Hot Path? | Latency SLA | Expected Steady-State RPS | Peak RPS (3× burst) | CPU Profile | Memory Profile |
|---|---|---|---|---|---|---|
| **Quote Service** | Yes | <20 ms p99 within region | 10,000 | 30,000 | CPU-bound (serialization, cache lookups) | Moderate (in-memory quote cache ~500 MB per region) |
| **Order Service** | Yes | <100 ms p99 | 2,000 | 8,000 | Mixed (validation + DB writes) | Low–Moderate |
| **Account Service** | No | <200 ms p99 | 500 | 1,500 | I/O-bound (DB reads) | Low |
| **Portfolio (Holdings) Service** | Warm | <150 ms p99 | 1,000 | 4,000 | I/O-bound (joins across holdings + quotes) | Low |
| **Market Simulation Service** | Background | N/A (batch-driven) | 50 | 200 | CPU-bound (random walk generation) | Low |
| **Settlement Adapter** | Batch | End-of-day SLA | <1 (batch file) | N/A | I/O-bound (file generation, FTP) | Low |

### 2.2 Critical Observation: Latency Budget Allocation

The 100 ms latency budget for real-time quote updates across 3 regions must be decomposed:

| Segment | Budget |
|---|---|
| Quote Service internal processing | 5 ms |
| Istio sidecar proxy (both hops) | 6–10 ms |
| Intra-region network (pod-to-pod) | 1–2 ms |
| Cross-region replication (US-East → EU-West) | 70–80 ms (physical constraint) |
| Serialization / deserialization | 2–3 ms |
| **Total** | **84–100 ms** |

**Risk: Near-zero headroom.** Cross-region replication from US-East to EU-West alone consumes 70–80 ms. APAC is worse (~120–150 ms from US-East). This means the quote streaming architecture **cannot** use synchronous replication from a single source.

**Mitigation:** Each region must operate an independent quote ingestion pipeline (Kafka topic per region with local consumers) rather than replicate from a primary region. Market data should be fanned out at the source or via a global Kafka cluster with region-local consumers.

---

## 3. Data Strategy — Performance Implications

### 3.1 Database Decomposition Impact

The monolith uses a single relational database with 5 JPA entity tables: `accountejb`, `accountprofileejb`, `holdingejb`, `orderejb`, `quoteejb`. These have foreign key relationships (Order → Account, Order → Quote, Order → Holding, Holding → Account, Holding → Quote).

**Breaking these relationships introduces distributed query overhead:**

| Query Pattern (Monolith) | Microservice Equivalent | Latency Impact |
|---|---|---|
| `SELECT ... FROM orderejb JOIN quoteejb` (single DB) | Order Service → gRPC call to Quote Service | +5–15 ms per call |
| Portfolio view with holdings + current prices | Portfolio Service → fan-out to Quote Service for N symbols | +20–50 ms for 20-holding portfolio |
| Account summary with open orders | Account Service → Order Service aggregation | +10–25 ms |

**Bottleneck: Portfolio fan-out.** A user with 50 holdings triggers 50 quote lookups. Without batching, this is 50 sequential or parallel network calls.

**Required benchmark (missing):** Measure baseline monolith portfolio page load time vs. microservice equivalent with batch quote API. Target: <2× degradation.

### 3.2 Per-Service Database Sizing

| Service | Database | Estimated Size (10M users) | IOPS Profile | Connection Pool |
|---|---|---|---|---|
| Quote Service | Redis (primary) + PostgreSQL (persistence) | Redis: 2 GB (10K symbols × 200B), PG: 500 MB | 30K reads/s, 100 writes/s | Redis: 200 conns, PG: 20 conns |
| Order Service | PostgreSQL | 50 GB (100M orders) | 4K writes/s peak, 2K reads/s | 100 conns per replica |
| Account Service | PostgreSQL (EU: separate instance for GDPR) | 10 GB | 500 reads/s, 100 writes/s | 50 conns |
| Portfolio Service | PostgreSQL | 20 GB (50M holdings) | 2K reads/s, 500 writes/s | 80 conns |
| Market Simulation | In-memory + Kafka | Negligible | N/A | N/A |

### 3.3 GDPR Data Residency — Performance Cost

EU user data must reside in EU-West. This introduces:

- **Geo-routing overhead:** Every request must be classified (EU vs. non-EU user) before routing. Add 1–3 ms for a JWT claim check or session lookup.
- **Cross-region order processing:** If an EU user submits an order and the Order Service primary is in US-East, the write must be routed to the EU-West Order Service instance. This adds 70–80 ms of latency.
- **Recommendation:** Deploy full Order and Account service replicas in EU-West with local databases. Use Istio locality-aware routing to pin EU users to EU-West instances. This avoids cross-region write penalties but requires eventual consistency for global reporting.

**Missing benchmark:** Measure end-to-end order placement latency for EU users under both geo-routed and local-primary configurations.

---

## 4. Service Mesh (Istio) — Performance Overhead

### 4.1 Measured Istio Overhead (from Istio documentation)

| Metric | Value |
|---|---|
| p50 latency added per hop | 3 ms (at 1000 RPS) |
| p99 latency added per hop | 10 ms (at 1000 RPS) |
| CPU per sidecar (2 worker threads) | 0.20 vCPU at 1000 RPS |
| Memory per sidecar | 60 MB |
| mTLS overhead (latency increase) | +166% for Istio with classic sidecars |

### 4.2 Projected Mesh Tax for DayTrader

A typical user request (e.g., buy order) traverses: Ingress Gateway → Order Service → Quote Service → Account Service → back. That's ~4 mesh hops.

| Scenario | Added Latency (p99) | Added CPU (all sidecars) |
|---|---|---|
| Quote lookup (1 hop) | 10 ms | 0.20 vCPU |
| Buy order (4 hops) | 40 ms | 0.80 vCPU |
| Portfolio page (1 + N fan-out) | 10 + 10 ms | 0.40 vCPU |

**Scalability ceiling:** At 30,000 RPS (quote service peak), each sidecar consuming 0.20 vCPU at 1000 RPS means **6 vCPU just for sidecar proxies** on the Quote Service pod fleet. With 10 replicas, that's 0.6 vCPU per pod dedicated to Envoy.

**Recommendation:** Consider Istio Ambient Mesh (ztunnel-based, no sidecars) for the Quote Service. Benchmarks show mTLS latency increase of only 8% vs. 166% for sidecar mode. This recovers ~35 ms on the order processing path.

### 4.3 Circuit Breaker Tuning

| Service | Max Connections | Max Pending Requests | Max Retries | Outlier Detection (consecutive 5xx) |
|---|---|---|---|---|
| Quote Service | 1000 | 500 | 1 (idempotent reads) | 3 errors → 30s ejection |
| Order Service | 500 | 200 | 0 (non-idempotent writes) | 5 errors → 60s ejection |
| Account Service | 200 | 100 | 2 | 3 errors → 30s ejection |
| Portfolio Service | 300 | 150 | 2 | 3 errors → 30s ejection |

**Missing benchmark:** Load test circuit breaker behavior under cascading failure. Specifically: what happens to order completion rate when Quote Service is degraded (>500 ms latency)? The circuit breaker should open and the Order Service should use stale quote prices from a local cache, not block.

---

## 5. Real-Time Streaming — Capacity Planning

### 5.1 Kafka Cluster Sizing for Quote Distribution

Assumptions: 10,000 symbols, updates every 1 second per symbol during market hours.

| Parameter | Value |
|---|---|
| Message rate | 10,000 msg/s |
| Message size | ~200 bytes (symbol, price, volume, timestamp) |
| Throughput | 2 MB/s inbound |
| Replication factor | 3 (within region) |
| Total write throughput (with replication) | 6 MB/s per region |
| Partitions | 50 (hash by symbol, ensures ordering per symbol) |
| Consumer groups per region | 3 (Quote Service replicas, WebSocket broadcaster, analytics) |
| Consumer throughput | 6 MB/s per consumer group = 18 MB/s read |

**Kafka cluster per region:** 3 brokers, each with 4 vCPU, 16 GB RAM, 500 GB SSD. This handles 10× the steady-state load (headroom for 100K symbols or sub-second updates).

### 5.2 WebSocket Fan-Out

For real-time streaming to clients:

| Parameter | Value |
|---|---|
| Concurrent WebSocket connections per region | 50,000 (estimated) |
| Updates per connection | 10/s (user watches ~10 symbols) |
| Total outbound messages | 500,000 msg/s per region |
| Bandwidth | 100 MB/s outbound |

**Bottleneck:** A single WebSocket gateway pod cannot handle 500K msg/s. Need 10–20 gateway pods per region, each handling 25K–50K connections.

**Missing benchmark:** Measure actual WebSocket gateway throughput per pod (CPU/memory/network) with realistic message sizes. Java-based WebSocket servers on Liberty typically handle 10K–30K concurrent connections per instance.

### 5.3 Cross-Region Latency Matrix

| Route | Expected Latency | Within 100 ms Budget? |
|---|---|---|
| US-East ↔ US-East (intra-region) | 1–5 ms | Yes |
| US-East → EU-West | 70–85 ms | Marginal |
| US-East → APAC (Tokyo) | 120–160 ms | **No** |
| EU-West → APAC | 180–220 ms | **No** |

**Critical finding:** The 100 ms latency SLA is **physically impossible** for APAC if quote data originates from US-East. Each region must have a local Kafka cluster receiving market data independently, or use a global Kafka cluster with MirrorMaker 2 and accept 150–200 ms lag for APAC.

**Recommendation:** Negotiate APAC latency SLA to <200 ms, or deploy market data ingestion endpoints in each region.

---

## 6. Legacy COBOL Settlement Adapter — Performance Considerations

### 6.1 Batch File Generation

| Parameter | Value |
|---|---|
| Daily trade volume (peak) | 500,000 trades |
| Fixed-width record size | ~500 bytes |
| Total file size | 250 MB |
| Generation time target | <15 minutes |
| Required throughput | ~280 KB/s (easily achievable) |

**No performance bottleneck** for file generation. However:

### 6.2 Risks

- **Data consistency window:** The adapter must query completed orders from the Order Service database. If orders are still being written while the batch job runs, the adapter may miss trades or double-count.
- **Mitigation:** Use a "settlement cutoff" timestamp. Orders completed before cutoff are included; orders after cutoff go to the next batch. Implement as a database snapshot read (PostgreSQL `SERIALIZABLE` or `REPEATABLE READ` isolation level).
- **Missing benchmark:** Measure query time for extracting 500K order records with joins to account and quote data. On a properly indexed PostgreSQL instance, this should complete in <60 seconds, but must be validated under production data volumes.

---

## 7. Kubernetes Resource Planning

### 7.1 Pod Specifications per Service

| Service | Replicas (steady) | Replicas (peak) | CPU Request | CPU Limit | Memory Request | Memory Limit | HPA Target |
|---|---|---|---|---|---|---|---|
| Quote Service | 5 | 15 | 500m | 2000m | 512 Mi | 1 Gi | 60% CPU |
| Order Service | 3 | 10 | 500m | 2000m | 512 Mi | 1 Gi | 70% CPU |
| Account Service | 2 | 5 | 250m | 1000m | 256 Mi | 512 Mi | 70% CPU |
| Portfolio Service | 3 | 8 | 250m | 1000m | 256 Mi | 512 Mi | 70% CPU |
| Market Simulation | 1 | 2 | 500m | 1000m | 256 Mi | 512 Mi | N/A (manual) |
| Settlement Adapter | 1 | 1 | 250m | 500m | 256 Mi | 512 Mi | N/A (CronJob) |
| WebSocket Gateway | 10 | 20 | 1000m | 4000m | 1 Gi | 2 Gi | Connection count |
| Istio Ingress GW | 3 | 6 | 1000m | 2000m | 512 Mi | 1 Gi | 60% CPU |

### 7.2 Cluster Sizing (per region)

| Resource | Steady State | Peak |
|---|---|---|
| Total CPU requests | 18.75 vCPU | 56.5 vCPU |
| Total memory requests | 11 Gi | 30 Gi |
| Node count (8 vCPU, 32 Gi nodes) | 4 nodes | 10 nodes |
| Istio sidecar overhead (CPU) | +4 vCPU | +10 vCPU |
| Istio sidecar overhead (memory) | +1.5 Gi | +3.5 Gi |

**Scalability ceiling:** Cluster autoscaler must provision new nodes within 2–3 minutes. If peak load arrives faster (flash crash scenario), pre-warm node pools to 7 nodes minimum.

### 7.3 HPA Responsiveness

| Parameter | Value | Rationale |
|---|---|---|
| HPA sync period | 15 s (default) | Acceptable for gradual ramp |
| Scale-up stabilization window | 0 s | Fast reaction to burst |
| Scale-down stabilization window | 300 s | Prevent flapping |
| Custom metric: order queue depth | >100 pending | Scale Order Service on backpressure, not just CPU |

**Missing benchmark:** Measure time from load spike to new pod serving traffic. Expected: 30–90 seconds (image pull + JVM startup + readiness probe). For Java services on Liberty, JVM warmup can take 15–30 seconds. Consider GraalVM native images for the Quote Service to achieve <2 s startup.

---

## 8. Distributed Tracing & Observability — Performance Tax

### 8.1 OpenTelemetry Overhead

| Configuration | CPU Overhead | Latency Overhead | Data Volume |
|---|---|---|---|
| 100% trace sampling | 3–5% CPU | 1–2 ms per span | 50 GB/day at 15K RPS |
| 10% sampling (head-based) | <1% CPU | <0.5 ms per span | 5 GB/day |
| Adaptive sampling (tail-based) | 2–3% CPU | 1 ms per span | 10 GB/day (captures all errors) |

**Recommendation:** Use tail-based sampling in production. Always capture traces for requests >p95 latency or with errors. Sample 10% of normal requests.

### 8.2 Health Check Frequency

| Probe | Interval | Timeout | Failure Threshold |
|---|---|---|---|
| Liveness (HTTP /health/live) | 10 s | 3 s | 3 (restart after 30 s) |
| Readiness (HTTP /health/ready) | 5 s | 3 s | 2 (remove from LB after 10 s) |
| Startup (HTTP /health/started) | 5 s | 3 s | 24 (allow 120 s for JVM startup) |

Each health check is a lightweight HTTP call, but at 40+ pods with 5 s intervals, that's 8 RPS of health traffic to each service. Negligible.

---

## 9. Migration Sequencing — Performance-Aware Ordering

### Phase 1: Extract Quote Service (Weeks 1–6)

**Why first:** Highest traffic, read-only, no transactional coupling to other entities. Easiest to scale independently.

- Deploy Quote Service with Redis cache + PostgreSQL persistence
- Strangler fig: Route `/quotes/*` REST endpoints to new service via Istio VirtualService
- **Performance gate:** Quote lookup p99 < 20 ms (measure with JMeter, 10K RPS)
- **Rollback trigger:** p99 > 50 ms or error rate > 0.1%

### Phase 2: Extract Order Service (Weeks 7–14)

**Why second:** Highest business value for independent scaling. Requires careful data separation.

- Implement Saga pattern for order → quote lookup → account debit → holding creation
- **Performance gate:** Order placement p99 < 100 ms, saga completion < 500 ms
- **Key risk:** Saga adds 3–4 network hops vs. single DB transaction. Expected overhead: +40–80 ms.
- **Missing benchmark:** Measure saga compensation (rollback) time under failure conditions.

### Phase 3: Extract Account & Portfolio Services (Weeks 15–22)

- Split account and portfolio data into separate databases
- Implement GDPR geo-routing for EU accounts
- **Performance gate:** Portfolio page load < 300 ms for 50-holding portfolio
- **Key risk:** Fan-out query amplification. Must implement batch quote API.

### Phase 4: Real-Time Streaming & WebSocket Layer (Weeks 23–30)

- Deploy Kafka clusters per region
- Implement WebSocket gateways
- **Performance gate:** Quote update latency < 100 ms within US-East and EU-West
- **Key risk:** WebSocket connection storms during market open (9:30 AM ET)

### Phase 5: Settlement Adapter & Decommission Monolith (Weeks 31–36)

- Deploy COBOL adapter as Kubernetes CronJob
- Run shadow mode (monolith + microservices both produce settlement files, diff results)
- **Performance gate:** Settlement file generation < 15 minutes for 500K trades
- Decommission monolith after 2-week shadow validation

---

## 10. Identified Bottlenecks & Risks

### 10.1 Critical Bottlenecks

| # | Bottleneck | Impact | Mitigation | Severity |
|---|---|---|---|---|
| 1 | **Cross-region quote latency (APAC)** | 100 ms SLA physically impossible for APAC from US-East source | Local Kafka consumers per region; renegotiate APAC SLA to <200 ms | **Critical** |
| 2 | **Portfolio fan-out amplification** | N quote lookups for N holdings; 50 holdings = 50 calls | Batch quote API; local quote cache in Portfolio Service (5 s TTL) | **High** |
| 3 | **Istio mTLS latency (sidecar mode)** | +166% latency increase with mTLS; 40 ms added on 4-hop order path | Evaluate Istio Ambient Mesh for hot-path services | **High** |
| 4 | **JVM cold start under autoscaling** | 30–90 s before new pod serves traffic; burst load unhandled | Pre-warm node pools; consider GraalVM native for Quote Service; use PodDisruptionBudgets | **Medium** |
| 5 | **Saga overhead for order processing** | +40–80 ms vs. monolith single-transaction order | Acceptable if within 100 ms SLA; use async saga for non-critical steps (notification) | **Medium** |

### 10.2 Missing Benchmarks (Must Complete Before Migration)

| # | Benchmark | Purpose | Method |
|---|---|---|---|
| 1 | Monolith baseline throughput and latency (all operations) | Establish comparison point for migration regression | JMeter with DayTrader's built-in scenarios at 1K, 5K, 10K concurrent users |
| 2 | Quote Service with Redis vs. direct DB lookup | Validate cache hit ratio and latency improvement | Deploy Quote Service standalone, A/B test with 10K RPS |
| 3 | Istio Ambient vs. sidecar mode latency | Quantify mesh overhead reduction | Deploy both modes in staging, measure with Fortio at 1K–30K RPS |
| 4 | Saga-based order processing end-to-end | Measure distributed transaction overhead | Synthetic order flow through Order → Quote → Account → Portfolio |
| 5 | WebSocket gateway pod capacity | Determine connections-per-pod ceiling | Stress test with `ws` or Gatling WebSocket, measure at 10K/25K/50K connections |
| 6 | Cross-region Kafka MirrorMaker 2 lag | Validate quote freshness in EU-West and APAC | Produce timestamped messages in US-East, measure consumer lag in other regions |
| 7 | PostgreSQL connection pool saturation | Find per-service connection pool ceiling | Gradually increase RPS until connection wait time > 50 ms |
| 8 | GDPR erasure cascade performance | Measure time to delete all user data across services | Trigger erasure for test user with 1000 orders, 100 holdings; measure wall clock |

### 10.3 Scalability Ceilings

| Component | Ceiling | Symptom | Escape Hatch |
|---|---|---|---|
| PostgreSQL (Order DB) | ~8K write TPS per primary | Replication lag, connection exhaustion | Shard by account ID hash; use Citus or partition tables |
| Redis (Quote cache) | ~100K ops/s per node | Latency spike >5 ms | Redis Cluster with 3+ shards |
| Kafka (per partition) | ~10K msg/s (bounded by single consumer) | Consumer lag growth | Increase partitions (rebalance disruption) |
| Istio control plane | ~1000 services / 5000 pods | Config push latency >5 s | Unlikely to hit with DayTrader's 6–8 services |
| Kubernetes API server | ~5000 pods per cluster | Slow scheduling, API timeouts | Multi-cluster federation |

---

## 11. Performance Testing Strategy

### 11.1 Test Environments

| Environment | Purpose | Scale | Data Volume |
|---|---|---|---|
| Dev | Functional correctness | 1 replica per service | 1K accounts, 100 symbols |
| Staging | Performance validation | Production-like replicas | 100K accounts, 10K symbols |
| Pre-prod (shadow) | Production traffic replay | Full production scale | Production data copy (anonymized for GDPR) |

### 11.2 Load Test Scenarios

| Scenario | Tool | RPS | Duration | Success Criteria |
|---|---|---|---|---|
| Quote lookup throughput | JMeter | 10K–30K | 30 min | p99 < 20 ms, 0% errors |
| Order burst (market open) | Gatling | 2K → 8K ramp in 60 s | 10 min | p99 < 100 ms, 0 lost orders |
| Mixed workload (realistic) | JMeter (DayTrader scenario) | 5K | 2 hr | All SLAs met, no memory leaks |
| Chaos: Quote Service down | Chaos Mesh + JMeter | 5K | 15 min | Order Service uses cached quotes, no cascading failure |
| Chaos: DB failover | Chaos Mesh | 2K | 10 min | Failover < 30 s, no data loss |
| WebSocket storm (market open) | Custom k6 script | 50K connections in 60 s | 5 min | All connections established, <1% drops |

### 11.3 Continuous Performance Regression

- Run abbreviated load tests (5 min, 2K RPS mixed workload) on every PR merge to main
- Track p50/p95/p99 latency trends in Grafana dashboard
- Alert on >10% regression from baseline

---

## 12. Capacity Planning Summary

### 12.1 Infrastructure Cost per Region (Estimated)

| Component | Steady State | Peak | Monthly Cost (US-East, cloud) |
|---|---|---|---|
| Kubernetes nodes (8 vCPU, 32 Gi) | 4 | 10 | $2,400–$6,000 |
| PostgreSQL (managed, multi-AZ) | 3 instances (8 vCPU, 32 Gi) | Same (vertical scale) | $3,600 |
| Redis (managed, 3-node cluster) | 1 cluster (4 Gi per node) | Same | $600 |
| Kafka (managed, 3 brokers) | 3 brokers (4 vCPU, 16 Gi) | Same | $2,400 |
| Load balancer + Istio ingress | 3 pods | 6 pods | $300 |
| Observability (logs, traces, metrics) | — | — | $1,500 |
| **Total per region** | | | **~$10,800–$14,400/mo** |
| **Total 3 regions** | | | **~$32,400–$43,200/mo** |

### 12.2 Comparison to Monolith

The monolith runs on a single Liberty server with one database. Estimated infrastructure cost: ~$2,000/mo. The microservices architecture is **5–7× more expensive** in infrastructure but provides:

- Independent scaling (Quote Service can scale to 15 pods while Account stays at 2)
- Fault isolation (Order Service failure doesn't affect quote retrieval)
- Regional data residency for GDPR
- Sub-second autoscaling response to traffic spikes

**Break-even analysis:** The cost premium is justified when traffic variability exceeds 3:1 (peak:steady) because the monolith must be provisioned for peak, while microservices scale dynamically.

---

## 13. Key Recommendations

1. **Renegotiate APAC latency SLA to <200 ms** — the 100 ms target is physically impossible without deploying market data sources in APAC.

2. **Start with Istio Ambient Mesh** for the Quote Service to avoid the 166% mTLS latency penalty of sidecar mode. Fall back to sidecars only if Ambient lacks required features.

3. **Implement batch quote API** (POST /quotes/batch with array of symbols) before extracting Portfolio Service to prevent N+1 fan-out degradation.

4. **Run all 8 missing benchmarks** (Section 10.2) before committing to Phase 2. Phase 1 (Quote Service extraction) can proceed in parallel since it's read-only and low-risk.

5. **Pre-warm Kubernetes node pools** to 7 nodes per region to handle flash-crash-style burst scenarios without waiting for cluster autoscaler.

6. **Use tail-based sampling** for OpenTelemetry to capture all error and high-latency traces while keeping overhead under 3% CPU.

7. **Deploy GDPR-compliant Account and Order Service replicas in EU-West** with local PostgreSQL to avoid 70–80 ms cross-region write penalties for EU users.

8. **Establish continuous performance regression testing** on every PR merge to detect latency regressions before they reach production.
