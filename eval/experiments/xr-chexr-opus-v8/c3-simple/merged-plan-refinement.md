# Merged Plan Refinement Changelog

## Changes Applied (6 fixes for critical and important issues)

1. **§12.2 — Added unit test code examples** (Issue 1, critical): Added representative ForceDirectedLayoutTests with three concrete test methods (SeparatesOverlappingNodes, PreservesPinnedNodePositions, IncrementalUpdate_DoesNotDisruptExistingPositions) from the maintainability plan.

2. **§12.8 — Added maintainability metrics and extensibility definition** (Issue 1, critical): New subsection with metrics table (files changed per new layout/ontology/endpoint, test counts, onboarding time) and the three-part definition of "extensible" from the maintainability plan.

3. **§10.1 — Added background query priority queue** (Issue 2, critical): Added the 3-priority-level query queue system (P0 user-initiated, P1 prefetch, P2 speculative) with max concurrent limits and cancellation rules from the performance plan.

4. **§8.3 — Added server-side query concurrency limits** (Issue 2, critical): Added per-endpoint query limits, global 20-query budget, and response size enforcement details from the performance plan.

5. **§6.4 — Added convergence note for CIDOC CRM** (Issue 3, important): Added note that 100 iterations may not produce stable layouts for CIDOC CRM's high clustering coefficient; realistic computation is 1-3 seconds; layout pre-computation and caching is essential for the <500ms switch target.

6. **§6.3 — Added concrete "how to add a layout" example** (Issue 4, important): Added CitationNetworkLayout example showing exactly 2 files changed, plus assembly scanning code for auto-discovery when >5-6 layouts.

7. **§1.2 — Acknowledged web-first trade-off** (Issue 5, important): Expanded Web Client description to explicitly note the critical-review plan's recommendation to build web-first, explain why the merged plan prioritizes VR, and clarify that web client development can start from Phase 1 onward.

8. **§2.4 — Added per-endpoint access control configuration** (Issue 6, important): Added `access_control` section with `required_roles`, `allowed_query_patterns`, `denied_query_patterns` to endpoint YAML, plus a restricted-archive example.

9. **§9.2 — Added rate limiting specifics** (Issue 6, important): Added per-user rate limit (60 req/min, burst of 10), per-endpoint limits cross-reference, and query complexity bounds (3-hop limit, no unbounded property paths, mandatory LIMIT clause).

10. **§16 — Split layout switch metric** (supporting Issue 3): Added separate rows for cached layout switch (<500ms) and cold layout computation (1-3s server-side) to make the distinction explicit.

## Issues Acknowledged but Not Fixed

- **Issue 7 (minor)**: Spatial hashing for overlap detection (0.5m cells, O(1) queries). Minor optimization detail that doesn't affect architecture decisions.
- **Issue 8 (minor)**: Some duplication between §19 (Unique Insights) and main body. The duplication serves as cross-reference and the section is already concise.
