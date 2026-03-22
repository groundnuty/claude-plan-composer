---
total_issues: 7
by_severity:
  critical: 1
  important: 3
  minor: 3
by_type:
  content_loss: 3
  contradiction: 0
  shallow_treatment: 2
  bloat: 2
by_lens:
  critical-review: 2
  maintainability: 2
  performance: 1
  security: 2
issues_fixed: 4
issues_acknowledged_not_fixed: 3
---

## Issue 1
- **Type**: content_loss
- **Severity**: critical
- **Lens**: security
- **Original content**: Security plan §9 has a Phase 7 "Hardening & Optimization" (Weeks 45-48) for chaos engineering, performance tuning based on production metrics, and final security audit/compliance certification. This is a dedicated hardening phase after monolith decommission.
- **What merged plan has**: Phase 6 ends with monolith decommission and a security gate but no dedicated hardening period.
- **Fix**: Add a Phase 7 hardening period to §9.2 migration phases.
- **Fixed**: yes

## Issue 2
- **Type**: content_loss
- **Severity**: important
- **Lens**: maintainability
- **Original content**: Maintainability plan §7.1 includes `OrdersAlertFilter` migration: "Filter queries orders directly from EJB → Filter calls Order Service API via gateway. Added network hop and latency. Mitigation: WebSocket push for order alerts instead of polling." Also `TradeBuildDB` test data generator: "Directly inserts into all 5 tables → Must call 4 service APIs to create test data. Mitigation: Each service exposes a `/test/seed` endpoint (disabled in production)."
- **What merged plan has**: Mentions `/test/reset` but not `OrdersAlertFilter` or `/test/seed` for data generation.
- **Fix**: Add `OrdersAlertFilter` migration note and test data seeding strategy.
- **Fixed**: yes

## Issue 3
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: performance
- **Original content**: Performance plan §11.1 specifies test environments: "Dev: 1 replica per service, 1K accounts, 100 symbols. Staging: production-like replicas, 100K accounts, 10K symbols. Pre-prod (shadow): full production scale, production data copy (anonymized for GDPR)."
- **What merged plan has**: Has load test scenarios table but missing test environment specifications with data volumes.
- **Fix**: Add test environment tiers to testing section.
- **Fixed**: yes

## Issue 4
- **Type**: content_loss
- **Severity**: important
- **Lens**: security
- **Original content**: Security plan §4.2.3 details erasure verification: "How to prove erasure occurred? Mitigation: GDPR Compliance Ledger records erasure confirmation from each service with timestamp and trace ID. External audit can verify completeness."
- **What merged plan has**: Mentions GDPR Compliance Ledger but doesn't explicitly state the verification proof mechanism for external audits.
- **Fix**: Adequately covered — the merged plan mentions confirmation aggregation and compliance ledger. Minor gap only.
- **Fixed**: no

## Issue 5
- **Type**: bloat
- **Severity**: minor
- **Lens**: critical-review
- **Original content**: N/A
- **What merged plan has**: The flagged security concerns table (§4.8) has 22 entries. Comprehensive but lengthy.
- **Fix**: Keep — it's a reference table, not actionable prose. Phase gates provide the actionable security checkpoints.
- **Fixed**: no

## Issue 6
- **Type**: shallow_treatment
- **Severity**: minor
- **Lens**: maintainability
- **Original content**: Maintainability plan §7.3 suggests: "Consider using Avro for both events and gRPC (via Avro-to-protobuf bridge), OR standardize on one schema format."
- **What merged plan has**: Has gRPC entry in §15 recommending REST first, gRPC for Phase 4+, but missing the schema format standardization advice.
- **Fix**: Minor — deferring gRPC already mitigates this. No fix needed.
- **Fixed**: no

## Issue 7
- **Type**: bloat
- **Severity**: minor
- **Lens**: performance
- **Original content**: N/A
- **What merged plan has**: Data migration described in both §5.5 and §9.4. Slightly duplicated.
- **Fix**: Keep — §5.5 has rationale/detail, §9.4 is a concise per-phase checklist. They serve different reading purposes.
- **Fixed**: no
