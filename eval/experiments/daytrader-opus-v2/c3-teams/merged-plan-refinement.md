# Merged Plan Refinement Changelog

## Changes Applied

1. **Added Istio AuthorizationPolicy YAML example** (Section 5.1) — The security plan had concrete YAML showing exactly which service principals can access Order Service endpoints. This was lost in the merge; restored as a reference implementation.

2. **Added cross-service data access patterns table** (new Section 4.3) — The performance plan's detailed latency impact table for each cross-service call pattern (Order→Quote +2-5ms, Order→Account +5-15ms, Portfolio→Quote +5-10ms cached, Home→MarketSummary -30-100ms improvement) was missing. Added and renumbered subsequent subsections (4.4-4.7).

3. **Added order processing throughput comparison table** (Section 4.7) — The performance plan's key finding that microservices enable 10x order throughput (500→5,000 orders/sec via Kafka + partitioned DBs) was omitted. Added after the saga performance overhead table.

4. **Added modularity scorecard** (new Section 3.6) — The maintainability plan's 8-dimension quality scorecard (service independence 8/10, data ownership 9/10, etc.) provides measurable targets for the decomposition. Was completely missing.

5. **Added anti-pattern warnings** (Sections 9.1 and 7.4) — Two critical maintainability warnings were lost: (a) don't over-abstract the API gateway with business logic, (b) don't treat Kafka as a database (use it for transport, materialize state in PostgreSQL). Both from maintainability plan Section 7.2.

6. **Added serverless and database-only alternatives** (Section 3.3) — The critical review plan proposed two additional fallback architectures beyond the 2-service split: serverless for market data (Lambda/Knative) and keeping the monolith while fixing the database (read replicas + Redis). Added for completeness.

7. **Acknowledged modular monolith as ideal first step** (Section 3.3) — The critical review plan recommends building the modular monolith first (Phase -1) before microservices. The merged plan now explicitly acknowledges this as the ideal approach while noting that decision gates serve as the safeguard if the microservices path is chosen directly.

## Issues Acknowledged but Not Fixed

- **Missing high-level service topology ASCII diagram** — The streaming diagram and K8s namespace diagram are sufficient for an executor.
- **Section 15 partially duplicates phase-specific validation criteria** — Kept because in-context criteria in each phase section is useful for sequential execution.
- **JPA L2 cache distributed invalidation issue not elaborated** — The bottleneck table entry is sufficient; detailed explanation is in the source performance plan.
- **Comparison table (Section 18) is meta-content** — Kept intentionally for merge provenance and transparency.
- **Privacy Impact Assessment not elaborated beyond checklist** — Checklist reference is sufficient.
