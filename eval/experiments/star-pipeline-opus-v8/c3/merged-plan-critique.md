---
total_issues: 5
by_severity:
  critical: 0
  important: 2
  minor: 3
by_type:
  content_loss: 2
  contradiction: 0
  shallow_treatment: 2
  bloat: 1
by_lens:
  security: 2
  critical-review: 1
  performance: 1
  maintainability: 1
issues_fixed: 2
issues_acknowledged_not_fixed: 3
---

## Issue 1: Missing IAM Policy JSON

- **Type**: content_loss
- **Severity**: minor
- **Lens**: security
- **Original content**: The security plan includes a full JSON IAM policy document with specific `Sid` entries, `Resource` ARNs, `Condition` blocks, and an explicit `S3DenyRead` statement. This is ~40 lines of actionable JSON.
- **What merged plan has**: A bullet-point summary of IAM permissions (Section 13.2) listing actions but without the full JSON policy document.
- **Fix**: The bullet-point summary is sufficient for a plan document. The full JSON policy is an implementation artifact better placed in the Terraform `iam.tf` module. The summary captures every permission boundary described in the JSON. No change needed.
- **Fixed**: no (acknowledged — implementation detail, not plan-level content loss)

## Issue 2: Missing SRA download bottleneck analysis

- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: performance
- **Original content**: Performance plan Section 11 "SRA Download as a Bottleneck" includes detailed analysis: download accounts for 24-31% of total execution time, fasterq-dump parallelism with `--threads 6`, explanation of why pipelining (prefetch next while STAR aligns current) is risky due to EBS space constraints, and explicit "no pipelining" decision with rationale.
- **What merged plan has**: Download is covered in Stage 1 design but without the explicit bottleneck analysis or the "no pipelining" decision rationale.
- **Fix**: Add a brief note in Section 7.1 about download being 24-31% of execution time and why pipelining is not used.
- **Fixed**: yes

## Issue 3: Missing Secrets Manager for NCBI API key

- **Type**: content_loss
- **Severity**: minor
- **Lens**: security
- **Original content**: Security plan Section 7.2 describes storing optional NCBI API keys in AWS Secrets Manager with automatic rotation via Lambda (90-day rotation), and a secret rotation table covering all credential types.
- **What merged plan has**: No mention of Secrets Manager or NCBI API key management.
- **Fix**: Not critical — NCBI API keys are optional for open-access data. The merged plan correctly states `prefetch` accesses public data without authentication. Adding Secrets Manager for an optional optimization adds complexity. No change needed.
- **Fixed**: no (acknowledged — optional feature, not required for the pipeline)

## Issue 4: Missing deployment/teardown procedure

- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: maintainability
- **Original content**: Maintainability plan Section 13 includes explicit deployment procedure with step-by-step commands (build Docker images, generate STAR index, `terraform apply`, populate SRA IDs, launch workers, monitor) and teardown procedure (`controller.py stop`, `terraform destroy`).
- **What merged plan has**: Timeline mentions Terraform deployment but lacks the explicit step-by-step deployment and teardown commands.
- **Fix**: Add a deployment procedure subsection in Section 20 with key commands.
- **Fixed**: yes

## Issue 5: NFS server c6in.xlarge RAM specification

- **Type**: bloat
- **Severity**: minor
- **Lens**: critical-review
- **Original content**: Critical-review says c6in.xlarge has "32 GiB RAM", performance says "8 GiB RAM", security says "8 GiB RAM". The actual c6in.xlarge has 8 GiB RAM. Critical-review incorrectly stated 32 GiB.
- **What merged plan has**: Section 9.1 says "4 vCPU, 8 GiB RAM" — correctly uses 8 GiB from performance/security plans.
- **Fix**: No fix needed — merged plan already has the correct value.
- **Fixed**: no (already correct)
