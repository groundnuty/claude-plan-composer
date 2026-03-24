# DayTrader Migration: Design Rationale

*This document captures the architectural reasoning behind migrating a Java EE monolithic trading application to microservices. It explains WHY certain approaches work (and fail) for this class of system, based on lessons from teams that have performed similar migrations.*

---

## 1. The Core Decomposition Challenge

DayTrader is a stock trading platform with tightly coupled domains: user accounts, stock holdings, buy/sell orders, stock quotes, and market analytics. The fundamental tension in decomposing it is that **trading operations cross domain boundaries** — a buy order touches the user's account balance, creates a holding, references a stock quote, and generates an order record. In the monolith, this is one database transaction. In microservices, it becomes a distributed coordination problem.

The decomposition decision is not "which classes go where" but "where do you draw the transaction boundary?" Every service boundary you introduce creates a consistency challenge. The fewer boundaries you cross during a trade, the simpler your consistency model.

### Key insight: Financial state ownership

The most important decomposition decision is who OWNS the user's balance. In the monolith, the account table holds both authentication data (credentials, login counts) AND financial data (balance, open balance). These feel like they belong to the same entity (the "account"), but they have completely different write patterns:

- Authentication data is written during login/logout (low frequency, user-initiated)
- Financial data is written during every trade (high frequency, business-critical, requires ACID)

If you keep them together, the service that handles login also handles balance updates — coupling your authentication system to your trading throughput. If you separate them, you need a strategy for displaying the balance on the account page without a cross-service JOIN.

**The trade-off**: Separate financial state from identity for independent scaling and simpler transaction boundaries, but accept data duplication and the need for cross-service reads to display complete account information. The alternative — keeping them together — preserves simplicity but couples your authentication service to your trading hot path.

## 2. Inter-Service Communication Trade-offs

### Synchronous REST vs Asynchronous Messaging

Most Java EE trading systems use JMS (Java Message Service) with message-driven beans for order processing. Orders are published to a queue and processed asynchronously — this handles burst traffic well and decouples the order submission from execution.

When migrating to microservices, the obvious choice is to keep asynchronous messaging. But this introduces complexity: message broker infrastructure, exactly-once delivery semantics, dead-letter queues, message ordering guarantees, and idempotency requirements.

The simpler approach — synchronous REST — works for moderate trading volumes. The user submits an order, the service processes it synchronously, and returns the result. This is easier to reason about, debug, and test. But it means:

- The system cannot absorb order bursts (no queue buffer)
- A downstream service outage blocks the entire flow
- Latency accumulates across service calls

**The trade-off**: Synchronous REST for simplicity and debuggability at the cost of burst handling and resilience. Asynchronous messaging for throughput and decoupling at the cost of operational complexity. For a trading system with real-time requirements, this choice has significant implications for how you handle market data streaming to regional data centers.

### Service Discovery Patterns

In a microservices deployment, services need to find each other. Options range from simple (environment variables, DNS) to complex (service mesh, service registry like Consul/Eureka). The choice affects:

- How you handle failover (DNS TTL vs active health checks)
- How you do load balancing (client-side vs server-side)
- How you manage configuration across environments
- How you integrate with Kubernetes service discovery if deploying to K8s

For a system with strict latency requirements (<100ms to regional data centers), the service discovery mechanism directly impacts request latency.

## 3. Database Decomposition Lessons

### The Shared Database Trap

The biggest risk in microservice migration is keeping a shared database. It feels safe — no data consistency issues, familiar SQL JOINs, simple transactions. But it means:

- Services are coupled at the data layer (schema changes require coordinated deployments)
- You cannot scale individual services independently
- You cannot choose the best storage technology per service
- Database becomes the bottleneck and single point of failure

### The Per-Service Database Reality

Moving to database-per-service forces you to confront hard questions:

1. **How do you handle data that's referenced across services?** A trading system's order references both an account (in the account service) and a stock symbol (in the quotes service). You either duplicate data, accept eventual consistency, or make synchronous calls.

2. **How do you handle the key generation problem?** If each service has its own database, auto-increment keys can collide. You need a distributed ID strategy (UUIDs, snowflake IDs, or per-service key ranges).

3. **How do you handle reporting queries?** Business analytics often need JOINs across what are now separate databases. You need either a read replica that combines data, an event-driven materialized view, or accept that reporting is a separate bounded context.

4. **What about data duplication?** Sometimes the same entity needs to exist in multiple services with different fields. For example, the account entity might exist in both the identity service (with credentials) and the trading service (with balance). This duplication is intentional but requires a strategy for keeping the copies synchronized — or accepting that they may diverge and designing the UI to handle it.

**The trade-off**: Per-service databases give you independence and scalability at the cost of consistency complexity. For a trading system where financial accuracy matters, you must be explicit about which service is the "source of truth" for each piece of data.

## 4. Transaction Boundary Challenges

### The Buy/Sell Problem

A stock purchase in a monolith is one transaction: check balance, get quote price, create order, create holding, debit balance, update order status. All within one database commit. If anything fails, everything rolls back.

In microservices, this flow crosses service boundaries: the trading service needs the current price from the quotes service (a remote call). This means:

- The price can change between the quote lookup and the trade execution
- If the quote service is slow, the trading transaction holds resources longer
- If the quote service returns stale data, the trade executes at a wrong price
- A network failure mid-transaction leaves the system in an inconsistent state

**Options for handling this**:
- **Saga pattern**: Each step is a local transaction with compensating actions if a later step fails. Complex to implement correctly, especially for financial operations where "undo a trade" has regulatory implications.
- **Two-phase commit (2PC)**: Guarantees atomicity across services but requires all participants to support XA transactions, adds latency, and reduces availability.
- **Accept partial failures**: Process what you can locally, and handle cross-service failures through reconciliation jobs. Simpler but requires careful monitoring.
- **Keep the hot path local**: Design the decomposition so that the critical transaction (buy/sell) stays within one service boundary, only making remote calls for data that can tolerate staleness (like price quotes with a short TTL).

## 5. Gateway and API Design Considerations

### Gateway Pattern Choices

A trading system needs an API gateway, but the choice between a thin proxy (nginx, Envoy, Spring Cloud Gateway) and a thick aggregator (custom REST service) matters:

- **Thin proxy**: Routes requests to backend services. Simple, fast, but the client must know about multiple API shapes. Works well with a service mesh (Istio).
- **Thick aggregator**: Composes responses from multiple services. The client sees a unified API. But the gateway becomes a bottleneck and a coordination point — it must be updated whenever a backend API changes.

For a system that needs to serve both a web UI and potentially mobile clients or third-party integrations, the gateway design determines:
- How many round-trips a page load requires
- Where authentication/authorization is enforced
- How you version APIs across microservices
- How you handle partial failures (what if quotes is down but accounts is up?)

### Authentication Propagation

In a monolith, a session cookie authenticates the user once. In microservices, every inter-service call needs authentication context:

- **JWT tokens**: Stateless, can carry claims, but cannot be revoked instantly
- **OAuth2 with token introspection**: Centralized revocation but adds a network hop
- **Mutual TLS**: Service-to-service trust, but doesn't carry user identity
- **No propagation**: Trust the gateway to authenticate, internal services trust each other. Simpler but insecure if any service is directly accessible.

For a system with GDPR requirements, the authentication mechanism must also support data residency — user data requests must be routable to the correct regional deployment.

## 6. Migration Strategy Reasoning

### Incremental vs Big-Bang

A trading system cannot afford downtime. The migration strategy must allow:
- Parallel running of old and new systems
- Gradual traffic shifting with rollback capability
- Independent deployment of migrated components
- Data synchronization between old and new databases during transition

**Strangler fig pattern** works well for this: wrap the monolith behind a facade, migrate one service at a time, and route traffic to the new service when ready. The challenge is defining the migration order — which service do you extract first?

**Migration order considerations**:
- Start with services that have few inbound dependencies (leaf services like quotes)
- Save services with complex transaction boundaries for last (trading/portfolios)
- The gateway should be one of the first extractions — it establishes the routing layer
- Services with external dependencies (COBOL integration, streaming endpoints) may need special handling because the integration points constrain the migration sequence

### Zero-Downtime Requirements

For a trading platform, zero-downtime migration means:
- Database schema changes must be backward-compatible (expand-contract pattern)
- New services must handle requests from both old and new clients during transition
- Feature flags or traffic splitting must control which implementation handles each request
- Rollback must be possible at every stage without data loss

## 7. Open Questions and Uncertainties

These are areas where the "right" answer depends heavily on specific requirements:

1. **How strict is the consistency requirement?** A trading system typically requires ACID for financial operations, but is eventual consistency acceptable for market data, portfolio views, or order history?

2. **What is the expected trading volume?** Synchronous REST works for hundreds of trades per second. Beyond that, you need message queuing. Beyond thousands per second, you need event sourcing or CQRS.

3. **How do you handle COBOL integration?** Legacy settlement systems typically communicate through batch files, MQ Series messages, or CORBA/RMI. Each requires a different adapter strategy, and the adapter becomes a critical failure point.

4. **How do you achieve <100ms streaming to 3 regions?** Change Data Capture (CDC) from the trading database to Kafka, with regional Kafka Mirror Maker? Direct WebSocket connections from the trading service? A dedicated event streaming service? The choice depends on consistency requirements — can regional data centers show slightly stale data?

5. **How do you enforce GDPR data residency in a microservices architecture?** Options range from regional deployments with geo-routing, to data tagging with residency enforcement at the data layer, to a federation of per-region service instances. Each has different complexity, latency, and operational burden trade-offs.

6. **What happens when the network partitions?** In a distributed trading system, you must decide: do you stop accepting trades (consistency) or continue with the risk of inconsistency (availability)? This is a business decision masquerading as a technical one.

7. **Container orchestration complexity**: Kubernetes with Istio adds service mesh capabilities (mTLS, traffic splitting, observability) but introduces operational complexity. Is the team ready to operate a service mesh, or would simpler deployment models (Docker Compose, ECS) be more appropriate for the migration timeline?
