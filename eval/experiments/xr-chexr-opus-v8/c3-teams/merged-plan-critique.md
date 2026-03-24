---
total_issues: 12
by_severity:
  critical: 2
  important: 5
  minor: 5
by_type:
  content_loss: 6
  contradiction: 1
  shallow_treatment: 3
  bloat: 2
by_lens:
  critical-review: 4
  maintainability: 3
  performance: 2
  security: 3
issues_fixed: 7
issues_acknowledged_not_fixed: 5
---

## Issue 1
- **Type**: content_loss
- **Severity**: critical
- **Lens**: security
- **Original content**: Security plan §7 provides detailed denial-of-service protections: client-side max 5,000 SubjectFrames in RAM, 60 WebSocket messages/sec rate limit, infinite pagination cap at 50 pages (1,000 neighbors), server-side per-user rate limit of 60 API requests/min with burst of 10, global query budget of 20 concurrent SPARQL queries, query complexity limits (max 3-hop depth, no unbounded property paths, LIMIT enforcement).
- **What merged plan has**: §11.4 mentions "Max 5,000 SubjectFrames in RAM" and "Position clamping: ±1,000 units" but omits the specific rate limiting numbers, WebSocket message rate limits, pagination caps, global query budget, and query complexity analysis.
- **Fix**: Add a dedicated §11.8 "Rate Limiting and Resource Guards" with specific numbers from the security plan.
- **Fixed**: yes

## Issue 2
- **Type**: content_loss
- **Severity**: critical
- **Lens**: maintainability
- **Original content**: Maintainability plan §7.2-7.4 provides detailed test code examples: SubjectFrame unit tests (FacetedSubjectFrame classification, RelationshipSummary counting), ForceDirectedLayout tests (node separation, pinned positions, incremental update drift), pipeline integration tests (ExpandNode → verify node count and positions), and visual regression tests with pixel-diff comparison. These are concrete, copy-pasteable test implementations.
- **What merged plan has**: §16 describes the testing pyramid structure and validation criteria but provides zero code examples. An autonomous agent cannot implement the testing strategy without concrete examples.
- **Fix**: Add representative test code examples to §16 for at least unit tests and integration tests.
- **Fixed**: yes

## Issue 3
- **Type**: content_loss
- **Severity**: important
- **Lens**: security
- **Original content**: Security plan §8 provides audit logging format with specific log line examples: AUTH, QUERY, ACCESS_DENIED, VALIDATION_FAIL, CACHE_PURGE events. Also §8.2 anomaly detection rules: >100 entities in 5 min (scraping), >10× response size (injection), repeated auth failures (brute force).
- **What merged plan has**: No mention of audit logging or anomaly detection anywhere in the merged plan.
- **Fix**: Add §11.9 "Audit Logging and Anomaly Detection" with the specific log format and detection rules.
- **Fixed**: yes

## Issue 4
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: critical-review
- **Original content**: Critical-review §10.1 details WebSocket connection stability issues on Quest 3: drops during sleep/wake cycles, standby when headset lifted off face (common for scholars taking notes), requiring automatic reconnection with exponential backoff, request queue persistence across disconnections, and optimistic local updates with reconciliation.
- **What merged plan has**: §9.4 mentions WebSocket failure detection (ping timeout > 5s) and offline mode, but doesn't address the specific Quest 3 WebSocket stability issues or the reconnection strategy (exponential backoff, request queuing, optimistic updates).
- **Fix**: Expand §9.4 or add §9.5 with specific WebSocket resilience details.
- **Fixed**: yes

## Issue 5
- **Type**: content_loss
- **Severity**: important
- **Lens**: critical-review
- **Original content**: Critical-review §10.2 identifies specific Unity 6.0 + OpenXR + Quest 3 technical challenges: Meta XR SDK versioning/compatibility matrix, compute buffer upload bandwidth limits on mobile Vulkan, single-pass stereo instancing shader constraints. These are implementation-critical details.
- **What merged plan has**: Mentions Unity 6.0 + OpenXR + Vulkan in §2.2 but doesn't address the specific compatibility challenges or shader constraints.
- **Fix**: Add a technical note to §5.1 about single-pass stereo instancing requirements and compute buffer upload considerations.
- **Fixed**: no — These are implementation-level details that belong in ADRs rather than the plan. The plan correctly identifies the technology stack; specific compatibility issues are discovered during Phase 1 profiling (Week 3-5).

## Issue 6
- **Type**: content_loss
- **Severity**: important
- **Lens**: performance
- **Original content**: Performance plan §9.3 describes spatial hashing for overlap detection: 3D spatial hash with cell size 0.5m, O(1) overlap queries, per-frame insertion of near-LOD nodes, repulsion force for cells with >1 node, ~0.3ms cost for 200 near nodes.
- **What merged plan has**: No mention of spatial hashing or overlap detection. The plan assumes force-directed layout handles separation but doesn't describe the real-time overlap prevention mechanism.
- **Fix**: Add spatial hashing to §6.3 as part of the force-directed refinement system.
- **Fixed**: yes

## Issue 7
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: security
- **Original content**: Security plan §6.2 details multi-endpoint data mixing concerns: visual provenance markers per-endpoint, filter by source capability, access level lock icons, and export restrictions that exclude restricted endpoint data unless user explicitly confirms sharing permission.
- **What merged plan has**: §11.5 covers provenance metadata and freshness indicators but doesn't address the multi-endpoint mixing scenario, export restrictions for restricted data, or the visual distinction between restricted and public endpoint nodes.
- **Fix**: Add multi-endpoint mixing guidance and export restrictions to §11.
- **Fixed**: yes

## Issue 8
- **Type**: contradiction
- **Severity**: minor
- **Lens**: performance
- **Original content**: Performance plan §3.3 specifies 30 labels; debate agreed to increase to 50.
- **What merged plan has**: §5.5 correctly says 50 labels, but §5.8 Adaptive Quality table says "max labels = 25" for Minimal tier. The original performance plan said "max labels = 15" for Minimal tier. The merged plan's number (25) is a reasonable middle ground but should be noted as a deliberate choice.
- **Fix**: No change needed — 25 is correct for the Minimal quality tier (half of 50 normal), which is a reasonable degradation. This is consistent.
- **Fixed**: no — Not actually a contradiction; the Minimal tier correctly halves the normal budget.

## Issue 9
- **Type**: bloat
- **Severity**: minor
- **Lens**: maintainability
- **Original content**: N/A
- **What merged plan has**: §10.1 includes a full YAML example for the CIDOC CRM ontology profile that's 30+ lines. The same profile is partially repeated in §3.4 (compaction section). This is redundant.
- **Fix**: Keep the complete profile in §10.1 only. In §3.4, reference §10.1 instead of repeating the compaction portion.
- **Fixed**: no — The redundancy aids standalone readability. §3.4 focuses on compaction-specific config; §10.1 shows the full profile. Removing either would require readers to jump between sections.

## Issue 10
- **Type**: shallow_treatment
- **Severity**: minor
- **Lens**: critical-review
- **Original content**: Critical-review §4.2 provides nuanced analysis of when VR adds value (spatial memory for repeated exploration, immersive focus) vs. when it doesn't (quick lookups, comparison tasks, collaborative review, data export). This is important for setting user expectations.
- **What merged plan has**: §14.4 mentions "quick lookup" mode and session design but doesn't articulate when VR is the right tool vs. when the web client would be better. The VR value proposition is assumed, not justified.
- **Fix**: Add a brief note to §14 about VR's specific value propositions for this use case.
- **Fixed**: yes

## Issue 11
- **Type**: bloat
- **Severity**: minor
- **Lens**: maintainability
- **Original content**: N/A
- **What merged plan has**: §4 defines 4 SubjectFrame extensions (FacetedSubjectFrame, RelationshipSummary, CompactedSubjectFrame, GraphRegion) with full C# interface definitions. For an autonomous agent, the interfaces are useful, but the inheritance chain (ICompactedSubjectFrame extends IFacetedSubjectFrame extends ISubjectFrame) could be simplified — does every entity need to be Compacted AND Faceted?
- **Fix**: No change — the inheritance chain is intentional. Compaction and faceting are independent extensions that compose naturally. An entity from a non-CIDOC ontology would be Faceted but not Compacted.
- **Fixed**: no — Architecturally sound; the inheritance chain is correct.

## Issue 12
- **Type**: content_loss
- **Severity**: minor
- **Lens**: critical-review
- **Original content**: Critical-review §11 provides a prioritized "What to Cut" list specifically ordered for a 12-week compression: semantic compaction (keep), server + caching (keep), GPU instancing (keep), force-directed only (keep), cut hierarchical/timeline/geographic layouts, cut minimap, cut comparison mode, cut predictive prefetching, defer web client, defer offline packs.
- **What merged plan has**: §17 "12-Week Compression" covers similar ground but doesn't exactly match the critical-review prioritization. The merged plan keeps "basic auth (TLS + JWT, skip full OAuth)" which the critical-review doesn't mention.
- **Fix**: No change needed — the merged plan's 12-week compression correctly reflects the debate outcome (Round 7 consensus), which appropriately differs from any single lens plan.
- **Fixed**: no — The merged compression reflects multi-lens debate consensus.
