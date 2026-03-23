# Plan

## DayTrader 7 Monolith-to-Microservices Migration Plan

### Table of Contents
1. [Current Architecture Analysis](#1-current-architecture-analysis)
2. [Service Decomposition](#2-service-decomposition)
3. [Entity Dependency Matrix](#3-entity-dependency-matrix)
4. [TradeServices Interface Split](#4-tradeservices-interface-split)
5. [Cross-Service Data Strategy](#5-cross-service-data-strategy)
6. [ID Generation Decomposition](#6-id-generation-decomposition)
7. [TradeDirect vs TradeSLSBBean Pattern Resolution](#7-tradedirect-vs-tradeslsbbean-pattern-resolution)
8. [Real-Time Streaming Architecture](#8-real-time-streaming-architecture)
9. [GDPR Compliance Strategy](#9-gdpr-compliance-strategy)
10. [Legacy COBOL Settlement Integration](#10-legacy-cobol-settlement-integration)
11. [Zero-Downtime Migration Sequencing](#11-zero-downtime-migration-sequencing)
12. [Kubernetes & Istio Deployment](#12-kubernetes--istio-deployment)
13. [Risk Mitigation](#13-risk-mitigation)

---

## 1. Current Architecture Analysis

### Monolith Structure

The DayTrader 7 monolith is organized as a single deployment unit across 5 Maven modules:

| Module | Purpose |
|--------|---------|
| `daytrader-ee7-ejb` | Business logic (EJBs), JPA entities, trade operations |
| `daytrader-ee7-web` | Servlets, JSPs, REST endpoints |
| `daytrader-ee7-wlpcfg` | Liberty server configuration |
| `daytrader-ee7` | Parent build module |
| `sample.daytrader7` | Root project |

### God Interface Problem: TradeServices

`TradeServices` is a single interface with ~15 methods spanning all business domains:

| Method | Domain |
|--------|--------|
| `login()`, `logout()`, `register()` | Account/Auth |
| `getAccountData()`, `getAccountProfileData()`, `updateAccountProfile()` | Account |
| `buy()`, `sell()`, `completeOrder()`, `cancelOrder()`, `queueOrder()` | Order Processing |
| `getOrders()`, `getClosedOrders()` | Order Query |
| `getQuote()`, `getAllQuotes()`, `updateQuotePriceVolume()` | Quote/Market Data |
| `getHoldings()`, `getHolding()` | Portfolio |
| `getMarketSummary()` | Market Aggregation |
| `resetTrade()` | Admin/Benchmark |

### Dual Implementation Pattern

`TradeAction` acts as a strategy-pattern facade:
- **EJB3 mode**: Delegates to `TradeSLSBBean` (SLSB with container-managed transactions, single `EntityManager`)
- **DIRECT mode**: Delegates to `TradeDirect` (raw JDBC with `KeySequenceDirect` for ID generation)

Both implementations share the same `TradeServices` interface, creating tight coupling across all domains.

### JPA Entity Relationships

```
AccountProfileDataBean (PK: userID)
       ↑ OneToOne (LAZY)
AccountDataBean (PK: accountID, FK: PROFILE_USERID)
       ↑ OneToMany (LAZY)         ↑ OneToMany (LAZY)
OrderDataBean                 HoldingDataBean
  (PK: orderID)                (PK: holdingID)
  FK: ACCOUNT_ACCOUNTID         FK: ACCOUNT_ACCOUNTID
  FK: QUOTE_SYMBOL (EAGER)      FK: QUOTE_SYMBOL (EAGER)
  FK: HOLDING_HOLDINGID (LAZY)
       ↓ ManyToOne (EAGER)       ↓ ManyToOne (EAGER)
QuoteDataBean (PK: symbol) — standalone, no outbound relationships
```

### Shared KEYGENEJB Table

All entities use `@TableGenerator` with the shared `KEYGENEJB` table:
- `pkColumnValue = "account"` → AccountDataBean IDs
- `pkColumnValue = "order"` → OrderDataBean IDs
- `pkColumnValue = "holding"` → HoldingDataBean IDs
- `allocationSize = 1000` → Block allocation for performance

`TradeDirect` uses `KeySequenceDirect.getNextID(conn, entityType, ...)` for the same purpose via JDBC.

---

## 2. Service Decomposition

### Proposed Microservices

| Service | Bounded Context | Primary Entities Owned | Scale Profile |
|---------|----------------|----------------------|---------------|
| **Account Service** | User identity, authentication, profiles, account balances | `AccountDataBean`, `AccountProfileDataBean` | Medium — scales with user base |
| **Quote Service** | Market data, stock quotes, price updates | `QuoteDataBean` | High — most frequently accessed, read-heavy |
| **Order Service** | Order lifecycle (create, queue, complete, cancel) | `OrderDataBean` | High — burst-heavy during market hours |
| **Portfolio Service** | Holdings management, position tracking | `HoldingDataBean` | Medium — read-heavy with writes on order completion |
| **Market Summary Service** | Aggregated market statistics | None (computed from Quote data) | Low — periodic aggregation |
| **Gateway Service** | API routing, authentication, rate limiting | None | High — all traffic passes through |

### Service Boundary Rationale

1. **Account Service** is separated because account data is subject to GDPR and has different scaling needs than trading operations.
2. **Quote Service** is isolated because it has the highest read volume, requires real-time streaming to 3 regions, and failures must not impact order processing.
3. **Order Service** handles the most complex transactional logic and needs independent scaling during market hours.
4. **Portfolio Service** is separated from Orders because holdings are read-heavy (portfolio views) while orders are write-heavy (trade execution). Holdings are modified only on order completion, enabling eventual consistency.
5. **Market Summary Service** computes aggregates from quote data and can tolerate stale data (20-second refresh interval already exists).

---

## 3. Entity Dependency Matrix

### Cross-Entity Access Patterns in Current Monolith

| Operation | Entities Accessed | Join Path | Proposed Cross-Service Call |
|-----------|------------------|-----------|---------------------------|
| `buy()` | Account, Quote, Order, (Holding on complete) | Account ← Profile.userID; Quote ← symbol | Order → Account (balance check), Order → Quote (price lookup), Order → Portfolio (create holding) |
| `sell()` | Account, Holding, Quote, Order | Holding ← holdingID; Account ← holding.account | Order → Portfolio (get/remove holding), Order → Account (credit balance), Order → Quote (price) |
| `completeOrder()` | Order, Account, Holding, Quote | Order ← orderID → account, quote | Order → Portfolio (create holding for buy / remove for sell), Order → Account (adjust balance) |
| `getClosedOrders()` | Order, Account, AccountProfile | `order.account.profile.userID` | Order Service resolves internally if it stores accountID; otherwise Order → Account (resolve userID→accountID) |
| `getHoldings()` | Holding, Account, AccountProfile, Quote | `holding.account.profile.userID`; `holding.quote` (EAGER) | Portfolio → Account (resolve userID→accountID), Portfolio embeds quote symbol (denormalized) |
| `getMarketSummary()` | Quote (aggregate) | All quotes, TSIA/top gainers/losers | Market Summary → Quote (bulk query) |
| `login()`/`register()` | Account, AccountProfile | Account ↔ Profile (OneToOne) | Account Service owns both — no cross-service call |
| `getQuote()` | Quote | Direct PK lookup | Quote Service only — no cross-service call |

### Dependency Direction Matrix

```
             Account   Quote   Order   Portfolio   MarketSummary
Account        —        —       —        —            —
Quote          —        —       —        —            —
Order         READ     READ     —       R/W           —
Portfolio     READ     READ     —        —            —
MarketSummary  —       READ     —        —            —
```

**Key insight**: Quote and Account are "upstream" services with no outbound dependencies. Order is the most coupled service, depending on Account, Quote, and Portfolio.

---

## 4. TradeServices Interface Split

### Account Service API

```java
public interface AccountService {
    // Authentication
    AccountData login(String userID, String password);
    void logout(String userID);
    AccountData register(String userID, String password, String fullname,
                         String address, String email, String creditcard,
                         BigDecimal openBalance);

    // Account Data
    AccountData getAccountData(String userID);
    AccountProfileData getAccountProfileData(String userID);
    AccountProfileData updateAccountProfile(AccountProfileData profileData);

    // Internal (service-to-service)
    AccountData getAccountByID(Integer accountID);
    void adjustBalance(String userID, BigDecimal amount);
    Integer resolveAccountID(String userID);
}
```

### Quote Service API

```java
public interface QuoteService {
    QuoteData getQuote(String symbol);
    List<QuoteData> getAllQuotes();
    QuoteData updateQuotePriceVolume(String symbol, BigDecimal changeFactor,
                                     double sharesTraded);

    // Streaming (event-driven)
    // Publishes to Kafka topic: market-data.quotes
}
```

### Order Service API

```java
public interface OrderService {
    OrderData buy(String userID, String symbol, double quantity, int orderProcessingMode);
    OrderData sell(String userID, Integer holdingID, int orderProcessingMode);
    OrderData completeOrder(Integer orderID);
    void cancelOrder(Integer orderID);

    List<OrderData> getOrders(String userID);
    List<OrderData> getClosedOrders(String userID);
}
```

### Portfolio Service API

```java
public interface PortfolioService {
    List<HoldingData> getHoldings(String userID);
    HoldingData getHolding(Integer holdingID);

    // Internal (called by Order Service)
    HoldingData createHolding(String userID, String symbol, double quantity,
                              BigDecimal purchasePrice);
    void removeHolding(Integer holdingID);
}
```

### Market Summary Service API

```java
public interface MarketSummaryService {
    MarketSummaryData getMarketSummary();
    // Consumes from Kafka topic: market-data.quotes for real-time aggregation
}
```

---

## 5. Cross-Service Data Strategy

### Database-per-Service

Each service owns its database schema. No shared database access.

| Service | Database | Key Tables |
|---------|----------|-----------|
| Account Service | `account_db` | `accountejb`, `accountprofileejb` |
| Quote Service | `quote_db` | `quoteejb` |
| Order Service | `order_db` | `orderejb` (with denormalized `userID`, `symbol` columns) |
| Portfolio Service | `portfolio_db` | `holdingejb` (with denormalized `userID`, `symbol` columns) |

### Denormalization Strategy

**Problem**: The current JPA model uses foreign keys across entity boundaries (e.g., `OrderDataBean.ACCOUNT_ACCOUNTID`, `OrderDataBean.QUOTE_SYMBOL`).

**Solution**: Denormalize cross-service references:

1. **Order table** adds columns: `userID` (string, from Account), `quoteSymbol` (string, from Quote), `quotePriceAtOrder` (BigDecimal, snapshot). This eliminates the `order.account.profile.userID` join path that currently spans 3 tables.

2. **Holding table** adds columns: `userID` (string), `quoteSymbol` (string). This eliminates the `holding.account.profile.userID` join path.

3. **Quote data** is always fetched by symbol (natural key), so `QUOTE_SYMBOL` foreign keys become simple string references resolved via Quote Service API calls.

### Cross-Service Communication Patterns

| Pattern | Use Case | Technology |
|---------|----------|-----------|
| **Synchronous REST** | Quote lookups during buy/sell, account balance checks | HTTP/2 via Istio with circuit breakers |
| **Async Events** | Order completion → Portfolio update, Quote price changes → Market Summary | Apache Kafka |
| **Saga Pattern** | Buy/Sell transactions spanning Order + Account + Portfolio | Choreography-based saga via Kafka |

### Saga: Buy Order Flow

```
1. Order Service: Create order (status=PENDING)
2. Order Service → Account Service: Reserve funds (balance -= cost)
   - On failure: Order Service marks order CANCELLED
3. Order Service → Quote Service: Get current price (snapshot)
4. Order Service: Update order (status=PROCESSING, price=snapshot)
5. Order Service → Portfolio Service: Create holding
   - On failure: Compensate → Account Service: Release funds
6. Order Service: Mark order COMPLETED
7. Order Service → Quote Service: Update volume
8. Event published: order.completed (consumed by Market Summary)
```

### Handling `getClosedOrders()` Cross-Entity Join

**Current**: `order.account.profile.userID` — joins across Order → Account → AccountProfile.

**After migration**: Order table stores `userID` directly (denormalized at order creation time). The query becomes a simple `WHERE userID = ? AND status = 'closed'` within Order Service — no cross-service call needed.

---

## 6. ID Generation Decomposition

### Problem

The monolith uses a shared `KEYGENEJB` table with `@TableGenerator` for account, order, and holding IDs. Both `TradeSLSBBean` (JPA) and `TradeDirect` (`KeySequenceDirect`) access this table.

### Solution: Per-Service ID Generation

Each microservice owns its own ID generation strategy:

| Service | Strategy | Rationale |
|---------|----------|-----------|
| **Account Service** | UUID or database sequence (`account_id_seq`) | Low write volume; UUID enables multi-region without coordination |
| **Quote Service** | Natural key (`symbol`) | Already uses symbol as PK — no change needed |
| **Order Service** | Snowflake-style IDs (timestamp + node + sequence) | High write volume during market hours; globally unique without coordination; sortable by time |
| **Portfolio Service** | Database sequence (`holding_id_seq`) or UUID | Moderate write volume; created only on order completion |

### Migration Path for KEYGENEJB

1. **Phase 1**: Each service starts its sequence at `MAX(current_keygenejb_value) + allocationSize` to prevent ID collisions during coexistence.
2. **Phase 2**: After full migration, the `KEYGENEJB` table is decommissioned.
3. **Alternative**: If backward compatibility with monolith is needed during transition, a shared Key Service can temporarily wrap the KEYGENEJB table as a REST endpoint, then be retired.

---

## 7. TradeDirect vs TradeSLSBBean Pattern Resolution

### Problem

The monolith has two parallel implementations of `TradeServices`:
- `TradeSLSBBean` — JPA/EJB3 with container-managed transactions
- `TradeDirect` — Raw JDBC with manual transaction management

This dual-implementation pattern exists for benchmarking flexibility. In a microservices architecture, this pattern is problematic because:
1. It doubles the maintenance surface for each service
2. JDBC mode bypasses container services (transactions, connection pooling)
3. Runtime mode switching adds complexity

### Resolution Strategy

1. **Eliminate TradeDirect**: Each microservice uses a single data access layer. Spring Data JPA (or Jakarta Persistence) replaces both patterns. The JDBC "direct" path was a benchmarking artifact and is not needed when each service has its own optimized data layer.

2. **Preserve benchmark capability**: If raw JDBC performance benchmarking is needed, implement it as a separate benchmark harness that directly exercises each microservice's API, rather than embedding it within service code.

3. **Replace `TradeAction` facade**: The strategy-pattern facade (`TradeAction`) is replaced by the API Gateway, which routes requests to the appropriate microservice. No service internally switches between implementations.

4. **Transaction management**: Replace container-managed EJB transactions with:
   - Spring `@Transactional` for local service transactions
   - Saga pattern for cross-service operations (see Section 5)
   - Outbox pattern for reliable event publishing

---

## 8. Real-Time Streaming Architecture

### Requirement

Market data must stream to 3 regional data centers (US-East, EU-West, APAC) with <100ms latency per region.

### Architecture

```
Quote Service (writes)
       ↓ (publish)
  Apache Kafka (US-East primary cluster)
       ↓ (MirrorMaker 2 / Confluent Replicator)
  ┌────────────────┬────────────────┐
  ↓                ↓                ↓
Kafka US-East    Kafka EU-West    Kafka APAC
  ↓                ↓                ↓
Quote Cache      Quote Cache      Quote Cache
(Redis)          (Redis)          (Redis)
  ↓                ↓                ↓
WebSocket        WebSocket        WebSocket
Gateway          Gateway          Gateway
```

### Design Details

1. **Kafka Topics**:
   - `market-data.quotes` — partitioned by symbol hash for ordering guarantees per stock
   - `market-data.summary` — aggregated market summary updates

2. **Regional Replication**: Kafka MirrorMaker 2 replicates the `market-data.*` topics to EU-West and APAC clusters. Target replication lag: <50ms (leaving 50ms budget for local delivery).

3. **Local Cache**: Redis in each region caches latest quote values. WebSocket gateways push updates to connected clients from the local Redis.

4. **Quote Service write path**: `updateQuotePriceVolume()` writes to Quote DB and publishes to Kafka in a single transaction (using the transactional outbox pattern to avoid dual-write problems).

5. **Latency Budget**:
   - Quote DB write + outbox: ~10ms
   - Kafka publish (US-East): ~5ms
   - Cross-region replication: ~30-60ms (depending on region)
   - Redis update + WebSocket push: ~5-10ms
   - **Total**: ~50-85ms (within 100ms budget)

---

## 9. GDPR Compliance Strategy

### Data Residency

| Data Type | Service | Storage Location | Rationale |
|-----------|---------|-----------------|-----------|
| Account profiles (name, email, address) | Account Service | EU-West only | PII — must reside in EU |
| Account balances, login counts | Account Service | EU-West only | Linked to EU user identity |
| Trading orders (EU users) | Order Service | EU-West (primary), replicated to other regions with PII stripped | Order data contains `userID` |
| Holdings (EU users) | Portfolio Service | EU-West (primary) | Contains `userID` |
| Stock quotes | Quote Service | All regions | No PII — freely replicated |

### Multi-Region Account Service Deployment

```
EU Users → Account Service (EU-West) → account_db (EU-West)
Non-EU Users → Account Service (US-East) → account_db (US-East)
```

Routing is handled by the API Gateway based on user registration region (stored as metadata).

### Right to Erasure Implementation

1. **Erasure Coordinator** (within Account Service):
   - Receives deletion request for `userID`
   - Publishes `user.erasure.requested` event to Kafka
   - Tracks acknowledgments from all services

2. **Per-service handlers**:
   - **Account Service**: Hard-delete `AccountDataBean`, `AccountProfileDataBean`
   - **Order Service**: Pseudonymize `userID` in order records (replace with hash), retain for regulatory trade audit requirements (MiFID II requires 5-year retention of trade records)
   - **Portfolio Service**: Hard-delete all holdings for user
   - **Quote Service**: No action (no PII)

3. **Erasure verification**: Erasure Coordinator confirms all services acknowledged within SLA (72 hours per GDPR). Failed acknowledgments trigger alerts.

4. **Audit trail**: Erasure events are logged (without PII) for compliance proof.

---

## 10. Legacy COBOL Settlement Integration

### Current State

A COBOL-based settlement system processes end-of-day trade settlement via fixed-width file exchange on a batch schedule.

### Adapter Architecture

```
Order Service
     ↓ (completed orders event)
Settlement Adapter Service
     ↓ (generate fixed-width files)
SFTP / MQ File Transfer
     ↓
COBOL Settlement System
     ↓ (settlement confirmations file)
SFTP / MQ File Transfer
     ↓
Settlement Adapter Service
     ↓ (settlement.confirmed event)
Order Service (update order status to SETTLED)
```

### Settlement Adapter Service Design

1. **Outbound flow** (end-of-day):
   - Subscribes to `order.completed` Kafka topic
   - Accumulates completed orders throughout the day
   - At scheduled cutoff (e.g., 16:30 ET), generates fixed-width settlement file per COBOL format spec
   - Transfers file via SFTP to COBOL system's input directory
   - Records batch ID and file checksum for reconciliation

2. **Inbound flow** (next morning):
   - Polls COBOL system's output directory for settlement confirmation files
   - Parses fixed-width response file
   - Publishes `settlement.confirmed` events per order
   - Order Service updates status to SETTLED

3. **Error handling**:
   - Unmatched orders trigger reconciliation alerts
   - Partial settlement files are rejected and re-requested
   - Dead letter queue for failed settlement confirmations

4. **File format mapping**: The adapter maintains a configurable mapping between microservice order DTOs and COBOL copybook field layouts (field positions, widths, data types, padding rules).

---

## 11. Zero-Downtime Migration Sequencing

### Strategy: Strangler Fig Pattern

The migration proceeds incrementally, routing traffic gradually from the monolith to microservices. At every phase, the system is fully operational.

### Phase 0: Foundation (Weeks 1-4)

**Goal**: Set up infrastructure without touching application code.

- [ ] Deploy Kubernetes cluster with Istio service mesh across 3 regions
- [ ] Set up Kafka clusters (US-East primary, MirrorMaker 2 to EU-West/APAC)
- [ ] Set up CI/CD pipelines per service repository
- [ ] Deploy OpenTelemetry collector and Jaeger/Tempo for distributed tracing
- [ ] Set up API Gateway (Kong or Istio Ingress Gateway)
- [ ] Deploy the monolith as-is on Kubernetes (containerized Liberty)

### Phase 1: Extract Quote Service (Weeks 5-8)

**Why first**: Quote Service has zero inbound entity dependencies, is read-heavy, and benefits most from independent scaling. Lowest risk extraction.

- [ ] Create Quote Service with its own `quote_db` (copy `quoteejb` table)
- [ ] Implement Quote REST API: `getQuote()`, `getAllQuotes()`, `updateQuotePriceVolume()`
- [ ] Set up Kafka producer for `market-data.quotes` topic
- [ ] Deploy regional Redis caches and WebSocket gateways
- [ ] **Strangler routing**: API Gateway routes `/quotes/*` to Quote Service; all other traffic to monolith
- [ ] **Data sync**: CDC (Debezium) from monolith's `quoteejb` table to Quote Service DB during transition
- [ ] Validate with shadow traffic (mirror requests to both, compare responses)
- [ ] Cut over quote reads → Quote Service
- [ ] Cut over quote writes → Quote Service
- [ ] Remove quote logic from monolith (or leave dormant)

### Phase 2: Extract Account Service (Weeks 9-13)

**Why second**: Account data must be isolated for GDPR compliance. No outbound dependencies to other services.

- [ ] Create Account Service with `account_db` in EU-West region
- [ ] Implement Account REST API: login, register, profile CRUD
- [ ] Set up EU data residency routing in API Gateway
- [ ] **Strangler routing**: Route `/accounts/*`, `/login`, `/register` to Account Service
- [ ] **Data migration**: Migrate `accountejb` + `accountprofileejb` to EU-West DB for EU users
- [ ] Implement GDPR erasure coordinator
- [ ] Validate with canary deployment (10% → 50% → 100%)

### Phase 3: Extract Portfolio Service (Weeks 14-17)

**Why third**: Portfolio is read-heavy and simpler than Order Service. Prepares for Order extraction.

- [ ] Create Portfolio Service with `portfolio_db`
- [ ] Denormalize: add `userID` column to `holdingejb` table
- [ ] Backfill `userID` from Account Service (join `holdingejb.ACCOUNT_ACCOUNTID` → `accountejb.accountID` → `accountprofileejb.userID`)
- [ ] Implement Portfolio REST API: `getHoldings()`, `getHolding()`, `createHolding()`, `removeHolding()`
- [ ] **Strangler routing**: Route `/portfolio/*` to Portfolio Service
- [ ] Order-related holding mutations still go through monolith (temporary)

### Phase 4: Extract Order Service (Weeks 18-24)

**Why last**: Most complex service with cross-service dependencies. Requires saga implementation.

- [ ] Create Order Service with `order_db`
- [ ] Denormalize: add `userID`, `quoteSymbol`, `quotePriceAtOrder` to `orderejb` table
- [ ] Backfill denormalized columns from Account and Quote services
- [ ] Implement buy/sell saga (choreography via Kafka):
  - `buy`: Order → Account (reserve funds) → Quote (get price) → Portfolio (create holding) → Order (complete)
  - `sell`: Order → Portfolio (get holding) → Account (credit) → Portfolio (remove holding) → Order (complete)
- [ ] Implement compensating transactions for saga failures
- [ ] Deploy Settlement Adapter Service alongside Order Service
- [ ] **Strangler routing**: Route `/orders/*`, `/buy`, `/sell` to Order Service
- [ ] Extensive testing: order completion, partial failures, concurrent orders

### Phase 5: Extract Market Summary Service (Weeks 25-26)

- [ ] Create Market Summary Service consuming from `market-data.quotes` Kafka topic
- [ ] Implement `getMarketSummary()` with 20-second cache
- [ ] Route `/marketSummary` to Market Summary Service

### Phase 6: Decommission Monolith (Weeks 27-30)

- [ ] Verify zero traffic to monolith via Istio telemetry
- [ ] Keep monolith in read-only standby for 2 weeks as safety net
- [ ] Decommission monolith deployment
- [ ] Archive monolith codebase
- [ ] Decommission shared `KEYGENEJB` table
- [ ] Remove CDC pipelines from Phase 1-2

---

## 12. Kubernetes & Istio Deployment

### Service Mesh Configuration

Each microservice deployment includes:

```yaml
# Health checks (per service)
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
```

### Circuit Breakers (Istio DestinationRule)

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
      baseEjectionTime: 30s
      maxEjectionPercent: 50
```

### Distributed Tracing (OpenTelemetry)

- Each service includes the OpenTelemetry Java agent (`-javaagent:opentelemetry-javaagent.jar`)
- Trace context propagated via W3C `traceparent` header (Istio injects automatically)
- Traces exported to OpenTelemetry Collector → Jaeger/Tempo backend
- Critical traces: buy/sell saga spans across Order → Account → Quote → Portfolio

### Horizontal Pod Autoscaler

| Service | Min Replicas | Max Replicas | Scale Metric | Target |
|---------|-------------|-------------|-------------|--------|
| Quote Service | 3 | 50 | CPU + custom (requests/sec) | 70% CPU, 1000 rps |
| Order Service | 3 | 30 | CPU + Kafka consumer lag | 70% CPU |
| Account Service | 2 | 10 | CPU | 70% CPU |
| Portfolio Service | 2 | 15 | CPU | 70% CPU |
| Market Summary | 1 | 3 | CPU | 80% CPU |

### Multi-Region Topology

```
US-East (Primary)                EU-West                    APAC
├── Quote Service (R/W)          ├── Quote Service (R)      ├── Quote Service (R)
├── Order Service                ├── Account Service (EU)   ├── Quote Cache (Redis)
├── Portfolio Service            ├── Order Service (EU)     └── WebSocket Gateway
├── Account Service (non-EU)     ├── Portfolio Service (EU)
├── Market Summary Service       └── Quote Cache (Redis)
├── Kafka Primary Cluster
├── Quote Cache (Redis)
└── WebSocket Gateway
```

---

## 13. Risk Mitigation

### Risk Matrix

| Risk | Severity | Likelihood | Mitigation |
|------|----------|-----------|------------|
| **Data inconsistency during saga failures** | High | Medium | Compensating transactions + dead letter queues + reconciliation jobs. Daily automated consistency checks between Order/Account/Portfolio databases. |
| **Latency increase from cross-service calls** | Medium | High | Aggressive denormalization reduces cross-service calls. Quote data cached in Redis (<1ms reads). Circuit breakers prevent cascade failures. Connection pooling via Istio. |
| **KEYGENEJB ID collisions during coexistence** | High | Low | Start microservice sequences at `MAX + 10*allocationSize`. Monitor for collisions with alerting. |
| **COBOL settlement adapter data loss** | High | Low | Checksums on settlement files. Idempotent processing with batch IDs. Retry with exponential backoff. Manual reconciliation dashboard. |
| **Cross-region Kafka replication lag exceeding 100ms** | Medium | Medium | Monitor replication lag with alerts at 70ms threshold. Fallback: serve slightly stale quotes from local cache with staleness indicator. |
| **GDPR erasure incomplete across services** | High | Medium | Erasure coordinator tracks per-service acknowledgment. Automated weekly audit scans for orphaned PII. Compliance dashboard. |
| **Monolith/microservice data drift during transition** | High | Medium | CDC (Debezium) for real-time sync during coexistence. Automated consistency validation comparing monolith and microservice responses. |
| **Team skill gap (Java EE → cloud-native)** | Medium | High | Training on Spring Boot, Kafka, Kubernetes before Phase 1. Pair programming during initial extractions. |

### Rollback Strategy

Each phase has an independent rollback plan:
1. **Phase 1-5**: Istio traffic routing can instantly redirect 100% traffic back to monolith for any extracted service
2. **Data rollback**: CDC pipelines maintain bidirectional sync during transition; writes can be redirected back to monolith DB
3. **Feature flags**: Each microservice endpoint is behind a feature flag; can be disabled per-user or globally
4. **Canary deployment**: All phases use progressive rollout (1% → 10% → 50% → 100%) with automated rollback on error rate >1%

### Observability Requirements

- **SLOs**: Quote Service p99 latency <50ms, Order Service p99 <500ms, availability >99.9%
- **Dashboards**: Per-service request rate, error rate, latency (RED metrics)
- **Alerts**: Circuit breaker open, Kafka consumer lag >1000, saga timeout, GDPR erasure SLA breach
- **Runbooks**: Documented procedures for each alert, including cross-service incident response

---

## Summary

The migration decomposes the DayTrader 7 monolith into 5 core microservices (Account, Quote, Order, Portfolio, Market Summary) plus a Settlement Adapter and API Gateway. The key architectural decisions are:

1. **Quote Service first** — lowest risk, highest scaling benefit, enables real-time streaming
2. **Denormalization over joins** — eliminates cross-service JPA joins (`order.account.profile.userID` becomes a local column)
3. **Choreography-based sagas** — buy/sell transactions use Kafka events with compensating transactions
4. **Per-service ID generation** — replaces shared KEYGENEJB table with service-local strategies
5. **Single implementation per service** — eliminates TradeDirect/TradeSLSBBean duality
6. **Strangler fig with Istio routing** — zero-downtime incremental migration with instant rollback capability

Total estimated timeline: **30 weeks** with a team of 4-6 engineers.
