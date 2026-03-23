# Merged Plan Refinement Changelog

## Summary
- **Issues found**: 12 (2 critical, 6 important, 4 minor)
- **Issues fixed**: 8
- **Issues acknowledged but not fixed**: 4 (minor or already adequately captured)

## Fixes Applied

1. **[Critical] Added Section 10.6 — Database Transition Strategy**: The reliability plan's three-phase database migration (shared DB → CDC with Debezium + 5-minute reconciliation → full ownership) was missing. Added complete subsection with time-box constraint (4 weeks max for dual-write phase).

2. **[Critical] Added Section 11.4 — Data Minimization**: The security plan's data minimization practices were lost — anonymizing account IDs in Order Service after settlement, and PII redaction in structured logging (`uid:***` in production). Added dedicated subsection.

3. **[Important] Enhanced Section 14 — Settlement Adapter Architecture**: Added the reliability plan's architecture diagram (Scheduler → Extractor → File Generator + Validator → Transporter → Response Monitor) and monthly reconciliation report (COMPLETED vs SETTLED orders).

4. **[Important] Added Order Service No-Retry Policy**: The performance plan explicitly states buy/sell operations must NOT be retried at Istio level (`attempts: 0`). Added VirtualService YAML and safety rule explanation.

5. **[Important] Clarified N+1 Query Pattern in CQRS Section**: Added concrete explanation that the monolith's portfolio view creates 101 queries for 100 holdings due to EAGER fetch, justifying the CQRS approach.

6. **[Important] Added Kafka Retention for Erasure Events**: Specified 30-day retention for `user-erasure-events` topic with `replication.factor: 3` and `min.insync.replicas: 2`, ensuring erasure completes even if a service is down for extended periods.

7. **[Important] Clarified Portfolio-Before-Order Sequencing**: Added note explaining why Portfolio is extracted before Order: lower coupling risk, monolith's existing JMS pipeline produces OrderCompleted events, and JMS-to-Kafka connector bridges the gap.

8. **[Important] Added Missing Attack Vectors**: Added DNS poisoning (CoreDNS hardening) and data exfiltration via sidecar (read-only sidecar filesystem) to the attack surface analysis table.

## Issues Not Fixed (Acknowledged)

9. **[Minor] ArchUnit rule example omitted**: The specific `noClasses()...` ArchUnit rule from maintainability plan is not included verbatim, but the concept is captured in Risk R9. TradeConfig remediation is implicit in externalized config.

10. **[Minor] Comparison table retained**: Section 24 adds ~20 lines of comparison table that could be seen as bloat, but it serves the merge methodology documentation purpose.

11. **[Minor] Per-service Istio VirtualService configs**: Only the Order Service no-retry config was added. Quote Service timeout/retry VirtualService not added as the Resilience4j config already covers this.

12. **[Minor] Settlement file format Java code**: The concrete `SettlementFileWriter.java` code from maintainability plan is an implementation detail, not needed in the architectural plan.
