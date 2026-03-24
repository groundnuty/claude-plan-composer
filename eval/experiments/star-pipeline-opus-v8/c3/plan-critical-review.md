# Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas: Implementation Plan with Critical Review

---

## 1. Executive Summary

This plan describes the migration of a SLURM-based RNA-seq pipeline to AWS for building a Transcriptomics Atlas across 20 human tissue types. The pipeline processes ~7,250 SRA files (~17 TB compressed) through three stages: SRA download/conversion, STAR alignment with gene counting, and DESeq2 normalization. The architecture uses EC2 Spot instances (r7a.2xlarge, 8 vCPU, 64 GiB RAM) in an AutoScaling Group, coordinated via SQS, with an NFS-served STAR genome index, EBS local storage, DynamoDB for metadata tracking, and S3 for results. Key optimizations include early stopping of low-quality alignments (23% STAR time savings), Ensembl Release 111 genome index (29.5 GiB vs. 85 GiB for Release 108, yielding 12x faster alignment), and 8-vCPU instances matched to STAR's scalability sweet spot. Estimated cost: ~$477 at scale with Spot pricing.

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

**Critical gap in the serverless comparison:** The evaluation only tested *serverless* offerings. GCP Compute Engine and Azure VMs were not benchmarked. Both can provision instances with 64+ GiB RAM and run STAR equivalently to EC2. The AWS choice is therefore justified primarily by **SRA data locality**, not by compute capability exclusivity. If a future dataset resides in GCP or Azure, those platforms' VM-based compute would be equally viable for STAR alignment — only the data transfer cost argument changes.

**Recommendation:** Accept AWS as the correct choice for this specific dataset due to SRA co-location in us-east-1, but document that the architecture pattern (queue-driven autoscaling workers with NFS index) is portable to GCP Compute Engine or Azure VMs should data locality shift.

### 2.2 EC2 vs. ECS Fargate

Benchmarking from Kica et al. (CCGrid 2025) shows that processing 1,000 SRA files took 207h on Fargate vs. 138.6h on EC2 — a 49% overhead. Fargate uses older-generation CPUs (5th/6th gen AMD EPYC / Intel Xeon) with no user control over CPU model, and costs $127 vs. $96 for EC2. The Fargate experiment also had 11 out of 1,000 files fail due to insufficient memory at 48 GB RAM allocation.

**Verdict:** EC2 is the correct choice for this scale (~7,250 files). Fargate is a valid alternative for smaller incremental updates where operational simplicity outweighs cost.

---

## 3. Architecture Overview

```
                                    NFS on EC2 instance
                                    ┌──────────────┐
                                    │  STAR index   │
                                    │  (29.5 GiB)   │
                                    └──────┬───────┘
                                           │ mount
NCBI SRA ──► Metadata ──► SQS Queue ──► EC2 Spot Workers ──► S3 (results)
(us-east-1)   Query                    (AutoScaling Group)
              System                    r7a.2xlarge × 50      DynamoDB
                                        EBS 550GB GP3          (metadata)
                                                              CloudWatch
                                                              (metrics)
```

### 3.1 Component inventory

| Component | AWS Service | Purpose |
|---|---|---|
| Job queue | SQS (Standard) | Distribute SRA IDs to workers |
| Compute workers | EC2 Spot (r7a.2xlarge) | Run download + alignment pipeline |
| STAR index storage | NFS on EC2 (c6in.xlarge) | Serve 29.5 GiB index to all workers |
| Local scratch | EBS GP3 (550 GB, 500 MiB/s, 3000 IOPS) | SRA, FASTQ, BAM intermediates |
| Results storage | S3 bucket | GeneCounts TSV, logs, final matrices |
| Metadata & tracking | DynamoDB | Per-sample status, metrics, deduplication |
| Monitoring | CloudWatch | CPU, memory, disk utilization, custom metrics |
| Infrastructure | Terraform | Reproducible deployment |
| Normalization | Separate EC2 or local | R/DESeq2 on aggregated counts |

---

## 4. Resource Management and Instance Sizing

### 4.1 Memory budget analysis for r7a.2xlarge (64 GiB RAM)

The 64 GiB RAM ceiling on r7a.2xlarge must be validated against worst-case concurrent memory demands:

| Component | Typical | Worst-case | Notes |
|---|---|---|---|
| STAR genome index (Release 111) | 29.5 GiB | 29.5 GiB | Fixed; loaded into shared memory |
| STAR alignment working memory | 2–4 GiB | 6 GiB | Depends on read count and splice complexity |
| BAM sorting buffers | 1–2 GiB | 20.5 GiB | Outlier files with very high read counts |
| OS + SRA Toolkit | 1–2 GiB | 3 GiB | fasterq-dump memory + OS overhead |
| **Total** | **34–37.5 GiB** | **~59 GiB** | |

**Critical finding:** The worst case (29.5 + 20.5 + 6 + 3 = 59 GiB) fits within 64 GiB, but with only ~5 GiB headroom. The Kica et al. large-scale experiment confirmed that 1.7% of samples exceeded 60% memory utilization on 64 GiB instances, and 1% failed with out-of-memory during BAM sorting. This is an acceptable failure rate for a pipeline that retries failed samples.

**Mitigation strategies:**
1. **`--limitBAMsortRAM`**: Set STAR's BAM sort RAM limit to 20 GiB explicitly. Files exceeding this will fail fast rather than triggering OOM kills.
2. **Retry on larger instance**: Failed OOM samples (expected: ~1% = ~72 files) are requeued to a secondary SQS queue serviced by r7a.4xlarge instances (128 GiB RAM) on-demand. This avoids over-provisioning the entire fleet for the 1% tail.
3. **`--outSAMtype BAM Unsorted`**: For the atlas use case, sorted BAM is not needed — only GeneCounts output matters. Using unsorted BAM output eliminates the 20.5 GiB BAM sorting buffer entirely, dropping worst-case to ~38.5 GiB. **This is the recommended approach** since the pipeline only needs `ReadsPerGene.out.tab`, not the BAM file itself.

**Recommendation:** Use `--outSAMtype BAM Unsorted` (or `--outSAMtype None` if GeneCounts is the sole output needed) to eliminate BAM sorting memory pressure entirely. The 64 GiB ceiling is validated as safe under this configuration.

### 4.2 Storage sizing

Each worker needs local scratch storage for one sample at a time:

| Data | Size range | Notes |
|---|---|---|
| SRA file (compressed) | 200 MB – 30 GB | Downloaded via prefetch |
| FASTQ files (paired-end) | 1.5 GB – 510 GB | Mean 7.5x SRA size, outliers up to 17x |
| BAM output | 0.5 GB – 100 GB | If kept; unnecessary if using `--outSAMtype None` |
| fasterq-dump temp files | Up to 2x SRA size | Temporary during conversion |
| **Total worst-case** | **~550 GB** | With BAM; ~250 GB without |

**EBS configuration:** GP3, 550 GB, 500 MiB/s throughput, 3000 IOPS. Cost: ~$0.08/GB/month = $44/month for the volume, but billed per-second of attachment.

### 4.3 Thread allocation

STAR scalability analysis (Kica et al., ICCS 2025) shows efficiency drops significantly above 8 threads on SMT-enabled instances. The r7a.2xlarge has 8 vCPUs (8 physical cores, no SMT on AMD EPYC 9R14), making it the ideal match: all 8 threads are used by STAR with ~90% efficiency.

**STAR invocation:**
```bash
STAR --runThreadN 8 \
     --genomeDir /mnt/nfs/star_index \
     --readFilesIn ${SAMPLE}_1.fastq ${SAMPLE}_2.fastq \
     --quantMode GeneCounts \
     --outSAMtype None \
     --outFileNamePrefix STAR_${SAMPLE}
```

Using `--outSAMtype None` when only GeneCounts are needed eliminates BAM I/O entirely, reducing both disk and memory requirements.

---

## 5. Pipeline Orchestration

### 5.1 Orchestration approach: SQS-driven polling vs. workflow engines

**Options evaluated:**

| Approach | Fault tolerance | Resumability | Operational complexity | Fit for this workload |
|---|---|---|---|---|
| **Custom SQS polling** | Built-in (visibility timeout, DLQ) | Natural (unprocessed messages stay in queue) | Low (simple bash loop) | Excellent — embarrassingly parallel |
| Nextflow | Retry policies, error handlers | Checkpoint/resume with `-resume` | Medium (requires Nextflow Tower or head node) | Good, but overhead for simple DAG |
| Cromwell/WDL | Backend-specific | Call caching | High (server deployment, database) | Overkill for linear per-sample pipeline |
| AWS Batch | Job dependencies, retries | Array jobs with automatic retry | Medium (job definitions, compute environments) | Good alternative |
| AWS Step Functions | Built-in state management | Full state persistence | Medium-High (state machine definition) | Over-engineered for this pattern |

**Chosen approach: SQS-driven polling with DynamoDB tracking.**

**Justification:** This pipeline is embarrassingly parallel — each sample is fully independent through stages 1–2, with no inter-sample dependencies until DESeq2 normalization. The workload is a simple "process N independent items" pattern, not a complex DAG. SQS provides:
- Automatic retry via visibility timeout (if a worker dies, the message reappears)
- Dead-letter queue for permanently failed samples
- No head node or orchestration server to manage
- Workers self-scale: new instances immediately start consuming from the queue

**Critical caveat:** This architecture lacks the workflow provenance, parameter versioning, and reproducibility features of Nextflow/Cromwell. For a research pipeline where exact parameter tracking matters, Nextflow with AWS Batch as the executor would provide better audit trails. The SQS approach trades provenance for simplicity.

**Recommendation:** For the initial production run, use SQS polling. If the pipeline becomes a recurring service, migrate to Nextflow with AWS Batch for better reproducibility tracking.

### 5.2 Worker lifecycle

Each EC2 Spot worker executes this loop after initialization:

```
1. Mount NFS share containing STAR index
2. Load STAR index into shared memory (STAR --genomeLoad LoadAndExit)
   └── Takes ~8.3 minutes for 29.5 GiB index from NFS
3. Loop:
   a. Poll SQS for next SRA ID (long-poll, 20s timeout)
   b. If no message after 5 consecutive empty polls → self-terminate
   c. Download SRA file (prefetch)
   d. Convert to FASTQ (fasterq-dump)
   e. Run STAR alignment with early stopping monitor
   f. Upload GeneCounts + logs to S3
   g. Write metadata to DynamoDB
   h. Delete SQS message (acknowledge completion)
   i. Clean up local EBS (delete SRA, FASTQ, BAM files)
```

### 5.3 AutoScaling configuration

- **Desired capacity:** 50 instances (matches validated large-scale experiment)
- **Min capacity:** 0
- **Max capacity:** 80 (allows headroom for retries)
- **Scaling trigger:** SQS queue depth (ApproximateNumberOfMessagesVisible)
- **Scale-in policy:** Workers self-terminate when queue is empty; ASG replaces only if queue refills
- **Spot interruption handling:** 2-minute warning → worker abandons current sample (message returns to queue via visibility timeout expiry), instance terminates gracefully

---

## 6. Detailed Per-Stage Design

### 6.1 Stage 1: Download and Convert (prefetch + fasterq-dump)

**Checkpointing between prefetch and fasterq-dump:**

This is a critical gap in naive implementations. A 30 GB SRA download that succeeds but whose fasterq-dump conversion fails (disk full, corrupt file, timeout) should not require re-downloading.

**Implementation:**
```bash
# Phase 1: Download with checkpointing
prefetch --max-size 35G --output-directory /scratch/sra/ ${SRA_ID}
if [ $? -ne 0 ]; then
    log_failure "prefetch" ${SRA_ID}
    # Message returns to queue via visibility timeout
    exit 1
fi

# Checkpoint: record successful download in DynamoDB
aws dynamodb put-item --table-name pipeline-status \
    --item '{"sra_id":{"S":"'${SRA_ID}'"},"stage":{"S":"downloaded"},"timestamp":{"N":"'$(date +%s)'"}}'

# Phase 2: Convert to FASTQ
fasterq-dump --split-files --threads 4 --temp /scratch/tmp/ \
    --outdir /scratch/fastq/ /scratch/sra/${SRA_ID}/${SRA_ID}.sra
if [ $? -ne 0 ]; then
    log_failure "fasterq-dump" ${SRA_ID}
    # SRA file is kept; on retry, skip prefetch if DynamoDB shows "downloaded"
    exit 1
fi

# Checkpoint: record successful conversion
# Delete SRA file to reclaim space
rm -rf /scratch/sra/${SRA_ID}/
```

**On retry:** The worker checks DynamoDB before prefetch. If the SRA ID is marked "downloaded" and the `.sra` file exists on disk (same worker), it skips directly to fasterq-dump. If it's a different worker (Spot interruption), the SRA file must be re-downloaded — but this is unavoidable without shared persistent storage, and the cost of re-download is low relative to alignment.

**fasterq-dump temporary space:** fasterq-dump requires temporary space roughly equal to the output FASTQ size during sorting. For a 30 GB SRA file producing ~225 GB FASTQ (7.5x), the temp directory needs ~225 GB. The 550 GB EBS volume accommodates this: 30 GB SRA + 225 GB FASTQ + 225 GB temp = 480 GB peak. Outlier files (17x expansion = 510 GB FASTQ) would exceed this; these files should be identified by SRA metadata (spot count) and routed to workers with larger EBS volumes.

**Download failure handling:**
- Network timeout: Retry up to 3 times with exponential backoff (prefetch supports `--retry`)
- File corruption: Validate SRA file with `vdb-validate` before conversion
- NCBI throttling: Implement rate limiting (max 3 concurrent prefetch per instance is unnecessary since we process one sample at a time; rate limiting is at the fleet level via SQS message dispatch rate)

### 6.2 Stage 2: STAR Alignment with Early Stopping

**Core alignment command:**
```bash
STAR --runThreadN 8 \
     --genomeDir /mnt/nfs/star_index \
     --genomeLoad LoadAndKeep \
     --readFilesIn /scratch/fastq/${SRA_ID}_1.fastq /scratch/fastq/${SRA_ID}_2.fastq \
     --quantMode GeneCounts \
     --outSAMtype None \
     --outFileNamePrefix /scratch/star_output/STAR_${SRA_ID}
```

**Early stopping implementation:**

STAR writes `Log.progress.out` during alignment, reporting the current mapping rate. A monitoring process checks this file:

```bash
# Background monitor
while true; do
    sleep 30
    if [ -f /scratch/star_output/STAR_${SRA_ID}Log.progress.out ]; then
        # Parse mapping rate after 10% of reads processed
        MAPPED=$(tail -1 Log.progress.out | awk '{print $8}')  # % mapped
        PROCESSED=$(tail -1 Log.progress.out | awk '{print $2}')  # reads processed
        TOTAL_READS=$(get_total_reads ${SRA_ID})  # from FASTQ line count / 4

        PERCENT_DONE=$(echo "$PROCESSED / $TOTAL_READS * 100" | bc -l)

        if (( $(echo "$PERCENT_DONE > 10" | bc -l) )) && \
           (( $(echo "$MAPPED < 30" | bc -l) )); then
            kill $(pgrep -f "STAR.*${SRA_ID}")
            log_early_stop ${SRA_ID} ${MAPPED}
            break
        fi
    fi
done &
MONITOR_PID=$!
```

**Early stopping parameters:**
- **Threshold:** Mapping rate < 30% after processing ≥ 10% of reads
- **Expected savings:** ~23% of total STAR execution time (validated on 7,216 files)
- **False terminations:** Analysis of 1,000 files showed 38 early terminations, all confirmed as non-mRNA data (single-cell libraries mislabeled in SRA metadata)

**Tissue-specific threshold considerations:**

Mapping rates varied from 57% to 87% across tissues in the large-scale experiment. The 30% early-stopping threshold is a global floor, well below any tissue's expected range. However:

- **Immunological libraries (e.g., TCR repertoire sequencing):** These may have legitimately low mapping rates against the standard genome because TCR rearrangements create sequences not present in the reference. For lymphocytes and lymphoid tissue, consider lowering the threshold to 20% or disabling early stopping, and applying a separate post-hoc quality filter.
- **Strandedness:** The current pipeline uses unstranded counting (column 1 of STAR's ReadsPerGene.out.tab). Some tissue types may have predominantly stranded library preparations. The pipeline should record all four columns of ReadsPerGene.out.tab and select the appropriate strand column during normalization based on the ratio of sense vs. antisense counts.

**Recommendation:** Use a configurable per-tissue threshold map:
```json
{
  "default": {"early_stop_threshold": 30, "min_final_mapping_rate": 50},
  "lymphocytes": {"early_stop_threshold": 15, "min_final_mapping_rate": 40},
  "lymphoid tissue": {"early_stop_threshold": 15, "min_final_mapping_rate": 40}
}
```

### 6.3 Stage 3: DESeq2 Normalization

Normalization runs **after** all per-sample alignments complete for a given tissue type. This is a batch operation, not per-sample.

**Input:** GeneCounts TSV files from STAR (`ReadsPerGene.out.tab`) for all passing samples in a tissue.

**Process:**
```R
library(DESeq2)

# Load count matrix from all samples for one tissue
count_files <- list.files(pattern = "ReadsPerGene.out.tab", path = tissue_dir)
count_matrix <- build_count_matrix(count_files)  # Combine column 2 (unstranded) from each file

# Create DESeq2 dataset (no design formula needed for normalization-only)
dds <- DESeqDataSetFromMatrix(countData = count_matrix,
                               colData = sample_metadata,
                               design = ~ 1)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

write.table(normalized_counts,
            file = paste0(tissue_name, "_normalized_counts.tsv"),
            sep = "\t", quote = FALSE, col.names = NA)
```

**Compute requirements:** DESeq2 normalization for 100–200 samples × ~60,000 genes requires ~4–8 GB RAM and completes in minutes. This can run on a single t3.xlarge instance or locally. No GPU or large instance needed.

**Execution:** Run as a post-processing step, either:
- On a single EC2 instance after all alignment jobs complete (triggered by SQS queue reaching zero + DynamoDB count matching expected samples)
- Locally after downloading GeneCounts from S3

---

## 7. STAR Index Distribution

### 7.1 NFS approach (recommended)

**Setup:** A single c6in.xlarge instance (4 vCPU, 32 GiB RAM, 25 Gbps network) runs an NFS server hosting the 29.5 GiB STAR index.

**Worker initialization:** Each EC2 worker mounts the NFS share at boot and runs `STAR --genomeLoad LoadAndExit` to load the index into shared memory. This takes ~8.3 minutes for 50 concurrent workers, validated experimentally.

**Cost:** The NFS instance runs for the entire experiment duration. At $0.291/hr (c6in.xlarge on-demand), a 24-hour experiment costs ~$7. Cross-AZ data transfer for 50 workers × 29.5 GiB = 1,475 GiB at $0.01/GB = $14.75.

**Scalability limit:** A single c6in.xlarge can serve 50 workers simultaneously. For larger fleet sizes, either use a c6in.2xlarge (50 Gbps) or stagger worker startup in waves of 50.

### 7.2 Alternatives considered

| Method | Pros | Cons |
|---|---|---|
| **NFS on EC2** (chosen) | Simple, workers mount and load to RAM directly | Cross-AZ transfer costs, single point of failure |
| **EFS (Elastic File System)** | Managed, multi-AZ, no server to maintain | Higher latency, higher cost per GB, potential throughput bottleneck during burst loading |
| **S3 + local copy** | No persistent server needed | Each worker downloads 29.5 GiB; 50 workers = 1.47 TB transfer; slower than NFS mount |
| **AMI with embedded index** | Zero initialization time | 29.5 GiB AMI is slow to launch; AMI must be rebuilt when index changes |
| **S3 Express One-Zone** | High throughput, low latency | Higher per-GB cost; newer service with less operational experience |

**Recommendation:** NFS for the initial deployment. Evaluate EFS or S3 Express One-Zone for the production service if the NFS server becomes an operational burden.

---

## 8. Quality Filtering

### 8.1 Multi-stage filtering strategy

Quality filtering occurs at four points:

1. **Pre-download (metadata filtering):**
   - Human origin, Illumina platform, paired-end reads
   - Compressed size 200 MB – 30 GB
   - Exclude known single-cell library types (10x Chromium, etc.) via SRA metadata
   - Sample up to 400 SRA IDs per tissue type (expecting ~50% pass rate for final 100–200)

2. **During alignment (early stopping):**
   - Kill STAR if mapping rate < 30% after 10% of reads processed
   - Saves compute on non-human or single-cell contamination
   - Record terminated samples in DynamoDB with reason

3. **Post-alignment (mapping rate filter):**
   - Discard samples with final mapping rate below tissue-specific threshold (default 50%)
   - Threshold is configurable per tissue based on expected mapping distributions

4. **Pre-normalization (outlier detection):**
   - Within each tissue group, identify samples with abnormal total count distributions
   - Remove samples with total counts > 3 standard deviations from the tissue mean
   - PCA-based outlier detection to catch mislabeled tissues

### 8.2 Handling false positives from SRA metadata

SRA metadata queries return false positives (non-human data despite filtering). The early stopping mechanism catches most of these (non-human data will have near-0% mapping rate to GRCh38). Additional validation:
- Check STAR's `Log.final.out` for % of reads mapped to too many loci (>50% suggests contamination)
- Check for unexpectedly high rRNA or mitochondrial mapping rates

---

## 9. Data Flow and Storage Lifecycle

### 9.1 Per-sample data flow

```
SRA (S3, NCBI)                              S3 (results bucket)
    │                                            ▲
    ▼ prefetch                                   │ upload
┌──────────────────── EBS (550 GB) ──────────────────────┐
│                                                         │
│  /scratch/sra/SRR123.sra          (200MB – 30GB)       │
│       │                                                 │
│       ▼ fasterq-dump                                    │
│  /scratch/fastq/SRR123_1.fastq    (1.5GB – 510GB)     │
│  /scratch/fastq/SRR123_2.fastq                         │
│       │          ↑ delete SRA after conversion          │
│       ▼ STAR                                            │
│  /scratch/star/STAR_SRR123ReadsPerGene.out.tab (< 5MB) │
│  /scratch/star/STAR_SRR123Log.final.out        (< 1MB) │
│       │          ↑ delete FASTQ after alignment         │
│       ▼ upload to S3                                    │
│                  ↑ delete star output after upload      │
└─────────────────────────────────────────────────────────┘
```

### 9.2 Cleanup policy

- **SRA files:** Deleted immediately after successful fasterq-dump conversion
- **FASTQ files:** Deleted immediately after STAR alignment completes (success or failure)
- **STAR output:** Uploaded to S3, then deleted from local disk
- **EBS volume:** Wiped between samples; volume is destroyed when instance terminates

### 9.3 S3 bucket structure

```
s3://transcriptomics-atlas/
├── gene_counts/
│   ├── adipose_tissue/
│   │   ├── SRR123_ReadsPerGene.out.tab
│   │   └── ...
│   └── {tissue_name}/
├── logs/
│   ├── SRR123_Log.final.out
│   └── ...
├── normalized/
│   ├── adipose_tissue_normalized_counts.tsv
│   └── ...
└── metadata/
    └── processing_summary.json
```

---

## 10. Error Handling

### 10.1 Error taxonomy and response

| Error type | Detection | Response | Retry? |
|---|---|---|---|
| prefetch network timeout | Non-zero exit code | Retry 3x with exponential backoff | Yes (same worker) |
| prefetch file not found | Exit code + log | Mark as invalid in DynamoDB, skip | No |
| fasterq-dump disk full | Exit code 1, disk check | Requeue to worker with larger EBS | Yes (different worker) |
| fasterq-dump corrupt SRA | Non-zero exit, validation | Re-download (clear checkpoint) | Yes (once) |
| STAR OOM | Exit code 137 (SIGKILL) | Requeue to r7a.4xlarge (128 GiB) | Yes (larger instance) |
| STAR early stop (low mapping) | Monitor kills STAR | Record metrics, mark as filtered | No |
| STAR low final mapping rate | Post-alignment check | Exclude from normalization | No |
| Spot interruption | 2-min warning signal | Abandon sample; message returns to SQS | Yes (automatic) |
| S3 upload failure | AWS SDK error | Retry 3x | Yes |
| NFS mount failure | Mount returns error | Retry mount 3x, then self-terminate | Yes (new instance) |

### 10.2 Dead-letter queue

SQS messages that fail processing 3 times are moved to a dead-letter queue (DLQ). After the main run completes, DLQ messages are inspected manually:
- OOM failures → reprocess on larger instances
- Persistent download failures → exclude from dataset
- Unexpected errors → debug and fix

### 10.3 Idempotency

Workers check DynamoDB before processing each sample. If a sample is already marked "completed" (e.g., by a previous worker before a Spot interruption), the message is deleted without reprocessing. This prevents duplicate work and ensures at-most-once processing.

---

## 11. Numerical Reproducibility

### 11.1 The CPU architecture question

**Concern:** Will STAR produce identical GeneCounts across AMD EPYC (r7a) versus Intel Xeon (r6i) instances?

**Analysis:** STAR's gene counting (`--quantMode GeneCounts`) counts reads that map unambiguously to annotated genes. The count is an integer — a read either maps to a gene or it doesn't. Floating-point differences in alignment scoring between CPU architectures could theoretically cause borderline reads to be assigned differently. However:

- STAR's alignment algorithm uses integer-based suffix array lookups, not floating-point scoring for the primary alignment
- The seed extension phase uses integer scores
- GeneCounts reports integer counts, not continuous values

**Practical impact:** Differences, if any, would affect a negligible number of borderline multi-mapping reads. For bulk RNA-seq with millions of reads per sample, the impact on normalized expression values would be undetectable.

**Fargate's mixed CPU pool** is a more concerning source of variability, since different tasks may run on different CPU generations within the same experiment. EC2 with a fixed instance type (r7a.2xlarge → always AMD EPYC 9R14) eliminates this variability.

**Recommendation:** Use a single instance type (r7a.2xlarge) for all alignment jobs to ensure architectural consistency. This is already the plan. No additional measures needed for GeneCounts reproducibility, but document the STAR version and index for full reproducibility metadata.

### 11.2 Reproducibility metadata

Each run should record:
- STAR version (2.7.10b or later)
- Genome index version (Ensembl Release 111, GRCh38 toplevel)
- GTF annotation version
- Instance type used
- SRA Toolkit version
- R version and DESeq2 version
- Per-sample: SRA ID, file size, read count, mapping rate, GeneCounts checksum

---

## 12. Alternative Aligners: STAR vs. HISAT2 vs. Salmon

### 12.1 Why STAR over HISAT2

| Criterion | STAR | HISAT2 |
|---|---|---|
| Memory requirement | ~32 GiB (index + working) | ~8 GiB |
| Accuracy (benchmarked) | Higher for novel junctions | Good for known junctions |
| Speed | Faster per-read | Slower per-read |
| GeneCounts output | Built-in (`--quantMode GeneCounts`) | Requires separate featureCounts step |
| Cloud cost implication | Needs 64 GiB instance | Could use 16 GiB instance |
| Lambda/serverless | Impossible (RAM) | Possible with FASTQ chunking |

**HISAT2 was demonstrated on AWS Lambda** using a split-align-merge strategy (Cinaglia et al., 2023), achieving 79–96% time reduction vs. local execution. This approach is viable for cost-sensitive scenarios but adds architectural complexity (chunking, merging, managing thousands of Lambda invocations per sample).

**STAR's accuracy advantage** is documented in Baruzzo et al. (Nature Methods, 2017) simulation benchmarks: STAR has higher sensitivity for novel splice junctions, which is important for a reference atlas that should capture the full breadth of tissue-specific splicing.

**Salmon pseudo-alignment** (Patro et al., 2017) is dramatically faster and uses ~13 GB RAM, but quantifies at the transcript level (not genome alignment). The existing SLURM scripts include Salmon as an alternative path, and the DESeq2 script uses tximport for Salmon data. Salmon is appropriate for differential expression analysis but provides less spatial information about novel transcripts.

**Recommendation:** Use STAR for the primary atlas (accuracy priority). Consider a parallel Salmon quantification run as a validation/comparison dataset. Do not use HISAT2 unless budget constraints force smaller instances — the complexity of FASTQ chunking and merging on Lambda outweighs the memory savings at this scale.

---

## 13. Cost Estimation

### 13.1 Compute costs

Based on the validated large-scale experiment (Kica et al., ICCS 2025): 7,216 SRA files processed in 1,102.5 node-hours on 50 × r7a.2xlarge Spot instances.

| Item | Calculation | Cost |
|---|---|---|
| EC2 Spot (r7a.2xlarge, ~$0.30/hr at 50% discount) | 1,102.5 hrs × $0.30 | $330.75 |
| NFS server (c6in.xlarge, on-demand, ~24 hrs) | 24 hrs × $0.291 | $6.98 |
| r7a.4xlarge for OOM retries (~72 files, ~2 hrs each) | 144 hrs × $0.60 × 0.5 (Spot) | $43.20 |
| **Compute subtotal** | | **~$381** |

### 13.2 Storage costs

| Item | Calculation | Cost |
|---|---|---|
| EBS GP3 (550 GB × 50 instances, ~24 hrs) | 50 × 550 GB × $0.08/GB/month × (1/720) | $3.06/hr × 24 hrs = $73.33 |
| S3 storage (GeneCounts + logs, ~50 GB total) | 50 GB × $0.023/GB/month | $1.15/month |
| S3 requests (PUT + GET) | ~15,000 PUTs + GETs | $0.08 |
| **Storage subtotal** | | **~$75** |

### 13.3 Data transfer costs

| Item | Calculation | Cost |
|---|---|---|
| NFS → workers (cross-AZ) | 50 workers × 29.5 GiB index | $14.75 |
| SRA download (same region, free) | 17 TB | $0 |
| S3 upload (same region, free) | ~50 GB | $0 |
| **Transfer subtotal** | | **~$15** |

### 13.4 Other costs

| Item | Cost |
|---|---|
| DynamoDB (on-demand, ~7,250 writes + reads) | $0.50 |
| CloudWatch (custom metrics, logs) | $5.00 |
| **Other subtotal** | **~$6** |

### 13.5 Total estimated cost

| Category | Cost | % |
|---|---|---|
| Compute | $381 | 80% |
| Storage (EBS) | $75 | 16% |
| Data transfer | $15 | 3% |
| Other | $6 | 1% |
| **Total** | **~$477** | |

**Per-sample cost:** $477 / 7,250 = **$0.066 per SRA file**

**Comparison:** The Kica et al. large-scale experiment reported $477 with optimizations (vs. ~$690 estimated without early stopping and with on-demand instances). This matches closely.

### 13.6 Cost optimization opportunities

- **Reduce EBS size:** 97% of SRA files are < 10 GB. Using a dual-queue architecture (small queue: 200 GB EBS; large queue: 550 GB EBS) could reduce EBS costs by ~40%.
- **Eliminate NFS cross-AZ transfer:** Pin all workers and NFS to a single AZ (saves $14.75 — minor).
- **Use `--outSAMtype None`:** Eliminates BAM I/O, reducing EBS IOPS needs; could downgrade from GP3 to GP2 for small files.

---

## 14. Testing Approach

### 14.1 Phase 1: Single-sample validation (1 hour)

**Goal:** Verify the Docker image, tool invocations, and data flow on one sample.

```bash
# Launch a single r7a.2xlarge on-demand instance
# Process one known-good SRA file (e.g., SRR13696760 from original scripts)
# Verify:
#   - prefetch downloads successfully
#   - fasterq-dump produces valid paired-end FASTQs
#   - STAR completes with expected mapping rate
#   - GeneCounts file is well-formed
#   - Upload to S3 succeeds
#   - DynamoDB entry is created correctly
```

**Validation criteria:**
- Mapping rate > 50% for the test sample
- GeneCounts has ~60,000 gene rows
- Total runtime < 30 minutes for a ~2 GB SRA file

### 14.2 Phase 2: Small-scale integration (2–4 hours)

**Goal:** Test parallelism, queue mechanics, and error handling with 50 samples (2–3 per tissue).

- Launch 5 workers + NFS server
- Populate SQS with 50 SRA IDs (include 2–3 known-bad IDs for error handling testing)
- Verify:
  - Workers process samples in parallel without conflicts
  - Early stopping triggers on bad samples
  - DynamoDB tracks all statuses correctly
  - Workers self-terminate when queue empties
  - Spot interruption simulation (terminate one instance mid-processing) results in message returning to queue

**Cost:** ~$5–10

### 14.3 Phase 3: Medium-scale validation (8–12 hours)

**Goal:** Process 500 samples (25 per tissue) to validate mapping rate distributions, resource utilization, and cost projections.

- Launch 20 workers
- Monitor CloudWatch dashboards for CPU, memory, disk utilization
- Validate that mapping rates fall within expected ranges per tissue
- Check for OOM events and calibrate `--limitBAMsortRAM`
- Validate DESeq2 normalization on the resulting counts
- Compare GeneCounts between r7a.2xlarge and one r6i.2xlarge sample for reproducibility verification

**Cost:** ~$30–50

### 14.4 Phase 4: Full-scale execution (~24 hours)

- Launch 50 workers
- Process all 7,250 SRA IDs
- Run DESeq2 normalization per tissue upon completion
- Generate final atlas TSV files

**Go/no-go criteria from Phase 3:**
- < 5% OOM failure rate
- Spot interruption rate < 10% of total instance-hours
- Per-sample cost within 20% of $0.066 target
- All 20 tissue types have ≥ 80 passing samples

---

## 15. Genome Index Preparation

### 15.1 One-time index generation

```bash
# Run on a single r7a.4xlarge (128 GiB RAM) or equivalent
STAR --runMode genomeGenerate \
     --runThreadN 16 \
     --genomeDir /data/star_index_r111 \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
     --sjdbOverhang 100
```

**Key parameter:** Use Ensembl Release 111 (not 108). Release 111's toplevel genome produces a 29.5 GiB index (vs. 85 GiB for Release 108), runs 12x faster on average, and has < 1% difference in mapping rates. This is the single most impactful optimization.

**Index distribution:** After generation, upload to the NFS server and to S3 as backup:
```bash
aws s3 sync /data/star_index_r111 s3://transcriptomics-atlas/reference/star_index_r111/
```

### 15.2 GTF annotation version

Use the matching Ensembl GTF for Release 111: `Homo_sapiens.GRCh38.111.gtf`. The GTF determines gene models for counting; mismatches between FASTA and GTF will produce incorrect counts.

---

## 16. Infrastructure as Code

### 16.1 Terraform resources

```
├── main.tf
├── variables.tf
├── outputs.tf
├── modules/
│   ├── networking/          # VPC, subnets (single AZ preferred), security groups
│   ├── compute/
│   │   ├── nfs_server.tf    # c6in.xlarge, NFS exports, EBS for index
│   │   ├── worker_asg.tf    # Launch template, ASG, Spot config
│   │   └── ami.tf           # Packer build for worker AMI
│   ├── storage/
│   │   ├── s3.tf            # Results bucket, lifecycle policies
│   │   └── ebs.tf           # EBS volume specs in launch template
│   ├── messaging/
│   │   ├── sqs.tf           # Main queue + DLQ
│   │   └── dynamodb.tf      # Status tracking table
│   └── monitoring/
│       └── cloudwatch.tf    # Dashboards, alarms
```

### 16.2 Worker AMI contents

Built with Packer, the AMI includes:
- Amazon Linux 2023
- SRA Toolkit 3.0.x (prefetch, fasterq-dump, vdb-validate)
- STAR 2.7.10b (or later, matching index generation version)
- AWS CLI v2
- CloudWatch agent
- Worker script (`/opt/pipeline/worker.sh`)
- NFS client utilities

---

## 17. Monitoring and Observability

### 17.1 CloudWatch dashboard

- **Queue metrics:** Messages visible, messages in-flight, DLQ depth
- **Fleet metrics:** Running instances, Spot interruptions, instance health
- **Per-instance metrics:** CPU utilization, memory usage, disk usage, network I/O
- **Pipeline metrics (custom):** Samples completed, samples failed, average processing time, mapping rate distribution

### 17.2 Alerting

| Alert | Condition | Action |
|---|---|---|
| DLQ depth > 10 | Multiple samples failing | Investigate error pattern |
| All instances terminated | ASG desired = 0 but queue not empty | Check Spot availability, switch to on-demand |
| NFS server down | Health check fails | Auto-restart via ASG (single-instance ASG) |
| Average mapping rate < 40% | Tissue batch anomaly | Review tissue query criteria |

---

## 18. Timeline and Milestones

| Week | Activity | Deliverable |
|---|---|---|
| 1 | Infrastructure setup: Terraform, AMI build, index generation | Working infrastructure, STAR index on NFS |
| 1 | Phase 1 + Phase 2 testing | Validated single-sample and parallel processing |
| 2 | Phase 3 medium-scale validation | Validated resource sizing, cost model |
| 2 | Phase 4 full-scale execution | 7,250 samples processed |
| 3 | DESeq2 normalization, quality review, atlas assembly | 20 tissue-specific normalized count matrices |

---

## 19. Risks and Mitigations

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Spot capacity unavailable for r7a.2xlarge | Medium | Delayed processing | Fallback to r6a.2xlarge or r7i.2xlarge (both 64 GiB); use mixed instance ASG |
| NFS server failure | Low | All workers stalled | Run NFS in single-instance ASG with auto-recovery; workers retry mount 3x |
| NCBI rate limiting on prefetch | Low | Slower downloads | Rate-limit SQS dispatch; contact NCBI for bulk access if needed |
| > 50% of samples fail quality filters | Low | Insufficient atlas coverage | Expand input selection to 600 samples per tissue; review query criteria |
| EBS IOPS bottleneck for large files | Medium | Slow fasterq-dump/STAR | Upgrade to io2 volumes for the large-file queue |
| Spot price spike | Low | Higher cost | Set max Spot price; fallback to on-demand for remaining samples |

---

## 20. Summary of Critical Review Points

1. **AWS justification is valid but incomplete:** AWS is chosen correctly for SRA data locality, but the serverless comparison should not be cited as evidence that other clouds *cannot* run STAR — only their serverless tiers cannot. GCP/Azure VMs are equally capable.

2. **64 GiB RAM is sufficient with `--outSAMtype None`:** The worst-case BAM sorting buffer (20.5 GiB) is the primary risk. Eliminating BAM output (unnecessary for GeneCounts-only pipeline) resolves this entirely. The 1% OOM rate observed in experiments was specifically from BAM sorting.

3. **Checkpointing between prefetch and fasterq-dump is essential:** DynamoDB-based checkpointing prevents re-downloading 30 GB files after conversion failures. This was not explicitly addressed in the reference papers.

4. **Tissue-specific parameters matter:** The 30% early-stopping threshold is a global default, but immunological tissues (lymphocytes, lymphoid tissue) may need lower thresholds. Strandedness detection should be automated per-sample.

5. **Numerical reproducibility is practically assured** with a fixed instance type (r7a.2xlarge) but would be at risk on Fargate's mixed CPU pool. GeneCounts are integer-based and architecturally stable.

6. **STAR is the correct choice** for a reference atlas prioritizing accuracy over cost. HISAT2's Lambda-based chunking approach adds complexity without accuracy gains. Salmon is a valid parallel track for validation but not a replacement.

7. **SQS polling is pragmatically correct** for this embarrassingly parallel workload, but lacks the provenance tracking of Nextflow/Cromwell. Acceptable for a one-time atlas build; reconsider for a recurring service.

8. **The dual-queue architecture** (proposed as future work in the papers) should be implemented from the start: route the 97% of files < 10 GB to workers with 200 GB EBS, saving ~40% on storage costs.
