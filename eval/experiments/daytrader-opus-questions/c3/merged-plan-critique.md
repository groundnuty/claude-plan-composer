---
total_issues: 7
by_severity:
  critical: 1
  important: 4
  minor: 2
by_type:
  content_loss: 3
  contradiction: 1
  shallow_treatment: 2
  bloat: 1
by_lens:
  reliability: 3
  performance: 2
  security: 1
  maintainability: 1
issues_fixed: 5
issues_acknowledged_not_fixed: 2
---

## Issue 1: Missing Outbox Pattern Detail for Reliable Event Publishing
- **Type**: content_loss
- **Severity**: critical
- **Lens**: reliability
- **Original content**: The reliability plan describes using the outbox pattern for reliable event publishing from saga steps. The performance plan mentions it for saga compensations: "use outbox pattern for reliable event publishing." This is critical for saga correctness — without it, a service could persist state locally but fail to publish the event, causing saga deadlock.
- **What merged plan has**: Section 5.2 mentions saga_state table and Kafka publishing but doesn't describe how to guarantee atomic local-persist + event-publish (the dual-write problem).
- **Fix**: Add an outbox pattern subsection to Section 5 explaining: persist event to outbox table in same transaction as state change; Debezium CDC or polling publisher reads outbox and sends to Kafka; guarantees at-least-once delivery.
- **Fixed**: yes

## Issue 2: Missing Istio PERMISSIVE-to-STRICT mTLS Transition Detail
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: security
- **Original content**: Security plan explicitly states: Phase 0 starts with `PERMISSIVE` mTLS to allow monolith (which doesn't have Istio sidecar) to communicate. Phase 3 switches to `STRICT`. The reliability plan's Phase 2 VirtualService shows canary headers.
- **What merged plan has**: Phase 0 doesn't mention mTLS mode. Phase 2 says "Deploy Istio STRICT mTLS" but doesn't explain the transition from PERMISSIVE.
- **Fix**: Add to Phase 0 that Istio starts in PERMISSIVE mode (allows both plain and mTLS). Phase 2 transitions to STRICT after Account Service extraction, when all extracted services have sidecars.
- **Fixed**: yes

## Issue 3: Missing Database Migration Mechanics (CDC Phases A/B/C)
- **Type**: content_loss
- **Severity**: important
- **Lens**: reliability
- **Original content**: Reliability plan Section 4.3 describes three explicit CDC phases: "Phase A — Shared database: New service reads/writes the same tables. Phase B — CDC (Change Data Capture): Use Debezium...The new service owns writes; the monolith gets a read-only sync. Phase C — Full ownership: Monolith no longer accesses the extracted tables." Also includes a reconciliation job running every 5 minutes comparing checksums.
- **What merged plan has**: Mentions CDC and Debezium briefly in Phase 1 steps but doesn't describe the three-phase database transition pattern that applies to every service extraction.
- **Fix**: Add a subsection to Section 9 describing the three-phase database transition pattern and specify which phase each service extraction uses.
- **Fixed**: yes

## Issue 4: Performance Plan's Baseline Metrics Capture Step Missing
- **Type**: content_loss
- **Severity**: important
- **Lens**: performance
- **Original content**: Performance plan Section 12.1 explicitly lists baseline metrics to capture BEFORE migration using existing JMeter scripts (`jmeter_files/` in repo): getQuote, buy, sell, getMarketSummary, getHoldings, login latencies, DB connection pool utilization, JMS queue depth, WebSocket delivery latency.
- **What merged plan has**: Section 17.5 lists performance gates with baseline numbers but doesn't have an explicit step to capture these baselines before migration begins.
- **Fix**: Add baseline capture as a Phase 0 step.
- **Fixed**: yes

## Issue 5: Saga Label Inconsistency — "Choreography with Orchestrator"
- **Type**: contradiction
- **Severity**: important
- **Lens**: reliability
- **Original content**: Reliability plan uses orchestration-based saga (saga_state table, OrderSagaOrchestrator tracking steps). Performance plan uses choreography-based saga. These are different patterns. The merged plan says "Choreography with Orchestrator" in the heading but then describes an orchestrator pattern (saga_state table, step tracking).
- **What merged plan has**: Section 5.2 heading says "Choreography with Orchestrator" which is contradictory. The implementation is actually an orchestration pattern.
- **Fix**: Change heading to "Orchestration-Based Saga" since the implementation clearly uses an orchestrator with saga_state table.
- **Fixed**: yes

## Issue 6: Expand/Contract Schema Migration Pattern Not Mentioned
- **Type**: shallow_treatment
- **Severity**: minor
- **Lens**: maintainability
- **Original content**: Maintainability plan Section 11.2 describes: "Schema migrations use Flyway with expand/contract pattern — new columns are added first (expand), old columns removed only after all code is migrated (contract)."
- **What merged plan has**: Mentions Flyway in the hexagonal architecture template but doesn't describe the expand/contract pattern for zero-downtime schema changes.
- **Fix**: Not fixing — the plan already captures Flyway usage and the CDC transition phases cover the migration mechanics. The expand/contract detail is implicit in the three-phase database transition pattern added in Issue 3's fix.
- **Fixed**: no

## Issue 7: Integration Tests with Testcontainers Example Missing
- **Type**: bloat
- **Severity**: minor
- **Lens**: maintainability
- **Original content**: Maintainability plan includes a Testcontainers code example (`@Testcontainers`, `PostgreSQLContainer`).
- **What merged plan has**: Mentions Testcontainers in the testing pyramid (Section 17.1) but no code example.
- **Fix**: Not fixing — the unit test and contract test examples are more important. Adding another code example would be bloat. The mention in the pyramid is sufficient.
- **Fixed**: no
