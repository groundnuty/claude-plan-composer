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
  critical-review: 2
  maintainability: 1
  performance: 2
  security: 2
issues_fixed: 4
issues_acknowledged_not_fixed: 3
---

## Issue 1
- **Type**: content_loss
- **Severity**: critical
- **Lens**: security
- **Original content**: Security plan §11.9 includes a threat summary risk matrix with 7 threats rated by likelihood/impact/risk level: "S3 bucket made public accidentally" (High risk), "Compromised container image" (Medium), "IAM role over-permissioned" (Medium), "Spot instance credential theft via SSRF" (Medium), "Corrupted STAR index propagated" (High), "Cost runaway from autoscaling bug" (Medium), "dbGaP controlled-access data accidentally included" (High)
- **What merged plan has**: Individual security controls are present in §12 but no consolidated threat/risk matrix. The risk register (§18) covers some of these but not all (missing: compromised container image, Spot credential theft via SSRF)
- **Fix**: Add "Compromised container image" and "SSRF credential theft" to the risk register with mitigations already documented in §12
- **Fixed**: yes

## Issue 2
- **Type**: content_loss
- **Severity**: important
- **Lens**: performance
- **Original content**: Performance plan §10.5 includes peak load behavior analysis: "50 × r5.4xlarge = 800 vCPU, 6.4 TB RAM, 10 TB EBS", "Cost burn rate: 50 × $0.302/hr = $15.10/hr", "If Spot capacity is insufficient, On-Demand fallback raises burn rate to... $50.40/hr"
- **What merged plan has**: No peak load resource summary or burn rate analysis
- **Fix**: Add a brief peak load summary to §4 (Throughput Model) showing aggregate resource usage and cost burn rate at peak
- **Fixed**: yes

## Issue 3
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: maintainability
- **Original content**: Maintainability plan §3.2 discusses "Optimization: Multi-Sample Batching Per Instance" to amortize index download, and §5.3 discusses "Alternative: Custom AMI with Pre-loaded Index" as a production optimization
- **What merged plan has**: These are listed as excluded in the appendix but the EFS approach chosen may have its own failure modes not addressed (e.g., EFS throughput under 100 concurrent readers all doing initial cold reads)
- **Fix**: Add a note in §7.2 about cold-start behavior when all 100 instances start simultaneously and all read 27GB from EFS at the same time
- **Fixed**: yes

## Issue 4
- **Type**: content_loss
- **Severity**: important
- **Lens**: critical-review
- **Original content**: Critical-review §8.2 discusses strandedness in detail: "Mixing stranded and unstranded samples in the same normalization could introduce systematic bias" with recommendation to "normalize stranded and unstranded samples separately, then combine only if the distributions are compatible (check with PCA)"
- **What merged plan has**: Uses unstranded column for all samples (simpler approach) but doesn't mention the alternative of separate normalization by strandedness as a consideration
- **Fix**: Add a note about the alternative approach in §6.6
- **Fixed**: yes

## Issue 5
- **Type**: contradiction
- **Severity**: minor
- **Lens**: performance
- **Original content**: Performance plan uses c5.xlarge (4 vCPU, 8 GB) for downloads. Merged plan uses c6i.2xlarge (8 vCPU, 16 GB). The Stage 2 script uses THREADS="${5:-8}" but the instance has 8 vCPUs total, meaning STAR will use all available CPUs leaving none for system tasks.
- **What merged plan has**: r6i.2xlarge has 8 vCPUs, STAR script defaults to 8 threads
- **Fix**: Not fixing — STAR typically handles this gracefully and 8 threads on 8 vCPUs is standard practice. The OS scheduler handles system tasks on the same cores during I/O waits.
- **Fixed**: no

## Issue 6
- **Type**: bloat
- **Severity**: minor
- **Lens**: critical-review
- **Original content**: N/A (merged plan issue)
- **What merged plan has**: The Constitutional Review Verification section at the end is somewhat redundant with the Appendix analysis
- **Fix**: Not fixing — this was explicitly requested in the task requirements
- **Fixed**: no

## Issue 7
- **Type**: shallow_treatment
- **Severity**: minor
- **Lens**: security
- **Original content**: Security plan §11.4 discusses network security in detail including "Restrict outbound security group rules to HTTPS (443) only, targeting NCBI/Ensembl CIDRs where feasible"
- **What merged plan has**: Mentions outbound HTTPS only but doesn't mention CIDR restriction
- **Fix**: Not fixing — NCBI/Ensembl CIDRs change frequently and IP-based restrictions are brittle for public APIs. The merged plan's approach (HTTPS-only outbound) is sufficient.
- **Fixed**: no
