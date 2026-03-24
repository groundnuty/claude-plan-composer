# Merged Plan Refinement Changelog

## Summary
7 of 12 identified issues were fixed. 5 issues were acknowledged but not fixed (2 not actual problems, 3 intentional design choices).

## Fixes Applied

1. **§11.8 Rate Limiting and Resource Guards** (Issue 1, critical, security content_loss) — Added comprehensive DoS protection details from security plan §7: client-side guards (5,000 SubjectFrame cap, 60 msg/sec WebSocket limit, 50-page pagination cap), server-side rate limiting (60 req/min per user, 20 concurrent SPARQL global budget), and query complexity limits (3-hop max, LIMIT enforcement, 60s timeout). These are essential for preventing resource exhaustion attacks on both client and server.

2. **§16.5 Representative Test Examples** (Issue 2, critical, maintainability content_loss) — Added concrete C# code examples for unit tests (FacetedSubjectFrame classification, ForceDirectedLayout node separation) and integration tests (ExpandNode pipeline). Without these, an autonomous agent cannot implement the testing strategy from the abstract pyramid description alone.

3. **§11.9 Audit Logging and Anomaly Detection** (Issue 3, important, security content_loss) — Added audit log format with specific event types (AUTH, QUERY, ACCESS_DENIED, VALIDATION_FAIL, CACHE_PURGE), anomaly detection rules for scraping/injection/brute-force, and privacy-respecting analytics guidance. Critical for institutional deployment and incident response.

4. **§9.4 WebSocket Connection Resilience** (Issue 4, important, critical-review shallow_treatment) — Expanded offline mode section with Quest 3-specific WebSocket stability issues (sleep/wake drops, standby mode), automatic reconnection with exponential backoff (1s-30s), request queue persistence, and optimistic local updates. Heritage scholars frequently lift headsets to take notes — this is a common real-world scenario.

5. **§6.3 Spatial Hashing** (Issue 6, important, performance content_loss) — Added 3D spatial hash (0.5m cells) for real-time overlap prevention during force-directed layout refinement. O(1) overlap queries at ~0.3ms for 200 near nodes. Without this, nodes in crowded regions would overlap despite force-directed repulsion.

6. **§11.5.1 Multi-Endpoint Data Mixing** (Issue 7, important, security shallow_treatment) — Added visual provenance markers per endpoint, filter-by-source capability, access level lock icons, and export restrictions for restricted endpoint data. Critical for scholarship integrity when combining data from endpoints with different access control policies.

7. **§14.5 When VR Adds Value** (Issue 10, minor, critical-review shallow_treatment) — Added concise analysis of VR's specific value propositions (spatial memory, immersive focus) vs. scenarios where 2D web client is more appropriate (quick lookups, comparison, collaboration, export). Helps scholars choose the right tool.

## Issues Not Fixed (with rationale)

- **Issue 5** (Unity 6.0 + OpenXR compatibility details): Implementation-level details better suited for ADRs; discovered during Phase 1 profiling.
- **Issue 8** (label count in Minimal tier): Not actually a contradiction — Minimal tier (25 labels) correctly halves the normal budget (50).
- **Issue 9** (YAML profile redundancy in §3.4 and §10.1): Intentional for standalone readability; each section focuses on different aspects.
- **Issue 11** (SubjectFrame inheritance chain complexity): Architecturally sound — Compacted and Faceted are independent, composable extensions.
- **Issue 12** (12-week compression order): Reflects multi-lens debate consensus, not any single lens plan.
