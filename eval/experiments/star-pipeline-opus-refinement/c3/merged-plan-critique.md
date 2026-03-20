---
total_issues: 7
by_severity:
  critical: 2
  important: 3
  minor: 2
by_type:
  content_loss: 3
  contradiction: 1
  shallow_treatment: 2
  bloat: 1
by_lens:
  critical-review: 3
  maintainability: 1
  performance: 2
  security: 1
issues_fixed: 5
issues_acknowledged_not_fixed: 2
---

## Issue 1
- **Type**: content_loss
- **Severity**: critical
- **Lens**: performance
- **Original content**: Performance plan §9.2 identifies specific scalability ceilings: "EC2 Spot vCPU quota in us-east-1: Default 1,600 for all Spot instances. Limits concurrency to ~100 r6i.4xlarge instances. Request quota increase via AWS Service Quotas to 3,200+ vCPUs." Also: "Step Functions execution history: 25,000 events per execution" and "AWS Batch max array size: 10,000 per array job".
- **What merged plan has**: No mention of vCPU quota limits or the need to request quota increases. The plan assumes 100 concurrent workers but doesn't mention the default quota that enables/constrains this.
- **Fix**: Add a subsection on AWS service quotas and limits that must be checked/increased before production run.
- **Fixed**: yes

## Issue 2
- **Type**: content_loss
- **Severity**: critical
- **Lens**: critical-review
- **Original content**: Critical-review §6 discusses "Silent data corruption: STAR may produce gene counts from a misaligned sample (e.g., mouse contamination that maps at 20% to human genome). A 30% mapping rate threshold may be too generous. Also check '% of reads mapped to multiple loci' and '% of reads unmapped: too many mismatches' metrics."
- **What merged plan has**: The QC table includes multi-locus and mismatch metrics, but the Stage 2 script only extracts MAPPING_RATE, TOTAL_READS, and MULTI_MAP. It does not extract or check the "too many mismatches" metric, and does not apply the MIN_READ_COUNT threshold in the quality gate logic within the script.
- **Fix**: Add extraction of mismatch metric and total read count check to the Stage 2 quality gate script.
- **Fixed**: yes

## Issue 3
- **Type**: shallow_treatment
- **Severity**: important
- **Lens**: performance
- **Original content**: Performance plan §9.3 provides detailed resource utilization analysis: "STAR: expect ~85-95% CPU utilization during alignment. Genome loading phase (first ~30s) is single-threaded." and "Memory utilization: Stage 2 STAR genome index occupies ~32 GB. With sorting and counting, peak is ~60-80 GB. On 128 GB instance, ~50-60% utilized."
- **What merged plan has**: States 128 GB with "headroom" but doesn't characterize expected utilization or explain why 50% memory utilization is acceptable (safety margin against OOM, which is the most expensive failure mode).
- **Fix**: Add a brief note on expected utilization and why the headroom is intentional.
- **Fixed**: yes

## Issue 4
- **Type**: content_loss
- **Severity**: important
- **Lens**: security
- **Original content**: Security plan §9.2.7 discusses compute runtime security: "Run containers in non-privileged mode (no --privileged flag). Set readonlyRootFilesystem: true where possible. Drop all unnecessary Linux capabilities." Also mentions GuardDuty.
- **What merged plan has**: Mentions non-root USER in Dockerfiles but doesn't address Batch job definition container security settings (privileged mode, capabilities, readonlyRootFilesystem).
- **Fix**: Add container security settings to the Batch job definition configuration.
- **Fixed**: yes

## Issue 5
- **Type**: contradiction
- **Severity**: important
- **Lens**: maintainability
- **Original content**: The merged plan says Stage 2 uses `--runThreadN 12` but the compute environment table says r6i.4xlarge has 16 vCPUs and configuration section has `STAR_THREADS=12`. The maintainability plan uses `--runThreadN 4` on r6i.xlarge (4 vCPU). The performance plan uses `--runThreadN 16` on r6i.4xlarge (16 vCPU).
- **What merged plan has**: Uses 12 threads on 16-vCPU instance. This is actually reasonable (leaving headroom for S3 downloads and OS), but should explicitly justify why 12 not 16.
- **Fix**: Add brief rationale for 12 threads on 16-vCPU instance.
- **Fixed**: yes

## Issue 6
- **Type**: bloat
- **Severity**: minor
- **Lens**: critical-review
- **Original content**: N/A
- **What merged plan has**: [Source: X] annotations throughout. While useful for provenance, some are excessive (e.g., on obvious consensus items).
- **Fix**: Not fixing — these annotations serve the merge methodology and help readers trace decisions.
- **Fixed**: no

## Issue 7
- **Type**: shallow_treatment
- **Severity**: minor
- **Lens**: performance
- **Original content**: Performance plan §9.1 discusses "EBS provisioning latency: EC2 EBS volume creation at scale can take 10-30 seconds per volume. At 200 concurrent launches, API rate limits may cause throttling."
- **What merged plan has**: No mention of EBS provisioning latency or Batch warm pool.
- **Fix**: Not fixing — this is a minor operational concern that Batch handles internally. The plan already mentions SPOT_CAPACITY_OPTIMIZED which distributes across AZs.
- **Fixed**: no
