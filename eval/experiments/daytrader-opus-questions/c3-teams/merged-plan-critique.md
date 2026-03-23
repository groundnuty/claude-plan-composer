---
total_issues: 12
by_severity:
  critical: 2
  important: 6
  minor: 4
by_type:
  content_loss: 6
  contradiction: 1
  shallow_treatment: 4
  bloat: 1
by_lens:
  reliability: 4
  performance: 3
  security: 3
  maintainability: 2
issues_fixed: 8
issues_acknowledged_not_fixed: 4
---

## Issue 1
- **Type**: content_loss
- **Severity**: critical
- **Lens**: reliability
- **Original content**: The reliability plan (Section 4.3) provides a detailed **Database Dual-Write & Sync Strategy** with three explicit phases: Phase A (shared database), Phase B (CDC with Debezium + reconciliation job every 5 minutes comparing row counts and checksums), Phase C (full ownership, CDC removed). This is a critical migration safety mechanism.
- **What merged plan has**: The merged plan mentions CDC and Debezium in passing (Phase 1 step 2, Section 10.5 mentions Flyway expand/contract) but does NOT describe the three-phase database migration strategy (shared DB → CDC dual-write → full ownership) or the reconciliation job with 5-minute checksums.
- **Fix**: Add a dedicated subsection under Section 10 (Database-per-Service Strategy) describing the three-phase database transition pattern with reconciliation.
- **Fixed**: yes

## Issue 2
- **Type**: content_loss
- **Severity**: critical
- **Lens**: security
- **Original content**: The security plan (Section 5.3) includes **Data Minimization** practices: Order Service anonymizes `ACCOUNT_ACCOUNTID` after settlement (replace with hash), and structured logging uses PII redaction filters with `userID` logged as `uid:***` in production. Section 9.2 provides a detailed **immutable audit log architecture** including hash chain description, signed events, and specific event schema with `jwtFingerprint`.
- **What merged plan has**: The merged plan includes the audit log with hash chain (Section 15) but misses the data minimization practices from Section 5.3 — no mention of anonymizing account IDs after settlement in Order Service, and the PII redaction for structured logging is only mentioned in the risk register (R14) rather than as a concrete implementation requirement.
- **Fix**: Add data minimization subsection under GDPR compliance (Section 11) with specific anonymization rules and logging PII redaction requirements.
- **Fixed**: yes

## Issue 3
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: reliability
- **Original content**: The reliability plan (Section 9) provides a detailed **Settlement Adapter Reliability Design** with an architecture diagram showing Scheduler → Extractor → File Generator + Validator → Transporter → Response Monitor, plus detailed CronJob configuration with `concurrencyPolicy: Forbid`, `startingDeadlineSeconds: 3600`, and a comprehensive audit trail with monthly reconciliation reports comparing COMPLETED vs SETTLED orders.
- **What merged plan has**: Section 14.4 mentions CronJob with the three config params, but loses the architecture diagram and the audit trail with monthly reconciliation report (comparing orders marked COMPLETED vs SETTLED).
- **Fix**: Add the settlement adapter architecture diagram and the audit trail with monthly reconciliation requirement.
- **Fixed**: yes

## Issue 4
- **Type**: content_loss
- **Severity**: important
- **Lens**: performance
- **Original content**: The performance plan (Section 4.1) includes specific detail that **Order Service should NOT have automatic retries** for buy/sell operations (non-idempotent writes) with `retries.attempts: 0`, while Quote Service gets 2 retries with 200ms perTryTimeout. This is a critical safety distinction.
- **What merged plan has**: Section 12.3 shows the Resilience4j retry config with `maxAttempts: 2` for quoteService and `maxAttempts: 3` for accountService, but does NOT explicitly state that Order Service write endpoints (buy/sell) should have zero Istio-level retries. The Istio VirtualService for Order Service with `attempts: 0` is missing.
- **Fix**: Add explicit note in the resilience section that buy/sell endpoints must NOT be retried at the Istio level (non-idempotent writes).
- **Fixed**: yes

## Issue 5
- **Type**: content_loss
- **Severity**: important
- **Lens**: performance
- **Original content**: The performance plan (Section 6.3) describes the **CQRS Portfolio Read Model** implementation in detail: Kafka Streams KTable-KTable foreign-key join on `symbol`, materialized to Redis hash `portfolio:{userID}` → `{holdingID: {symbol, quantity, purchasePrice, currentPrice, gain}}`. It also mentions this eliminates the N+1 query pattern.
- **What merged plan has**: Section 10.3 covers this topic and includes the Redis hash structure, but does not mention the specific **N+1 query pattern** being eliminated (which is important context for why CQRS is needed).
- **Fix**: Minor addition — already mostly covered. Add brief mention of N+1 query elimination.
- **Fixed**: yes

## Issue 6
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: reliability
- **Original content**: The reliability plan (Section 11) provides detailed **GDPR Compliance — Reliability of Data Erasure** including: Kafka retention for erasure events at 30 days, the specific flow of each service confirming erasure, and the Account Service waiting with a 72-hour timeout with escalation to DPO on timeout.
- **What merged plan has**: Section 11.2 covers the erasure flow and mentions the 72-hour timeout, but does NOT specify the Kafka retention period for erasure events (30 days) which is critical for ensuring erasure completes even if a service is down for extended period.
- **Fix**: Add Kafka retention for erasure events topic specification.
- **Fixed**: yes

## Issue 7
- **Type**: contradiction
- **Severity**: important
- **Lens**: reliability + performance
- **Original content**: The reliability plan sequences extraction as: Quote (Phase 1) → Account (Phase 2) → Portfolio (Phase 3) → Order (Phase 4), with a total of 44 weeks. The performance plan sequences: Quote (Phase 1) → Market Streaming (Phase 2) → Account (Phase 3) → Order (Phase 4) → Portfolio (Phase 5), with 26 weeks. The maintainability plan sequences: Quote → Account → Order → Portfolio with 36 weeks.
- **What merged plan has**: The merged plan sequences: Phase 0 Foundation → Phase 1 Quote → Phase 2 Market Streaming → Phase 3 Account → Phase 4 Portfolio → Phase 5 Order → Phase 6 Hardening → Phase 7 Decommission. This puts **Portfolio BEFORE Order**, which contradicts the maintainability plan's rationale that Order should come before Portfolio (since Portfolio depends on `OrderCompleted` events). However, the reliability plan does put Portfolio before Order because Portfolio has lower coupling risk.
- **Fix**: The current sequencing (Portfolio before Order) is actually defensible per the reliability plan's rationale that both Account and Quote must be stable first for Portfolio, and Order is highest-risk. However, clarify the rationale explicitly noting that during Phase 4 (Portfolio extraction), the monolith's Order Service still produces OrderCompleted events that Portfolio Service can consume. No code change needed but add a clarifying note.
- **Fixed**: yes

## Issue 8
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: security
- **Original content**: The security plan (Section 6.1) provides a detailed **attack surface analysis table** comparing monolith vs. microservice exposure across 8 attack vectors including DNS poisoning and data exfiltration via sidecar. The security plan also includes specific mitigation for DNS poisoning (CoreDNS security) and sidecar compromise (Istio security updates, read-only sidecar filesystem).
- **What merged plan has**: Section 16 covers 6 of the 8 attack vectors but omits DNS poisoning and data exfiltration via sidecar.
- **Fix**: Add the two missing attack vectors.
- **Fixed**: yes

## Issue 9
- **Type**: content_loss
- **Severity**: minor
- **Lens**: maintainability
- **Original content**: The maintainability plan (Section 11.1) includes a risk about **`TradeConfig` global state** causing test flakiness with specific mitigation (replace with Spring Config Server / K8s ConfigMaps in Phase 0). It also includes ArchUnit rules as fitness functions: `noClasses().that().resideInAPackage("..order..").should().dependOnClassesThat().resideInAPackage("..account.domain..")`.
- **What merged plan has**: Risk R9 mentions ArchUnit but doesn't include the specific rule example. `TradeConfig` is mentioned in Section 2.2 anti-patterns but not in the Phase 0 work items.
- **Fix**: Minor — acknowledge but don't fix; the ArchUnit concept is captured, and TradeConfig remediation is implicit in the externalized configuration.
- **Fixed**: no

## Issue 10
- **Type**: bloat
- **Severity**: minor
- **Lens**: maintainability
- **Original content**: N/A
- **What merged plan has**: Section 24 (Comparison Table) is useful for the debate record but adds ~20 lines that duplicate information already present in the plan. Could be trimmed.
- **Fix**: Keep as-is — the comparison table serves the merge methodology documentation purpose.
- **Fixed**: no

## Issue 11
- **Type**: shallow_treatment
- **Severity**: minor
- **Lens**: performance
- **Original content**: The performance plan provides specific Istio VirtualService configuration for both Quote Service (timeout: 500ms, 2 retries) and Order Service (timeout: 5s, 0 retries). It also specifies `LEAST_REQUEST` load balancer strategy for latency-sensitive services.
- **What merged plan has**: Section 12.3 shows the Istio DestinationRule with `LEAST_REQUEST` (good), but doesn't include the per-service VirtualService timeout/retry configs in a structured way.
- **Fix**: Already addressed by Issue 4 fix. Acknowledge the remaining gap is minor.
- **Fixed**: no

## Issue 12
- **Type**: content_loss
- **Severity**: minor
- **Lens**: maintainability
- **Original content**: The maintainability plan (Section 9.2) includes a **File Format Mapping** code example showing `SettlementFileWriter.java` with the `String.format` call mapping OrderCompletedEvent fields to fixed-width COBOL record format with specific field positions.
- **What merged plan has**: Section 14.1 describes the settlement adapter design but doesn't include the concrete Java code for file format mapping.
- **Fix**: Minor — the concept is captured. The specific Java code is an implementation detail that doesn't need to be in the merged plan.
- **Fixed**: no
