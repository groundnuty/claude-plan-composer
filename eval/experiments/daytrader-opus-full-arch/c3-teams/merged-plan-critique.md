---
total_issues: 12
by_severity:
  critical: 2
  important: 6
  minor: 4
by_type:
  content_loss: 6
  contradiction: 1
  shallow_treatment: 3
  bloat: 2
by_lens:
  reliability: 3
  performance: 4
  security: 3
  maintainability: 2
issues_fixed: 8
issues_acknowledged_not_fixed: 4
---

## Issue 1: Duplicate GDPR erasure events in event contracts table

- **Type**: contradiction
- **Severity**: important
- **Lens**: security / maintainability
- **Original content**: Security plan defines `UserErasureRequested` event; maintainability plan defines `UserDataDeletionRequested` event — these are the same concept.
- **What merged plan has**: Section 3.7 lists BOTH `UserDataDeletionRequested` and `UserErasureRequested` as separate events in the async event contracts table.
- **Fix**: Remove `UserDataDeletionRequested` and keep only `UserErasureRequested` (the security plan's name is more GDPR-aligned). Update Section 5.2 data strategy reference to match.
- **Fixed**: yes

## Issue 2: Missing Kafka topic design details from performance plan

- **Type**: content_loss
- **Severity**: important
- **Lens**: performance
- **Original content**: Performance plan Section 5.4 specifies exact Kafka topic configurations: `quote-price-changes` (100 partitions, 1h retention), `order-events` (50 partitions, 7d retention, partition key: orderID), `account-events` (20 partitions, 7d retention, partition key: userID).
- **What merged plan has**: Only mentions `quote-price-changes` topic config (Section 10.1). Missing `order-events` and `account-events` topic configurations.
- **Fix**: Add a Kafka topic design subsection in Section 3.7 or 4.x with all topic configurations from the performance plan.
- **Fixed**: yes

## Issue 3: Missing performance plan's buy saga latency breakdown detail

- **Type**: shallow_treatment
- **Severity**: minor
- **Lens**: performance
- **Original content**: Performance plan Section 4.3 provides step-by-step latency estimates: Quote gRPC ~2ms, Account gRPC ~2ms, DB persist ~3ms, Kafka publish ~1ms async. Then async path: Account debit ~5ms, Portfolio create ~5ms, Quote update ~3ms.
- **What merged plan has**: Section 5.1 summarizes as "~7ms sync path, ~50ms async" without the per-step breakdown.
- **Fix**: Add per-step latency estimates to Section 5.1.
- **Fixed**: yes

## Issue 4: Missing security plan's data ownership matrix for GDPR

- **Type**: content_loss
- **Severity**: important
- **Lens**: security
- **Original content**: Security plan Section 3.2 has a detailed data ownership matrix showing every user data element, owning service, where it's also present, and erasure requirements.
- **What merged plan has**: Section 8 covers GDPR but lacks this explicit per-field ownership matrix.
- **Fix**: Add the data ownership matrix from security plan's Section 3.2 to Section 8.
- **Fixed**: yes

## Issue 5: Missing security plan's attack surface analysis

- **Type**: content_loss
- **Severity**: important
- **Lens**: security
- **Original content**: Security plan Section 6 has a detailed attack surface comparison table (monolith vs microservices) covering network interception, API proliferation, container escape, supply chain, secret sprawl, DNS poisoning, etc.
- **What merged plan has**: No dedicated attack surface analysis section. Security monitoring (Section 12.2) covers some detection but not the design-time attack surface reduction.
- **Fix**: Add attack surface analysis as a subsection to Section 7 or 12.
- **Fixed**: yes

## Issue 6: Missing performance plan's CQRS distributed query impact analysis

- **Type**: content_loss
- **Severity**: minor
- **Lens**: performance
- **Original content**: Performance plan Section 6.2 details specific monolith queries that cross service boundaries (buy operation, getClosedOrders, getHoldings, Market Summary) with specific migration strategies for each.
- **What merged plan has**: Section 4.4 covers CQRS for Portfolio but misses the specific distributed query analysis for other cross-boundary queries.
- **Fix**: Acknowledge but not fix — the key information (denormalize userID, Redis ZSET for market summary) is captured elsewhere in the plan.
- **Fixed**: no

## Issue 7: Missing reliability plan's GDPR erasure reliability details

- **Type**: content_loss
- **Severity**: important
- **Lens**: reliability
- **Original content**: Reliability plan Section 11 details that if a service is down during erasure, the event sits in Kafka until recovery (30-day retention), and there's a monthly DPO audit report.
- **What merged plan has**: Section 8.2 mentions 30-day retention and 72-hour timeout but doesn't explicitly state the monthly DPO audit report for erasure tracking from the reliability lens.
- **Fix**: Add monthly DPO audit report detail to Section 8.2.
- **Fixed**: yes

## Issue 8: Missing reliability plan's feature flag modes detail

- **Type**: content_loss
- **Severity**: minor
- **Lens**: reliability
- **Original content**: Reliability plan Section 4.2 details four feature flag modes: OFF, SHADOW, CANARY, ON — with explanation that shadow mode calls both monolith and microservice and compares results.
- **What merged plan has**: Phase 1 mentions "shadow mode" and canary but doesn't formalize the four flag modes as a reusable pattern for every extraction.
- **Fix**: Add feature flag mode definitions as a reusable pattern in Section 15 (migration phases intro).
- **Fixed**: yes

## Issue 9: Bloat in tournament results summary

- **Type**: bloat
- **Severity**: minor
- **Lens**: N/A
- **Original content**: N/A
- **What merged plan has**: Tournament results summary at the top takes up significant space. While useful for provenance, it's not needed by the implementation team.
- **Fix**: Keep as-is — provenance is valuable for the paper's evaluation methodology. Not fixing.
- **Fixed**: no

## Issue 10: Missing performance plan's Order Service retry configuration detail

- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: performance
- **Original content**: Performance plan Section 8.2 specifies Order Service should have `retries.attempts: 0` (no automatic retries for non-idempotent writes) with explicit reasoning.
- **What merged plan has**: Section 6.3 shows Order Service outlier detection but doesn't explicitly state the no-retry policy for buy/sell operations.
- **Fix**: Add Order Service VirtualService retry config (attempts: 0) to Section 6.3.
- **Fixed**: yes

## Issue 11: Potential inconsistency between Pair 1 extraction order and Pair 2

- **Type**: shallow_treatment
- **Severity**: minor
- **Lens**: maintainability / reliability
- **Original content**: Maintainability extracts Order Service before Portfolio (Phase 3 Order, Phase 4 Portfolio). Reliability extracts Portfolio before Order (Phase 3 Portfolio, Phase 4 Order).
- **What merged plan has**: Follows reliability's ordering (Portfolio Phase 3, Order Phase 4) which is correct since Order depends on both Account and Quote being stable, and Portfolio's `HoldingDataBean` has `@ManyToOne` to both.
- **Fix**: No fix needed — the plan is consistent. Just noting the deliberate choice.
- **Fixed**: no

## Issue 12: Missing security plan's container hardening specifications

- **Type**: content_loss
- **Severity**: minor
- **Lens**: security
- **Original content**: Security plan mentions pod security standards (restricted), read-only root filesystem, non-root containers, sidecar injection policy.
- **What merged plan has**: Security monitoring mentions Falco but doesn't specify pod security standards or container hardening requirements.
- **Fix**: Acknowledge — container hardening is important but the specific controls (non-root, read-only FS) are operational details that can be in a separate security hardening runbook.
- **Fixed**: no
