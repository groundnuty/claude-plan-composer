# Plan

## DayTrader 7 Monolith-to-Microservices Migration Plan

### 1. Executive Summary

This plan decomposes the DayTrader 7 Java EE 7 monolith into independently deployable microservices on Kubernetes with Istio. The migration uses a strangler fig approach to ensure zero downtime, addresses GDPR data residency for EU users, integrates with a legacy COBOL settlement system, and delivers real-time market data streaming across three regional data centers (US-East, EU-West, APAC) within a <100ms latency budget.

---

### 2. Current Architecture Analysis

#### 2.1 Monolith Structure

The existing DayTrader 7 application is a single EAR deployment on OpenLiberty/WebSphere Liberty composed of:

| Module | Purpose | Key Classes |
|---|---|---|
| `daytrader-ee7-ejb` | Business logic (EJBs), JPA entities, JMS MDBs | `TradeAction`, `TradeSLSBBean`, `TradeSLSBRemote`, `TradeStreamerMDB`, `TradeBrokerMDB`, `DirectSLSBBean` |
| `daytrader-ee7-web` | Servlets, JSPs, REST/JSON endpoints | `TradeAppServlet`, `TradeServletAction`, `TradeScenarioServlet`, REST resources |
| `daytrader-ee7-wlpcfg` | Liberty server.xml, JNDI, datasource config | Server configuration, feature list |
| `daytrader-ee7` | Parent EAR build module | Maven aggregator |
| `sample.daytrader7` | Root project | Top-level POM |

#### 2.2 Entity Model (JPA Entities)

- **AccountDataBean** — user account (profile, balance, creation date)
- **AccountProfileDataBean** — user profile (address, email, credit card)
- **HoldingDataBean** — stock holdings in a portfolio
- **OrderDataBean** — buy/sell orders (status, type, quantity, price, timestamps)
- **QuoteDataBean** — stock quotes (symbol, price, volume, change)

#### 2.3 Key Integration Points

- **JMS**: `TradeBrokerMDB` (async order processing), `TradeStreamerMDB` (market data)
- **JPA/JDBC**: Single relational database (Derby default, DB2 production)
- **EJB Remote**: `TradeSLSBRemote` interface for inter-tier calls
- **Transactions**: 2-phase commit across JMS + DB operations

#### 2.4 Identified Bounded Contexts

Through domain analysis of the codebase, five bounded contexts emerge:

1. **Account Management** — registration, authentication, profile CRUD, balance management
2. **Portfolio Management** — holdings tracking, portfolio valuation, gain/loss calculation
3. **Quote Service** — stock quote lookup, market data, price streaming
4. **Order Processing** — buy/sell order lifecycle (open → processing → closed/cancelled)
5. **Market Simulation & Benchmarking** — load generation, scenario execution, database population

---

### 3. Target Microservice Architecture

#### 3.1 Service Decomposition

```
┌─────────────────────────────────────────────────────────────┐
│                    API Gateway (Istio Ingress)               │
└───────┬──────────┬──────────┬──────────┬──────────┬─────────┘
        │          │          │          │          │
   ┌────▼───┐ ┌───▼────┐ ┌──▼───┐ ┌───▼────┐ ┌───▼──────┐
   │Account │ │Portfolio│ │Quote │ │ Order  │ │Benchmark │
   │Service │ │Service  │ │Service│ │Service │ │Service   │
   └───┬────┘ └───┬────┘ └──┬───┘ └───┬────┘ └───┬──────┘
       │          │         │         │           │
   ┌───▼───┐ ┌───▼───┐ ┌──▼────┐ ┌──▼───┐  ┌───▼───┐
   │AccountDB│ │PortDB │ │QuoteDB│ │OrderDB│ │BenchDB│
   └────────┘ └───────┘ └───────┘ └──────┘  └───────┘
                                      │
                              ┌───────▼────────┐
                              │COBOL Settlement │
                              │   Adapter       │
                              └────────────────┘
```

#### 3.2 Service Specifications

**Service 1: Account Service**
- **Responsibility**: User registration, authentication, profile management, balance operations
- **Entities owned**: `AccountDataBean`, `AccountProfileDataBean`
- **API**: REST (gRPC internal), JWT-based auth
- **Database**: PostgreSQL (per-region, EU data in EU-West)
- **GDPR**: Primary controller for user PII; implements right-to-erasure orchestration
- **Tech stack**: Spring Boot 3 / Quarkus, JPA/Hibernate

**Service 2: Portfolio Service**
- **Responsibility**: Holdings tracking, portfolio valuation, gain/loss
- **Entities owned**: `HoldingDataBean`
- **API**: REST + gRPC
- **Dependencies**: Quote Service (for valuation), Account Service (for ownership)
- **Database**: PostgreSQL

**Service 3: Quote Service**
- **Responsibility**: Stock quote CRUD, real-time price streaming, market data distribution
- **Entities owned**: `QuoteDataBean`
- **API**: REST (query), WebSocket + Server-Sent Events (streaming), gRPC (internal)
- **Database**: PostgreSQL + Redis (hot cache for latest quotes)
- **Streaming**: Apache Kafka for cross-region replication (see §4.3)
- **Scaling**: Horizontally scaled; read-heavy, stateless

**Service 4: Order Service**
- **Responsibility**: Buy/sell order lifecycle, order matching, trade execution
- **Entities owned**: `OrderDataBean`
- **API**: REST (submit/query), async via Kafka (order events)
- **Dependencies**: Quote Service (price at execution), Portfolio Service (update holdings), Account Service (balance debit/credit)
- **Database**: PostgreSQL
- **Messaging**: Kafka topics — `orders.submitted`, `orders.executed`, `orders.cancelled`
- **Settlement**: Produces events consumed by COBOL Settlement Adapter

**Service 5: Benchmark/Admin Service**
- **Responsibility**: Database population, scenario execution, load generation, system health
- **API**: REST (admin endpoints)
- **Dependencies**: All other services
- **Database**: Own metrics DB (optional)

**Service 6: COBOL Settlement Adapter**
- **Responsibility**: Bridge between Order Service events and legacy COBOL settlement system
- **Integration**: Consumes `orders.executed` from Kafka → transforms to fixed-width files → deposits via SFTP on batch schedule → reads settlement confirmations → publishes `settlement.completed` events
- **Pattern**: Anti-corruption layer (ACL)

#### 3.3 Cross-Cutting Infrastructure

| Component | Technology | Purpose |
|---|---|---|
| API Gateway | Istio Ingress Gateway | Routing, TLS termination, rate limiting |
| Service Mesh | Istio | mTLS, circuit breakers, retries, traffic shaping |
| Message Broker | Apache Kafka (3 clusters, cross-region MirrorMaker 2) | Async events, market data streaming |
| Distributed Tracing | OpenTelemetry → Jaeger | End-to-end request tracing |
| Service Registry | Kubernetes DNS + Istio | Service discovery |
| Secret Management | HashiCorp Vault / K8s Secrets | Credentials, certificates |
| CI/CD | Tekton / GitHub Actions | Per-service pipelines |
| Container Registry | Harbor / ECR | Image storage |
| Monitoring | Prometheus + Grafana | Metrics, alerting |
| Logging | Fluentd → Elasticsearch → Kibana | Centralized logs |

---

### 4. Data Strategy

#### 4.1 Database-per-Service

Each microservice owns its datastore. Data previously joined in a single DB is now accessed via APIs or events.

**Migration approach for data decomposition:**
1. Identify table ownership per bounded context
2. Create schema-level separation in the monolith DB first (schema-per-context)
3. Migrate reads to service APIs using the strangler pattern
4. Migrate writes last, switching the source of truth
5. Drop cross-context foreign keys (replace with eventual consistency)

**Current shared tables → service ownership:**

| Table(s) | Owner Service | Access Pattern for Others |
|---|---|---|
| `accountejb`, `accountprofileejb` | Account Service | Sync API call |
| `holdingejb` | Portfolio Service | Sync API call |
| `quoteejb` | Quote Service | Sync API + Kafka events |
| `orderejb` | Order Service | Sync API + Kafka events |

#### 4.2 GDPR Data Residency & Right to Erasure

**Data residency:**
- Account Service deploys region-aware instances. EU user data is stored exclusively in EU-West PostgreSQL.
- A `region` field on account records determines routing. The API Gateway (Istio) uses header-based routing to direct EU users to EU-West Account Service instances.
- Quote and Order data is pseudonymized: orders reference an opaque `accountId` UUID rather than PII. Only the Account Service holds the mapping from UUID → personal data.

**Right to erasure flow:**
1. User requests deletion via Account Service
2. Account Service publishes `account.erasure-requested` event to Kafka with the `accountId`
3. Each service with user-linked data (Portfolio, Order) subscribes and:
   - Anonymizes or deletes records associated with that `accountId`
   - Publishes `erasure.completed.<service>` confirmation
4. Account Service waits for all confirmations (saga pattern with timeout)
5. Account Service hard-deletes the account and profile records
6. Audit log entry written (required for GDPR compliance proof)

**Data classification:**

| Data | Classification | Residency Rule |
|---|---|---|
| Account profile (name, email, address, credit card) | PII — Restricted | EU-only for EU users |
| Account balance, ID | Business-sensitive | EU-only for EU users |
| Holdings | Business-sensitive (linked to accountId) | Follow account region |
| Orders | Business-sensitive (linked to accountId) | Follow account region |
| Quotes | Public market data | All regions (replicated) |

#### 4.3 Real-Time Market Data Streaming

**Architecture:**

```
Quote Service (US-East, primary writer)
        │
        ▼
  Kafka Topic: quotes.realtime
        │
   ┌────┼────────────────┐
   │    │                 │
   ▼    ▼                 ▼
US-East  EU-West         APAC
Kafka    Kafka           Kafka
Cluster  Cluster         Cluster
(MirrorMaker 2)    (MirrorMaker 2)
   │       │               │
   ▼       ▼               ▼
Quote    Quote            Quote
Service  Service          Service
(local   (local           (local
 replica) replica)         replica)
   │       │               │
   ▼       ▼               ▼
WebSocket/SSE clients   WebSocket/SSE clients
```

**Latency budget (<100ms intra-region):**
- Kafka MirrorMaker 2 provides cross-region replication (budget: ~50-80ms inter-region, acceptable for near-real-time)
- Within a region, Quote Service reads from the local Kafka cluster and pushes to connected WebSocket/SSE clients (<10ms)
- Intra-region delivery: Kafka consumer → Quote Service → client < 20ms
- Redis used as a local read-through cache for REST-based quote lookups (sub-millisecond)

**Topic design:**
- `quotes.realtime` — partitioned by stock symbol (enables ordered updates per symbol)
- `quotes.snapshot` — compacted topic for latest-value semantics (new consumers get current state)

#### 4.4 Event-Driven Communication

**Key Kafka topics:**

| Topic | Producer | Consumers | Purpose |
|---|---|---|---|
| `quotes.realtime` | Quote Service | All Quote Service replicas, Portfolio Service | Price updates |
| `orders.submitted` | Order Service | Order Service (processing partition) | New order intake |
| `orders.executed` | Order Service | Portfolio Service, Account Service, Settlement Adapter | Trade completed |
| `orders.cancelled` | Order Service | Account Service (refund) | Order cancellation |
| `account.erasure-requested` | Account Service | Portfolio, Order, Benchmark | GDPR erasure |
| `settlement.completed` | Settlement Adapter | Order Service | COBOL settlement confirmation |

---

### 5. Legacy COBOL Settlement Integration

#### 5.1 Adapter Design

The COBOL Settlement Adapter is a dedicated microservice implementing the Anti-Corruption Layer pattern:

```
Order Service                    Settlement Adapter                 COBOL System
     │                                │                                  │
     │── orders.executed ──►          │                                  │
     │                     Transform to fixed-width                      │
     │                     Accumulate in batch buffer                    │
     │                                │                                  │
     │                     [Scheduled: EOD 18:00 UTC]                    │
     │                                │── SFTP PUT ──────────────────►   │
     │                                │   settlement_YYYYMMDD.dat        │
     │                                │                                  │
     │                                │◄── SFTP GET (next morning) ──    │
     │                                │   confirm_YYYYMMDD.dat           │
     │                                │                                  │
     │◄── settlement.completed ──     │ Parse confirmation               │
     │                                │ Publish events                   │
```

#### 5.2 Fixed-Width File Format (Example)

```
Record layout (200 bytes per line):
Pos 1-10:   Order ID (right-padded)
Pos 11-20:  Account ID
Pos 21-28:  Trade Date (YYYYMMDD)
Pos 29-36:  Settlement Date (YYYYMMDD)
Pos 37-46:  Symbol (right-padded)
Pos 47-47:  Side (B=Buy, S=Sell)
Pos 48-60:  Quantity (right-justified, zero-padded)
Pos 61-75:  Price (right-justified, 4 decimal places implied)
Pos 76-90:  Total Amount
Pos 91-200: Reserved/Filler
```

#### 5.3 Resilience

- **Retry with idempotency**: Each file is named with date + sequence number; COBOL system is idempotent on re-processing
- **Dead letter queue**: Failed transformations go to `settlement.dlq` Kafka topic for manual review
- **Monitoring**: Alert if confirmation file not received within SLA (e.g., T+1 by 08:00 UTC)
- **Fallback**: Manual settlement file upload via admin UI in Benchmark Service

---

### 6. Kubernetes & Istio Deployment Architecture

#### 6.1 Cluster Topology

Three Kubernetes clusters (one per region):

| Cluster | Region | Services Deployed | Data Stores |
|---|---|---|---|
| `k8s-us-east` | US-East | All services (primary) | All DBs (primary for Quote, Order, Benchmark) |
| `k8s-eu-west` | EU-West | Account*, Portfolio*, Quote (replica), Order* | Account DB (EU primary), Portfolio DB (EU), Order DB (EU) |
| `k8s-apac` | APAC | Quote (replica), Order (read replica) | Quote cache (Redis), Order read replica |

*EU user traffic routed here for GDPR compliance

#### 6.2 Istio Configuration

**Circuit breakers** (per-service DestinationRule):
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
        h2UpgradePolicy: UPGRADE
        maxRequestsPerConnection: 10
    outlierDetection:
      consecutive5xxErrors: 5
      interval: 30s
      baseEjectionTime: 60s
      maxEjectionPercent: 50
```

**Health checks** (per-service Deployment):
```yaml
livenessProbe:
  httpGet:
    path: /health/live
    port: 8080
  initialDelaySeconds: 30
  periodSeconds: 10
readinessProbe:
  httpGet:
    path: /health/ready
    port: 8080
  initialDelaySeconds: 15
  periodSeconds: 5
```

**Distributed tracing** (OpenTelemetry sidecar):
- All services instrumented with OpenTelemetry Java agent (auto-instrumentation)
- Trace context propagated via W3C TraceContext headers through Istio
- Traces exported to Jaeger backend
- Kafka messages carry trace context in headers for end-to-end tracing across async boundaries

#### 6.3 Horizontal Pod Autoscaler Targets

| Service | Min Replicas | Max Replicas | Scaling Metric |
|---|---|---|---|
| Quote Service | 3 | 50 | CPU 60%, custom: WebSocket connections |
| Order Service | 3 | 30 | CPU 70%, custom: Kafka consumer lag |
| Account Service | 2 | 10 | CPU 70% |
| Portfolio Service | 2 | 15 | CPU 70% |
| Benchmark Service | 1 | 3 | Manual |
| Settlement Adapter | 1 | 2 | Manual (batch) |

---

### 7. Migration Sequencing (Strangler Fig)

The migration is executed in 6 phases over approximately 9-12 months. At every phase, the system remains fully operational.

#### Phase 0: Foundation (Weeks 1-4)

**Objective**: Set up infrastructure and observability without changing the monolith.

- Provision Kubernetes clusters in all 3 regions
- Deploy Istio service mesh
- Deploy Kafka clusters (3 regions) with MirrorMaker 2
- Set up OpenTelemetry collector, Jaeger, Prometheus, Grafana
- Set up CI/CD pipelines (Tekton)
- Deploy the monolith as-is in a container on Kubernetes (lift-and-shift)
- Configure Istio Ingress Gateway to route all traffic to the monolith

**Milestone**: Monolith running on K8s with full observability. Zero user impact.

#### Phase 1: Extract Quote Service (Weeks 5-10)

**Rationale**: Lowest risk extraction — Quote data is read-heavy, has minimal writes, no PII, and no transactional coupling with other entities. Highest scaling benefit.

**Steps**:
1. Create Quote Service with REST API matching the monolith's quote endpoints
2. Replicate `quoteejb` table to Quote Service's PostgreSQL (CDC via Debezium)
3. Implement Redis cache layer
4. Implement Kafka-based real-time streaming (`quotes.realtime` topic)
5. Deploy Quote Service to all 3 regions
6. Configure Istio traffic splitting: 5% → Quote Service, 95% → monolith
7. Gradually shift traffic (canary): 5% → 25% → 50% → 100%
8. Once at 100%, the monolith's quote reads become proxied to Quote Service
9. Switch quote writes to Quote Service (monolith publishes price updates to Kafka, Quote Service is now source of truth)
10. Remove quote logic from monolith's EJB layer (replace with REST client to Quote Service)

**Rollback**: Istio traffic routing reverts to monolith instantly.

#### Phase 2: Extract Account Service (Weeks 11-18)

**Rationale**: Enables GDPR compliance and is a prerequisite for Order/Portfolio extraction.

**Steps**:
1. Create Account Service with full account/profile CRUD + auth endpoints
2. Implement region-aware deployment (EU users → EU-West instance)
3. Migrate `accountejb`/`accountprofileejb` tables with Debezium CDC
4. Implement JWT-based authentication (replacing container-managed auth)
5. Deploy to US-East and EU-West clusters
6. Strangler routing via Istio: auth + account endpoints → Account Service
7. Canary rollout: 5% → 25% → 50% → 100%
8. Implement GDPR erasure orchestration (saga)
9. Monolith updated to call Account Service API for account lookups
10. Remove account logic from monolith EJB layer

**GDPR gate**: EU data residency validated before Phase 2 completion. Penetration test and data audit.

#### Phase 3: Extract Order Service + Settlement Adapter (Weeks 19-28)

**Rationale**: Most complex extraction due to transactional requirements and COBOL integration. Depends on Account and Quote services being extracted.

**Steps**:
1. Create Order Service with order submission, status, and history endpoints
2. Replace JMS MDB (`TradeBrokerMDB`) with Kafka consumer for async order processing
3. Implement saga pattern for order execution:
   - Debit account balance (Account Service)
   - Execute at current price (Quote Service)
   - Create holding (Portfolio Service — still in monolith, use direct call)
   - If any step fails → compensating transactions
4. Build COBOL Settlement Adapter:
   - Kafka consumer for `orders.executed`
   - Fixed-width file generator
   - SFTP client for file exchange
   - Confirmation file parser
5. Run Settlement Adapter in parallel with existing batch process (dual-write verification for 2 weeks)
6. Canary rollout for Order Service: 5% → 100%
7. Cut over settlement to adapter (retire existing batch job)
8. Remove order logic from monolith

**Critical test**: End-of-day settlement reconciliation between old and new paths must match for 10 consecutive business days before cutover.

#### Phase 4: Extract Portfolio Service (Weeks 29-34)

**Rationale**: Depends on Order Service (holding creation) and Quote Service (valuation).

**Steps**:
1. Create Portfolio Service with holdings CRUD + valuation endpoints
2. Migrate `holdingejb` table
3. Subscribe to `orders.executed` events to maintain holdings
4. Integrate with Quote Service for real-time portfolio valuation
5. Canary rollout: 5% → 100%
6. Remove portfolio logic from monolith

#### Phase 5: Extract Benchmark Service + Decommission Monolith (Weeks 35-40)

**Steps**:
1. Create Benchmark Service (admin endpoints, DB population, scenario orchestration)
2. Benchmark Service calls other microservices to populate test data
3. Migrate remaining monolith endpoints
4. Route 100% traffic to microservices
5. Keep monolith running (dark, no traffic) for 2 weeks as safety net
6. Decommission monolith

**Milestone**: Monolith fully decommissioned. All traffic served by microservices.

#### Phase 6: Optimization (Weeks 41-48)

- Performance tuning of Kafka cross-region replication
- Fine-tune HPA thresholds based on production traffic patterns
- Implement advanced Istio traffic policies (retry budgets, fault injection testing)
- Chaos engineering tests (kill services, simulate region failure)
- Load testing at scale with Benchmark Service
- Documentation and team training

---

### 8. Risk Mitigation

| # | Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|---|
| 1 | Data inconsistency during dual-write period | High | High | Use Debezium CDC for one-way sync; reconciliation jobs run hourly; automated alerts on divergence |
| 2 | Cross-region Kafka replication exceeds 100ms budget | Medium | High | Pre-provision dedicated inter-region links; tune MirrorMaker 2 batch sizes; measure baseline before Phase 1 completion; fallback to regional write-through if needed |
| 3 | COBOL settlement adapter produces incorrect files | Medium | Critical | 10-day parallel run with reconciliation before cutover; character encoding tests; field-level validation |
| 4 | Distributed transaction failures in Order saga | High | High | Implement compensating transactions for every saga step; dead-letter queues; manual intervention dashboard |
| 5 | GDPR erasure misses data in a service | Low | Critical | Erasure integration tests in CI; audit log tracks per-service confirmation; quarterly GDPR compliance audit |
| 6 | Service extraction breaks monolith functionality | Medium | High | Feature flags per extraction; Istio traffic routing enables instant rollback; comprehensive integration test suite |
| 7 | Latency increase from network hops (EJB local → REST remote) | High | Medium | gRPC for internal service-to-service; Redis caching; connection pooling; latency budgets in SLOs |
| 8 | Team skill gap (Java EE → cloud-native) | Medium | Medium | Training sprints in Phase 0; pair programming; start with simplest extraction (Quote Service) |

---

### 9. Testing Strategy

#### 9.1 Per-Phase Testing

- **Unit tests**: Each microservice has >80% code coverage
- **Contract tests**: Pact-based consumer-driven contract tests between all service pairs
- **Integration tests**: Each service tested against real DB + Kafka (Testcontainers)
- **E2E tests**: Automated trading scenarios (login → quote → buy → sell → verify portfolio)
- **Performance tests**: JMeter/Gatling load tests matching DayTrader benchmark workload
- **Chaos tests**: Istio fault injection (delay, abort) to verify circuit breakers

#### 9.2 Migration-Specific Tests

- **Shadow traffic**: Replay production traffic to new service; compare responses with monolith (diff testing)
- **Data reconciliation**: Automated jobs compare monolith DB with microservice DBs during CDC sync
- **Settlement reconciliation**: Compare COBOL adapter output with legacy batch output for 10 business days
- **GDPR erasure dry-run**: Execute erasure flow in staging; verify all services confirm deletion

---

### 10. Observability & SLOs

#### 10.1 Service-Level Objectives

| Service | Availability | Latency (p99) | Error Budget |
|---|---|---|---|
| Quote Service | 99.95% | 50ms (REST), 20ms (WebSocket push) | 22 min/month |
| Order Service | 99.9% | 200ms (submission) | 44 min/month |
| Account Service | 99.9% | 100ms | 44 min/month |
| Portfolio Service | 99.9% | 150ms | 44 min/month |

#### 10.2 Key Dashboards

- **Migration progress**: % traffic routed to microservices vs. monolith (Istio metrics)
- **Cross-region replication lag**: Kafka MirrorMaker 2 consumer lag per topic per region
- **Order saga health**: Success/failure/compensation rates
- **GDPR compliance**: Erasure request completion time, pending requests
- **Settlement adapter**: Files sent/received, reconciliation status

---

### 11. Team Structure Recommendation

Align teams with service ownership (inverse Conway's law):

| Team | Owns | Size |
|---|---|---|
| Platform Team | K8s, Istio, Kafka, CI/CD, Observability | 3-4 engineers |
| Account Team | Account Service, GDPR compliance | 2-3 engineers |
| Trading Team | Order Service, Settlement Adapter | 3-4 engineers |
| Market Data Team | Quote Service, real-time streaming | 2-3 engineers |
| Portfolio Team | Portfolio Service | 2 engineers |

---

### 12. Timeline Summary

```
Month:  1    2    3    4    5    6    7    8    9    10   11   12
        ├────┤
        Phase 0: Foundation
             ├─────────┤
             Phase 1: Quote Service
                       ├───────────────┤
                       Phase 2: Account Service
                                       ├──────────────────┤
                                       Phase 3: Order + Settlement
                                                          ├─────────┤
                                                          Phase 4: Portfolio
                                                                    ├─────────┤
                                                                    Phase 5: Decommission
                                                                              ├─────────┤
                                                                              Phase 6: Optimize
```

**Key Decision Gates:**
- **Gate 1** (end of Phase 1): Quote Service handling 100% traffic with acceptable latency → proceed
- **Gate 2** (end of Phase 2): GDPR audit passed, EU data residency confirmed → proceed
- **Gate 3** (end of Phase 3): 10-day settlement reconciliation passed → proceed
- **Gate 4** (end of Phase 5): All traffic on microservices, monolith dark for 2 weeks → decommission approved

---

### 13. Success Criteria

1. All five business services deployed independently on Kubernetes across 3 regions
2. Quote updates delivered within <100ms intra-region (measured p99)
3. EU user PII stored exclusively in EU-West; right-to-erasure completes within 72 hours
4. COBOL settlement adapter produces identical results to legacy batch process
5. Zero unplanned downtime during the entire migration
6. Each service independently deployable with its own CI/CD pipeline
7. Circuit breakers prevent cascading failures (verified via chaos testing)
8. Distributed traces cover 100% of requests end-to-end (OpenTelemetry)
