# Plan

## AWS-Based RNA-seq Pipeline for Building a Human Transcriptomics Atlas

### 1. Architecture Overview

The pipeline migrates from SLURM-based HPC to AWS, processing ~7,250 RNA-seq samples across 20 human tissue types through three stages: SRA download/conversion, STAR alignment with gene counting, and DESeq2 normalization. The architecture uses AWS Batch for compute orchestration, S3 for data storage, and Step Functions for workflow coordination.

**High-level flow:**

```
S3 (sample manifest)
  → Step Functions (orchestrator)
    → AWS Batch: Stage 1 – Download & Convert (per sample)
    → AWS Batch: Stage 2 – STAR Alignment (per sample, depends on Stage 1)
    → AWS Batch: Stage 3 – DESeq2 Normalization (per tissue, depends on all Stage 2 jobs for that tissue)
  → S3 (final expression matrices)
```

All compute runs in **us-east-1** to co-locate with the NCBI SRA archive on AWS, minimizing data transfer costs and download latency.

### 2. Pipeline Orchestration

#### 2.1 Workflow Coordinator: AWS Step Functions

A single Step Functions state machine orchestrates the entire pipeline per tissue type. For each of the 20 tissues, the state machine:

1. Reads the sample manifest (a JSON file in S3 listing SRA accessions per tissue, ~400 per tissue)
2. Launches a **Map** state that fans out Stage 1 + Stage 2 as a chained pair per sample (up to 40 concurrent executions per tissue to control costs)
3. After all per-sample jobs complete, launches a single Stage 3 normalization job per tissue
4. Records final status and outputs to a DynamoDB tracking table

**Why Step Functions over Nextflow/Snakemake:** Step Functions provides native AWS Batch integration, automatic retry policies, visual execution tracking, and no need for a long-running head node. The pipeline logic is straightforward (linear per-sample stages + a fan-in normalization) and does not require the complex DAG features of dedicated workflow managers.

#### 2.2 Per-Sample Job Chaining

Each sample is processed as a two-step chain within a single AWS Batch array job or sequential Step Functions tasks:

```
Stage 1 (Download+Convert) → Stage 2 (STAR Alignment) → cleanup intermediates
```

Stage 2 depends on Stage 1 completing successfully. If Stage 1 fails, Stage 2 is skipped and the sample is marked as failed.

Stage 3 (DESeq2 normalization) runs once per tissue after all per-sample jobs for that tissue complete. It only needs the gene count files (small TSV files) from Stage 2.

#### 2.3 Concurrency Control

- **Per-tissue parallelism**: Up to 40 samples processing concurrently per tissue (controlled via Step Functions Map `MaxConcurrency`)
- **Cross-tissue parallelism**: Up to 5 tissues processed in parallel (total ~200 concurrent jobs)
- **Rationale**: 200 concurrent r5.4xlarge instances is a reasonable limit to avoid hitting EC2 service quotas and to manage Spot availability. This can be tuned up after validation.
- **AWS Batch compute environment**: Managed compute environment with Spot instances, max vCPUs set to 3,200 (200 × 16 vCPUs)

### 3. Resource Management

#### 3.1 Instance and Container Sizing

| Stage | Instance Type | vCPUs | RAM | Local Storage | Container Image | Estimated Runtime |
|---|---|---|---|---|---|---|
| Stage 1: Download + Convert | c5.2xlarge (8 vCPU, 16 GB) | 6 | 12 GB | 200 GB EBS gp3 | Custom (SRA Toolkit 3.0+) | 15–60 min/sample |
| Stage 2: STAR Alignment | r5.4xlarge (16 vCPU, 128 GB) | 12 | 120 GB | 300 GB EBS gp3 | Custom (STAR 2.7.11+) | 15–45 min/sample |
| Stage 3: DESeq2 Normalization | r5.xlarge (4 vCPU, 32 GB) | 4 | 24 GB | 50 GB EBS gp3 | Custom (R 4.3+, DESeq2) | 10–30 min/tissue |

**Stage 2 memory rationale**: The STAR genome index for GRCh38 (full toplevel including all scaffolds) requires ~32 GB of RAM. During alignment, STAR needs additional memory for sorting and buffering, bringing peak usage to ~38–45 GB for typical samples. The original SLURM scripts allocated 180 GB, which was generous. With 128 GB on r5.4xlarge we have ample headroom, including for exceptionally large samples. Using `--limitBAMsortRAM` set to 80 GB ensures STAR doesn't consume all available memory.

**Stage 2 thread count**: 12 threads (`--runThreadN 12`) matches the original SLURM configuration and leaves headroom on a 16-vCPU instance for OS and I/O processes.

#### 3.2 Spot Instances

All stages use **Spot Instances** to reduce costs by 60–70%:

- Stage 1 and Stage 2 are idempotent (can be restarted from scratch if interrupted)
- AWS Batch automatically retries Spot interruptions
- Bid at on-demand price; use multiple instance type families (r5, r5a, r5n, r6i for Stage 2) for better Spot availability
- Set `maxRetries: 3` in AWS Batch job definitions

#### 3.3 Storage Architecture

| Storage Tier | Purpose | Lifecycle |
|---|---|---|
| S3 `atlas-pipeline-input/` | Sample manifests, STAR index archive | Permanent |
| S3 `atlas-pipeline-fastq/` | FASTQ files from Stage 1 | Deleted after Stage 2 succeeds |
| S3 `atlas-pipeline-counts/` | STAR gene count files (ReadsPerGene.out.tab) | Permanent (input to Stage 3) |
| S3 `atlas-pipeline-logs/` | Per-sample logs, alignment metrics | Permanent |
| S3 `atlas-pipeline-output/` | Final normalized expression matrices | Permanent |
| EBS gp3 (per-job) | Local scratch for active processing | Destroyed with instance |

**S3 storage classes**: Use S3 Standard for active data, with a lifecycle policy to transition logs and intermediate counts to S3 Intelligent-Tiering after 30 days.

### 4. Detailed Stage Specifications

#### 4.1 Stage 0: Preparation (One-Time Setup)

**4.1.1 Sample Manifest Generation**

Query the NCBI SRA metadata database (via the Entrez API or BigQuery on the SRA metadata tables) to generate per-tissue sample lists:

```bash
# Example: query for adipose tissue RNA-seq samples
esearch -db sra -query \
  '"adipose tissue"[tissue] AND "Homo sapiens"[orgn] AND "ILLUMINA"[platform] AND "PAIRED"[layout]' \
| efetch -format runinfo \
| awk -F',' '$8 >= 200000000 && $8 <= 30000000000 {print $1}' \
> adipose_tissue_accessions.txt
```

For each of the 20 tissues, generate a list of ~400 SRA accessions (oversampled to account for quality filtering). Store as a JSON manifest in S3:

```json
{
  "tissue": "adipose tissue",
  "accessions": ["SRR13696760", "SRR13696761", ...],
  "target_good_samples": 150
}
```

**4.1.2 STAR Genome Index Build**

Build the STAR genome index once on a dedicated high-memory instance:

```bash
# Run on r5.4xlarge (128 GB RAM), takes ~1-2 hours
STAR --runThreadN 12 \
     --runMode genomeGenerate \
     --genomeDir /star_index \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.110.gtf \
     --limitGenomeGenerateRAM 120000000000
```

The resulting index directory (~32 GB) is archived as a tar file and uploaded to S3:

```bash
tar -cf star_index_grch38.tar /star_index/
aws s3 cp star_index_grch38.tar s3://atlas-pipeline-input/reference/star_index_grch38.tar
```

**Including the GTF at index time** (`--sjdbGTFfile`) is important: it embeds splice junction annotations into the index, which improves alignment accuracy and is required for `--quantMode GeneCounts` to produce gene-level counts.

**4.1.3 Docker Image Build**

Build three Docker images, pushed to Amazon ECR:

1. **sra-tools image**: Ubuntu base + SRA Toolkit 3.0+ (`prefetch`, `fasterq-dump`), AWS CLI
2. **star-aligner image**: Ubuntu base + STAR 2.7.11+, `samtools`, AWS CLI
3. **deseq2 image**: `rocker/r-ver:4.3` base + DESeq2, dplyr, readr

#### 4.2 Stage 1: Download and Convert

**Per-sample job logic:**

```bash
#!/bin/bash
set -euo pipefail
SRR_ID=$1
SCRATCH=/scratch

# 1. Prefetch SRA file (downloads compressed .sra to local scratch)
prefetch --max-size 35G --output-directory $SCRATCH $SRR_ID

# 2. Convert to paired-end FASTQ
fasterq-dump --split-files --threads 6 --temp $SCRATCH/tmp \
  --outdir $SCRATCH/fastq $SCRATCH/$SRR_ID/$SRR_ID.sra

# 3. Compress FASTQ files
pigz -p 6 $SCRATCH/fastq/${SRR_ID}_1.fastq
pigz -p 6 $SCRATCH/fastq/${SRR_ID}_2.fastq

# 4. Upload to S3
aws s3 cp $SCRATCH/fastq/${SRR_ID}_1.fastq.gz s3://atlas-pipeline-fastq/$SRR_ID/
aws s3 cp $SCRATCH/fastq/${SRR_ID}_2.fastq.gz s3://atlas-pipeline-fastq/$SRR_ID/

# 5. Record success
echo "{\"sample\":\"$SRR_ID\",\"stage\":\"download\",\"status\":\"success\"}" \
  | aws s3 cp - s3://atlas-pipeline-logs/$SRR_ID/download_status.json
```

**Key differences from original SLURM script**: Uses `fasterq-dump` instead of `fastq-dump` (multi-threaded, 5–10× faster). Uses `prefetch` first to ensure reliable download with resume capability. Compresses output FASTQs with `pigz` for efficient S3 transfer.

**EBS sizing**: Stage 1 scratch needs space for the SRA file (up to 30 GB) plus unpacked FASTQs (up to 3–4× the SRA size for large files). 200 GB gp3 provides sufficient headroom.

#### 4.3 Stage 2: STAR Alignment

**Per-sample job logic:**

```bash
#!/bin/bash
set -euo pipefail
SRR_ID=$1
SCRATCH=/scratch
INDEX_DIR=$SCRATCH/star_index

# 1. Download STAR index from S3 (if not cached via EBS snapshot — see Section 5)
if [ ! -d "$INDEX_DIR/SA" ]; then
  aws s3 cp s3://atlas-pipeline-input/reference/star_index_grch38.tar $SCRATCH/
  tar -xf $SCRATCH/star_index_grch38.tar -C $SCRATCH/
  rm $SCRATCH/star_index_grch38.tar
fi

# 2. Download FASTQ files from S3
aws s3 cp s3://atlas-pipeline-fastq/$SRR_ID/${SRR_ID}_1.fastq.gz $SCRATCH/
aws s3 cp s3://atlas-pipeline-fastq/$SRR_ID/${SRR_ID}_2.fastq.gz $SCRATCH/

# 3. Run STAR alignment with gene counting
STAR --runThreadN 12 \
     --genomeDir $INDEX_DIR \
     --readFilesIn $SCRATCH/${SRR_ID}_1.fastq.gz $SCRATCH/${SRR_ID}_2.fastq.gz \
     --readFilesCommand zcat \
     --outSAMtype BAM SortedByCoordinate \
     --quantMode GeneCounts \
     --outFileNamePrefix $SCRATCH/STAR_${SRR_ID}_ \
     --limitBAMsortRAM 80000000000 \
     --outBAMsortingBinsN 100

# 4. Extract mapping rate from STAR Log.final.out
MAPPING_RATE=$(grep "Uniquely mapped reads %" $SCRATCH/STAR_${SRR_ID}_Log.final.out \
  | awk '{print $NF}' | tr -d '%')

# 5. Upload gene counts and logs
aws s3 cp $SCRATCH/STAR_${SRR_ID}_ReadsPerGene.out.tab \
  s3://atlas-pipeline-counts/$TISSUE/$SRR_ID/ReadsPerGene.out.tab
aws s3 cp $SCRATCH/STAR_${SRR_ID}_Log.final.out \
  s3://atlas-pipeline-logs/$SRR_ID/STAR_Log.final.out

# 6. Record metrics
echo "{\"sample\":\"$SRR_ID\",\"stage\":\"alignment\",\"status\":\"success\",\"mapping_rate\":$MAPPING_RATE}" \
  | aws s3 cp - s3://atlas-pipeline-logs/$SRR_ID/alignment_status.json

# 7. Delete intermediate FASTQ from S3 (cleanup)
aws s3 rm s3://atlas-pipeline-fastq/$SRR_ID/ --recursive

# Note: BAM files are NOT uploaded to S3 (not needed for the atlas; saves ~60 TB of storage)
```

**Key differences from original SLURM script**:
- Adds `--quantMode GeneCounts` to produce gene-level counts directly (the original script used solo CB/UMI mode for single-cell; this atlas uses bulk RNA-seq)
- Adds `--readFilesCommand zcat` to read compressed FASTQs directly
- Adds `--limitBAMsortRAM` to cap memory usage
- Does not retain BAM files (only gene counts are needed for the atlas)

#### 4.4 Stage 3: DESeq2 Normalization

**Per-tissue job logic (R script):**

```r
library(DESeq2)
library(dplyr)

args <- commandArgs(trailingOnly = TRUE)
tissue <- args[1]
counts_dir <- args[2]  # Local directory with downloaded count files
output_dir <- args[3]

# List all ReadsPerGene.out.tab files for this tissue
count_files <- list.files(counts_dir, pattern = "ReadsPerGene.out.tab",
                          recursive = TRUE, full.names = TRUE)

# Read STAR GeneCounts (column 2 = unstranded counts)
read_star_counts <- function(filepath) {
  df <- read.table(filepath, header = FALSE, sep = "\t", skip = 4)
  counts <- df$V2
  names(counts) <- df$V1
  return(counts)
}

# Build count matrix
count_list <- lapply(count_files, read_star_counts)
sample_names <- basename(dirname(count_files))
count_matrix <- do.call(cbind, count_list)
colnames(count_matrix) <- sample_names

# Create minimal colData (all samples same tissue, no contrast needed)
col_data <- data.frame(
  sample = sample_names,
  tissue = rep(tissue, length(sample_names)),
  row.names = sample_names
)

# DESeq2 size factor normalization (no differential expression needed)
dds <- DESeqDataSetFromMatrix(
  countData = count_matrix,
  colData = col_data,
  design = ~ 1  # No contrast — just normalizing
)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

# Export
output_file <- file.path(output_dir, paste0(tissue, "_normalized_counts.tsv"))
write.table(normalized_counts, file = output_file,
            sep = "\t", quote = FALSE, col.names = NA)
```

**Key differences from original DESeq2 script**: The original script used `tximport` to import Salmon transcript-level quantifications. Since this plan uses STAR `--quantMode GeneCounts` (gene-level counts directly), we use `DESeqDataSetFromMatrix` instead of `DESeqDataSetFromTximport`. The design formula is `~ 1` (intercept only) because we are normalizing baseline expression, not performing differential expression between conditions.

**Wrapper bash script** downloads all count files for a tissue from S3, runs the R script, and uploads the resulting matrix:

```bash
#!/bin/bash
set -euo pipefail
TISSUE=$1
SCRATCH=/scratch

# Download all count files for this tissue
aws s3 sync s3://atlas-pipeline-counts/$TISSUE/ $SCRATCH/counts/

# Run normalization
Rscript normalize_tissue.R "$TISSUE" "$SCRATCH/counts" "$SCRATCH/output"

# Upload results
aws s3 cp $SCRATCH/output/${TISSUE}_normalized_counts.tsv \
  s3://atlas-pipeline-output/${TISSUE}_normalized_counts.tsv
```

### 5. STAR Index Distribution Strategy

The STAR genome index (~32 GB) must be available locally on every Stage 2 worker. This is a critical bottleneck: downloading 32 GB from S3 at the start of every job wastes 3–5 minutes and adds significant S3 GET costs at scale.

**Primary strategy: EBS Snapshot**

1. Build the STAR index on an EC2 instance with a dedicated EBS volume
2. Create an EBS snapshot of that volume
3. Configure the AWS Batch compute environment to attach a **pre-populated EBS volume from snapshot** as a secondary volume on every Stage 2 instance
4. The index is instantly available at `/mnt/star_index` — no download needed

**Implementation**: Use a Launch Template in the AWS Batch compute environment that specifies an additional EBS volume created from the snapshot. This is configured in the `BlockDeviceMappings` section of the Launch Template.

**Fallback strategy**: If EBS snapshots are operationally complex, use S3 download with a local cache:
- Stage 2 containers download the index tar from S3 on first use
- Since Spot instances may be reused across jobs (within the same Batch compute environment), subsequent jobs on the same instance find the index already extracted
- Download time: ~3–5 min at typical S3 throughput (~800 MB/s on r5.4xlarge with 10 Gbps networking)

**Cost comparison**: EBS snapshot approach adds ~$0.05/GB-month for the snapshot ($1.60/month for 32 GB). S3 transfer of 32 GB × 7,250 jobs = ~232 TB of internal S3 transfer (free within the same region), but the 3–5 min overhead per job × 7,250 jobs = ~360–600 compute hours wasted, costing ~$150–250 in Spot instance time. The EBS snapshot approach is clearly cheaper and faster.

### 6. Data Flow and Storage Lifecycle

```
┌─────────────────────────────────────────────────────────────────┐
│                        S3 Storage Timeline                       │
├──────────┬──────────────────┬────────────────┬──────────────────┤
│  Stage   │  Created         │  Size          │  Deleted         │
├──────────┼──────────────────┼────────────────┼──────────────────┤
│ Manifest │ Before pipeline  │ ~1 MB          │ Never            │
│ STAR idx │ Before pipeline  │ 32 GB          │ Never            │
│ FASTQ    │ After Stage 1    │ ~50 TB total*  │ After Stage 2    │
│ Counts   │ After Stage 2    │ ~1.5 GB total  │ Never            │
│ Logs     │ After each stage │ ~500 MB total  │ Never (archive)  │
│ Matrices │ After Stage 3    │ ~200 MB total  │ Never            │
└──────────┴──────────────────┴────────────────┴──────────────────┘
```

*FASTQ storage note: With 200 concurrent jobs and deletion after Stage 2, peak concurrent FASTQ storage is approximately 200 samples × ~10 GB average = ~2 TB at any given time, not the full 50 TB.

**Cleanup policy**: Stage 2 jobs delete their input FASTQ files from S3 upon successful completion. An S3 lifecycle rule with a 7-day expiration on the `atlas-pipeline-fastq/` prefix acts as a safety net for orphaned files from failed jobs.

### 7. Error Handling

#### 7.1 Download Failures (Stage 1)

| Failure Mode | Detection | Response |
|---|---|---|
| Network timeout / SRA server error | Non-zero exit code from `prefetch` | AWS Batch auto-retry (up to 3 attempts with exponential backoff) |
| SRA file not found / withdrawn | `prefetch` returns specific error code | Mark sample as `download_failed` in DynamoDB; skip Stage 2 |
| Corrupted download | `fasterq-dump` fails on corrupt .sra file | Retry from scratch (re-prefetch); if still fails after 3 retries, mark as failed |
| Disk space exhaustion | `fasterq-dump` I/O error | Increase EBS volume size in job definition for large samples; retry |

#### 7.2 Alignment Failures (Stage 2)

| Failure Mode | Detection | Response |
|---|---|---|
| STAR out of memory | Non-zero exit; killed by OOM | Log and mark failed; typically means an exceptionally large sample — could retry on r5.8xlarge |
| Low mapping rate (<50% uniquely mapped) | Parse `Log.final.out` after STAR completes | Mark sample as `low_quality`; do NOT include in Stage 3 |
| Very low mapping rate (<20%) | Parse `Log.final.out` | Mark as `likely_non_human`; flag for manual review |
| Non-human data (despite metadata filtering) | Mapping rate near 0% | Mark as `non_human`; exclude from atlas |
| Spot interruption | AWS Batch detects termination | Auto-retry on new instance (up to 3 times) |

#### 7.3 Normalization Failures (Stage 3)

| Failure Mode | Detection | Response |
|---|---|---|
| Too few samples pass QC for a tissue | Pre-check before DESeq2 | If fewer than 30 good samples, flag tissue for manual review; do not normalize |
| DESeq2 size factor estimation fails | Non-zero R exit code | Check for outlier samples with extreme library sizes; remove and retry |
| Memory exhaustion | OOM signal | Unlikely with 100–200 samples; if occurs, use larger instance |

#### 7.4 Tracking and Alerting

- **DynamoDB table** (`atlas-pipeline-tracking`): Tracks per-sample status (`queued`, `downloading`, `downloaded`, `aligning`, `aligned`, `low_quality`, `failed`, etc.)
- **CloudWatch Alarms**: Alert (via SNS → email/Slack) if failure rate exceeds 20% within a tissue, or if total failures exceed 500
- **CloudWatch Dashboard**: Real-time view of job counts by status, active instance count, estimated completion time

### 8. Quality Filtering

Quality filtering occurs at two stages:

#### 8.1 Pre-alignment Filtering (Metadata-Based)

Applied during manifest generation (Stage 0):
- **Organism**: `Homo sapiens` (NCBI taxonomy ID 9606)
- **Platform**: Illumina
- **Library layout**: Paired-end
- **Compressed file size**: 200 MB–30 GB
- **Library strategy**: RNA-Seq
- **Library source**: TRANSCRIPTOMIC

Note: Metadata filtering is imperfect. Some false positives (non-human samples, contaminated data) will pass through.

#### 8.2 Post-alignment Filtering (Metric-Based)

Applied after Stage 2, before Stage 3:
- **Uniquely mapped reads %** ≥ 50% (primary filter)
- **Number of input reads** ≥ 5 million (filter out very shallow sequencing)
- **% of reads mapped to multiple loci** ≤ 30% (filter potential DNA contamination)
- **% of reads unmapped: too short** ≤ 30% (filter adapter contamination / degraded libraries)

A Python script runs after all Stage 2 jobs complete for a tissue, reads `alignment_status.json` files from S3, applies thresholds, and produces a filtered sample list for Stage 3.

#### 8.3 Expected Attrition

Starting with ~400 samples per tissue:
- ~5% download failures → ~380 aligned
- ~20% fail quality filters → ~300 pass QC
- Target: 100–200 best samples per tissue for normalization

If a tissue has >200 passing samples, select the 200 with the highest uniquely mapped read percentage to ensure uniform quality.

### 9. Cost Estimation

#### 9.1 Compute Costs

| Stage | Instance | Spot Price* | Runtime/Job | Jobs | Total Hours | Cost |
|---|---|---|---|---|---|---|
| Stage 1: Download | c5.2xlarge | $0.12/hr | 0.5 hr avg | 7,250 | 3,625 hrs | $435 |
| Stage 2: STAR | r5.4xlarge | $0.36/hr | 0.5 hr avg | 7,250 | 3,625 hrs | $1,305 |
| Stage 3: DESeq2 | r5.xlarge | $0.09/hr | 0.3 hr avg | 20 | 6 hrs | $1 |
| Index build | r5.4xlarge | $0.36/hr | 2 hr | 1 | 2 hrs | $1 |
| **Compute total** | | | | | | **~$1,742** |

*Spot prices are estimates for us-east-1 (actual prices fluctuate; ~60-70% discount off on-demand).

#### 9.2 Storage Costs

| Resource | Size | Duration | Monthly Cost | Total |
|---|---|---|---|---|
| S3: FASTQ (transient, peak ~2 TB) | 2 TB | ~2 weeks effective | $46/TB/mo | ~$5 |
| S3: Gene counts | 1.5 GB | Permanent | Negligible | <$1 |
| S3: STAR index | 32 GB | Permanent | $0.74 | <$1 |
| S3: Output matrices + logs | ~1 GB | Permanent | Negligible | <$1 |
| EBS: Per-job scratch (200 concurrent) | 200×250 GB = 50 TB | ~1 week | $0.08/GB/mo | ~$100 |
| EBS: Index snapshot | 32 GB | 1 month | $0.05/GB/mo | ~$2 |
| **Storage total** | | | | **~$110** |

#### 9.3 Other Costs

| Resource | Estimated Cost |
|---|---|
| S3 API requests (PUT/GET) | ~$30 |
| Step Functions state transitions (~500K) | ~$13 |
| DynamoDB (on-demand, ~50K writes) | ~$1 |
| CloudWatch logs & metrics | ~$10 |
| Data transfer (all within us-east-1) | $0 |
| ECR image storage | <$1 |
| **Other total** | **~$55** |

#### 9.4 Total Estimated Cost

| Category | Cost |
|---|---|
| Compute (Spot) | $1,742 |
| Storage | $110 |
| Other services | $55 |
| **Grand total** | **~$1,900** |

**Contingency**: With retries, failed jobs, and Spot price fluctuations, budget **$2,500–$3,000** for the complete pipeline run.

**Wall-clock time**: With 200 concurrent jobs, the ~7,250 samples require ~36 batches. At ~1 hour per sample (Stages 1+2), total wall-clock time is approximately **36–48 hours** for the entire atlas, plus a few hours for normalization.

### 10. Testing Approach

#### 10.1 Unit Test (5 samples, 1 tissue)

**Goal**: Validate that each stage works correctly end-to-end.

1. Select 5 SRA accessions from "adipose tissue" of varying sizes (small, medium, large)
2. Run the full pipeline manually (not via Step Functions) using AWS Batch job submissions
3. Verify:
   - FASTQs are correctly paired and non-empty
   - STAR produces `ReadsPerGene.out.tab` with expected gene count format
   - Mapping rates are parsed correctly
   - DESeq2 produces a valid normalized count matrix
   - All S3 outputs and logs are in expected locations
   - Intermediate FASTQ cleanup works

**Estimated cost**: ~$3

#### 10.2 Integration Test (50 samples, 2 tissues)

**Goal**: Validate orchestration, parallelism, error handling, and quality filtering.

1. Select 25 samples each from "adipose tissue" and "liver tissues"
2. Intentionally include 2–3 known problematic accessions (e.g., withdrawn or non-human) to test error handling
3. Deploy the full Step Functions + AWS Batch infrastructure via CloudFormation/CDK
4. Run the pipeline end-to-end
5. Verify:
   - Step Functions correctly handles failures and continues with remaining samples
   - Quality filtering correctly excludes low-mapping-rate samples
   - DynamoDB tracking accurately reflects job statuses
   - CloudWatch alarms fire on expected failure conditions
   - Normalization runs only after all alignment jobs complete
   - EBS snapshot-based index loading works
   - Concurrent job scaling behaves correctly

**Estimated cost**: ~$25

#### 10.3 Scale Test (400 samples, 2 tissues)

**Goal**: Validate performance at near-production scale.

1. Run full 400-sample batches for 2 tissues
2. Monitor:
   - Spot instance availability and interruption rate
   - S3 throughput and any throttling
   - AWS Batch queue depth and scheduling latency
   - Total wall-clock time vs. estimate
   - Per-sample cost vs. estimate
3. Tune concurrency limits based on observed Spot availability

**Estimated cost**: ~$200

#### 10.4 Validation Checks

After each test stage, verify output quality:
- Gene count files have the correct number of rows (~60,000 genes for Ensembl GRCh38)
- Normalized count matrices have expected dimensions (genes × samples)
- Spot-check a few samples' mapping rates against published benchmarks for the tissue type
- Verify that the normalized expression of known housekeeping genes (e.g., GAPDH, ACTB) is consistent across samples

### 11. Infrastructure as Code

All AWS resources should be defined in **AWS CDK (TypeScript)** or **CloudFormation**:

```
infrastructure/
├── lib/
│   ├── batch-stack.ts          # Compute environments, job definitions, job queues
│   ├── storage-stack.ts        # S3 buckets, lifecycle rules
│   ├── workflow-stack.ts       # Step Functions state machine
│   ├── monitoring-stack.ts     # CloudWatch dashboards, alarms, SNS topics
│   ├── networking-stack.ts     # VPC, subnets (if needed)
│   └── tracking-stack.ts       # DynamoDB table
├── docker/
│   ├── sra-tools/Dockerfile
│   ├── star-aligner/Dockerfile
│   └── deseq2/Dockerfile
├── scripts/
│   ├── generate_manifests.py   # Query SRA metadata, generate per-tissue manifests
│   ├── quality_filter.py       # Post-alignment quality filtering
│   ├── normalize_tissue.R      # DESeq2 normalization script
│   └── summarize_atlas.py      # Aggregate per-tissue matrices into final atlas report
└── config/
    └── pipeline_config.json    # Thresholds, instance types, concurrency limits
```

### 12. Summary of Key Design Decisions

| Decision | Rationale |
|---|---|
| AWS Batch + Step Functions (not Nextflow) | Native AWS integration, no head node, simpler for a linear pipeline |
| Spot instances for all stages | 60–70% cost reduction; all stages are idempotent and retry-safe |
| EBS snapshot for STAR index | Eliminates 3–5 min download overhead per job; cheaper at scale |
| Delete FASTQs after alignment | Avoids accumulating ~50 TB of intermediate data; only gene counts are needed |
| Do not retain BAM files | BAMs would total ~60 TB; only gene counts are needed for the atlas |
| `--quantMode GeneCounts` (not Salmon) | Simpler pipeline (no separate quantification step); STAR handles alignment and counting in one pass |
| `design = ~ 1` in DESeq2 | Atlas normalization (baseline expression), not differential expression |
| 200 concurrent job limit | Balances throughput with Spot availability and service quotas |
| Post-alignment quality filtering | Input quality cannot be assessed before alignment; mapping rate is the most reliable indicator |
| Oversample 400 per tissue, target 100–200 | Accounts for ~25% attrition from download failures and quality filtering |
