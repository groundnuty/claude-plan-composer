# Merged Plan Refinement Changelog

## Fixes Applied (8 of 12 issues)

1. **[Critical] Order Service no-retry config** — Added VirtualService YAML with `retries.attempts: 0` to Section 12.1. Non-idempotent buy/sell writes must never be auto-retried at mesh level. (Source: performance plan Section 8.2)

2. **[Critical] Feature flag state machine + Istio canary YAML** — Added OFF/SHADOW/CANARY/ON state machine and complete VirtualService YAML with weighted routing (10/90 split + canary header override) to Phase 1. (Source: reliability plan Sections 4.1-4.2)

3. **[Important] Unit test example for hexagonal architecture** — Added `OrderDomainServiceTest` code example as Section 16.3, demonstrating that decomposed domain services are testable with simple mocks vs. monolith requiring full EJB container. (Source: maintainability plan Section 6.2)

4. **[Important] Monolith N+1 query context for CQRS** — Added explanation of current `criteriaBuilder` join chain (Holding → Account → Profile) in Section 4.5 to justify why CQRS is needed in the decomposed system. (Source: performance plan Section 6.3)

5. **[Important] KEYGENEJB coexistence bottleneck** — Added KEYGENEJB row to Section 11.5 bottleneck table, noting that concurrent monolith + microservice writes cause contention during coexistence. (Source: performance plan Section 7.3)

6. **[Important] Phase 4 OrderCompleted event source clarification** — Expanded Phase 4 step 4 to explain that during Portfolio extraction, OrderCompleted events come from monolith via Debezium CDC bridge (not from the not-yet-extracted Order Service). Resolves contradiction between event contracts and extraction sequence. (Source: reliability plan Phase 3)

7. **[Important] Sidecar exfiltration attack vector** — Added "Data exfiltration via compromised Envoy sidecar" row to Section 17 attack surface table with mitigation (Istio security updates, sidecar injection policy, read-only sidecar filesystem). (Source: security plan Section 6.1)

8. **[Important] Flyway expand/contract schema migration pattern** — Added 3-step pattern description (Expand → Migrate → Contract) to Section 4.6 for zero-downtime schema changes during monolith-microservice coexistence. (Source: maintainability plan Section 11.2)

## Issues Acknowledged but Not Fixed (4)

9. **[Minor] MirrorMaker failover action** — Section 8.2 APAC mitigation already partially covers this. Adding explicit failover threshold would add marginal value.

10. **[Minor] Confirmed correct** — Order Service circuit breaker configs (consecutive5xxErrors: 2 vs Quote: 3) verified as present and accurate.

11. **[Minor] Current architecture sections kept** — Sections 2.1-2.6 are intentionally detailed for self-contained plan. Engineering team needs this context.

12. **[Minor] Confirmed correct** — Audit events Kafka topic design consistent between Section 8.3 and Section 14.5.
