# Plan

## DayTrader 7 Monolith-to-Microservices Migration Plan

---

## 1. Executive Summary

This plan describes the incremental migration of Apache DayTrader 7 — a Java EE 7 monolithic benchmark application — into a set of independently deployable microservices running on Kubernetes with Istio service mesh. The migration uses a strangler fig approach to ensure zero downtime, addresses GDPR data residency requirements, integrates with the legacy COBOL settlement system, and enables real-time market data streaming across three regional data centers.

---

## 2. Current Architecture Analysis

### 2.1 Monolith Structure

| Maven Module | Purpose |
|---|---|
| `sample.daytrader7` | Root/parent POM |
| `daytrader-ee7` | Aggregator build module |
| `daytrader-ee7-ejb` | Business logic: EJBs (TradeSLSBBean, TradeDirect), JPA entities, MDBs, JMS-based async order processing |
| `daytrader-ee7-web` | Servlets, JSPs, JAX-RS REST endpoints, WebSocket endpoints |
| `daytrader-ee7-wlpcfg` | Liberty server.xml, JNDI, datasource, JMS configuration |

### 2.2 Core JPA Entities and Relationships

- **AccountDataBean** — user accounts (userId, balance, profile)
- **AccountProfileDataBean** — extended profile (address, email, creditCard)
- **QuoteDataBean** — stock quotes (symbol, price, change, volume)
- **OrderDataBean** — buy/sell orders; references Account (ManyToOne), Quote (ManyToOne/EAGER), Holding (OneToOne/LAZY)
- **HoldingDataBean** — portfolio positions; references Account and Quote

### 2.3 Key Integration Points

- **JMS**: Asynchronous order processing via `TradeBrokerMDB`
- **JPA**: Single shared relational database (Derby or DB2)
- **WebSocket**: Real-time market simulation push to browsers
- **JDBC**: Direct SQL via `TradeDirect` as alternative to EJB path

### 2.4 Identified Bounded Contexts

Using domain-driven design analysis of entity ownership and transactional boundaries:

1. **Account Context** — AccountDataBean, AccountProfileDataBean, login/register/profile operations
2. **Quote Context** — QuoteDataBean, market simulation, quote retrieval
3. **Order Context** — OrderDataBean, buy/sell execution, order completion
4. **Portfolio Context** — HoldingDataBean, position tracking, gain/loss calculation
5. **Benchmark/Admin Context** — database population, trade scenario configuration, metrics

---

## 3. Target Microservice Decomposition

### 3.1 Service Inventory

| Service | Domain | Primary Data | Key APIs |
|---|---|---|---|
| **account-service** | Account management | `accountejb`, `accountprofileejb` tables | CRUD accounts, login, register, update profile |
| **quote-service** | Market data | `quoteejb` table | Get quote(s), update price, market summary |
| **order-service** | Order processing | `orderejb` table | Submit buy/sell, get orders, cancel order |
| **portfolio-service** | Holdings | `holdingejb` table | Get holdings, calculate gain/loss |
| **gateway-service** | API routing/BFF | None (stateless) | Unified REST API, WebSocket proxy |
| **market-simulator** | Simulation engine | None (stateless, uses quote-service) | Trigger price updates, run market scenarios |
| **benchmark-service** | Admin/load testing | Configuration data | Populate DB, run scenarios, collect metrics |
| **settlement-adapter** | Legacy bridge | Settlement staging table | Batch file generation, acknowledgement processing |

### 3.2 Service Communication Patterns

```
                    ┌─────────────┐
                    │   Istio      │
                    │   Ingress    │
                    └──────┬──────┘
                           │
                    ┌──────▼──────┐
                    │   gateway-  │
                    │   service   │
                    └──┬───┬───┬──┘
               ┌───────┘   │   └───────┐
               ▼           ▼           ▼
        ┌──────────┐ ┌──────────┐ ┌──────────┐
        │ account- │ │  quote-  │ │  order-  │
        │ service  │ │  service │ │  service │
        └──────────┘ └────┬─────┘ └────┬─────┘
                          │            │
                     ┌────▼────┐  ┌────▼──────┐
                     │ market- │  │ portfolio-│
                     │simulator│  │  service  │
                     └─────────┘  └───────────┘
```

**Synchronous (REST/gRPC via Istio):**
- Gateway → all services (request routing)
- Order-service → quote-service (price lookup at order time)
- Order-service → account-service (balance check/update)
- Order-service → portfolio-service (create/remove holding)
- Portfolio-service → quote-service (current prices for gain/loss)

**Asynchronous (Apache Kafka):**
- Order-service → `order-events` topic (order created, completed, cancelled)
- Quote-service → `quote-updates` topic (price changes — consumed by streaming layer)
- Account-service → `account-events` topic (for GDPR audit trail)
- Settlement-adapter ← `order-events` (consumes completed orders for EOD batch)

### 3.3 Real-Time Streaming Architecture (Constraint 1)

To meet the <100ms intra-region latency requirement for quote updates across 3 regions:

```
US-East (Primary)          EU-West              APAC
┌──────────────────┐   ┌──────────────┐   ┌──────────────┐
│ quote-service    │   │ quote-service│   │ quote-service│
│ (read-write)     │   │ (read-only)  │   │ (read-only)  │
│       │          │   │      │       │   │      │       │
│  Kafka Broker    │──▶│ Kafka Broker │──▶│ Kafka Broker │
│  (source)        │   │ (MirrorMaker)│   │ (MirrorMaker)│
│       │          │   │      │       │   │      │       │
│  WebSocket GW    │   │ WebSocket GW │   │ WebSocket GW │
└──────────────────┘   └──────────────┘   └──────────────┘
```

**Design decisions:**
- **Kafka with MirrorMaker 2** replicates the `quote-updates` topic across regions. Inter-region replication latency is typically 50-80ms, leaving headroom within the 100ms budget.
- Each region runs a **local read-replica quote-service** backed by a regional Kafka consumer, so WebSocket clients connect to their nearest region.
- **Market simulator** runs in US-East (primary) and publishes price updates to Kafka.
- WebSocket connections are load-balanced per-region via Istio ingress with geo-routing.
- Fallback: If MirrorMaker lag exceeds threshold, clients are redirected to US-East via DNS failover.

---

## 4. Data Strategy

### 4.1 Database-per-Service

| Service | Database | Technology |
|---|---|---|
| account-service | `account_db` | PostgreSQL (EU-West primary for GDPR) |
| quote-service | `quote_db` | PostgreSQL + Redis cache (multi-region read replicas) |
| order-service | `order_db` | PostgreSQL |
| portfolio-service | `portfolio_db` | PostgreSQL |
| benchmark-service | `benchmark_db` | PostgreSQL (ephemeral, can be recreated) |

### 4.2 Data Migration Strategy

**Phase 1 — Shared database, separate schemas:**
During initial strangler fig phase, new microservices connect to the same physical database but use separate schemas. This allows incremental migration without data duplication complexity.

**Phase 2 — Database split:**
Once services are stable, perform live migration:
1. Set up new dedicated databases per service
2. Use CDC (Change Data Capture) via Debezium to stream changes from shared DB to new databases
3. Dual-write verification period (read from new, compare with old)
4. Cut over reads to new databases
5. Stop writes to old schemas

**Phase 3 — Decommission shared database.**

### 4.3 Cross-Service Data Consistency

- **Saga pattern** for order processing (the most critical cross-service transaction):
  1. Order-service: Create order (status=PENDING)
  2. Account-service: Reserve funds (compensating action: release funds)
  3. Quote-service: Get current price
  4. Order-service: Complete order (status=COMPLETED)
  5. Portfolio-service: Create/update holding
  6. Account-service: Debit funds
  - On failure at any step: Execute compensating transactions in reverse

- **Event sourcing** for order audit trail — all state changes are published as events to Kafka.

### 4.4 GDPR Compliance (Constraint 2)

**Data residency:**
- `account_db` primary instance runs in **EU-West** data center
- Read replicas for US-East and APAC contain only non-PII data (account IDs, balances — no names, emails, addresses)
- Account-service in non-EU regions proxies PII requests to the EU-West instance
- Order and portfolio data is keyed by accountId (pseudonymized); actual PII resides only in account-service

**Right to erasure implementation:**
1. Account-service receives erasure request, publishes `AccountErasureRequested` event to Kafka
2. Each service subscribes to this event and executes its own erasure:
   - **account-service**: Delete account + profile records, confirm
   - **order-service**: Anonymize orders (replace accountId with hash, retain for regulatory compliance period if required, then delete)
   - **portfolio-service**: Delete all holdings for the account
   - **settlement-adapter**: Flag pending settlements for anonymization
3. Account-service collects confirmations from all services via a choreography saga
4. Final `AccountErasureCompleted` event is published for audit
5. **Erasure registry**: A dedicated table tracks erasure requests, service confirmations, and completion timestamps for GDPR accountability

**Data processing inventory:**
- Each service maintains a data processing manifest (what PII it holds, retention period, legal basis)
- OpenTelemetry traces are scrubbed of PII before export

---

## 5. Legacy COBOL Settlement Integration (Constraint 3)

### 5.1 Settlement Adapter Service

```
┌─────────────┐    Kafka     ┌─────────────────┐    SFTP/MQ     ┌──────────────┐
│ order-service│───────────▶│ settlement-     │──────────────▶│ COBOL        │
│              │  order-    │ adapter          │  fixed-width  │ Settlement   │
│              │  events    │                  │  files        │ System       │
│              │            │  ┌────────────┐  │               │              │
│              │            │  │ File       │  │  ACK files    │              │
│              │◀───────────│  │ Generator  │◀─┼───────────────│              │
│              │  settlement│  │ File       │  │               │              │
│              │  -confirmed│  │ Parser     │  │               │              │
└─────────────┘            │  └────────────┘  │               └──────────────┘
                           └─────────────────┘
```

**Design:**
- **Inbound**: Settlement-adapter consumes `order-events` topic, accumulates completed orders throughout the day
- **EOD batch**: At configured cutoff time (e.g., 16:00 ET), generates fixed-width settlement files per COBOL system specification
- **File transfer**: Files are placed on SFTP server or MQ queue (configurable) for COBOL system pickup
- **Acknowledgement**: Adapter polls for ACK files, parses results, publishes `settlement-confirmed` or `settlement-failed` events
- **Error handling**: Failed settlements are retried next business day; alerts sent via PagerDuty integration
- **Schema mapping**: Configurable field-mapping templates (JSON) to generate fixed-width records, allowing format changes without code changes

### 5.2 Anti-Corruption Layer

The settlement-adapter acts as an anti-corruption layer:
- Internal domain events (rich JSON) are translated to the COBOL system's fixed-width format
- COBOL ACK responses are translated back to domain events
- No COBOL data formats leak into other microservices

---

## 6. Kubernetes & Istio Deployment Architecture (Constraint 5)

### 6.1 Namespace Layout

```
daytrader-system/        # Istio control plane, observability
daytrader-services/      # Microservices (account, quote, order, portfolio, gateway)
daytrader-data/          # Kafka, PostgreSQL operators
daytrader-legacy/        # Monolith during transition, settlement-adapter
daytrader-benchmark/     # Benchmark/load-testing service (isolated)
```

### 6.2 Health Checks per Service

Each service implements:
- **Liveness probe**: `/actuator/health/liveness` (or `/health/live`) — checks process is running
- **Readiness probe**: `/actuator/health/readiness` (or `/health/ready`) — checks DB connection, Kafka connectivity
- **Startup probe**: Generous timeout for JVM warmup (30s initial delay, 5s period, 20 failure threshold)

### 6.3 Circuit Breakers (Istio DestinationRule)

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
        maxRequestsPerConnection: 10
    outlierDetection:
      consecutive5xxErrors: 5
      interval: 30s
      baseEjectionTime: 30s
      maxEjectionPercent: 50
```

Key circuit breaker policies:
- **quote-service**: Aggressive ejection (3 errors) — stale quotes are unacceptable
- **order-service**: Conservative ejection (5 errors) — orders are high-value, prefer retry
- **account-service**: Medium ejection (5 errors), with fallback to cached profile data

### 6.4 Distributed Tracing (OpenTelemetry)

- **OpenTelemetry Collector** deployed as DaemonSet on each node
- All services instrumented with OpenTelemetry Java Agent (auto-instrumentation)
- Trace context propagated via W3C TraceContext headers through Istio
- Traces exported to Jaeger (or Tempo) for visualization
- Custom span attributes: `trade.orderId`, `trade.symbol`, `trade.accountId` (hashed for GDPR)
- Sampling: 100% for errors, 10% for normal traffic (configurable)

### 6.5 Multi-Region Deployment

| Region | Services | Data |
|---|---|---|
| US-East | All services (primary) | All databases (primary for quote, order, portfolio, benchmark) |
| EU-West | account-service (primary), quote-service (replica), gateway | account_db (primary), quote_db (read replica) |
| APAC | quote-service (replica), gateway | quote_db (read replica) |

- Istio multi-cluster mesh with shared control plane
- Cross-region traffic routed via Istio locality-aware load balancing

---

## 7. Zero-Downtime Migration Sequence (Constraint 4)

### 7.1 Strangler Fig Implementation

The Istio ingress gateway acts as the strangler fig facade. URL-path-based routing progressively shifts traffic from monolith to microservices.

```
Phase 0 (Current):   100% → Monolith
Phase 1:             /quotes/* → quote-service; rest → Monolith
Phase 2:             + /accounts/* → account-service
Phase 3:             + /holdings/* → portfolio-service
Phase 4:             + /orders/* → order-service
Phase 5:             0% → Monolith (decommission)
```

### 7.2 Detailed Phase Plan

#### Phase 0: Foundation (Weeks 1-4)

**Objective**: Set up infrastructure, CI/CD, observability — no business logic changes.

| Task | Details |
|---|---|
| Provision Kubernetes clusters | 3 regions, Istio installed, mTLS enabled |
| Deploy Kafka cluster | Strimzi operator, 3 brokers per region, MirrorMaker 2 for cross-region |
| Set up CI/CD | GitHub Actions or Tekton pipelines, Helm charts per service |
| Deploy OpenTelemetry | Collector DaemonSet, Jaeger backend, Grafana dashboards |
| Deploy monolith on K8s | Containerize DayTrader 7 Liberty image, deploy in `daytrader-legacy` namespace |
| Configure Istio ingress | Route 100% traffic to monolith through Istio gateway |
| Establish contract tests | Define OpenAPI specs for target service APIs based on existing servlet/REST endpoints |

**Exit criteria**: Monolith runs on K8s with Istio routing, full observability, zero user-facing changes.

#### Phase 1: Extract Quote Service (Weeks 5-8)

**Rationale**: Quotes are the most read-heavy, least transactional domain. No cross-service writes. Highest scaling benefit. Lowest risk.

| Task | Details |
|---|---|
| Build quote-service | Spring Boot / Quarkus microservice, REST API matching existing `/quotes` endpoints |
| Migrate quote data | Replicate `quoteejb` table to dedicated `quote_db` via Debezium CDC |
| Deploy market-simulator | Extracts `TradeConfig.runMarketSimulation()` logic into standalone service |
| Set up Kafka streaming | `quote-updates` topic, MirrorMaker replication to EU-West and APAC |
| Shadow traffic testing | Istio traffic mirroring: send copy of quote requests to new service, compare responses |
| Canary rollout | 5% → 25% → 50% → 100% traffic shift via Istio VirtualService weights |
| Monolith adaptation | Monolith's `TradeDirect.getQuote()` updated to call quote-service API as fallback |

**Exit criteria**: All `/quotes/*` and `/marketSummary` traffic served by quote-service. Monolith quote code dormant.

#### Phase 2: Extract Account Service (Weeks 9-12)

**Rationale**: Account data is the GDPR-sensitive domain. Extracting early establishes data residency patterns.

| Task | Details |
|---|---|
| Build account-service | Handles login, registration, profile CRUD |
| EU-West primary deployment | account_db primary in EU-West, read replicas (non-PII) elsewhere |
| GDPR erasure implementation | Erasure saga, event-driven cleanup across services |
| Data migration | CDC for `accountejb` + `accountprofileejb` tables |
| Auth integration | JWT token issuance from account-service, validated by Istio/gateway |
| Canary rollout | Progressive traffic shift for `/accounts/*`, `/login`, `/register` |

**Exit criteria**: Account management fully served by account-service in EU-West. GDPR erasure tested end-to-end.

#### Phase 3: Extract Portfolio Service (Weeks 13-16)

**Rationale**: Portfolio depends on account and quote services (already extracted). Medium complexity.

| Task | Details |
|---|---|
| Build portfolio-service | Holdings CRUD, gain/loss calculation |
| Cross-service calls | portfolio-service → quote-service (prices), account-service (ownership validation) |
| Data migration | CDC for `holdingejb` table |
| Canary rollout | Progressive shift for `/holdings/*`, `/portfolio` |

**Exit criteria**: Portfolio fully served by portfolio-service.

#### Phase 4: Extract Order Service + Settlement Adapter (Weeks 17-22)

**Rationale**: Orders are the most complex domain — cross-service saga, async processing, settlement integration. Extracted last to minimize risk.

| Task | Details |
|---|---|
| Build order-service | Buy/sell order processing, saga orchestration |
| Implement order saga | Account balance check → price lookup → order execution → holding creation |
| Replace JMS with Kafka | MDB-based async processing replaced with Kafka consumer groups |
| Build settlement-adapter | EOD batch file generation, ACK processing, COBOL integration |
| Integration testing | End-to-end order flow with all services, settlement dry runs |
| Canary rollout | Progressive shift for `/orders/*`, `/buy`, `/sell` |

**Exit criteria**: Full order lifecycle runs through microservices. Settlement adapter produces correct COBOL files. Monolith receives no order traffic.

#### Phase 5: Decommission Monolith (Weeks 23-26)

| Task | Details |
|---|---|
| Build gateway-service | Unified BFF, WebSocket support, API aggregation |
| Build benchmark-service | Database population, load test orchestration |
| Remove monolith routing | Istio VirtualService routes 0% to monolith |
| Observation period | 2 weeks of monolith running but receiving no traffic |
| Decommission | Remove monolith deployment, archive code |
| Shared DB cleanup | Decommission shared database, verify all data in service-owned DBs |

**Exit criteria**: Monolith fully decommissioned. All traffic served by microservices.

---

## 8. Risk Mitigation

### 8.1 Risk Register

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| **Data inconsistency during saga** | Medium | High | Saga compensating transactions, idempotent operations, dead-letter queues for failed events |
| **Cross-region latency exceeds 100ms** | Medium | Medium | Pre-production latency testing, fallback to primary region, regional caching with Redis |
| **COBOL settlement file format mismatch** | Medium | High | Extensive integration testing with settlement team, format versioning, sample file validation suite |
| **Shared database contention during transition** | Low | Medium | Read replicas for microservices during transition, connection pool isolation |
| **Service discovery failures** | Low | High | Istio mTLS + DNS-based discovery, retry policies, circuit breakers |
| **GDPR erasure incomplete across services** | Low | High | Erasure saga with confirmation tracking, periodic reconciliation job, audit logging |
| **Kafka consumer lag causing stale data** | Medium | Medium | Consumer lag monitoring (Burrow), alerts at 1000 message threshold, auto-scaling consumers |
| **Rollback needed mid-migration** | Low | High | Each phase independently rollback-able via Istio traffic shifting back to monolith |

### 8.2 Rollback Strategy

- **Per-phase rollback**: Istio VirtualService weight can be shifted back to monolith at any time during canary
- **Data rollback**: CDC streams are bidirectional during transition — changes flow both ways
- **Feature flags**: LaunchDarkly or equivalent flags gate new service paths in gateway
- **Blue/green per service**: Each service maintains previous version deployment for instant rollback

### 8.3 Testing Strategy

| Level | Approach |
|---|---|
| Unit | Standard JUnit/Mockito per service |
| Contract | Pact contract tests between service pairs (e.g., order↔quote, order↔account) |
| Integration | Testcontainers-based tests with real Kafka, PostgreSQL |
| Shadow | Istio traffic mirroring to new services, response comparison |
| Chaos | Litmus Chaos / Chaos Mesh: kill pods, partition networks, simulate region failure |
| Performance | Apache JMeter (DayTrader's native tool) against gateway, targeting existing benchmark baselines |
| GDPR | Automated erasure verification: trigger erasure, then scan all databases for residual PII |

---

## 9. Observability & Operations

### 9.1 Monitoring Stack

- **Metrics**: Prometheus (scraped via Istio + service actuator endpoints) → Grafana dashboards
- **Logging**: Fluentd DaemonSet → Elasticsearch → Kibana (structured JSON logs, correlation IDs)
- **Tracing**: OpenTelemetry → Jaeger (or Grafana Tempo)
- **Alerting**: Prometheus AlertManager → PagerDuty

### 9.2 Key SLIs/SLOs

| Service | SLI | SLO |
|---|---|---|
| quote-service | p99 latency | < 50ms |
| quote-service | Availability | 99.95% |
| order-service | p99 latency | < 500ms |
| order-service | Order completion rate | > 99.9% |
| account-service | Availability | 99.99% (GDPR-critical) |
| Cross-region quote replication | Lag | < 100ms |
| Settlement adapter | EOD file delivery | 100% (business-critical) |

### 9.3 Runbook Highlights

- **Quote lag > 100ms**: Auto-failover clients to US-East, investigate MirrorMaker health
- **Order saga timeout**: Check dead-letter queue, manually compensate if needed
- **Settlement file failure**: Retry next batch window, escalate to settlement team after 2 failures
- **GDPR erasure timeout**: Alert DPO, manual investigation within 72 hours per regulation

---

## 10. Technology Stack Summary

| Component | Technology |
|---|---|
| Service framework | Spring Boot 3 or Quarkus (preferred for fast startup on K8s) |
| API contracts | OpenAPI 3.0, gRPC for internal high-throughput calls |
| Messaging | Apache Kafka (Strimzi operator on K8s) |
| Database | PostgreSQL (CrunchyData or Zalando operator) |
| Caching | Redis (for quote-service hot path) |
| Container orchestration | Kubernetes 1.28+ |
| Service mesh | Istio 1.20+ |
| CI/CD | GitHub Actions + ArgoCD (GitOps) |
| Observability | OpenTelemetry, Prometheus, Grafana, Jaeger |
| Secret management | HashiCorp Vault or K8s External Secrets Operator |
| CDC | Debezium (for database migration phase) |

---

## 11. Timeline Summary

| Phase | Weeks | Milestone |
|---|---|---|
| 0 — Foundation | 1-4 | Monolith on K8s, full observability |
| 1 — Quote Service | 5-8 | Real-time quotes via microservice, multi-region streaming |
| 2 — Account Service | 9-12 | GDPR-compliant account management in EU-West |
| 3 — Portfolio Service | 13-16 | Portfolio tracking independent |
| 4 — Order Service + Settlement | 17-22 | Order processing, saga, COBOL integration |
| 5 — Decommission | 23-26 | Monolith retired |

**Total estimated duration: 26 weeks (6 months)**

---

## 12. Success Criteria

1. All 5 core microservices independently deployable and scalable
2. Quote updates delivered to all 3 regions within 100ms (p99)
3. EU user PII resides exclusively in EU-West data center
4. GDPR right-to-erasure executes across all services within 24 hours
5. COBOL settlement adapter produces correct fixed-width files matching existing format
6. Zero unplanned downtime during entire migration
7. All services pass chaos engineering tests (pod kill, network partition, region failure)
8. Performance benchmarks meet or exceed monolith baseline (validated via JMeter)
