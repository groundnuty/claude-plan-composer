---
total_issues: 7
by_severity:
  critical: 1
  important: 3
  minor: 3
by_type:
  content_loss: 3
  contradiction: 0
  shallow_treatment: 2
  bloat: 2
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
- **Lens**: performance
- **Original content**: Performance plan specifies separate compute environments for download (c5.xlarge, 4 vCPU, 8 GB) and alignment (r5.4xlarge, 16 vCPU, 128 GB). The combined stage approach means the download stage uses a 64 GB instance when 8 GB would suffice. The performance plan also notes that the STAR index download from S3 is per-job (~60s each), totaling 232 TB of S3 data transfer across 7,250 jobs. While free in-region, the merged plan doesn't note that this means the index is downloaded ~7,250 times, not once per instance.
- **What merged plan has**: Simply says "~60 seconds" overhead per job. Doesn't address the waste of downloading the index per job vs per instance.
- **Fix**: Add a note about index caching: if AWS Batch reuses instances across jobs, the index can be cached in `/scratch/star_index` and reused by subsequent jobs on the same instance. Add a check in orchestrator.sh to skip index download if already present.
- **Fixed**: yes

## Issue 2
- **Type**: content_loss
- **Severity**: important
- **Lens**: security
- **Original content**: Security plan includes 10 specific security findings with severity ratings (Section 12.7), including MFA gate for production runs, DynamoDB LeadingKeys condition for fine-grained access control, and container supply chain risk of downloading STAR from GitHub at build time.
- **What merged plan has**: Some findings are included (supply chain checksums, dbGaP filtering) but the detailed findings table with severity ratings and the MFA gate recommendation are omitted.
- **Fix**: Add a "Security Findings" subsection to Section 11 with the most actionable findings from the security plan.
- **Fixed**: yes

## Issue 3
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: performance
- **Original content**: Performance plan has detailed per-stage timing breakdown showing Stage 1 (download) at 200 concurrency takes ~18 hours and Stage 2 (alignment) at 100 concurrency takes ~36 hours, with overlap reducing total to ~40 hours.
- **What merged plan has**: Just says "~30-40 hours" without explaining how stages overlap in the combined model. Since stages are combined, the concurrency model is different - there's no overlap benefit, just a single pipeline per sample.
- **Fix**: Clarify that with combined stages, wall time = (7,250 samples × 25 min) / 100 workers = ~30 hours, with no stage overlap needed because stages are already combined.
- **Fixed**: yes

## Issue 4
- **Type**: content_loss
- **Severity**: important
- **Lens**: critical-review
- **Original content**: Critical-review plan includes a detailed discussion about species contamination checking via Kraken2/BLAST on 100K reads subsample, taking ~2 min per sample and ~240 CPU-hours total, as a consideration for high contamination rates.
- **What merged plan has**: Only mentions contamination in the context of mapping rate thresholds. The Kraken2 pre-screen option is not mentioned.
- **Fix**: Add a brief note about optional Kraken2 pre-screening in the Quality Filtering section.
- **Fixed**: yes

## Issue 5
- **Type**: bloat
- **Severity**: minor
- **Lens**: maintainability
- **Original content**: N/A
- **What merged plan has**: The Aligner abstraction in Appendix B is a speculative future-proofing pattern that adds complexity for a problem that may never arise. YAGNI.
- **Fix**: Keep as-is — it's in an appendix and clearly labeled as future-proofing, so it doesn't add operational confusion.
- **Fixed**: no (acceptable in appendix)

## Issue 6
- **Type**: shallow_treatment
- **Severity**: minor
- **Lens**: performance
- **Original content**: Performance plan explicitly calls out that with separate stages, FASTQ files are compressed with pigz before S3 upload and decompressed with zcat during STAR alignment (--readFilesCommand zcat). Since merged plan uses combined stages with local FASTQ, the --readFilesCommand is not needed and not used.
- **What merged plan has**: Correctly omits --readFilesCommand zcat since FASTQ is not compressed locally. No issue here actually.
- **Fix**: No fix needed.
- **Fixed**: no (not actually an issue)

## Issue 7
- **Type**: bloat
- **Severity**: minor
- **Lens**: security
- **Original content**: N/A
- **What merged plan has**: The VPC Flow Logs entry in the audit trail table adds cost (~$10-50/day for VPC with 100+ instances) but limited security value for a batch pipeline processing public data with no inbound traffic.
- **Fix**: Keep but note it's optional for cost-conscious deployments. The security value is low for this workload.
- **Fixed**: no (minor, keeping for completeness)
