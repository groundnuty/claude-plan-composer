# Refinement Changelog

## Changes Applied (8 fixes for critical and important issues)

1. **Added Attack Surface Analysis (Section 9.7)** — Security plan's systematic comparison of 10 attack vectors (monolith vs microservices) with net change assessment was entirely missing. Added comparison table and 5 new threats introduced by microservices with mitigations. [Critical content_loss from security lens]

2. **Expanded Transaction Pattern Justification (Section 5.5)** — Added explicit comparison of 2PC, synchronous orchestration saga, and local-first transaction with specific rejection reasons for each alternative. Critical-review plan's systematic analysis was reduced to a single paragraph. [Critical content_loss from critical-review lens]

3. **Expanded OrdersAlertFilter Explanation (Section 8.5)** — Clarified why the filter is an anti-pattern: it performs both a database read AND write (updating order status) in what should be a read-only filter, on every HTTP request. [Important shallow_treatment from performance lens]

4. **Added Decomposition Methodology (Section 3.2)** — Referenced the 4 complementary analytical methods (static class-dependency, data-write affinity, Mono2Micro runtime traces, JMS topology) that justify service boundaries. Maintainability plan's Section 11 methodology framework was lost. [Important content_loss from maintainability lens]

5. **Added Portfolio Page API Composition (Section 5.8)** — Described how the Gateway assembles the portfolio page by parallel gRPC calls to Trading Service (holdings) and Quote Service (prices), replacing the monolith's single-query JOIN. [Important shallow_treatment from performance lens]

6. **Fixed Saga Terminology (Section 5.5)** — Changed "choreography-based saga" to "local-first transaction with async side effects" throughout. The actual implementation (local ACID + async Kafka events) is simpler than a true distributed saga, and the critical-review plan explicitly noted this distinction. [Important contradiction from critical-review lens]

7. **Added Migration Anti-Patterns (Section 16)** — Added 3 failure modes from critical-review: scope creep, underestimating coexistence cost, and the benchmark-vs-production caveat. These practical warnings were lost in the merge. [Important content_loss from critical-review lens]

8. **Added Rate Limiting (Section 9.3.1)** — Added concrete per-endpoint rate limits (100 trades/min, 1000 reads/min, 10 logins/min) with implementation guidance. Rate limiting was mentioned in the debate but not included in the merged plan. [Important shallow_treatment from security lens]

## Issues Acknowledged but Not Fixed (4 minor)

9. **Settlement adapter K8s deployment mode** — CronJob vs long-running pod is an implementation detail. (minor, maintainability)
10. **gRPC/REST duplication in Section 5** — Intentional: internal gRPC and external REST serve different purposes. (minor, bloat)
11. **TradeAction mode selector** — Implementation detail of the monolith's ACL, superseded by Istio routing. (minor, maintainability)
12. **End-to-end latency budget breakdown** — Acceptance criteria table in Section 14 is sufficient. (minor, bloat)
