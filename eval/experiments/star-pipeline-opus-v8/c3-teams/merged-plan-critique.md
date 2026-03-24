---
total_issues: 12
by_severity:
  critical: 2
  important: 5
  minor: 5
by_type:
  content_loss: 6
  contradiction: 1
  shallow_treatment: 3
  bloat: 2
by_lens:
  critical-review: 4
  maintainability: 3
  performance: 2
  security: 3
issues_fixed: 7
issues_acknowledged_not_fixed: 5
---

## Issue 1
- **Type**: content_loss
- **Severity**: critical
- **Lens**: critical-review
- **Original content**: Critical-review Section 4.1 includes a detailed memory budget for the BAM SortedByCoordinate case (29.5 + 20.5 + 6 + 3 = 59 GiB worst-case), explicitly showing only ~5 GiB headroom. It also provides specific mitigation strategies: (1) `--limitBAMsortRAM` set to 20 GiB, (2) retry on r7a.4xlarge for the 1% OOM cases, (3) `--outSAMtype BAM Unsorted` as a middle ground.
- **What merged plan has**: The merged plan mentions `--outSAMtype None` memory budget and notes the BAM option can be reconfigured, but omits the `--outSAMtype BAM Unsorted` middle-ground option and doesn't show the full BAM worst-case memory breakdown.
- **Fix**: Add the BAM SortedByCoordinate memory budget table alongside the None budget, and mention `--outSAMtype BAM Unsorted` as a middle-ground option.
- **Fixed**: yes

## Issue 2
- **Type**: content_loss
- **Severity**: critical
- **Lens**: performance
- **Original content**: Performance Section 6 provides a detailed parallelism scaling model across 25/50/100 workers showing how each cost component changes: EBS cost doubles at 25 workers (longer runtime), NFS transfer doubles at 100 workers, with a complete table showing total costs at each scale.
- **What merged plan has**: The merged plan includes a cost sensitivity table (Section 18.6) but only shows one-line totals per scenario, not the full breakdown per component at each scale point.
- **Fix**: Expand the scaling model in Section 18.6 to include the full component breakdown at 25/50/100 workers.
- **Fixed**: yes

## Issue 3
- **Type**: content_loss
- **Severity**: important
- **Lens**: maintainability
- **Original content**: Maintainability Section 7.2 explicitly discusses why FASTQ persistence to S3 is skipped: "~130 TB of FASTQ storage costs ($3,000/month on S3 Standard)" and "the trade-off is that if Stage 2 fails and needs to be retried, Stage 1 must also be rerun for that sample. Since Stage 1 is fast (~5 minutes median) and failures are rare (~1%), this is acceptable." It also proposes an optional debug mode.
- **What merged plan has**: The merged plan mentions no FASTQ persistence but doesn't explicitly quantify the cost trade-off or mention the optional debug flag.
- **Fix**: Add a brief subsection in Data Flow explaining the FASTQ persistence trade-off with the $3,000/month figure and the optional debug flag.
- **Fixed**: yes

## Issue 4
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: maintainability
- **Original content**: Maintainability Section 5.2 provides a detailed STAR version upgrade process with 6 specific steps including: "Regenerate STAR index: STAR index format may change between major versions. Build a new index from the same reference genome and GTF annotation using the new STAR version. Store alongside (not replacing) the existing index." and "Parallel deployment: Run new version alongside old version for a subset of samples."
- **What merged plan has**: The merged plan lists the steps but they are abbreviated. Missing the explicit note about storing new index alongside (not replacing) old, and the parallel deployment detail.
- **Fix**: Expand the STAR upgrade process with the "alongside, not replacing" detail and parallel deployment specifics.
- **Fixed**: yes

## Issue 5
- **Type**: content_loss
- **Severity**: important
- **Lens**: security
- **Original content**: Security Section 7.2 includes specific guidance on SRA Toolkit configuration for secure access: "SRA Toolkit's `prefetch` accesses public SRA data without authentication. No NCBI API tokens are required for open-access data. If NCBI API keys are used (to increase rate limits), store them in AWS Secrets Manager and retrieve them at instance boot via the worker's IAM role."
- **What merged plan has**: The merged plan mentions NCBI API key rotation in the secrets management table but doesn't explain when/why API keys would be used or how to configure SRA Toolkit securely.
- **Fix**: Add a note in Stage 1 about SRA Toolkit credential handling and when API keys are useful.
- **Fixed**: yes

## Issue 6
- **Type**: contradiction
- **Severity**: important
- **Lens**: security
- **Original content**: Security Section 13 estimates compute at ~$281 with Spot at $0.24/hr, while performance Section 15.1 estimates ~$308 at $0.28/hr, and the merged plan uses $0.27/hr for ~$298. The c6in.xlarge NFS server price varies: security says $0.222/hr, performance says $0.36/hr, merged plan says $0.36/hr.
- **What merged plan has**: Uses $0.27/hr Spot and $0.36/hr NFS, which is reasonable, but doesn't acknowledge the price variance or explain which pricing tier was used.
- **Fix**: Add a note that Spot pricing varies and the estimate uses a mid-range assumption. Note the c6in.xlarge on-demand pricing.
- **Fixed**: yes

## Issue 7
- **Type**: content_loss
- **Severity**: important
- **Lens**: critical-review
- **Original content**: Critical-review Section 6.1 includes specific detail about fasterq-dump temporary space: "fasterq-dump requires temporary space roughly equal to the output FASTQ size during sorting. For a 30 GB SRA file producing ~225 GB FASTQ (7.5x), the temp directory needs ~225 GB. The 550 GB EBS volume accommodates this: 30 GB SRA + 225 GB FASTQ + 225 GB temp = 480 GB peak."
- **What merged plan has**: The merged plan discusses EBS sizing but doesn't include the specific fasterq-dump temp space calculation showing the peak EBS usage breakdown.
- **Fix**: Add the fasterq-dump temp space analysis to clarify why the EBS sizes are what they are, especially for the large-file queue.
- **Fixed**: yes

## Issue 8
- **Type**: shallow_treatment
- **Severity**: minor
- **Lens**: critical-review
- **Original content**: Critical-review Section 11 has a detailed analysis of numerical reproducibility: "STAR's alignment algorithm uses integer-based suffix array lookups, not floating-point scoring for the primary alignment. The seed extension phase uses integer scores. GeneCounts reports integer counts, not continuous values." Also discusses Fargate's mixed CPU pool risk.
- **What merged plan has**: The merged plan mentions numerical reproducibility briefly but doesn't include the technical explanation of why STAR GeneCounts are architecturally stable (integer-based suffix arrays).
- **Fix**: Minor — not fixing. The current summary is adequate for an implementation plan.
- **Fixed**: no

## Issue 9
- **Type**: bloat
- **Severity**: minor
- **Lens**: critical-review
- **Original content**: N/A
- **What merged plan has**: Section 20 (Alternative Aligners) includes HISAT2 and Salmon comparison. While from the critical-review plan, this is tangential to an implementation plan focused on STAR.
- **Fix**: Not fixing — the section is brief and provides useful context for why STAR was chosen.
- **Fixed**: no

## Issue 10
- **Type**: shallow_treatment
- **Severity**: minor
- **Lens**: performance
- **Original content**: Performance Section 11 discusses SRA download as a bottleneck with specific data: "The download + conversion phase accounts for 24–31% of total pipeline execution time per sample." Also discusses why pipelining (prefetching next sample during STAR alignment) is avoided: "the EBS space constraint (550 GiB) makes this risky for large files."
- **What merged plan has**: The download bottleneck analysis is not explicitly included. The merged plan focuses on S3 VPC endpoint cost optimization but doesn't discuss the download time bottleneck.
- **Fix**: Minor — not fixing. The S3 VPC endpoint optimization addresses the cost side, and the time analysis doesn't change the architecture.
- **Fixed**: no

## Issue 11
- **Type**: bloat
- **Severity**: minor
- **Lens**: security
- **Original content**: N/A
- **What merged plan has**: The regulatory section (15) covers HIPAA and IRB but is somewhat verbose for what is essentially "public data, no PHI, check with your IRB."
- **Fix**: Not fixing — the section is appropriately brief and the content is valuable for compliance-conscious institutions.
- **Fixed**: no

## Issue 12
- **Type**: content_loss
- **Severity**: minor
- **Lens**: maintainability
- **Original content**: Maintainability Section 3.4 provides specific reasoning for not using Nextflow/Airflow: "The Python controller is ~500 lines of code and is easier to understand, modify, and debug than a DSL-based workflow definition."
- **What merged plan has**: The merged plan mentions the trade-off but doesn't include the "~500 lines" concreteness.
- **Fix**: Minor — not fixing. The current treatment is adequate.
- **Fixed**: no
