# Plan

## DayTrader 7 Monolith-to-Microservices Migration Plan

### 1. Executive Summary

This plan details the incremental migration of Apache DayTrader 7 — a Java EE 7 stock trading benchmark application — from a monolithic deployment on OpenLiberty to a suite of independently deployable microservices on Kubernetes with Istio. The migration must satisfy real-time streaming to 3 regions (<100ms latency), GDPR data residency for EU users, integration with a legacy COBOL settlement system, and zero-downtime coexistence via the strangler fig pattern.

---

### 2. Current Architecture Analysis

#### 2.1 Monolith Structure

DayTrader 7 is packaged as a single EAR deployed to WebSphere/OpenLiberty, composed of:

| Module | Responsibility | Key Technologies |
|--------|---------------|-----------------|
| `daytrader-ee7-ejb` | Business logic: trade operations, account management, portfolio tracking, quote retrieval | Session EJBs, MDBs, JPA entities, JMS |
| `daytrader-ee7-web` | Presentation and API layer: servlets, JSPs, REST endpoints, WebSockets | Servlets, JSP, JSF, JAX-RS, WebSocket |
| `daytrader-ee7-wlpcfg` | Liberty server configuration, datasources, JMS config | server.xml, JNDI |
| `daytrader-ee7` | Parent Maven aggregator | Maven |
| `sample.daytrader7` | Root project | Maven |

#### 2.2 Key Domain Entities

- **AccountDataBean** — user account (profile, balance, creation date)
- **AccountProfileDataBean** — user profile (address, email, credit card)
- **HoldingDataBean** — stock holdings in a user's portfolio
- **OrderDataBean** — buy/sell orders with status tracking
- **QuoteDataBean** — stock quotes (symbol, price, volume, change)

#### 2.3 Integration Points

- **JMS Queues**: `TradeBrokerQueue` for asynchronous order processing; `TradeStreamerTopic` for quote price change notifications
- **Database**: Single relational DB (Derby/DB2) with all tables in one schema
- **TradeAction facade**: Central entry point routing to either direct JDBC, EJB session bean, or JMS-based execution modes

#### 2.4 Identified Coupling Points

1. `TradeAction` class acts as a god-object facade spanning all domains
2. `TradeDirect` / `TradeJEE` implementations mix account, order, quote, and holding operations
3. JPA entities share a single persistence unit with foreign key relationships across domains
4. Session state held in HTTP session across all operations
5. JMS MDB (`DTBroker3MDB`) handles order completion and directly updates accounts and holdings

---

### 3. Target Microservice Decomposition

#### 3.1 Service Boundaries (Domain-Driven Design)

Six microservices extracted along bounded context lines, plus three infrastructure services:

| Service | Domain | Source Components | Scaling Profile |
|---------|--------|------------------|----------------|
| **Quote Service** | Market data retrieval and streaming | `QuoteDataBean`, quote-related methods in `TradeAction`, `TradeStreamerTopic` | High throughput, read-heavy, multi-region |
| **Order Service** | Buy/sell order lifecycle | `OrderDataBean`, `TradeBrokerQueue`, `DTBroker3MDB`, order methods in `TradeAction` | Burst-capable, write-heavy |
| **Account Service** | User accounts and profiles | `AccountDataBean`, `AccountProfileDataBean`, login/register/profile methods | Moderate, GDPR-sensitive |
| **Portfolio Service** | Holdings management | `HoldingDataBean`, getHoldings/getHolding methods | Moderate, read-heavy |
| **Market Service** | Market simulation (buy/sell orchestration, benchmark reset) | `resetTrade`, `createQuote`, market summary methods | Low frequency, admin |
| **Gateway Service** | API gateway, request routing, session management | Web module servlets, JSP rendering (initially proxied) | Scales with user load |

**Infrastructure Services:**

| Service | Responsibility |
|---------|---------------|
| **Settlement Adapter** | Bridge to COBOL settlement system via file exchange |
| **GDPR Controller** | Cross-service erasure orchestration, data residency enforcement |
| **Streaming Relay** | Multi-region quote streaming with regional fan-out |

#### 3.2 Service Communication

```
┌─────────────┐     gRPC/REST      ┌───────────────┐
│   Gateway    │───────────────────▶│ Quote Service  │──▶ Streaming Relay ──▶ Regional DCs
│   Service    │                    └───────────────┘
│              │     REST           ┌───────────────┐     Kafka          ┌──────────────────┐
│              │───────────────────▶│ Order Service  │──────────────────▶│ Settlement       │
│              │                    └───────┬───────┘                    │ Adapter          │
│              │     REST           ┌───────┴───────┐                   └──────────────────┘
│              │───────────────────▶│Portfolio Service│
│              │                    └───────────────┘
│              │     REST           ┌───────────────┐
│              │───────────────────▶│Account Service │
│              │                    └───────────────┘
│              │     REST           ┌───────────────┐
│              │───────────────────▶│ Market Service │
└─────────────┘                    └───────────────┘
```

**Synchronous**: REST/gRPC for query operations (quote lookup, account info, portfolio view)
**Asynchronous**: Apache Kafka for order processing pipeline, quote price change events, settlement file triggers, and GDPR erasure commands

---

### 4. Data Strategy

#### 4.1 Database Per Service

Each service owns its data store. No shared databases.

| Service | Database | Technology | Notes |
|---------|----------|-----------|-------|
| Quote Service | `quotes_db` | PostgreSQL + Redis cache | Read-optimized, replicated to all 3 regions |
| Order Service | `orders_db` | PostgreSQL | Write-heavy, event-sourced order states |
| Account Service | `accounts_db` | PostgreSQL | EU instance for EU users (GDPR) |
| Portfolio Service | `holdings_db` | PostgreSQL | Joined with order events via eventual consistency |
| Market Service | `market_db` | PostgreSQL | Admin/benchmark data |

#### 4.2 Data Migration Approach

**Phase 1 — Shared database, logical separation:**
- Introduce schema prefixes (`quote_`, `order_`, `account_`, `holding_`) in the monolith
- Remove cross-domain foreign keys; replace with application-level references (IDs only)
- Add `data_region` column to account tables for GDPR routing

**Phase 2 — Database per service:**
- Provision per-service databases
- Use Change Data Capture (CDC) via Debezium to synchronize during transition
- Services read from own DB, writes dual-published during cutover
- Validate consistency with shadow-read verification

**Phase 3 — Cut the cord:**
- Remove CDC pipelines after full cutover
- Cross-service references via API calls or cached projections
- Sagas for distributed transactions (order → account balance deduction → holding creation)

#### 4.3 Saga Pattern for Order Processing

The current monolith executes order completion in a single JTA transaction. In microservices, this becomes a choreography-based saga:

1. **Order Service** creates order (status: PENDING) → publishes `OrderCreated` event
2. **Account Service** reserves funds → publishes `FundsReserved` event
3. **Quote Service** validates current price → publishes `PriceConfirmed` event
4. **Order Service** completes order (status: COMPLETED) → publishes `OrderCompleted` event
5. **Portfolio Service** creates/updates holding based on `OrderCompleted`
6. **Settlement Adapter** records trade for end-of-day batch

**Compensating transactions**: If any step fails, compensating events roll back prior steps (e.g., `FundsReleased` if price validation fails).

---

### 5. Real-Time Streaming Architecture (Constraint 1)

#### 5.1 Multi-Region Streaming Design

```
                              ┌──────────────────┐
                              │  Quote Service    │
                              │  (Origin: US-East)│
                              └────────┬─────────┘
                                       │ Kafka topic: quote.updates
                              ┌────────▼─────────┐
                              │  Streaming Relay  │
                              │  (US-East primary)│
                              └──┬──────┬──────┬──┘
                    ┌────────────┘      │      └────────────┐
                    ▼                   ▼                    ▼
           ┌──────────────┐   ┌──────────────┐    ┌──────────────┐
           │  US-East DC  │   │  EU-West DC  │    │  APAC DC     │
           │  WebSocket   │   │  WebSocket   │    │  WebSocket   │
           │  Gateway     │   │  Gateway     │    │  Gateway     │
           └──────────────┘   └──────────────┘    └──────────────┘
```

#### 5.2 Latency Budget (<100ms)

| Segment | Budget | Implementation |
|---------|--------|---------------|
| Quote change → Kafka publish | 5ms | In-process Kafka producer, async send |
| Kafka → Streaming Relay | 10ms | Co-located Kafka consumer, batch size=1 |
| Relay → Regional fan-out | 50ms | Kafka MirrorMaker 2 / Confluent Cluster Linking between regions |
| Regional Kafka → WebSocket push | 15ms | Regional WebSocket gateway consuming local Kafka |
| WebSocket → Client | 20ms | Client connects to nearest regional DC via GeoDNS |

**Total estimated**: ~80ms (within 100ms budget)

#### 5.3 Technology Choices

- **Inter-region replication**: Kafka MirrorMaker 2 with `sync.topic.configs.enabled=true`
- **Client delivery**: WebSocket (replacing current `TradeStreamerTopic` JMS topic)
- **Fallback**: Server-Sent Events (SSE) for clients that cannot maintain WebSocket connections
- **Regional affinity**: Istio locality-aware load balancing; GeoDNS for client connection routing

---

### 6. GDPR Compliance Strategy (Constraint 2)

#### 6.1 Data Residency

- **Account Service** deploys two database instances:
  - `accounts_db_eu` (EU-West region) — stores all EU user data
  - `accounts_db_default` (US-East region) — stores non-EU user data
- **Routing logic**: `GdprDataRouter` middleware inspects user region at registration time; all subsequent requests route to the correct instance via `x-user-region` header propagated through Istio
- **Order/Portfolio Services**: EU user orders and holdings stored in EU-region database replicas with the same routing pattern

#### 6.2 Right to Erasure

The **GDPR Controller** service orchestrates cross-service erasure:

1. Receives erasure request via `POST /gdpr/erasure/{userId}`
2. Publishes `ErasureRequested` event to Kafka topic `gdpr.erasure`
3. Each service with user data subscribes:
   - Account Service: deletes account + profile, publishes `AccountErased`
   - Order Service: anonymizes orders (replaces PII, retains aggregate data for regulatory), publishes `OrdersAnonymized`
   - Portfolio Service: deletes holdings, publishes `HoldingsErased`
4. GDPR Controller tracks completion via a saga; all services must confirm within 72 hours
5. Audit log of erasure stored (without PII) for compliance proof

#### 6.3 Data Classification

| Data Category | Classification | Erasure Action | Retention |
|--------------|---------------|----------------|-----------|
| Account profile (name, email, address) | PII | Hard delete | Until erasure request |
| Trading history | PII-adjacent | Anonymize (remove user linkage) | 7 years (regulatory) |
| Stock quotes | Non-personal | No action | Indefinite |
| Aggregate market data | Non-personal | No action | Indefinite |

---

### 7. Legacy COBOL Settlement Integration (Constraint 3)

#### 7.1 Settlement Adapter Design

```
┌───────────────┐    Kafka     ┌────────────────────┐    SFTP/MQ     ┌──────────────┐
│ Order Service  │────────────▶│ Settlement Adapter  │──────────────▶│ COBOL System │
│               │  topic:      │                    │  Fixed-width   │              │
│               │  order.      │  - Accumulates     │  files EOD     │              │
│               │  completed   │    completed orders │               │              │
│               │              │  - Formats to       │◀──────────────│              │
│               │              │    fixed-width      │  Settlement   │              │
│               │              │  - Sends batch EOD  │  confirmations│              │
│               │              │  - Parses responses │               │              │
└───────────────┘              └────────────────────┘               └──────────────┘
```

#### 7.2 Adapter Responsibilities

1. **Inbound** (microservices → COBOL):
   - Subscribe to `order.completed` Kafka topic
   - Accumulate completed trades throughout the day in a staging table
   - At scheduled EOD cutoff (configurable, e.g., 16:00 EST):
     - Generate fixed-width settlement file per COBOL format spec
     - Transmit via SFTP to COBOL system's inbound directory (or MQ Series if available)
   - Idempotency: track settlement batch IDs to prevent duplicate submissions

2. **Outbound** (COBOL → microservices):
   - Poll COBOL outbound directory for settlement confirmation files
   - Parse fixed-width responses (settled, failed, pending)
   - Publish `SettlementConfirmed` / `SettlementFailed` events to Kafka
   - Order Service updates order status based on settlement outcome

3. **Error handling**:
   - Dead letter queue for unparseable COBOL responses
   - Alert on settlement file delivery failure (retry with exponential backoff, max 3 attempts)
   - Manual intervention queue for failed settlements with dashboard visibility

#### 7.3 File Format

```
Record Layout (Fixed-width, 200 chars):
Pos  1-10:   Trade ID (right-padded)
Pos 11-20:   Account ID
Pos 21-30:   Symbol (right-padded)
Pos 31-45:   Quantity (decimal, right-aligned)
Pos 46-60:   Price (decimal, right-aligned)
Pos 61-65:   Action (BUY/SELL)
Pos 66-80:   Trade Date (YYYYMMDDHHMMSS)
Pos 81-200:  Reserved/Filler
```

---

### 8. Zero-Downtime Migration Strategy (Constraint 4)

#### 8.1 Strangler Fig Implementation

An API Gateway (Istio ingress + custom routing rules) sits in front of both monolith and microservices, routing requests based on migration phase.

```
Clients ──▶ Istio Ingress Gateway ──┬──▶ Monolith (OpenLiberty)
                                    │
                                    └──▶ Microservices (Kubernetes pods)
```

**Routing approach**: Istio VirtualService rules with URI-based and header-based routing. Traffic gradually shifts from monolith to microservices per domain.

#### 8.2 Migration Phases

| Phase | Duration | What Moves | Coexistence Strategy |
|-------|----------|-----------|---------------------|
| **Phase 0: Foundation** | 4 weeks | Nothing — set up K8s, Istio, CI/CD, observability | Monolith runs unchanged |
| **Phase 1: Quote Service** | 6 weeks | Quote retrieval, streaming | Dual-read: gateway routes `/quotes/*` to new service; monolith quote data synced via CDC |
| **Phase 2: Account Service** | 6 weeks | Account/profile management, login | Feature flag routing; GDPR data residency established |
| **Phase 3: Portfolio Service** | 4 weeks | Holdings retrieval | Reads from new service; writes still through monolith during transition |
| **Phase 4: Order Service** | 8 weeks | Order processing (most complex) | Shadow mode: new service processes in parallel, results compared before cutover |
| **Phase 5: Market & Settlement** | 4 weeks | Market simulation, COBOL adapter | Admin functions, lower risk |
| **Phase 6: Decommission** | 4 weeks | Remove monolith | Final validation, DNS cutover |

**Total estimated duration: 36 weeks (9 months)**

#### 8.3 Cutover Protocol Per Service

1. **Shadow mode** (2 weeks): New service runs in parallel, receives mirrored traffic. Responses compared but not served to clients. Discrepancies logged and investigated.
2. **Canary release** (1 week): 5% → 25% → 50% → 100% traffic shift via Istio weighted routing.
3. **Validation gate**: Automated comparison of response correctness, latency percentiles (p50, p95, p99), and error rates. Canary only advances if metrics are within 5% of monolith baseline.
4. **Rollback**: Istio routing reverts to monolith within seconds if anomaly detected. Circuit breaker on microservice disengages automatically.

#### 8.4 Data Synchronization During Coexistence

- **Debezium CDC** captures changes from monolith DB and publishes to Kafka
- Microservice databases consume CDC events to stay in sync
- When microservice becomes the write primary, CDC direction reverses (microservice → monolith DB) to keep monolith functional for non-migrated features
- Dual-write is avoided (consistency risk); CDC provides eventual consistency with <1s lag

---

### 9. Kubernetes & Istio Deployment (Constraint 5)

#### 9.1 Namespace Strategy

```
k8s-namespaces:
  daytrader-system:      # Shared infrastructure (Kafka, monitoring)
  daytrader-services:    # All microservices
  daytrader-legacy:      # Monolith during transition
  daytrader-eu:          # EU-region services (GDPR)
```

#### 9.2 Health Checks

Every service implements:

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
  initialDelaySeconds: 10
  periodSeconds: 5
startupProbe:
  httpGet:
    path: /health/started
    port: 8080
  failureThreshold: 30
  periodSeconds: 10
```

- `/health/live`: JVM alive, not deadlocked
- `/health/ready`: Database connection pool available, Kafka producer connected
- `/health/started`: Initial data load / cache warm-up complete

#### 9.3 Circuit Breakers (Istio DestinationRule)

```yaml
apiVersion: networking.istio.io/v1beta1
kind: DestinationRule
metadata:
  name: order-service-circuit-breaker
spec:
  host: order-service
  trafficPolicy:
    connectionPool:
      tcp:
        maxConnections: 100
      http:
        h2UpgradePolicy: UPGRADE
        http1MaxPendingRequests: 50
        http2MaxRequests: 100
    outlierDetection:
      consecutive5xxErrors: 3
      interval: 30s
      baseEjectionTime: 60s
      maxEjectionPercent: 50
```

#### 9.4 Distributed Tracing (OpenTelemetry)

- **Instrumentation**: OpenTelemetry Java Agent (auto-instrumentation) attached to each service JVM
- **Propagation**: W3C Trace Context headers propagated through Istio sidecar and application code
- **Backend**: Traces exported to Jaeger (or Grafana Tempo) via OTLP
- **Custom spans**: Order saga steps, COBOL settlement adapter file operations, GDPR erasure workflow
- **Metrics**: RED metrics (Rate, Errors, Duration) per service, exported to Prometheus
- **Dashboards**: Grafana dashboards for service health, latency heatmaps, saga completion rates

#### 9.5 Resource Allocation

| Service | CPU Request | CPU Limit | Memory Request | Memory Limit | Min Replicas | Max Replicas |
|---------|------------|-----------|---------------|-------------|-------------|-------------|
| Quote Service | 500m | 2000m | 512Mi | 1Gi | 3 (one per region) | 20 |
| Order Service | 500m | 2000m | 512Mi | 1Gi | 2 | 15 |
| Account Service | 250m | 1000m | 256Mi | 512Mi | 2 | 8 |
| Portfolio Service | 250m | 1000m | 256Mi | 512Mi | 2 | 8 |
| Market Service | 100m | 500m | 128Mi | 256Mi | 1 | 3 |
| Gateway Service | 500m | 2000m | 256Mi | 512Mi | 3 | 20 |
| Settlement Adapter | 100m | 500m | 128Mi | 256Mi | 1 | 2 |
| Streaming Relay | 500m | 2000m | 512Mi | 1Gi | 3 (one per region) | 10 |

HPA triggers: CPU utilization > 70%, custom metric on request queue depth for Order Service.

---

### 10. Risk Mitigation

#### 10.1 Risk Register

| # | Risk | Likelihood | Impact | Mitigation |
|---|------|-----------|--------|-----------|
| R1 | Data inconsistency during CDC transition | High | High | Shadow-read verification; automated consistency checker comparing monolith and microservice responses |
| R2 | Latency exceeds 100ms for cross-region streaming | Medium | High | Pre-provision inter-region Kafka links; benchmark before Phase 1 completion; fallback to polling with 500ms interval |
| R3 | COBOL adapter file format mismatch | Medium | Medium | Comprehensive integration test suite with sample COBOL files; staging environment with COBOL emulator |
| R4 | Order saga partial failures cause financial inconsistency | Medium | Critical | Saga orchestrator with compensating transactions; daily reconciliation job comparing order totals vs. account balances |
| R5 | GDPR erasure misses a service | Low | Critical | Erasure saga with mandatory confirmation from all registered services; 72-hour SLA with alerting; quarterly audit |
| R6 | Monolith/microservice version skew during coexistence | High | Medium | Contract testing (Pact); API versioning from day 1; backward-compatible schema evolution |
| R7 | Team skill gap (Java EE → cloud-native) | Medium | Medium | Training sprints in Phase 0; pair programming; start with lowest-risk service (Quote) |
| R8 | Performance regression under load | Medium | High | Load testing with JMeter (DayTrader's existing scripts) at each phase gate; performance budget per service |

#### 10.2 Rollback Strategy

- **Per-service rollback**: Istio routing weight reverts to 100% monolith within seconds
- **Database rollback**: CDC keeps monolith DB synchronized; rollback simply re-routes without data migration
- **Full rollback**: If a phase fails catastrophically, all traffic returns to monolith. Microservice databases are discarded; monolith DB remains source of truth until next attempt
- **Rollback testing**: Each phase includes a mandatory rollback drill before declaring the phase complete

---

### 11. Implementation Sequencing

#### 11.1 Detailed Phase Breakdown

**Phase 0: Foundation (Weeks 1-4)**
- [ ] Provision Kubernetes clusters in 3 regions (US-East, EU-West, APAC)
- [ ] Install and configure Istio service mesh with mTLS
- [ ] Deploy Kafka cluster (multi-region with MirrorMaker 2)
- [ ] Set up OpenTelemetry collector, Jaeger, Prometheus, Grafana
- [ ] Establish CI/CD pipeline (build → test → container image → deploy)
- [ ] Containerize monolith as-is (OpenLiberty Docker image) and deploy to K8s
- [ ] Configure Istio ingress to route all traffic to containerized monolith
- [ ] Validate: all existing functionality works through K8s + Istio path

**Phase 1: Quote Service (Weeks 5-10)**
- [ ] Extract `QuoteDataBean` and quote-related methods into standalone Spring Boot / Quarkus service
- [ ] Implement REST API: `GET /quotes/{symbol}`, `GET /quotes?symbols=...`
- [ ] Implement WebSocket streaming endpoint replacing `TradeStreamerTopic`
- [ ] Deploy Streaming Relay with regional fan-out
- [ ] Set up Debezium CDC for quote table (monolith → Quote Service DB)
- [ ] Configure Istio VirtualService to route `/quotes/*` to new service
- [ ] Shadow mode → canary → full cutover
- [ ] Validate: latency < 100ms for quote updates across all 3 regions
- [ ] Load test: sustain 10,000 concurrent WebSocket connections per region

**Phase 2: Account Service (Weeks 11-16)**
- [ ] Extract `AccountDataBean`, `AccountProfileDataBean`, login/register/profile operations
- [ ] Implement GDPR data residency: EU-region database for EU users
- [ ] Implement `GdprDataRouter` middleware with `x-user-region` header propagation
- [ ] Implement GDPR erasure endpoint and saga participation
- [ ] Deploy Account Service with dual-region DB (EU-West, US-East)
- [ ] Shadow mode → canary → full cutover for `/accounts/*`, `/login`, `/register`
- [ ] Validate: EU user data never leaves EU-West region (network policy + audit)

**Phase 3: Portfolio Service (Weeks 17-20)**
- [ ] Extract `HoldingDataBean` and holdings-related operations
- [ ] Implement event-driven sync with Order Service (via `OrderCompleted` events)
- [ ] REST API: `GET /portfolios/{accountId}`, `GET /portfolios/{accountId}/holdings`
- [ ] Shadow mode → canary → full cutover for `/portfolios/*`
- [ ] Validate: holdings consistency with monolith via automated comparison

**Phase 4: Order Service (Weeks 21-28)**
- [ ] Extract `OrderDataBean`, buy/sell operations, MDB logic
- [ ] Implement saga orchestrator for order processing flow
- [ ] Replace JMS `TradeBrokerQueue` with Kafka `order.commands` topic
- [ ] Implement compensating transactions for saga failure scenarios
- [ ] Extended shadow mode (4 weeks) with financial accuracy validation
- [ ] Daily reconciliation: compare order totals, account balances, holding quantities
- [ ] Canary with 1% → 5% → 25% → 50% → 100% ramp (conservative due to financial risk)
- [ ] Validate: zero financial discrepancy in reconciliation reports

**Phase 5: Market Service & Settlement Adapter (Weeks 29-32)**
- [ ] Extract market simulation, benchmark reset, admin operations
- [ ] Build Settlement Adapter with COBOL file format support
- [ ] Integration test with COBOL system (or emulator) in staging
- [ ] Schedule EOD batch settlement file generation
- [ ] Shadow mode → cutover (admin operations, lower traffic)
- [ ] Validate: settlement files match expected COBOL format; confirmation files parsed correctly

**Phase 6: Decommission Monolith (Weeks 33-36)**
- [ ] Remove CDC pipelines (monolith DB no longer needed)
- [ ] Remove monolith deployment from K8s
- [ ] Remove Istio routing rules for monolith
- [ ] Final end-to-end validation of all services
- [ ] Performance benchmarking: compare against monolith baseline
- [ ] Documentation: updated architecture diagrams, runbooks, incident response procedures
- [ ] Celebrate

#### 11.2 Phase Gate Criteria

Each phase must pass these gates before proceeding:

1. **Functional parity**: 100% of migrated operations produce identical results to monolith
2. **Performance**: p99 latency within 10% of monolith baseline for migrated endpoints
3. **Rollback verified**: Successful rollback drill executed
4. **Observability**: All traces, metrics, and alerts configured and validated
5. **Load test**: Sustains 2x current peak traffic without degradation
6. **Security review**: mTLS verified, no PII leakage across service boundaries

---

### 12. Technology Stack Summary

| Layer | Technology | Purpose |
|-------|-----------|---------|
| Runtime | Java 17+ (Quarkus or Spring Boot 3) | Microservice framework |
| Messaging | Apache Kafka (Confluent Platform) | Async communication, event streaming |
| Database | PostgreSQL 15+ | Primary data stores |
| Cache | Redis Cluster | Quote caching, session management |
| Container Runtime | Kubernetes 1.28+ | Orchestration |
| Service Mesh | Istio 1.20+ | Traffic management, security, observability |
| Tracing | OpenTelemetry + Jaeger | Distributed tracing |
| Metrics | Prometheus + Grafana | Monitoring and alerting |
| CDC | Debezium | Database change capture during migration |
| CI/CD | GitHub Actions / ArgoCD | Build, test, deploy pipeline |
| API Gateway | Istio Ingress Gateway | External traffic routing |
| Inter-region Messaging | Kafka MirrorMaker 2 | Multi-region quote replication |

---

### 13. Team Structure Recommendation

| Team | Owns | Size |
|------|------|------|
| Platform Team | K8s, Istio, Kafka, CI/CD, observability | 3-4 engineers |
| Quote & Streaming Team | Quote Service, Streaming Relay | 2-3 engineers |
| Trading Team | Order Service, Portfolio Service, Settlement Adapter | 3-4 engineers |
| Account & Compliance Team | Account Service, GDPR Controller | 2-3 engineers |
| Migration Team | Gateway, strangler fig routing, CDC, data migration | 2-3 engineers |

Total: 12-17 engineers across the migration period.

---

### 14. Success Criteria

1. All 6 microservices independently deployable and scalable on Kubernetes
2. Quote streaming latency < 100ms p99 across all 3 regions
3. EU user data exclusively in EU-West data center (verified by audit)
4. GDPR erasure completes across all services within 72 hours
5. COBOL settlement adapter produces correct fixed-width files, confirmed by COBOL system
6. Zero unplanned downtime during migration
7. Each service achieves independent CI/CD deployment cycle (< 30 minutes from commit to production)
8. System sustains 2x current peak load with horizontal auto-scaling
