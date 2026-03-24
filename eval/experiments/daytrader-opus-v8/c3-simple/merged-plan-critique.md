---
total_issues: 8
by_severity:
  critical: 1
  important: 4
  minor: 3
by_type:
  content_loss: 4
  contradiction: 0
  shallow_treatment: 3
  bloat: 1
by_lens:
  critical-review: 2
  maintainability: 2
  performance: 2
  security: 2
issues_fixed: 5
issues_acknowledged_not_fixed: 3
---

## Issue 1
- **Type**: content_loss
- **Severity**: critical
- **Lens**: maintainability
- **Original content**: Maintainability plan Section 12 "Independent Modifiability Assessment" — detailed table showing which services can be independently modified, tested, deployed (with ✅/⚠️ ratings), plus mitigation strategies including versioned saga protocols, consumer-driven contract tests (Pact), and feature flags for saga version changes.
- **What merged plan has**: No independent modifiability assessment at all. No mention of Pact contract testing or saga versioning.
- **Fix**: Add a section on independent modifiability assessment with Pact contract testing and saga versioning strategy.
- **Fixed**: yes

## Issue 2
- **Type**: content_loss
- **Severity**: important
- **Lens**: critical-review
- **Original content**: Critical-review Section 3.4 detailed the registration flow as a split transaction: "1. account-service.register() creates AccountProfile + AccountIdentity, generates accountID. 2. Publishes AccountRegistered event. 3. portfolio-service consumes event, creates AccountBalance." The merged plan mentions event-driven sync but doesn't detail the registration flow.
- **What merged plan has**: Brief mention: "The @OneToOne JPA relationship is replaced by event-driven synchronization at registration time" and event contract `accounts.registered`.
- **Fix**: Add explicit registration flow description showing the split transaction sequence.
- **Fixed**: yes

## Issue 3
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: performance
- **Original content**: Performance plan Section 3.2 detailed optimistic locking optimization: "Replace the implicit JPA optimistic lock with explicit `UPDATE accountejb SET balance = balance - ? WHERE accountid = ? AND balance >= ?` (conditional update). This avoids the read-before-write pattern and reduces DB round-trips from 2 to 1."
- **What merged plan has**: Schema shows `version INTEGER NOT NULL DEFAULT 0` for optimistic locking but doesn't describe the conditional update optimization.
- **Fix**: Add the conditional update optimization to the Trading Service transaction design.
- **Fixed**: yes

## Issue 4
- **Type**: content_loss
- **Severity**: important
- **Lens**: security
- **Original content**: Security plan Section 5.2 detailed specific new threats from microservices: confused deputy attacks, container escape, image supply chain attacks, Kafka message interception — each with specific mitigations.
- **What merged plan has**: Section 22 Attack Surface Analysis covers broad categories but misses confused deputy and container escape specifics.
- **Fix**: Add specific microservices threat mitigations to Section 22.
- **Fixed**: yes

## Issue 5
- **Type**: content_loss
- **Severity**: important
- **Lens**: critical-review
- **Original content**: Critical-review discussed what makes migrations fail: "Team skill gap: not 1 new technology — it's 5+ simultaneously", "Scope creep: each addition multiplies risk", "Underestimating the coexistence period: operational cost doubles", "Treating this as a benchmark migration: add 50% time buffer for real systems".
- **What merged plan has**: Risk table mentions team skill gap and scope creep but misses the operational cost doubling during coexistence and the benchmark vs production caveat.
- **Fix**: Add these as risks with explicit mitigations.
- **Fixed**: yes

## Issue 6
- **Type**: shallow_treatment
- **Severity**: minor
- **Lens**: performance
- **Original content**: Performance plan Section 6.2 discussed the portfolio page composition pattern in detail: Gateway calls Trading Service for holdings and Quote Service for prices in parallel, with explicit overhead analysis (~5ms).
- **What merged plan has**: No explicit API composition pattern for portfolio page.
- **Fix**: Minor — the architecture implies this but could be more explicit. Not fixing as the communication patterns table covers it implicitly.
- **Fixed**: no

## Issue 7
- **Type**: bloat
- **Severity**: minor
- **Lens**: N/A
- **Original content**: N/A
- **What merged plan has**: The pre-refinement backup is 1297 lines. Some repetition exists between Section 4.4 compensation scenarios and Section 20.1 risk table (e.g., Kafka failure appears in both).
- **Fix**: Minor duplication, acceptable for different contexts (operational vs architectural). Not fixing.
- **Fixed**: no

## Issue 8
- **Type**: shallow_treatment
- **Severity**: minor
- **Lens**: maintainability
- **Original content**: Maintainability plan detailed the `TradeSLSBBean` data-write affinity analysis showing login/logout → write ACCOUNTEJB (auth only), buy/sell/completeOrder → write ORDEREJB/HOLDINGEJB/ACCOUNTEJB (balance), updateQuotePriceVolume → write QUOTEEJB only. This is the static decomposition methodology.
- **What merged plan has**: Section 2 covers this implicitly but doesn't present the formal write-affinity clusters.
- **Fix**: Minor — the information is present across sections 2 and 3. Not restructuring.
- **Fixed**: no
