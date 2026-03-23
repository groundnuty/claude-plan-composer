# Merged Plan Refinement Changelog

## Fixes Applied (8 of 12 issues addressed)

1. **Fix 1 — Buy saga latency clarity** (Critical, Issue 1): Added "Performance comparison" paragraph after §6.1 saga steps, explicitly stating sync path ~7ms vs monolith ~20ms, async path ~50ms invisible to user, and balance reservation pattern for financial correctness. [Source: performance plan §4.3]

2. **Fix 2 — Generalize feature flags** (Critical, Issue 2): Added note after Phase 1 feature flag block clarifying that OFF→SHADOW→CANARY→ON progression applies to ALL service extractions with per-service flags, comparison dashboard (Grafana), and consistent user hashing during canary. [Source: reliability plan §4.2]

3. **Fix 3 — Restructure buy saga** (Critical, Issue 3): Replaced §6.1 saga code block with clearly separated "SYNCHRONOUS REQUEST PATH" (Steps 1a-1e, ~7ms user-facing) and "ASYNCHRONOUS SAGA COMPLETION" (Steps 2-6, ~50ms via Kafka). Resolves orchestration/choreography confusion. [Source: performance plan §4.3 + reliability plan §6.1]

4. **Fix 4 — Istio VirtualService retry/timeout configs** (Important, Issue 5): Added §13.1b with Quote Service VirtualService (500ms timeout, 2 retries, 200ms perTryTimeout) and Order Service VirtualService (5s timeout, 0 retries for non-idempotent writes). [Source: performance plan §8.2]

5. **Fix 5 — Unit test example** (Important, Issue 6): Added §25.1b with OrderDomainServiceTest Java example showing mock-based domain testing, plus explicit contrast with monolith's untestable TradeSLSBBean.buy(). [Source: maintainability plan §6.2]

6. **Fix 6 — Phase 2 parallelism note** (Important, Issue 9): Added note to Phase 2 header explaining that Market Data Streaming (2a) and Account Service (2b) can overlap by 1-2 weeks since they involve independent teams/infrastructure. [Source: combined performance + reliability sequencing]

## Issues Acknowledged But Not Fixed (4 of 12)

7. **Issue 4 — CQRS detail** (false alarm): Re-verified §5.5 already contains KTable-KTable foreign-key join and Redis hash format. No fix needed.
8. **Issue 7 — Minor repetition** (bloat, minor): §2 analysis and §5 solutions have some overlap on FK-breaking, but this aids readability. Intentional structure.
9. **Issue 8 — CDC reconciliation detail** (false alarm): Re-verified §19.1 already specifies "every 5 minutes comparing row counts and checksums." No fix needed.
10. **Issue 10 — Attack surface reduction opportunities** (minor): Positive reduction opportunities partially covered in AuthorizationPolicy section (§7.2). Not critical enough to warrant restructuring.
11. **Issue 11 — Settlement adapter reference** (minor, false alarm): §10 comprehensively covers Settlement Adapter failure modes; §14 correctly omits it since it's not a core trading service.
12. **Issue 12 — Performance gates** (false alarm): §20.2 already contains the baseline/target table.
