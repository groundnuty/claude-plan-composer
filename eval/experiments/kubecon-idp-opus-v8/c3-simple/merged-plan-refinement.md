# Refinement Changelog

## Issues Fixed (6 of 8)

1. **[Critical] Added `require-encryption-at-rest` Kyverno policy YAML and Composition encryption snippet** (Section 6.4) — The #1 priority SOC2 policy was described but never shown in YAML. Added full policy with RDS and ElastiCache validation rules, plus the Composition snippet showing hardcoded `storageEncrypted: true` with per-env KMS key patching. [Source: security]

2. **[Critical] Added Crossplane performance tuning subsection** (new Section 4.2) — Key reconciliation parameters (`--poll-interval`, `--max-reconcile-rate`, circuit breaker burst/refill) and memory scaling characteristics were missing. Added table with defaults, recommended values, and rationale. [Source: performance]

3. **[Important] Added composition function code example** (Section 5.6) — The Python `SIZE_MAP` dictionary and `SECURITY_DEFAULTS` from the maintainability plan demonstrate how environment-aware sizing and security injection work inside the function. Shows the shared library pattern that enables 4-8 hour new resource type additions. [Source: maintainability]

4. **[Important] Added GuardDuty, AWS Config, and separate accounts notes** — GuardDuty added to CC7.1 monitoring row in SOC2 control mapping table and to critical alerts (Section 9.3). AWS Config auto-remediation added as Layer 4 in public access prevention (Section 6.3). Separate AWS accounts explicitly called out as "table stakes for SOC2" in Section 4.5. [Source: security]

5. **[Important] Added note about Phase 0 staffing being ambitious** (Section 10) — Acknowledged that weeks 1-2 of Phase 0 pack a lot for 5 engineers and noted that security/compliance engineers from the platform team assist with technical remediation. [Source: critical-review]

6. **[Important] Added platform change testing pipeline** (new Section 9.4) — Full CI/CD flow from PR to production showing lint → validate → render → test → dev deploy → staging → merge. Captures the "eat your own dogfood" principle. [Source: maintainability]

## Issues Acknowledged But Not Fixed (2 of 8)

7. **[Minor] Appendix C duplicates ADR-001** — Kept intentionally as a quick-reference comparison table that complements the ADR's decision framing. Minimal redundancy.

8. **[Minor] Velero backup cost optimization details omitted** — The $70/mo total is already in the cost table; detailed compression ratios and per-environment breakdown would add length without proportionate value.
