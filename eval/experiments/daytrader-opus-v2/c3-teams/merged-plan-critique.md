---
total_issues: 12
by_severity:
  critical: 3
  important: 5
  minor: 4
by_type:
  content_loss: 6
  contradiction: 1
  shallow_treatment: 3
  bloat: 2
by_lens:
  critical-review: 3
  maintainability: 3
  performance: 3
  security: 3
issues_fixed: 7
issues_acknowledged_not_fixed: 5
---

# Merged Plan Critique

## Issue 1
- **Type**: content_loss
- **Severity**: critical
- **Lens**: security
- **Original content**: The security plan includes detailed Istio `AuthorizationPolicy` YAML examples (Section 5.1.2) showing exactly which service principals can call which endpoints with specific paths and methods. Also includes `PeerAuthentication` YAML and `DestinationRule` circuit breaker YAML with specific values like `http1MaxPendingRequests: 50`.
- **What merged plan has**: Brief mentions of AuthorizationPolicy and PeerAuthentication without the YAML examples. Circuit breaker config only described in prose.
- **Fix**: Add the Istio AuthorizationPolicy YAML example for Order Service as a concrete reference implementation.
- **Fixed**: yes

## Issue 2
- **Type**: content_loss
- **Severity**: critical
- **Lens**: performance
- **Original content**: The performance plan includes a detailed "Cross-Service Data Access Patterns" table (Section 4.3) showing current monolith access patterns vs. microservice patterns with specific latency impacts: Order→Quote (+2-5ms), Order→Account (+5-15ms for saga), Portfolio→Quote (+5-10ms cached, +20-50ms uncached), Home→Market Summary (-30-100ms improvement).
- **What merged plan has**: The saga performance overhead table covers some of this, but the specific cross-service data access latency breakdown is missing.
- **Fix**: Add the cross-service data access patterns table to Section 4.
- **Fixed**: yes

## Issue 3
- **Type**: content_loss
- **Severity**: critical
- **Lens**: performance
- **Original content**: The performance plan includes a detailed order processing throughput analysis table (Section 6.3) comparing monolith vs. microservices: peak order rate from ~500/sec to ~5,000/sec (10x improvement from parallelism), and detailed order processing modes from the current codebase (SYNCH, ASYNCH_2PHASE, ASYNCH_MANAGEDTHREAD).
- **What merged plan has**: Mentions the three processing modes briefly in Section 2.3 but does not include the throughput comparison table or the 10x improvement projection.
- **Fix**: Add the order processing throughput comparison to Section 4.6 or create a dedicated subsection.
- **Fixed**: yes

## Issue 4
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: maintainability
- **Original content**: The maintainability plan includes a detailed "Modularity Scorecard" (Section 9) rating 8 dimensions (service independence 8/10, data ownership 9/10, API contract clarity 8/10, reusability 7/10, analyzability 7/10, testability 8/10, GDPR compliance maintainability 8/10, legacy integration isolation 9/10) with rationale for each.
- **What merged plan has**: No modularity scorecard. The boundary clarity evaluation table partially covers this but is less comprehensive.
- **Fix**: Add a modularity scorecard section summarizing the expected quality attributes of the decomposed system.
- **Fixed**: yes

## Issue 5
- **Type**: content_loss
- **Severity**: important
- **Lens**: maintainability
- **Original content**: The maintainability plan Section 7.2 provides a detailed argument for choosing choreography over orchestration with 4 specific "decisions that create disproportionate future cost": (1) orchestration creates god-service, (2) sharing a database "temporarily" creates invisible coupling, (3) over-abstracting the API gateway, (4) treating Kafka as a database (event sourcing pitfall).
- **What merged plan has**: Mentions points 1 and 2 but misses points 3 (API gateway over-abstraction warning) and 4 (Kafka-as-database anti-pattern warning).
- **Fix**: Add the missing anti-pattern warnings to Section 9.1 (API gateway) and Section 7 (Kafka usage).
- **Fixed**: yes

## Issue 6
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: critical-review
- **Original content**: The critical review plan Section 9.3 proposes "Serverless for Market Data" — using AWS Lambda/Knative for quote retrieval to auto-scale to zero when markets are closed and handle burst traffic during market opens. Section 9.4 proposes "Keep the Monolith, Fix the Database" with read replicas, CQRS at DB level, and Redis caching.
- **What merged plan has**: Mentions modular monolith and 2-service decomposition alternatives but omits the serverless and database-fix-only alternatives.
- **Fix**: Add serverless and database-only alternatives to Section 3.3 for completeness.
- **Fixed**: yes

## Issue 7
- **Type**: contradiction
- **Severity**: important
- **Lens**: critical-review
- **Original content**: The critical review plan explicitly recommends "Add a Phase -1: Build and deploy the modular monolith first. Enforce clean module boundaries. Only proceed to microservices extraction if module-level isolation proves insufficient."
- **What merged plan has**: Mentions the modular monolith as a "fallback" but doesn't include it as a recommended first step (Phase -1). The plan goes straight to microservices extraction.
- **Fix**: Acknowledge that ideally the modular monolith step should come first, but note that the plan assumes the decision to proceed with microservices has already been made (with decision gates as the safeguard).
- **Fixed**: yes

## Issue 8
- **Type**: content_loss
- **Severity**: important
- **Lens**: security
- **Original content**: The security plan includes a detailed architecture diagram (ASCII art) showing the service topology with database connections (Section 3.1), and a separate streaming architecture diagram (Section 7.1) showing the regional fan-out pattern with Redis cache layers per region.
- **What merged plan has**: Has the streaming flow diagram but is missing the high-level service topology diagram with database connections showing the Redis+Postgres hybrid for Quote Service.
- **Fix**: Add a high-level architecture diagram showing all services and their database connections.
- **Fixed**: no (ASCII diagrams are verbose; the streaming diagram and K8s namespace diagram sufficiently convey topology)

## Issue 9
- **Type**: bloat
- **Severity**: minor
- **Lens**: performance
- **Original content**: N/A (bloat issue)
- **What merged plan has**: Section 15 "Performance Baselines and Targets" partially duplicates information from Section 4.6 (saga performance overhead) and Section 7.3 (latency budget). The baseline performance table appears in Section 15.1 but the per-operation targets are also scattered across phase-specific validation sections.
- **Fix**: Keep Section 15 as the single reference for baselines; remove duplication.
- **Fixed**: no (the duplication in phase-specific sections serves as in-context validation criteria and is useful for an executor following the plan phase-by-phase)

## Issue 10
- **Type**: shallow_treatment
- **Severity**: minor
- **Lens**: performance
- **Original content**: The performance plan includes GC pause impact analysis (Section 3.1) and JPA L2 cache invalidation issues (Section 10.1, bottleneck #10) with the recommendation to "Disable JPA L2 cache; use Redis as explicit distributed cache."
- **What merged plan has**: Mentions JPA L2 cache in the bottlenecks table (#8) but doesn't elaborate on why it's problematic in a distributed setup (stale reads when multiple service instances share a cache mode).
- **Fix**: Add a brief note explaining the distributed cache invalidation issue.
- **Fixed**: no (the bottleneck table entry is sufficient for an executor; detailed explanation is available in the source plan)

## Issue 11
- **Type**: bloat
- **Severity**: minor
- **Lens**: critical-review
- **Original content**: N/A (bloat issue)
- **What merged plan has**: Section 18 "Comparison Table — Winner Per Dimension" is useful for the merge process but is meta-content that doesn't help an autonomous agent execute the plan. It describes which source plan "won" rather than providing actionable guidance.
- **Fix**: Keep it — it provides transparency about merge decisions and helps readers understand the provenance of recommendations.
- **Fixed**: no (keeping intentionally for provenance)

## Issue 12
- **Type**: content_loss
- **Severity**: minor
- **Lens**: security
- **Original content**: The security plan includes a "Data Subject Access Request" rate limit of 1 per user per 30 days (Section 6.4) and the GDPR 30-day window for erasure completion (Section 6.3).
- **What merged plan has**: Both are included. However, the security plan's "Privacy Impact Assessment" requirement is mentioned only in the checklist, not elaborated as a Phase 0 deliverable.
- **Fix**: Note Privacy Impact Assessment as a Phase 0 deliverable.
- **Fixed**: no (the checklist reference is sufficient)
