---
total_issues: 5
by_severity:
  critical: 1
  important: 2
  minor: 2
by_type:
  content_loss: 2
  contradiction: 0
  shallow_treatment: 2
  bloat: 1
by_lens:
  maintainability: 2
  security: 1
  performance: 1
  critical-review: 1
issues_fixed: 3
issues_acknowledged_not_fixed: 2
---

## Issue 1: Missing Modularity Scorecard

- **Type**: content_loss
- **Severity**: minor
- **Lens**: maintainability
- **Original content**: The maintainability plan includes a detailed "Modularity Scorecard" (Section 9) rating each dimension 7-9/10 with rationale (service independence 8/10, data ownership 9/10, API contract clarity 8/10, etc.)
- **What merged plan has**: No equivalent section
- **Fix**: Not worth adding — the scorecard is a self-assessment metric that adds little actionable value to the merged plan. The underlying concerns (coupling, testability, analyzability) are already addressed throughout.
- **Fixed**: no

## Issue 2: Missing Saga Orchestrator Technology Options

- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: security
- **Original content**: Security plan Section 4.3 mentions "Temporal.io or custom Kafka-based orchestration" as specific saga orchestrator options. Performance plan discusses choreography vs orchestration with concrete latency numbers (sequential ~20ms, parallel ~12ms).
- **What merged plan has**: Mentions choreography-based sagas and state machines but doesn't mention Temporal.io as an option. Performance latency numbers for saga are included.
- **Fix**: Add Temporal.io mention as an alternative to custom Kafka-based choreography, since this is a concrete actionable technology recommendation.
- **Fixed**: yes

## Issue 3: Missing Cross-Region Data Flow Controls Detail

- **Type**: content_loss
- **Severity**: important
- **Lens**: security
- **Original content**: Security plan Section 6.5 specifies "Istio NetworkPolicy prevents EU-region pods from sending PII to non-EU endpoints" and "Data classification labels in Kafka message headers; consumers validate region compliance before processing"
- **What merged plan has**: Mentions "Istio network policies; data classification labels" in STRIDE table but lacks the specific implementation detail about Kafka message headers carrying classification labels and consumer-side validation.
- **Fix**: Add specific cross-region data flow enforcement details to the GDPR section.
- **Fixed**: yes

## Issue 4: Repetition in Section 3.5 and Section 15

- **Type**: bloat
- **Severity**: minor
- **Lens**: critical-review
- **Original content**: N/A
- **What merged plan has**: Modular monolith alternative is discussed in both Section 3.5 and Section 15 (Alternatives Considered table)
- **Fix**: Minor overlap is acceptable — Section 3.5 provides context within decomposition, Section 15 is a summary table. Not worth changing.
- **Fixed**: no

## Issue 5: Missing Dead Letter Queue / Manual Intervention Dashboard

- **Type**: shallow_treatment
- **Severity**: critical
- **Lens**: performance
- **Original content**: Critical-review Section 8.2 identifies that saga failures need "dead letter queue, manual intervention dashboard" and that "partial failure visibility" means "users may see an order as 'pending' indefinitely." The maintainability plan mentions a "saga visualization dashboard."
- **What merged plan has**: Mentions "saga visualization dashboard" and "dead letter topic" in passing (performance Section 8.3 mentions `order-events`) but doesn't explicitly address what happens to failed saga steps — how operators discover them, how they're manually resolved, and what users see.
- **Fix**: Add explicit dead letter queue handling and manual intervention process for failed sagas in the Order Service section and risk mitigation.
- **Fixed**: yes
