---
total_issues: 5
by_severity:
  critical: 0
  important: 3
  minor: 2
by_type:
  content_loss: 2
  contradiction: 1
  shallow_treatment: 1
  bloat: 1
by_lens:
  maintainability: 1
  performance: 2
  security: 2
issues_fixed: 3
issues_acknowledged_not_fixed: 2
---

## Issue 1: NAT Gateway cost estimate is confused and potentially wrong

- **Type**: contradiction
- **Severity**: important
- **Lens**: security
- **Original content**: The security plan routes all traffic through private subnets with NAT Gateway. SRA downloads from NCBI go through HTTPS (NAT Gateway), while S3 traffic uses VPC endpoint (free).
- **What merged plan has**: NAT Gateway cost listed as "~$35 (data processing fee for ~17 TB at $0.045/GB, but most SRA traffic via S3 endpoint is free; estimate for NCBI HTTPS traffic)" — this is contradictory. If NCBI downloads go through NAT Gateway, that's 17 TB × $0.045/GB = $765, not $35. The $35 only applies if most data comes from S3-hosted SRA mirror.
- **Fix**: Clarify: if using `prefetch` from NCBI HTTPS endpoint, NAT Gateway data processing cost is ~$765 for 17 TB. If using AWS Open Data SRA mirror (`s3://sra-pub-run-odp/`), NAT Gateway cost is near-zero. The plan should recommend the S3 mirror as the primary download source and note this cost implication explicitly.
- **Fixed**: yes

## Issue 2: Performance plan's STAR memory analysis detail lost

- **Type**: content_loss
- **Severity**: important
- **Lens**: performance
- **Original content**: Performance plan §3.2 had detailed STAR memory analysis: "Each STAR worker must have ≥32 GB available RAM *before* alignment begins. The index load takes 3–8 minutes from EBS, during which the worker is essentially idle but consuming memory." Also: "Scaling ceiling: At 100 concurrent STAR workers × 256 GB each = 25.6 TB of aggregate RAM. This is feasible on AWS but represents ~$400/hour at On-Demand r6i.8xlarge pricing."
- **What merged plan has**: Brief mention in §4.2 and §11.2 but lacks the concrete aggregate RAM cost-per-hour figure that makes the scaling implications tangible.
- **Fix**: Add aggregate cost-per-hour figure to §11.2 bottleneck discussion.
- **Fixed**: yes

## Issue 3: Security plan's `--soloType` correction not included

- **Type**: content_loss
- **Severity**: minor
- **Lens**: security
- **Original content**: Security plan explicitly noted: "The existing `star.slurm` uses `--soloType CB_UMI_Simple` which is for single-cell RNA-seq. For this bulk RNA-seq atlas, we use standard paired-end alignment with `--quantMode GeneCounts` instead, which is the correct mode."
- **What merged plan has**: No mention of why the original SLURM script's approach was wrong. The Appendix says "not elevated" but this is actually useful context for anyone comparing against the original HPC scripts.
- **Fix**: Add a brief note in §4.4 or §10.2 explaining the departure from the original SLURM script's single-cell mode.
- **Fixed**: yes

## Issue 4: Security plan's operational runbook common issues table

- **Type**: shallow_treatment
- **Severity**: minor
- **Lens**: security
- **Original content**: Security plan §14.2 had a concise operational runbook with common issues table (NCBI rate limiting, Spot capacity, STAR OOM, tissue threshold, corrupt FASTQ) with detection and resolution columns.
- **What merged plan has**: This information is distributed across §8 error handling tables, which is more thorough. The operational runbook format is arguably more practical for operators but the content is covered.
- **Fix**: Not needed — content is covered in §8, just in a different format. Acknowledge.
- **Fixed**: no

## Issue 5: Appendix A comparison analysis adds bulk without operational value

- **Type**: bloat
- **Severity**: important
- **Lens**: maintainability, performance, security
- **Original content**: N/A — this is new content in the merged plan.
- **What merged plan has**: ~120 lines of comparison analysis in Appendix A that explains the merge methodology. Useful for the merge evaluator but adds no operational value for someone executing the plan.
- **Fix**: Keep as-is. The appendix is correctly placed at the end and labeled as comparison analysis. It doesn't interfere with the operational plan. Acknowledge but don't remove.
- **Fixed**: no
