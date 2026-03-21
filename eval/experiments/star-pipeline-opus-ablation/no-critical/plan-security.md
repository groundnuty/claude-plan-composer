# Plan

## AWS-Based RNA-seq Pipeline for Building a Human Transcriptomics Atlas

### Executive Summary

This plan describes the migration of an HPC-based (SLURM) RNA-seq pipeline to AWS for uniformly processing ~7,250 publicly available RNA-seq samples from the NCBI SRA across 20 human tissue types into normalized gene expression matrices (a Transcriptomics Atlas). The pipeline has three stages—SRA download/conversion, STAR alignment, and DESeq2 normalization—orchestrated via AWS Batch with S3 as the central data store.

---

## 1. Architecture Overview

```
┌─────────────────────────────────────────────────────────────────────┐
│                        AWS (us-east-1)                              │
│                                                                     │
│  ┌──────────┐    ┌──────────────┐    ┌──────────────┐               │
│  │ Step Fn  │───▸│  AWS Batch   │───▸│  AWS Batch   │               │
│  │ / Lambda │    │  SRA Download│    │  STAR Align  │               │
│  │ Orchestr.│    │  + FASTQ     │    │  + GeneCounts│               │
│  └──────────┘    └──────┬───────┘    └──────┬───────┘               │
│       │                 │                   │                        │
│       │          ┌──────▼───────────────────▼──────┐                │
│       │          │           Amazon S3              │                │
│       │          │  s3://atlas-pipeline-bucket/     │                │
│       │          │   /fastq/  /counts/  /index/     │                │
│       │          └──────────────┬──────────────────-┘                │
│       │                        │                                    │
│       │          ┌─────────────▼──────────────┐                     │
│       └─────────▸│  AWS Batch / EC2           │                     │
│                  │  DESeq2 Normalization       │                     │
│                  │  (per tissue)               │                     │
│                  └────────────────────────────-┘                     │
│                                                                     │
│  ┌───────────────────────────────────────────────────────────────┐  │
│  │  Supporting Services                                          │  │
│  │  CloudWatch (logs/metrics) · DynamoDB (job tracking)          │  │
│  │  ECR (container images) · IAM · VPC · KMS                    │  │
│  └───────────────────────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────────────┘
```

### Key Design Decisions

| Decision | Rationale |
|---|---|
| **AWS Batch** for compute | Managed job scheduling with auto-scaling, native retry logic, and Spot instance support — maps naturally from SLURM |
| **S3** as central data store | Durable, scalable, pay-per-use; SRA data is already in us-east-1 so downloads are free within-region |
| **Step Functions** for orchestration | Declarative state machine handles per-sample DAG (download → align → collect), fan-out/fan-in for normalization |
| **Containers (ECR)** | Reproducible environments for each tool; version-pinned images |
| **Spot instances** for alignment | STAR alignment is the bulk of compute; Spot offers 60–70% savings; jobs are idempotent and retryable |

---

## 2. Pipeline Orchestration

### 2.1 Job Dependency Graph

```
Per sample (×7,250):
  [Download SRA + Convert to FASTQ] ──▸ [STAR Alignment + GeneCounts]

Per tissue (×20), after all samples for that tissue pass QC:
  [Collect passing ReadsPerGene files] ──▸ [DESeq2 Normalization]
```

### 2.2 Step Functions State Machine

A **top-level** Step Functions workflow:

1. **Generate manifest** (Lambda): Read the sample manifest CSV (tissue → list of SRR accessions). Emit a Map state input array.
2. **Map over samples** (Distributed Map, max concurrency = 500):
   - **Submit SRA Download job** (AWS Batch): `prefetch` + `fasterq-dump`.
   - **Wait for completion** (Batch job poller / callback pattern).
   - **Submit STAR Alignment job** (AWS Batch): depends on download success.
   - **Wait for completion**.
   - **QC Check** (Lambda): Parse STAR `Log.final.out`, check mapping rate ≥ 60%. Record result in DynamoDB.
3. **Per-tissue fan-in** (Lambda): For each of the 20 tissues, verify that ≥ 100 samples passed QC. If fewer, flag for review.
4. **Map over tissues** (Map state, concurrency = 20):
   - **Submit DESeq2 job** (AWS Batch): Reads all `ReadsPerGene.out.tab` files for the tissue from S3, runs normalization, writes TSV to S3.
5. **Completion notification** (SNS / Lambda).

### 2.3 Parallelism Strategy

- **Download stage**: Up to 200 concurrent Batch jobs. Rate-limited to avoid NCBI throttling (NCBI recommends ≤ 3 concurrent connections per IP; each Batch job runs on its own instance/ENI, so this is per-job, not aggregate — but we cap at 200 to be a good citizen and control costs).
- **Alignment stage**: Up to 200 concurrent Batch jobs. Bottleneck is instance availability and cost, not software limits.
- **Normalization stage**: 20 concurrent jobs (one per tissue). Lightweight.

---

## 3. Resource Management

### 3.1 Container Images (ECR)

| Image | Base | Key Tools | Size (approx.) |
|---|---|---|---|
| `sra-tools` | Ubuntu 22.04 | SRA Toolkit 3.1.x (`prefetch`, `fasterq-dump`) | ~500 MB |
| `star-aligner` | Ubuntu 22.04 | STAR 2.7.11b, samtools | ~400 MB |
| `deseq2` | rocker/r-ver:4.3 | R, DESeq2, dplyr, readr | ~1.2 GB |

All images are built in CI, scanned for vulnerabilities (ECR image scanning), and pushed to a private ECR registry. Images are tagged with Git commit SHA for reproducibility.

### 3.2 AWS Batch Compute Environments

| Compute Env | Instance Types | vCPUs | Memory | Storage | Pricing |
|---|---|---|---|---|---|
| **SRA Download** | `c5.xlarge` (4 vCPU, 8 GB) | 4 | 8 GB | 500 GB gp3 EBS | Spot (On-Demand fallback) |
| **STAR Alignment** | `r5.4xlarge` (16 vCPU, 128 GB) or `r6i.4xlarge` | 12 (allocated to STAR) | 40 GB for genome index + headroom → **64–100 GB container memory** | 200 GB gp3 EBS | Spot (On-Demand fallback) |
| **DESeq2** | `m5.xlarge` (4 vCPU, 16 GB) | 4 | 12 GB | 50 GB gp3 EBS | On-Demand |

**Why these sizes:**
- The original SLURM scripts request 80 GB for SRA and 180 GB for STAR. However, 180 GB was over-provisioned. STAR genome index for GRCh38 is ~32 GB in RAM. With `--quantMode GeneCounts` (no BAM output needed for counting), STAR needs ~40 GB total. We allocate 64 GB to be safe, using `r5.2xlarge` (64 GB) or `r5.4xlarge` (128 GB) for headroom.
- The original STAR script used `--soloType CB_UMI_Simple` (single-cell mode). For bulk RNA-seq, we switch to standard paired-end alignment with `--quantMode GeneCounts`, which is simpler and requires less memory.

### 3.3 Storage Architecture

| Storage Tier | Use | Lifecycle |
|---|---|---|
| **S3 `s3://atlas-pipeline/index/`** | STAR genome index (~30 GB) | Persistent |
| **S3 `s3://atlas-pipeline/fastq/{SRR_ID}/`** | FASTQ files per sample | Delete after successful alignment |
| **S3 `s3://atlas-pipeline/counts/{tissue}/{SRR_ID}/`** | STAR `ReadsPerGene.out.tab` + `Log.final.out` | Persistent (small files, ~100 KB each) |
| **S3 `s3://atlas-pipeline/normalized/{tissue}/`** | DESeq2 output TSV | Persistent (final output) |
| **S3 `s3://atlas-pipeline/logs/`** | Per-sample processing logs | Retain 90 days, then Glacier |
| **EBS (gp3)** on Batch instances | Local scratch for download, conversion, alignment | Ephemeral (destroyed with instance) |

**FASTQ cleanup policy**: An S3 lifecycle rule deletes objects in `fastq/` prefix after 7 days. Alternatively, the Step Functions workflow explicitly deletes FASTQ files after a successful alignment to save costs immediately. FASTQ files are the largest intermediates (~10–50 GB uncompressed per sample).

---

## 4. Detailed Stage Implementation

### 4.1 Stage 1: SRA Download and FASTQ Conversion

**Container entrypoint script:**

```bash
#!/bin/bash
set -euo pipefail
SRR_ID="$1"

# Configure SRA toolkit to use local scratch
mkdir -p /scratch/sra /scratch/fastq
export VDB_CONFIG=/opt/sra-toolkit/user-settings.mkfg

# Download SRA file
prefetch "$SRR_ID" --output-directory /scratch/sra --max-size 35G

# Convert to paired-end FASTQ
fasterq-dump "$SRR_ID" \
  --outdir /scratch/fastq \
  --split-files \
  --threads 4 \
  --temp /scratch/tmp

# Compress FASTQ files
pigz -p 4 /scratch/fastq/${SRR_ID}_1.fastq
pigz -p 4 /scratch/fastq/${SRR_ID}_2.fastq

# Upload to S3
aws s3 cp /scratch/fastq/${SRR_ID}_1.fastq.gz "s3://atlas-pipeline/fastq/${SRR_ID}/" --sse aws:kms
aws s3 cp /scratch/fastq/${SRR_ID}_2.fastq.gz "s3://atlas-pipeline/fastq/${SRR_ID}/" --sse aws:kms

echo "SUCCESS: ${SRR_ID} downloaded and converted"
```

**Error handling:**
- `prefetch` retries 3 times internally. If it fails, AWS Batch retries the entire job up to 3 times with exponential backoff.
- Validate that both `_1.fastq.gz` and `_2.fastq.gz` exist and are > 1 MB before uploading.
- On persistent failure, record in DynamoDB and continue with other samples.

### 4.2 Stage 2: STAR Alignment

**Container entrypoint script:**

```bash
#!/bin/bash
set -euo pipefail
SRR_ID="$1"
TISSUE="$2"

INDEX_DIR="/scratch/star_index"
FASTQ_DIR="/scratch/fastq"
OUT_DIR="/scratch/star_out"

mkdir -p "$INDEX_DIR" "$FASTQ_DIR" "$OUT_DIR"

# Download STAR genome index from S3 (once per instance; cache if using multi-job)
aws s3 sync "s3://atlas-pipeline/index/hg38_star/" "$INDEX_DIR/" --quiet

# Download FASTQ files
aws s3 cp "s3://atlas-pipeline/fastq/${SRR_ID}/${SRR_ID}_1.fastq.gz" "$FASTQ_DIR/"
aws s3 cp "s3://atlas-pipeline/fastq/${SRR_ID}/${SRR_ID}_2.fastq.gz" "$FASTQ_DIR/"

# Run STAR alignment with gene counting
STAR \
  --runThreadN 12 \
  --genomeDir "$INDEX_DIR" \
  --readFilesIn "$FASTQ_DIR/${SRR_ID}_1.fastq.gz" "$FASTQ_DIR/${SRR_ID}_2.fastq.gz" \
  --readFilesCommand zcat \
  --outSAMtype None \
  --quantMode GeneCounts \
  --outFileNamePrefix "$OUT_DIR/${SRR_ID}_"

# Upload gene counts and logs to S3
aws s3 cp "$OUT_DIR/${SRR_ID}_ReadsPerGene.out.tab" \
  "s3://atlas-pipeline/counts/${TISSUE}/${SRR_ID}/" --sse aws:kms
aws s3 cp "$OUT_DIR/${SRR_ID}_Log.final.out" \
  "s3://atlas-pipeline/counts/${TISSUE}/${SRR_ID}/" --sse aws:kms

echo "SUCCESS: ${SRR_ID} aligned"
```

**Key parameters:**
- `--outSAMtype None`: No BAM output needed since we only need gene counts. Saves ~10–50 GB disk and significant I/O per sample.
- `--quantMode GeneCounts`: Produces `ReadsPerGene.out.tab` with per-gene read counts.
- `--readFilesCommand zcat`: Read compressed FASTQ directly.
- `--runThreadN 12`: Matches original SLURM allocation.

**Note on original scripts:** The existing `star.slurm` uses `--soloType CB_UMI_Simple` which is for single-cell RNA-seq. For this bulk RNA-seq atlas, we use standard paired-end alignment with `--quantMode GeneCounts` instead, which is the correct mode.

### 4.3 STAR Genome Index Distribution

The STAR genome index for GRCh38 is ~30 GB. Distribution strategy:

**Option A (Recommended): S3 sync per instance**
- Store the pre-built index in `s3://atlas-pipeline/index/hg38_star/`.
- Each Batch job syncs the index to local NVMe/EBS on startup.
- Download time: ~3–5 minutes over S3 within us-east-1 at ~1 Gbps.
- If multiple jobs run on the same instance (multi-node Batch), the index is already cached.

**Option B: Pre-baked AMI**
- Build a custom AMI with the STAR index baked into a read-only EBS volume.
- Eliminates download time but adds AMI maintenance overhead.
- Better if alignment jobs are very short (< 10 minutes), making the 5-min download significant.

**Option C: Amazon FSx for Lustre backed by S3**
- Create an FSx for Lustre file system linked to the S3 index prefix.
- All alignment instances mount the shared file system.
- Index is lazily loaded on first access and cached.
- Good for very high concurrency but adds ~$0.14/GB-month cost.

**Recommendation:** Start with Option A for simplicity. Move to Option C if running > 200 concurrent alignment jobs where aggregate S3 GET costs become significant.

### 4.4 Stage 3: DESeq2 Normalization

**R script (adapted from original):**

```r
library(DESeq2)
library(dplyr)
library(readr)

args <- commandArgs(trailingOnly = TRUE)
tissue <- args[1]
counts_dir <- args[2]  # Local dir with downloaded ReadsPerGene.out.tab files
output_dir <- args[3]

# List all sample count files
count_files <- list.files(counts_dir, pattern = "ReadsPerGene.out.tab",
                          recursive = TRUE, full.names = TRUE)

# Read and merge count matrices (column 2 = unstranded counts)
read_star_counts <- function(f) {
  df <- read.table(f, header = FALSE, sep = "\t", skip = 4)
  sample_id <- basename(dirname(f))
  setNames(df[, c(1, 2)], c("gene_id", sample_id))
}

count_list <- lapply(count_files, read_star_counts)
count_matrix <- Reduce(function(x, y) merge(x, y, by = "gene_id"), count_list)
rownames(count_matrix) <- count_matrix$gene_id
count_matrix$gene_id <- NULL
count_matrix <- as.matrix(count_matrix)

# Create DESeq2 dataset (no design formula needed for simple normalization)
col_data <- data.frame(
  sample = colnames(count_matrix),
  condition = rep("baseline", ncol(count_matrix)),
  row.names = colnames(count_matrix)
)

dds <- DESeqDataSetFromMatrix(
  countData = count_matrix,
  colData = col_data,
  design = ~ 1
)

# Size factor normalization
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

# Write output
output_file <- file.path(output_dir, paste0(tissue, "_normalized_counts.tsv"))
write.table(normalized_counts, file = output_file,
            sep = "\t", quote = FALSE, col.names = NA)

cat("SUCCESS:", tissue, "normalization complete.",
    ncol(count_matrix), "samples.\n")
```

**Container entrypoint:**

```bash
#!/bin/bash
set -euo pipefail
TISSUE="$1"

# Download all count files for this tissue
mkdir -p /scratch/counts /scratch/output
aws s3 sync "s3://atlas-pipeline/counts/${TISSUE}/" /scratch/counts/ --quiet

# Run normalization
Rscript /opt/scripts/normalize.R "$TISSUE" /scratch/counts /scratch/output

# Upload results
aws s3 cp /scratch/output/ "s3://atlas-pipeline/normalized/${TISSUE}/" \
  --recursive --sse aws:kms
```

---

## 5. Quality Filtering

### 5.1 Quality Checkpoints

| Checkpoint | Stage | Criteria | Action on Failure |
|---|---|---|---|
| **Download validation** | After Stage 1 | Both FASTQ files exist and > 1 MB | Retry up to 3×, then skip sample |
| **Alignment success** | After Stage 2 | STAR exit code 0 | Retry up to 2×, then skip sample |
| **Mapping rate** | After Stage 2 | Uniquely mapped reads ≥ 60% (from `Log.final.out`) | Flag sample, exclude from normalization |
| **Read count depth** | After Stage 2 | Total assigned reads ≥ 1M (from `ReadsPerGene.out.tab`) | Flag sample, exclude from normalization |
| **Tissue coverage** | Before Stage 3 | ≥ 100 passing samples per tissue | Alert; proceed if ≥ 80, fail if < 50 |

### 5.2 QC Lambda Function

After each STAR alignment job completes, a Lambda function:

1. Downloads `Log.final.out` from S3.
2. Parses `Uniquely mapped reads %` and `Number of input reads`.
3. Records metrics in DynamoDB table `atlas_sample_qc`:
   - Partition key: `tissue`
   - Sort key: `srr_id`
   - Attributes: `mapping_rate`, `total_reads`, `assigned_reads`, `status` (PASS/FAIL/RETRY), `timestamp`
4. If `status = FAIL`, removes the count file from the normalization input path.

### 5.3 Sample Attrition Budget

- Input: 400 samples queried per tissue × 20 tissues = 8,000 total queries
- After metadata filtering: ~362 per tissue → ~7,250 total SRA files
- Expected download failures: ~2% → ~7,100 successful downloads
- Expected low mapping rate (< 60%): ~15–25% (non-human contamination, degraded samples)
- Expected passing samples: ~150–250 per tissue → target of 100–200 met

---

## 6. Error Handling

### 6.1 Retry Strategy

| Failure Type | Retry Mechanism | Max Retries | Backoff |
|---|---|---|---|
| Download failure (network) | AWS Batch automatic retry | 3 | Exponential (30s, 60s, 120s) |
| Spot interruption (any stage) | AWS Batch Spot retry | 3 | Immediate re-queue |
| STAR OOM | Re-submit to larger instance type | 1 | Manual or Lambda-triggered |
| STAR alignment failure (corrupt FASTQ) | No retry | 0 | Mark as FAILED in DynamoDB |
| DESeq2 failure | Batch retry | 2 | Immediate |

### 6.2 Spot Instance Interruption Handling

- AWS Batch handles Spot interruptions natively: jobs are re-queued automatically.
- STAR alignment is idempotent — restarting from scratch is acceptable since each run takes 15–45 minutes.
- Set `retryStrategy` in Batch job definition with `evaluateOnExit` to distinguish Spot interruptions from genuine failures.

### 6.3 Dead Letter Handling

Samples that fail all retries are recorded in DynamoDB with `status = DEAD_LETTER`. A daily CloudWatch Events rule triggers a Lambda that:
1. Compiles a list of dead-letter samples.
2. Checks if any tissue falls below the 100-sample threshold.
3. Sends an SNS notification to the operations team with a summary.

---

## 7. Data Flow and Storage Lifecycle

### 7.1 Per-Sample Data Flow

```
NCBI SRA (us-east-1)
  │
  ▼ prefetch (~1–30 GB compressed SRA)
Local EBS scratch
  │
  ▼ fasterq-dump (~2–60 GB uncompressed FASTQ)
Local EBS scratch
  │
  ▼ pigz (compress to .fastq.gz, ~1.5–25 GB)
  │
  ▼ aws s3 cp
S3: /fastq/{SRR_ID}/  [TEMPORARY]
  │
  ▼ aws s3 cp (download to alignment instance)
Local EBS scratch on alignment instance
  │
  ▼ STAR alignment
Local EBS scratch
  │
  ▼ aws s3 cp (~100 KB counts + ~5 KB log)
S3: /counts/{tissue}/{SRR_ID}/  [PERSISTENT]
```

### 7.2 Storage Sizing

| Data | Per-Sample | Total (7,250 samples) |
|---|---|---|
| Compressed SRA | ~2.3 GB avg | ~17 TB |
| FASTQ (compressed) | ~3.5 GB avg | ~25 TB peak (not all concurrent) |
| STAR gene counts | ~100 KB | ~725 MB |
| STAR logs | ~5 KB | ~36 MB |
| Normalized matrices | ~5 MB per tissue | ~100 MB |
| STAR genome index | 30 GB | 30 GB (shared) |

**Peak S3 storage**: If all FASTQ files coexist before cleanup, ~25 TB. With rolling cleanup (delete FASTQ after successful alignment), peak is ~(concurrency × 3.5 GB) ≈ 200 × 3.5 GB = 700 GB.

### 7.3 Cleanup Strategy

1. **Immediate cleanup (recommended):** The Step Functions workflow deletes FASTQ from S3 immediately after successful STAR alignment via an `aws s3 rm` call in the post-alignment Lambda.
2. **Lifecycle rule backup:** S3 lifecycle rule on `fastq/` prefix expires objects after 7 days as a safety net.
3. **Local EBS:** Destroyed automatically when Batch instances terminate.

---

## 8. STAR Genome Index Preparation

A one-time prerequisite step before the main pipeline runs:

```bash
# Run on r5.4xlarge (128 GB RAM) or similar
STAR \
  --runMode genomeGenerate \
  --runThreadN 16 \
  --genomeDir /scratch/star_index \
  --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
  --sjdbGTFfile Homo_sapiens.GRCh38.110.gtf \
  --sjdbOverhang 100

# Upload to S3
aws s3 sync /scratch/star_index/ s3://atlas-pipeline/index/hg38_star/ --sse aws:kms
```

**Notes:**
- The original `star_index.slurm` allocates 180 GB and 8 threads. Index generation takes ~1–2 hours.
- The original script is missing the `--sjdbGTFfile` parameter (required for `--quantMode GeneCounts`). We add it here.
- `--sjdbOverhang 100` is standard for 100–150 bp Illumina reads.
- This step produces ~30 GB of index files.

---

## 9. Job Tracking and Observability

### 9.1 DynamoDB Table: `atlas_sample_qc`

| Attribute | Type | Description |
|---|---|---|
| `tissue` | String (PK) | Tissue type |
| `srr_id` | String (SK) | SRA run accession |
| `download_status` | String | PENDING / SUCCESS / FAILED |
| `alignment_status` | String | PENDING / SUCCESS / FAILED |
| `mapping_rate` | Number | Uniquely mapped reads % |
| `total_reads` | Number | Input read count |
| `assigned_reads` | Number | Reads assigned to genes |
| `qc_status` | String | PASS / FAIL / EXCLUDED |
| `normalization_batch` | String | Tissue normalization run ID |
| `timestamps` | Map | Per-stage start/end times |

### 9.2 CloudWatch

- **Log groups**: `/atlas/sra-download`, `/atlas/star-alignment`, `/atlas/deseq2-normalization`
- **Custom metrics**: Mapping rate distribution, download throughput, job duration histograms
- **Alarms**: Tissue sample count < 100, error rate > 10%, Spot interruption rate > 20%
- **Dashboard**: Real-time progress (samples completed per tissue, pass/fail rates)

---

## 10. Cost Estimation

### 10.1 Compute Costs

| Stage | Instance | Duration/Sample | Spot Price/hr | Samples | Cost |
|---|---|---|---|---|---|
| SRA Download | c5.xlarge | ~20 min | $0.06 | 7,250 | ~$145 |
| STAR Alignment | r5.4xlarge | ~30 min | $0.36 | 7,250 | ~$1,305 |
| DESeq2 | m5.xlarge | ~30 min | $0.07 | 20 | ~$1 |
| Index Generation | r5.4xlarge | ~2 hr | $0.36 | 1 | ~$1 |
| **Compute subtotal** | | | | | **~$1,452** |

### 10.2 Storage Costs

| Storage | Size | Duration | $/GB-mo | Cost |
|---|---|---|---|---|
| S3 FASTQ (rolling) | ~700 GB peak | ~1 week | $0.023 | ~$4 |
| S3 gene counts | ~1 GB | Persistent | $0.023 | ~$0.02/mo |
| S3 index | 30 GB | Persistent | $0.023 | ~$0.69/mo |
| S3 requests (PUT/GET) | ~100K requests | One-time | $0.005/1K | ~$1 |
| EBS gp3 (ephemeral) | 500 GB × 200 peak | ~1 week | $0.08/GB-mo | ~$200 |
| **Storage subtotal** | | | | **~$206** |

### 10.3 Other Costs

| Service | Estimated Cost |
|---|---|
| Step Functions (state transitions) | ~$5 |
| Lambda invocations | ~$2 |
| DynamoDB (on-demand) | ~$5 |
| Data transfer (within us-east-1) | $0 |
| CloudWatch Logs | ~$10 |
| ECR storage | ~$1 |
| **Other subtotal** | **~$23** |

### 10.4 Total Estimated Cost

| Category | Cost |
|---|---|
| Compute | ~$1,452 |
| Storage | ~$206 |
| Other services | ~$23 |
| **Total** | **~$1,681** |
| **+ 20% contingency** | **~$2,017** |

*Note: Using On-Demand instances instead of Spot would roughly triple compute costs to ~$4,300.*

---

## 11. Testing Approach

### 11.1 Phase 1: Single-Sample Smoke Test

1. Pick 1 known-good SRR accession (e.g., from the original `master_skrypt_sra.sh`: `SRR13696760`).
2. Run the full 3-stage pipeline manually (or via Step Functions).
3. Verify:
   - FASTQ files are valid (correct read count, paired-end structure).
   - STAR produces `ReadsPerGene.out.tab` with expected gene count format.
   - Mapping rate is reasonable (> 70% for a known-good sample).
   - DESeq2 runs (even on 1 sample, it should produce output without design contrast).

### 11.2 Phase 2: Mini-Batch Test (10 samples, 2 tissues)

1. Select 5 samples from 2 different tissues.
2. Run the full pipeline with Step Functions orchestration.
3. Verify:
   - Parallel execution works correctly.
   - DynamoDB tracking records are created.
   - QC filtering correctly identifies and excludes low-quality samples (include 1 known-bad accession if possible).
   - DESeq2 normalization produces valid TSV output.
   - S3 cleanup occurs for FASTQ files.

### 11.3 Phase 3: Medium-Scale Test (200 samples, 5 tissues)

1. Select 40 samples from 5 tissues.
2. Run at moderate concurrency (50 concurrent jobs).
3. Validate:
   - Spot interruption handling.
   - Cost tracking vs. estimates.
   - CloudWatch dashboard accuracy.
   - End-to-end data integrity.
   - No resource contention or throttling.

### 11.4 Phase 4: Full-Scale Run

1. Process all ~7,250 samples across 20 tissues.
2. Ramp concurrency gradually: 50 → 100 → 200.
3. Monitor cost burn rate; stop and adjust if exceeding estimates by > 50%.

### 11.5 Validation Criteria

- **Reproducibility**: Re-run 10 random samples; counts must match exactly.
- **Completeness**: ≥ 100 passing samples per tissue for all 20 tissues.
- **Correctness**: Spot-check normalized expression values for housekeeping genes (GAPDH, ACTB) across tissues — should show expected patterns.

---

## 12. Security, Confidentiality, and Compliance Analysis

### 12.1 Attack Surface Inventory

| Surface | Risk | Severity |
|---|---|---|
| **SRA data provenance** | Input data is public and untrusted; malformed SRA/FASTQ files could exploit parser vulnerabilities in SRA Toolkit or STAR | Medium |
| **Container images** | Supply-chain risk from base images and tool binaries | High |
| **S3 bucket** | Misconfigured bucket policies could expose intermediate data or results | High |
| **IAM roles** | Over-permissioned Batch execution roles could allow lateral movement | High |
| **Network egress** | Containers with internet access could exfiltrate data or be used for cryptomining if compromised | Medium |
| **Secrets in environment** | AWS credentials, NCBI API keys passed as environment variables could leak via logs | Medium |
| **DynamoDB** | Sample metadata could contain PII if SRA metadata includes patient identifiers | Low (public data) |
| **Step Functions state** | Execution history may contain input/output payloads with file paths | Low |

### 12.2 Specific Security Concerns and Mitigations

#### 12.2.1 Data Confidentiality

**Concern:** Although SRA data is public, intermediate results (FASTQ, gene counts, normalized matrices) may have commercial value or could be considered pre-publication research outputs.

**Mitigations:**
- **S3 encryption at rest**: Enable default SSE-KMS encryption on the `atlas-pipeline` bucket using a customer-managed KMS key. All `aws s3 cp` commands in scripts already include `--sse aws:kms`.
- **S3 bucket policy**: Deny all public access (S3 Block Public Access enabled at account level). Restrict access to specific IAM roles only.
- **S3 versioning**: Enable versioning to protect against accidental deletion or overwrite.
- **VPC endpoint for S3**: Use a Gateway VPC Endpoint for S3 so that data never traverses the public internet.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "DenyUnencryptedUploads",
      "Effect": "Deny",
      "Principal": "*",
      "Action": "s3:PutObject",
      "Resource": "arn:aws:s3:::atlas-pipeline/*",
      "Condition": {
        "StringNotEquals": {
          "s3:x-amz-server-side-encryption": "aws:kms"
        }
      }
    },
    {
      "Sid": "DenyNonVPCAccess",
      "Effect": "Deny",
      "Principal": "*",
      "Action": "s3:*",
      "Resource": [
        "arn:aws:s3:::atlas-pipeline",
        "arn:aws:s3:::atlas-pipeline/*"
      ],
      "Condition": {
        "StringNotEquals": {
          "aws:sourceVpce": "vpce-xxxxxxxxx"
        }
      }
    }
  ]
}
```

#### 12.2.2 Integrity

**Concern:** Data corruption during transfer or processing could silently produce incorrect atlas results.

**Mitigations:**
- **S3 checksums**: Enable S3 additional checksums (SHA-256) on uploads. Verify checksums on download in alignment containers.
- **STAR output validation**: QC Lambda verifies that `ReadsPerGene.out.tab` has the expected number of lines (equal to gene count in GTF + 4 header lines).
- **Deterministic processing**: Pin all tool versions in container images. Tag images with Git SHA. Record image digest in DynamoDB per sample.
- **Immutable results**: Use S3 Object Lock (governance mode) on the `normalized/` prefix to prevent modification of final outputs.

#### 12.2.3 Authentication and Authorization

**Concern:** Over-permissioned IAM roles could allow containers to access unrelated AWS resources, and shared roles across stages violate least privilege.

**Mitigations:**
- **Separate IAM roles per stage:**

| Role | Permissions |
|---|---|
| `atlas-sra-download-role` | `s3:PutObject` on `s3://atlas-pipeline/fastq/*`, `s3:GetObject` on NCBI SRA bucket, no DynamoDB |
| `atlas-star-alignment-role` | `s3:GetObject` on `fastq/*` and `index/*`, `s3:PutObject` on `counts/*`, `s3:DeleteObject` on `fastq/*` |
| `atlas-deseq2-role` | `s3:GetObject` on `counts/*`, `s3:PutObject` on `normalized/*` |
| `atlas-qc-lambda-role` | `s3:GetObject` on `counts/*/Log.final.out`, `dynamodb:PutItem` on `atlas_sample_qc` |
| `atlas-orchestrator-role` | `batch:SubmitJob`, `states:*` on the pipeline state machine, `lambda:InvokeFunction` |

- **No wildcard resource ARNs**: All policies scope to specific S3 prefixes and DynamoDB tables.
- **No long-lived credentials**: All compute uses IAM instance roles / task roles. No access keys.
- **MFA on human access**: Console and CLI access to the pipeline AWS account requires MFA.

#### 12.2.4 Network Security

**Concern:** Batch containers with unrestricted internet access present risks.

**Mitigations:**
- **VPC with private subnets**: All Batch compute environments run in private subnets.
- **NAT Gateway**: Required for SRA downloads from NCBI (external endpoint). Restrict Security Group egress to HTTPS (443) only.
- **VPC Endpoints**: S3 (Gateway), DynamoDB (Gateway), ECR (Interface), CloudWatch Logs (Interface), Step Functions (Interface). This minimizes traffic through the NAT Gateway.
- **Security Groups**: Batch instances have no inbound rules (no SSH). Outbound restricted to HTTPS + S3/DynamoDB endpoints.
- **No SSH/SSM access to containers**: Debug via CloudWatch Logs only. If interactive debugging is needed, use a separate debug Batch compute environment with SSM agent and time-limited access.

#### 12.2.5 Container Supply-Chain Security

**Concern:** Compromised base images or tool binaries could introduce malware.

**Mitigations:**
- **ECR image scanning**: Enable automatic scanning on push. Block deployment of images with CRITICAL/HIGH CVEs.
- **Pinned base images**: Use specific digest-pinned base images (e.g., `ubuntu:22.04@sha256:...`), not floating tags.
- **Tool verification**: Download STAR and SRA Toolkit from official GitHub releases; verify GPG signatures or SHA256 checksums in Dockerfile.
- **Minimal images**: Only install required packages. No compilers, editors, or unnecessary tools in production images.
- **Read-only root filesystem**: Set `readonlyRootFilesystem: true` in Batch job definitions; mount `/scratch` and `/tmp` as writable volumes.

#### 12.2.6 Accountability and Audit

**Concern:** Lack of audit trail makes it difficult to investigate incidents or ensure reproducibility.

**Mitigations:**
- **CloudTrail**: Enable CloudTrail for all API calls in the pipeline account. Log to a separate, locked-down S3 bucket with Object Lock.
- **S3 server access logging**: Enable on the `atlas-pipeline` bucket.
- **DynamoDB audit**: The `atlas_sample_qc` table serves as a processing audit trail with timestamps.
- **Container image provenance**: Record ECR image digest in DynamoDB for each processed sample.
- **Step Functions execution history**: Retained for 90 days. Export to S3 for long-term retention.
- **CloudWatch Logs**: Retain for 1 year minimum. Use log metric filters to detect anomalous patterns (e.g., unusual S3 access patterns).

#### 12.2.7 Data Protection (GDPR / Human Subjects Considerations)

**Concern:** Although SRA data is publicly available, some RNA-seq data may be derived from human subjects with potential re-identification risk.

**Mitigations:**
- **Public data only**: The pipeline exclusively uses publicly available SRA data. The `prefetch` tool will not download controlled-access dbGaP data without explicit credentials (which we do not provision).
- **No PII in metadata**: The DynamoDB table stores only SRA accession IDs and technical metrics, no patient metadata.
- **Data residency**: All processing and storage remains in `us-east-1`. Document this for any institutional review.
- **Retention policy**: Define and enforce data retention periods. Intermediate files (FASTQ) are deleted within 7 days. Final outputs retained per project requirements.

#### 12.2.8 Secrets Management

**Concern:** NCBI API keys or other credentials could leak through logs or environment variables.

**Mitigations:**
- **No hardcoded secrets**: NCBI API key (optional, for higher rate limits) stored in AWS Secrets Manager, injected into containers via Batch secrets configuration (not environment variables visible in job definitions).
- **Log scrubbing**: CloudWatch log subscriptions filter for patterns matching API keys or credentials.
- **No email addresses in production**: The original SLURM scripts contain a personal email in `--mail-user`. Replace with an SNS topic for notifications.

#### 12.2.9 Cost-Based Denial-of-Service

**Concern:** A misconfiguration or infinite retry loop could cause runaway costs.

**Mitigations:**
- **AWS Budgets alert**: Set a budget alarm at $2,500 (125% of estimate) that triggers SNS notification and optionally an IAM policy that denies `batch:SubmitJob`.
- **Max retry caps**: All Batch job definitions have `attempts ≤ 3`.
- **Concurrency limits**: Step Functions Map state has explicit `maxConcurrency`.
- **Batch compute environment max vCPUs**: Cap at 3,200 vCPUs (200 × 16 vCPUs for r5.4xlarge).
- **Kill switch**: A Lambda function that can drain all Batch job queues, triggered via SNS or manual invocation.

---

## 13. Infrastructure as Code

All infrastructure should be defined in Terraform or AWS CDK:

- VPC, subnets, security groups, VPC endpoints
- S3 bucket with encryption, lifecycle rules, bucket policy
- ECR repositories
- AWS Batch compute environments, job queues, job definitions
- Step Functions state machine
- Lambda functions (QC check, cleanup, manifest generator)
- DynamoDB table
- IAM roles and policies (least privilege)
- CloudWatch log groups, alarms, dashboard
- KMS key for S3 encryption
- Budgets and alerts

**Repository structure:**

```
atlas-pipeline/
├── infra/                    # Terraform / CDK
│   ├── vpc.tf
│   ├── s3.tf
│   ├── batch.tf
│   ├── step-functions.tf
│   ├── iam.tf
│   ├── monitoring.tf
│   └── variables.tf
├── containers/
│   ├── sra-download/
│   │   ├── Dockerfile
│   │   └── entrypoint.sh
│   ├── star-alignment/
│   │   ├── Dockerfile
│   │   └── entrypoint.sh
│   └── deseq2/
│       ├── Dockerfile
│       ├── entrypoint.sh
│       └── normalize.R
├── lambdas/
│   ├── manifest_generator/
│   ├── qc_check/
│   └── cleanup/
├── manifests/
│   └── sample_manifest.csv   # tissue,srr_id
├── scripts/
│   └── build_star_index.sh
└── README.md
```

---

## 14. Operational Runbook

### 14.1 Pipeline Execution

1. **Prepare manifest**: Generate `sample_manifest.csv` by querying NCBI SRA metadata via Entrez API for each tissue in `tissues_list.txt`.
2. **Build index** (one-time): Run `build_star_index.sh` on an `r5.4xlarge` instance, upload to S3.
3. **Build and push containers**: CI/CD pipeline builds, scans, and pushes images to ECR.
4. **Start pipeline**: Invoke Step Functions execution with manifest S3 path as input.
5. **Monitor**: CloudWatch dashboard for progress; SNS alerts for failures.
6. **Validate**: After completion, run validation checks on output matrices.

### 14.2 Common Issues

| Issue | Detection | Resolution |
|---|---|---|
| NCBI rate limiting | Download jobs failing with HTTP 429 | Reduce concurrency; add NCBI API key |
| Spot capacity unavailable | Jobs stuck in RUNNABLE | Add On-Demand fallback compute environment |
| STAR OOM | Jobs failing with exit code 137 | Increase container memory or switch to larger instance |
| Tissue below threshold | Post-alignment count < 100 | Query additional SRA accessions; relax QC criteria |
| Corrupt FASTQ | STAR fails with input error | Mark sample FAILED; no retry |

---

## 15. Summary of Security Recommendations

1. **Encrypt everything**: S3 SSE-KMS, enforce via bucket policy, use VPC endpoints to avoid public internet.
2. **Least-privilege IAM**: Separate roles per stage, scoped to specific S3 prefixes and resources.
3. **Private networking**: All compute in private subnets, no SSH, egress restricted to HTTPS.
4. **Container hardening**: Read-only root FS, image scanning, pinned versions, verified downloads.
5. **Audit trail**: CloudTrail, S3 access logs, DynamoDB processing records, CloudWatch Logs.
6. **Cost controls**: Budget alerts, concurrency caps, retry limits, kill switch.
7. **No secrets in code or logs**: Use Secrets Manager, scrub logs, remove personal emails.
8. **Data integrity**: S3 checksums, output validation, Object Lock on final results.
9. **Infrastructure as Code**: Version-controlled, peer-reviewed infrastructure changes.
10. **Public data only**: Architectural guardrails prevent accidental processing of controlled-access data.
