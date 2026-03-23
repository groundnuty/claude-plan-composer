---
total_issues: 12
by_severity:
  critical: 2
  important: 6
  minor: 4
by_type:
  content_loss: 6
  contradiction: 1
  shallow_treatment: 4
  bloat: 1
by_lens:
  maintainability: 3
  performance: 4
  reliability: 3
  security: 2
issues_fixed: 8
issues_acknowledged_not_fixed: 4
---

## Issue 1
- **Type**: content_loss
- **Severity**: critical
- **Lens**: performance
- **Original content**: Performance plan Section 4.1 specifies gRPC for synchronous inter-service communication with detailed justification: "gRPC binary protocol ~10x less overhead than REST JSON", communication pattern decision matrix mapping each interaction to gRPC or Kafka, and explicit note that Order Service buy/sell should NOT have automatic retries ("attempts: 0 — Do NOT retry buy/sell operations").
- **What merged plan has**: Section 3.5 mentions "gRPC internal + REST external" but the Istio VirtualService retry config in Section 12 shows `retryOn: 5xx,reset,connect-failure` without specifying that Order Service write operations must NOT be retried. The performance plan's explicit "attempts: 0" for Order Service is lost.
- **Fix**: Add explicit note in Section 12 that Order Service buy/sell endpoints must NOT have automatic retries (non-idempotent writes). Include the performance plan's VirtualService config for Order Service with `attempts: 0`.
- **Fixed**: yes

## Issue 2
- **Type**: content_loss
- **Severity**: critical
- **Lens**: reliability
- **Original content**: Reliability plan Section 4.3 details the database dual-write & sync strategy with explicit 3 phases (A: shared database, B: CDC with reconciliation every 5 min, C: full ownership). Also specifies the Istio VirtualService canary config with exact YAML including canary header matching (`x-canary: "true"`) and weighted routing (10/90 split).
- **What merged plan has**: Section 4.6 mentions the 3-phase approach but lacks the Istio VirtualService YAML for canary routing during Quote Service extraction. The reliability plan's detailed feature flag states (OFF/SHADOW/CANARY/ON) are also absent.
- **Fix**: Add feature flag state machine (OFF → SHADOW → CANARY → ON) to Phase 1 description. Add Istio VirtualService YAML example for canary routing.
- **Fixed**: yes

## Issue 3
- **Type**: content_loss
- **Severity**: important
- **Lens**: maintainability
- **Original content**: Maintainability plan Section 6.1 provides a complete unit test example for `OrderDomainServiceTest` showing how hexagonal architecture enables testing without EJB container, with mock outbound ports and assertions. Also provides Pact contract test example and Testcontainers integration test example.
- **What merged plan has**: Section 16.2 includes the Pact contract test but Section 16.1 only shows the testing pyramid diagram. The unit test code example demonstrating the testability benefit of hexagonal architecture is lost.
- **Fix**: Add the OrderDomainServiceTest unit test example from maintainability plan to Section 16 to demonstrate the concrete testability benefit.
- **Fixed**: yes

## Issue 4
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: performance
- **Original content**: Performance plan Section 6.3 provides a detailed CQRS implementation description: "Kafka Streams application that joins holding-events with quote-price-changes topics using a KTable-KTable foreign-key join on symbol. The result is materialized to a Redis hash: portfolio:{userID} → {holdingID: {symbol, quantity, purchasePrice, currentPrice, gain}}."
- **What merged plan has**: Section 4.5 mentions CQRS and the KTable join but doesn't explain the N+1 problem it solves: "In the monolith, getHoldings involves criteriaBuilder.equal(holdings.get('account').get('profile').get('userID'), ...) — a query that joins through Account to Profile."
- **Fix**: Add the original monolith query pattern to Section 4.5 to explain why CQRS is needed (the N+1 cross-domain join).
- **Fixed**: yes

## Issue 5
- **Type**: content_loss
- **Severity**: important
- **Lens**: performance
- **Original content**: Performance plan Section 7.3 identifies specific scaling bottlenecks including "`KEYGENEJB` contention — the @TableGenerator with allocationSize=1000 mitigates this, but under high concurrency the table-based ID generation can still serialize writes" and "Replace with Snowflake IDs (service-local, no DB contention) or UUID. This is a critical migration step."
- **What merged plan has**: Section 4.3 covers Snowflake IDs but Section 11.5 bottleneck table doesn't include KEYGENEJB contention during coexistence period as a scaling limit.
- **Fix**: Add KEYGENEJB coexistence contention to Section 11.5 bottleneck table.
- **Fixed**: yes

## Issue 6
- **Type**: contradiction
- **Severity**: important
- **Lens**: reliability
- **Original content**: Reliability plan specifies Portfolio extraction in Phase 3 (weeks 17-22) BEFORE Order Service (Phase 4, weeks 23-32), with rationale that HoldingDataBean has @ManyToOne to both Account and Quote, so both must be stable first.
- **What merged plan has**: Section 10 Phase 4 correctly extracts Portfolio before Order. However, Section 3.6 async event contracts show `OrderCompleted` event consumed by Portfolio Service — during Phase 4 Portfolio extraction, the Order Service hasn't been extracted yet, so Portfolio must consume OrderCompleted events from the MONOLITH during its transition phase.
- **Fix**: Clarify in Phase 4 that during Portfolio extraction, `OrderCompleted` events come from the monolith (via a Kafka bridge or CDC from the monolith's order table), not from the not-yet-extracted Order Service.
- **Fixed**: yes

## Issue 7
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: security
- **Original content**: Security plan Section 6.1 provides a detailed attack surface analysis table with 8 attack vectors, including "Data exfiltration via sidecar — Compromised Envoy sidecar could intercept traffic" with mitigation "Istio security updates, sidecar injection policy, read-only sidecar filesystem".
- **What merged plan has**: Section 17 includes 7 attack vectors but omits "Data exfiltration via sidecar" and "DNS poisoning" has less detail than original.
- **Fix**: Add the sidecar exfiltration attack vector to Section 17.
- **Fixed**: yes

## Issue 8
- **Type**: content_loss
- **Severity**: important
- **Lens**: maintainability
- **Original content**: Maintainability plan Section 5.2 provides explicit Flyway expand/contract migration pattern: "Schema migrations use Flyway with expand/contract pattern — new columns are added first (expand), old columns removed only after all code is migrated (contract)."
- **What merged plan has**: Section 3.3 mentions Flyway migrations in the directory structure but doesn't describe the expand/contract pattern for zero-downtime schema changes.
- **Fix**: Add expand/contract migration pattern description to Section 4.6 (database migration strategy).
- **Fixed**: yes

## Issue 9
- **Type**: shallow_treatment
- **Severity**: minor
- **Lens**: reliability
- **Original content**: Reliability plan Section 10.2 specifies MirrorMaker 2 replication lag target of <50ms, and failure mode: "MirrorMaker lag > 100ms → Alert; auto-failover to direct cross-region Quote Service call via Istio locality-aware routing".
- **What merged plan has**: Section 8.2 mentions MirrorMaker 2 with 30-60ms target but doesn't include the specific failover action when lag exceeds threshold.
- **Fix**: Minor — acknowledge but the APAC mitigation in Section 8.2 already addresses this partially.
- **Fixed**: no

## Issue 10
- **Type**: shallow_treatment
- **Severity**: minor
- **Lens**: performance
- **Original content**: Performance plan Section 8.1 specifies "consecutive5xxErrors: 3" for Quote Service but "consecutive5xxErrors: 2" for Order Service, with rationale that Order Service needs more conservative settings for financial transactions.
- **What merged plan has**: Section 12.1 correctly includes both configurations. No issue — just confirming.
- **Fix**: No fix needed.
- **Fixed**: no (not needed)

## Issue 11
- **Type**: bloat
- **Severity**: minor
- **Lens**: maintainability
- **Original content**: N/A
- **What merged plan has**: Sections 2.1 through 2.6 repeat significant context from the original plans about the current architecture. While useful, the current architecture analysis could be more concise since the implementation team likely already knows the monolith.
- **Fix**: Minor — keep as-is since the plan is meant to be self-contained and an engineering team needs this context.
- **Fixed**: no (intentional)

## Issue 12
- **Type**: content_loss
- **Severity**: minor
- **Lens**: security
- **Original content**: Security plan Section 9.2 specifies that audit events are published to "Kafka topic `audit-events` with infinite retention" and consumers write to immutable store. Also mentions "Hash chain: Each audit record includes hash of previous record, enabling tamper detection."
- **What merged plan has**: Section 14.5 mentions hash chain and audit events but the Kafka topic design in Section 8.3 shows `audit-events` topic with `Retention: infinite`. This is consistent — no issue.
- **Fix**: No fix needed.
- **Fixed**: no (not needed)
