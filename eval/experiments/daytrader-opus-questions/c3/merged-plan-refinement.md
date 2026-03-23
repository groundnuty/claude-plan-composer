# Refinement Changelog

1. **Added Section 5.3 — Outbox Pattern for Reliable Event Publishing** (critical fix): Added outbox table schema, Debezium CDC flow, and explanation of the dual-write problem. Without this, saga steps could persist state but fail to publish events, causing saga deadlock. References outbox in Phase 3 step 3.

2. **Fixed Section 5.2 heading** from "Choreography with Orchestrator" to "Orchestration-Based Saga" (important fix): The implementation uses a saga_state table and centralized orchestrator, which is orchestration — not choreography. Added rationale paragraph explaining why orchestration was chosen over choreography.

3. **Added mTLS PERMISSIVE → STRICT transition** (important fix): Phase 0 now explicitly deploys Istio in PERMISSIVE mode with explanatory note. Section 6.2 updated to describe the transition. Phase 2 step 4 clarifies the switch to STRICT after Account Service extraction. Decision 4 in Summary updated.

4. **Added Section 9.7 — Database Transition Pattern** (important fix): Three-phase pattern (shared DB → CDC with reconciliation → full ownership) from reliability plan. Includes per-service transition timeline table and 4-week time-box for Phase B. Decision 16 added to Summary.

5. **Added baseline metrics capture as Phase 0 step 10** (important fix): Explicit step to capture baseline performance metrics using existing JMeter scripts before any migration begins. These baselines are referenced by all performance gates.

6. **Updated Appendix A**: Added orchestration vs choreography to disagreement classifications. Added outbox pattern, database transition pattern, PERMISSIVE→STRICT transition, and baseline capture to unique insights lists.
