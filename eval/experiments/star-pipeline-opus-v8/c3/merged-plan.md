# Merged Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas: Implementation Plan

---

## 1. Executive Summary

This plan describes the migration of a SLURM-based RNA-seq pipeline to AWS for building a Transcriptomics Atlas across 20 human tissue types. The pipeline processes ~7,250 SRA files (~17 TB compressed) through three stages: SRA download/conversion, STAR alignment with gene counting, and DESeq2 normalization. The architecture uses EC2 Spot instances (r7a.2xlarge, 8 vCPU, 64 GiB RAM) in an AutoScaling Group, coordinated via SQS with a double-queue architecture, with an NFS-served STAR genome index, EBS local storage, DynamoDB for metadata tracking, and S3 for results. Key optimizations include early stopping of low-quality alignments (23% STAR time savings), Ensembl Release 111 genome index (29.5 GiB vs. 85 GiB for Release 108, yielding 12x faster alignment), `--outSAMtype None` to eliminate BAM I/O entirely, and 8-vCPU instances matched to STAR's scalability sweet spot. Estimated cost: ~$400–477 with Spot pricing and NAT Gateway optimization.

---

## 2. Justification: Why AWS — and Why Not Alternatives

### 2.1 Why AWS over other clouds

**Data locality is the primary driver.** The NCBI SRA repository is hosted on AWS in us-east-1. Processing 17 TB of input data in the same region eliminates cross-cloud egress fees ($0.09/GB on GCP/Azure = ~$1,530 for 17 TB) and reduces download latency from hours to minutes. This alone makes AWS the rational default.

**Serverless service comparison (evaluated in Kica et al., CCGrid 2025):**

| Service | Max RAM | Max Storage | Max Runtime | Can Run STAR? |
|---|---|---|---|---|
| AWS ECS + Fargate | 120 GB | Block (TB+) + Ephemeral (<200 GiB) | 14 days | Yes |
| AWS Lambda | 10 GB | NFS or object | 15 min | No |
| Google Cloud Run | 32 GiB | NFS or object | 1h / 7 days (preview) | Only small genomes |
| Azure Functions | 1.5 GB | NFS or object | 10 min | No |

**Important caveat:** This comparison covers only serverless offerings. GCP Compute Engine and Azure VMs were not benchmarked but can provision instances with 64+ GiB RAM and run STAR equivalently to EC2. The AWS choice is justified primarily by **SRA data locality**, not by compute capability exclusivity. If a future dataset resides in GCP or Azure, those platforms' VM-based compute would be equally viable — only the data transfer cost argument changes. [Source: critical-review]

**Recommendation:** Accept AWS as the correct choice for this specific dataset due to SRA co-location in us-east-1, but document that the architecture pattern (queue-driven autoscaling workers with NFS index) is portable to GCP Compute Engine or Azure VMs should data locality shift.

### 2.2 EC2 vs. ECS Fargate

Benchmarking from Kica et al. (CCGrid 2025) shows that processing 1,000 SRA files took 207h on Fargate vs. 138.6h on EC2 — a 49% overhead. Fargate uses older-generation CPUs (5th/6th gen AMD EPYC / Intel Xeon) with no user control over CPU model, and costs $127 vs. $96 for EC2. The Fargate experiment also had 11 out of 1,000 files fail due to insufficient memory at 48 GB RAM allocation.

**Verdict:** EC2 is the correct choice for this scale (~7,250 files). Fargate is a valid alternative for smaller incremental updates where operational simplicity outweighs cost.

### 2.3 Alternative Aligners: STAR vs. HISAT2 vs. Salmon

| Criterion | STAR | HISAT2 | Salmon |
|---|---|---|---|
| Memory requirement | ~32 GiB (index + working) | ~8 GiB | ~13 GiB |
| Accuracy | Higher for novel junctions | Good for known junctions | Transcript-level pseudo-alignment |
| Speed | Fastest per-read | Slower per-read | Dramatically faster |
| GeneCounts output | Built-in (`--quantMode GeneCounts`) | Requires separate featureCounts | Requires tximport |
| Cloud cost implication | Needs 64 GiB instance | Could use 16 GiB instance | Could use 16 GiB instance |

**STAR's accuracy advantage** is documented in Baruzzo et al. (Nature Methods, 2017): higher sensitivity for novel splice junctions, important for a reference atlas capturing tissue-specific splicing. HISAT2 on Lambda (Cinaglia et al., 2023) is viable but adds split-align-merge complexity. Salmon is a valid parallel track for validation via tximport but provides less spatial information about novel transcripts. [Source: critical-review]

**Recommendation:** Use STAR for the primary atlas (accuracy priority). Do not use HISAT2 unless budget constraints force smaller instances.

---

## 3. Architecture Overview

```
                                    NFS on EC2 instance
                                    ┌──────────────┐
                                    │  STAR index   │
                                    │  (29.5 GiB)   │
                                    └──────┬───────┘
                                           │ mount (ro)
                                           │
NCBI SRA ──► Metadata ──► SQS Queues ──► EC2 Spot Workers ──► S3 (results)
(us-east-1)   Query        (double-     (AutoScaling Group)
              System        queue)       r7a.2xlarge × 50      DynamoDB
                                         EBS 550GB GP3          (metadata)
                                                               CloudWatch
                                                               (metrics)
                                                               CloudTrail
                                                               (audit)
```

### 3.1 Component inventory

| Component | AWS Service | Purpose |
|---|---|---|
| Job queues | SQS (2 Standard queues + 2 DLQs) | Distribute SRA IDs to workers (small-files + large-files) |
| Compute workers | EC2 Spot (r7a.2xlarge) | Run download + alignment pipeline |
| STAR index storage | NFS on EC2 (c6in.xlarge) | Serve 29.5 GiB index to all workers |
| Local scratch | EBS GP3 (550 GB, 500 MiB/s, 3000 IOPS) | SRA, FASTQ intermediates |
| Results storage | S3 bucket (SSE-KMS encrypted) | GeneCounts TSV, logs, final matrices |
| Metadata & tracking | DynamoDB | Per-sample status, metrics, deduplication |
| Monitoring | CloudWatch | CPU, memory, disk utilization, custom metrics |
| Audit | CloudTrail | API-level audit trail with S3 Object Lock |
| Infrastructure | Terraform | Reproducible deployment |
| Normalization | Separate EC2 instance | R/DESeq2 on aggregated counts |

### 3.2 Key Design Principles

- **Stage independence**: Each stage (download, alignment, normalization) reads from and writes to S3, with DynamoDB tracking per-sample status. Any stage can be rerun independently. [Source: maintainability]
- **Per-sample granularity**: Every SRA ID is tracked individually. Failed samples can be resubmitted without resubmitting tissue batches.
- **Version pinning**: Container images and AMIs lock exact tool versions and reference data versions; changes require explicit image rebuild and validation.
- **Idempotent processing**: Workers check DynamoDB before processing and mark completion atomically via conditional writes, preventing duplicate work after retries or Spot interruptions.
- **Combined physical execution**: For production, Stages 1 and 2 run on the same worker sequentially per sample (eliminating inter-stage transfer). The stage separation is a logical decomposition for maintainability — stages can be split for debugging or version-upgrade reprocessing. [Source: maintainability]

---

## 4. Resource Management and Instance Sizing

### 4.1 Worker instances: r7a.2xlarge

The team's benchmarks compared four instance types on 50 random FASTQ files for STAR alignment:

| Instance | vCPU | Cores | RAM (GiB) | On-demand $/h | Total STAR time (h) | Total cost |
|---|---|---|---|---|---|---|
| r6a.2xlarge | 8 | 4 | 64 | $0.4536 | 8.00 | $3.63 |
| r6i.2xlarge | 8 | 4 | 64 | $0.5040 | 8.04 | $4.05 |
| **r7a.2xlarge** | **8** | **8** | **64** | **$0.6086** | **5.48** | **$3.33** |
| r7i.2xlarge | 8 | 4 | 64 | $0.5292 | 7.66 | $4.05 |

**r7a.2xlarge is selected** as the fastest and cheapest option. Key reasons:
- **8 physical cores (no SMT)**: STAR scalability benchmarks showed efficiency drops significantly above 8 threads on SMT instances. The r7a.2xlarge has 8 physical AMD EPYC 9R14 cores without SMT overhead, yielding ~90% thread efficiency.
- **64 GiB RAM is validated as sufficient** with `--outSAMtype None` (see below).

### 4.2 Memory budget analysis for r7a.2xlarge (64 GiB RAM)

| Component | Typical | Worst-case | Notes |
|---|---|---|---|
| STAR genome index (Release 111) | 29.5 GiB | 29.5 GiB | Fixed; loaded into shared memory |
| STAR alignment working memory | 2–4 GiB | 6 GiB | Depends on read count and splice complexity |
| BAM sorting buffers | 0 GiB | 0 GiB | **Eliminated** by using `--outSAMtype None` |
| OS + SRA Toolkit | 1–2 GiB | 3 GiB | fasterq-dump memory + OS overhead |
| **Total** | **32.5–35.5 GiB** | **~38.5 GiB** | |

**Critical optimization — `--outSAMtype None`:** Since the pipeline only needs `ReadsPerGene.out.tab` (GeneCounts), BAM output is unnecessary. Using `--outSAMtype None` eliminates both the BAM sorting buffer (up to 20.5 GiB in worst case) and all BAM I/O, reducing worst-case memory to ~38.5 GiB — well within the 64 GiB ceiling with ~25 GiB headroom. This also eliminates the 1% OOM failure rate observed in the large-scale experiment (which was specifically from BAM sorting). [Source: critical-review]

**Rationale for not using `--outSAMtype BAM SortedByCoordinate`:** The large-scale experiment showed 1.7% of samples exceeded 60% memory utilization and 1% failed with OOM during BAM sorting. Since only GeneCounts are needed for the atlas, BAM output provides no value and introduces the primary OOM risk. If BAM files are ever needed for a future use case, those samples can be reprocessed with BAM output on r7a.4xlarge instances.

### 4.3 Storage sizing per worker

| Data | Size range | Notes |
|---|---|---|
| SRA file (compressed) | 200 MB – 30 GB | Downloaded via prefetch |
| FASTQ files (paired-end) | 1.5 GB – 510 GB | Mean 7.5x SRA size, outliers up to 17x |
| fasterq-dump temp files | Up to 2x SRA size | Temporary during conversion |
| STAR output (GeneCounts + logs) | < 10 MB | Negligible with `--outSAMtype None` |
| **Total worst-case** | **~550 GB** | Sequential processing, one sample at a time |

**Disk space worst-case peak analysis [Source: performance]:** For the largest file (29.9 GB SRA), during fasterq-dump the brief peak is: 29.9 GB SRA + temp files + growing FASTQ ≈ 568 GB. Workers check available disk space before starting fasterq-dump; if insufficient, the sample is routed to the DLQ for processing on a worker with larger EBS.

**EBS configuration:** GP3, 550 GB, 500 MiB/s throughput, 3000 IOPS. Cost: ~$0.08/GB/month, billed per-second of attachment.

### 4.4 Thread allocation

STAR scalability analysis (Kica et al., ICCS 2025) shows efficiency drops significantly above 8 threads on SMT-enabled instances. The r7a.2xlarge has 8 physical cores (no SMT), making it the ideal match.

**STAR invocation:**
```bash
STAR --runThreadN 8 \
     --genomeDir /mnt/nfs/star_index \
     --genomeLoad LoadAndKeep \
     --readFilesIn ${SAMPLE}_1.fastq ${SAMPLE}_2.fastq \
     --quantMode GeneCounts \
     --outSAMtype None \
     --outFileNamePrefix /scratch/star_output/STAR_${SAMPLE}_
```

---

## 5. Double-Queue Architecture

### 5.1 Rationale

The input dataset has a highly skewed size distribution: 97% of SRA files are smaller than 10 GiB, but the remaining 3% (~220 files) range up to 29.9 GiB. Large files create two problems: [Source: performance]

1. **Longer processing time** increases exposure to Spot interruptions (mean ~8 min for small files vs. 60+ min for 30 GiB files)
2. **Higher storage utilization** — a 30 GiB SRA file can expand to 220+ GiB FASTQ

### 5.2 Design

Two SQS queues, each consumed by a separate AutoScaling Group:

| Queue | SRA file size | Worker count | Visibility timeout | Notes |
|---|---|---|---|---|
| **small-files** | < 10 GiB | 45 | 30 min | Processes ~97% of files; quick turnaround reduces Spot risk |
| **large-files** | ≥ 10 GiB | 5 | 120 min | Fewer workers; files sorted by descending size for tail latency |

Both queues have dead-letter queues (DLQ) with maxReceiveCount = 3.

### 5.3 Queue Population

A Python controller script:
1. Queries DynamoDB for all unprocessed SRA IDs
2. Looks up compressed file size from SRA metadata (cached in DynamoDB)
3. Routes SRA IDs to the appropriate SQS queue based on the 10 GiB threshold
4. Large-file queue messages are ordered by descending file size (largest first) to minimize tail latency [Source: performance]

### 5.4 Cost benefit

Using the dual-queue architecture with appropriately sized EBS volumes (200 GiB for small-file workers, 550 GiB for large-file workers) could reduce EBS costs by ~40% compared to provisioning 550 GiB for all workers. **Trade-off acknowledged:** This adds operational complexity (two ASGs, two launch templates). For simplicity, both queues can use the same 550 GiB EBS volume initially, with the dual-EBS optimization as a future refinement. [Source: critical-review]

---

## 6. Pipeline Orchestration

### 6.1 Orchestration approach: SQS-driven polling with DynamoDB tracking

**Options evaluated:**

| Approach | Fault tolerance | Resumability | Complexity | Fit |
|---|---|---|---|---|
| **Custom SQS polling** (chosen) | Built-in (visibility timeout, DLQ) | Natural (unprocessed messages stay) | Low | Excellent — embarrassingly parallel |
| Nextflow | Retry policies, error handlers | Checkpoint/resume | Medium | Good, but overhead for simple DAG |
| AWS Batch | Job dependencies, retries | Array jobs | Medium | Good alternative |
| Cromwell/WDL | Backend-specific | Call caching | High | Overkill for linear pipeline |

**Justification:** This pipeline is embarrassingly parallel — each sample is fully independent through stages 1–2, with no inter-sample dependencies until DESeq2 normalization. SQS provides automatic retry via visibility timeout, DLQ for permanently failed samples, and no head node to manage.

**Trade-off acknowledged [Source: critical-review]:** This architecture lacks the workflow provenance, parameter versioning, and reproducibility features of Nextflow/Cromwell. Acceptable for a one-time atlas build; reconsider for a recurring service. DynamoDB metadata partially compensates by recording tool versions, index versions, and per-sample parameters.

### 6.2 Python controller

The pipeline uses a lightweight Python controller script (~500 lines) coordinating AWS services: [Source: maintainability]

```
1. Query NCBI SRA metadata → select SRA IDs
2. Populate SQS queues (small-files + large-files)
3. Launch AutoScaling Groups
4. Monitor DynamoDB for completions
5. Trigger Stage 3 normalization per tissue when threshold met
6. Collect results, generate summary report
```

Key commands:
```bash
python controller.py run --config production_config.json --max-workers 50
python controller.py reprocess --sra-id SRR13696760 --stage 2    # Single sample
python controller.py reprocess --tissue "liver tissues" --status FAILED --stage 2  # Batch
python controller.py monitor --interval 60
```

### 6.3 Worker lifecycle

Each EC2 Spot worker executes this loop after initialization:

```
1. Mount NFS share containing STAR index (read-only)
2. Load STAR index into shared memory (STAR --genomeLoad LoadAndExit)
   └── Takes ~8.3 minutes for 29.5 GiB index from NFS
3. Loop:
   a. Poll SQS for next SRA ID (long-poll, 20s timeout)
   b. If no message after 5 consecutive empty polls → self-terminate
   c. Check DynamoDB: if sample already COMPLETED, delete message and skip
   d. Claim sample in DynamoDB via conditional write
   e. Download SRA file (prefetch) with DynamoDB checkpoint
   f. Convert to FASTQ (fasterq-dump); delete SRA file
   g. Run STAR alignment with early stopping monitor
   h. Upload GeneCounts + logs to S3
   i. Write metadata to DynamoDB (status, mapping rate, versions)
   j. Delete SQS message (acknowledge completion)
   k. Clean up local EBS (delete FASTQ files)
4. Unload genome from shared memory (STAR --genomeLoad Remove)
```

### 6.4 AutoScaling configuration

```
Small-files ASG:
  Min: 0, Desired: 45, Max: 50
  Instance types: r7a.2xlarge (primary), r6a.2xlarge, r7i.2xlarge (fallbacks)
  Allocation strategy: capacity-optimized

Large-files ASG:
  Min: 0, Desired: 5, Max: 10
  Same instance types and strategy

Scaling trigger: SQS queue depth (ApproximateNumberOfMessagesVisible)
Scale-in: Workers self-terminate when queue empty; ASG replaces only if queue refills
Spot interruption: 2-min warning → worker abandons sample (message returns via visibility timeout)
```

The ASG uses a **mixed instances policy** with r7a.2xlarge as primary and r6a.2xlarge / r7i.2xlarge as fallbacks to improve Spot availability (r7a had some unavailability at experiment start per Kica et al. Fig. 9). [Source: maintainability]

---

## 7. Detailed Per-Stage Design

### 7.1 Stage 1: Download and Convert (prefetch + fasterq-dump)

**Checkpointing between prefetch and fasterq-dump [Source: critical-review]:**

A 30 GB SRA download that succeeds but whose fasterq-dump conversion fails should not require re-downloading.

```bash
# Phase 1: Download with checkpointing
prefetch --max-size 35G --output-directory /scratch/sra/ ${SRA_ID}
if [ $? -ne 0 ]; then
    log_failure "prefetch" ${SRA_ID}
    exit 1  # Message returns to queue via visibility timeout
fi

# Checkpoint: record successful download in DynamoDB
aws dynamodb update-item --table-name transcriptomics_atlas_samples \
    --key '{"sra_id":{"S":"'${SRA_ID}'"}}' \
    --update-expression 'SET stage1_status = :downloaded' \
    --expression-attribute-values '{":downloaded":{"S":"DOWNLOADED"}}'

# Validate SRA file
vdb-validate /scratch/sra/${SRA_ID}/${SRA_ID}.sra

# Phase 2: Convert to FASTQ
fasterq-dump --split-files --threads 6 --temp /scratch/tmp/ \
    --outdir /scratch/fastq/ /scratch/sra/${SRA_ID}/${SRA_ID}.sra
if [ $? -ne 0 ]; then
    log_failure "fasterq-dump" ${SRA_ID}
    # SRA file is kept; on retry, skip prefetch if DynamoDB shows "DOWNLOADED"
    exit 1
fi

# Delete SRA file to reclaim space
rm -rf /scratch/sra/${SRA_ID}/
```

**On retry:** The worker checks DynamoDB before prefetch. If the SRA ID is marked "DOWNLOADED" and the `.sra` file exists on disk (same worker), it skips directly to fasterq-dump. If it's a different worker (Spot interruption), the SRA file must be re-downloaded — but the cost of re-download is low relative to alignment.

**Download failure handling:**
- Network timeout: Retry up to 3 times with exponential backoff (prefetch supports `--max-retries`)
- File corruption: Validate SRA file with `vdb-validate` before conversion
- Disk space exceeded: Check available EBS space before fasterq-dump (require ≥ 8× SRA file size); skip and route to DLQ if insufficient

### 7.2 Stage 2: STAR Alignment with Early Stopping

**Core alignment command:**
```bash
STAR --runThreadN 8 \
     --genomeDir /mnt/nfs/star_index \
     --genomeLoad LoadAndKeep \
     --readFilesIn /scratch/fastq/${SRA_ID}_1.fastq /scratch/fastq/${SRA_ID}_2.fastq \
     --quantMode GeneCounts \
     --outSAMtype None \
     --outFileNamePrefix /scratch/star_output/STAR_${SRA_ID}_
```

**Key difference from original SLURM scripts [Source: maintainability]:** The existing `star.slurm` uses `--soloType CB_UMI_Simple` (single-cell mode). For the bulk RNA-seq atlas, this is replaced with `--quantMode GeneCounts`. The original script also uses `fastq-dump` (slow, single-threaded); this plan uses `fasterq-dump` (multi-threaded).

**Early stopping implementation:**

STAR writes `Log.progress.out` during alignment, reporting the current mapping rate. A monitoring process checks this file:

```bash
# Background monitor
while true; do
    sleep 10
    if [ -f "/scratch/star_output/STAR_${SRA_ID}_Log.progress.out" ]; then
        MAPPED=$(tail -1 Log.progress.out | awk '{print $8}')
        PROCESSED=$(tail -1 Log.progress.out | awk '{print $2}')
        TOTAL_READS=$(get_total_reads ${SRA_ID})

        PERCENT_DONE=$(echo "$PROCESSED / $TOTAL_READS * 100" | bc -l)

        if (( $(echo "$PERCENT_DONE > 10" | bc -l) )) && \
           (( $(echo "$MAPPED < $MAPPING_THRESHOLD" | bc -l) )); then
            kill $STAR_PID
            log_early_stop ${SRA_ID} ${MAPPED}
            break
        fi
    fi
done &
MONITOR_PID=$!
```

**Early stopping parameters:**
- **Default threshold:** Mapping rate < 30% after processing ≥ 10% of reads
- **Expected savings:** ~23% of total STAR execution time (validated on 7,216 files)
- **False terminations:** Analysis of 1,000 files showed 38 early terminations, all confirmed as non-mRNA data

**Tissue-specific threshold configuration [Source: critical-review]:**

Mapping rates varied from 57% to 87% across tissues. The 30% threshold is a global floor, but immunological tissues (lymphocytes, lymphoid tissue) with TCR rearrangements may have legitimately lower mapping rates.

```json
{
  "default": {"early_stop_threshold": 30, "min_final_mapping_rate": 50},
  "lymphocytes": {"early_stop_threshold": 15, "min_final_mapping_rate": 40},
  "lymphoid tissue": {"early_stop_threshold": 15, "min_final_mapping_rate": 40}
}
```

This configuration is loaded from `tissue_config.json` and per-sample overrides are stored in DynamoDB. [Source: maintainability]

**Strandedness handling [Source: critical-review, maintainability]:** STAR's `ReadsPerGene.out.tab` produces four columns: gene ID, unstranded count, forward-stranded count, reverse-stranded count. The pipeline records all four columns. The appropriate column is selected during normalization based on the `strandedness` field in `tissue_config.json`:

| Strandedness | STAR column |
|---|---|
| `unstranded` | Column 2 |
| `forward` | Column 3 |
| `reverse` | Column 4 |

### 7.3 Stage 3: DESeq2 Normalization

Normalization runs **after** all per-sample alignments complete for a given tissue type. This is a batch operation triggered when DynamoDB shows sufficient passing samples.

**R script (adapted from existing `salmon_deseq_tximport_export_atlas.R`):**
```r
library(DESeq2)

tissue <- commandArgs(trailingOnly = TRUE)[1]
strandedness <- commandArgs(trailingOnly = TRUE)[2]  # "unstranded", "forward", or "reverse"
strand_col <- switch(strandedness, "unstranded" = 2, "forward" = 3, "reverse" = 4)

# Load count files from S3 (downloaded locally)
count_files <- list.files(
  file.path("counts", tissue),
  pattern = "ReadsPerGene.out.tab",
  recursive = TRUE, full.names = TRUE
)

# Build count matrix from appropriate strand column
count_matrix <- do.call(cbind, lapply(count_files, function(f) {
  d <- read.table(f, skip = 4, sep = "\t")
  setNames(d[[strand_col]], d$V1)
}))

# Filter samples with very low total counts
col_sums <- colSums(count_matrix)
keep <- col_sums > quantile(col_sums, 0.05)
count_matrix <- count_matrix[, keep]

# DESeq2 normalization (no design formula needed for normalization-only)
sample_info <- data.frame(
  condition = rep("baseline", ncol(count_matrix)),
  row.names = colnames(count_matrix)
)
dds <- DESeqDataSetFromMatrix(
  countData = count_matrix,
  colData = sample_info,
  design = ~ 1
)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

write.table(normalized_counts,
  file = paste0(tissue, "_normalized_counts.tsv"),
  sep = "\t", quote = FALSE, col.names = NA
)
```

**Key difference from original R script [Source: maintainability]:** The original script uses `tximport` with Salmon `quant.sf` files. Since this pipeline uses STAR `--quantMode GeneCounts`, we import `ReadsPerGene.out.tab` files directly via `DESeqDataSetFromMatrix` instead of `DESeqDataSetFromTximport`.

**Compute requirements:** DESeq2 for 100–200 samples × ~60,000 genes requires ~4–8 GB RAM and completes in minutes. Runs on a single r6a.xlarge (4 vCPU, 32 GiB RAM) or locally. 20 tissue types → 20 independent normalization jobs.

**Trigger:** A Lambda function or the Python controller queries DynamoDB to check if a tissue has reached its target of 100–200 successfully aligned samples with mapping rate ≥ threshold. When met, it launches the Stage 3 job.

---

## 8. DynamoDB Schema and Idempotent Reprocessing

### 8.1 Table design

**Table**: `transcriptomics_atlas_samples`

| Attribute | Type | Description |
|---|---|---|
| `sra_id` (PK) | String | SRA accession (e.g., SRR13696760) |
| `tissue` | String | Tissue type (e.g., "liver tissues") |
| `sra_size_bytes` | Number | Compressed SRA file size |
| `stage1_status` | String | `PENDING` / `DOWNLOADED` / `COMPLETED` / `FAILED` |
| `stage1_timestamp` | String | ISO 8601 completion time |
| `stage1_worker_id` | String | EC2 instance ID |
| `stage1_duration_s` | Number | Processing time |
| `stage1_tool_version` | String | SRA Toolkit version used |
| `stage2_status` | String | `PENDING` / `IN_PROGRESS` / `COMPLETED` / `EARLY_STOPPED` / `FAILED_OOM` / `FAILED_DOWNLOAD` / `SPOT_INTERRUPTED` |
| `stage2_timestamp` | String | ISO 8601 completion time |
| `stage2_worker_id` | String | EC2 instance ID |
| `stage2_duration_s` | Number | STAR alignment time |
| `mapping_rate` | Number | Final uniquely mapped read percentage |
| `uniquely_mapped_reads` | Number | From Log.final.out |
| `star_version` | String | STAR version used |
| `index_version` | String | Ensembl release + STAR index version |
| `counts_s3_path` | String | S3 path to ReadsPerGene.out.tab |
| `stage3_status` | String | `PENDING` / `COMPLETED` / `EXCLUDED` |
| `quality_flag` | String | `GOOD` / `LOW_MAPPING` / `EARLY_STOPPED` / `ERROR` |
| `mapping_threshold` | Number | Per-sample override (optional) |
| `strandedness` | String | Per-sample override (optional) |
| `error_message` | String | Error details if any stage failed |
| `retry_count` | Number | Number of processing attempts |

**Global Secondary Indexes** [Source: maintainability]:
- `tissue-stage2_status-index`: Partition key = `tissue`, Sort key = `stage2_status`. Enables "get all completed samples for liver tissues" for Stage 3 triggering.
- `quality_flag-index`: Partition key = `quality_flag`. Enables quality audit queries.

### 8.2 Idempotent processing via conditional writes

Workers use DynamoDB conditional writes to prevent duplicate processing: [Source: maintainability]

```python
dynamodb.update_item(
    Key={'sra_id': sra_id},
    UpdateExpression='SET stage2_status = :in_progress, stage2_worker_id = :worker',
    ConditionExpression='stage2_status <> :in_progress AND stage2_status <> :completed',
    ExpressionAttributeValues={
        ':in_progress': 'IN_PROGRESS',
        ':completed': 'COMPLETED',
        ':worker': instance_id
    }
)
```

If the conditional write fails (another worker already claimed this sample), the worker deletes the SQS message and moves to the next one.

### 8.3 Status taxonomy [Source: performance]

| Status | Meaning | Retried? |
|---|---|---|
| `COMPLETED` | Full alignment, mapping rate ≥ threshold | No |
| `EARLY_STOPPED` | Low mapping rate at 10% checkpoint | **No** — data quality issue |
| `FAILED_OOM` | Out-of-memory during processing | Yes, on larger instance |
| `FAILED_DOWNLOAD` | prefetch or fasterq-dump error | Yes, up to 3 retries |
| `SPOT_INTERRUPTED` | Instance reclaimed by AWS | Yes, automatic via SQS |

Early-stopped samples are **never retried** because the quality issue is inherent to the data, not a transient failure. The SQS message is deleted (not returned to the queue).

---

## 9. STAR Index Distribution

### 9.1 NFS approach (recommended)

**Setup:** A single c6in.xlarge instance (4 vCPU, 8 GiB RAM, up to 30 Gbps network) runs an NFS server hosting the 29.5 GiB STAR index on an encrypted GP3 EBS volume.

**NFS security [Source: security]:**
```
# /etc/exports
/mnt/star-index  10.0.0.0/16(ro,sync,no_subtree_check,root_squash)
```
- **Read-only export** (`ro`): Workers cannot modify the index
- **`root_squash`**: Prevents root on workers from having root access to the NFS share
- Security group: allows NFS (TCP/UDP 2049) only from the worker security group

**Worker initialization:** Each worker mounts the NFS share at boot and runs `STAR --genomeLoad LoadAndExit` to load the index into shared memory. This takes ~8.3 minutes for 50 concurrent workers, validated experimentally.

**NFS resilience:** The NFS server is only critical during initialization (~14 minutes). After all workers have loaded the index into RAM, NFS can tolerate failure without impacting running alignments. Launch the NFS server before the ASG scales up workers; health-check the mount during worker init.

**Cost:** c6in.xlarge at $0.291/hr × 24 hrs = ~$7. Cross-AZ transfer: 50 × 29.5 GiB × $0.01/GB = $14.75. Total: ~$22.

### 9.2 Alternatives evaluated

| Method | Pros | Cons | Est. cost (50 workers) |
|---|---|---|---|
| **NFS on EC2** (chosen) | Simple, validated, fast | Cross-AZ cost, SPOF during init | ~$23 |
| **EFS** | Managed, multi-AZ | Higher latency, higher cost/GB | ~$35–50 |
| **Pre-baked AMI** | Zero network transfer | 29.5 GiB AMI is slow, tightly couples infra to data | ~$5 |
| **S3 Express One-Zone** | Low latency, no cross-AZ | Requires local copy, newer service | ~$15 |

**Recommendation:** NFS for current scale. Evaluate S3 Express One-Zone for 100+ workers (eliminates cross-AZ charges).

---

## 10. Quality Filtering

### 10.1 Multi-level quality gates

| Gate | Stage | Criterion | Action |
|---|---|---|---|
| Metadata pre-filter | Before Stage 1 | Human origin, Illumina, paired-end, 200 MB–30 GB, exclude 10x Chromium | Exclude from input set |
| Download validation | Stage 1 | `vdb-validate` + `fasterq-dump` exit code | Mark FAILED, do not proceed |
| Early stopping | Stage 2 | Mapping rate < threshold after 10% of reads | Kill STAR, mark EARLY_STOPPED |
| Final mapping rate | Stage 2 | Mapping rate < tissue-specific threshold | Mark LOW_QUALITY, exclude from Stage 3 |
| Multi-mapping check | Stage 2 | % mapped to too many loci > 50% | Flag for contamination review |
| Uniquely mapped reads | Stage 2 | < 1 million | Exclude (insufficient coverage) |
| Gene count validation | Stage 3 | Zero counts across all genes | Exclude from normalization |
| Total count outlier | Stage 3 | Total counts < 5th percentile for tissue | Exclude (degraded/low-input) |
| Per-tissue sample count | Stage 3 | Fewer than 100 passing samples | Flag for manual review |

### 10.2 Expected attrition

Based on the large-scale experiment (Kica et al., ICCS 2025):
- Input: ~7,250 SRA files (400 per tissue × 20 tissues)
- ~3.8% early-stopped (low mapping rate detected early)
- ~0% OOM (eliminated by `--outSAMtype None`)
- ~10–15% final mapping rate below threshold (varies by tissue, 57–87% average)
- Expected yield: 100–200 good samples per tissue (target met)

### 10.3 Per-sample parameter overrides [Source: maintainability]

A configuration file (`tissue_config.json`) defines per-tissue defaults:
```json
{
  "liver tissues": {
    "mapping_threshold": 30,
    "strandedness": "unstranded",
    "target_samples": 150
  },
  "lymphocytes": {
    "mapping_threshold": 40,
    "strandedness": "reverse",
    "target_samples": 200
  }
}
```

The controller loads this when populating DynamoDB. Workers read the sample's `mapping_threshold` and `strandedness` from DynamoDB before processing. Individual samples can override tissue defaults via DynamoDB fields.

---

## 11. Data Flow and Storage Lifecycle

### 11.1 Per-sample data flow

```
SRA (S3, NCBI)                              S3 (results bucket)
    │                                            ▲
    ▼ prefetch                                   │ upload
┌──────────────────── EBS (550 GB) ──────────────────────┐
│                                                         │
│  /scratch/sra/SRR123.sra          (200MB – 30GB)       │
│       │                                                 │
│       ▼ fasterq-dump (delete SRA after conversion)     │
│  /scratch/fastq/SRR123_1.fastq    (1.5GB – 510GB)     │
│  /scratch/fastq/SRR123_2.fastq                         │
│       │                                                 │
│       ▼ STAR --outSAMtype None (delete FASTQ after)    │
│  /scratch/star/STAR_SRR123_ReadsPerGene.out.tab (<5MB) │
│  /scratch/star/STAR_SRR123_Log.final.out        (<1MB) │
│       │                                                 │
│       ▼ upload to S3 (delete local after upload)       │
└─────────────────────────────────────────────────────────┘
```

### 11.2 Cleanup schedule

| After step | Delete |
|---|---|
| fasterq-dump completes | SRA file (`*.sra`) |
| STAR completes (or early-stops) | FASTQ files (`*_1.fastq`, `*_2.fastq`) |
| S3 upload confirmed | All STAR output |

This aggressive cleanup ensures the 550 GiB EBS volume can process files sequentially without running out of space. At any point, the worker holds at most one SRA file + its FASTQ expansion.

### 11.3 Why skip FASTQ persistence to S3 [Source: maintainability]

Storing ~130 TB of FASTQ in S3 would cost ~$3,000/month. The trade-off: if Stage 2 fails and needs retry, Stage 1 must rerun for that sample. Since Stage 1 is fast (~5 min median) and failures are rare, this is acceptable. For debugging, enable FASTQ upload to S3 with a 30-day lifecycle policy.

### 11.4 S3 bucket structure and lifecycle

```
s3://transcriptomics-atlas/
├── gene_counts/{tissue}/{SRA_ID}_ReadsPerGene.out.tab
├── logs/{tissue}/{SRA_ID}_Log.final.out
├── normalized/{tissue}_normalized_counts.tsv
├── metadata/experiment_summary.json
└── reference/star_index_r111/  (backup)
```

**S3 lifecycle policies [Source: security]:**
```json
{
  "Rules": [
    {
      "ID": "TransitionToGlacier",
      "Filter": {"Prefix": "gene_counts/"},
      "Transitions": [{"Days": 90, "StorageClass": "GLACIER"}]
    },
    {
      "ID": "DeleteOldLogs",
      "Filter": {"Prefix": "logs/"},
      "Expiration": {"Days": 365}
    }
  ]
}
```

---

## 12. Error Handling

### 12.1 Error taxonomy and response

| Error type | Detection | Response | Retry? |
|---|---|---|---|
| prefetch network timeout | Non-zero exit code | Retry 3x with exponential backoff | Yes (same worker) |
| prefetch file not found | Exit code + log | Mark FAILED in DynamoDB, skip | No |
| fasterq-dump disk full | Exit code + disk check | Requeue to DLQ for larger EBS | Yes (different worker) |
| fasterq-dump corrupt SRA | Non-zero exit + validation | Re-download (clear checkpoint) | Yes (once) |
| STAR early stop (low mapping) | Monitor kills STAR | Record metrics, mark EARLY_STOPPED | No |
| STAR low final mapping rate | Post-alignment check | Exclude from normalization | No |
| Spot interruption | 2-min warning signal | Abandon sample; message returns to SQS | Yes (automatic) |
| S3 upload failure | AWS SDK error | Retry 3x | Yes |
| NFS mount failure | Mount returns error | Retry mount 3x, then self-terminate | Yes (new instance) |

**Note on `--outSAMtype None`:** The STAR OOM error category (exit code 137/SIGKILL from BAM sorting) is effectively eliminated by using `--outSAMtype None`. The 1% OOM rate observed in experiments was specifically from BAM sorting buffers. With no BAM output, worst-case memory is ~38.5 GiB, well within the 64 GiB ceiling.

### 12.2 Dead-letter queue processing

SQS messages that fail 3 times are moved to the DLQ. After the main run:
- Inspect DLQ messages manually
- Persistent download failures → exclude from dataset
- Disk space failures → reprocess with larger EBS or confirm file is outlier
- Unexpected errors → debug and fix

### 12.3 Spot interruption handling

Each worker runs a background process polling the EC2 metadata endpoint every 5 seconds: [Source: security]

```bash
# Poll for Spot interruption notice
while true; do
    if curl -s http://169.254.169.254/latest/meta-data/spot/instance-action > /dev/null 2>&1; then
        kill $STAR_PID $FASTERQ_PID 2>/dev/null
        # Do NOT delete SQS message — visibility timeout will return it to queue
        aws dynamodb update-item ... --update-expression 'SET stage2_status = :interrupted'
        break
    fi
    sleep 5
done &
```

**Impact:** The large-scale experiment observed 138 interruptions across 7,216 files, wasting only 2.9% of total runtime. Acceptable given the 50–60% Spot discount.

---

## 13. Security Controls

### 13.1 Encryption

| Data path | Mechanism | Details |
|---|---|---|
| SRA download | HTTPS/TLS 1.2+ | `prefetch` uses HTTPS by default |
| Worker → S3 | HTTPS/TLS 1.2+ | Enforced via bucket policy denying `aws:SecureTransport = false` |
| Worker → DynamoDB/SQS | HTTPS/TLS 1.2+ | AWS API calls always HTTPS |
| Worker → NFS | VPC-internal (unencrypted) | Low risk: STAR index is publicly available data; stays within VPC |
| EBS at rest | AES-256 via AWS-managed KMS key | `encrypted = true` in launch template; hardware-accelerated, no performance penalty |
| S3 at rest | SSE-KMS | Dedicated KMS key for audit trail |
| DynamoDB at rest | AWS-owned keys (default) | Upgrade to customer-managed KMS for full audit |
| SQS messages | SSE-SQS | Messages contain only SRA IDs, not genomic data |

### 13.2 IAM — Principle of Least Privilege [Source: security]

**EC2 Worker Instance Profile — `PipelineWorkerRole`:**
- SQS: `ReceiveMessage`, `DeleteMessage`, `GetQueueAttributes`, `ChangeMessageVisibility` — on specific queue ARNs only
- S3: `PutObject`, `PutObjectTagging` — on results bucket only. **Workers cannot read from S3** (prevents exfiltration of other samples)
- DynamoDB: `PutItem`, `UpdateItem`, `GetItem` — on specific table only. **No Scan/Query** (limits metadata exposure)
- CloudWatch: `PutMetricData`, `CreateLogStream`, `PutLogEvents`
- KMS: `Decrypt`, `GenerateDataKey` — for EBS key only
- **Workers cannot send messages to SQS** (prevents queue poisoning)
- **Workers have no broad `s3:*` or `dynamodb:*` permissions**

**NFS Server Role:** Minimal — only CloudWatch log publishing. No S3, SQS, or DynamoDB permissions.

### 13.3 Network security

- **Private subnets**: All EC2 workers and NFS server — no public IPs
- **NAT Gateway**: For outbound NCBI access (optimized — see Cost section)
- **VPC Endpoints** (Gateway type, free): S3, DynamoDB — traffic stays in AWS network
- **VPC Endpoints** (Interface type): SQS, CloudWatch Logs, KMS — private connectivity
- **Security groups**: Workers allow no inbound. NFS allows TCP 2049 from worker SG only.
- **IMDSv2 enforced** [Source: security]: Launch template sets `HttpTokens: required`, preventing SSRF-based credential theft via the metadata endpoint. Critical because workers run third-party software (SRA Toolkit, STAR) that could have vulnerabilities.

### 13.4 Spot termination and residual data [Source: security]

- Launch template sets `DeleteOnTermination: true` for all EBS volumes
- Even with `DeleteOnTermination`, AWS doesn't guarantee immediate physical erasure — **EBS encryption is mandatory** so residual blocks are cryptographically inaccessible without the KMS key
- A Lambda function (daily scheduled) scans for orphaned EBS volumes (state = `available`, project-tagged) and deletes them as a safety net

### 13.5 Audit trail [Source: security]

- **CloudTrail** enabled with management events + S3/DynamoDB data events
- CloudTrail logs stored in separate S3 bucket with SSE-KMS and **S3 Object Lock (WORM)** to prevent log tampering
- **CloudTrail Lake** for SQL-based querying of audit events

### 13.6 Regulatory considerations [Source: security]

- SRA open-access data is publicly available and de-identified — not PHI under HIPAA
- No IRB approval typically required for secondary analysis of public SRA data, but verify with institutional compliance office
- **dbGaP controlled-access data must be excluded**: Filter out any SRA IDs linked to `phs` studies with controlled access during metadata query
- Data minimization: intermediate FASTQ/BAM deleted immediately; only aggregated GeneCounts retained

---

## 14. Numerical Reproducibility [Source: critical-review]

### 14.1 CPU architecture consistency

STAR's gene counting (`--quantMode GeneCounts`) produces integer counts. The alignment algorithm uses integer-based suffix array lookups, not floating-point scoring. Differences between CPU architectures, if any, would affect a negligible number of borderline multi-mapping reads — undetectable in normalized expression values.

Using a single instance type (r7a.2xlarge → always AMD EPYC 9R14) eliminates CPU architecture variability. This is inherently better than Fargate's mixed CPU pool.

### 14.2 Reproducibility metadata

Each run records:
- STAR version (2.7.10b), SRA Toolkit version (3.1.1), R version (4.3.2), DESeq2 version (1.42.0)
- Genome index version (Ensembl Release 111, GRCh38 toplevel)
- GTF annotation version (Homo_sapiens.GRCh38.111.gtf)
- Instance type used (r7a.2xlarge)
- Per-sample: SRA ID, file size, read count, mapping rate, GeneCounts checksum, worker ID, timestamps

---

## 15. Version Pinning and Upgrade Procedures [Source: maintainability]

### 15.1 Container image versioning

Each stage has its own Docker image in Amazon ECR:

| Image | Tag | Key pinned versions |
|---|---|---|
| `stage1-download` | `v1.0.0` | SRA Toolkit 3.1.1 |
| `stage2-alignment` | `v1.0.0` | STAR 2.7.10b |
| `stage3-deseq2` | `v1.0.0` | R 4.3.2, DESeq2 1.42.0 (renv lockfile) |

### 15.2 STAR version upgrade process (e.g., 2.7.10b → 2.8.x)

1. Build new image `stage2-alignment:v2.0.0` with new STAR
2. Regenerate STAR index (format may change between major versions)
3. **Validation run**: Process 50 samples per tissue (1,000 total), compare gene count correlation (Pearson r ≥ 0.99), mapping rate distribution (±2%), detected genes per sample
4. **Parallel deployment**: Run alongside old version; store both results with version metadata in DynamoDB
5. **Cutover**: Update launch template to new image; update NFS with new index
6. Document changes in changelog

### 15.3 Ensembl annotation upgrade process (Release 111 → 112+)

1. Download new annotation files
2. Build new STAR index; **measure index size** — if it changes significantly, re-evaluate instance sizing
3. Store new index in versioned NFS directory (`/mnt/nfs/star_index_r112/`)
4. Validate: align same 50 reference samples, compare gene count correlation and gene set overlap
5. Workers record `index_version` in DynamoDB for provenance

---

## 16. STAR Index Preparation

### 16.1 One-time index generation

```bash
# Run on a single r7a.4xlarge (128 GiB RAM)
STAR --runMode genomeGenerate \
     --runThreadN 16 \
     --genomeDir /data/star_index_r111 \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
     --sjdbOverhang 100 \
     --limitGenomeGenerateRAM 168632691637
```

**Use Ensembl Release 111 (not 108).** Release 111's toplevel genome produces a 29.5 GiB index (vs. 85 GiB for Release 108), runs 12x faster on average, and has < 1% difference in mapping rates. This is the single most impactful optimization.

**Index distribution:** Upload to NFS server and S3 as backup:
```bash
aws s3 sync /data/star_index_r111 s3://transcriptomics-atlas/reference/star_index_r111/
```

---

## 17. Cost Estimation

### 17.1 Compute costs

Based on validated large-scale experiment (Kica et al., ICCS 2025): 7,216 SRA files in 1,102.5 node-hours on 50 × r7a.2xlarge Spot instances.

| Item | Calculation | Cost |
|---|---|---|
| EC2 Spot (r7a.2xlarge, ~$0.24–0.30/hr Spot) | 1,102.5 hrs × $0.28 | ~$309 |
| NFS server (c6in.xlarge, on-demand, ~24 hrs) | 24 hrs × $0.291 | ~$7 |
| DESeq2 normalization (r6a.xlarge) | 20 tissues × 0.5 hr × $0.23 | ~$2 |
| Controller (t3.medium) | 24 hr × $0.04 | ~$1 |
| **Compute subtotal** | | **~$319** |

### 17.2 Storage costs

| Item | Calculation | Cost |
|---|---|---|
| EBS GP3 (50 × 550 GiB, ~22 hrs) | Pro-rated monthly: 50 × 550 × $0.08/GiB-month × (22/730) | ~$66 |
| S3 (GeneCounts + logs, ~50 GiB) | $0.023/GiB-month | ~$1/month |
| **Storage subtotal** | | **~$67** |

### 17.3 Data transfer costs

| Item | Calculation | Cost |
|---|---|---|
| NFS → workers (cross-AZ) | 50 × 29.5 GiB × $0.01/GB | ~$15 |
| SRA download (same region, free via S3 VPC endpoint) | 17 TB | **$0** |
| S3 upload (same region, free) | ~50 GB | $0 |
| **Transfer subtotal** | | **~$15** |

**Critical: NAT Gateway cost mitigation [Source: maintainability, security]:**

Without optimization, downloading 17 TB through a NAT Gateway costs ~$765 ($0.045/GB). This dominates total cost. **Mitigation:**
- Configure SRA Toolkit to use the S3 source (`~/.ncbi/user-settings.mkfg` → prefer S3 protocol)
- Use a **VPC Gateway Endpoint for S3** (free) — routes SRA-on-S3 traffic through the VPC endpoint, bypassing NAT Gateway entirely
- This reduces NAT Gateway cost to near zero (only needed for NCBI API calls, not bulk data)

### 17.4 Other costs

| Item | Cost |
|---|---|
| DynamoDB (on-demand, ~7,250 writes + reads) | < $1 |
| CloudWatch (custom metrics, logs) | ~$5 |
| SQS (~15,000 messages) | < $1 |
| **Other subtotal** | ~$7 |

### 17.5 Total estimated cost

| Scenario | Cost | Per-sample |
|---|---|---|
| **With S3 VPC endpoint (recommended)** | **~$408** | **$0.056** |
| Without NAT optimization | ~$1,173 | $0.162 |
| Published benchmark (Kica et al.) | ~$477 | $0.066 |

The ~$477 published figure includes all real-world overheads. Our $408 estimate is lower due to `--outSAMtype None` eliminating BAM I/O overhead and slightly faster per-sample processing.

### 17.6 Parallelism scaling model [Source: performance]

| Metric | 25 workers | 50 workers | 100 workers |
|---|---|---|---|
| **Total node-hours** | ~1,103 | ~1,103 | ~1,103 |
| **Wall-clock time** | ~44 h | ~22 h | ~11 h |
| **Compute cost** (Spot) | ~$309 | ~$309 | ~$309 |
| **EBS cost** | ~$132 | ~$66 | ~$33 |
| **NFS transfer** | ~$7 | ~$15 | ~$30 |
| **Total** | ~$455 | ~$408 | ~$390 |

**50 workers is the validated sweet spot**: Balances wall-clock time (22h, single-day run) against cost (~$408). Scaling to 100 yields diminishing returns ($18 savings) while requiring a larger NFS server and risking Spot availability constraints across multiple AZs.

---

## 18. Monitoring and Observability

### 18.1 CloudWatch dashboard

- **Queue metrics:** Messages visible per queue, DLQ depth, oldest message age
- **Fleet metrics:** Running instances per ASG, Spot interruptions, instance health
- **Per-instance metrics:** CPU, memory, disk utilization, network I/O
- **Pipeline metrics (custom):** Samples completed/failed per hour, mapping rate distribution, cost accumulation

### 18.2 Alerting

| Alert | Condition | Action |
|---|---|---|
| DLQ depth > 0 | Any message in dead-letter queue | SNS notification — investigate |
| Worker count < target | ASG desired < actual for > 10 min | Check Spot availability; consider fallback instances |
| Queue age > 2 hours | Oldest message > 2h | Investigate worker deadlock |
| NFS server down | Health check fails | Auto-restart (single-instance ASG) |
| Average mapping rate < 40% | Tissue batch anomaly | Review tissue query criteria |

### 18.3 Structured logging

Workers emit structured JSON logs to CloudWatch Logs:
```json
{
  "sra_id": "SRR13696760",
  "tissue": "liver tissues",
  "stage": "alignment",
  "event": "completed",
  "mapping_rate": 0.82,
  "duration_s": 487,
  "star_version": "2.7.10b",
  "index_version": "ensembl_111",
  "instance_id": "i-0abcdef1234567890"
}
```

Log retention: 30 days. Long-term records in DynamoDB and S3.

---

## 19. Testing Approach

### 19.1 Phase 1: Single-sample smoke test (1 hour, ~$1)

- Launch 1 On-Demand r7a.2xlarge
- Process 1 known-good SRA ID (e.g., SRR13696760)
- Verify: prefetch → fasterq-dump → STAR GeneCounts produced
- Check: mapping rate > 50%, GeneCounts has ~60,000 gene rows, runtime < 30 min
- Verify: EBS encryption active, S3 upload succeeds with SSE-KMS, DynamoDB entry correct
- Verify: IAM permissions sufficient and minimal (test that worker cannot read from S3 results bucket) [Source: security]

### 19.2 Phase 2: Small-scale integration (2–4 hours, ~$5–10)

- Deploy full Terraform infrastructure (SQS, DynamoDB, NFS, ASG)
- Queue 50 SRA IDs (2–3 per tissue, include 5 known-bad IDs for error testing)
- Launch 5 workers + NFS server
- Verify:
  - Workers process in parallel without conflicts (DynamoDB conditional writes)
  - Early stopping triggers on bad samples
  - Double-queue routing works (include some > 10 GiB files)
  - Workers self-terminate when queue empties
  - Spot interruption simulation (terminate one instance mid-processing) → message returns to queue
  - DynamoDB tracks all statuses correctly

### 19.3 Phase 3: Medium-scale validation (8–12 hours, ~$30–50)

- Queue 500 samples (25 per tissue)
- Launch 20 workers
- Validate:
  - Mapping rate distributions within expected ranges per tissue
  - Resource utilization (CloudWatch dashboards)
  - DESeq2 normalization on resulting counts
  - No orphaned EBS volumes after completion
  - Per-sample cost within 20% of $0.056 target

**Go/no-go criteria for Phase 4:**
- < 2% OOM failure rate (expected ~0% with `--outSAMtype None`)
- Spot interruption rate < 10% of total instance-hours
- All 20 tissue types have ≥ 15 passing samples (proportional to 500 input)

### 19.4 Phase 4: Full-scale execution (~22 hours, ~$408)

- Queue all ~7,250 SRA IDs
- Launch 50 workers (45 small-queue + 5 large-queue)
- Monitor via CloudWatch dashboard
- Process DLQ entries after main run
- Run DESeq2 normalization per tissue
- Generate final atlas TSV files

### 19.5 Regression testing for version upgrades [Source: maintainability]

When upgrading STAR, SRA Toolkit, Ensembl annotations, or DESeq2:
1. Process 50 "golden set" reference samples with old and new versions
2. Compare outputs (correlation ≥ 0.99 for gene counts)
3. Document differences in a version upgrade report
4. Store both outputs in S3 under versioned paths

---

## 20. Infrastructure as Code (Terraform)

### 20.1 Module structure

```
├── main.tf
├── variables.tf
├── outputs.tf
├── modules/
│   ├── networking/          # VPC, private subnets, security groups, VPC endpoints
│   ├── compute/
│   │   ├── nfs_server.tf    # c6in.xlarge, NFS exports, encrypted EBS
│   │   ├── worker_asg.tf    # Launch template, 2 ASGs (small + large), Spot config
│   │   └── ami.tf           # Packer build for worker AMI
│   ├── storage/
│   │   ├── s3.tf            # Results bucket, SSE-KMS, lifecycle policies, secure transport
│   │   └── ebs.tf           # EBS volume specs in launch template (encrypted)
│   ├── messaging/
│   │   ├── sqs.tf           # 2 queues + 2 DLQs, SSE-SQS
│   │   └── dynamodb.tf      # Table, GSIs, encryption
│   ├── security/
│   │   ├── iam.tf           # Worker role, NFS role, Lambda role (least privilege)
│   │   ├── kms.tf           # KMS keys for EBS, S3
│   │   └── cloudtrail.tf    # Audit trail with S3 Object Lock
│   └── monitoring/
│       ├── cloudwatch.tf    # Dashboards, alarms, log groups
│       └── lambda.tf        # Orphaned EBS cleanup Lambda
```

### 20.2 Key Terraform resources

```hcl
# Launch template with encrypted EBS, IMDSv2, and least-privilege IAM
resource "aws_launch_template" "worker" {
  image_id      = var.worker_ami_id
  instance_type = "r7a.2xlarge"

  metadata_options {
    http_tokens   = "required"  # IMDSv2 enforced
    http_endpoint = "enabled"
  }

  block_device_mappings {
    device_name = "/dev/sda1"
    ebs {
      volume_size           = 550
      volume_type           = "gp3"
      throughput            = 500
      iops                  = 3000
      encrypted             = true
      kms_key_id            = aws_kms_key.ebs.arn
      delete_on_termination = true
    }
  }

  iam_instance_profile {
    arn = aws_iam_instance_profile.worker.arn
  }

  vpc_security_group_ids = [aws_security_group.worker.id]
  user_data              = base64encode(templatefile("worker-init.sh", {
    sqs_queue_url  = var.sqs_queue_url
    nfs_server     = aws_instance.nfs_server.private_ip
    s3_bucket      = aws_s3_bucket.results.id
    dynamodb_table = aws_dynamodb_table.metadata.name
  }))
}

# SQS with encryption and DLQ
resource "aws_sqs_queue" "small_files" {
  name                       = "star-pipeline-small"
  visibility_timeout_seconds = 1800
  sqs_managed_sse_enabled    = true
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.small_dlq.arn
    maxReceiveCount     = 3
  })
}

# S3 with KMS encryption and secure transport enforcement
resource "aws_s3_bucket_policy" "enforce_tls" {
  bucket = aws_s3_bucket.results.id
  policy = jsonencode({
    Statement = [{
      Effect    = "Deny"
      Principal = "*"
      Action    = "s3:*"
      Resource  = ["${aws_s3_bucket.results.arn}/*"]
      Condition = { Bool = { "aws:SecureTransport" = "false" } }
    }]
  })
}
```

### 20.3 Worker AMI contents

Built with Packer from Amazon Linux 2023:
- SRA Toolkit 3.1.1 (pinned)
- STAR 2.7.10b (pinned)
- AWS CLI v2, jq, pigz
- CloudWatch agent
- NFS client utilities
- Worker script (`/opt/pipeline/worker.sh`)
- Early stopping monitor script
- Spot interruption handler (systemd service)

---

## 21. Timeline and Milestones

| Week | Activity | Deliverable |
|---|---|---|
| 1 | Terraform modules (VPC, SQS, DynamoDB, S3, IAM, KMS). Build AMI. STAR index generation. | Working infrastructure, STAR index on NFS |
| 1 | Phase 1 + Phase 2 testing | Validated single-sample and parallel processing |
| 2 | Phase 3 medium-scale validation. Double-queue tuning. | Validated resource sizing, cost model, go/no-go |
| 2 | Phase 4 full-scale execution | 7,250 samples processed |
| 3 | DESeq2 normalization. Quality review. Atlas assembly. | 20 tissue-specific normalized count matrices |
| 3 | DLQ processing. Documentation. Infrastructure teardown. | Complete atlas, final report |

---

## 22. Risks and Mitigations

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Spot capacity unavailable for r7a.2xlarge | Medium | Delayed processing | Mixed instance ASG: fallback to r6a.2xlarge or r7i.2xlarge |
| NFS server failure during initialization | Low | Workers can't load index | Single-instance ASG with auto-recovery; workers retry mount 3x |
| NCBI rate limiting on prefetch | Low | Slower downloads | Configure S3 source; rate-limit SQS dispatch |
| > 50% of samples fail quality filters | Low | Insufficient atlas coverage | Expand to 600 samples per tissue; review query criteria |
| EBS IOPS bottleneck for large files | Medium | Slow fasterq-dump | Upgrade to io2 volumes for large-file queue workers |
| NAT Gateway misconfiguration (no VPC endpoint) | Medium | $765 surprise cost | Terraform validation; VPC endpoint in IaC |
| Spot price spike | Low | Higher cost | Set max Spot price; fallback to on-demand for remainder |
| Orphaned EBS after Spot termination | Low | Cost + data residual risk | `DeleteOnTermination` + daily Lambda sweep + EBS encryption |
| dbGaP controlled-access data in input set | Low | Regulatory violation | Metadata query filters; automated check during SRA ID selection |

---

## 23. Summary of Key Design Decisions

| Decision | Rationale |
|---|---|
| AWS over other clouds | SRA data locality in us-east-1 (saves $1,530 egress) |
| EC2 over Fargate | 49% faster, consistent CPU, controllable instance type |
| r7a.2xlarge | Fastest + cheapest for STAR; 8 physical cores match STAR threading |
| `--outSAMtype None` | Eliminates BAM I/O + sorting memory (saves 1% OOM, reduces worst-case RAM by 20.5 GiB) |
| Ensembl Release 111 | 29.5 GiB index vs 85 GiB (Release 108); 12x faster alignment |
| SQS over Nextflow | Simpler for embarrassingly parallel workload; DynamoDB compensates for provenance |
| Double-queue | Reduces Spot exposure for large files; optimizes EBS utilization |
| NFS over EFS/S3/AMI | Validated, simple, adequate for 50 workers |
| Combined Stage 1+2 | Eliminates inter-stage transfer; logical separation preserved for maintainability |
| VPC S3 endpoint for SRA | Eliminates ~$765 NAT Gateway cost |
| EBS encryption mandatory | Mitigates residual data risk from Spot terminations |
| IMDSv2 enforced | Prevents SSRF credential theft from third-party tools |
| Tissue-specific thresholds | Accommodates immunological tissue mapping rate variation |

---

## Appendix A: Comparison Analysis

### Dimension Winners

| Dimension | Weight | Winner | Justification |
|---|---|---|---|
| Infrastructure and Portability | 3 | Critical-review | Most honest about cloud portability + documented alternatives |
| Fault Tolerance and Reliability | 3 | Maintainability | DynamoDB conditional writes + reprocessing CLI + GSI design |
| Cost and Performance Optimization | 2 | Performance | Parallelism scaling model + double-queue implementation |
| Data Management and Storage | 1 | Maintainability | Storage lifecycle tiers + FASTQ persistence trade-off |
| Migration Sequencing and Testing | 1 | Maintainability | Regression testing for upgrades + deployment procedure |

### Disagreement Classifications

| Topic | Classification | Resolution |
|---|---|---|
| Single queue vs double queue | GENUINE TRADE-OFF | Adopted double-queue (performance benefit outweighs complexity) |
| BAM output (SortedByCoordinate vs None) | COMPLEMENTARY | `--outSAMtype None` for atlas; BAM available as reprocessing option |
| FASTQ persistence to S3 | GENUINE TRADE-OFF | Skip by default (cost); optional with lifecycle policy for debugging |
| SQS vs Nextflow | GENUINE TRADE-OFF | SQS for this workload; documented Nextflow as alternative for recurring service |
| NAT Gateway handling | COMPLEMENTARY | All plans identified it; merged the VPC endpoint + S3 protocol solution |
| Terraform detail level | ARBITRARY DIVERGENCE | Used security plan's more specific HCL with IMDSv2/encryption |
| Combined vs split stages | COMPLEMENTARY | Combined physical execution with logical separation (maintainability) |

### Unique Insights Included

- **[Source: critical-review]**: `--outSAMtype None` (single most impactful memory/IO optimization), tissue-specific early-stop thresholds, strandedness handling, numerical reproducibility analysis, HISAT2/Salmon comparison, cloud portability caveat
- **[Source: maintainability]**: Stage independence principle, STAR/Ensembl upgrade runbooks, `controller.py reprocess` CLI, `tissue_config.json`, DynamoDB conditional writes with GSIs, regression testing with golden set, combined Stage 1+2 rationale
- **[Source: performance]**: Double-queue architecture, parallelism scaling table, large-files-first ordering for tail latency, fasterq-dump disk space peak analysis
- **[Source: security]**: IAM least-privilege policies, IMDSv2 enforcement rationale, CloudTrail with S3 Object Lock, orphaned EBS Lambda sweep, `root_squash` on NFS, HIPAA/IRB/dbGaP regulatory analysis, Spot termination data wiping

### Unique Insights Excluded

- **Performance's EBS cost discrepancy analysis** (hourly vs monthly billing confusion): Excluded because the corrected pro-rated calculation is included directly.
- **Critical-review's HISAT2 Lambda chunking detail**: Mentioned briefly but not elaborated — adds complexity without accuracy benefit at this scale.
- **Security's `stunnel` for NFS encryption**: Excluded — the STAR index is publicly available data, and NFS stays within VPC; `stunnel` adds complexity for negligible security gain.
