---
total_issues: 12
by_severity:
  critical: 3
  important: 5
  minor: 4
by_type:
  content_loss: 5
  contradiction: 2
  shallow_treatment: 3
  bloat: 2
by_lens:
  maintainability: 3
  performance: 4
  reliability: 3
  security: 2
issues_fixed: 8
issues_acknowledged_not_fixed: 4
---

## Self-Critique of Merged Plan

### Issue 1
- **Type**: content_loss
- **Severity**: critical
- **Lens**: performance
- **Original content**: Performance plan §4.3 provides detailed latency analysis for buy saga: "Synchronous path (steps 1-3): ~7ms (2 gRPC calls + 1 DB write) — this is the user-facing latency. Asynchronous path (steps 4-8): ~50ms end-to-end via Kafka — invisible to user." Also specifies "Improvement: User sees order confirmation in ~7ms vs. monolith's full transactional path" and the balance reservation pattern details.
- **What merged plan has**: The saga section (§6) has the steps and latency annotations inline but doesn't clearly separate "user-facing synchronous path" from "async completion path" as the performance plan does. The ~7ms user-facing latency is mentioned but buried.
- **Fix**: Add a clear summary paragraph after the saga steps explicitly stating the synchronous vs async latency split with the performance comparison.
- **Fixed**: yes

### Issue 2
- **Type**: content_loss
- **Severity**: critical
- **Lens**: reliability
- **Original content**: Reliability plan §4.2 specifies feature flag levels for EVERY service extraction (not just Quote). Also specifies shadow mode validation: "it validates that the new service produces identical results before any traffic cut. Discrepancies are logged to a comparison dashboard."
- **What merged plan has**: Feature flags shown only for Quote Service (Phase 1). Other phases don't have explicit feature flag progression. Shadow mode mentioned but comparison dashboard not specified.
- **Fix**: Add a generalized feature flag progression pattern in Phase 1 and reference it for all subsequent phases. Add comparison dashboard specification.
- **Fixed**: yes

### Issue 3
- **Type**: contradiction
- **Severity**: critical
- **Lens**: reliability + performance
- **Original content**: The saga in §6.1 shows Step 1 as both synchronous (gRPC calls to Quote and Account) AND publishes OrderCreated event — this mixes orchestration and choreography. The performance plan clearly states sync steps 1-3 are user-facing, then async steps 4-8 via Kafka. The reliability plan describes a choreography-based saga. The merged plan awkwardly combines both.
- **What merged plan has**: Step 1 bundles the sync gRPC calls AND the Kafka publish in the same step, then Steps 2-5 show async consumers that overlap with what Step 1 already described.
- **Fix**: Restructure the saga to clearly separate: (a) Synchronous request path (validate + reserve + persist + return to user), (b) Asynchronous completion path (Kafka-driven saga steps). This resolves the orchestration/choreography tension.
- **Fixed**: yes

### Issue 4
- **Type**: content_loss
- **Severity**: important
- **Lens**: performance
- **Original content**: Performance plan §6.3 specifies CQRS implementation in detail: "Kafka Streams application that joins `holding-events` with `quote-price-changes` topics using a KTable-KTable foreign-key join on `symbol`. The result is materialized to a Redis hash: `portfolio:{userID}` → `{holdingID: {symbol, quantity, purchasePrice, currentPrice, gain}}`."
- **What merged plan has**: §5.5 covers this but doesn't specify that it's a KTable-KTable *foreign-key join* specifically, or the Redis hash key format.
- **Fix**: Already present — the merged plan does have this in §5.5. Re-checking... yes, it does include the KTable-KTable foreign-key join and Redis hash format. No fix needed.
- **Fixed**: N/A (false alarm)

### Issue 5
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: performance
- **Original content**: Performance plan §8.2 provides specific Istio VirtualService retry/timeout config for Order Service with `retries: attempts: 0` (do NOT retry buy/sell), and for Quote Service `timeout: 500ms`, `retries: attempts: 2, perTryTimeout: 200ms, retryOn: 5xx,reset,connect-failure`.
- **What merged plan has**: §13 has circuit breaker configs and Resilience4j but doesn't include the Istio VirtualService retry/timeout configurations that are separate from DestinationRule.
- **Fix**: Add Istio VirtualService retry/timeout configuration (separate from DestinationRule) to §13.
- **Fixed**: yes

### Issue 6
- **Type**: content_loss
- **Severity**: important
- **Lens**: maintainability
- **Original content**: Maintainability plan §4.2 has a specific unit test example showing `OrderDomainServiceTest` with mock-based testing of the domain layer, and §6.3-6.4 has Pact contract test AND Testcontainers integration test examples. The plan explicitly contrasts: "In the current codebase, `TradeSLSBBean.buy()` cannot be unit tested without an EJB container."
- **What merged plan has**: §25 has the testing pyramid and Pact example but lacks the unit test example and the explicit contrast with monolith testability.
- **Fix**: Add the unit test example and the monolith testability contrast to §25.
- **Fixed**: yes

### Issue 7
- **Type**: bloat
- **Severity**: minor
- **Lens**: maintainability
- **Original content**: N/A
- **What merged plan has**: §2 repeats some information that also appears later in §3 (service decomposition details) and §5 (data strategy). The entity relationship map, for instance, is discussed in §2.1 and then the FK-breaking is re-explained in §5.2.
- **Fix**: This repetition is actually useful for readability — §2 is analysis, §5 is the solution. Acknowledge but don't fix.
- **Fixed**: no (intentional structure)

### Issue 8
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: reliability
- **Original content**: Reliability plan §4.3 specifies the 3-phase database dual-write/sync strategy in detail, including "Phase B — CDC: Use Debezium on the monolith's database to stream changes" and "reconciliation job runs every 5 minutes comparing row counts and checksums."
- **What merged plan has**: §19 covers this but doesn't specify the reconciliation job details (every 5 min, row counts AND checksums). It says "comparing row counts and checksums" but doesn't specify the 5-min interval clearly in all contexts.
- **Fix**: Already present in §19.1. Re-checking — it does say "every 5 minutes comparing row counts and checksums." This is adequate.
- **Fixed**: N/A (false alarm)

### Issue 9
- **Type**: contradiction
- **Severity**: important
- **Lens**: performance + security
- **Original content**: Performance plan extracts Market Data Streaming as Phase 2 (weeks 5-8) immediately after Quote Service. Security plan puts Order Service extraction in Phase 3 (weeks 15-20) before Portfolio (Phase 4, weeks 21-24).
- **What merged plan has**: Phase 2a is Market Data Streaming (weeks 11-13) and Phase 2b is Account Service (weeks 14-16). This combines Performance's market data phase with Reliability's account phase, creating a compressed timeline for Phase 2 that may be too aggressive for 6 weeks total.
- **Fix**: Acknowledge the trade-off explicitly. 6 weeks for both Market Data Streaming AND Account Service is reasonable if Account Service work starts in parallel during streaming validation. Add a note about parallelism.
- **Fixed**: yes

### Issue 10
- **Type**: shallow_treatment
- **Severity**: minor
- **Lens**: security
- **Original content**: Security plan §6.2 identifies specific attack surface reduction opportunities: "Quote Service: Can be exposed publicly with read-only access", "Per-service database: Compromising one service's database no longer exposes all entities", "Principle of least privilege: Order Service cannot query account profiles."
- **What merged plan has**: §21 covers attack vectors but doesn't highlight the positive reduction opportunities.
- **Fix**: Minor — the information is partially present in the AuthorizationPolicy section. Could add a brief note but not critical.
- **Fixed**: no (minor, info already distributed)

### Issue 11
- **Type**: bloat
- **Severity**: minor
- **Lens**: reliability
- **Original content**: N/A
- **What merged plan has**: The Settlement Adapter failure modes appear in both §10.4 and partially in §14 (which references "See Section 9" from the reliability plan but §10 doesn't have a §9 reference). This is a minor inconsistency.
- **Fix**: Ensure §14 doesn't orphan the settlement adapter reference. It already lists Market Data as the last service and doesn't include Settlement Adapter in §14 — this is fine since §10 covers it comprehensively.
- **Fixed**: no (not actually a problem)

### Issue 12
- **Type**: content_loss
- **Severity**: minor
- **Lens**: performance
- **Original content**: Performance plan §12.2 specifies "Post-Migration Performance Gates" table with specific monolith baselines (e.g., `buy` user-facing p99 ~20ms, `getQuote` ~5ms) that serve as concrete targets.
- **What merged plan has**: §20.2 has this table. Checking... yes, it includes the baselines and targets.
- **Fix**: Already present. No fix needed.
- **Fixed**: N/A (false alarm)
