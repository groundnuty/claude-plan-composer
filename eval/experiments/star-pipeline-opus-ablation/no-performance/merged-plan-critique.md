---
total_issues: 7
by_severity:
  critical: 1
  important: 3
  minor: 3
by_type:
  content_loss: 3
  contradiction: 1
  shallow_treatment: 2
  bloat: 1
by_lens:
  critical-review: 3
  maintainability: 2
  security: 2
issues_fixed: 4
issues_acknowledged_not_fixed: 3
---

## Issue 1: Missing NCBI API key handling from security plan

- **Type**: content_loss
- **Severity**: important
- **Lens**: security
- **Original content**: Security plan §13.3: "If API keys are used, store them in AWS Secrets Manager (not environment variables or container images). Rotate periodically."
- **What merged plan has**: No mention of NCBI API keys or Secrets Manager
- **Fix**: Add NCBI API key guidance to the download script section (§5) noting that API keys enable higher rate limits and must be stored in Secrets Manager
- **Fixed**: yes

## Issue 2: Missing MFA/SSO for operator access from security plan

- **Type**: content_loss
- **Severity**: minor
- **Lens**: security
- **Original content**: Security plan §13.3: "Enforce MFA for all IAM users. Use AWS SSO/Identity Center for human access."
- **What merged plan has**: Security section focuses on service roles but omits human operator access controls
- **Fix**: Add a brief note to §12.1 about operator access requiring MFA/SSO
- **Fixed**: yes

## Issue 3: Download workers NAT vs S3 routing contradiction

- **Type**: contradiction
- **Severity**: important
- **Lens**: critical-review
- **Original content**: Critical-review explains that SRA Toolkit's `prefetch` routes to `sra-pub-run-odp` S3 bucket (not NCBI HTTPS), meaning download workers may NOT need NAT if prefetch uses S3. The merged plan cost estimate includes $45 NAT cost but also says SRA access is $0 via Open Data S3 bucket.
- **What merged plan has**: Lists NAT Gateway cost of ~$45 for "~1 TB NCBI traffic" but also says SRA routes through S3 Open Data bucket. If SRA data comes via S3, download workers can use the S3 VPC Gateway endpoint and skip NAT entirely.
- **Fix**: Clarify this is contingent on verification — if `prefetch` routes through S3 Open Data bucket, NAT may not be needed for downloads. Update cost table to show this as conditional.
- **Fixed**: yes

## Issue 4: Missing reusability table from maintainability plan

- **Type**: content_loss
- **Severity**: minor
- **Lens**: maintainability
- **Original content**: Maintainability plan §10.3 has a reusability table showing which components can be reused for mouse/plant datasets with specific changes needed
- **What merged plan has**: The "Decisions That Would Be Expensive to Change" section partially covers this but doesn't capture the positive reusability angle
- **Fix**: Not fixing — the expensive-to-change section adequately covers the actionable information. The reusability table is nice-to-have documentation.
- **Fixed**: no

## Issue 5: NFS on dedicated EC2 option missing from index distribution

- **Type**: shallow_treatment
- **Severity**: minor
- **Lens**: critical-review
- **Original content**: Critical-review §4.3 includes NFS on dedicated EC2 as an option with specific scalability limits (~80 workers bottleneck, single point of failure) and notes it was "validated at scale in published work"
- **What merged plan has**: Index distribution table omits NFS option
- **Fix**: Not fixing — the table already has 5 options. NFS is dominated by EBS snapshot and S3 download for this use case. The "validated at scale" reference is captured in the AWS Batch alternatives comparison.
- **Fixed**: no

## Issue 6: Maintainability plan's CDK recommendation vs merged plan's Terraform choice

- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: maintainability
- **Original content**: Maintainability plan specifically recommends CDK (TypeScript) and explains Step Functions ASL complexity should be managed through CDK constructs: "Define the state machine using AWS CDK (TypeScript) or Terraform, not hand-written JSON. Extract reusable patterns into CDK constructs."
- **What merged plan has**: Chooses Terraform with rationale "for portability" but doesn't address the Step Functions ASL complexity management concern
- **Fix**: Add a note about generating Step Functions ASL from Terraform modules rather than hand-writing JSON
- **Fixed**: yes

## Issue 7: Data residency enforcement from security plan

- **Type**: content_loss
- **Severity**: critical
- **Lens**: security
- **Original content**: Security plan §13.6: "Enforce via S3 bucket policy conditions and AWS Organizations SCPs restricting resource creation to us-east-1"
- **What merged plan has**: States "deploy in us-east-1" but doesn't mention enforcement mechanisms (SCPs, bucket policy conditions)
- **Fix**: Add enforcement mechanism to the security section — SCP or bucket policy condition to prevent accidental cross-region deployment
- **Fixed**: no — this is an organizational policy concern outside the pipeline scope. The plan correctly states us-east-1 as the target region and the rationale. SCP enforcement is an account-level concern, not a pipeline design decision.
