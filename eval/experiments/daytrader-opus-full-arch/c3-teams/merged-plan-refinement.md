# Merged Plan Refinement Changelog

## Fixes Applied (8 of 12 issues)

1. **Removed duplicate GDPR event** (Issue 1, contradiction): Removed `UserDataDeletionRequested` from event contracts table; kept only `UserErasureRequested` which is the GDPR-aligned name from the security plan.

2. **Added Kafka topic design** (Issue 2, content_loss from performance): Added Section 3.8 with exact topic configurations for `quote-price-changes` (100 partitions, 1h), `order-events` (50 partitions, 7d), `account-events` (20 partitions, 7d), `audit-events` (10 partitions, infinite), `erasure-events` (5 partitions, 30d).

3. **Expanded saga latency breakdown** (Issue 3, shallow_treatment from performance): Replaced summary "~7ms sync, ~50ms async" with per-step latency: Quote gRPC ~2ms, Account gRPC ~2ms, DB persist ~3ms, Kafka publish ~1ms, etc.

4. **Added GDPR data ownership matrix** (Issue 4, content_loss from security): Added Section 8.1.1 with per-field ownership table showing every PII element, owning service, cross-references, and erasure requirements including MiFID II anonymization note.

5. **Added attack surface analysis** (Issue 5, content_loss from security): Added Section 12.3 with monolith vs microservices attack vector comparison table covering network interception, API proliferation, container escape, supply chain, secret sprawl, service impersonation, and sidecar risks.

6. **Added GDPR erasure reliability safeguard** (Issue 7, content_loss from reliability): Added reliability note to Section 8.2 about Kafka 30-day persistence for down services and monthly DPO audit report.

7. **Added reusable feature flag pattern** (Issue 8, content_loss from reliability): Added Feature Flag Pattern subsection before Phase 0 defining four modes (OFF, SHADOW, CANARY, ON) applied to every service extraction.

8. **Added Order Service no-retry policy** (Issue 10, shallow_treatment from performance): Added Order Service VirtualService config with `retries.attempts: 0` and explicit reasoning for non-idempotent buy/sell operations.

## Issues Acknowledged But Not Fixed (4 of 12)

- **Issue 6** (minor, performance): Distributed query impact analysis — key details (denormalize userID, Redis ZSET) captured elsewhere.
- **Issue 9** (minor, bloat): Tournament results summary kept for provenance/traceability.
- **Issue 11** (minor): Phase ordering consistency — plan correctly follows reliability's Portfolio-before-Order sequence.
- **Issue 12** (minor, security): Container hardening specs — operational detail for separate security hardening runbook.
