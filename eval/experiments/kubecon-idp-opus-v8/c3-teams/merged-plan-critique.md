---
total_issues: 14
by_severity:
  critical: 3
  important: 6
  minor: 5
by_type:
  content_loss: 7
  contradiction: 1
  shallow_treatment: 4
  bloat: 2
by_lens:
  security: 5
  critical-review: 3
  maintainability: 4
  performance: 2
issues_fixed: 9
issues_acknowledged_not_fixed: 5
---

## Issue 1
- **Type**: content_loss
- **Severity**: critical
- **Lens**: security
- **Original content**: The security plan (Section 4.3) includes a detailed 4-step walkthrough of "What happens when a developer accidentally requests a public-facing database?" showing defense-in-depth: (1) XRD has no `public` field, (2) Kyverno rejects manual MR creation, (3) SCP blocks console bypass, (4) AWS Config auto-remediates. Also mentions AWS Config rules for auto-remediation and GuardDuty integration.
- **What merged plan has**: The 3-layer prevention is described but the concrete "what happens" walkthrough is missing. AWS Config auto-remediation is entirely absent.
- **Fix**: Add the 4-step walkthrough to Section 4.3 and add AWS Config as Layer 4 (detective control).
- **Fixed**: yes

## Issue 2
- **Type**: content_loss
- **Severity**: critical
- **Lens**: maintainability
- **Original content**: The maintainability plan (Section 7.2) provides a detailed 8-step diagnostic path for when resources fail to provision, including specific kubectl commands at each step, from checking claim status through to checking composition function logs and using the v2.2 pipeline inspector (alpha). This is essential for an autonomous agent executing the plan.
- **What merged plan has**: Section 3.6 lists debugging mitigations (CLI tool, Slack notifications, docs) but does NOT include the actual step-by-step diagnostic procedure.
- **Fix**: Add the full diagnostic path from the maintainability plan as a subsection of the operational model.
- **Fixed**: yes

## Issue 3
- **Type**: content_loss
- **Severity**: critical
- **Lens**: maintainability
- **Original content**: The maintainability plan (Section 6.1) includes a detailed SIZE_MAP in Python showing exact instance class, storage, and multiAZ for every size×environment combination across dev/staging/production. This is the concrete implementation of the Composition Function approach and is needed for the plan to be executable.
- **What merged plan has**: Section 3.2 has the "What Developers Do NOT Write" table with one row per parameter, but only shows Dev/Small, Staging/Medium, and Prod/Large — not the full 3×3 matrix. The actual Composition Function code implementing the mapping is missing.
- **Fix**: Add the full SIZE_MAP implementation reference from the maintainability plan to the Composition Functions section.
- **Fixed**: yes

## Issue 4
- **Type**: content_loss
- **Severity**: important
- **Lens**: security
- **Original content**: The security plan (Section 4.1) includes detailed Composition YAML showing `storageEncrypted: true` and `kmsKeyId` hardcoded in the RDS Composition, plus Kyverno validation policy YAML for `require-encryption-at-rest` covering both RDS and ElastiCache. This is concrete, copy-pasteable implementation.
- **What merged plan has**: Section 4.3 includes the `deny-public-resources` Kyverno policy YAML but the `require-encryption-at-rest` policy YAML is not included. The Composition YAML snippet showing hardcoded encryption is also missing.
- **Fix**: Add the encryption enforcement Kyverno policy YAML and Composition snippet to Section 4.5.
- **Fixed**: yes

## Issue 5
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: performance
- **Original content**: The performance plan (Section 4.1) includes detailed Kyverno policy YAML for `dev-size-limits` and `production-requires-labels`, showing exact enforcement rules with namespace matching and validation patterns.
- **What merged plan has**: Section 6.1 mentions Kyverno enforcement of sizing but doesn't include the actual policy YAML. The plan says "enforced by Kyverno" without showing how.
- **Fix**: Add at least one representative Kyverno sizing enforcement policy YAML to Section 6.1.
- **Fixed**: yes

## Issue 6
- **Type**: content_loss
- **Severity**: important
- **Lens**: security
- **Original content**: The security plan (Section 4.6) includes detailed ProviderConfig YAML for multi-cloud credential management showing `source: InjectedIdentity` for AWS, GCP, and Azure, plus current-state architecture diagram showing pod-to-IAM-role mapping per environment.
- **What merged plan has**: Section 1.5 mentions Pod Identity and lists per-environment IAM roles but doesn't include the ProviderConfig YAML examples.
- **Fix**: Add ProviderConfig YAML example to Section 1.5.
- **Fixed**: no (would add significant length; the description is actionable as-is)

## Issue 7
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: performance
- **Original content**: The performance plan proposes pre-warmed resource pools for dev (maintain 3-5 small RDS instances ready to assign) as a concrete optimization to reduce provisioning latency from 9-16 minutes to near-instant for dev databases.
- **What merged plan has**: Mentioned in Section 2.2 bullet point and Phase 4 task list but no implementation detail — how does pool management work with Crossplane Claims? What's the estimated monthly cost of maintaining idle pools?
- **Fix**: Add implementation sketch for pre-warmed pools including cost estimate.
- **Fixed**: yes

## Issue 8
- **Type**: contradiction
- **Severity**: important
- **Lens**: security + critical-review
- **Original content**: The security plan places Crossplane install in weeks 3-4 and starts migration in weeks 5-6. The critical-review plan places foundation in weeks 1-2 with Crossplane install during that time. The performance plan's migration starts at weeks 5-8.
- **What merged plan has**: Phase 0 (Weeks 1-2) installs Crossplane, but Phase 2 (Weeks 6-8) starts Observe-only import, and Phase 3 (Weeks 9-24) does actual migration. The security plan's pre-migration remediation is correctly placed in weeks 1-2, but the gap between Crossplane install (Week 2) and first import (Week 6) is 4 weeks where Crossplane is installed but not used for migration.
- **Fix**: Clarify that Weeks 3-5 are used for building Compositions (which must exist before migration can begin), making the timeline dependency explicit.
- **Fixed**: yes

## Issue 9
- **Type**: content_loss
- **Severity**: important
- **Lens**: critical-review
- **Original content**: The critical-review plan (Section 4.2) identifies specific data flow failure points in a table: 7 steps where provisioning can fail, with impact and detection time for each. Also identifies that "Steps 4-6 can leave resources in a partially provisioned state" and that debugging requires kubectl describe on XR then each composed MR.
- **What merged plan has**: The risk register (Section 11) covers high-level risks but doesn't include the specific failure point analysis showing WHERE in the provisioning flow things break and detection times.
- **Fix**: Add failure point analysis to the architecture section.
- **Fixed**: no (the diagnostic path addition addresses the operational response; the failure point table would add length without changing actionability)

## Issue 10
- **Type**: shallow_treatment
- **Severity**: minor
- **Lens**: maintainability
- **Original content**: The maintainability plan (Section 8.3) provides a detailed testing pipeline diagram for platform changes: lint → schema validation → render tests → kyverno policy tests → unit tests → deploy to dev → deploy to staging → merge → Argo CD syncs to production.
- **What merged plan has**: Phase 0 mentions "Set up CI pipeline (crossplane render + validate + kyverno test)" as a 2-day task, and Section 3.6 mentions "CI pre-validation." But the full pipeline stages are not spelled out.
- **Fix**: Add testing pipeline stages to the CI section.
- **Fixed**: no (the task description is sufficient for execution; full pipeline is an implementation detail)

## Issue 11
- **Type**: bloat
- **Severity**: minor
- **Lens**: critical-review
- **Original content**: N/A
- **What merged plan has**: Section 13 "The Alternative Not Considered" takes up space but is not actionable for an agent implementing the chosen approach. The comparison table duplicates information already captured in ADR-005.
- **Fix**: Keep as a brief note in ADR section rather than a full section. Not fixing — it provides valuable context for decision-makers and was a key debate outcome.
- **Fixed**: no

## Issue 12
- **Type**: bloat
- **Severity**: minor
- **Lens**: all
- **Original content**: N/A
- **What merged plan has**: `[Source: xxx]` annotations throughout. These are useful for provenance but add visual noise.
- **Fix**: Keep as-is — provenance tracking is required by the merge process. Not a real issue.
- **Fixed**: no (by design)

## Issue 13
- **Type**: shallow_treatment
- **Severity**: minor
- **Lens**: security
- **Original content**: The security plan (Section 4.3) includes XRD OpenAPI schema validation showing exact regex patterns, enum constraints, and maxLength for input validation. This is concrete, implementable YAML.
- **What merged plan has**: Section 4.4 lists "Four-Layer Input Validation" with one-line descriptions but no YAML examples for the XRD schema validation layer.
- **Fix**: Add XRD schema validation example YAML.
- **Fixed**: yes

## Issue 14
- **Type**: content_loss
- **Severity**: minor
- **Lens**: maintainability
- **Original content**: The maintainability plan's resource catalog (Appendix A) includes a `purpose` field on all resource types for audit/documentation purposes, and includes a `NetworkEndpoint` resource type for VPC endpoints.
- **What merged plan has**: Appendix B resource catalog omits the `purpose` field and the `NetworkEndpoint` type.
- **Fix**: Add `purpose` field and `NetworkEndpoint` type to the catalog.
- **Fixed**: yes
