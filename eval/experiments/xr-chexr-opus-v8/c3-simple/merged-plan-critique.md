---
total_issues: 8
by_severity:
  critical: 2
  important: 4
  minor: 2
by_type:
  content_loss: 4
  contradiction: 1
  shallow_treatment: 2
  bloat: 1
by_lens:
  critical-review: 3
  maintainability: 3
  performance: 1
  security: 1
issues_fixed: 6
issues_acknowledged_not_fixed: 2
---

## Issue 1
- **Type**: content_loss
- **Severity**: critical
- **Lens**: maintainability
- **Original content**: The maintainability plan provides detailed unit test code examples (SubjectFrameTests, ForceDirectedLayoutTests with specific assertions for facet classification, node separation, pinned node preservation, incremental update drift limits), integration test examples (ExpandNode_LoadsNeighbors_AndPositionsThem), and visual regression test code (VisualRegressionTests with PercentDifference comparison). Also includes maintainability metrics table (files changed per new layout, per new ontology, per new endpoint, test counts, onboarding time, build time) and definition of "extensible" (3 concrete criteria).
- **What merged plan has**: §12 mentions test targets (50+ unit, 20+ integration, 10+ visual) and lists what to test, but omits all code examples and the concrete maintainability metrics/extensibility definition.
- **Fix**: Add maintainability metrics table and extensibility definition to §12 or a new §12.8. Add representative test code examples for at least unit tests.
- **Fixed**: yes

## Issue 2
- **Type**: content_loss
- **Severity**: critical
- **Lens**: performance
- **Original content**: The performance plan provides a detailed background query queue system with 3 priority levels (P0 user-initiated, P1 prefetch, P2 speculative), max concurrent queries per level, and cancellation rules (P0 arrival cancels P2, pauses P1). Also specifies server-side SPARQL endpoint protection: max 3 concurrent queries per endpoint, global 20 concurrent query budget.
- **What merged plan has**: §10.1 covers the 4-stage progressive loading pipeline but omits the priority queue system and server-side query concurrency limits entirely.
- **Fix**: Add query priority queue details to §10.1 or a new §10.1.1, and server-side query concurrency limits to §8.3.
- **Fixed**: yes

## Issue 3
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: critical-review
- **Original content**: The critical-review plan provides detailed analysis of force-directed layout convergence (100 iterations is NOT enough for CIDOC CRM's high clustering coefficient — needs 500-1000 iterations), with realistic server computation time of 1-3 seconds and client-side 2-8 seconds. Also analyzes that large fractions of CIDOC CRM entities lack temporal metadata, making timeline view sparse and misleading.
- **What merged plan has**: §6.4 quotes the performance plan's optimistic numbers (100 iterations, ~800ms) without the critical-review's correction that 100 iterations may produce unstable layouts.
- **Fix**: Add a note in §6.4 that 100 iterations is a minimum; CIDOC CRM's high clustering coefficient may require 300-500 iterations for stable layouts (1-3 seconds server-side). This informs the user that layout switch latency target of <500ms may require pre-computation.
- **Fixed**: yes

## Issue 4
- **Type**: content_loss
- **Severity**: important
- **Lens**: maintainability
- **Original content**: The maintainability plan includes a "How to Add a New Layout in the Future" section with a concrete example (CitationNetworkLayout), showing exactly which files to create and register, and explicitly counting "Files changed: 2". Also includes assembly scanning code for auto-discovery when >5-6 layouts.
- **What merged plan has**: §6.3 mentions "adding them requires 1 new file + registration" but doesn't provide the concrete example.
- **Fix**: Add a brief concrete example to §6.3 showing the steps to add a new layout.
- **Fixed**: yes

## Issue 5
- **Type**: contradiction
- **Severity**: important
- **Lens**: critical-review
- **Original content**: The critical-review plan explicitly recommends "Phase 0 (before the current Phase 1): Build a basic 2D web client against the middle-server API" as the FIRST thing to build, before VR work.
- **What merged plan has**: §1.2 mentions web client as "parallel development, optional" and §17 lists it as cuttable. The implementation sequence puts it in Phase 5 (weeks 21-22+). This contradicts the critical-review's strong recommendation that it should be Phase 0.
- **Fix**: Acknowledge this trade-off explicitly in §1.2, noting that the critical-review recommends web-first but the merged plan prioritizes VR since that's the project's core differentiator. Note that web client development CAN start as early as Phase 1 once the API contract is defined.
- **Fixed**: yes

## Issue 6
- **Type**: content_loss
- **Severity**: important
- **Lens**: security
- **Original content**: The security plan provides a detailed SanitizeForDisplay C# code example, per-endpoint access control configuration (required_roles, allowed_query_patterns, denied_query_patterns), and rate limiting specifics (60 API requests/min/user, burst of 10).
- **What merged plan has**: §9.2 covers sanitization rules but omits the concrete C# code and the specific rate limiting numbers.
- **Fix**: Add rate limiting specifics to §9.2 and the endpoint access_control configuration to §2.4.
- **Fixed**: yes

## Issue 7
- **Type**: shallow_treatment
- **Severity**: minor
- **Lens**: performance
- **Original content**: The performance plan provides spatial hashing details for overlap detection (cell size 0.5m, O(1) queries, ~0.3ms for 200 near nodes) as part of the rendering pipeline.
- **What merged plan has**: Not mentioned.
- **Fix**: Minor optimization detail. Could be added to §3 but is not critical. Acknowledge but don't fix.
- **Fixed**: no — minor optimization detail that doesn't affect architecture decisions

## Issue 8
- **Type**: bloat
- **Severity**: minor
- **Lens**: critical-review
- **Original content**: N/A
- **What merged plan has**: §19 (Unique Insights) repeats some information already covered in the main body (e.g., WebSocket reconnection is mentioned in both §15 risk matrix and §19, endpoint adapter is covered in §2.4 and §19).
- **Fix**: Remove duplicated insights from §19 that are already well-covered in the main body. Keep only truly supplementary insights.
- **Fixed**: no — the duplication serves as a cross-reference and the section is already concise
