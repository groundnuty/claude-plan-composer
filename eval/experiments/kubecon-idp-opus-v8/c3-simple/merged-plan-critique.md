---
total_issues: 8
by_severity:
  critical: 2
  important: 4
  minor: 2
by_type:
  content_loss: 4
  contradiction: 1
  shallow_treatment: 2
  bloat: 1
by_lens:
  critical-review: 2
  maintainability: 2
  performance: 2
  security: 2
issues_fixed: 6
issues_acknowledged_not_fixed: 2
---

## Issue 1
- **Type**: content_loss
- **Severity**: critical
- **Lens**: security
- **Original content**: Security plan includes detailed Composition snippet showing how encryption is hardcoded: `storageEncrypted: true`, `kmsKeyId: ""` patched per-environment. Also includes the Kyverno `require-encryption-at-rest` policy with full YAML for both RDS and ElastiCache validation rules.
- **What merged plan has**: Section 6.4 lists encryption requirements but the Kyverno `require-encryption-at-rest` policy YAML (the #1 priority policy) is never shown, despite the 3-layer public access prevention getting full YAML. The composition snippet showing hardcoded encryption is also absent.
- **Fix**: Add the `require-encryption-at-rest` Kyverno policy YAML and a Composition encryption snippet to section 6.4.
- **Fixed**: yes

## Issue 2
- **Type**: content_loss
- **Severity**: critical
- **Lens**: performance
- **Original content**: Performance plan includes detailed Crossplane tuning parameters: `--poll-interval` (10 min for READY), non-ready reconciliation (every 15s), `--max-reconcile-rate` (10/s default), circuit breaker burst capacity (100, refill 1/s per XR). Also includes Crossplane resource budget breakdown (idle baseline ~640MB, +100MB per 100→1000 resources).
- **What merged plan has**: Mentions circuit breaker briefly in limitations. The Crossplane-specific performance tuning parameters are absent from the architecture section.
- **Fix**: Add a Crossplane performance tuning subsection to Section 4 with the key parameters.
- **Fixed**: yes

## Issue 3
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: maintainability
- **Original content**: Maintainability plan includes a detailed Python `SIZE_MAP` dictionary showing exact composition function logic for environment-aware sizing, demonstrating how the function code works internally.
- **What merged plan has**: References "Composition Function automatically handles" with a table but no composition function code example.
- **Fix**: Add a composition function code snippet (the Python SIZE_MAP) to section 5.6 showing how environment-aware sizing works internally.
- **Fixed**: yes

## Issue 4
- **Type**: content_loss
- **Severity**: important
- **Lens**: security
- **Original content**: Security plan specifies GuardDuty integration for unauthorized API call detection and AWS Config rules for auto-remediation of public resources as a 4th detection layer. Also mentions separate AWS accounts per environment as "table stakes for SOC2."
- **What merged plan has**: Mentions GuardDuty once in the SOC2 control mapping table but doesn't explain it. AWS Config auto-remediation is mentioned only in pre-migration. Separate AWS accounts mentioned in credential isolation but not called out as a SOC2 requirement.
- **Fix**: Add brief notes about GuardDuty and AWS Config as detection/remediation layers. Note separate accounts as SOC2 requirement.
- **Fixed**: yes

## Issue 5
- **Type**: contradiction
- **Severity**: important
- **Lens**: critical-review
- **Original content**: Critical review recommends "Phase 0 (Weeks 1-8): SOC2 First" with only 5 engineers, while 10 start Phase 1. The merged plan's Phase 0 says "5 engineers dedicated" but the implementation timeline has them doing both gap analysis AND remediation of unencrypted databases in weeks 1-2, which requires maintenance windows on production RDS. This is a lot for 5 engineers also handling the SOC2 documentation.
- **What merged plan has**: Phase 0 weeks 1-2 packs gap analysis + CloudTrail + K8s audit logs + remediate unencrypted DBs + document controls + set up Vanta/Drata, all with 5 engineers in 2 weeks.
- **Fix**: Acknowledge this is ambitious. Note that the 2 security/compliance engineers from the platform team can assist with technical remediation while the dedicated 5 handle documentation and process.
- **Fixed**: yes

## Issue 6
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: maintainability
- **Original content**: Maintainability plan includes a complete testing pipeline section (8.3) showing the full CI/CD flow for platform changes: lint → schema validation → render tests → kyverno tests → unit tests → deploy to dev → create sample claims → wait for ready → verify → tear down → staging → merge. This is the "platform team eats its own dogfood" process.
- **What merged plan has**: Mentions CI pipeline in Phase 1 Week 2 and lists tools in section 3.8 but doesn't describe the full testing pipeline flow.
- **Fix**: Add a brief testing pipeline subsection showing the end-to-end PR validation flow.
- **Fixed**: yes

## Issue 7
- **Type**: bloat
- **Severity**: minor
- **Lens**: all
- **Original content**: N/A
- **What merged plan has**: The Appendix C "Boring Alternative" repeats information already in ADR-001. The comparison table duplicates what's in the ADR.
- **Fix**: Keep it — it's small and provides a useful quick-reference comparison table that complements the ADR's decision framing. The redundancy is minor.
- **Fixed**: no

## Issue 8
- **Type**: content_loss
- **Severity**: minor
- **Lens**: performance
- **Original content**: Performance plan specifies Velero backup cost optimization details: gzip compression (30-50% size reduction), exclude ephemeral resources, S3 lifecycle to GLACIER_IR after 30 days, estimated costs ($5/mo dev, $15/mo staging, $50/mo prod).
- **What merged plan has**: Mentions Velero in sizing table and backup retention appendix but no cost optimization details for Velero itself.
- **Fix**: Not fixing — the Velero cost detail is minor ($70/mo total already in cost table) and would add length without proportionate value.
- **Fixed**: no
