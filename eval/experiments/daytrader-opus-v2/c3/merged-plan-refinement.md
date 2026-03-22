# Merged Plan Refinement Changelog

## Changes Made

1. **Added Temporal.io as saga orchestrator alternative** (Issue #2, important) — Mentioned Temporal.io alongside custom Kafka-based choreography in Sections 3.3, 4.4, and 16 to preserve a concrete technology recommendation from the security plan.
2. **Added cross-region data flow enforcement details** (Issue #3, important) — Added Kafka message header data-classification labels and consumer-side region-compliance validation to GDPR Section 4.6, restoring specific implementation guidance from the security plan.
3. **Added dead letter queue handling and manual intervention for failed sagas** (Issue #5, critical) — Added DLQ consumer process, operator intervention dashboard, and user-facing "failed" status to Order Service (Section 3.3); added DLQ alert KPI (Section 13); added DLQ chaos test scenario (Section 11); updated risk mitigation (Section 12) and Phase 3 checklist (Section 10).

## Not Changed

- **Modularity Scorecard** (Issue #1, minor): Self-assessment metric adds little actionable value; underlying concerns already addressed throughout.
- **Modular monolith repetition** (Issue #4, minor): Minor overlap between Sections 3.5 and 15 is acceptable — different contexts (decomposition rationale vs. alternatives summary).
