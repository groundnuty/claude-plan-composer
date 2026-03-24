# Refinement Changelog

## Changes Made

1. **Added registration flow detail** (Section 3.4) — Added explicit 4-step registration flow showing how Account Service creates profile, publishes event, and Trading Service creates AccountBalance. Also documents coexistence-phase handling where monolith orchestrates registration. [Fixes Issue #2, critical-review content_loss]

2. **Added conditional balance update optimization** (Section 4.2) — Added the `UPDATE accounts_financial SET balance = balance - :total WHERE account_id = :accountId AND balance >= :total` pattern that reduces balance debit from 2 DB round-trips to 1. Updated compensation scenarios table accordingly. [Fixes Issue #3, performance shallow_treatment]

3. **Added Independent Modifiability Assessment** (New Section 19) — Added table assessing independent modification/testing/deployment for each service, with Pact contract testing, versioned event schemas, and feature flags as mitigations for Trading Service's coordination role. Added Pact to technology stack. [Fixes Issue #1, maintainability content_loss]

4. **Added microservices-specific threat mitigations** (Section 23.1) — Added table covering confused deputy attacks, container escape, image supply chain attacks, Kafka interception, and token theft/replay with specific mitigations for each. [Fixes Issue #4, security content_loss]

5. **Added coexistence cost and benchmark caveat risks** (Section 21.1) — Added two rows to risk table: operational cost doubling during strangler fig coexistence period, and caveat about DayTrader being a benchmark not a production system. Enhanced team skill gap description to note "5+ technologies simultaneously." [Fixes Issue #5, critical-review content_loss]

## Section Renumbering

- Former Section 19 (Technology Stack) → Section 20
- Former Section 20 (Risk Assessment) → Section 21
- Former Section 21 (Compliance Checklist) → Section 22
- Former Section 22 (Attack Surface Analysis) → Section 23

## Issues Not Fixed (Acknowledged)

- Issue #6 (portfolio page API composition): Implicit in architecture; not worth adding explicit section for minor clarity gain.
- Issue #7 (minor duplication): Compensation scenarios and risk table overlap is acceptable — different contexts (design vs operational risk).
- Issue #8 (write-affinity clusters): Information present across Sections 2 and 3; formal restructuring not needed.
