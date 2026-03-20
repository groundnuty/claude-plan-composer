# Plan

## AWS-Based RNA-seq Pipeline for Building a Human Transcriptomics Atlas

### Performance-Focused Implementation Plan

---

## 1. Architecture Overview

The pipeline migrates a SLURM-based HPC workflow to AWS, processing ~7,250 paired-end RNA-seq samples from the NCBI SRA across 20 human tissue types. The architecture uses **AWS Batch** for orchestration, **Amazon S3** for durable storage, and **Amazon EC2** instances with local NVMe storage for compute-intensive alignment.

### High-Level Data Flow

```
SRA (us-east-1)
    │
    ▼
┌──────────────────┐    ┌──────────────────┐    ┌──────────────────┐    ┌──────────────────┐
│ Stage 0           │    │ Stage 1           │    │ Stage 2           │    │ Stage 3           │
│ STAR Index Build  │───▶│ Download+Convert  │───▶│ STAR Alignment    │───▶│ DESeq2 Normalize  │
│ (one-time)        │    │ (per sample)      │    │ (per sample)      │    │ (per tissue)      │
└──────────────────┘    └──────────────────┘    └──────────────────┘    └──────────────────┘
    │                        │                        │                        │
    ▼                        ▼                        ▼                        ▼
  S3: index/               S3: fastq/               S3: counts/             S3: atlas/
  (~30 GB)                 (transient)              (gene count TSVs)       (normalized matrices)
```

---

## 2. Pipeline Orchestration

### 2.1 Orchestration Engine: AWS Step Functions + AWS Batch

**AWS Step Functions** coordinates the pipeline DAG; **AWS Batch** manages job scheduling, retry logic, and EC2 fleet provisioning.

| Component | Role |
|---|---|
| Step Functions state machine | Top-level DAG: index build → fan-out per-sample processing → fan-in per-tissue normalization |
| AWS Batch job queues | Separate queues for download, alignment, and normalization jobs with distinct compute environments |
| DynamoDB tracking table | Per-sample status (PENDING → DOWNLOADING → ALIGNING → COUNTED → NORMALIZED / FAILED) with mapping rate and error metadata |

### 2.2 Job Dependency Model

```
Stage 0: genomeGenerate (one-time, ~45 min)
    │
    ▼
Stage 1+2 per sample (7,250× parallel, up to concurrency cap):
    Download+Convert → STAR Alignment → Upload counts to S3
    │
    ▼
Stage 3 per tissue (20× parallel, after all samples for that tissue complete):
    DESeq2 normalization → Upload matrices to S3
```

**Key design decision — fused Stage 1+2**: Download and alignment run on the **same instance** in sequence, communicating via local NVMe disk rather than S3 round-trips. This eliminates a ~2.35 TB/tissue S3 write-then-read cycle for FASTQ intermediates, saving both time and egress cost. Each fused job:
1. `prefetch` → local NVMe (~2–30 GB SRA file)
2. `fasterq-dump` → local NVMe (FASTQ, ~3–10× expansion → 0.6–300 GB)
3. STAR alignment from local FASTQ → gene counts (~1 KB TSV)
4. Upload only the small `ReadsPerGene.out.tab` file to S3
5. Delete all intermediates from local disk

### 2.3 Concurrency Management

| Parameter | Value | Rationale |
|---|---|---|
| Max concurrent alignment jobs | 50–100 | Balance throughput vs. vCPU service quota (default 1,600 On-Demand vCPUs in a region); each job uses 12 vCPUs |
| Max concurrent download jobs | (fused with alignment) | SRA throughput from AWS us-east-1 is high; network is not the bottleneck |
| AWS Batch array jobs | Groups of 400 per tissue | Simplifies submission; Batch handles internal scheduling |
| Step Functions Map state | `maxConcurrency: 100` | Controls fan-out to stay within Batch queue limits |

### 2.4 Performance Analysis: Throughput and Time Estimates

**Per-sample timing (fused Stage 1+2):**

| Sub-step | Duration (typical) | Duration (large sample, 30 GB) |
|---|---|---|
| `prefetch` | 1–3 min | 5–10 min |
| `fasterq-dump` (12 threads) | 2–5 min | 15–25 min |
| STAR index load into RAM | 5–8 min | 5–8 min (constant) |
| STAR alignment (12 threads) | 5–20 min | 30–60 min |
| **Total per sample** | **13–36 min** | **55–103 min** |

**⚠️ Critical bottleneck — STAR genome index load time**: The STAR genome index (~30 GB) must be loaded into RAM before each alignment job begins. At 5–8 minutes per job, this represents 14–60% of per-sample wall time. This is the single largest source of wasted compute in the pipeline.

**Mitigation strategies for index load overhead:**
1. **Shared memory / tmpfs on multi-job instances**: Run multiple alignment jobs sequentially on the same instance to amortize index load. After the first load, STAR can use `--genomeLoad LoadAndKeep` to share the index across runs via shared memory. Process 5–10 samples per instance before termination.
2. **Pre-warm AMI with index in ramdisk**: Build a custom AMI that loads the STAR index from an EBS snapshot into `/dev/shm` at boot. Reduces per-instance amortized load to ~1 min across multiple samples.
3. **EBS io2 with high IOPS**: A 30 GB io2 volume at 64,000 IOPS can deliver sequential reads at ~2 GB/s, potentially reducing index load to ~15s. However, STAR's index load is partially CPU-bound (memory mapping), so the real improvement may be modest (~3 min).

**Recommendation**: Use strategy (1) — batch 5–10 samples per instance with `--genomeLoad LoadAndKeep`. This reduces effective index overhead to ~1 min/sample.

**End-to-end throughput at 80 concurrent jobs, 7 samples/instance:**

| Metric | Value |
|---|---|
| Effective per-sample time (amortized) | ~20 min average |
| Samples per hour (80 instances) | ~1,680 |
| Total alignment wall time | ~4.3 hours |
| Stage 3 (DESeq2, 20 tissues) | ~1–2 hours (parallel) |
| **Total pipeline wall time** | **~6–8 hours** |

### 2.5 Scalability Ceilings and Bottlenecks

| Bottleneck | Trigger | Impact | Mitigation |
|---|---|---|---|
| EC2 vCPU service quota | Default 1,600 On-Demand vCPUs | Max ~133 concurrent r5d.4xlarge jobs | Request quota increase to 5,000+; use Spot for up to 80% of jobs |
| SRA download bandwidth | >200 concurrent prefetch connections | NCBI may throttle; increased timeouts | Stagger downloads; use `prefetch --max-size 40G` with retry |
| STAR index load per job | Every new instance/job loads 30 GB into RAM | 5–8 min overhead × 7,250 samples = ~600–970 wasted instance-hours if not batched | Batch samples per instance (see §2.4) |
| S3 request rate | >5,500 PUT/s per prefix | Unlikely at this scale (~7,250 total uploads) | Use hashed prefixes if scaling beyond 100K samples |
| Step Functions history | >25,000 events per execution | State machine execution fails | Use nested/child state machines per tissue |
| NVMe local disk capacity | Sample FASTQ > 300 GB (30 GB SRA × 10× expansion) | Disk full, job fails | r5d.4xlarge has 2×300 GB NVMe; RAID-0 gives 600 GB; sufficient for all samples |

---

## 3. Resource Management

### 3.1 Compute Environment Sizing

| Stage | Instance Type | vCPUs | RAM | Local Storage | Justification |
|---|---|---|---|---|---|
| Stage 0: Index build | r5.4xlarge | 16 | 128 GB | EBS gp3 500 GB | STAR genomeGenerate needs ~100 GB RAM; one-time job |
| Stage 1+2: Download + Align | r5d.4xlarge | 16 | 128 GB | 2×300 GB NVMe | STAR needs ~32 GB RAM for genome index + working memory; NVMe for fast local I/O; 12 threads for STAR |
| Stage 3: DESeq2 | r5.xlarge | 4 | 32 GB | EBS gp3 50 GB | DESeq2 normalizing ~200–400 samples needs ~8–16 GB RAM |

**Why r5d.4xlarge for alignment (not r5.4xlarge)?** The `d` suffix provides local NVMe instance storage. FASTQ files from `fasterq-dump` can be 3–10× the compressed SRA size. Writing 60–300 GB of FASTQ to EBS would cost $0.08/GB-month and add I/O latency. Local NVMe is free, ephemeral (auto-cleaned), and delivers ~1.5 GB/s sequential write throughput.

**Why not larger instances?** Going to r5d.12xlarge (48 vCPUs, 384 GB) would allow running 3–4 STAR jobs simultaneously with shared index, but STAR's multi-threaded scaling plateaus at ~12 threads. The optimal strategy is 12 threads per STAR run with sequential batching on r5d.4xlarge to amortize index load.

**Why not smaller instances?** STAR's genome index for GRCh38 (all contigs) requires ~32 GB RAM. The original SLURM scripts request 180 GB for alignment. r5d.2xlarge (64 GB) would work but leaves little headroom for `fasterq-dump` memory usage alongside STAR. r5d.4xlarge at 128 GB provides comfortable margin.

### 3.2 Spot Instance Strategy

| Instance Type | On-Demand Price (us-east-1) | Typical Spot Price | Spot Savings |
|---|---|---|---|
| r5d.4xlarge | $1.152/hr | ~$0.35–0.50/hr | 57–70% |

**Spot configuration:**
- Use Spot for 80% of alignment jobs (capacity-optimized allocation strategy)
- On-Demand for 20% to guarantee forward progress
- Enable Batch managed compute environment with `SPOT` and `ON_DEMAND` allocation strategies
- Spot interruption handling: Batch automatically retries interrupted jobs on new instances

### 3.3 Storage Provisioning

| Storage Tier | Capacity | Lifecycle | Cost |
|---|---|---|---|
| S3: `s3://atlas-pipeline/index/` | ~30 GB | Permanent (for reruns) | $0.69/mo |
| S3: `s3://atlas-pipeline/counts/` | ~50 MB (7,250 × ~7 KB) | Permanent | negligible |
| S3: `s3://atlas-pipeline/atlas/` | ~200 MB (20 tissue matrices) | Permanent | negligible |
| S3: `s3://atlas-pipeline/logs/` | ~500 MB | 90-day lifecycle rule | negligible |
| Local NVMe (per instance) | 600 GB (RAID-0) | Ephemeral | $0 (included) |
| EBS for index build | 500 GB gp3 | Deleted after build | ~$0.80 (1 hour) |

**Key insight**: By fusing download+alignment and using local NVMe, the pipeline avoids storing ~50–100 TB of intermediate FASTQ data on S3. This is the single largest cost savings in the architecture.

---

## 4. Detailed Stage Specifications

### 4.1 Stage 0: STAR Genome Index Generation (One-Time)

**Docker container**: `star-index-builder`

```bash
STAR --runThreadN 16 \
     --runMode genomeGenerate \
     --genomeDir /index \
     --genomeFastaFiles /ref/Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile /ref/Homo_sapiens.GRCh38.110.gtf \
     --limitGenomeGenerateRAM 120000000000
```

**Note**: The original SLURM script (`star_index.slurm`) omits `--sjdbGTFfile`, which means STAR won't produce gene-level counts. The `--sjdbGTFfile` parameter is **required** for `--quantMode GeneCounts` to work in Stage 2.

**Timing**: ~30–45 minutes on r5.4xlarge with 16 threads.

**Output**: Upload index directory (~30 GB) to `s3://atlas-pipeline/index/`.

### 4.2 Stage 1+2: Download, Convert, and Align (Per Sample)

**Docker container**: `star-aligner` (includes SRA Toolkit + STAR + awscli)

Each job receives a single SRA accession ID as input. The wrapper script:

```bash
#!/bin/bash
set -euo pipefail

SRA_ID=$1
TISSUE=$2
WORK_DIR=/local/nvme  # NVMe mount point
INDEX_DIR=/local/nvme/star_index
COUNTS_DIR=$WORK_DIR/counts

# Setup NVMe RAID-0
mdadm --create /dev/md0 --level=0 --raid-devices=2 /dev/nvme1n1 /dev/nvme2n1
mkfs.xfs /dev/md0
mount /dev/md0 $WORK_DIR

# Download STAR index from S3 (or use shared memory if batching)
if [ ! -d "$INDEX_DIR" ]; then
    aws s3 cp --recursive s3://atlas-pipeline/index/ $INDEX_DIR/
fi

# Stage 1: Download and convert
prefetch --max-size 40G -O $WORK_DIR $SRA_ID
fasterq-dump --split-files --threads 12 --temp $WORK_DIR/tmp \
    -O $WORK_DIR/fastq $WORK_DIR/$SRA_ID/$SRA_ID.sra

# Check FASTQ files exist
if [ ! -f "$WORK_DIR/fastq/${SRA_ID}_1.fastq" ] || \
   [ ! -f "$WORK_DIR/fastq/${SRA_ID}_2.fastq" ]; then
    echo "ERROR: FASTQ conversion failed for $SRA_ID" >&2
    # Report to DynamoDB
    aws dynamodb update-item --table-name atlas-tracking \
        --key "{\"sample_id\": {\"S\": \"$SRA_ID\"}}" \
        --update-expression "SET #s = :s, error_msg = :e" \
        --expression-attribute-names '{"#s": "status"}' \
        --expression-attribute-values '{":s": {"S": "FAILED_DOWNLOAD"}, ":e": {"S": "FASTQ files not created"}}'
    exit 1
fi

# Remove SRA file to free space
rm -rf $WORK_DIR/$SRA_ID

# Stage 2: Alignment with gene counting
STAR --runThreadN 12 \
     --genomeDir $INDEX_DIR \
     --readFilesIn $WORK_DIR/fastq/${SRA_ID}_1.fastq \
                   $WORK_DIR/fastq/${SRA_ID}_2.fastq \
     --quantMode GeneCounts \
     --outSAMtype None \
     --outFileNamePrefix $WORK_DIR/star_out/${SRA_ID}_

# Note: --outSAMtype None skips BAM output (not needed for counting)
# This saves ~80% disk and ~30% runtime vs. BAM SortedByCoordinate

# Extract mapping rate from STAR Log.final.out
MAPPING_RATE=$(grep "Uniquely mapped reads %" \
    $WORK_DIR/star_out/${SRA_ID}_Log.final.out | awk '{print $NF}' | tr -d '%')

# Upload gene counts and log
aws s3 cp $WORK_DIR/star_out/${SRA_ID}_ReadsPerGene.out.tab \
    s3://atlas-pipeline/counts/$TISSUE/$SRA_ID/
aws s3 cp $WORK_DIR/star_out/${SRA_ID}_Log.final.out \
    s3://atlas-pipeline/logs/$TISSUE/$SRA_ID/

# Update tracking table
aws dynamodb update-item --table-name atlas-tracking \
    --key "{\"sample_id\": {\"S\": \"$SRA_ID\"}}" \
    --update-expression "SET #s = :s, mapping_rate = :m, tissue = :t" \
    --expression-attribute-names '{"#s": "status"}' \
    --expression-attribute-values "{\":s\": {\"S\": \"COUNTED\"}, \":m\": {\"N\": \"$MAPPING_RATE\"}, \":t\": {\"S\": \"$TISSUE\"}}"

# Cleanup (NVMe is ephemeral, but good practice for batched mode)
rm -rf $WORK_DIR/fastq $WORK_DIR/star_out
```

**Performance note on `--outSAMtype None`**: The original SLURM script uses `--outSAMtype BAM SortedByCoordinate`, which produces large BAM files (10–50 GB) and requires additional RAM for sorting. Since we only need gene counts (not BAM files), using `--outSAMtype None` eliminates this overhead entirely. This reduces per-sample runtime by ~30% and disk usage by ~80%.

### 4.3 Multi-Sample Batching on a Single Instance

To amortize the STAR index load overhead, each instance processes multiple samples:

```bash
#!/bin/bash
# Wrapper for processing N samples on one instance
SAMPLE_LIST=$1  # File with SRA_ID\tTISSUE lines

# Load index into shared memory (once)
STAR --genomeDir $INDEX_DIR --genomeLoad LoadAndExit

# Process each sample
while IFS=$'\t' read -r SRA_ID TISSUE; do
    process_sample.sh $SRA_ID $TISSUE  # Uses --genomeLoad LoadAndKeep
done < "$SAMPLE_LIST"

# Remove from shared memory
STAR --genomeDir $INDEX_DIR --genomeLoad Remove
```

With `--genomeLoad LoadAndKeep`, the index remains in shared memory across runs. This changes the cost model:

| Samples/instance | Index load overhead/sample | Effective throughput improvement |
|---|---|---|
| 1 | 5–8 min (100%) | baseline |
| 5 | 1–1.6 min (20%) | ~25% faster |
| 10 | 0.5–0.8 min (10%) | ~30% faster |

### 4.4 Stage 3: DESeq2 Normalization (Per Tissue)

**Docker container**: `deseq2-normalizer` (R with DESeq2, tximport, dplyr)

Triggered per tissue after all samples reach COUNTED or FAILED status. Queries DynamoDB for samples with `status=COUNTED` and `mapping_rate >= threshold`.

```r
library(DESeq2)
library(dplyr)

args <- commandArgs(trailingOnly = TRUE)
tissue <- args[1]
counts_dir <- args[2]  # Downloaded from S3
output_dir <- args[3]
min_mapping_rate <- as.numeric(args[4])  # e.g., 70

# Load sample metadata from DynamoDB export
samples <- read.csv(file.path(counts_dir, "sample_metadata.csv"))
samples <- samples %>% filter(mapping_rate >= min_mapping_rate)

# Read STAR ReadsPerGene.out.tab files (column 2 = unstranded counts)
count_files <- file.path(counts_dir, samples$sample_id,
                         paste0(samples$sample_id, "_ReadsPerGene.out.tab"))
count_list <- lapply(count_files, function(f) {
    d <- read.table(f, header = FALSE, skip = 4)  # Skip STAR summary rows
    setNames(d$V2, d$V1)
})
count_matrix <- do.call(cbind, count_list)
colnames(count_matrix) <- samples$sample_id

# DESeq2 normalization
coldata <- data.frame(row.names = samples$sample_id,
                      tissue = rep(tissue, nrow(samples)))
dds <- DESeqDataSetFromMatrix(countData = count_matrix,
                               colData = coldata,
                               design = ~ 1)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

# Export
write.table(normalized_counts,
            file = file.path(output_dir, paste0(tissue, "_normalized_counts.tsv")),
            sep = "\t", quote = FALSE, col.names = NA)
```

**Timing**: DESeq2 `estimateSizeFactors` on a 60,000 genes × 200 samples matrix takes ~2–5 minutes on an r5.xlarge. All 20 tissues can be processed in parallel in ~5 minutes.

---

## 5. Error Handling and Resilience

### 5.1 Error Classification and Response

| Error Type | Detection Method | Response | Max Retries |
|---|---|---|---|
| Download failure (network) | `prefetch` non-zero exit | Exponential backoff retry | 3 |
| Download failure (file not found) | `prefetch` error code | Mark FAILED, skip | 0 |
| FASTQ conversion failure | Missing output files | Retry with `--force` flag | 2 |
| STAR alignment crash (OOM) | Exit code 137/OOM signal | Retry on larger instance (r5d.8xlarge) | 1 |
| STAR low mapping rate | Parse `Log.final.out` | Mark LOW_QUALITY, include in counts but flag | 0 |
| STAR zero output | Missing ReadsPerGene file | Mark FAILED | 1 |
| Spot interruption | 2-min warning signal | AWS Batch auto-retries on new instance | 3 |
| S3 upload failure | aws cli non-zero exit | Retry | 3 |
| DESeq2 failure | R non-zero exit | Alert; investigate manually | 0 |

### 5.2 Quality Filtering

Quality filtering operates at two checkpoints:

**Checkpoint 1 — Post-alignment (automated):**
- Parse `Log.final.out` for "Uniquely mapped reads %"
- Threshold: **≥ 60% uniquely mapped reads** (typical for good human RNA-seq; below 50% strongly suggests contamination, non-human origin, or degraded library)
- Samples below threshold: flagged `LOW_QUALITY` in DynamoDB but counts are still stored (for potential re-evaluation)

**Checkpoint 2 — Pre-normalization (configurable):**
- DESeq2 stage filters to samples with `mapping_rate >= 70%` by default
- Additionally exclude samples where total assigned reads < 1 million (insufficient depth)
- Per-tissue minimum: require ≥ 100 passing samples before running normalization; if fewer, alert for manual review

### 5.3 Idempotency

All jobs are idempotent: re-running a sample overwrites the same S3 key. The DynamoDB tracking table enables:
- **Resume from failure**: Query for samples with `status != COUNTED` and resubmit only those
- **Incremental updates**: Add new SRA accessions and process only new samples

---

## 6. Index Distribution Strategy

The STAR genome index (~30 GB) is the most critical shared resource. Three distribution strategies, compared:

| Strategy | First-job latency | Per-job overhead | Cost | Complexity |
|---|---|---|---|---|
| **A. S3 download per instance** | ~3–5 min (S3 → NVMe) | 0 if batching | S3 GET costs (~$0.03/instance) | Low |
| B. EBS snapshot pre-loaded | ~1–2 min (EBS attach) | 0 | $2.40/mo for 30 GB snapshot | Medium |
| C. Amazon FSx for Lustre | ~0 (shared filesystem) | ~0 | $140/TB/mo × 0.03 TB = $4.20/mo + provisioning | High |
| D. Custom AMI with index baked in | ~0 (already on disk at boot) | 0 | AMI storage (~$0.05/GB/mo × 30 GB = $1.50/mo) | Medium |

**Recommendation: Strategy A (S3 download) with multi-sample batching.** At 80 instances processing 7–10 samples each, the S3 download happens ~725–1,036 times. At ~$0.03/download and 3–5 min latency amortized over 7–10 samples, this is the simplest and most cost-effective approach. The ~3 min S3 download time is comparable to EBS attachment time and requires no infrastructure setup.

For future runs at >50,000 samples, Strategy D (baked AMI) becomes worthwhile.

---

## 7. Data Flow and Storage Lifecycle

### 7.1 Per-Sample Data Flow

```
 SRA Archive (us-east-1)
       │ prefetch (1–30 GB compressed)
       ▼
 NVMe: /{SRA_ID}/{SRA_ID}.sra
       │ fasterq-dump (3–10× expansion)
       ▼
 NVMe: /fastq/{SRA_ID}_1.fastq, {SRA_ID}_2.fastq (0.6–300 GB)
       │ [delete .sra to reclaim space]
       │ STAR alignment (~5–20 min)
       ▼
 NVMe: /star_out/{SRA_ID}_ReadsPerGene.out.tab (~7 KB)
 NVMe: /star_out/{SRA_ID}_Log.final.out (~2 KB)
       │ aws s3 cp
       ▼
 S3:   counts/{tissue}/{SRA_ID}/ReadsPerGene.out.tab
 S3:   logs/{tissue}/{SRA_ID}/Log.final.out
       │ [NVMe auto-cleaned on instance termination]
```

### 7.2 Storage Sizing for Peak Load

**Worst case per instance**: A single 30 GB SRA file expanding to ~300 GB FASTQ, plus 30 GB STAR index in RAM/shared memory:
- NVMe needed: 30 GB (SRA) + 300 GB (FASTQ) + 30 GB (index copy on disk) = 360 GB
- Available on r5d.4xlarge: 2×300 GB NVMe in RAID-0 = 600 GB ✅

**Optimization**: Delete the SRA file before STAR starts (after FASTQ conversion completes), reducing peak to 300 GB + 30 GB = 330 GB.

### 7.3 Cleanup Strategy

| Data | When to Delete | How |
|---|---|---|
| Local SRA files | After FASTQ conversion | In job script (`rm -rf`) |
| Local FASTQ files | After STAR produces counts | In job script (`rm -rf`) |
| Local STAR output | After S3 upload confirmed | In job script (`rm -rf`) |
| All local data | Instance termination | Automatic (NVMe is ephemeral) |
| S3 logs | After 90 days | S3 lifecycle policy |
| S3 counts | Retained indefinitely | For atlas reruns |
| DynamoDB tracking | Retained indefinitely | For audit and reruns |

---

## 8. Cost Estimation

### 8.1 Compute Costs

**Stage 0 — Index Generation:**

| Resource | Duration | Cost |
|---|---|---|
| r5.4xlarge (On-Demand) | 1 hour | $1.01 |
| EBS gp3 500 GB | 1 hour | $0.06 |
| **Subtotal** | | **$1.07** |

**Stage 1+2 — Download + Alignment (7,250 samples):**

Assuming multi-sample batching (7 samples/instance, ~2.5 hours/instance including index load):

| Scenario | Instances | Hours/Instance | Total Instance-Hours | $/hr | Cost |
|---|---|---|---|---|---|
| 100% On-Demand (r5d.4xlarge) | 1,036 | 2.5 | 2,590 | $1.152 | $2,984 |
| 80% Spot + 20% On-Demand | 1,036 | 2.5 | 2,590 | ~$0.51 avg | $1,321 |
| **Recommended (80/20 Spot)** | | | | | **$1,321** |

**Stage 3 — DESeq2 Normalization:**

| Resource | Instances | Duration | Cost |
|---|---|---|---|
| r5.xlarge (On-Demand) × 20 | 20 | 0.25 hr | $1.26 |

### 8.2 Storage Costs

| Resource | Size | Duration | Monthly Cost |
|---|---|---|---|
| S3: STAR index | 30 GB | Ongoing | $0.69 |
| S3: Gene counts | 50 MB | Ongoing | $0.001 |
| S3: Normalized matrices | 200 MB | Ongoing | $0.005 |
| S3: Logs | 500 MB | 90 days | $0.01 |
| DynamoDB (on-demand) | ~7,250 items | Ongoing | <$1/mo |
| **Monthly storage total** | | | **<$2/mo** |

### 8.3 Data Transfer Costs

| Transfer | Volume | Cost |
|---|---|---|
| SRA → EC2 (same region, us-east-1) | ~17 TB | $0 (free within region) |
| S3 uploads (counts + logs) | ~100 MB | negligible |
| S3 → EC2 (DESeq2 reads counts) | ~50 MB | negligible |

### 8.4 Total Cost Summary

| Component | Cost |
|---|---|
| Compute (Spot-optimized) | $1,321 |
| Compute (On-Demand fallback) | $2,984 |
| Storage (first month) | $2 |
| Data transfer | $0 |
| AWS Batch / Step Functions | <$5 |
| DynamoDB | <$1 |
| **Total (Spot-optimized)** | **~$1,330** |
| **Total (On-Demand)** | **~$2,990** |

### 8.5 Cost Sensitivity Analysis

| Variable | Impact |
|---|---|
| Spot price spike (+50%) | Total increases by ~$400 |
| Larger average sample size (5 GB → 10 GB) | ~20% longer per-sample → ~$1,600 total |
| No multi-sample batching (1 sample/instance) | Index load overhead increases total by ~40% → ~$1,860 |
| Using r5d.2xlarge instead (64 GB) | ~15% cheaper per-hour but tighter memory → risk of OOM → not recommended |

---

## 9. Testing Approach

### 9.1 Phase 1 — Single-Sample Smoke Test (1 hour)

**Goal**: Verify end-to-end data flow with one known-good sample.

1. Select one well-characterized SRA accession (e.g., from ENCODE, known human liver RNA-seq)
2. Run Stage 0 (index build) — verify index uploads to S3
3. Run fused Stage 1+2 manually on an r5d.4xlarge — verify:
   - `prefetch` downloads successfully
   - `fasterq-dump` produces paired FASTQ files
   - STAR produces `ReadsPerGene.out.tab` with non-zero counts
   - Mapping rate is > 70%
   - Counts file uploads to S3
4. Run Stage 3 with a single sample (degenerate normalization) — verify R script runs without error
5. **Record timing benchmarks** for each sub-step

### 9.2 Phase 2 — Small-Scale Integration Test (2–4 hours)

**Goal**: Validate orchestration, error handling, and multi-sample batching.

1. Select 20 samples: 10 known-good (diverse tissues) + 5 known-problematic (small files, potentially non-human) + 5 large files (>10 GB)
2. Deploy full AWS Batch + Step Functions infrastructure via CloudFormation/Terraform
3. Submit all 20 samples through the pipeline
4. Verify:
   - Correct parallel execution (jobs run concurrently up to limit)
   - Proper retry behavior (introduce artificial failures)
   - DynamoDB tracking updates correctly
   - Quality filtering correctly flags low-mapping-rate samples
   - Failed jobs don't block pipeline progress
   - NVMe disk cleanup works (no accumulation)
5. **Validate multi-sample batching**: Run 5 samples on one instance with `--genomeLoad LoadAndKeep` and compare total time to 5 individual instances
6. **Measure actual resource utilization**: CloudWatch metrics for CPU, memory, disk I/O

### 9.3 Phase 3 — Single-Tissue Pilot (4–8 hours)

**Goal**: Process one complete tissue type at scale.

1. Select one tissue with ~400 candidate samples (e.g., "liver tissues")
2. Run full pipeline end-to-end
3. Verify:
   - At least 100 samples pass quality filtering
   - DESeq2 normalization produces a valid matrix
   - Size factors are reasonable (0.5–2.0 for most samples; outliers flagged)
   - Gene count distributions are biologically plausible
4. **Measure and record**:
   - Actual per-sample timing distribution (P50, P95, P99)
   - Spot interruption rate
   - Failure rate by category
   - Total cost for one tissue
5. Use results to refine concurrency limits, instance sizing, and cost estimates

### 9.4 Phase 4 — Full-Scale Execution

1. Submit all 20 tissues
2. Monitor via CloudWatch dashboard:
   - Jobs in progress / completed / failed
   - Instance count and Spot availability
   - DynamoDB write throughput
3. Daily check: ensure forward progress, investigate stuck jobs

---

## 10. Infrastructure as Code

### 10.1 Key AWS Resources

```yaml
Resources:
  # ECR Repositories
  StarAlignerRepo:        # Docker image with SRA Toolkit + STAR + awscli
  DESeq2NormalizerRepo:   # Docker image with R + DESeq2

  # AWS Batch
  AlignmentComputeEnv:
    Type: MANAGED
    InstanceTypes: [r5d.4xlarge]
    AllocationStrategy: SPOT_CAPACITY_OPTIMIZED
    MinvCpus: 0
    MaxvCpus: 1600           # Up to 100 instances × 16 vCPUs
    SpotIamFleetRole: ...

  NormalizationComputeEnv:
    Type: MANAGED
    InstanceTypes: [r5.xlarge]
    AllocationStrategy: BEST_FIT
    MinvCpus: 0
    MaxvCpus: 80

  AlignmentJobQueue:
    ComputeEnvironments:
      - AlignmentComputeEnv (Spot, priority 1)
      - AlignmentOnDemandEnv (On-Demand, priority 2)

  AlignmentJobDefinition:
    Container:
      Image: !Ref StarAlignerRepo
      Vcpus: 12
      Memory: 120000          # 120 GB (leave headroom on 128 GB instance)
      Volumes:
        - Host: { SourcePath: /local/nvme }
      MountPoints:
        - ContainerPath: /local/nvme

  # DynamoDB
  TrackingTable:
    KeySchema: sample_id (S)
    BillingMode: PAY_PER_REQUEST
    GSI: tissue-status-index (tissue + status)

  # Step Functions
  PipelineStateMachine:
    # Map state iterates over tissues
    # Nested map state iterates over sample batches
    # Wait + poll for tissue completion before normalization

  # S3
  PipelineBucket:
    LifecycleRules:
      - Prefix: logs/
        ExpirationDays: 90
```

### 10.2 Docker Images

**star-aligner (Dockerfile):**
```dockerfile
FROM ubuntu:22.04
RUN apt-get update && apt-get install -y \
    wget curl unzip mdadm xfsprogs awscli \
    && rm -rf /var/lib/apt/lists/*
# SRA Toolkit
RUN wget -q https://ftp-trace.ncbi.nlm.nih.gov/sra/sdk/3.0.7/sratoolkit.3.0.7-ubuntu64.tar.gz \
    && tar xzf sratoolkit.3.0.7-ubuntu64.tar.gz \
    && mv sratoolkit.3.0.7-ubuntu64/bin/* /usr/local/bin/
# STAR
RUN wget -q https://github.com/alexdobin/STAR/releases/download/2.7.11b/STAR_2.7.11b.zip \
    && unzip STAR_2.7.11b.zip \
    && mv STAR-2.7.11b/Linux_x86_64_static/STAR /usr/local/bin/
COPY process_sample.sh /usr/local/bin/
COPY batch_wrapper.sh /usr/local/bin/
ENTRYPOINT ["batch_wrapper.sh"]
```

---

## 11. Monitoring and Observability

### 11.1 CloudWatch Dashboard

| Metric | Source | Alert Threshold |
|---|---|---|
| Jobs completed / failed | AWS Batch | Failure rate > 15% |
| Active instances | Batch compute env | Drops to 0 unexpectedly |
| Spot interruption rate | EC2 events | > 20% within 1 hour |
| DynamoDB write throttle | DynamoDB metrics | Any throttle events |
| S3 upload errors | Custom metric | > 0 |
| Per-tissue completion % | DynamoDB query | Stalled for > 2 hours |

### 11.2 Per-Sample Logging

Each job writes structured JSON logs to CloudWatch Logs:

```json
{
  "sample_id": "SRR13696760",
  "tissue": "liver tissues",
  "stage": "alignment",
  "star_version": "2.7.11b",
  "uniquely_mapped_pct": 82.3,
  "multi_mapped_pct": 8.1,
  "unmapped_pct": 9.6,
  "total_reads": 45000000,
  "wall_time_seconds": 720,
  "index_load_seconds": 45,
  "instance_type": "r5d.4xlarge",
  "spot": true
}
```

---

## 12. Performance Summary and Risk Matrix

### 12.1 Expected Performance Profile

| Metric | Expected Value | Confidence |
|---|---|---|
| End-to-end wall time | 6–8 hours | Medium (depends on Spot availability) |
| Per-sample median time | 15–20 min (batched) | High |
| Per-sample P99 time | 90–120 min (largest files) | Medium |
| Sample failure rate | 5–15% | Medium (SRA data quality varies) |
| Passing samples per tissue | 100–300 | Medium |
| Total compute cost | $1,300–$1,500 (Spot) | Medium |
| Total compute cost | $2,800–$3,200 (On-Demand) | High |

### 12.2 Risk Matrix

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Spot capacity unavailable for r5d.4xlarge | Medium | High (pipeline stalls) | Fall back to On-Demand queue; diversify to r5d.2xlarge, r5dn.4xlarge, r6id.4xlarge |
| NCBI SRA throttles downloads | Low | Medium (slower throughput) | Rate-limit concurrent prefetch; spread over time; use NCBI API key |
| >50% samples fail quality filter for a tissue | Low | High (insufficient atlas coverage) | Relax mapping rate threshold to 50%; sample more accessions from SRA |
| STAR OOM on large samples | Low | Low (retry handles) | Auto-escalate to r5d.8xlarge on OOM retry |
| NVMe disk full on largest sample | Very Low | Low (job fails, retries) | RAID-0 provides 600 GB; largest expected FASTQ is ~300 GB; safe margin |
| Step Functions event limit | Low | Medium | Partition into per-tissue child state machines |
| Cost overrun from runaway retries | Low | Medium | Set max retry = 3; budget alert at $2,000 |

### 12.3 Missing Benchmarks to Collect During Testing

The following values are assumed in this plan and should be measured during Phase 2–3 testing:

1. **Actual STAR index load time** on r5d.4xlarge from NVMe (assumed 5–8 min; may be faster)
2. **Actual `fasterq-dump` expansion ratio** across sample distribution (assumed 3–10×; affects disk sizing)
3. **Actual Spot interruption rate** for r5d.4xlarge in us-east-1 (assumed <10%)
4. **Actual `--genomeLoad LoadAndKeep` shared memory overhead** (assumed no additional RAM beyond the 32 GB index)
5. **Actual mapping rate distribution** across SRA samples (assumed >60% for 85%+ of samples)
6. **Network throughput from SRA** under concurrent load (assumed >500 MB/s aggregate)
7. **DESeq2 memory footprint** with 400 samples × 60,000 genes (assumed <16 GB)

---

## 13. Comparison with Original SLURM Pipeline

| Aspect | Original SLURM | AWS Pipeline |
|---|---|---|
| Orchestration | Manual `for` loop + `sbatch` | Step Functions + Batch (automated) |
| Parallelism | Limited by cluster allocation | Elastic (0–100+ instances) |
| Memory per job | 180 GB (over-provisioned) | 120 GB (right-sized) |
| STAR output | BAM SortedByCoordinate | None (counts only) — 30% faster |
| STAR gene counting | Not enabled (missing `--quantMode GeneCounts` and `--sjdbGTFfile`) | Enabled |
| Index load | Shared filesystem (instant) | S3 download + shared memory batching (~1 min/sample amortized) |
| FASTQ conversion | `fastq-dump` (single-threaded) | `fasterq-dump` (multi-threaded, ~3× faster) |
| Error handling | Manual log inspection | Automated retry + DynamoDB tracking |
| Cost model | Fixed cluster allocation | Pay-per-use with Spot savings |
| Estimated wall time | Days (limited concurrent slots) | 6–8 hours |
