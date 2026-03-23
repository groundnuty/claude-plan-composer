# Plan

## DayTrader 7 Monolith-to-Microservices Migration — Reliability & Fault Tolerance Perspective

---

## 1. Executive Summary

This plan addresses the migration of Apache DayTrader 7 from a monolithic Java EE 7 application to a Kubernetes-based microservices architecture, viewed through the lens of reliability (ISO 25010). The primary concerns are: zero-downtime migration via the strangler fig pattern, failure mode isolation between services, data consistency across distributed boundaries, and comprehensive rollback strategies at every phase.

The current monolith has tightly coupled transaction boundaries — a single `@TransactionAttribute(REQUIRED)` container-managed transaction in `TradeSLSBBean` spans account updates, order creation, holding management, and quote price updates. Decomposing these into independent services requires careful saga orchestration and compensating transactions.

---

## 2. Current Architecture — Single Points of Failure Analysis

### 2.1 Identified Single Points of Failure

| Component | Failure Impact | Current Mitigation |
|-----------|---------------|-------------------|
| **Single relational database** | Total system outage — all entities (accounts, orders, quotes, holdings) share one persistence unit (`jdbc/TradeDataSource`) | None; JPA shared-cache-mode is `NONE`, no read replicas |
| **JMS TradeBrokerQueue** | Async order processing stops; orders queued but never completed | MDB (`DTBroker3MDB`) checks `getJMSRedelivered()` and discards redelivered messages — this means failed orders are silently dropped |
| **JMS TradeStreamerTopic** | Quote price change notifications lost; WebSocket clients see stale data | `MarketSummaryWebSocket` falls back to scheduled polling every 2 seconds |
| **MarketSummarySingleton** | Market summary data goes stale (updated every 20s via `@Schedule`) | Read/write locks prevent corruption but singleton failure means no updates |
| **KeySequenceDirect / TableGenerator** | ID generation blocked; all entity creation fails | KEYGENEJB table is a single-row lock bottleneck with allocation size 1000 |
| **Liberty application server** | Complete outage | No clustering in default configuration |

### 2.2 Current Transaction Boundaries (Critical for Decomposition)

**`TradeSLSBBean.buy()` — Single REQUIRED Transaction:**
1. Look up `AccountProfileDataBean` → get `AccountDataBean`
2. Look up `QuoteDataBean` by symbol
3. Create new `OrderDataBean` (status: open)
4. Debit account balance (price × quantity + $24.95 fee)
5. If synchronous mode: call `completeOrder()` which creates `HoldingDataBean` and updates order status
6. If async mode: queue via JMS → `DTBroker3MDB.onMessage()` → `completeOrder()` in a new transaction

**`TradeSLSBBean.sell()` — Single REQUIRED Transaction:**
1. Look up account and holding
2. Validate holding exists (if null, throw exception)
3. Create sell `OrderDataBean`
4. If synchronous: `completeOrder()` removes holding, credits account
5. If async: queue via JMS

**`publishQuotePriceChange()` — REQUIRES_NEW Transaction:**
- Intentionally separated from the parent buy/sell transaction so quote publishing doesn't rollback the trade

**Key Insight**: The buy/sell operations span 4 entity types (Account, Order, Quote, Holding) in a single transaction. In microservices, these become a distributed saga.

---

## 3. Target Service Decomposition

### 3.1 Proposed Services

| Service | Entities Owned | Source Code Origin | Scaling Profile |
|---------|---------------|-------------------|----------------|
| **Account Service** | `AccountDataBean`, `AccountProfileDataBean` | `TradeSLSBBean` (login, logout, register, getAccountData, updateAccountProfile) | Low-medium; login spikes |
| **Quote Service** | `QuoteDataBean` | `TradeSLSBBean` (getQuote, getAllQuotes, updateQuotePriceVolume, createQuote), `MarketSummarySingleton` | Very high read volume; cacheable |
| **Order Service** | `OrderDataBean` | `TradeSLSBBean` (buy, sell, completeOrder, cancelOrder, getOrders, getClosedOrders) | High; burst-capable |
| **Portfolio Service** | `HoldingDataBean` | `TradeSLSBBean` (getHoldings, getHolding) | Medium read; writes only from order completion |
| **Market Data Service** | None (read-only aggregation) | `MarketSummarySingleton`, `MarketSummaryWebSocket` | High fan-out; WebSocket connections |
| **Settlement Adapter** | None (file bridge) | New component for COBOL integration | Batch; once-daily |
| **API Gateway** | None | `TradeAppServlet` routing logic | All external traffic |

### 3.2 Service Dependency Graph

```
                    ┌──────────────┐
                    │  API Gateway │
                    └──────┬───────┘
           ┌───────────────┼───────────────┐
           ▼               ▼               ▼
    ┌──────────┐    ┌──────────┐    ┌──────────────┐
    │ Account  │    │  Quote   │    │ Market Data  │
    │ Service  │    │ Service  │    │   Service    │
    └──────────┘    └────┬─────┘    └──────┬───────┘
           │             │                 │
           │        ┌────┴─────┐     (reads from Quote)
           ▼        ▼          │
    ┌──────────┐  ┌──────────┐ │
    │  Order   │──│Portfolio │ │
    │ Service  │  │ Service  │ │
    └────┬─────┘  └──────────┘ │
         │                     │
         ▼                     │
    ┌──────────────┐           │
    │  Settlement  │           │
    │   Adapter    │           │
    └──────────────┘
```

---

## 4. Zero-Downtime Migration Strategy (Strangler Fig)

### 4.1 Strangler Fig Implementation

The migration uses Istio's traffic management to incrementally route requests from the monolith to new microservices. The monolith continues running throughout, and traffic is shifted per-feature.

**Traffic Routing Architecture:**

```
Client → Istio Ingress Gateway → VirtualService rules
                                    ├─ /quotes/*  → Quote Service (when ready)
                                    ├─ /account/* → Account Service (when ready)
                                    ├─ /orders/*  → Order Service (when ready)
                                    └─ /*         → Monolith (default fallback)
```

**Istio VirtualService Example (Phase 2 — Quote extraction):**

```yaml
apiVersion: networking.istio.io/v1beta1
kind: VirtualService
metadata:
  name: daytrader-routing
spec:
  hosts:
  - daytrader.example.com
  http:
  - match:
    - uri:
        prefix: /api/quotes
      headers:
        x-canary:
          exact: "true"
    route:
    - destination:
        host: quote-service
        port:
          number: 8080
      weight: 100
  - match:
    - uri:
        prefix: /api/quotes
    route:
    - destination:
        host: quote-service
        port:
          number: 8080
      weight: 10    # 10% canary
    - destination:
        host: monolith
        port:
          number: 9080
      weight: 90
  - route:           # default: all to monolith
    - destination:
        host: monolith
        port:
          number: 9080
```

### 4.2 Feature Flags for Service Cutover

Each service extraction uses a feature flag to control routing at the application level (complementing Istio traffic splitting):

```
Flag: QUOTE_SERVICE_ENABLED
  - OFF: TradeAction delegates to TradeSLSBBean (monolith path)
  - SHADOW: Calls both monolith and microservice, compares results, returns monolith result
  - CANARY: Routes X% to microservice based on user hash
  - ON: All traffic to microservice
```

**Shadow mode** is critical for reliability: it validates that the new service produces identical results before any traffic cut. Discrepancies are logged to a comparison dashboard.

### 4.3 Database Dual-Write & Sync Strategy

During migration, both the monolith and new services may need to access overlapping data:

1. **Phase A — Shared database**: New service reads/writes the same tables. Simple but couples deployment.
2. **Phase B — CDC (Change Data Capture)**: Use Debezium on the monolith's database to stream changes to the new service's database. The new service owns writes; the monolith gets a read-only sync.
3. **Phase C — Full ownership**: Monolith no longer accesses the extracted tables. CDC is removed.

**Reliability safeguard**: During Phase B, a reconciliation job runs every 5 minutes comparing row counts and checksums between source and target databases. Drift triggers an alert.

---

## 5. Failure Mode Analysis

### 5.1 Per-Service Failure Modes

#### Quote Service Down

| Aspect | Detail |
|--------|--------|
| **Impact** | Users cannot view stock prices; buy/sell UI is degraded |
| **Upstream affected** | Order Service (needs current price), Market Data Service |
| **Mitigation** | Quote data is highly cacheable. Redis cache with 30s TTL serves stale quotes. Circuit breaker in Order Service returns last-known price with a "stale data" flag. |
| **Degraded mode** | Orders accepted with last-known price; settlement reconciles actual price at end-of-day |
| **Recovery** | Service restart; cache warm-up from database |

#### Order Service Down

| Aspect | Detail |
|--------|--------|
| **Impact** | No new trades can be placed; existing orders in flight may be incomplete |
| **Upstream affected** | API Gateway, Portfolio Service (no new holdings) |
| **Mitigation** | Orders are persisted to a durable Kafka topic before processing. On recovery, the service replays uncommitted orders. Circuit breaker returns "service temporarily unavailable" within 500ms. |
| **Degraded mode** | Quote viewing, account management, portfolio viewing all continue normally |
| **Recovery** | Kafka consumer resumes from last committed offset; idempotent order processing prevents duplicates |

#### Account Service Down

| Aspect | Detail |
|--------|--------|
| **Impact** | No login, registration, or profile updates; existing sessions continue (JWT-based) |
| **Upstream affected** | Order Service (needs balance check) |
| **Mitigation** | JWT tokens allow continued operation for already-authenticated users. Order Service caches account balance with 60s TTL for authorization checks. |
| **Degraded mode** | Authenticated users can trade; new logins blocked |
| **Recovery** | Stateless service; multiple replicas with pod anti-affinity |

#### Portfolio Service Down

| Aspect | Detail |
|--------|--------|
| **Impact** | Users cannot view holdings; sell validation degraded |
| **Upstream affected** | Order Service (sell requires holding validation) |
| **Mitigation** | Order Service holds a local cache of active holding IDs per user (populated on login). Sell orders accepted optimistically; holding validation deferred to completion phase. |
| **Degraded mode** | Buy orders unaffected; sell orders accepted but completion delayed |
| **Recovery** | Stateless; reconcile any optimistic sells against actual holdings |

#### Market Data Service Down

| Aspect | Detail |
|--------|--------|
| **Impact** | No real-time streaming to regional data centers; WebSocket clients disconnected |
| **Upstream affected** | None (leaf service) |
| **Mitigation** | Clients reconnect with exponential backoff. Regional data centers have local cache of last-known market summary (valid for 60s). |
| **Degraded mode** | Users see slightly stale market summary; core trading unaffected |
| **Recovery** | Re-subscribe to Quote Service change feed; rebuild summary |

#### Settlement Adapter Down

| Aspect | Detail |
|--------|--------|
| **Impact** | End-of-day settlement files not generated; COBOL system doesn't receive trade data |
| **Mitigation** | See Section 9 for detailed analysis |

### 5.2 Cascading Failure Scenarios

**Scenario: Quote Service overloaded → Order Service backlog → Account Service timeout**

```
Quote Service slow (>2s response)
  → Order Service threads blocked waiting for price
    → Order Service thread pool exhausted
      → Order Service healthcheck fails
        → Kubernetes restarts Order Service pods
          → In-flight orders lost if not persisted to Kafka first

Prevention chain:
  1. Bulkhead: Order Service uses separate thread pool for Quote calls (max 20 threads)
  2. Circuit breaker: Trips after 5 failures in 10s; falls back to cached price
  3. Timeout: Quote calls timeout at 500ms
  4. Retry: 1 retry with 100ms backoff, then fallback
  5. Kafka persistence: Order written to Kafka BEFORE any cross-service call
```

---

## 6. Data Consistency Patterns

### 6.1 The Buy Order Saga

The current monolith executes `buy()` in a single ACID transaction across Account, Order, Quote, and Holding tables. In microservices, this becomes a choreography-based saga:

```
Step 1: Order Service → Create order (status: PENDING)
        → Publish: OrderCreated event to Kafka

Step 2: Account Service → Reserve funds (balance -= amount, reservedBalance += amount)
        → Publish: FundsReserved event
        ✗ If insufficient funds → Publish: FundsReservationFailed
          → Order Service: Cancel order (status: CANCELLED) [compensating tx]

Step 3: Quote Service → Update volume
        → Publish: QuoteUpdated event
        ✗ If quote not found → Publish: QuoteUpdateFailed
          → Account Service: Release reserved funds [compensating tx]
          → Order Service: Cancel order [compensating tx]

Step 4: Portfolio Service → Create holding
        → Publish: HoldingCreated event
        ✗ If fails → Compensate all previous steps

Step 5: Order Service → Complete order (status: COMPLETED)
        → Account Service: Convert reserved to actual debit
        → Publish: OrderCompleted event
```

**Saga Coordinator Pattern**: Use a dedicated `OrderSagaOrchestrator` in the Order Service that tracks saga state in a local `saga_state` table:

```sql
CREATE TABLE saga_state (
    saga_id UUID PRIMARY KEY,
    order_id INTEGER NOT NULL,
    current_step VARCHAR(50),
    status VARCHAR(20),  -- STARTED, COMPENSATING, COMPLETED, FAILED
    created_at TIMESTAMP,
    updated_at TIMESTAMP,
    retry_count INTEGER DEFAULT 0,
    context JSONB  -- serialized saga data
);
```

### 6.2 The Sell Order Saga

```
Step 1: Order Service → Create sell order (status: PENDING)
Step 2: Portfolio Service → Validate and lock holding (mark as PENDING_SELL)
        ✗ Holding not found → Cancel order [compensating tx]
Step 3: Quote Service → Update volume
Step 4: Portfolio Service → Remove holding
Step 5: Account Service → Credit balance (quantity × price - fee)
Step 6: Order Service → Complete order (status: COMPLETED)
```

### 6.3 Idempotency

Every service operation must be idempotent to handle retries safely:

- **Order creation**: Idempotency key = `{userId}:{symbol}:{quantity}:{clientTimestamp}` stored in Redis with 5-minute TTL
- **Fund reservation**: Idempotency key = `{sagaId}:{step}` — re-reserving with same saga ID is a no-op
- **Holding creation**: Idempotency key = `{orderId}` — same order cannot create duplicate holdings

### 6.4 Eventual Consistency Windows

| Data | Consistency Window | User Impact |
|------|-------------------|-------------|
| Account balance after trade | 2–5 seconds | Balance may show pre-trade amount briefly |
| Portfolio after buy | 2–5 seconds | New holding may not appear immediately |
| Quote volume after trade | <1 second | Negligible; volume is approximate anyway |
| Market summary | 20 seconds (same as current `@Schedule` interval) | No degradation from current behavior |

---

## 7. Circuit Breakers, Retries, Timeouts, and Bulkheads

### 7.1 Istio-Level Resilience Configuration

```yaml
apiVersion: networking.istio.io/v1beta1
kind: DestinationRule
metadata:
  name: quote-service-resilience
spec:
  host: quote-service
  trafficPolicy:
    connectionPool:
      tcp:
        maxConnections: 200
      http:
        h2UpgradePolicy: DEFAULT
        http1MaxPendingRequests: 100
        http2MaxRequests: 200
        maxRequestsPerConnection: 10
        maxRetries: 3
    outlierDetection:
      consecutive5xxErrors: 5
      interval: 10s
      baseEjectionTime: 30s
      maxEjectionPercent: 50
    circuitBreaker:  # via outlierDetection
      # After 5 consecutive 5xx errors, eject the pod for 30s
      # Never eject more than 50% of pods
```

### 7.2 Application-Level Resilience (per service)

```yaml
# Resilience4j configuration embedded in each Spring Boot / MicroProfile service

resilience4j:
  circuitbreaker:
    instances:
      quoteService:
        slidingWindowSize: 20
        failureRateThreshold: 50
        waitDurationInOpenState: 10s
        permittedNumberOfCallsInHalfOpenState: 5
        recordExceptions:
          - java.net.ConnectException
          - java.util.concurrent.TimeoutException
      accountService:
        slidingWindowSize: 10
        failureRateThreshold: 60
        waitDurationInOpenState: 15s

  retry:
    instances:
      quoteService:
        maxAttempts: 2
        waitDuration: 200ms
        retryExceptions:
          - java.net.ConnectException
      accountService:
        maxAttempts: 3
        waitDuration: 500ms

  timelimiter:
    instances:
      quoteService:
        timeoutDuration: 500ms
      accountService:
        timeoutDuration: 1s
      portfolioService:
        timeoutDuration: 1s

  bulkhead:
    instances:
      quoteService:
        maxConcurrentCalls: 50
        maxWaitDuration: 100ms
      orderProcessing:
        maxConcurrentCalls: 100
        maxWaitDuration: 500ms
```

### 7.3 Timeout Budget

Total user-facing request budget: **3 seconds**

```
API Gateway overhead:        50ms
├─ Order Service:           200ms local processing
│   ├─ Quote Service call:  500ms timeout (with 200ms retry)
│   ├─ Account Service:    1000ms timeout (with 500ms retry)
│   └─ Kafka publish:       100ms timeout
├─ Response serialization:   50ms
└─ Buffer:                  600ms
```

---

## 8. Rollback Strategy Per Migration Phase

### Phase 0: Infrastructure Setup (Weeks 1–4)

**Work**: Deploy Kubernetes cluster, Istio mesh, Kafka, monitoring stack. Deploy monolith as a containerized workload in K8s.

**Rollback**: Revert DNS to point at original Liberty server. Monolith runs unmodified outside K8s. Zero risk — no code changes.

**Reliability gate**: Monolith on K8s must pass 72-hour soak test with production-equivalent load before proceeding. Key metrics: p99 latency ≤ current baseline + 10%, zero unplanned restarts.

---

### Phase 1: Extract Quote Service (Weeks 5–10)

**Why first**: Highest read volume, lowest write coupling. `QuoteDataBean` has no JPA relationships to other entities (no `@OneToMany`/`@ManyToOne` back-references). The `publishQuotePriceChange()` already runs in `REQUIRES_NEW` — it's architecturally isolated.

**Rollback trigger**: Quote error rate > 1% OR p99 latency > 200ms OR data divergence detected in shadow mode.

**Rollback procedure**:
1. Istio VirtualService: Set monolith weight to 100% (single kubectl apply, takes effect in <5s)
2. Feature flag: `QUOTE_SERVICE_ENABLED=OFF`
3. Monolith resumes serving quotes from shared database (no data migration needed in Phase B-shared-db)
4. Post-mortem and fix before re-attempting

**Data rollback**: During shared-database phase, no data migration has occurred — rollback is instant. During CDC phase, stop Debezium connector; monolith still has all quote data.

---

### Phase 2: Extract Account Service (Weeks 11–16)

**Why second**: Self-contained domain. `AccountDataBean` and `AccountProfileDataBean` have a 1:1 relationship but no direct JPA references to Quote. Login/logout are stateless operations.

**GDPR constraint**: EU user data must reside in EU data centers. The Account Service is deployed with geo-aware routing:
- EU users (determined by registration region flag) → EU-West Account Service instance + EU database
- Non-EU users → US-East Account Service instance

**Rollback trigger**: Authentication error rate > 0.5% OR GDPR data residency audit failure OR saga failures > 5%.

**Rollback procedure**:
1. Shift traffic to monolith via Istio
2. Sync any new accounts created in microservice back to monolith DB via reconciliation script
3. Feature flag off

**Risk**: Accounts created only in the microservice DB during canary. Mitigated by dual-write during transition: Account Service writes to both its DB and the legacy DB via an outbox pattern.

---

### Phase 3: Extract Portfolio Service (Weeks 17–22)

**Why third**: `HoldingDataBean` has `@ManyToOne` to both `AccountDataBean` and `QuoteDataBean`. Both Account and Quote services must be stable before extracting Portfolio.

**Rollback procedure**: Same pattern — Istio weight shift + feature flag. Holdings data reconciled via CDC.

---

### Phase 4: Extract Order Service (Weeks 23–32)

**Why last (among core services)**: Highest coupling. `OrderDataBean` references Account, Quote, and Holding. The buy/sell saga spans all services. This extraction is the highest-risk phase.

**Rollback trigger**: Saga failure rate > 2% OR order completion time > 10s (current monolith: <500ms) OR compensating transaction failures detected.

**Rollback procedure**:
1. Stop accepting new orders via Order Service (feature flag)
2. Drain in-flight sagas (max 30s timeout, then force-compensate)
3. Shift all traffic to monolith
4. Reconcile: compare orders in microservice DB vs monolith DB, fix discrepancies
5. Resume trading via monolith

**Canary strategy**: Route 1% of orders to microservice for 48 hours, then 5%, 10%, 25%, 50%, 100% — with automated rollback at each step if error rate exceeds threshold.

---

### Phase 5: Market Data Service & Settlement Adapter (Weeks 33–38)

**Rollback**: Market Data is a read-only aggregator — rollback means reverting to monolith's `MarketSummarySingleton`. Settlement Adapter rollback means manually generating the fixed-width file from the monolith DB.

---

### Phase 6: Decommission Monolith (Weeks 39–44)

**Do NOT decommission until**:
- All services have been running at 100% traffic for ≥ 4 weeks
- Zero rollbacks in the last 2 weeks
- Disaster recovery drill completed successfully
- Settlement adapter has processed ≥ 20 successful daily batches

**Rollback**: Keep monolith container image and database snapshot for 90 days post-decommission. Re-deployment playbook documented and tested.

---

## 9. COBOL Settlement System Integration — Failure Analysis

### 9.1 Current Integration Point

The COBOL system processes end-of-day trade settlement via fixed-width file exchange on a batch schedule. The Settlement Adapter must:

1. Query completed orders for the day from Order Service
2. Generate fixed-width files in the COBOL-expected format
3. Place files on a shared filesystem (or SFTP)
4. Monitor for response files indicating settlement success/failure
5. Update order status to SETTLED or flag for manual review

### 9.2 Failure Modes

| Failure | Impact | Mitigation |
|---------|--------|------------|
| **Adapter cannot reach Order Service** | Settlement file not generated | Retry every 15 minutes for 2 hours. If still failing, generate from Order Service database directly (read replica). Alert on-call. |
| **File generation succeeds but transfer fails** | COBOL system has no trades to settle | File transfer retry with exponential backoff (5min, 15min, 30min). Fallback to secondary transfer path (SFTP → MQ). Alert after 3 failures. |
| **COBOL system rejects file (format error)** | Trades unsettled; financial reconciliation impact | Validation step before transfer: parse generated file with a format validator that mirrors COBOL's parser. Hold file and alert on validation failure. |
| **COBOL system partially processes file** | Some trades settled, others not; inconsistent state | Each trade record has a unique ID. Response file indicates per-record status. Adapter processes partial results and resubmits failed records in next batch. |
| **COBOL system down entirely** | Full day's trades unsettled | Settlement can tolerate T+1 delay. Adapter queues the file and retries next business day. Two consecutive failures trigger P1 alert and manual intervention. |
| **Duplicate file delivery** | Double settlement | File naming convention includes date and sequence number. COBOL system must be configured to reject duplicate filenames (coordinate with COBOL team). Adapter checks response for duplicate-rejection status. |

### 9.3 Settlement Adapter Reliability Design

```
┌─────────────────────────────────────────────────────┐
│                Settlement Adapter                    │
│                                                      │
│  ┌──────────┐   ┌──────────┐   ┌───────────────┐   │
│  │ Scheduler │──▶│ Extractor│──▶│ File Generator│   │
│  │ (CronJob) │   │          │   │ + Validator   │   │
│  └──────────┘   └──────────┘   └───────┬───────┘   │
│                                         │            │
│                                  ┌──────▼──────┐    │
│                                  │  Transporter │    │
│                                  │  (SFTP/MQ)   │    │
│                                  └──────┬──────┘    │
│                                         │            │
│                                  ┌──────▼──────┐    │
│                                  │  Response    │    │
│                                  │  Monitor     │    │
│                                  └─────────────┘    │
└─────────────────────────────────────────────────────┘
```

**Implemented as a Kubernetes CronJob** (not a long-running service) to minimize resource usage and failure surface. The CronJob has:
- `concurrencyPolicy: Forbid` (prevent overlapping runs)
- `startingDeadlineSeconds: 3600` (skip if >1 hour late; alert instead)
- `backoffLimit: 3` (retry up to 3 times on failure)

**Audit trail**: Every file generated, transferred, and response received is logged to an audit table with checksums. Monthly reconciliation report compares orders marked COMPLETED vs SETTLED.

---

## 10. Real-Time Market Data Streaming — Reliability

### 10.1 Architecture for Multi-Region Streaming

```
Quote Service → Kafka (quote-updates topic)
                    │
     ┌──────────────┼──────────────┐
     ▼              ▼              ▼
  US-East        EU-West         APAC
  Market Data    Market Data    Market Data
  Service        Service        Service
     │              │              │
  WebSocket      WebSocket     WebSocket
  Clients        Clients       Clients
```

**Kafka topic replication**: `quote-updates` topic is replicated across 3 regional Kafka clusters using MirrorMaker 2 (or Confluent Cluster Linking). Replication lag target: <50ms.

**Latency budget breakdown** (<100ms total):
- Quote Service → Local Kafka: 5ms
- Kafka → Regional mirror: 30–70ms (depends on geography)
- Regional Kafka → Market Data Service: 5ms
- Market Data Service → WebSocket push: 5ms
- Total: 45–85ms ✓

### 10.2 Failure Modes

| Failure | Mitigation |
|---------|------------|
| Regional Kafka down | Market Data Service switches to polling Quote Service directly (degraded to 2s refresh) |
| MirrorMaker lag > 100ms | Alert; auto-failover to direct cross-region Quote Service call via Istio locality-aware routing |
| WebSocket connection storm (all clients reconnect) | Rate-limit reconnections; Market Data Service has connection pooling with max 10,000 concurrent WebSockets per pod |

---

## 11. GDPR Compliance — Reliability of Data Erasure

### 11.1 Right to Erasure Across Services

When a GDPR erasure request arrives:

```
1. Account Service: Receives erasure request
   → Publishes UserErasureRequested event (Kafka, durable)

2. Each service with user data processes the event:
   - Account Service: Delete/anonymize account + profile
   - Order Service: Anonymize orders (replace userId with hash)
   - Portfolio Service: Delete holdings (already removed on sell)
   - Market Data Service: No user data held
   - Settlement Adapter: Anonymize in audit trail

3. Each service publishes UserDataErased confirmation

4. Account Service: Waits for all confirmations (with 72-hour timeout)
   → If any service doesn't confirm: alert DPO, retry, escalate
   → Once all confirmed: mark erasure as COMPLETED
```

**Reliability concern**: If a service is down during erasure, the event sits in Kafka until the service recovers. Kafka retention for erasure events: 30 days (far exceeding GDPR's "without undue delay" guideline).

**Audit**: Erasure tracking table records each request, per-service confirmation status, and completion timestamp. Monthly audit report for DPO review.

---

## 12. Disaster Recovery & Backup Strategy

### 12.1 RPO/RTO Targets

| Service | RPO (Recovery Point Objective) | RTO (Recovery Time Objective) |
|---------|------|------|
| Account Service | 0 (synchronous replication) | 5 minutes |
| Order Service | 0 (Kafka + DB sync replication) | 5 minutes |
| Quote Service | 30 seconds (cache rebuild acceptable) | 2 minutes |
| Portfolio Service | 0 | 5 minutes |
| Market Data Service | 60 seconds | 2 minutes |
| Settlement Adapter | 1 hour (batch; files stored durably) | 30 minutes |

### 12.2 Backup Strategy

- **Databases**: Continuous WAL archiving (PostgreSQL) or binary log streaming (MySQL) to object storage (S3/GCS). Point-in-time recovery capability.
- **Kafka**: Topic data replicated across 3 brokers (replication factor 3). Cross-region replication via MirrorMaker 2.
- **Configuration**: All Kubernetes manifests, Istio configs, and Helm charts in Git. Infrastructure as Code (Terraform/Pulumi) for cluster provisioning.
- **Secrets**: Stored in HashiCorp Vault with automated backup.

### 12.3 DR Drill Schedule

- **Monthly**: Simulate single-service failure; verify circuit breakers, fallbacks, and auto-recovery
- **Quarterly**: Simulate regional outage; verify cross-region failover for EU/GDPR compliance
- **Annually**: Full DR drill — rebuild from backups in a new region; verify RTO

---

## 13. Observability for Reliability

### 13.1 Distributed Tracing (OpenTelemetry)

Every service is instrumented with OpenTelemetry SDK. Key trace spans:

```
TradeRequest (root span)
├── APIGateway.routeRequest
├── OrderService.createOrder
│   ├── QuoteService.getPrice (remote call)
│   ├── AccountService.reserveFunds (remote call)
│   ├── Kafka.publishOrderCreated
│   └── SagaOrchestrator.advanceStep
├── OrderService.completeOrder (async, linked span)
│   ├── PortfolioService.createHolding (remote call)
│   └── AccountService.confirmDebit (remote call)
└── TradeResponse
```

### 13.2 Key Reliability Metrics (SLIs)

| SLI | Target SLO | Alerting Threshold |
|-----|-----------|-------------------|
| Quote Service availability | 99.95% | <99.9% over 5min window |
| Order success rate | 99.9% | <99.5% over 5min window |
| Order completion time (p99) | <5s | >8s |
| Saga compensation rate | <0.1% | >1% |
| Settlement file delivery success | 100% | Any failure |
| Cross-region quote latency (p99) | <100ms | >150ms |
| GDPR erasure completion | <72 hours | >48 hours (early warning) |

### 13.3 Health Checks

Each service implements three health endpoints:

```
/health/live    — Process is running (Kubernetes liveness probe)
/health/ready   — Can accept traffic (Kubernetes readiness probe)
                  - Database connection pool available
                  - Kafka producer connected
                  - Dependent service circuit breakers not all open
/health/startup — Initial warmup complete (Kubernetes startup probe)
                  - Cache pre-warmed
                  - Connection pools initialized
```

---

## 14. Implementation Sequencing Summary

| Phase | Weeks | Service | Risk Level | Key Reliability Gate |
|-------|-------|---------|-----------|---------------------|
| 0 | 1–4 | Infrastructure | Low | Monolith on K8s passes 72h soak test |
| 1 | 5–10 | Quote Service | Low | Shadow mode shows 0 data divergence for 1 week |
| 2 | 11–16 | Account Service | Medium | GDPR data residency audit passes; login error rate <0.1% |
| 3 | 17–22 | Portfolio Service | Medium | Holdings reconciliation shows 0 discrepancies |
| 4 | 23–32 | Order Service | High | Saga success rate >99.9% at 100% traffic for 2 weeks |
| 5 | 33–38 | Market Data + Settlement | Medium | Multi-region latency <100ms; 5 successful settlement batches |
| 6 | 39–44 | Decommission Monolith | Low | Full DR drill passed; 4 weeks at 100% with zero rollbacks |

**Total estimated timeline: 44 weeks (~11 months)**

Each phase has an explicit **go/no-go gate** reviewed by the reliability engineering team. No phase proceeds until the prior phase's reliability gate is satisfied. Rollback playbooks are tested (dry-run) before each phase begins.

---

## 15. Risk Register

| # | Risk | Likelihood | Impact | Mitigation |
|---|------|-----------|--------|------------|
| R1 | Saga failures during Order Service extraction cause financial inconsistency | Medium | Critical | Extensive saga testing in staging; compensating transactions tested; reconciliation jobs; gradual canary rollout |
| R2 | COBOL settlement adapter format mismatch causes settlement failure | Medium | High | Format validator mirrors COBOL parser; test with historical files; dual-run (monolith + adapter) for 4 weeks |
| R3 | Cross-region Kafka replication exceeds 100ms latency budget | Low | Medium | Fallback to direct API call; monitor continuously; consider dedicated network links |
| R4 | GDPR erasure fails to propagate to all services | Low | Critical | Kafka durability (30-day retention); erasure tracking table; monthly audit; DPO alerting |
| R5 | Database migration causes data loss during CDC phase | Low | Critical | CDC validation with checksums; shared-database phase first; point-in-time recovery capability |
| R6 | Monolith and microservice produce different results during shadow mode | Medium | Medium | This is actually the desired detection mechanism; fix before proceeding to canary |
| R7 | Key generation conflicts when splitting from shared KEYGENEJB table | Medium | High | Each service uses UUID or service-specific ID ranges (e.g., Order: 1M–2M block allocation) before switching to UUIDs |
| R8 | Circuit breaker flapping under variable load | Medium | Medium | Tune sliding window and threshold per service; use slow-call-rate-threshold in addition to failure rate |

---

## 16. Conclusion

The DayTrader 7 migration is feasible but demands disciplined phase-gating focused on reliability metrics. The highest-risk moment is Phase 4 (Order Service extraction), where the current single ACID transaction spanning four entity types must become a distributed saga. The key reliability principles throughout are:

1. **Never cut over without shadow validation** — every service runs in shadow mode before receiving real traffic
2. **Every phase is independently reversible** — Istio traffic shifting provides sub-5-second rollback
3. **Assume failure is normal** — circuit breakers, fallback caches, and saga compensation are not optional extras but core architecture
4. **The monolith is the safety net** — it remains fully functional until all microservices have proven themselves over weeks of production traffic
5. **Financial consistency is non-negotiable** — saga compensation + reconciliation jobs + settlement audit ensure no trade is lost or duplicated
