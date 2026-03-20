# Refinement Changelog

4 issues fixed out of 7 identified in critique. 3 acknowledged but not fixed (out of scope or adequately covered).

## Fixes Applied

1. **§5.3 — Added NCBI API key + Secrets Manager guidance** (Issue 1, important/content_loss): Inserted note after Risk 2 (NCBI rate limiting) explaining that API keys enable higher rate limits and must be stored in AWS Secrets Manager, never in environment variables or container images.

2. **§12.1 — Added MFA/SSO for operator access** (Issue 2, minor/content_loss): Added note requiring MFA for all IAM users and AWS SSO/Identity Center for human operator access to the pipeline account.

3. **§12.2 + §13.3 — Made NAT Gateway cost conditional** (Issue 3, important/contradiction): Changed fixed $45 NAT cost to $0–$45 conditional on Phase 2 verification of whether `prefetch` routes through the S3 Open Data bucket (skipping NAT) or NCBI HTTPS (requiring NAT).

4. **§16.1 — Added Step Functions ASL generation guidance** (Issue 6, important/shallow_treatment): Added note about generating Step Functions ASL from Terraform modules rather than hand-writing JSON, addressing the maintainability plan's concern about ASL complexity.

## Not Fixed (with rationale)

- **Issue 4** (minor): Reusability table from maintainability plan — adequately covered by "Decisions That Would Be Expensive to Change" section.
- **Issue 5** (minor): NFS on dedicated EC2 for index distribution — dominated by existing options; table already has 5 alternatives.
- **Issue 7** (critical): Data residency SCP enforcement — organizational policy concern outside pipeline scope; plan correctly specifies us-east-1 with rationale.
