# Plan

## AWS RNA-seq Transcriptomics Atlas Pipeline — Performance, Scalability, and Capacity Plan

**Date**: 2026-03-18
**Focus**: Time behavior, resource utilization, bottleneck identification, scalability ceilings, and capacity under expected and peak loads

---

## 1. Executive Summary

This plan describes how to run 7,250 RNA-seq samples (~17 TB compressed) through a three-stage pipeline — SRA download/conversion, STAR alignment with gene counting, and DESeq2 normalization — on AWS in the `us-east-1` region, co-located with the NCBI SRA data source. The pipeline targets 20 human tissue types with 100–200 high-quality samples per tissue.

**Critical performance dimensions**:

1. **STAR's 28–32 GB genome index RAM requirement** is the single largest constraint. It forces a minimum instance size of `r5.2xlarge` (64 GB RAM) and makes cold-start latency significant — a freshly provisioned instance takes 8–12 minutes to load the index before it can process its first sample. This must be amortized across many samples per instance.

2. **Data locality**: NCBI SRA is co-hosted on AWS `us-east-1`. Keeping all compute and intermediate storage in `us-east-1` eliminates cross-region egress costs (~$0.09/GB) and avoids the largest network bottleneck. All S3 buckets and compute resources must be in `us-east-1`.

3. **Stage dependency**: Alignment cannot begin until download completes, and DESeq2 normalization cannot begin until all target samples for a tissue are aligned. This creates a sequential dependency chain with a long tail: per-tissue DESeq2 runs are gated on the slowest sample in that tissue cohort.

4. **Throughput ceiling**: With 100 parallel `r5.2xlarge` Spot workers, the full 7,250-sample dataset can complete alignment in roughly **3–5 days wall clock time**, depending on Spot availability and sample size variance.

**Key risk**: Spot instance interruptions at scale. With 100+ Spot workers, the expected interruption frequency (~5–15% of instance-hours) demands a robust checkpointing strategy per sample, or at minimum per-stage idempotency.

---

## 2. Workload Characterization and Baseline

### 2.1 Dataset Profile

| Parameter | Value |
|-----------|-------|
| Total samples | ~7,250 SRA files |
| Total compressed size | ~17 TB |
| Average file size | ~2.3 GB compressed (range: 200 MB – 30 GB) |
| Tissue types | 20 |
| Samples per tissue (target) | 100–200 (up to 400 sampled, filtered to 100–200) |
| Sequencing type | Paired-end, Illumina |

### 2.2 Per-Stage Time Estimates (Single Sample, 8-Core Worker)

These estimates assume a medium-sized sample (~2.5 GB compressed, ~25 million paired-end reads):

| Stage | Tool | Wall Time | CPU Cores Used | Peak RAM | Peak Disk |
|-------|------|-----------|----------------|----------|-----------|
| Download (prefetch) | SRA Toolkit | 15–45 min | 1–2 | 2 GB | 2–3 GB (SRA) |
| FASTQ conversion | fasterq-dump | 5–20 min | 4–8 | 8–12 GB | 10–20 GB (FASTQ) |
| STAR index load | STAR | 8–12 min | 4–8 | 28–32 GB | 0 (index in RAM) |
| STAR alignment | STAR | 20–60 min | 4–8 | 32–40 GB | 4–8 GB (BAM + logs) |
| Stage total | — | **50–135 min** | — | **40 GB peak** | **20–35 GB** |

**Note on STAR index load**: This is paid once per instance, not per sample. If an instance processes 20 samples sequentially, the 10-minute index load is amortized to ~30 seconds per sample — making the choice of samples-per-instance a critical tuning parameter.

**Note on large samples**: Files up to 30 GB compressed may require 4–8× longer alignment times and proportionally more disk space. These outliers can dominate total wall time if not identified early.

### 2.3 Per-Stage Time Estimates (Single Sample, Network I/O)

| Transfer | Size | Bandwidth | Time (1 Gbps) | Time (10 Gbps) |
|----------|------|-----------|---------------|----------------|
| SRA download (us-east-1 to us-east-1) | 2.3 GB | S3 network | ~18 sec | ~2 sec |
| FASTQ expand (SRA → FASTQ) | 2.3 GB → 15 GB | Disk I/O | ~5 min write | ~2 min |
| STAR index from S3 to local | 28 GB | S3 network | ~225 sec | ~23 sec |
| Write results to S3 | ~500 MB | S3 network | ~4 sec | <1 sec |

**Key insight**: SRA data on S3 (`s3://sra-pub-run-odp/`) is accessed at internal S3 speeds from `us-east-1` — effectively free and very fast. The real bottleneck is local disk I/O during fasterq-dump (which creates multi-GB temporary FASTQ files) and the STAR index transfer at job start.

### 2.4 DESeq2 Normalization Profile

DESeq2 runs once per tissue after all samples for that tissue are aligned. It operates on count matrices, not raw reads.

| Parameter | Value |
|-----------|-------|
| Input | N × G count matrix (N samples, G ≈ 60,000 genes) |
| Typical N | 100–400 samples |
| Typical G | ~60,000 (all Ensembl gene IDs) |
| Peak RAM | 4–16 GB (in-memory matrix operations) |
| Wall time | 10–40 minutes per tissue |
| Instance | `r5.large` or `r5.xlarge` (8–32 GB RAM) |
| Parallelism | Up to 20 concurrent runs (one per tissue) |

DESeq2 is CPU-light and memory-moderate. It is not a throughput bottleneck — the full 20-tissue normalization phase completes in under 1 hour with parallel execution.

---

## 3. AWS Architecture and Resource Sizing

### 3.1 Compute Layer: AWS Batch + Spot Instances

**Primary orchestrator**: AWS Batch with Managed Compute Environments backed by EC2 Spot instances.

**Rationale**: AWS Batch handles job queuing, dependency tracking (via job arrays and dependencies), retries on failure, and Spot interruption recovery. It integrates natively with ECR (container images), S3 (input/output), and CloudWatch (logs/metrics).

#### Worker Instance Selection for STAR Alignment

| Instance | vCPU | RAM | Network | Local Storage | On-Demand $/hr | Spot $/hr (est.) |
|----------|------|-----|---------|---------------|----------------|-----------------|
| `r5.2xlarge` | 8 | 64 GB | Up to 10 Gbps | EBS only | $0.504 | ~$0.15–0.25 |
| `r5.4xlarge` | 16 | 128 GB | Up to 10 Gbps | EBS only | $1.008 | ~$0.30–0.50 |
| `r5d.2xlarge` | 8 | 64 GB | Up to 10 Gbps | 1× 300 GB NVMe | $0.576 | ~$0.18–0.30 |
| `r5d.4xlarge` | 16 | 128 GB | Up to 10 Gbps | 2× 300 GB NVMe | $1.152 | ~$0.36–0.60 |
| `m5d.2xlarge` | 8 | 32 GB | Up to 10 Gbps | 1× 300 GB NVMe | $0.452 | ~$0.14–0.22 |

**Recommended primary worker**: `r5d.2xlarge` (Spot)

- 64 GB RAM is sufficient for STAR index (28–32 GB) + working memory headroom
- Local NVMe storage (300 GB) avoids EBS I/O bottleneck for fasterq-dump temporary files
- 8 vCPUs maps well to STAR's `--runThreadN 8` setting
- Spot price ~$0.18–0.30/hr versus On-Demand $0.576/hr → 50–70% cost savings

**Fallback pool**: `r5.2xlarge` with `gp3` EBS volumes (3,000 IOPS, 125 MB/s baseline, up to 16,000 IOPS, 1,000 MB/s at extra cost). Configure IOPS provisioning at 4,000 IOPS minimum to avoid disk bottleneck during fasterq-dump.

**Multi-AZ Spot diversification**: Configure the compute environment with `r5d.2xlarge`, `r5d.4xlarge`, `r5.2xlarge`, `r5.4xlarge` in a single Spot Fleet. AWS will use whichever has capacity, maximizing Spot availability at the expense of slight resource heterogeneity. Configure Spot allocation strategy: `capacityOptimized`.

#### DESeq2 Normalization Workers

DESeq2 runs in R (single-threaded for most operations). Use `r5.xlarge` (4 vCPU, 32 GB RAM, ~$0.25/hr On-Demand or $0.08/hr Spot) — 20 concurrent jobs, one per tissue.

### 3.2 Storage Architecture

**Principle**: Use S3 as the persistent store for all stages. Use local NVMe or high-performance EBS only for working storage during active processing.

```
S3 Bucket Layout (us-east-1):
  s3://transcriptomics-atlas/
    reference/
      star-index/          ← STAR genome index (28 GB, pre-built once)
      genome/              ← GRCh38 FASTA (3 GB)
      annotations/         ← Ensembl GTF (50 MB)
    raw/
      {srr_id}/            ← Downloaded SRA files (temporary staging)
    counts/
      {srr_id}/            ← STAR GeneCounts output (permanent)
      {srr_id}/logs/       ← STAR alignment logs and metrics
    normalized/
      {tissue}/            ← DESeq2 normalized TSV output (permanent)
    pipeline/
      state/               ← DynamoDB-backed job state tracking
      logs/                ← Pipeline-level logs
```

**S3 storage sizing**:
| Category | Size | Notes |
|----------|------|-------|
| STAR index | 28 GB | Stored once, read by every worker |
| GRCh38 reference FASTA | 3 GB | Only needed for index build, keep for reproducibility |
| GTF annotations | 50 MB | Versioned |
| Raw SRA staging | ~17 TB peak | Can be cleared after processing; lifecycle rule to delete after 30 days |
| Expanded FASTQ (transient) | Not persisted to S3 | Lives only on instance NVMe during processing |
| STAR count outputs | ~500 GB total | 7,250 samples × ~50 MB per sample (counts + logs + BAM summary) |
| DESeq2 outputs | ~2 GB | 20 tissues × 100 MB each |
| **Total permanent** | **~530 GB** | (excluding the raw SRA staging which is transient) |
| **Peak (with SRA staging)** | **~17.5 TB** | If all SRA files downloaded before processing begins |

**S3 staging strategy**: Do NOT download all 17 TB at once. Each worker downloads only its assigned SRA file to local disk, processes it, writes counts to S3, then deletes local intermediates. Peak S3 staging occupancy ≈ concurrent workers × average file size = 100 workers × 2.3 GB ≈ 230 GB.

### 3.3 STAR Genome Index Distribution

The STAR index (28–32 GB) is the most critical shared resource. Every alignment worker must load it before processing its first sample.

**Strategy: S3 → Local NVMe with per-instance caching**

1. At container startup, each worker checks if `/mnt/genome/star_index/` exists and is complete (MD5 manifest check)
2. If not present, stream the index from `s3://transcriptomics-atlas/reference/star-index/` using `aws s3 sync` with `--no-sign-request` or IAM role credentials
3. Download takes ~2–5 minutes from S3 at internal network speeds (28 GB at 10 Gbps ≈ 23 seconds; at realistic 2–5 Gbps effective: 45–115 seconds)
4. Verify integrity using pre-computed checksum manifest
5. **Amortize across multiple samples per worker**: Design each worker to process 10–30 samples sequentially, paying the 1–3 minute index download cost only once

**Alternative for very high concurrency**: Store STAR index on an FSx for Lustre filesystem linked to S3. At 100+ concurrent workers all reading the index simultaneously, S3 GET requests fan out naturally. FSx for Lustre adds cost ($0.14/GB-month for scratch) but provides consistent low-latency reads. For 100 workers, S3 direct is sufficient; for 500+ concurrent workers, consider FSx.

**STAR's `--genomeLoad` option**: STAR supports `--genomeLoad LoadAndKeep` mode to share the genome index in shared memory across multiple processes on the same machine. This is only relevant if running multiple STAR processes on a single large instance (not applicable to our per-sample-per-job AWS Batch model). Do not use `LoadAndKeep` in containerized Batch jobs — each container has its own memory space.

### 3.4 Network Architecture

All resources in `us-east-1`. SRA data is accessed via:
- `s3://sra-pub-run-odp/` (NCBI SRA Open Data Program) — no egress cost within us-east-1
- Via `prefetch` which uses HTTPS to `sra-download.ncbi.nlm.nih.gov` OR directly from S3

**Bandwidth sizing for 100 concurrent workers**:
- Peak S3 read bandwidth: 100 workers × 28 GB index = 2.8 TB initial load (staggered over minutes) — S3 handles this without throttling
- Sustained SRA download: 100 workers × 2.3 GB per sample ≈ 230 GB data in flight — easily within S3 capacity
- S3 output writes: 100 workers × 50 MB counts ≈ 5 GB per batch cycle — negligible

**VPC configuration**: Place Batch compute in a private subnet with a NAT Gateway for outbound internet access (needed for NCBI API calls and ENA fallback). Use VPC endpoint for S3 to keep S3 traffic off the NAT Gateway.

---

## 4. Pipeline Orchestration

### 4.1 Overall Architecture

```
Step Functions State Machine (per-tissue or full-atlas)
│
├── Stage 1: Download + Convert (AWS Batch Job Array)
│   - One job per SRA ID
│   - Parallelism: up to 400 concurrent (for initial sampling)
│   - Output: FASTQ on instance NVMe + counts trigger
│
├── Stage 2: STAR Alignment (AWS Batch, chained to Stage 1)
│   - Runs on same instance as Stage 1 (pipeline within single job)
│   - OR: separate job with FASTQ passed via S3 (less efficient)
│   - Output: {srr_id}_ReadsPerGene.out.tab → S3
│
├── Stage 3: Quality Filter (Lambda or Batch, post-alignment)
│   - Parse STAR log: check uniquely mapped reads % ≥ 70%
│   - Mark samples as PASS/FAIL in DynamoDB state table
│   - Trigger DESeq2 only when N_pass ≥ 100 per tissue
│
└── Stage 4: DESeq2 Normalization (AWS Batch, per-tissue)
    - Triggered by Step Functions when tissue has ≥ 100 PASS samples
    - Reads all count files for tissue from S3
    - Outputs normalized TSV to S3
```

**Key design decision**: Combine Stages 1 and 2 into a **single Batch job** that runs on the same instance. This avoids writing FASTQ to S3 (which would add 15 GB per sample in intermediate storage and transfer time). Each job:
1. Downloads SRA file to local NVMe
2. Runs `fasterq-dump` to produce FASTQ on local NVMe
3. Runs STAR alignment (with index pre-loaded on instance startup)
4. Copies `_ReadsPerGene.out.tab` and `Log.final.out` to S3
5. Deletes all local files (SRA, FASTQ, BAM)

### 4.2 Job Scheduling and Dependencies

**AWS Batch Job Array**: Submit all 7,250 (or up to 8,000 with oversampling) samples as a single Job Array. Each array element corresponds to one SRA ID. AWS Batch manages:
- Queue depth and concurrent job limits
- Instance provisioning and placement
- Retry on failure (configure `attempts: 3`)

**Step Functions orchestration**:
```
For each tissue:
  1. Submit Batch Job Array (N=400 samples, all SRA IDs for tissue)
  2. Wait for all jobs to complete (Step Functions .waitForTaskToken)
  3. Run Lambda: count PASS samples, verify ≥ 100
  4. If PASS < 100: alert and mark tissue as INCOMPLETE
  5. Submit DESeq2 Batch job for tissue (depends on step 2 completion)
  6. Wait for DESeq2 completion
  7. Copy output to final S3 path
```

**Cross-tissue parallelism**: All 20 tissues can run their full pipelines concurrently (Step Functions Map state with `MaxConcurrency: 20`). Since samples are independent, tissue-level parallelism is unlimited. The binding constraint is Batch compute capacity.

**Per-sample parallelism**: Target 200–400 concurrent alignment jobs across all tissues simultaneously. This requires the Batch compute environment to scale to 200–400 instances.

### 4.3 Concurrency and Scheduling Limits

| Resource | Limit | Notes |
|----------|-------|-------|
| AWS Batch job queue concurrency | Default 500 per queue | Sufficient for 400 concurrent |
| EC2 Spot instance vCPU quota | Default 32–256 vCPU per region | **Must request increase** to 800+ vCPU for 100 workers × 8 vCPU |
| S3 request rate | 3,500 PUT/s, 5,500 GET/s per prefix | Use per-sample prefix sharding to distribute load |
| DynamoDB writes (state tracking) | 40,000 WCU/s (default) | No issue at 400 concurrent jobs |
| CloudWatch Logs | No hard limit | Batch writes logs here; use log retention policy |

**Action required**: Request EC2 vCPU quota increase for `r5d.2xlarge` and `r5.2xlarge` in `us-east-1` to 1,600 vCPU (200 instances × 8 vCPU) to support 200 concurrent workers with headroom.

---

## 5. Data Flow and Lifecycle Management

### 5.1 Per-Sample Data Flow

```
NCBI SRA S3 (s3://sra-pub-run-odp/)
  │
  │ prefetch (HTTPS or S3 GET, 15–45 min)
  ▼
Local NVMe: {srr_id}.sra (2–30 GB)
  │
  │ fasterq-dump (5–20 min, expands 3–6×)
  ▼
Local NVMe: {srr_id}_1.fastq.gz + {srr_id}_2.fastq.gz (5–100 GB)
  │
  │ STAR alignment (20–60 min, reads from local disk)
  ▼
Local NVMe: {srr_id}_ReadsPerGene.out.tab (50–100 KB)
            {srr_id}_Log.final.out (1 KB)
            {srr_id}_Aligned.out.bam (optional, 1–5 GB)
  │
  │ aws s3 cp (seconds)
  ▼
S3: counts/{srr_id}/ReadsPerGene.out.tab
    counts/{srr_id}/Log.final.out
  │
  │ Cleanup (rm -rf on local NVMe)
  ▼
Local NVMe: empty (ready for next sample)
```

**BAM handling**: BAMs are large (1–5 GB each) and not required for the atlas (counts are sufficient). Do NOT persist BAMs to S3 by default. If needed for debugging, write only to S3 with a 7-day lifecycle policy.

### 5.2 Storage Lifecycle Policies

| S3 Prefix | Lifecycle Rule |
|-----------|----------------|
| `raw/` (staging SRA) | Delete after 7 days |
| `temp/` (any transient uploads) | Delete after 3 days |
| `counts/` | Retain indefinitely (small, 500 GB) |
| `normalized/` | Retain indefinitely (very small, 2 GB) |
| `reference/` | Retain indefinitely (28 GB) |

### 5.3 fasterq-dump Temporary Storage Sizing

`fasterq-dump` writes temporary files while decompressing SRA. These files are placed in a configurable temp directory (`-t` flag) and deleted after FASTQ output is written. For a 2 GB SRA file:
- Temporary files: up to 2× the final FASTQ size = up to 20–30 GB
- Final FASTQ: 10–15 GB (paired-end, uncompressed)

**Total local disk requirement per sample**: 2–30 GB SRA + 10–60 GB FASTQ + 20–60 GB temp = **40–150 GB**.

`r5d.2xlarge` provides 1× 300 GB NVMe — sufficient for average samples but potentially tight for large samples (30 GB SRA = up to 150 GB expanded). Add a check: if `s3 stat {srr_id}` reports > 5 GB compressed, route the job to `r5d.4xlarge` (2× 300 GB NVMe = 600 GB local) via a separate Batch queue with large-sample job definitions.

---

## 6. Error Handling and Resilience

### 6.1 Failure Taxonomy and Response

| Failure Type | Frequency | Response |
|-------------|-----------|----------|
| SRA download timeout/failure | 5–10% | Retry 3× with exponential backoff; try HTTPS fallback |
| Non-human SRA metadata false positive | 2–5% | Detect post-alignment (low mapping rate); mark FAIL |
| STAR alignment failure (corrupt FASTQ) | 1–2% | Mark FAIL, log error, continue |
| Low mapping rate (< 70% uniquely mapped) | 5–15% | Mark FAIL in DynamoDB; count toward rejection budget |
| Spot interruption mid-job | 5–15% per 6-hour window | Re-queue job (Batch handles this with `attempts: 3`) |
| Disk full on instance | < 1% | Pre-check compressed file size; route large files to r5d.4xlarge |
| DESeq2 failure (insufficient samples) | Rare | Check N ≥ 100 PASS before submission; retry with full 400-sample set |
| NCBI SRA rate limiting | Occasional | Use SRA Toolkit's built-in retry; add jitter to concurrent download starts |

### 6.2 Spot Interruption Handling

AWS Batch natively handles Spot interruption: when an instance is reclaimed, running jobs are marked FAILED and re-queued. The retry counter increments. With `attempts: 3`, each sample gets up to 3 Spot instances before being marked permanently failed.

**Checkpoint-within-job**: The download → alignment pipeline is short enough (1–2 hours) that checkpointing within the job is not required. Simply allow the job to restart from scratch. The idempotency requirement: before starting work, check S3 for `counts/{srr_id}/ReadsPerGene.out.tab`. If it exists and is complete, skip the job (job-level deduplication).

**Worker-level amortization**: Run multiple samples per worker to reduce the per-sample Spot interruption risk. If a worker processes 10 samples and is interrupted after 8, only the in-progress sample is lost (re-queued). The 8 completed samples are already committed to S3.

### 6.3 Quality Filtering Logic

After STAR alignment completes, parse `Log.final.out` for:
- **`Uniquely mapped reads %`**: Must be ≥ 70%. Values below this indicate contamination, wrong species, or poor-quality library.
- **`Number of input reads`**: Must be ≥ 5,000,000. Very low read counts (metadata-reported but incorrect) invalidate expression estimates.
- **`% of reads mapped to multiple loci`**: Track but do not filter on (multimappers are common in RNA-seq).

A Lambda function (or Batch post-processing job) reads the STAR log from S3 and writes to DynamoDB:
```
DynamoDB table: transcriptomics_atlas_samples
  srr_id (PK)
  tissue
  uniquely_mapped_pct
  total_reads
  status: PASS | FAIL_MAPPING | FAIL_READS | FAIL_DOWNLOAD | PROCESSING
  spot_interruptions: int
  completed_at: timestamp
```

**Tissue completion gate**: When a tissue reaches `PASS_count ≥ 100`, Step Functions triggers DESeq2. If PASS count is between 100–200 for a tissue after all 400 samples run, proceed with what's available. If PASS count < 100, alert for manual review and potential additional sample sourcing.

### 6.4 Long-Tail Outlier Handling

Large files (15–30 GB compressed SRA) can take 4–8 hours to process, while the median is 1–2 hours. Without outlier management, these samples can:
1. Block tissue completion (all 100 PASS samples may be done, but a large sample is still running)
2. Tie up an expensive instance for an extended period

**Mitigation**:
- Assign large files (> 5 GB compressed) to a separate high-priority Batch queue using `r5d.4xlarge` instances
- Run all samples in parallel (don't wait for them sequentially); DESeq2 just waits for its required count
- Set a per-job timeout of 12 hours; if exceeded, mark as FAIL with reason `TIMEOUT`

---

## 7. Throughput Analysis and Time Estimation

### 7.1 End-to-End Timeline (100 Concurrent Workers)

Assumptions:
- 100 concurrent `r5d.2xlarge` Spot workers
- Average sample processing time: 90 minutes (including download, fasterq-dump, alignment)
- Each worker processes multiple samples sequentially (10–30 per instance lifetime)
- Spot interruption rate: 10% → adds ~10% padding to effective throughput
- Peak concurrency limited by: Batch queue, Spot capacity, quota

**Throughput**: 100 workers × (60 min / 90 min) = 67 samples/hour
**Total samples**: 7,250 (alignment-eligible after filtering overhead, actual submitted ~8,000)
**Estimated wall time**: 8,000 / 67 ≈ **120 hours ≈ 5 days**

With 200 concurrent workers: **2.5 days wall time**
With 400 concurrent workers: **1.25 days wall time** (Spot capacity may become limiting factor)

**DESeq2 phase**: After alignment is complete, DESeq2 runs 20 tissues in parallel, each taking 10–40 minutes. Total DESeq2 time: **< 1 hour**.

### 7.2 Bottleneck Analysis

**Bottleneck 1: STAR Index Load Time**
- 10–12 minutes per instance, paid once per instance lifetime
- With 200 instances and 8,000 samples: ~27 samples per instance × 10-min load / 27 samples = ~22 seconds amortized overhead per sample
- **Not a bottleneck** when samples-per-instance > 10

**Bottleneck 2: fasterq-dump Disk I/O**
- fasterq-dump is heavily I/O bound. Local NVMe on `r5d.2xlarge` (300 GB, ~500 MB/s sequential write) is sufficient.
- EBS `gp3` baseline (125 MB/s) is a bottleneck for fasterq-dump. Provisioning EBS at 500+ MB/s throughput adds cost. **Prefer NVMe instances.**
- For the largest files (30 GB SRA → 200 GB FASTQ), fasterq-dump alone may take 30–60 minutes due to temp file I/O.

**Bottleneck 3: S3 GET Throughput for Index Downloads**
- At job start, all 100–200 workers simultaneously download the 28 GB STAR index from S3
- 200 workers × 28 GB = 5.6 TB burst read from a single S3 prefix
- S3 can sustain 3,500–5,500 requests/second per prefix, but large object GET throughput is effectively unlimited for large objects
- However, per-instance network bandwidth is limited to ~10 Gbps for `r5d.2xlarge`; the 28 GB index downloads in 23–115 seconds per instance
- Stagger worker startup across 5–10 minutes to smooth S3 load. AWS Batch naturally staggers this.

**Bottleneck 4: NCBI SRA Download Bandwidth**
- SRA data on `s3://sra-pub-run-odp/` is in us-east-1; access is fast and free within the region
- `prefetch` can also download via HTTPS from NCBI servers; this is slower and may be rate-limited
- **Configure `prefetch` to use S3 paths** via the SRA Toolkit configuration (`~/.ncbi/user-settings.mkfg` with `PREFETCH_LOCATION=s3.us-east-1`)
- Expected bandwidth per worker: 1–5 Gbps (well within EC2 instance limits)

**Bottleneck 5: DESeq2 Long-Tail Tissue Gate**
- DESeq2 for a tissue cannot start until ≥ 100 PASS samples are available
- The slowest-to-complete tissue determines when the last DESeq2 output is ready
- If one tissue has many large samples, its DESeq2 may start 24–48 hours after the majority
- **Mitigation**: Sort samples by compressed size within each tissue; process smaller samples first to unblock the 100-sample threshold quickly

### 7.3 Scalability Ceilings

| Ceiling | Limit | Notes |
|---------|-------|-------|
| EC2 Spot capacity (r5d.2xlarge, us-east-1) | Variable; plan for 200–300 | Request quota increase; use multi-instance-type pool |
| EC2 vCPU on-demand quota | Default 32–256 | Request 3,200 vCPU for fallback On-Demand surge |
| S3 request rate per prefix | 3,500 PUT/s, 5,500 GET/s | Use per-sample prefixes, not a flat directory |
| AWS Batch job queue depth | 100,000 jobs per queue | Not a constraint for 8,000 jobs |
| DynamoDB state tracking | 40,000 WCU/s (on-demand scaling) | No constraint |
| Network bandwidth from NCBI SRA S3 | Effectively unlimited within region | Not a constraint |
| fasterq-dump concurrency on single instance | 1 per job (single-threaded per sample) | OK; vertical scaling handles this |
| STAR alignment threads | 8 threads per job | Uses all vCPUs on r5d.2xlarge |

**Hard ceiling**: Local disk. `r5d.2xlarge` has 1× 300 GB NVMe. For samples > 5 GB compressed, there is a risk of disk exhaustion. Route large samples (> 5 GB) to `r5d.4xlarge` (600 GB NVMe) automatically.

---

## 8. Cost Estimation

### 8.1 Compute Costs

| Resource | Unit Cost | Usage | Total |
|----------|-----------|-------|-------|
| `r5d.2xlarge` Spot | $0.22/hr (avg) | 8,000 samples × 1.5 hr/sample / 10 samples per instance amortized overhead | ~1,200 instance-hours | **$264** |
| Actually: 8,000 samples × 1.5 hr/sample | | = 12,000 vCPU-hours / 8 vCPU = 1,500 instance-hours | at $0.22/hr = **$330** |
| Spot interruption overhead (10%) | | +150 instance-hours | +$33 |
| DESeq2 workers: `r5.xlarge` Spot | $0.08/hr | 20 tissues × 0.5 hr | +$0.80 |
| **Step Functions executions** | $0.025/1000 states | ~50,000 state transitions | +$1.25 |
| **AWS Batch** | No charge beyond EC2 | — | $0 |
| **Lambda** (quality filtering) | $0.20/million invocations | 8,000 invocations | <$0.01 |
| **Total compute** | | | **~$365** |

### 8.2 Storage Costs (S3)

| S3 Storage | Size | Duration | Cost |
|------------|------|----------|------|
| Permanent outputs (counts + normalized + reference) | 560 GB | Ongoing | $13/month |
| Transient SRA staging | 17 TB peak, rolling 7-day | 5 days pipeline run | ~$20 (transient) |
| S3 GET requests (index downloads, SRA reads) | ~500 million GETs | 5 days | ~$20 |
| S3 PUT requests (counts upload) | ~25 million PUTs | — | ~$12 |
| **Total S3 (one-time run)** | | | **~$65** |

### 8.3 Network Costs

| Transfer | Cost |
|----------|------|
| SRA download (us-east-1 NCBI to us-east-1 EC2) | $0 (same region, S3 VPC endpoint) |
| S3 data transfer within us-east-1 | $0 |
| NAT Gateway data processing (HTTPS NCBI fallback) | ~$0.045/GB × potential few TB → ~$45 worst case |
| **Total network** | **$0–$45** |

### 8.4 Summary and Full-Run Budget

| Category | Cost |
|----------|------|
| Compute (Spot) | $365 |
| S3 Storage (pipeline run) | $65 |
| Network | $20 |
| Monitoring/misc | $10 |
| **TOTAL (one-time pipeline run)** | **~$460** |
| **With On-Demand fallback (20% of compute)** | **+$120** |
| **Total worst case** | **~$580** |

**Monthly ongoing storage** (after pipeline completion): 560 GB × $0.023/GB = **$13/month**.

**Cost sanity check**: $460 / 7,250 samples = **$0.064 per sample** — consistent with typical bioinformatics cloud costs of $0.05–0.20 per RNA-seq sample.

---

## 9. STAR Genome Index Build

Building the STAR genome index is a one-time prerequisite that must complete before any alignment jobs start.

### 9.1 Index Build Requirements

| Parameter | Value |
|-----------|-------|
| Input FASTA | `Homo_sapiens.GRCh38.dna.toplevel.fa` (~3.1 GB) |
| Input GTF | Ensembl release annotations (~50 MB) |
| Command | `STAR --runMode genomeGenerate --genomeDir /star_index --genomeFastaFiles genome.fa --sjdbGTFfile genes.gtf --runThreadN 16 --genomeSAindexNbases 14` |
| RAM required | 32–40 GB |
| Wall time | 2–4 hours (parallelized with --runThreadN 16) |
| Output size | 28–32 GB |

### 9.2 Index Build Infrastructure

Use a single `r5.4xlarge` On-Demand instance (16 vCPU, 128 GB RAM) for index build. Submit as an AWS Batch job or EC2 instance with a startup script. Cost: $1.008/hr × 3 hours = **$3.02**.

After build, sync index to S3:
```bash
aws s3 sync /star_index s3://transcriptomics-atlas/reference/star-index/ \
    --storage-class STANDARD \
    --metadata '{"genome": "GRCh38", "ensembl_release": "110", "star_version": "2.7.11b"}'
```

Store a manifest file (`star_index_manifest.json`) with MD5 checksums of all index files for validation during worker startup.

---

## 10. Testing and Validation

### 10.1 Testing Strategy

**Phase 0: Unit tests (1 day)**
- Test the container image: run single sample end-to-end on a `r5d.2xlarge` spot instance
- Verify: SRA download, fasterq-dump output, STAR alignment, count file format, log parsing
- Verify: quality filter logic (inject synthetic low-mapping log file, verify FAIL classification)

**Phase 1: Pilot (5–10 samples, 2–3 days)**
- Select 5 samples per tissue type × 3 tissue types = 15 samples total
- Cover size range: 1 small (< 500 MB), 1 medium (~2 GB), 1 large (> 5 GB) per tissue
- Run full pipeline: download → alignment → quality filter → DESeq2
- Verify outputs: confirm count matrix dimensions (N_samples × ~60,000 genes)
- Measure actual per-sample times to calibrate estimates
- Validate cost (should be < $5)

**Phase 2: Tissue-scale test (100 samples for 1 tissue, 2–3 days)**
- Select 1 tissue (recommend: whole blood — high sample availability, well-characterized)
- Process full 100–200 PASS samples
- Verify DESeq2 output: check size factors, normalized counts, output format
- Measure Spot interruption rate, retry behavior, wall time
- Expected cost: < $10

**Phase 3: Full-scale run (all 20 tissues, 5–7 days)**
- Submit all 8,000 jobs across all tissues
- Monitor via CloudWatch dashboard: job completion rate, failure rate, cost accrual
- Expected cost: ~$460–580

### 10.2 Validation Gates

| Gate | Metric | Threshold |
|------|--------|-----------|
| Per-sample output exists | `ReadsPerGene.out.tab` non-empty | 100% of PASS samples |
| Mapping rate | STAR uniquely mapped % | ≥ 70% for PASS |
| Gene count completeness | Genes with non-zero counts | ≥ 15,000 per sample |
| DESeq2 output rows | Genes in normalized matrix | ≈ 60,000 per tissue |
| DESeq2 output columns | Samples per tissue matrix | ≥ 100 per tissue |
| Spot interruption recovery | Jobs retried and completed | < 1% permanently failed |
| Cost per sample | Total cost / completed samples | < $0.15 (budget cap) |

### 10.3 Reproducibility

Pin all tool versions in the Docker container:
- SRA Toolkit: specific version (e.g., 3.1.1)
- STAR: specific version (e.g., 2.7.11b)
- R / DESeq2: specific versions with `renv` lockfile

Store the container image in ECR with immutable tags. Record the exact Docker image digest used for each pipeline run in the DynamoDB state table.

---

## 11. Monitoring and Observability

### 11.1 CloudWatch Dashboard (Real-Time)

**Key metrics to track**:
| Metric | Source | Target |
|--------|--------|--------|
| Jobs completed per hour | Batch metrics | > 50/hr at full scale |
| Jobs failed (permanent) | Batch metrics | < 1% of total |
| Spot interruption rate | Batch + EC2 | Monitor for > 20% (signals capacity pressure) |
| Average mapping rate | Custom metric from Lambda | > 75% across PASS samples |
| S3 storage used | S3 metrics | Ensure SRA staging doesn't exceed budget |
| Instance count (active) | Batch compute env | Maintain 100–200 during peak |
| DynamoDB PASS count per tissue | DynamoDB stream + Lambda | Watch for tissues approaching 100 threshold |

### 11.2 Alerting

- SNS alert if permanent failure rate > 5% within any 1-hour window
- SNS alert if mapping rate drops below 60% for any 20-sample moving window (may indicate index or annotation issue)
- SNS alert if Spot capacity is below 50 instances for > 30 minutes (may need to expand instance type pool)
- Daily cost alert if accrued cost exceeds 20% of expected total-run cost

### 11.3 Logging

Each Batch job writes to CloudWatch Logs with log group `/transcriptomics-atlas/alignment/{job_id}`. Logs include:
- SRA download status (size, speed, checksum)
- fasterq-dump output lines, temp disk usage
- STAR alignment summary
- Quality filter decision and metric values
- Any error messages with exit codes

Log retention: 30 days (sufficient for pipeline run + debugging window).

---

## 12. Container Image Design

### 12.1 Single-Container Design for Stages 1–2

One Docker image handles download + alignment:

```dockerfile
FROM ubuntu:22.04
# Install: sra-toolkit 3.1.1, STAR 2.7.11b, awscli v2, samtools, python3
# Include: pipeline_worker.sh script that runs all stages
# Include: quality_filter.py that parses STAR logs

ENTRYPOINT ["/usr/local/bin/pipeline_worker.sh"]
```

The container is stored in ECR (`us-east-1`). Container size target: < 2 GB (STAR binary is ~100 MB; SRA Toolkit ~200 MB).

### 12.2 Separate DESeq2 Container

A minimal R container with DESeq2 and its dependencies:

```dockerfile
FROM bioconductor/bioconductor_docker:3.19
# Install: DESeq2, readr, tximport (not needed for raw counts), R 4.3
# Include: normalize_tissue.R script

ENTRYPOINT ["Rscript", "/scripts/normalize_tissue.R"]
```

---

## 13. Risk Register: Performance-Specific Risks

| Risk | Probability | Impact | Mitigation |
|------|------------|--------|------------|
| Spot capacity exhaustion for r5d.2xlarge | Medium | High | Multi-instance-type pool; On-Demand fallback at 2× cost |
| Large SRA files exceeding local NVMe capacity | Low-Medium | Medium | Pre-filter by size; route to r5d.4xlarge; 12-hour timeout |
| NCBI SRA S3 access restrictions or API changes | Low | High | Monitor SRA Open Data program; have HTTPS fallback |
| STAR alignment slow due to highly fragmented genome (unlocalized contigs) | Low | Low | Use `--genomeLoad NoSharedMemory`; `--limitBAMsortRAM` not needed (no BAM sort) |
| DESeq2 convergence failure on outlier samples | Low | Medium | Use `betaPrior=FALSE`; prefilter genes with all-zero counts before DESeq2 |
| False-positive SRA metadata (non-human data despite filtering) | Medium | Low | Detected by low mapping rate (< 70%); classified as FAIL automatically |
| AWS region-wide Spot interruption event | Very Low | High | Monitor; switch to On-Demand for any tissue close to 100-sample threshold |
| S3 eventual consistency (counts visible before complete) | Very Low | Medium | Wait for S3 `ETag` confirmation in Batch job exit; use DynamoDB state as ground truth |
| Quota limits not increased before run start | Medium | High | Submit quota increase requests 1 week before full run; validate in pilot |

---

## 14. Implementation Sequencing and Timeline

```
Week 1 (Preparation):
  - Build and push Docker images (alignment + DESeq2) to ECR
  - Build STAR genome index (1 day, 1 r5.4xlarge instance)
  - Upload index to S3; generate MD5 manifest
  - Set up DynamoDB state table schema
  - Set up Step Functions workflow definition
  - Request EC2 vCPU quota increases
  - Set up CloudWatch dashboard and SNS alerts

Week 2 (Phase 1: Pilot - 3 tissues, 10 samples each):
  - Run 30 samples through full pipeline
  - Validate outputs, timing, quality filter logic
  - Measure actual Spot interruption rate
  - Calibrate DESeq2 inputs (count file format, column naming)
  - Fix any bugs in pipeline_worker.sh

Week 3 (Phase 2: Tissue-scale test - 1 full tissue):
  - Process 100–200 samples for 1 tissue
  - Validate DESeq2 output format and content
  - Verify monitoring and alerting
  - Cost verification

Week 4–5 (Phase 3: Full-scale run):
  - Submit all 20 tissues, 8,000 total samples
  - Monitor daily via CloudWatch dashboard
  - Intervene on any tissue with < 100 PASS samples after 400 submissions
  - Collect final outputs

Week 6 (Wrap-up):
  - Final QC of all 20 normalized matrices
  - Archive raw counts and pipeline logs
  - Cost reconciliation
  - Document pipeline parameters for reproducibility
```

---

## Self-Assessment

### 1. Blind Spots

1. **SRA Toolkit configuration complexity**: The performance plan assumes `prefetch` reliably uses the NCBI SRA S3 mirror in `us-east-1`. In practice, SRA Toolkit configuration is notoriously complex — `user-settings.mkfg`, cloud provider settings, and the interaction between `prefetch` and `fasterq-dump` when operating in non-standard environments (inside a container, without home directory writeable) can cause silent fallback to slower HTTPS downloads. The performance estimates assume fast S3-to-S3 transfer; if HTTP fallback occurs for a significant fraction of samples, throughput will be materially worse. This deserves dedicated testing and validation before full-scale run.

2. **DESeq2 input sensitivity to batch effects**: This plan treats DESeq2 normalization as a straightforward computational task, but its biological validity depends on sample selection and potential confounders. If samples from a tissue span multiple sequencing batches, sequencing depths, or library preparation protocols, size-factor normalization alone may not be sufficient. The plan does not address batch correction (e.g., ComBat, RUVSeq) or how to detect and handle these biases. From a performance standpoint, batch correction is computationally more expensive and changes the scope of the normalization stage.

3. **Per-tissue sample distribution and the 100-PASS threshold**: The plan assumes up to 400 samples are available per tissue in the SRA, providing adequate buffer to reach 100 PASS after quality filtering. For rarer tissue types (e.g., pineal gland, thymus), 400 samples meeting all selection criteria (paired-end, Illumina, 200 MB–30 GB, human) may not exist in the SRA. The plan does not address what to do when a tissue type has insufficient publicly available data, nor how to handle tissues with fewer than 100 samples at all quality levels.

### 2. Low Confidence Areas

1. **Spot pricing and availability**: The cost estimates assume `r5d.2xlarge` Spot at $0.22/hr averaged over a 5-day run. Spot prices are volatile. In `us-east-1`, `r5d.2xlarge` Spot has historically been available at $0.15–0.30/hr, but availability can drop significantly during high-demand periods. If Spot capacity for the chosen instance type is insufficient, the pipeline stalls until instances are available or a fallback to On-Demand is triggered. The 5-day estimate assumes no major Spot capacity shortage.

2. **fasterq-dump temporary disk usage for large samples**: The 300 GB NVMe estimate for `r5d.2xlarge` is based on the assumption that the largest SRA files in the dataset are ~30 GB compressed and expand to ~150 GB. However, some paired-end RNA-seq samples with deep coverage can expand to 300+ GB of temporary FASTQ files. If the SRA file size is not pre-checked before routing, a significant fraction of jobs could fail with disk-full errors. The pre-screening logic (route files > 5 GB to `r5d.4xlarge`) requires that SRA compressed sizes are accurately known from metadata — which is not always the case.

3. **STAR alignment time variance**: The estimate of 20–60 minutes per sample is based on typical 25–50 million read paired-end libraries. Some SRA submissions, despite passing the 200 MB–30 GB size filter, may contain 200 million reads (very deep sequencing or unusual library prep). STAR alignment for 200M reads on 8 threads takes 3–6 hours, far exceeding the 1–2 hour per-sample budget. The 12-hour timeout would handle this, but identifying these outliers before they tie up expensive instances is not currently addressed in the plan.

### 3. Suggestions for Other Analytical Perspectives

1. **Maintainability perspective**: Examine the long-term operational model — who maintains this pipeline after initial deployment? The Docker images must be updated when SRA Toolkit, STAR, and R/DESeq2 release new versions. The genome index must be rebuilt when Ensembl releases a new annotation version. The Step Functions workflow and DynamoDB schema must be versioned. There should also be a strategy for adding new tissue types or re-processing existing tissues when methods are updated.

2. **Security perspective**: Examine the IAM permission scope for Batch workers — they need S3 read/write, DynamoDB write, CloudWatch Logs write, and potentially NCBI API access. Overly permissive IAM roles (e.g., `S3FullAccess`) should be replaced with least-privilege policies scoped to the specific bucket and prefix. Also examine the data provenance chain: public SRA data is processed into derived outputs; ensure the pipeline does not inadvertently create patient-identifiable data from samples with restricted access (some SRA submissions are controlled-access, not public).

3. **Critical review perspective**: Question the assumption that DESeq2 is the right normalization method for an atlas covering multiple tissue types. DESeq2's size factor estimation assumes that most genes are not differentially expressed — an assumption that may not hold when comparing across very different tissue types (brain vs. liver have fundamentally different expression profiles). TMM (edgeR) or quantile normalization may produce a more comparable cross-tissue atlas. The plan should include a section on validating the normalization choice against known tissue-specific gene expression patterns (e.g., liver-specific ALBUMIN expression should be high in liver and absent in brain in the normalized output).
