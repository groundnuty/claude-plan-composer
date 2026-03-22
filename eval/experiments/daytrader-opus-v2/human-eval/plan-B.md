# Plan

## DayTrader 7 Monolith-to-Microservices Migration Plan

---

## 1. Executive Summary

This plan decomposes the DayTrader 7 Java EE monolith into five microservices aligned to business domains, using the Strangler Fig pattern for zero-downtime migration. The plan addresses real-time multi-region market data streaming, GDPR data residency compliance, legacy COBOL settlement integration, and deployment on Kubernetes with Istio service mesh. The migration is sequenced across four phases over approximately 12 months.

---

## 2. Current Architecture Analysis

### 2.1 Monolith Structure

The DayTrader 7 application is a single EAR deployment consisting of:

| Maven Module | Purpose |
|---|---|
| `sample.daytrader7` | Root project / aggregator |
| `daytrader-ee7` | Parent build module |
| `daytrader-ee7-ejb` | Business logic: EJBs, JPA entities, trade operations |
| `daytrader-ee7-web` | Servlets, JSPs, JSF, WebSocket handlers, REST endpoints |
| `daytrader-ee7-wlpcfg` | OpenLiberty server configuration |

### 2.2 Domain Entities (JPA)

| Entity | Description |
|---|---|
| `AccountDataBean` | User trading account (balance, creation date, login count) |
| `AccountProfileDataBean` | User profile (name, address, email, credit card) |
| `HoldingDataBean` | Stock holding (quantity, purchase price, purchase date) |
| `OrderDataBean` | Buy/sell order (type, status, quantity, price, timestamps) |
| `QuoteDataBean` | Stock quote (symbol, company name, price, volume, change) |

### 2.3 Key Operations (TradeServices Interface)

- **Account**: `login`, `logout`, `register`, `getAccountData`, `getAccountProfileData`, `updateAccountProfile`
- **Quotes**: `getQuote`, `getAllQuotes`, `createQuote`, `updateQuotePriceVolume`, `getMarketSummary`
- **Orders**: `buy`, `sell`, `queueOrder`, `completeOrder`, `cancelOrder`, `orderCompleted`, `getOrders`, `getClosedOrders`
- **Holdings**: `getHoldings`, `getHolding`
- **Admin**: `resetTrade`

### 2.4 Messaging Infrastructure

- **JMS Topic**: `jms/TradeStreamerTopic` — market data streaming
- **JMS Queue**: `jms/TradeBrokerQueue` — asynchronous order processing
- **MDBs**: Message-driven beans for async order completion

### 2.5 Web Layer

- `TradeAppServlet` — Main application entry point
- `TradeScenarioServlet` — Load testing scenario driver
- `TradeBuildDB` — Database population utility
- `TradeConfigServlet` — Runtime configuration
- `OrdersAlertFilter` — Order notification filter
- WebSocket handlers for real-time updates

---

## 3. Target Microservice Decomposition

### 3.1 Service Boundaries

The monolith is decomposed into **5 microservices** based on bounded contexts:

```
┌─────────────────────────────────────────────────────────┐
│                    API Gateway (Istio)                   │
├──────────┬──────────┬──────────┬──────────┬──────────────┤
│ Account  │  Quote   │  Order   │ Portfolio│  Market      │
│ Service  │  Service │  Service │  Service │  Simulation  │
│          │          │          │          │  Service     │
├──────────┼──────────┼──────────┼──────────┼──────────────┤
│AccountDB │ QuoteDB  │ OrderDB  │PortfDB  │  (stateless) │
│(per-rgn) │(replcatd)│(per-rgn) │(per-rgn)│              │
└──────────┴──────────┴──────────┴──────────┴──────────────┘
         │                │               │
         ▼                ▼               ▼
   ┌───────────┐   ┌────────────┐  ┌──────────────┐
   │ Kafka /   │   │ Redis Cache│  │ COBOL Settle │
   │ Event Bus │   │ (Quotes)   │  │ Adapter      │
   └───────────┘   └────────────┘  └──────────────┘
```

### 3.2 Service Definitions

#### 3.2.1 Account Service

**Responsibility**: User identity, authentication, profile management, GDPR compliance.

**Extracted from**:
- `AccountDataBean`, `AccountProfileDataBean`
- `login()`, `logout()`, `register()`, `getAccountData()`, `getAccountProfileData()`, `updateAccountProfile()`

**API Endpoints**:
- `POST /api/v1/accounts` — Register
- `POST /api/v1/accounts/login` — Authenticate
- `POST /api/v1/accounts/logout` — Logout
- `GET /api/v1/accounts/{userId}` — Get account
- `GET /api/v1/accounts/{userId}/profile` — Get profile
- `PUT /api/v1/accounts/{userId}/profile` — Update profile
- `DELETE /api/v1/accounts/{userId}` — GDPR right to erasure

**Database**: PostgreSQL, region-partitioned (EU data stays in EU-West).

**GDPR Features**:
- Data residency enforcement via region-aware routing
- Erasure endpoint triggers cross-service deletion events
- Audit log for all PII access

**Technology**: Spring Boot 3 + Spring Security + Spring Data JPA

---

#### 3.2.2 Quote Service

**Responsibility**: Stock quote retrieval, price updates, market summary, real-time streaming.

**Extracted from**:
- `QuoteDataBean`
- `getQuote()`, `getAllQuotes()`, `createQuote()`, `updateQuotePriceVolume()`, `getMarketSummary()`

**API Endpoints**:
- `GET /api/v1/quotes/{symbol}` — Get quote
- `GET /api/v1/quotes` — List all quotes
- `POST /api/v1/quotes` — Create quote (admin)
- `PUT /api/v1/quotes/{symbol}/price` — Update price/volume
- `GET /api/v1/market/summary` — Market summary
- `WebSocket /ws/quotes/stream` — Real-time quote stream

**Database**: PostgreSQL (read-replicas in each region).

**Caching**: Redis cluster with <10ms read latency for hot quotes.

**Streaming**: Kafka topic `quotes.price-updates` replicated across 3 regions via MirrorMaker 2. Regional consumers push to WebSocket connections. Latency budget: <100ms.

**Technology**: Spring Boot 3 + Spring WebFlux (reactive) + Spring Data R2DBC

---

#### 3.2.3 Order Service

**Responsibility**: Buy/sell order lifecycle — placement, queuing, completion, cancellation.

**Extracted from**:
- `OrderDataBean`
- `buy()`, `sell()`, `queueOrder()`, `completeOrder()`, `cancelOrder()`, `orderCompleted()`, `getOrders()`, `getClosedOrders()`

**API Endpoints**:
- `POST /api/v1/orders/buy` — Place buy order
- `POST /api/v1/orders/sell` — Place sell order
- `PUT /api/v1/orders/{orderId}/cancel` — Cancel order
- `GET /api/v1/orders?userId={userId}` — List orders
- `GET /api/v1/orders/closed?userId={userId}` — Closed orders

**Database**: PostgreSQL, region-partitioned.

**Async Processing**: Kafka topic `orders.pending` replaces `jms/TradeBrokerQueue`. Order completion is event-driven.

**Saga Pattern**: Buy/sell operations coordinate with Quote Service (price lookup, volume update) and Portfolio Service (holding creation/deletion) via choreography-based saga with compensating transactions.

**Technology**: Spring Boot 3 + Spring Data JPA + Kafka Streams

---

#### 3.2.4 Portfolio Service

**Responsibility**: Holdings management — tracks what stocks a user owns.

**Extracted from**:
- `HoldingDataBean`
- `getHoldings()`, `getHolding()`

**API Endpoints**:
- `GET /api/v1/portfolios/{userId}/holdings` — List holdings
- `GET /api/v1/portfolios/holdings/{holdingId}` — Get holding detail
- Internal event consumers for holding creation/removal on order completion

**Database**: PostgreSQL, region-partitioned.

**Technology**: Spring Boot 3 + Spring Data JPA

---

#### 3.2.5 Market Simulation Service

**Responsibility**: Benchmark/load testing, database population, market simulation scenarios, trade reset.

**Extracted from**:
- `TradeScenarioServlet`, `TradeBuildDB`, `TradeConfigServlet`
- `resetTrade()`

**API Endpoints**:
- `POST /api/v1/admin/reset` — Reset trade data
- `POST /api/v1/admin/builddb` — Populate database
- `GET /api/v1/admin/config` — Get configuration
- `PUT /api/v1/admin/config` — Update configuration
- `POST /api/v1/admin/scenario/{name}` — Run benchmark scenario

**Database**: No dedicated database. Orchestrates calls to other services.

**Technology**: Spring Boot 3

---

### 3.3 Shared Infrastructure Components

| Component | Purpose |
|---|---|
| **Apache Kafka** | Event bus replacing JMS. Topics: `quotes.price-updates`, `orders.pending`, `orders.completed`, `accounts.erasure`, `holdings.updates` |
| **Redis Cluster** | Quote caching, session management |
| **Istio Service Mesh** | mTLS, traffic routing, circuit breaking, canary deployments |
| **OpenTelemetry Collector** | Distributed tracing, metrics, logs |
| **Keycloak** | Centralized identity / OAuth2 / JWT tokens |
| **Schema Registry** | Avro/Protobuf schema management for Kafka events |

---

## 4. Data Strategy

### 4.1 Database-per-Service

Each microservice owns its database schema. No shared databases.

| Service | Database | Tables |
|---|---|---|
| Account | `account-db` | `accounts`, `account_profiles`, `audit_log` |
| Quote | `quote-db` | `quotes`, `market_summary_cache` |
| Order | `order-db` | `orders` |
| Portfolio | `portfolio-db` | `holdings` |

### 4.2 Data Migration Strategy

**Phase approach using CDC (Change Data Capture)**:

1. **Schema Extraction**: For each service, create the new isolated schema from the monolith's shared schema.
2. **Dual Write (Temporary)**: During transition, the monolith writes to both old and new databases via CDC (Debezium) streaming changes to Kafka, which the new services consume.
3. **Data Synchronization**: Debezium connectors on the monolith database publish row-level changes to Kafka topics. New services consume and apply them.
4. **Cutover**: Once a service is handling all traffic, the CDC pipeline is reversed — the new service is the source of truth, and changes flow back to the monolith DB for services not yet migrated.

### 4.3 Cross-Service Data Access

- **Quotes in Order Service**: Order Service calls Quote Service API to get current price at order time. Price is snapshotted in the order record.
- **Account in Order Service**: User ID is a foreign reference. Account validation via synchronous API call (cached).
- **Holdings on Order Completion**: Order Service emits `orders.completed` event; Portfolio Service consumes it to create/remove holdings.

### 4.4 GDPR Data Residency

```
┌─────────────────┐    ┌─────────────────┐    ┌─────────────────┐
│   US-East       │    │   EU-West       │    │   APAC          │
│                 │    │                 │    │                 │
│ Account DB (US) │    │ Account DB (EU) │    │ Account DB (AP) │
│ Order DB (US)   │    │ Order DB (EU)   │    │ Order DB (AP)   │
│ Portfolio DB(US)│    │ Portfolio DB(EU)│    │ Portfolio DB(AP)│
│ Quote DB (replica)   │ Quote DB (primary)   │ Quote DB (replica)
└─────────────────┘    └─────────────────┘    └─────────────────┘
```

- **Account, Order, Portfolio**: Data is partitioned by user region. EU users' data resides exclusively in EU-West. Istio routes requests to the correct regional deployment based on a `X-User-Region` header derived from the user's registration region.
- **Quotes**: Non-PII, replicated globally. Primary in EU-West, read replicas in US-East and APAC.
- **GDPR Erasure Flow**:
  1. `DELETE /api/v1/accounts/{userId}` triggers erasure
  2. Account Service publishes `accounts.erasure` event with `userId`
  3. Order Service, Portfolio Service consume event and delete/anonymize all user records
  4. Each service publishes confirmation on `accounts.erasure.ack`
  5. Account Service tracks completion; returns status via `GET /api/v1/accounts/{userId}/erasure-status`

### 4.5 Consistency Model

- **Eventual consistency** for cross-service operations (order → holding creation)
- **Saga pattern** for buy/sell operations:
  1. Order Service creates order (status: `PENDING`)
  2. Quote Service validates price and reserves volume update
  3. Account Service validates funds
  4. Order Service confirms (status: `COMPLETED`)
  5. Portfolio Service creates holding
  6. **Compensation**: If any step fails, compensating events roll back previous steps

---

## 5. Real-Time Market Data Streaming Architecture

### 5.1 Multi-Region Kafka Topology

```
                    ┌──────────────────┐
                    │  Quote Service   │
                    │  (Producer)      │
                    └────────┬─────────┘
                             │ quotes.price-updates
                    ┌────────▼─────────┐
                    │  Kafka Cluster   │
                    │  (EU-West Primary)│
                    └──┬─────────┬─────┘
         MirrorMaker2 │         │ MirrorMaker2
                ┌──────▼──┐  ┌──▼──────────┐
                │ Kafka   │  │ Kafka       │
                │ US-East │  │ APAC        │
                └────┬────┘  └──────┬──────┘
                     │              │
              ┌──────▼──┐    ┌──────▼──────┐
              │WebSocket│    │WebSocket    │
              │Gateway  │    │Gateway      │
              │US-East  │    │APAC         │
              └─────────┘    └─────────────┘
```

### 5.2 Latency Budget Breakdown (<100ms total)

| Segment | Budget |
|---|---|
| Quote Service → Kafka (EU-West) | ~5ms |
| Kafka replication to remote region (MirrorMaker 2) | ~60-80ms |
| Regional Kafka → WebSocket Gateway | ~5ms |
| WebSocket Gateway → Client | ~5ms |
| **Total** | **~75-95ms** |

### 5.3 Design Decisions

- **Kafka MirrorMaker 2** for cross-region replication (active-passive topic mirroring)
- **WebSocket Gateways** deployed per region; clients connect to nearest region via GeoDNS
- **Redis** serves as a write-through cache for the latest quote snapshot, enabling sub-millisecond reads for REST API consumers
- **Backpressure**: WebSocket gateway implements per-client rate limiting; slow consumers receive conflated (latest-value-only) updates

---

## 6. Legacy COBOL Settlement Integration

### 6.1 Adapter Architecture

```
┌──────────────┐    ┌──────────────────┐    ┌──────────────────┐
│ Order Service│───▶│  Settlement      │───▶│ COBOL Settlement │
│              │    │  Adapter Service │    │ System           │
│  (events)    │    │                  │    │ (fixed-width     │
│              │◀───│  (Kafka consumer │◀───│  file exchange)  │
│              │    │   + file I/O)    │    │                  │
└──────────────┘    └──────────────────┘    └──────────────────┘
```

### 6.2 Settlement Adapter Service

**Responsibility**: Bridge between event-driven microservices and the batch file-exchange COBOL system.

**Implementation**:

1. **Inbound (Orders → COBOL)**:
   - Consumes `orders.completed` events from Kafka throughout the day
   - Accumulates completed orders in a staging table
   - At end-of-day (configurable cron: `0 0 17 * * *`), generates a fixed-width settlement file conforming to the COBOL system's record layout
   - Deposits file to the COBOL system's inbound directory (SFTP or shared NFS mount)

2. **Outbound (COBOL → Services)**:
   - Polls the COBOL system's outbound directory for settlement confirmation files
   - Parses fixed-width records into structured data
   - Publishes `settlements.confirmed` events to Kafka
   - Order Service consumes these to update order status to `SETTLED`

3. **Record Format (Example)**:
   ```
   Positions 1-10:   Order ID (zero-padded)
   Positions 11-20:  Account ID
   Positions 21-30:  Symbol (left-justified, space-padded)
   Positions 31-45:  Quantity (decimal, right-justified)
   Positions 46-60:  Price (decimal, right-justified)
   Positions 61-68:  Settlement Date (YYYYMMDD)
   Positions 69-69:  Status (S=Settled, F=Failed)
   Positions 70-80:  Error Code
   ```

4. **Error Handling**:
   - Failed settlements are retried on the next batch cycle
   - Dead-letter queue for records that fail 3 consecutive cycles
   - Alert via PagerDuty/Slack integration

**Technology**: Spring Boot 3 + Spring Batch + Apache Camel (file component)

---

## 7. Kubernetes & Istio Deployment Architecture

### 7.1 Namespace Layout

```
k8s-namespaces:
  daytrader-account     # Account Service + DB
  daytrader-quote       # Quote Service + Redis + DB
  daytrader-order       # Order Service + DB
  daytrader-portfolio   # Portfolio Service + DB
  daytrader-market-sim  # Market Simulation Service
  daytrader-settlement  # Settlement Adapter
  daytrader-infra       # Kafka, Schema Registry, OpenTelemetry, Keycloak
  daytrader-monolith    # Legacy monolith (during transition)
```

### 7.2 Per-Service Kubernetes Resources

Each service deploys:

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: quote-service
spec:
  replicas: 3  # HPA scales 3-20
  template:
    spec:
      containers:
      - name: quote-service
        image: daytrader/quote-service:1.0.0
        ports:
        - containerPort: 8080
        livenessProbe:
          httpGet:
            path: /actuator/health/liveness
            port: 8080
          initialDelaySeconds: 30
          periodSeconds: 10
        readinessProbe:
          httpGet:
            path: /actuator/health/readiness
            port: 8080
          initialDelaySeconds: 15
          periodSeconds: 5
        resources:
          requests:
            cpu: 500m
            memory: 512Mi
          limits:
            cpu: 2000m
            memory: 1Gi
```

### 7.3 Istio Configuration

**Circuit Breaker (DestinationRule)**:
```yaml
apiVersion: networking.istio.io/v1beta1
kind: DestinationRule
metadata:
  name: order-service
spec:
  host: order-service
  trafficPolicy:
    connectionPool:
      tcp:
        maxConnections: 100
      http:
        h2UpgradePolicy: DEFAULT
        http1MaxPendingRequests: 100
        http2MaxRequests: 1000
    outlierDetection:
      consecutive5xxErrors: 5
      interval: 30s
      baseEjectionTime: 60s
      maxEjectionPercent: 50
```

**Traffic Splitting for Canary (VirtualService)**:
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
        subset: stable
      weight: 90
    - destination:
        host: quote-service
        subset: canary
      weight: 10
```

### 7.4 Observability Stack

| Component | Tool | Purpose |
|---|---|---|
| Distributed Tracing | OpenTelemetry + Jaeger | End-to-end request tracing across services |
| Metrics | Prometheus + Grafana | Service-level SLIs/SLOs, Kafka consumer lag |
| Logging | Fluentd + Elasticsearch + Kibana | Centralized structured logging |
| Alerting | Prometheus Alertmanager + PagerDuty | SLO breach alerts, settlement failures |

**Trace Propagation**: All services use OpenTelemetry Java Agent for automatic instrumentation. W3C TraceContext headers propagated via Istio sidecars. Custom spans for Kafka produce/consume and COBOL file operations.

### 7.5 Horizontal Pod Autoscaling

| Service | Min Replicas | Max Replicas | Scale Metric |
|---|---|---|---|
| Quote Service | 3 | 20 | CPU > 60%, request rate |
| Order Service | 3 | 15 | CPU > 70%, Kafka consumer lag |
| Account Service | 2 | 10 | CPU > 70% |
| Portfolio Service | 2 | 8 | CPU > 70% |
| Market Simulation | 1 | 3 | Manual |
| Settlement Adapter | 1 | 2 | N/A (batch) |

---

## 8. Migration Sequencing (Strangler Fig Pattern)

### 8.1 Overview

The migration follows the **Strangler Fig pattern**: an API Gateway (Istio Ingress) is placed in front of the monolith. As each service is extracted, traffic is progressively routed from the monolith to the new service. The monolith shrinks over time until it can be decommissioned.

```
Phase 1          Phase 2          Phase 3          Phase 4
┌─────────┐    ┌─────────┐    ┌─────────┐    ┌─────────┐
│ Monolith│    │ Mono    │    │ Mono    │    │         │
│ (100%)  │    │ (75%)   │    │ (30%)   │    │ Decomm. │
│         │    │         │    │         │    │         │
│         │    │+ Quote  │    │+ Account│    │All Svcs │
│         │    │  Svc    │    │+ Order  │    │Live     │
│         │    │         │    │+ Portf. │    │         │
└─────────┘    └─────────┘    └─────────┘    └─────────┘
  Month 1-2      Month 3-5      Month 6-9     Month 10-12
```

### 8.2 Phase 0: Foundation (Months 1–2)

**Goal**: Establish infrastructure and coexistence layer.

**Tasks**:
1. Deploy Kubernetes clusters in 3 regions (US-East, EU-West, APAC)
2. Install and configure Istio service mesh
3. Deploy Kafka clusters with MirrorMaker 2 cross-region replication
4. Deploy Redis clusters
5. Set up OpenTelemetry collector, Jaeger, Prometheus, Grafana
6. Deploy monolith on Kubernetes (containerize Liberty server)
7. Configure Istio Ingress Gateway as the single entry point
8. Set up CI/CD pipelines (GitHub Actions / ArgoCD)
9. Deploy Keycloak and configure OAuth2/JWT
10. Establish Debezium CDC on monolith database

**Exit Criteria**:
- Monolith running on K8s behind Istio gateway
- All infrastructure components operational
- CDC streaming monolith DB changes to Kafka
- CI/CD pipelines functional

### 8.3 Phase 1: Quote Service Extraction (Months 3–5)

**Rationale**: Quote Service has the **lowest coupling** to other domains (read-heavy, no PII, no transactional dependencies). It is the highest-traffic component and the best candidate for independent scaling. It also establishes the real-time streaming architecture.

**Tasks**:
1. Implement Quote Service (Spring Boot + WebFlux)
2. Migrate `QuoteDataBean` table to dedicated `quote-db`
3. Set up Debezium CDC: monolith quote table → Kafka → Quote Service DB
4. Implement Redis caching layer
5. Implement WebSocket streaming gateway
6. Deploy Quote Service replicas across 3 regions
7. Configure Istio VirtualService to route `/api/v1/quotes/**` and `/api/v1/market/**` to Quote Service
8. Canary rollout: 5% → 25% → 50% → 100% traffic shift
9. Verify <100ms latency for real-time streaming
10. Reverse CDC direction: Quote Service → monolith DB (for services still using monolith)
11. Remove quote logic from monolith

**Rollback Plan**: Istio VirtualService weight reset to 100% monolith in <1 minute.

**Exit Criteria**:
- All quote traffic served by Quote Service
- Real-time streaming operational across 3 regions
- Quote read latency <10ms (cached), <50ms (DB)
- Streaming latency <100ms cross-region

### 8.4 Phase 2: Account Service Extraction (Months 5–7)

**Rationale**: Account Service is the identity foundation other services depend on. Extract it early to establish the GDPR-compliant data residency pattern that Order and Portfolio services will follow.

**Tasks**:
1. Implement Account Service with GDPR compliance
2. Deploy region-partitioned `account-db` (EU data in EU-West exclusively)
3. Implement region-aware request routing (user region derived from registration)
4. Implement GDPR erasure endpoint and cross-service event flow
5. Integrate Keycloak for JWT-based authentication
6. Migrate account/profile data using CDC with region-aware routing
7. Configure Istio VirtualService for `/api/v1/accounts/**` routes
8. Canary rollout with careful PII handling validation
9. Update monolith to call Account Service for auth (anti-corruption layer)
10. Remove account logic from monolith

**Exit Criteria**:
- All account operations handled by Account Service
- EU user data verified to reside only in EU-West
- GDPR erasure flow tested end-to-end
- JWT-based auth working for all services

### 8.5 Phase 3: Order & Portfolio Service Extraction (Months 7–10)

**Rationale**: Order and Portfolio are tightly coupled (order completion creates/removes holdings). Extract them together to manage the saga pattern correctly.

**Tasks**:
1. Implement Order Service with saga orchestration
2. Implement Portfolio Service
3. Deploy region-partitioned databases for both
4. Implement buy/sell saga: Order → Quote → Account → Portfolio
5. Replace JMS `TradeBrokerQueue` with Kafka `orders.pending` topic
6. Implement Settlement Adapter Service for COBOL integration
7. End-to-end testing of settlement file generation and parsing
8. Configure Istio routing for `/api/v1/orders/**` and `/api/v1/portfolios/**`
9. Canary rollout with shadow traffic validation (compare results with monolith)
10. Remove order/portfolio/trade logic from monolith

**Exit Criteria**:
- All order and portfolio operations handled by new services
- Saga pattern functioning correctly with compensating transactions
- Settlement adapter generating correct fixed-width files
- COBOL system receiving and processing settlement files successfully
- Order processing latency within acceptable bounds

### 8.6 Phase 4: Finalization & Monolith Decommission (Months 10–12)

**Tasks**:
1. Implement Market Simulation Service
2. Migrate all remaining configuration and benchmark endpoints
3. Remove all CDC pipelines (no longer needed)
4. Comprehensive integration testing across all services
5. Load/stress testing matching original DayTrader benchmark scenarios
6. GDPR compliance audit
7. Decommission monolith deployment
8. Remove monolith Kubernetes namespace
9. Documentation and runbook finalization
10. Team training on operational procedures

**Exit Criteria**:
- Monolith fully decommissioned
- All services operational and independently deployable
- SLOs met for all services
- Operational runbooks complete

---

## 9. Risk Mitigation

### 9.1 Risk Register

| # | Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|---|
| R1 | Cross-region streaming latency exceeds 100ms budget | Medium | High | Pre-production latency testing; Kafka broker tuning (`acks=1` for quote updates); consider dedicated network links between regions |
| R2 | Data inconsistency during dual-write CDC period | Medium | High | Debezium exactly-once semantics; reconciliation jobs running daily to detect drift; automated alerts on divergence |
| R3 | Saga failures leave orders in inconsistent state | Medium | High | Compensating transactions for every saga step; dead-letter queue for unresolvable failures; manual resolution dashboard |
| R4 | COBOL settlement adapter produces malformed files | Low | Critical | Extensive test suite with production-representative data; checksums in settlement files; COBOL system validates records before processing |
| R5 | GDPR erasure misses data in a service | Low | Critical | Erasure completion tracking; automated audit scanning all service databases for orphaned PII; quarterly compliance reviews |
| R6 | Monolith/microservice coexistence introduces bugs | Medium | Medium | Shadow traffic testing (replay production requests to new service, compare responses); comprehensive integration test suite |
| R7 | Team lacks Kubernetes/Istio operational expertise | Medium | Medium | Training program in Phase 0; pair with platform engineering team; start with less critical service (Quote) |
| R8 | Performance regression in microservices vs monolith | Low | Medium | Performance benchmarks established in Phase 0; continuous load testing in CI/CD; HPA tuned based on benchmarks |

### 9.2 Rollback Strategy

Every phase uses Istio traffic management for instant rollback:

1. **Service-level rollback**: Reset VirtualService weights to route 100% traffic to monolith
2. **Data rollback**: CDC pipelines ensure monolith DB remains up-to-date during dual-write period
3. **Full rollback**: Monolith remains deployed and functional throughout all phases until Phase 4 decommission
4. **Decision criteria**: Rollback if error rate > 1% or p99 latency > 2x baseline for >5 minutes

---

## 10. Testing Strategy

### 10.1 Testing Pyramid per Service

| Level | Scope | Tools |
|---|---|---|
| Unit | Business logic, mappers, validators | JUnit 5, Mockito |
| Integration | Database, Kafka, Redis interactions | Testcontainers, Spring Boot Test |
| Contract | API compatibility between services | Spring Cloud Contract / Pact |
| E2E | Full trading workflow (buy/sell/settle) | Cucumber, REST Assured |
| Performance | Throughput, latency under load | JMeter (reuse existing DayTrader scenarios), Gatling |
| Chaos | Failure injection (pod kill, network partition) | Chaos Mesh |

### 10.2 Shadow Traffic Testing

During each canary phase:
- Mirror production traffic to new service (Istio traffic mirroring)
- Compare responses between monolith and microservice
- Alert on divergence > 0.1%

### 10.3 GDPR Compliance Testing

- Automated scan of all databases for PII fields
- Erasure verification: trigger erasure, then scan all service databases confirming no residual PII
- Data residency verification: query all regional databases, confirm EU user data absent from non-EU regions

---

## 11. Team Structure Recommendation

| Team | Services Owned | Size |
|---|---|---|
| Platform Team | K8s, Istio, Kafka, Observability, CI/CD | 3-4 engineers |
| Identity & Compliance | Account Service, GDPR tooling | 2-3 engineers |
| Market Data | Quote Service, Streaming Infrastructure | 2-3 engineers |
| Trading | Order Service, Portfolio Service, Settlement Adapter | 3-4 engineers |
| Quality & Migration | Testing, CDC pipelines, monolith maintenance | 2 engineers |

---

## 12. Success Metrics

| Metric | Target | Measurement |
|---|---|---|
| Quote API latency (p99) | < 50ms | Prometheus histogram |
| Quote streaming latency (cross-region) | < 100ms | OpenTelemetry traces |
| Order processing latency (p99) | < 500ms | Prometheus histogram |
| Service availability | > 99.9% per service | Istio metrics |
| GDPR erasure completion time | < 24 hours | Custom metric |
| Deployment frequency | Independent per service, ≥1/week | CI/CD metrics |
| Mean time to recovery (MTTR) | < 15 minutes | Incident tracking |
| Zero-downtime during migration | 0 minutes total outage | Monitoring |

---

## 13. Technology Stack Summary

| Layer | Technology |
|---|---|
| Runtime | Java 17, Spring Boot 3 |
| API | REST (OpenAPI 3.0), WebSocket, gRPC (inter-service) |
| Messaging | Apache Kafka 3.x, Confluent Schema Registry |
| Database | PostgreSQL 15 (per-service) |
| Caching | Redis 7 Cluster |
| CDC | Debezium |
| Container Orchestration | Kubernetes 1.28+ |
| Service Mesh | Istio 1.20+ |
| Observability | OpenTelemetry, Jaeger, Prometheus, Grafana, EFK |
| CI/CD | GitHub Actions, ArgoCD (GitOps) |
| Identity | Keycloak (OAuth2/OIDC) |
| Batch Processing | Spring Batch, Apache Camel |
| Chaos Engineering | Chaos Mesh |

---

## Appendix A: Event Catalog

| Event | Producer | Consumer(s) | Schema |
|---|---|---|---|
| `quotes.price-updates` | Quote Service | WebSocket Gateways, Order Service | `{symbol, price, volume, timestamp}` |
| `orders.pending` | Order Service | Order Service (async processor) | `{orderId, userId, symbol, type, quantity, price}` |
| `orders.completed` | Order Service | Portfolio Service, Settlement Adapter | `{orderId, userId, symbol, type, quantity, price, completionDate}` |
| `accounts.erasure` | Account Service | Order Service, Portfolio Service | `{userId, requestId, timestamp}` |
| `accounts.erasure.ack` | Order/Portfolio Service | Account Service | `{userId, requestId, serviceName, status}` |
| `holdings.updates` | Portfolio Service | Account Service (balance calc) | `{userId, holdingId, action, symbol, quantity}` |
| `settlements.confirmed` | Settlement Adapter | Order Service | `{orderId, settlementDate, status, errorCode}` |

## Appendix B: API Gateway Routing Table (Istio)

| Path Pattern | Target Service | Auth Required |
|---|---|---|
| `/api/v1/accounts/**` | Account Service | Yes |
| `/api/v1/quotes/**` | Quote Service | No (public) |
| `/api/v1/market/**` | Quote Service | No (public) |
| `/api/v1/orders/**` | Order Service | Yes |
| `/api/v1/portfolios/**` | Portfolio Service | Yes |
| `/api/v1/admin/**` | Market Simulation Service | Yes (admin role) |
| `/ws/quotes/**` | WebSocket Gateway | No |
| `/**` (fallback) | Monolith (during transition) | Varies |
