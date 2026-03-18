# Plan

## AWS-based RNA-seq Pipeline for Human Transcriptomics Atlas — Implementation Plan with Critical Review

This plan details the migration of the Transcriptomics Atlas pipeline from SLURM-based HPC to AWS, processing ~7,250 SRA files (~17 TB compressed) across 20 human tissue types. It incorporates findings from three published papers by the Sano Centre / AGH team (Kica et al. 2024, 2025) and critically examines every major design decision.

---

## 1. Architecture Overview

### 1.1 Proposed Design

The architecture follows the proven pattern from Kica et al. (ICCS 2025), validated in a large-scale experiment processing 7,216 SRA files on 50 EC2 spot instances:

```
                         ┌─────────────────┐
                         │  NFS Instance    │
                         │  (STAR index)    │
                         └────────┬────────┘
                                  │ mount
┌──────────┐   SRA IDs   ┌───────┴────────┐    results    ┌─────┐
│ Metadata │ ──────────►  │   SQS Queue    │ ◄──────────►  │ S3  │
│ Query    │              └───────┬────────┘               └─────┘
└──────────┘                      │ poll
                         ┌────────┴────────┐    metrics    ┌──────────┐
                         │  EC2 Spot ASG    │ ──────────►  │ DynamoDB │
                         │  (workers)       │              └──────────┘
                         └─────────────────┘
```

**Core components:**
- **SQS queue**: Distributes SRA IDs to workers; provides at-least-once delivery, visibility timeout, and dead-letter queue for failures
- **EC2 Auto Scaling Group (spot)**: Workers launched from a custom AMI containing STAR 2.7.10b, SRA Toolkit 3.x, and pipeline scripts
- **NFS instance (c6in.xlarge)**: Serves the precomputed STAR genome index (~29.5 GiB, Ensembl release 111) to all workers via NFS mount
- **S3**: Stores final results (GeneCounts files, BAM files if needed, normalized matrices)
- **DynamoDB**: Tracks per-sample processing status, execution metadata, and metrics
- **CloudWatch**: Aggregates resource utilization metrics from all workers
- **Terraform**: Infrastructure-as-code for reproducible deployment

### 1.2 Critical Review of the Architecture

**Strengths confirmed by empirical data:**
- The large-scale experiment (Kica et al. ICCS 2025) processed all 7,216 files in ~1,102 node-hours at ~$477 total cost ($0.066/file). This is a validated, working architecture.
- 99% of files completed without errors. This is strong empirical evidence.

**Weaknesses and risks to challenge:**

1. **Single NFS server is a single point of failure.** If the c6in.xlarge instance crashes, all workers stall. The papers acknowledge underutilization post-initialization but don't address fault tolerance. **Mitigation:** Use Amazon EFS (Elastic File System) instead — it's managed, multi-AZ, and eliminates the SPOF. **Counter-argument:** EFS has higher latency and cost; the index is read once into memory, so NFS downtime only matters during the ~8-minute initialization window. The risk may be acceptable for a batch job.

2. **SQS at-least-once delivery can cause duplicate processing.** A worker might process a file, get interrupted before acknowledging, and the message becomes visible again. **Mitigation:** DynamoDB conditional writes for idempotency — before starting, check-and-set a "processing" status. If already processed, skip.

3. **No workflow orchestrator.** The architecture lacks a formal DAG engine (e.g., Step Functions, Airflow). The three pipeline stages (download → align → normalize) are run sequentially within each worker, and DESeq2 normalization requires all samples per tissue to complete. Without an orchestrator, how do you know when all samples for a tissue are done and DESeq2 can run? **This is a real gap.** The papers don't discuss this — they focus on the alignment step and treat normalization as a post-hoc activity.

---

## 2. Pipeline Stages — Detailed Design

### 2.1 Stage 1: Download and Convert (SRA → FASTQ)

**Implementation:**
```bash
# Download SRA file from NCBI (hosted on S3 in us-east-1)
prefetch --max-size 35G $SRA_ID

# Convert to paired-end FASTQ
fasterq-dump --split-files --threads 4 $SRA_ID

# Clean up SRA file
rm -f ${SRA_ID}/${SRA_ID}.sra
```

**Resource profile:** 80 GB RAM (per original SLURM script), 12 cores requested but fasterq-dump is I/O-bound. The existing HPC script uses `fastq-dump` (single-threaded); the cloud version should use `fasterq-dump` which is multi-threaded and faster.

**Critical observations:**

- **FASTQ expansion ratio is dangerously variable.** The papers report FASTQ files are 7.5x the SRA size on average, but outliers reach 17x. For a 30 GB SRA file, that's up to 510 GB of FASTQ. The 550 GB EBS volume used in the experiments could be insufficient for the largest files. **Risk: disk-full failures on the largest 3% of inputs.**
- **`fasterq-dump` requires temporary space during conversion** — roughly equal to the output size. So you need space for SRA + FASTQ + temp simultaneously. For a 30 GB SRA file with 17x expansion: 30 + 510 + 510 = 1,050 GB. The 550 GB disk is clearly insufficient.
- **Mitigation:** Use a two-queue architecture (proposed as future work in the ICCS 2025 paper): route files >10 GB to workers with larger EBS volumes (1 TB+), and files <10 GB to standard workers (550 GB). Since 97% of files are <10 GB, this only affects a small fraction of workers.
- **Network dependency:** Downloads come from NCBI's S3 bucket in us-east-1. Workers must be in us-east-1 to avoid cross-region transfer costs. If NCBI's infrastructure has an outage, the entire download pipeline stalls with no fallback.

### 2.2 Stage 2: Alignment (STAR)

**Implementation:**
```bash
STAR \
  --runThreadN 8 \
  --genomeDir /mnt/nfs/star_index \
  --readFilesIn ${SRA_ID}_1.fastq ${SRA_ID}_2.fastq \
  --outSAMtype BAM SortedByCoordinate \
  --quantMode GeneCounts \
  --outFileNamePrefix STAR_${SRA_ID}
```

**Key parameters from the papers:**
- STAR version 2.7.10b with `--quantMode GeneCounts`
- Ensembl release 111 "toplevel" genome index (29.5 GiB) — 12x faster than release 108 (85 GiB)
- 8 threads optimal for cost-efficiency (diminishing returns beyond 8 on non-SMT instances)
- Index loaded into shared memory via NFS mount; takes ~5-10 minutes per worker at startup

**Early stopping optimization (critical for cost):**
- Monitor `Log.progress.out` during alignment
- After 10% of reads are processed, if mapping rate < 30%, kill the STAR process
- This saved 23% of total STAR runtime in the large-scale experiment (Kica et al. ICCS 2025)
- Identified inputs are mostly single-cell sequencing data mislabeled as bulk RNA-seq

**Implementation of early stopping:**
```bash
# Background monitor process
while true; do
  sleep 30
  if [ -f Log.progress.out ]; then
    MAPPED=$(parse_mapping_rate Log.progress.out)
    PROGRESS=$(parse_progress Log.progress.out)
    if (( PROGRESS > 10 )) && (( MAPPED < 30 )); then
      kill $STAR_PID
      echo "EARLY_STOP: mapping rate ${MAPPED}% at ${PROGRESS}% progress" >> status.log
      break
    fi
  fi
done &
```

**Critical observations:**

- **The 30% mapping rate threshold is arbitrary.** The papers show that setting it at 80% would save 60% of compute time but would reject many valid samples. The right threshold depends on the downstream analysis goals — for a baseline atlas, 30% may be too permissive, including noisy samples. **Counter-argument:** The purpose is to cast a wide net initially; further quality filtering happens downstream. A higher threshold risks discarding rare tissue-specific expression patterns.
- **BAM sorting memory can cause OOM.** The ICCS 2025 paper reports 1% of files failed due to out-of-memory during BAM sorting. On r7a.2xlarge (64 GiB), STAR index takes ~30 GiB, leaving ~34 GiB. Most BAM sorts need 1-2 GiB, but outliers need 20+ GiB. **Mitigation:** Set `--limitBAMsortRAM` to cap BAM sort memory, or skip BAM output entirely if only GeneCounts are needed (use `--outSAMtype None` and rely solely on `--quantMode GeneCounts`).
- **Is BAM output even needed?** The original SLURM scripts produce BAM files, but the pipeline goal is gene expression matrices. If only GeneCounts are needed, producing BAMs is a massive waste of disk I/O and storage. **This should be challenged.** Skipping BAM output would eliminate the most common OOM failure mode and dramatically reduce disk requirements. **Counter-argument:** BAMs may be needed for downstream QC, variant calling, or reanalysis. The decision should be explicit.

### 2.3 Stage 3: Normalization (DESeq2)

**Implementation (adapted from existing R script):**
```r
library(DESeq2)

# For each tissue type, collect all GeneCounts files
count_files <- list.files(pattern = "ReadsPerGene.out.tab$", path = tissue_dir)

# Build count matrix from STAR GeneCounts output
count_matrix <- build_count_matrix(count_files)  # parse column 2 for unstranded

# Create DESeq2 dataset and normalize
dds <- DESeqDataSetFromMatrix(countData = count_matrix,
                               colData = sample_metadata,
                               design = ~ 1)  # no differential expression, just normalization
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

# Export
write.table(normalized_counts,
            file = paste0(tissue, "_normalized_counts.tsv"),
            sep = "\t", quote = FALSE, col.names = NA)
```

**Critical observations:**

- **The existing R script uses Salmon/tximport, not STAR GeneCounts.** The DESeq2 script in the repository (`salmon_deseq_tximport_export_atlas.R`) imports Salmon quantification via tximport. But the plan calls for STAR `--quantMode GeneCounts`. These are different quantification methods with different normalization pipelines. The DESeq2 import method must change from `DESeqDataSetFromTximport` to `DESeqDataSetFromMatrix` when using STAR counts. **This is a potential source of bugs if the existing script is reused without modification.**
- **The existing script has a bug:** Lines 37-38 show `dds = estimate\nSizeFactors(dds)` — a broken line that would cause an R error. Line 39 correctly calls `estimateSizeFactors`. This suggests the script may not have been thoroughly tested.
- **DESeq2 normalization requires all samples for a tissue to be complete.** This is a synchronization barrier — the pipeline cannot produce output until the last sample finishes alignment. With variable file sizes and early stopping, the tail latency problem is real: one large file can delay the entire tissue's normalization.
- **DESeq2 is computationally lightweight** compared to STAR. A single m5.large instance can normalize all 20 tissues in minutes. This step does not need the same infrastructure as alignment.
- **Where does DESeq2 run?** The architecture doesn't clearly specify. Options: (a) a separate EC2 instance triggered after all alignment for a tissue completes, (b) a Lambda function triggered by S3 events, (c) manual invocation. Option (a) requires knowing when all samples are done — back to the orchestration gap identified in Section 1.2.

---

## 3. Pipeline Orchestration

### 3.1 Proposed Approach

**Per-sample processing (Stages 1-2):**
1. A metadata query system generates the list of SRA IDs per tissue (up to 400 per tissue × 20 tissues = 8,000 IDs)
2. SRA IDs are pushed to an SQS queue as messages
3. Workers in the Auto Scaling Group poll the queue, process one SRA ID at a time through download → convert → align
4. On completion, the worker uploads GeneCounts to S3 (`s3://atlas-results/{tissue}/{SRA_ID}/ReadsPerGene.out.tab`) and writes a status record to DynamoDB
5. On failure, the message returns to the queue (visibility timeout) or goes to a dead-letter queue after N retries

**Per-tissue normalization (Stage 3):**
1. A coordinator process (Lambda or a small EC2 instance) periodically queries DynamoDB to check completion status per tissue
2. When all successfully aligned samples for a tissue are ready (or when a predefined timeout is reached), it triggers DESeq2 normalization
3. DESeq2 runs on a separate instance, reads GeneCounts from S3, produces normalized matrix, uploads to S3

### 3.2 Critical Review of Orchestration

- **The "check DynamoDB periodically" approach is fragile.** What defines "all samples ready"? If 380 out of 400 samples complete, 15 fail alignment, and 5 are in the dead-letter queue — is the tissue done? You need explicit logic for: minimum sample count per tissue (100-200 target), maximum wait time, and what to do with partial results.
- **Why not use AWS Step Functions?** A Step Functions state machine could model the per-sample workflow with built-in retry, error handling, and a Map state for parallelism. It would provide visibility into pipeline state, handle the completion detection problem, and integrate with SQS. **The main counter-argument** is cost: Step Functions charges per state transition. At ~7,250 samples × ~10 transitions each = 72,500 transitions × $0.025/1000 = $1.81 — negligible. However, Step Functions has a 25,000 concurrent execution limit and the Map state has a 10,000 item limit, which could be constraining.
- **AWS Batch is the elephant in the room.** It was designed for exactly this use case — submitting thousands of jobs with dependencies, automatic retry, spot instance management, and job queues. The papers mention AWS Batch as "similar alternatives" but dismiss it without evaluation. **The custom SQS + ASG architecture reinvents what Batch already provides.** Counter-argument: AWS Batch adds abstraction layers that may limit fine-tuning of instance configuration, and the team has validated the custom approach empirically.
- **Alternative: Nextflow/nf-core.** The bioinformatics community has mature workflow managers (Nextflow, Snakemake) with AWS integration. The nf-core/rnaseq pipeline is battle-tested and handles STAR alignment, quality filtering, and count generation. Using it would eliminate months of engineering. **Counter-arguments:** (1) Less control over optimizations like early stopping, (2) the team has domain expertise in the custom approach, (3) nf-core/rnaseq may use different tool versions or parameters.

---

## 4. Resource Management

### 4.1 Instance Selection

Based on the ICCS 2025 paper's cost-efficiency analysis:

| Instance | vCPU | Cores | RAM (GiB) | On-demand $/h | Spot ~$/h | Recommendation |
|----------|------|-------|-----------|---------------|-----------|----------------|
| r7a.2xlarge | 8 | 8 | 64 | $0.6086 | ~$0.25 | **Primary choice** — fastest, cheapest per file |
| r6a.2xlarge | 8 | 4 | 64 | $0.4536 | ~$0.18 | Fallback if r7a spot unavailable |
| r7i.2xlarge | 8 | 4 | 64 | $0.5292 | ~$0.22 | Second fallback |

**Worker configuration:**
- 8 vCPUs, 64 GiB RAM (r7a.2xlarge) — no SMT, 8 physical cores
- 550 GB GP3 EBS volume (500 MiB/s throughput, 3000 IOPS)
- Custom AMI with: STAR 2.7.10b, SRA Toolkit 3.x, pipeline scripts, NFS client
- STAR runs with `--runThreadN 8`

**Critical observations:**

- **64 GiB RAM may be tight.** STAR index = 29.5 GiB in memory + ~2 GiB for STAR working memory + BAM sort memory (variable, 1-20 GiB) + OS overhead (~2 GiB) + fasterq-dump during download of next file. Total: 34-54 GiB typical, up to 54+ GiB for large files. The 1% OOM failure rate confirms this. **Upgrading to r7a.4xlarge (128 GiB) would double the memory headroom at twice the cost.** This is probably not justified given the 99% success rate.
- **GP3 EBS at 500 MiB/s and 3000 IOPS: is this sufficient?** STAR is I/O-intensive during the reading of FASTQ files and writing of BAM/SAM. For an 80 GiB FASTQ file, sequential read at 500 MiB/s takes ~160 seconds. STAR execution for that size file is ~8000 seconds (from the paper's charts), so I/O is not the bottleneck. **However, fasterq-dump is I/O-bound** and benefits from higher throughput. The papers don't profile this step in detail.
- **550 GB EBS volume cost:** GP3 at $0.08/GB/month. For 50 workers × 550 GB = 27.5 TB. At 22 hours runtime: 27.5 TB × $0.08/730h × 22h = $0.066/GB-hour... approximately $2.63 per worker or $131.50 total. Not negligible — 18.5% of total cost per the paper's breakdown.

### 4.2 Auto Scaling Configuration

```
Desired capacity: 50 instances
Min capacity: 0
Max capacity: 50
Instance types: [r7a.2xlarge, r6a.2xlarge, r7i.2xlarge]  # diversified for spot availability
Allocation strategy: capacity-optimized  # prefer pools with most available capacity
```

**Spot interruption handling:**
- 2-minute warning via EC2 metadata endpoint
- Worker should: stop accepting new SRA IDs from queue, let current message visibility timeout expire (so another worker picks it up), upload any partial results, and shut down gracefully
- The ICCS 2025 experiment saw 138 interruptions across 50 instances over ~22 hours, wasting 2.9% of total runtime. This is acceptable for a batch workload.

**Critical observation:**
- **138 interruptions across 50 instances in 22 hours is ~0.13 interruptions/instance/hour.** This seems manageable but highly depends on market conditions at the time of execution. A burst of interruptions could leave the pipeline with very few workers. **Mitigation:** Set a minimum on-demand capacity (e.g., 5-10 instances) to guarantee baseline throughput. This increases cost by ~$30-60 but provides insurance.

### 4.3 NFS Server for STAR Index

**Configuration:**
- Instance: c6in.xlarge (4 vCPU, 8 GiB RAM, 25 Gbps network)
- Stores the 29.5 GiB STAR index on local SSD
- Workers mount via NFS and load index into shared memory during initialization (~8 minutes for 50 workers)

**Critical observations:**
- **NFS server must be in the same AZ as workers** to minimize latency and avoid cross-AZ data transfer costs ($0.01/GB). With 50 workers × 29.5 GiB = 1,475 GiB transferred → $14.75 in cross-AZ costs if in different AZs.
- **Amazon EFS vs. self-managed NFS:** EFS eliminates the SPOF and operational overhead. Cost: 29.5 GiB × $0.30/GB/month (standard) = $8.85/month, plus throughput charges. For 50 workers reading 29.5 GiB each in 14 minutes = ~107 MiB/s sustained throughput needed. EFS Bursting mode provides 100 MiB/s per TiB of storage — with only 29.5 GiB stored, burst throughput is very limited (~1.5 MiB/s baseline). **You would need EFS Provisioned Throughput or EFS Elastic Throughput mode**, adding cost. The self-managed NFS approach is actually simpler and cheaper for this specific pattern (one burst of reads at start, idle afterward).
- **Alternative: Bake the index into the AMI.** Pre-load the 29.5 GiB index as a file on the AMI's root volume. Each instance reads it from local EBS at boot — no NFS dependency. **Drawback:** AMI root volume is limited (default 8 GiB), but can be increased. A 40 GiB root volume adds ~$3.20/month. STAR's `--genomeLoad LoadAndKeep` loads from local disk to shared memory. This eliminates the NFS SPOF entirely. **Counter-argument:** Updating the index requires rebuilding the AMI, whereas NFS allows hot-swapping. For a one-shot batch processing job, the AMI approach may be superior.
- **Alternative: S3 + instance store.** Use instances with NVMe instance store (e.g., r6id.2xlarge), download index from S3 to local NVMe at boot. S3 download of 29.5 GiB at ~5 Gbps takes ~50 seconds. No NFS server needed. **This may be the best option** if NVMe instance types are available as spot.

---

## 5. Data Flow and Storage Lifecycle

### 5.1 Per-Sample Data Flow

```
Worker local disk (550 GB EBS GP3):

1. prefetch → /data/sra/{SRA_ID}.sra           (0.2-30 GB)
2. fasterq-dump → /data/fastq/{SRA_ID}_1.fastq  (1.5-510 GB)
                   /data/fastq/{SRA_ID}_2.fastq
   rm /data/sra/{SRA_ID}.sra                     (free SRA space)
3. STAR → /data/star/STAR_{SRA_ID}ReadsPerGene.out.tab  (~1 MB)
          /data/star/STAR_{SRA_ID}Aligned.sortedByCoord.out.bam (0.5-50 GB)
          /data/star/STAR_{SRA_ID}Log.final.out   (~2 KB)
   rm /data/fastq/{SRA_ID}_*.fastq               (free FASTQ space)
4. Upload to S3:
   - ReadsPerGene.out.tab → s3://atlas/{tissue}/{SRA_ID}/
   - Log.final.out → s3://atlas/{tissue}/{SRA_ID}/
   - (optionally) BAM → s3://atlas/{tissue}/{SRA_ID}/
5. rm /data/star/STAR_{SRA_ID}*                  (free all)
6. Write metadata to DynamoDB
7. Acknowledge SQS message
```

### 5.2 Peak Disk Usage Analysis

**Worst case (30 GB SRA file, 17x expansion):**
- SRA file: 30 GB
- fasterq-dump temp: ~510 GB
- FASTQ output: ~510 GB (two files)
- **Peak during conversion: 30 + 510 + 510 = 1,050 GB** → exceeds 550 GB

**Typical case (2.5 GB average SRA, 7.5x expansion):**
- SRA: 2.5 GB
- Temp: ~18.75 GB
- FASTQ: ~18.75 GB
- Peak: ~40 GB → well within 550 GB

**97th percentile (10 GB SRA, 7.5x expansion):**
- SRA: 10 GB
- Temp: ~75 GB
- FASTQ: ~75 GB
- Peak: ~160 GB → within 550 GB

**Mitigation for the long tail:**
- fasterq-dump's `--temp` flag can direct temporary files to a separate volume
- For files >10 GB, use workers with 1 TB EBS
- Or: Skip the largest files initially and process them on dedicated large-disk workers

### 5.3 S3 Storage Costs

**GeneCounts only (minimal):**
- ~7,250 files × ~1 MB = ~7.25 GB
- S3 cost: negligible ($0.17/month)

**With BAM files:**
- Average BAM: ~5 GB × 7,250 = ~36 TB
- S3 Standard: $0.023/GB/month → $828/month
- S3 Infrequent Access: $0.0125/GB/month → $450/month
- **This is significant recurring cost.** If BAMs aren't needed for downstream analysis, don't store them.

**Critical takeaway: Decide whether to keep BAMs before running the pipeline.** This single decision has a larger cost impact than all other optimizations combined over a 6-month storage horizon.

### 5.4 Cleanup and Lifecycle

- Worker local disk: cleaned after each sample; workers are ephemeral
- S3 GeneCounts: kept indefinitely (tiny)
- S3 BAMs: apply S3 Lifecycle policy (move to Glacier after 30 days, delete after 1 year) if kept
- DynamoDB records: kept for provenance and reprocessing decisions

---

## 6. Error Handling

### 6.1 Error Taxonomy

| Error Type | Frequency | Detection | Response |
|---|---|---|---|
| Download failure (network) | ~1-2% | Non-zero exit code from prefetch | Retry via SQS (message returns to queue after visibility timeout) |
| fasterq-dump disk full | ~1-3% (large files) | Non-zero exit, "No space left" | Route to large-disk worker queue; mark in DynamoDB |
| STAR OOM (BAM sort) | ~1% | STAR exit code, dmesg | Set `--limitBAMsortRAM 20000000000` or skip BAM output |
| Low mapping rate | ~5-10% | Early stopping monitor | Mark as FAILED_QUALITY in DynamoDB; do not retry |
| Non-human data | ~2-5% | Mapping rate < 5% | Mark as NON_HUMAN; caught by early stopping |
| Spot interruption | ~3% of runtime | EC2 metadata 2-min warning | Graceful shutdown; message returns to SQS |
| Corrupted SRA file | Rare | prefetch checksum failure | Retry once, then DLQ |

### 6.2 Retry Strategy

```
SQS Configuration:
  Visibility timeout: 3600 seconds (1 hour — covers most processing times)
  Max receive count: 3
  Dead-letter queue: atlas-dlq

Worker logic:
  1. Receive message (SRA_ID, tissue)
  2. Check DynamoDB: if status == COMPLETED, delete message, skip
  3. Set DynamoDB status = PROCESSING, instance_id, timestamp
  4. Process (download → align)
  5. On success: set status = COMPLETED, delete message
  6. On quality failure: set status = FAILED_QUALITY, delete message (don't retry)
  7. On transient failure: let visibility timeout expire (automatic retry)
  8. On permanent failure after 3 attempts: message goes to DLQ
```

### 6.3 Critical Review of Error Handling

- **Visibility timeout of 1 hour may be too short.** The largest files (30 GB SRA, 80 GiB FASTQ) can take 2-3 hours for STAR alignment. If the timeout expires mid-processing, another worker picks up the same message, wasting resources. **Mitigation:** Extend the visibility timeout dynamically using the `ChangeMessageVisibility` API call periodically during processing (heartbeat pattern).
- **The 30% mapping rate threshold doesn't catch all bad data.** Some single-cell libraries will map at 40-50% but produce meaningless bulk RNA-seq counts. Additional QC metrics needed: (a) percentage of reads mapping to rRNA (high → poor library prep), (b) gene body coverage uniformity, (c) percentage of reads mapping to mitochondrial genes. **Counter-argument:** These require additional tools (RSeQC, Picard) and add complexity. The simplicity of a mapping rate threshold may be worth the trade-off for a first pass.
- **What happens when a tissue consistently fails?** If a tissue's SRA metadata is poor and >50% of samples fail, you might not reach the 100-sample minimum. The pipeline should have an alert mechanism (CloudWatch alarm on DynamoDB failure count per tissue) to flag this early rather than discovering it after the entire run.

---

## 7. Quality Filtering

### 7.1 Pre-alignment Filtering

- **Metadata-based:** Filter SRA entries for human origin, Illumina platform, paired-end, compressed size 200 MB-30 GB (already done in sample selection)
- **Post-download:** Verify FASTQ headers contain expected Illumina format identifiers
- **Limitation:** Cannot reliably detect non-human data or low-quality libraries before alignment. The papers confirm this: "Input quality cannot be reliably determined before running alignment."

### 7.2 During-alignment Filtering (Early Stopping)

- Monitor `Log.progress.out` every 30 seconds
- After ≥10% of reads processed: if mapping rate < 30%, terminate STAR
- This catches single-cell data, non-human contamination, and severely degraded libraries
- Savings: ~23% of total STAR compute time (validated in large-scale experiment)

### 7.3 Post-alignment Filtering

Parse `Log.final.out` for each completed sample:
- **Uniquely mapped reads %**: accept if > 30% (consistent with early stopping threshold)
- **Total mapped reads**: accept if > 1 million (minimum for meaningful gene expression)
- **Multi-mapping %**: flag if > 40% (potential genomic DNA contamination)

### 7.4 Per-tissue Sample Selection for DESeq2

For each tissue:
1. Collect all samples that passed QC (target: 100-200 per tissue)
2. If >200 passed, select the 200 with highest uniquely-mapped read counts (better statistical power)
3. If <100 passed, flag the tissue for manual review — consider expanding the SRA query
4. Provide a QC summary report per tissue before running DESeq2

### 7.5 Critical Review of Quality Filtering

- **The 30% mapping rate threshold has no biological justification presented.** Different tissues may have legitimately different mapping rates. For example, immune cells (lymphocytes) may have higher rates of unmapped reads due to somatic recombination in immunoglobulin genes. A single threshold applied uniformly across 20 tissue types is a simplification. **Mitigation:** Consider tissue-specific thresholds based on pilot data.
- **No adapter trimming or quality trimming is performed.** Standard RNA-seq pipelines include a trimming step (Trim Galore, fastp) before alignment. STAR can soft-clip adapters, but untrimmed data may slightly reduce mapping rates. **Counter-argument:** The papers don't mention trimming, and STAR's soft-clipping generally handles adapters well for mapping rate purposes. Adding trimming would increase processing time and disk requirements for a marginal quality improvement.

---

## 8. Index Distribution Strategy

### 8.1 Recommended: NFS with S3 Backup

**Primary approach (validated by the papers):**
1. Pre-build STAR index on a dedicated instance:
   ```bash
   STAR --runMode genomeGenerate \
        --runThreadN 8 \
        --genomeDir /data/star_index \
        --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
        --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
        --sjdbOverhang 100
   ```
   (Note: The existing `star_index.slurm` script omits the GTF annotation file, which means STAR won't have splice junction information for `--quantMode GeneCounts`. **This is a critical parameter that must be included.**)
2. Upload index to S3: `s3://atlas-config/star-index-grch38-r111/`
3. Launch NFS server (c6in.xlarge), download index from S3
4. Workers mount NFS, STAR loads index into shared memory with `--genomeLoad LoadAndKeep`

**Alternative approaches evaluated:**

| Approach | Pros | Cons | Verdict |
|---|---|---|---|
| NFS (current) | Simple, validated, each worker loads from NFS directly to memory | SPOF, cross-AZ cost | **Recommended** for ≤50 workers |
| AMI-baked index | No network dependency | 30 GiB larger AMI, slow AMI updates | Good for one-shot runs |
| S3 → local EBS at boot | No server, simple | 29.5 GiB download per worker; ~50s on high-bandwidth instance | Good alternative |
| EFS | Managed, multi-AZ | Throughput limits, cost | Overkill for read-once pattern |
| S3 Express One-Zone | Low latency, high throughput | Higher $/GB, new service | Promising, untested for this use case |

### 8.2 Critical Review

- **The GTF file is missing from the existing index build script.** The `star_index.slurm` script runs: `STAR --runMode genomeGenerate --genomeDir "$INDEX" --genomeFastaFiles "$REF"/Homo_sapiens.GRCh38.dna.toplevel.fa`. Without `--sjdbGTFfile`, STAR cannot count reads per gene using `--quantMode GeneCounts`. The existing STAR alignment script also doesn't use `--quantMode GeneCounts` — it uses `--soloCBwhitelist None --soloType CB_UMI_Simple`, which is for **single-cell data**, not bulk RNA-seq. **The existing HPC scripts appear to be for a different (single-cell) use case or an earlier iteration of the pipeline.** The implementation must use the correct parameters for bulk RNA-seq quantification.
- **Index version matters enormously.** The jump from Ensembl release 108 to 111 reduced index size from 85 GiB to 29.5 GiB and gave 12x speedup. Using the wrong release would triple memory requirements and increase costs by an order of magnitude. **Always verify the index version before a large-scale run.**
- **`--genomeLoad LoadAndKeep` with NFS:** STAR loads the genome index into POSIX shared memory (`/dev/shm`). On Linux, `/dev/shm` defaults to 50% of RAM = 32 GiB on a 64 GiB instance. The 29.5 GiB index fits, but barely. If the OS uses any shared memory for other purposes, it could fail. **Mitigation:** Increase `/dev/shm` size in the AMI's fstab or use `--genomeLoad NoSharedMemory` (simpler but uses more RAM per STAR process).

---

## 9. Cost Estimation

### 9.1 Compute Costs

**Based on the large-scale experiment (Kica et al. ICCS 2025) with optimizations:**

| Component | Calculation | Cost |
|---|---|---|
| EC2 Spot (r7a.2xlarge) | 1,102 node-hours × ~$0.25/h (spot) | ~$275 |
| EC2 Spot (with 138 interruptions, 2.9% waste) | +$8 | ~$283 |
| NFS server (c6in.xlarge) | 22h × $0.23/h | ~$5 |
| DESeq2 instance | 2h × $0.10/h | ~$0.20 |
| **Total compute** | | **~$288** |

**On-demand pricing (for comparison):**
| Component | Calculation | Cost |
|---|---|---|
| EC2 On-demand (r7a.2xlarge) | 1,102 node-hours × $0.6086/h | ~$671 |

### 9.2 Storage Costs

| Component | Calculation | Cost |
|---|---|---|
| EBS GP3 (50 workers × 550 GB × 22h) | Prorated from $0.08/GB/month | ~$66 |
| S3 (GeneCounts only) | 7.25 GB × $0.023/GB | ~$0.17 |
| S3 (with BAMs, first month) | 36 TB × $0.023/GB | ~$828 |
| EBS for NFS server | 50 GB × $0.08/GB | ~$0.24 |
| **Total storage (no BAMs)** | | **~$66** |
| **Total storage (with BAMs/month)** | | **~$894** |

### 9.3 Data Transfer Costs

| Component | Calculation | Cost |
|---|---|---|
| SRA download (in-region, from NCBI S3) | Free (same region) | $0 |
| Cross-AZ NFS traffic | 50 × 29.5 GiB × $0.01/GB × 2 (in+out) | ~$29.50 |
| S3 upload (GeneCounts) | Free (same region upload) | $0 |
| S3 upload (BAMs) | Free (same region upload) | $0 |
| **Total transfer** | | **~$30** |

### 9.4 Other Costs

| Component | Calculation | Cost |
|---|---|---|
| DynamoDB | ~15,000 writes + reads, on-demand | ~$0.02 |
| SQS | ~30,000 messages | ~$0.01 |
| CloudWatch | Custom metrics, logs | ~$5 |
| **Total other** | | **~$5** |

### 9.5 Total Cost Summary

| Scenario | Cost |
|---|---|
| **Optimized (spot, no BAMs, early stopping)** | **~$389** |
| Optimized (spot, with BAM storage, 1 month) | ~$1,217 |
| On-demand (no BAMs) | ~$772 |
| On-demand (with BAMs, 1 month) | ~$1,600 |

### 9.6 Critical Review of Cost Estimates

- **The $477 reported in the ICCS 2025 paper is the best empirical reference.** My estimate of ~$389 is lower because I assume single-AZ NFS deployment (eliminating cross-AZ costs) and use current spot pricing. **The actual cost will depend on spot market conditions at execution time.** Spot prices can spike 2-5x during high-demand periods.
- **Hidden cost: developer time.** Building, testing, and debugging this custom infrastructure takes engineering weeks. At $100/h loaded cost, even 40 hours of engineering ($4,000) dwarfs the entire compute cost. **If this is a one-time run, using a managed service like AWS Batch or a workflow like Nextflow would be more cost-effective in total when including labor.**
- **The cost estimates assume single-pass processing.** If 5-10% of samples need reprocessing (bad data, parameter changes, bug fixes), add 5-10% to compute costs. If the entire pipeline needs re-running due to a parameter error (e.g., wrong GTF file), double the cost.
- **Opportunity cost of not using `--outSAMtype None`:** If BAMs aren't needed, switching to `--outSAMtype None` would reduce STAR runtime (no BAM writing/sorting), eliminate OOM failures, reduce EBS size requirements (smaller volumes = less cost), and eliminate BAM storage costs. **This single flag change could reduce total cost by 20-30%.**

---

## 10. Testing Approach

### 10.1 Phase 1: Unit Testing (1-2 days)

**Goal:** Verify each pipeline step works correctly in isolation on AWS.

1. **Infrastructure smoke test:**
   - Deploy Terraform stack in a test VPC
   - Verify NFS mount, SQS queue, S3 bucket, DynamoDB table creation
   - Launch a single on-demand instance from the custom AMI

2. **Single-sample end-to-end:**
   - Pick 3 SRA IDs of different sizes: small (~500 MB), medium (~3 GB), large (~15 GB)
   - Run the full pipeline (prefetch → fasterq-dump → STAR → upload) manually on one instance
   - Verify: GeneCounts file is valid, Log.final.out shows reasonable mapping rate, files are uploaded to S3 correctly
   - **Check that `--quantMode GeneCounts` produces non-empty ReadsPerGene.out.tab**
   - Compare GeneCounts output against a known reference (e.g., recount3 database)

3. **Early stopping test:**
   - Identify an SRA ID known to be single-cell data (should have low bulk mapping rate)
   - Verify early stopping triggers correctly within the first 10% of reads

**Estimated cost:** ~$5 (a few instance-hours)

### 10.2 Phase 2: Integration Testing (2-3 days)

**Goal:** Verify the queue-based architecture works at small scale.

1. **10-sample queue test:**
   - Push 10 SRA IDs (mixed sizes, one known-bad) to SQS
   - Launch 2 spot instances via ASG
   - Verify: all 10 messages processed, DynamoDB records created, known-bad sample marked as failed, good samples have GeneCounts in S3

2. **Spot interruption simulation:**
   - Manually terminate one instance mid-processing
   - Verify: interrupted message returns to queue and is processed by the surviving instance
   - Verify: DynamoDB correctly reflects the interruption

3. **DESeq2 integration test:**
   - Collect GeneCounts from 10 samples of the same tissue
   - Run DESeq2 normalization
   - Verify: output matrix has expected dimensions, no NAs, size factors are reasonable (0.5-2.0 range)

**Estimated cost:** ~$10

### 10.3 Phase 3: Pilot Run (3-5 days)

**Goal:** Process a meaningful subset to validate quality and performance at moderate scale.

1. **Single-tissue pilot:**
   - Select one tissue type (e.g., liver — well-characterized in literature)
   - Process all ~400 samples for that tissue
   - Launch 10 spot instances

2. **Validation criteria:**
   - ≥100 samples pass QC (mapping rate >30%, >1M uniquely mapped reads)
   - Mapping rate distribution consistent with expected range (57-87% per the large-scale experiment)
   - DESeq2 normalization produces biologically plausible results: housekeeping genes (GAPDH, ACTB) should have high, consistent expression; tissue-specific genes (ALB for liver) should be highly expressed
   - Cost per sample within 2x of the $0.066 target

3. **Performance profiling:**
   - Measure per-step timing (download, convert, align, upload) for all 400 samples
   - Identify bottlenecks and outliers
   - Validate that 550 GB EBS is sufficient for the file size distribution of this tissue

**Estimated cost:** ~$30-50

### 10.4 Phase 4: Full-Scale Execution

**Goal:** Process all 7,250 samples across 20 tissues.

1. Pre-flight checklist:
   - [ ] All Terraform resources deployed and verified
   - [ ] AMI tested and tagged with version
   - [ ] STAR index built with correct GTF file and verified
   - [ ] NFS server operational, index accessible
   - [ ] SQS queue loaded with all SRA IDs (batched by tissue)
   - [ ] DynamoDB table empty or previous run archived
   - [ ] CloudWatch dashboards configured
   - [ ] Budget alert set at $600 (1.5x expected cost)
   - [ ] Dead-letter queue alarm configured

2. Execution:
   - Launch ASG with 50 spot instances
   - Monitor CloudWatch: active instances, queue depth, processing rate
   - Expected completion: ~22 hours (based on the paper's large-scale experiment)

3. Post-processing:
   - Run DESeq2 normalization for each tissue
   - Generate QC report: per-tissue sample counts, mapping rate distributions, failure reasons
   - Export final normalized matrices to S3

**Estimated cost:** ~$389-500

### 10.5 Critical Review of Testing

- **Phase 1 is essential but often skipped.** The biggest risk is a parameter error in STAR (wrong index, missing GTF, wrong `--quantMode`) that produces empty or incorrect output for all 7,250 samples. **A single validation against a known reference dataset is the most important test.**
- **Phase 3 pilot results should be reviewed by a domain expert (bioinformatician)** before proceeding to full scale. Computational correctness does not guarantee biological validity.
- **There is no load test for the NFS server.** The pilot with 10 workers doesn't stress-test the NFS server under 50 concurrent connections. Consider a brief burst test: launch 50 instances simultaneously and verify all can load the index without NFS timeouts.
- **Reproducibility concern:** The pipeline should pin exact versions of STAR, SRA Toolkit, and the reference genome/GTF files. Any version change could alter results. The AMI should be immutable and version-tagged.

---

## 11. Operational Concerns

### 11.1 Monitoring and Observability

**CloudWatch dashboards:**
- Queue depth over time (should decrease monotonically)
- Active instance count (should stay near 50, drops indicate spot interruptions)
- Per-instance CPU and memory utilization
- Custom metric: samples processed per minute

**Alerts:**
- Queue depth not decreasing for >30 minutes → possible systemic failure
- >10 instances terminated in 5 minutes → spot market disruption, consider switching to on-demand
- DLQ message count > 50 → systematic data quality issue
- Per-tissue failure rate > 50% → metadata query may need refinement

### 11.2 Reproducibility and Provenance

For each processed sample, store in DynamoDB:
- SRA ID, tissue type, processing timestamp
- Instance type, instance ID, AZ
- STAR version, index version, GTF version
- Download duration, alignment duration, total duration
- Mapping rate, uniquely mapped reads, multi-mapped reads
- Final status (COMPLETED, FAILED_QUALITY, FAILED_ERROR)
- S3 paths for all outputs

### 11.3 Security

- EC2 instances use IAM roles (no hardcoded credentials)
- S3 bucket policy restricts access to the pipeline's IAM role
- VPC with private subnets for workers, NAT gateway for outbound internet (SRA downloads)
- SQS and DynamoDB accessed via VPC endpoints (no internet traversal)
- **Risk: NCBI data is public, but the pipeline processes it in your VPC.** Ensure no PII leaks into logs.

---

## 12. Summary of Identified Risks and Mitigations

| # | Risk | Severity | Likelihood | Mitigation |
|---|---|---|---|---|
| 1 | Wrong STAR parameters (missing GTF, wrong quantMode) | **Critical** | Medium | Phase 1 validation against known reference |
| 2 | NFS server failure during initialization | High | Low | EFS fallback or AMI-baked index |
| 3 | Disk-full on large files (>10 GB SRA) | Medium | ~3% of files | Two-queue architecture with large-disk workers |
| 4 | Spot market disruption (mass interruptions) | High | Low | On-demand minimum capacity (5-10 instances) |
| 5 | SQS visibility timeout too short for large files | Medium | ~3% of files | Heartbeat-based visibility extension |
| 6 | DESeq2 triggered prematurely (not all samples done) | Medium | Medium | DynamoDB completion tracking with tissue-level counters |
| 7 | Biological validity of results | **Critical** | Medium | Domain expert review at Phase 3; comparison with GTEx/recount3 |
| 8 | Existing HPC scripts are for single-cell, not bulk RNA-seq | **Critical** | Confirmed | Rewrite STAR parameters for bulk RNA-seq |
| 9 | 1% OOM failure rate on BAM sorting | Low | Confirmed | `--limitBAMsortRAM` or `--outSAMtype None` |
| 10 | Cost overrun due to re-runs | Medium | Medium | Budget alerts, immutable AMI, parameter validation |

---

## 13. Key Decisions to Make Before Implementation

1. **BAM output: yes or no?** This affects disk sizing, cost, failure rate, and storage. If only gene expression matrices are needed, skip BAMs entirely (`--outSAMtype None`). This is the single highest-impact decision.

2. **Managed service vs. custom architecture?** AWS Batch or Nextflow would reduce engineering time. The custom SQS+ASG approach is validated but requires more operational expertise. For a one-time run, managed services may be more cost-effective when including engineering labor.

3. **GTF annotation file version?** Must match the genome release (Ensembl 111). This must be verified before index generation.

4. **Mapping rate threshold per tissue or global?** A global 30% threshold is simpler but may be suboptimal. Consider a pilot run to establish tissue-specific baselines.

5. **Index distribution method?** NFS (validated), AMI-baked (simpler), or S3-to-local (no SPOF). All are viable; choose based on operational preference.

6. **On-demand minimum capacity?** 0 (cheapest but risky) vs. 5-10 (insurance against spot disruptions). A 10-instance on-demand floor adds ~$60 but guarantees the pipeline completes even during spot shortages.

---

## 14. Recommended Execution Timeline

| Week | Activity |
|---|---|
| 1 | Infrastructure setup: Terraform, AMI build, STAR index generation with correct GTF |
| 1 | Phase 1 testing: unit tests, single-sample validation |
| 2 | Phase 2 testing: integration tests, spot interruption simulation |
| 2-3 | Phase 3 pilot: single-tissue full run, domain expert review |
| 3 | Address findings from pilot, refine parameters |
| 3-4 | Phase 4: full-scale execution (~22 hours of compute) |
| 4 | Post-processing: DESeq2 normalization, QC reports, final validation |

**Total calendar time: 3-4 weeks** (conservative, including review cycles)
**Total compute cost: ~$400-500** (spot, no BAMs)
**Total engineering effort: ~60-80 hours** (assuming familiarity with AWS)
