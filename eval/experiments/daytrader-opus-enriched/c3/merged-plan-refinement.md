# Refinement Changelog

## Changes Applied

1. **Added Istio RequestAuthentication + ingress AuthorizationPolicy YAML** (Section 14.1) — Restored concrete JWT validation configuration from security plan that was reduced to a bullet point. Now includes full `RequestAuthentication` with Keycloak issuer/JWKS and `AuthorizationPolicy` requiring trader/admin roles.

2. **Added 5-phase database migration strategy** (Section 5.7) — Restored maintainability plan's systematic database-first approach: schema views → CDC setup → replicate → dual-write → cut over. Also restructured Phase 1 in Section 15 to reference this strategy explicitly.

3. **Added alternative approaches to RISK-001 and RISK-002** (Section 3) — Restored critical-review's Hazelcast/Infinispan distributed cache alternative for RISK-001 and shared-database-with-schema-isolation alternative for RISK-002.

4. **Added REQUIRES_NEW transaction semantics explanation to H3** (Section 4.4) — Restored performance plan's insight about why `@TransactionAttribute(REQUIRES_NEW)` matters: creates independent transaction, row lock persists even if calling transaction rolls back, and couples lock duration to JMS publish.

5. **Added startup probe to health check YAML** (Section 14.1) — Restored maintainability plan's `startupProbe` configuration with service-specific grace periods (30s/45s/60s).
