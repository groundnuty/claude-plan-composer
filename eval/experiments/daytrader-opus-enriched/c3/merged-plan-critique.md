---
total_issues: 7
by_severity:
  critical: 1
  important: 4
  minor: 2
by_type:
  content_loss: 4
  contradiction: 0
  shallow_treatment: 2
  bloat: 1
by_lens:
  security: 2
  maintainability: 2
  performance: 1
  critical-review: 2
issues_fixed: 5
issues_acknowledged_not_fixed: 2
---

## Issue 1

- **Type**: content_loss
- **Severity**: critical
- **Lens**: security
- **Original content**: Security plan Section 3.2 includes Istio `RequestAuthentication` YAML with `jwtRules` (issuer, jwksUri, forwardOriginalToken) and a separate `AuthorizationPolicy` for requiring trader/admin roles. These are concrete, deployable configurations.
- **What merged plan has**: Section 2.3 mentions "Istio `RequestAuthentication` at ingress" in a bullet point (Section 14.5) without the actual YAML configuration. The AuthorizationPolicy example only covers service-to-service (account-service-policy), not the ingress-level JWT enforcement.
- **Fix**: Add the Istio RequestAuthentication and ingress-level AuthorizationPolicy YAML from the security plan to Section 14.1 or 2.3.
- **Fixed**: yes

## Issue 2

- **Type**: content_loss
- **Severity**: important
- **Lens**: maintainability
- **Original content**: Maintainability plan Section 11 includes a detailed 5-phase database migration strategy: (1) create schema views mirroring future boundaries, (2) set up CDC on monolith tables, (3) create service-specific databases with CDC replication, (4) switch reads to new DB (dual-write period), (5) cut over writes and decommission.
- **What merged plan has**: CDC is mentioned in Phase 1 and Phase 2 of the migration sequencing, but the systematic 5-phase database-first approach is lost. The merged plan jumps from "create service with dedicated DB" to "CDC from monolith" without the intermediate steps.
- **Fix**: Add a subsection in Section 5 or a new Section covering the database migration strategy with the phased approach.
- **Fixed**: yes

## Issue 3

- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: critical-review
- **Original content**: Critical-review Section 1.2 provides an "Alternative Approach" for RISK-002: "Use a shared database with schema-level isolation (separate schemas, same instance) during transition. Only split to separate databases when cross-service query patterns are fully understood." Also for RISK-001: "If staying monolithic, use Hazelcast/Infinispan distributed cache."
- **What merged plan has**: Only the primary migration path is given for each risk. The alternative approaches (shared DB with schema isolation, distributed cache as monolith-internal option) are omitted.
- **Fix**: Add "Alternative Approach" notes to RISK-001 and RISK-002.
- **Fixed**: yes

## Issue 4

- **Type**: content_loss
- **Severity**: important
- **Lens**: performance
- **Original content**: Performance plan Section 3.1 includes detailed current-state timing breakdown for H1 buy/sell showing each JPA operation's cost (em.find ~1ms, em.persist ~1ms, em.flush ~2ms, queueOrder ~2ms). The merged plan has this but is missing the performance plan's note about `REQUIRES_NEW` transaction attribute on `updateQuotePriceVolume` and its implications for lock duration.
- **What merged plan has**: H3 section mentions `REQUIRES_NEW` in the hotspot table but doesn't explain why it matters — the `REQUIRES_NEW` creates a separate transaction that holds the row lock independently of the calling transaction, meaning even if the buy/sell transaction rolls back, the quote update persists.
- **Fix**: Add a brief note about `REQUIRES_NEW` semantics in H3.
- **Fixed**: yes

## Issue 5

- **Type**: content_loss
- **Severity**: important
- **Lens**: security
- **Original content**: Security plan Section 4.4 includes detailed `web.xml` analysis explaining the Servlet spec ambiguity: "Per the Servlet spec, when constraints overlap, the most specific URL pattern wins, but since all use `/*`, the effective policy is ambiguous and container-dependent. This is a security smell."
- **What merged plan has**: V8 in the vulnerability table says "8 overlapping security roles, ambiguous `/*` patterns" but doesn't explain the Servlet spec ambiguity mechanism.
- **Fix**: Add clarifying note to V8 description or Section 2.3.
- **Fixed**: no — minor detail, the vulnerability table entry is sufficient for an actionable plan.

## Issue 6

- **Type**: bloat
- **Severity**: minor
- **Lens**: critical-review
- **Original content**: N/A (this is about the merged plan itself)
- **What merged plan has**: Section 10 (TradeDirect Resolution) largely duplicates content from RISK-004 in Section 3. Both describe eliminating TradeDirect, the resetTrade() exception, and replacing TradeAction.
- **Fix**: Consider consolidating, but keeping both is acceptable since they serve different purposes (risk register vs. resolution strategy).
- **Fixed**: no — acceptable duplication for different audiences (risk assessment vs. implementation guidance).

## Issue 7

- **Type**: shallow_treatment
- **Severity**: minor
- **Lens**: maintainability
- **Original content**: Maintainability plan includes startup probe configuration (`startupProbe` with different grace periods per service: 30s for Account/Quote, 45s for Order, 60s for Market Summary).
- **What merged plan has**: Only liveness and readiness probes in YAML. No startup probe.
- **Fix**: Add startup probe to health check YAML.
- **Fixed**: yes
