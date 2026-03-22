# Merged Plan Refinement Changelog

## Changes Applied

1. **§9.2 — Added Phase 7 "Hardening & Optimization"** (Issue 1, critical/security): Added a dedicated 4-week hardening phase after monolith decommission for chaos engineering, production-metrics-based performance tuning, and final security audit/compliance certification. Updated total migration duration from 28 to 32 weeks. Source: security plan §9 Phase 7.

2. **§3.2 Trading Service — Added OrdersAlertFilter migration note** (Issue 2, important/maintainability): Added note that the monolith's `OrdersAlertFilter` (servlet filter querying orders directly from EJB) migrates to Order Service API calls via gateway, with WebSocket push replacing polling for order alerts. Also added `/test/seed` endpoint strategy per service for test data generation (disabled in production via feature flag). Source: maintainability plan §7.1.

3. **§10.1.1 — Added test environment specifications** (Issue 3, important/performance): Added three-tier test environment table: Dev (1 replica, 1K accounts, 100 symbols), Staging (production-like replicas, 100K accounts, 10K symbols), Pre-prod/Shadow (full production scale, anonymized data copy for GDPR). Source: performance plan §11.1.

## Issues Acknowledged But Not Fixed

- **Issue 4 (GDPR erasure verification proof)** (important/security): The merged plan's coverage of confirmation aggregation and GDPR Compliance Ledger adequately addresses erasure verification. The gap in explicit external-audit proof language is minor.

- **Issue 5 (§4.8 security concerns table length)** (minor/bloat): 22-entry reference table retained — it serves as a lookup, not actionable prose. Phase gates provide actionable security checkpoints.

- **Issue 6 (Schema format standardization)** (minor/maintainability): Deferred — gRPC is already deferred to Phase 4+, which mitigates the dual-schema (Avro + Protobuf) concern naturally.

- **Issue 7 (Data migration duplication in §5.5 and §9.4)** (minor/bloat): Retained — §5.5 provides rationale and detail, §9.4 is a concise per-phase checklist. They serve different reading purposes.
