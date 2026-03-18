# Plan

## Critical Review: AWS-Based RNA-seq Pipeline for Human Transcriptomics Atlas

This document provides a devil's advocate analysis of the proposed pipeline migration from SLURM/HPC to AWS. It challenges assumptions, surfaces hidden risks, identifies the weakest design choices, and proposes alternatives where the default approach may fail. The analysis is grounded in the three published papers by Kica et al. (IEEE Cluster 2024, ICCS 2025, CCGrid 2025) and the existing SLURM scripts.

---

## 1. Architecture Overview and Critique

### 1.1 Proposed Architecture (from the Papers)

The papers describe a validated architecture:
- **SQS queue** distributes SRA IDs to workers
- **EC2 spot instances** (r7a.2xlarge, 8 vCPU, 64 GiB RAM) in an Auto Scaling Group
- **NFS instance** (c6in.xlarge) serves the STAR index (~29.5 GiB, release 111)
- **DynamoDB** tracks processing metadata and prevents re-processing
- **S3** stores final results (gene count files)
- **CloudWatch** collects metrics
- **Terraform** provisions infrastructure

Each worker: mounts NFS → loads STAR index into RAM → polls SQS → downloads SRA via `prefetch` → converts with `fasterq-dump` → aligns with STAR (`--quantMode GeneCounts`) → uploads results to S3 → records metadata in DynamoDB.

DESeq2 normalization runs as a separate batch step after all per-sample alignments complete.

### 1.2 What This Architecture Gets Right

- **Queue-based decoupling** is the correct pattern for embarrassingly parallel per-sample processing. Workers are stateless (modulo the index in RAM), enabling elastic scaling.
- **Spot instances** are well-suited: the mean per-sample processing time is ~8 minutes, so the blast radius of a 2-minute termination warning is small (~one sample lost per interruption).
- **NFS for index distribution** is pragmatic. The 29.5 GiB index loads in ~8 minutes from NFS to 50 workers. This is a one-time cost per worker lifecycle.
- **Early stopping** (killing STAR when mapping rate <30% after 10% of reads) saves ~23% of total STAR time. This is a validated, high-value optimization.

### 1.3 Critical Weaknesses and Hidden Risks

**Risk 1: NFS is a single point of failure and a scaling bottleneck.**
The NFS server (one c6in.xlarge instance) must serve the 29.5 GiB index to all workers simultaneously during initialization. At 50 workers, this takes ~8-14 minutes. At 100+ workers (which would cut wall-clock time in half), NFS bandwidth saturates. The paper authors acknowledge this: "further work is required to minimize this cost on a larger scale." If the NFS instance dies, *all* workers stall until it's replaced.

*Challenge*: Why not use Amazon EFS (Elastic File System) or FSx for Lustre? EFS scales throughput automatically with size and supports bursting. FSx for Lustre can lazy-load from S3. The counter-argument is cost: EFS throughput provisioning is expensive (~$6/MiB/s/month for provisioned throughput), and for a short-lived pipeline the operational simplicity of a single NFS instance may win. But the fragility remains. **Recommendation**: Use EFS with bursting throughput or, better, pre-bake the STAR index into a custom AMI or an EBS snapshot. Workers launch with the index already on their root EBS volume. An EBS snapshot can be restored in seconds and avoids NFS entirely. The index is only 29.5 GiB — well within AMI/EBS limits.

**Risk 2: The SLURM scripts reveal inconsistent STAR invocation parameters.**
The existing `star.slurm` uses `--soloCBwhitelist None --soloType CB_UMI_Simple`, which are single-cell RNA-seq parameters. The prompt specifies bulk RNA-seq. This is either (a) a historical artifact from processing mixed data, or (b) an error that could produce incorrect gene counts for bulk samples. The STAR command also does NOT include `--quantMode GeneCounts`, instead producing sorted BAM output — inconsistent with the stated pipeline goal of per-gene read counts.

*Challenge*: The migration plan must standardize the STAR command. Blindly porting the SLURM scripts will produce wrong output. The correct invocation for bulk paired-end RNA-seq should be:
```
STAR --runThreadN 8 \
     --genomeDir $INDEX \
     --readFilesIn sample_1.fastq sample_2.fastq \
     --quantMode GeneCounts \
     --outSAMtype BAM SortedByCoordinate \
     --outFileNamePrefix STAR_${SAMPLE_ID}
```
If BAM files are not needed downstream (DESeq2 only needs the `ReadsPerGene.out.tab` file), consider `--outSAMtype None` to skip BAM generation entirely. This eliminates the BAM sorting step (which causes 1% of failures due to OOM) and reduces disk I/O significantly.

**Risk 3: The DESeq2 script is written for Salmon/tximport, not STAR GeneCounts.**
The existing `salmon_deseq_tximport_export_atlas.R` imports Salmon quantification files via `tximport`. STAR `--quantMode GeneCounts` produces a different output format (`ReadsPerGene.out.tab`). The R script must be rewritten to read STAR's count matrices directly using `DESeqDataSetFromMatrix()` or adapted to use STAR's output format. This is a non-trivial gap that could delay the pipeline if overlooked.

**Risk 4: The 30% mapping rate threshold may be too permissive for atlas quality.**
The papers use 30% as the early stopping threshold. But for a reference atlas that will be used for pharmacogenomics and clinical diagnostics, a 30% mapping rate sample is likely contaminated, non-human, or single-cell data mislabeled as bulk. Including such low-quality samples in the normalized expression matrix could introduce systematic bias.

*Challenge*: Consider a two-tier filtering strategy:
1. **Early stopping at 30%** (during alignment) — to abort clearly bad samples and save compute.
2. **Post-alignment quality filter at 60-70%** — to exclude borderline samples from the final atlas. This is standard practice in large-scale RNA-seq consortia (GTEx uses ~70%).

**Risk 5: Data egress and cross-AZ transfer costs are underestimated.**
The NCBI SRA data is hosted in us-east-1 on AWS, so downloads from SRA to EC2 within us-east-1 should be free. However:
- Cross-AZ data transfer for NFS costs $0.01/GB. With 50 workers loading 29.5 GiB each = ~$15 just for index distribution. The paper confirms ~$0.30/worker.
- S3 uploads within the same region are free.
- But if any resources span AZs (e.g., NFS in one AZ, workers in another), costs accumulate silently.

**Risk 6: `fasterq-dump` disk space explosion is a silent pipeline killer.**
The papers note that FASTQ files are on average 7.5x larger than SRA files, with outliers at 17x. For a 30 GB SRA file, this means up to 510 GB of FASTQ. The workers use 550 GB EBS volumes (GP3, 500 MiB/s, 3000 IOPS). A single large sample could fill the disk, crash the worker, and leave it in a broken state. The paper's 1% error rate (OOM during BAM sorting) may partly stem from this.

*Challenge*: The pipeline must implement disk space checks before `fasterq-dump` begins and between stages. Delete SRA files immediately after FASTQ conversion. Delete FASTQ files immediately after STAR completes. The papers don't describe this cleanup logic explicitly.

---

## 2. Pipeline Orchestration: Detailed Design

### 2.1 Job Scheduling and Dependencies

```
Phase 1: Per-sample processing (embarrassingly parallel)
  For each SRA_ID:
    1a. prefetch $SRA_ID           → downloads .sra file
    1b. fasterq-dump $SRA_ID.sra   → produces _1.fastq, _2.fastq
    1c. [delete .sra file]
    1d. STAR alignment              → produces ReadsPerGene.out.tab
    1e. [delete .fastq files]
    1f. Upload results to S3
    1g. Record metadata in DynamoDB

Phase 2: Normalization (runs once, after Phase 1 completes)
  For each tissue type:
    2a. Download all ReadsPerGene.out.tab files from S3
    2b. Run DESeq2 normalization
    2c. Export normalized count matrix as TSV
```

**Critical dependency**: Phase 2 cannot begin until ALL samples for a tissue are processed. But samples are not neatly assigned to tissues at the SQS level — the queue contains raw SRA IDs. Tissue assignment comes from metadata. This means the orchestration layer must track how many samples per tissue have been successfully processed and trigger Phase 2 per-tissue when the target count is reached.

**Devil's advocate**: What if some tissues never reach 100 good-quality samples? The plan should define minimum sample thresholds per tissue and have a clear exit condition.

### 2.2 Queue Management

**SQS configuration**:
- Visibility timeout: 60 minutes (to handle the largest files, which can take 30-45 min)
- Message retention: 14 days
- Dead letter queue (DLQ): after 3 failed attempts, move to DLQ for investigation
- FIFO queue vs standard queue: Standard is sufficient (order doesn't matter), and FIFO queues have a 300 msg/s throughput limit that could bottleneck at scale

**Devil's advocate on SQS**: SQS doesn't guarantee exactly-once processing. A message can be delivered twice if a worker takes longer than the visibility timeout. This means a sample could be processed twice, wasting compute. DynamoDB's `ConditionExpression` on `PutItem` can prevent duplicate work — a worker checks DynamoDB before processing and uses conditional writes to "claim" a sample.

### 2.3 Auto Scaling Group Configuration

```
Min instances: 0
Desired instances: 50
Max instances: 50 (can increase, but NFS becomes bottleneck beyond ~50-75)
Instance type: r7a.2xlarge (8 vCPU, 64 GiB RAM)
Spot allocation strategy: capacity-optimized (prioritize availability over price)
Capacity rebalancing: enabled
```

**Critical challenge**: The papers found that 138 spot interruptions occurred during the 7,216-file experiment. That's a ~2% rate per instance-hour. With rebalancing enabled, AWS can preemptively migrate workloads, but STAR alignment cannot be checkpointed. Each interruption wastes the in-progress sample (~8 min average). The paper reports <1% to 2.9% total time waste, which is acceptable.

**Alternative considered and rejected**: On-demand instances. At $0.6086/hr (r7a.2xlarge on-demand) vs ~$0.24-0.30/hr (spot), the 50-60% savings justify the occasional wasted work. However, for the DESeq2 phase, use a single on-demand instance — it's a short task and must not be interrupted.

---

## 3. Resource Management

### 3.1 Instance Sizing for STAR Alignment

| Resource | Requirement | Justification |
|---|---|---|
| vCPU | 8 | STAR scales sub-linearly past 8 threads; 8 is the sweet spot per Kica et al. Fig 5-7 |
| RAM | 64 GiB | 29.5 GiB for index + ~20 GiB for BAM sorting + OS overhead. 48 GiB (Fargate) caused 1.1% OOM failures |
| Disk | 550 GiB GP3 | Handles 30 GB SRA → up to 510 GB FASTQ. 97% of files are <10 GB compressed |
| Disk throughput | 500 MiB/s | Sufficient for STAR I/O; higher throughput showed diminishing returns |
| Disk IOPS | 3000 | GP3 baseline; adequate for sequential read/write patterns |

**Devil's advocate on 64 GiB RAM**: The paper shows 93% of runtime has RAM utilization between 45-55%. This means ~30-35 GiB is typically used, yet we provision 64 GiB. We're paying for ~30 GiB of unused RAM. Could we use r7a.xlarge (4 vCPU, 32 GiB)? No — the index alone is 29.5 GiB, leaving <3 GiB for BAM sorting, which frequently needs 1-20 GiB. The 64 GiB is not generous; it's barely adequate for outliers. The 1% OOM failure rate at 48 GiB (Fargate experiment) confirms this.

**Devil's advocate on disk sizing**: 550 GiB is sized for the worst case (30 GB SRA × 17x expansion = 510 GB). But 97% of files are <10 GB, meaning 97% of the time we're paying for 540 GB of unused disk. GP3 pricing is $0.08/GB/month, so 550 GB costs ~$44/month or ~$0.06/hr. For a pipeline running ~22 hours (1102.5 node-hours / 50 workers), that's ~$1.32/worker in EBS cost, totaling ~$66 for 50 workers. The paper confirms 18.5% of total cost is storage. **A double-queue architecture with smaller disks for the 97% small files would save ~$50.**

### 3.2 Instance Sizing for DESeq2 Normalization

DESeq2 normalization operates per tissue (100-200 samples × ~60,000 genes). This fits in memory on a standard instance. A single r7a.large (2 vCPU, 16 GiB) is sufficient. This phase takes minutes, not hours. Total cost: negligible (<$1).

### 3.3 NFS Instance for STAR Index

| Resource | Specification |
|---|---|
| Instance type | c6in.xlarge (4 vCPU, 8 GiB RAM, 25 Gbps network) |
| EBS volume | 50 GiB GP3 (holds 29.5 GiB index + OS) |
| Runtime | Full pipeline duration (~22 hours) |
| Cost | ~$4.60 (on-demand) |

**Critical alternative: EBS snapshot-based index distribution.**
Pre-build the STAR index, store it on an EBS volume, create a snapshot. Each worker launches with an additional EBS volume restored from this snapshot. Benefits:
- Eliminates NFS SPOF
- Eliminates cross-AZ data transfer costs ($0.30/worker × 50 = $15)
- Enables >50 workers without bandwidth bottleneck
- Workers can load index from local SSD into shared memory

Cost: 29.5 GiB snapshot × 50 workers × $0.05/GB/month = negligible (<$1 for a day's run). EBS snapshot restoration bandwidth: up to 3 GiB/s with GP3, meaning the 29.5 GiB index loads in ~10 seconds (vs 8-14 minutes from NFS).

**Strongest counter-argument for NFS**: Loading the index into *shared memory* (`--genomeLoad LoadAndKeep`) requires a filesystem mount point, not a block device. With NFS, STAR can `mmap` the index directly from the mount. With EBS, the worker must first copy the index to a local path, then load it. However, this still takes ~30 seconds vs 8-14 minutes for NFS, so EBS wins.

**Verdict**: For >50 workers, use EBS snapshots. For ≤50 workers, NFS is acceptable but fragile.

---

## 4. Error Handling: Failure Modes and Mitigations

### 4.1 Failure Taxonomy

| Failure Mode | Frequency | Impact | Mitigation |
|---|---|---|---|
| Download failure (SRA unavailable) | ~1-2% | Sample skipped | Retry 3x with exponential backoff, then DLQ |
| `fasterq-dump` disk full | <1% (large files) | Worker stuck | Pre-check disk space; skip if SRA > 20 GB and disk < 400 GB free |
| STAR OOM (BAM sorting) | ~1% | Worker crashes | Use `--outSAMtype None` if BAM not needed; or `--limitBAMsortRAM` |
| Low mapping rate (<30%) | ~5-10% | Wasted compute | Early stopping after 10% of reads processed |
| Spot interruption | ~2% of instance-hours | Sample reprocessed | SQS visibility timeout returns message to queue |
| NFS failure | Rare but catastrophic | All workers stall | Health checks + auto-recovery on NFS instance; or use EBS snapshots |
| Non-human data (metadata false positive) | ~3-5% | Wasted compute + bad data | Mapping rate filter catches most; post-hoc species check for borderline cases |
| `prefetch` network throttling by NCBI | Unknown | Slow downloads | Respect NCBI rate limits; use `--max-size 40G` flag |

### 4.2 Idempotency and Retry Logic

The worker processing loop must be idempotent:
```
1. Receive SRA_ID from SQS
2. Check DynamoDB: if already completed → delete message, skip
3. Conditional write to DynamoDB: status = "processing", worker_id = this_instance
   (if another worker already claimed it, skip)
4. Process sample
5. On success: update DynamoDB status = "completed", upload results to S3
6. On failure: update DynamoDB status = "failed", increment attempt_count
7. Delete SQS message
8. Clean up local disk (delete all intermediate files for this sample)
```

**Devil's advocate**: Step 3's conditional write prevents duplicate work, but what if a worker crashes between step 3 and step 7? The SQS message becomes visible again after the visibility timeout, but DynamoDB says "processing." Solution: add a TTL to the "processing" status. If a sample has been "processing" for >90 minutes, consider it abandoned and allow reprocessing.

### 4.3 Disk Space Management (Critical)

This is the most underappreciated failure mode. The pipeline generates massive intermediate files:

```
For a typical 2.5 GB SRA file:
  SRA file:   2.5 GB
  FASTQ files: 18.75 GB (7.5x average)
  BAM file:    ~5-15 GB (if produced)
  Gene counts: ~2 MB
  Total peak:  ~36 GB

For a 30 GB SRA file (worst case):
  SRA file:   30 GB
  FASTQ files: 225-510 GB
  BAM file:    ~50-100 GB (if produced)
  Total peak:  ~305-640 GB
```

**Mandatory cleanup protocol**:
- Delete `.sra` file immediately after `fasterq-dump` completes
- Delete `.fastq` files immediately after STAR completes
- If `--outSAMtype None` is used, no BAM is produced (preferred)
- Check `df` before each stage; if <50 GB free, abort and report

**Devil's advocate**: What if `fasterq-dump` is killed mid-conversion? It leaves partial FASTQ files on disk. The cleanup logic must handle partial files. Use a wrapper script that catches signals and cleans up.

---

## 5. Data Flow and Storage Lifecycle

### 5.1 Data Movement Diagram

```
NCBI SRA (S3, us-east-1)
    │ prefetch (free, same region)
    ▼
Worker EBS (550 GB GP3)
    │ fasterq-dump (local I/O)
    ▼
Worker EBS: FASTQ files
    │ STAR alignment (local I/O)
    ▼
Worker EBS: ReadsPerGene.out.tab + Log files
    │ aws s3 cp (free, same region)
    ▼
S3 bucket: results/{tissue_type}/{SRA_ID}/
    │ ReadsPerGene.out.tab
    │ Log.final.out
    │ Log.progress.out (if early stopping analysis needed)

DynamoDB: processing_metadata table
    │ SRA_ID, tissue_type, status, mapping_rate, processing_time, worker_id
```

### 5.2 S3 Bucket Structure

```
s3://transcriptomics-atlas-results/
├── star_index/
│   └── release_111/           # Backup of STAR index
├── results/
│   ├── adipose_tissue/
│   │   ├── SRR12345678/
│   │   │   ├── ReadsPerGene.out.tab
│   │   │   └── Log.final.out
│   │   └── ...
│   ├── breast_cells/
│   │   └── ...
│   └── ... (20 tissue types)
├── normalized/
│   ├── adipose_tissue_normalized_counts.tsv
│   ├── breast_cells_normalized_counts.tsv
│   └── ...
└── logs/
    └── pipeline_run_YYYYMMDD/
        ├── failed_samples.json
        └── processing_summary.json
```

### 5.3 Storage Cost Estimate

- **Gene count files**: ~2 MB × 7,250 samples = ~14.5 GB → $0.33/month (S3 Standard)
- **Log files**: ~1 MB × 7,250 = ~7.25 GB → $0.17/month
- **Normalized matrices**: 20 tissues × ~50 MB = ~1 GB → negligible
- **EBS volumes** (transient): 550 GB × 50 instances × ~22 hours = ~$66
- **Total persistent storage**: <$1/month after pipeline completes

**Devil's advocate on BAM files**: The current pipeline (SLURM scripts) produces sorted BAM files. If downstream users need BAMs for IGV visualization or variant calling, storing them in S3 is expensive: ~5-15 GB × 7,250 = ~36-109 TB → $830-$2,500/month. **If BAMs are not needed for the atlas, do NOT produce them.** Use `--outSAMtype None`. This is the single biggest cost/complexity reduction available.

---

## 6. Quality Filtering Strategy

### 6.1 Multi-Stage Filtering

**Stage 0 — Metadata pre-filtering (before pipeline runs)**:
- Query NCBI SRA metadata for: organism=human, platform=Illumina, layout=paired, size 200MB-30GB
- Known issue: metadata queries return false positives (non-human data)
- Select up to 400 candidates per tissue to yield 100-200 post-filtering

**Stage 1 — Early stopping during alignment**:
- After STAR processes 10% of reads, check `Log.progress.out` for mapping rate
- If mapping rate < 30%, kill STAR process, mark sample as "low_quality" in DynamoDB
- Saves ~23% of total STAR compute time (validated in large-scale experiment)

**Stage 2 — Post-alignment quality gate**:
- Parse `Log.final.out` for final mapping rate
- Reject samples with uniquely mapped reads < 60% (for atlas inclusion)
- Record mapping rate in DynamoDB for all samples (even rejected ones)

**Stage 3 — DESeq2 outlier detection**:
- After normalization, run PCA on the count matrix per tissue
- Flag samples that are >3 SD from the tissue centroid
- Manual review of flagged samples before final atlas publication

**Devil's advocate on filtering**: Over-aggressive filtering could systematically exclude certain biological conditions (e.g., immune-activated tissues with high non-coding RNA may have lower mapping rates). The 60% threshold should be validated against a known reference (e.g., GTEx mapping rates) before applying at scale.

---

## 7. STAR Index Distribution: Detailed Options Analysis

| Approach | Startup Time | Scalability | SPOF? | Cost per Worker | Operational Complexity |
|---|---|---|---|---|---|
| NFS (current) | 8-14 min | ≤50 workers | Yes | $0.30 (cross-AZ) | Low |
| EBS snapshot | <1 min | Unlimited | No | ~$0.002 (snapshot restore) | Low |
| Custom AMI with index baked in | 0 min (already on disk) | Unlimited | No | $0 (part of AMI) | Medium (AMI rebuild on index update) |
| EFS (Elastic File System) | 2-5 min | Unlimited | No | ~$0.30/GB/month (infrequent access) | Low |
| S3 download to local disk | 2-5 min | Unlimited | No | $0 (same region) | Low |
| FSx for Lustre (lazy load from S3) | <1 min | Unlimited | No | $0.145/GB/month | Medium |

**Recommendation**: **Custom AMI with index pre-loaded** is the simplest and cheapest for a pipeline that uses a fixed genome release. Build the AMI once with STAR, SRA Toolkit, and the index at a known path. Workers launch ready to align in seconds. Rebuild the AMI only when the genome release changes (infrequently).

**Devil's advocate on AMI approach**: AMI updates require rebuilding and re-testing. If the pipeline needs to support multiple genome releases simultaneously, AMI management becomes painful. For multi-genome scenarios, use EBS snapshots (one per genome release) and attach the appropriate one at launch.

---

## 8. Cost Estimation

### 8.1 Compute Costs

Based on the validated large-scale experiment (Kica et al. ICCS 2025): 7,216 SRA files processed in 1,102.5 node-hours on 50 × r7a.2xlarge spot instances.

| Component | Calculation | Cost |
|---|---|---|
| EC2 spot (r7a.2xlarge, ~$0.24/hr) | 1,102.5 hrs × $0.24 | $264.60 |
| EC2 on-demand (NFS, c6in.xlarge, $0.21/hr) | 22 hrs × $0.21 | $4.62 |
| EC2 on-demand (DESeq2, r7a.large) | 1 hr × $0.15 | $0.15 |
| **Compute subtotal** | | **$269.37** |

### 8.2 Storage Costs

| Component | Calculation | Cost |
|---|---|---|
| EBS GP3 (550 GB × 50 instances, 22 hrs) | 27,500 GB × 22/730 hrs × $0.08/GB/month | $66.30 |
| EBS GP3 (NFS, 50 GB, 22 hrs) | 50 GB × 22/730 × $0.08 | $0.12 |
| S3 (results, ~25 GB) | 25 GB × $0.023/GB | $0.58 |
| **Storage subtotal** | | **$67.00** |

### 8.3 Data Transfer Costs

| Component | Calculation | Cost |
|---|---|---|
| SRA download (same region, us-east-1) | 17 TB | $0 (free) |
| NFS cross-AZ transfer | 29.5 GiB × 50 workers × $0.01/GB | $14.75 |
| S3 uploads (same region) | 25 GB | $0 (free) |
| **Transfer subtotal** | | **$14.75** |

### 8.4 Other Costs

| Component | Cost |
|---|---|
| SQS (~7,250 messages × 3 API calls each) | <$0.01 |
| DynamoDB (on-demand, ~7,250 writes + reads) | <$0.10 |
| CloudWatch (metrics, logs) | ~$5.00 |
| **Other subtotal** | **~$5.11** |

### 8.5 Total Cost Summary

| Category | Cost | % |
|---|---|---|
| Compute (EC2) | $269.37 | 75.6% |
| Storage (EBS + S3) | $67.00 | 18.8% |
| Data transfer | $14.75 | 4.1% |
| Other (SQS, DynamoDB, CW) | $5.11 | 1.4% |
| **Total** | **$356.23** | 100% |

**Comparison with paper's reported cost**: The ICCS 2025 paper reports $477 for the same experiment. The difference (~$120) likely comes from:
- Higher spot prices at time of experiment
- Additional failed/retried samples
- CloudWatch detailed monitoring costs
- Possible on-demand instances used during spot unavailability

**Devil's advocate on cost**: These costs assume ideal spot pricing. Spot prices fluctuate. During periods of high demand, r7a.2xlarge spot prices can spike to near on-demand rates. The capacity-optimized allocation strategy helps but doesn't guarantee stable pricing. **Budget 1.5x the estimate ($534) to account for price variability and retries.**

If NFS is replaced with AMI-baked index, data transfer cost drops to ~$0, saving ~$15 and eliminating a failure mode. Net estimated cost: **~$340-500**.

### 8.6 Cost per Sample

- **Estimated**: $356 / 7,250 = **$0.049/sample**
- **Paper reported**: $477 / 7,216 = **$0.066/sample**
- **Realistic budget**: ~$0.05-0.07/sample

---

## 9. Testing Approach

### 9.1 Phase 1: Smoke Test (1-2 hours, ~$2)

**Goal**: Verify end-to-end pipeline with minimal investment.

1. Select 5 SRA IDs from different tissues (pick known-good samples from prior runs)
2. Deploy infrastructure via Terraform with `desired_capacity = 1`
3. Process all 5 samples on a single on-demand instance
4. Verify:
   - SRA download and FASTQ conversion produce paired-end files
   - STAR alignment completes with >60% mapping rate
   - `ReadsPerGene.out.tab` contains expected gene count format
   - Results uploaded to S3 correctly
   - DynamoDB metadata recorded
   - Disk cleanup removes intermediate files
   - Early stopping triggers on a deliberately bad sample (include one known low-quality SRA ID)

### 9.2 Phase 2: Integration Test (4-6 hours, ~$15)

**Goal**: Test scaling, error handling, and queue mechanics.

1. Select 50 SRA IDs from 5 tissues (10 per tissue), including 5 known-bad samples
2. Deploy with `desired_capacity = 5` spot instances
3. Verify:
   - All 5 workers initialize and load STAR index
   - Samples distribute across workers evenly
   - Failed samples land in DLQ after 3 retries
   - DynamoDB correctly tracks all processing states
   - No disk space issues
   - CloudWatch metrics are populated
4. Run DESeq2 normalization on the 5 tissues
5. Verify normalized count matrices are well-formed

### 9.3 Phase 3: Scale Test (12-24 hours, ~$50)

**Goal**: Validate at moderate scale before committing full budget.

1. Select 500 SRA IDs from 10 tissues (50 per tissue)
2. Deploy with `desired_capacity = 25` spot instances
3. Monitor:
   - Spot interruption handling
   - NFS performance under load (or AMI-based index loading)
   - Queue drain rate (estimate full pipeline wall-clock time)
   - Per-tissue completion tracking
4. Extrapolate costs and adjust parameters

### 9.4 Phase 4: Full Run

Only after Phase 3 validates the pipeline, proceed with all 7,250 samples on 50 workers.

**Devil's advocate on testing**: The testing phases assume that 5, 50, and 500 samples are representative of the full 7,250. This is likely false. The size distribution has a long tail (3% of files are >10 GB, and the maximum is 30 GB). Phase 2 should explicitly include at least 2-3 files >15 GB to stress-test disk handling. Also, testing doesn't validate the biological correctness of the output. Include at least one tissue where the expected gene expression profile is known (e.g., liver should show high albumin/ALB expression) as a sanity check.

---

## 10. Additional Risks and Challenges

### 10.1 NCBI Rate Limiting and Download Throttling

NCBI may throttle `prefetch` downloads from AWS. The tool respects `.ncbi/user-settings.mkfg` configuration. With 50 workers downloading simultaneously, aggregate bandwidth to NCBI could trigger throttling. The SRA data is mirrored on AWS S3 (`s3://sra-pub-run-odp/`), which avoids NCBI API limits entirely.

**Recommendation**: Use the S3 mirror of SRA data when available. Download directly from `s3://sra-pub-run-odp/sra/{SRA_ID}/{SRA_ID}` using `aws s3 cp`. This is faster, more reliable, and avoids NCBI rate limits. Then convert locally with `fasterq-dump`.

**Devil's advocate**: Not all SRA files are available on the S3 mirror. The pipeline must fall back to `prefetch` for missing files. Also, the S3 mirror uses requester-pays — but since our instances are in the same region (us-east-1), there's no data transfer cost.

### 10.2 Genome Release Selection

The papers demonstrate that Ensembl release 111 produces a 29.5 GiB index (vs 85 GiB for release 108), with 12x faster alignment and <1% difference in mapping rates. This is a massive win. **However**, the prompt specifies `Homo_sapiens.GRCh38.dna.toplevel.fa` without specifying a release. Using the latest Ensembl release (currently 112+) should be validated to ensure the index size and performance remain favorable.

### 10.3 Reproducibility

For scientific credibility, the pipeline must record:
- Exact STAR version (2.7.10b as in the papers, or newer)
- Ensembl genome release number
- GTF annotation version
- STAR command-line parameters
- SRA Toolkit version
- DESeq2 version and R version
- Docker image hash (if containerized)

All of this should be captured in the DynamoDB metadata table and/or as an S3-stored manifest.

### 10.4 The DESeq2 Design Formula Problem

The existing R script uses `design = ~ condition` which compares stimulus vs control. For the atlas, there is no experimental condition — all samples are baseline. The DESeq2 normalization step should use `design = ~ 1` (intercept-only model) and only call `estimateSizeFactors()`. Running the full DESeq2 differential expression pipeline is unnecessary and incorrect for an atlas.

**This is a subtle but critical bug** in the conceptual design if the existing R script is ported blindly.

### 10.5 The "20 Tissues" Problem

The tissue list includes heterogeneous categories: "lymphocytes" and "neutrophiles" are cell types, not tissues. "breast cells" and "kidney cells" are vague. The SRA metadata field for tissue type is notoriously unreliable. Misclassification of tissue type would mix samples from different tissues into the same DESeq2 normalization batch, corrupting the atlas.

**Recommendation**: Cross-reference tissue assignment with BioProject metadata and run unsupervised clustering (PCA/UMAP on raw counts) to detect outliers before normalization.

---

## 11. Rejected Alternatives

### 11.1 AWS Batch Instead of EC2 + SQS + ASG

AWS Batch provides managed job scheduling with built-in queue management, retry logic, and spot integration. Why not use it?

**Arguments for Batch**: Simpler orchestration, native array jobs, automatic scaling, built-in retry policies, managed compute environments.

**Arguments against Batch**: Less control over instance lifecycle, harder to implement the NFS/shared-memory STAR index pattern, job startup latency (Batch creates/destroys instances per job, incurring index reload overhead for each job). The current architecture keeps workers alive across multiple samples, amortizing index load time.

**Verdict**: AWS Batch is a strong alternative if workers are configured with a custom launch template that pre-loads the index (via AMI or EBS snapshot). The overhead of Batch's job scheduler is negligible compared to STAR runtime. **Batch should be seriously considered** as it eliminates custom SQS polling logic and ASG management.

### 11.2 Nextflow/nf-core/rnaseq

The nf-core/rnaseq pipeline is a production-grade, community-maintained RNA-seq pipeline that runs on AWS (via Nextflow Tower / Seqera Platform). It handles STAR alignment, quality control, and quantification.

**Arguments for**: Battle-tested, well-documented, handles edge cases, community support, reproducible.

**Arguments against**: May not support early stopping optimization; less control over instance types; potential overhead from Nextflow runtime; the pipeline may include steps not needed for the atlas (trimming, FastQC, etc.); doesn't trivially support the custom DESeq2 atlas-building step.

**Devil's advocate**: If this pipeline were being built from scratch, **nf-core/rnaseq would be the default starting point**, and the burden of proof should be on the custom solution to justify its advantages. The 23% savings from early stopping is significant, but could potentially be added as a custom Nextflow module.

### 11.3 ECS Fargate (Serverless Containers)

The CCGrid 2025 paper tested this: 1,000 SRA files on ECS Fargate vs EC2.

**Results**: Fargate was 49% slower (207h vs 138.6h) and 32% more expensive ($127 vs $96) due to older CPU generations and the 48 GB RAM limitation (which caused 1.1% OOM failures).

**Verdict**: Fargate is viable for small/medium datasets but inferior to EC2 spot for this scale. Reject for the full pipeline.

---

## 12. Implementation Checklist

### Phase 0: Preparation
- [ ] Build STAR index from Ensembl release 111 (or latest) toplevel FASTA + GTF
- [ ] Create custom AMI with: STAR 2.7.10b+, SRA Toolkit 3.x, awscli, monitoring scripts, STAR index at `/data/star_index/`
- [ ] Write worker processing script (bash or Python) with: SQS polling, DynamoDB integration, cleanup logic, early stopping, error handling
- [ ] Rewrite DESeq2 R script for STAR GeneCounts input with `design = ~ 1`
- [ ] Create Terraform modules for: VPC, SQS queues (main + DLQ), DynamoDB table, S3 bucket, ASG, IAM roles, CloudWatch dashboards
- [ ] Prepare SRA ID list (7,250 IDs) with tissue type metadata

### Phase 1: Test (Phases 1-3 from Section 9)
- [ ] Smoke test, integration test, scale test

### Phase 2: Full Run
- [ ] Load SRA IDs into SQS
- [ ] Launch ASG with desired_capacity=50
- [ ] Monitor via CloudWatch dashboard
- [ ] Investigate DLQ messages
- [ ] Track per-tissue completion in DynamoDB

### Phase 3: Normalization
- [ ] For each tissue with ≥100 quality samples:
  - Download ReadsPerGene.out.tab files from S3
  - Apply post-alignment quality filter (mapping rate ≥ 60%)
  - Run DESeq2 normalization
  - Export normalized count matrix
  - Run PCA for outlier detection

### Phase 4: Validation
- [ ] Verify known tissue-specific gene expression patterns
- [ ] Compare mapping rate distributions against GTEx (if available)
- [ ] Archive all metadata, logs, and parameters for reproducibility

---

## Self-Assessment

### 1. Blind Spots

1. **Biological validity of the atlas**: This review focused heavily on infrastructure, cost, and engineering risks. It paid insufficient attention to the *scientific* quality of the resulting atlas: Are 100-200 samples per tissue sufficient for stable expression estimates? How does batch effect correction work when samples come from hundreds of different labs/studies? The DESeq2 normalization step alone does not address batch effects — methods like ComBat or surrogate variable analysis (SVA) may be needed.

2. **Regulatory and data governance concerns**: The plan treats all SRA data as freely usable. Some SRA datasets may have data use restrictions (dbGaP consent limitations). Processing human genomic data (even public RNA-seq) may have compliance implications depending on the intended use of the atlas. The plan does not address data provenance tracking for each sample.

3. **Network-level architecture details**: VPC design, subnet placement, security groups, NAT gateway costs (if workers are in private subnets), and the interaction between placement groups and spot availability were not deeply analyzed. NAT gateway costs ($0.045/GB processed) could add $765 if 17 TB of SRA data flows through a NAT gateway — this would more than double the pipeline cost and is an easy mistake to make.

### 2. Low Confidence

- **Spot price estimates**: Prices fluctuate and the 50-60% discount assumed may not hold for r7a.2xlarge in us-east-1 at time of execution. The cost estimate could be off by 30-50%.
- **NCBI SRA S3 mirror completeness**: The recommendation to use `s3://sra-pub-run-odp/` assumes all 7,250 target SRA files are available there. This has not been verified.
- **Early stopping threshold calibration**: The 30% threshold is from the papers but was calibrated on a different sample set. For the specific 20 tissues in this atlas, the optimal threshold may differ. Some tissues (e.g., immune cells with high immunoglobulin expression) may have inherently different mapping profiles.
- **DESeq2 at scale**: Whether DESeq2's size factor estimation remains numerically stable when processing 200 samples from heterogeneous sources (different library prep protocols, sequencing depths) per tissue has not been validated. Alternative normalization methods (e.g., TMM from edgeR) may be more robust for this use case.
- **EBS snapshot restore performance**: The claim that 29.5 GiB restores in seconds assumes the snapshot data is fully initialized. New EBS volumes from snapshots undergo lazy loading, which can have high first-access latency. Enabling EBS fast snapshot restore ($0.075/AZ/hr/snapshot) would guarantee performance but adds cost.

### 3. Suggestions for Other Analytical Perspectives

- **A bioinformatics domain expert** should evaluate: the appropriateness of the tissue categories, the mapping rate thresholds, whether STAR+GeneCounts vs Salmon pseudo-alignment would produce a more useful atlas, and the DESeq2 normalization strategy for a multi-study atlas.
- **A cloud cost optimization specialist** should evaluate: reserved instance commitments vs spot for predictable workloads, GP3 vs GP2 vs io2 for the EBS volumes, S3 Intelligent-Tiering for long-term result storage, and whether Graviton-based instances (r7g) could offer better price-performance.
- **A reliability/SRE perspective** should evaluate: monitoring and alerting thresholds, runbook for common failure scenarios, the operational burden of managing 50 spot instances simultaneously, and whether AWS Batch or Step Functions would provide better operational visibility with less custom code.
- **A security reviewer** should evaluate: IAM least-privilege policies, encryption at rest and in transit, whether processed data should be in a VPC without internet access (using VPC endpoints for S3/SQS/DynamoDB), and audit logging requirements.
