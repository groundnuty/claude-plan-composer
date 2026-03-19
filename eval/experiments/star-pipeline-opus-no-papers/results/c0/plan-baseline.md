# Plan

## AWS-based RNA-seq Pipeline for Building a Human Transcriptomics Atlas

### 1. Architecture Overview

The pipeline migrates from a SLURM-based HPC cluster to a fully managed AWS architecture using **AWS Batch** for compute orchestration, **Amazon S3** for data storage, and **Amazon ECR** for container images. All resources are deployed in **us-east-1** to colocate with the NCBI SRA archive hosted there.

The three pipeline stages — (1) download/convert, (2) STAR alignment, and (3) DESeq2 normalization — map to three distinct AWS Batch job definitions with different resource profiles. A lightweight **AWS Step Functions** state machine orchestrates per-sample workflows and the final per-tissue normalization step.

```
┌─────────────────────────────────────────────────────────────────┐
│                     AWS Step Functions                          │
│  ┌──────────┐    ┌──────────────┐    ┌───────────────────────┐ │
│  │ Download  │───▶│  STAR Align  │───▶│ Collect gene counts  │ │
│  │ + Convert │    │ + GeneCounts │    │ per tissue → DESeq2   │ │
│  └──────────┘    └──────────────┘    └───────────────────────┘ │
│   (per sample)    (per sample)        (per tissue, after all   │
│                                        samples in tissue done) │
└─────────────────────────────────────────────────────────────────┘
        │                  │                       │
        ▼                  ▼                       ▼
   ┌─────────┐      ┌──────────┐            ┌──────────┐
   │ AWS Batch│      │ AWS Batch│            │ AWS Batch│
   │ r6i.xlarge│     │ r6i.8xlarge│          │ r6i.2xlarge│
   │ 4 vCPU   │     │ 32 vCPU  │            │ 8 vCPU   │
   │ 32 GB RAM│     │ 256 GB RAM│           │ 64 GB RAM│
   └─────────┘      └──────────┘            └──────────┘
        │                  │                       │
        ▼                  ▼                       ▼
   ┌──────────────────────────────────────────────────┐
   │                  Amazon S3                       │
   │  s3://atlas-pipeline/{fastq,counts,normalized}/  │
   └──────────────────────────────────────────────────┘
```

---

### 2. Pipeline Orchestration

#### 2.1 Job Scheduling with AWS Step Functions

A Step Functions state machine drives the entire pipeline. The workflow is structured as follows:

1. **Input**: A manifest JSON listing all ~7,250 SRA accessions grouped by tissue type (20 groups of ~362 samples each).
2. **Per-tissue parallel map**: Step Functions' `Map` state iterates over the 20 tissue types in parallel.
3. **Per-sample parallel map** (nested): Within each tissue, a nested `Map` state processes up to 400 samples in parallel, with a configurable concurrency limit (start with 50, scale to 200).
4. **Per-sample sequential chain**: Each sample goes through:
   - **Stage 1**: AWS Batch job — download SRA + convert to FASTQ
   - **Stage 2**: AWS Batch job — STAR alignment + gene counting
   - Result validation (check mapping rate, fail/skip if below threshold)
5. **Per-tissue aggregation**: After all samples in a tissue complete, a final AWS Batch job runs DESeq2 normalization on the collected gene count files.

#### 2.2 Dependencies Between Steps

- Stage 2 (STAR) depends on Stage 1 (download) completing successfully for the same sample.
- Stage 3 (DESeq2) depends on all Stage 2 jobs for a given tissue type completing.
- There are no cross-sample dependencies within Stages 1 and 2 — all samples can be processed in parallel.

#### 2.3 Concurrency Control

AWS Batch compute environments are configured with maximum vCPU limits to control cost:
- **Download queue**: max 200 vCPUs (50 concurrent download jobs × 4 vCPU each)
- **Alignment queue**: max 3,200 vCPUs (100 concurrent STAR jobs × 32 vCPU each)
- **Normalization queue**: max 160 vCPUs (20 concurrent DESeq2 jobs × 8 vCPU each)

These limits prevent runaway costs while maintaining high throughput. The alignment queue is the bottleneck and should be scaled first.

---

### 3. Resource Management

#### 3.1 Container Images (Amazon ECR)

Three Docker images, stored in ECR:

| Image | Base | Key packages | Size |
|---|---|---|---|
| `sra-tools` | Ubuntu 22.04 | SRA Toolkit 3.0.x (`prefetch`, `fasterq-dump`), AWS CLI | ~500 MB |
| `star-aligner` | Ubuntu 22.04 | STAR 2.7.11b, samtools | ~400 MB |
| `deseq2` | rocker/r-ver:4.3 | DESeq2, readr, dplyr | ~1.5 GB |

#### 3.2 AWS Batch Compute Environments

All compute environments use **EC2 Spot instances** (with on-demand fallback) for cost savings of ~60-70%.

| Compute Env | Instance Types | vCPUs | Memory | Storage | Purpose |
|---|---|---|---|---|---|
| `download-env` | r6i.xlarge | 4 | 32 GB | 500 GB gp3 EBS | SRA download + FASTQ conversion |
| `alignment-env` | r6i.8xlarge | 32 | 256 GB | 500 GB gp3 EBS | STAR alignment (needs ~32 GB RAM for index + working memory) |
| `normalize-env` | r6i.2xlarge | 8 | 64 GB | 100 GB gp3 EBS | DESeq2 normalization |

**Why r6i.8xlarge for STAR**: The STAR genome index for GRCh38 (full assembly with scaffolds) requires ~32 GB of RAM to load. The original SLURM scripts allocate 180 GB, but this includes headroom for the BAM sort buffer. With `--quantMode GeneCounts` (no BAM output needed), 64 GB is sufficient. The r6i.8xlarge provides 256 GB to allow comfortable headroom and support the 32 threads STAR uses.

#### 3.3 Storage Architecture

| Storage | Type | Purpose | Lifecycle |
|---|---|---|---|
| `s3://atlas-pipeline/sra-cache/` | S3 Standard | Cached SRA files (optional, for retries) | Delete after FASTQ conversion |
| `s3://atlas-pipeline/fastq/{tissue}/{accession}/` | S3 Standard | FASTQ files (paired-end: `_1.fastq`, `_2.fastq`) | Delete after alignment completes |
| `s3://atlas-pipeline/counts/{tissue}/{accession}/` | S3 Standard | STAR gene count files (`ReadsPerGene.out.tab`) | Retain permanently |
| `s3://atlas-pipeline/logs/{tissue}/{accession}/` | S3 Standard | STAR `Log.final.out`, download logs | Retain permanently |
| `s3://atlas-pipeline/normalized/{tissue}/` | S3 Standard | DESeq2 normalized matrices (TSV) | Retain permanently — final output |
| `s3://atlas-pipeline/star-index/` | S3 Standard | Prebuilt STAR genome index (~30 GB) | Retain permanently |
| Local EBS (gp3) | Attached to each instance | Working directory for tools | Ephemeral, lost on termination |

**S3 Lifecycle Policy**: Set a lifecycle rule on `fastq/` and `sra-cache/` prefixes to auto-delete objects after 7 days as a safety net.

---

### 4. Detailed Stage Implementations

#### 4.1 Stage 0: Preparation (One-Time)

**STAR Genome Index Build**

Run once before the pipeline starts, using a single r6i.8xlarge instance:

```bash
STAR --runThreadN 32 \
     --runMode genomeGenerate \
     --genomeDir /star-index \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.110.gtf \
     --limitGenomeGenerateRAM 168632691637
```

This produces an index of approximately 30 GB. Upload the completed index to `s3://atlas-pipeline/star-index/`. Estimated time: ~1.5 hours.

**Sample Manifest Generation**

Query the NCBI SRA metadata (via Entrez or the SRA Run Selector) to build a manifest of accessions per tissue type. The manifest is a JSON file:

```json
{
  "tissues": [
    {
      "name": "adipose tissue",
      "accessions": ["SRR1234567", "SRR1234568", ...]
    },
    ...
  ]
}
```

Selection criteria applied during querying:
- Organism: Homo sapiens (taxon ID 9606)
- Platform: Illumina
- Library layout: PAIRED
- File size: 200 MB – 30 GB
- Source: TRANSCRIPTOMIC

Sample up to 400 accessions per tissue to account for ~50% quality attrition.

#### 4.2 Stage 1: Download and Convert (Per Sample)

Each job runs in the `sra-tools` container:

```bash
#!/bin/bash
set -euo pipefail

ACCESSION=$1
TISSUE=$2
WORKDIR=/scratch/${ACCESSION}
mkdir -p ${WORKDIR}
cd ${WORKDIR}

# Download SRA file using prefetch (uses NCBI's AWS-hosted mirror in us-east-1)
prefetch ${ACCESSION} --max-size 35G --output-directory ${WORKDIR}

# Convert to FASTQ (paired-end split)
fasterq-dump ${WORKDIR}/${ACCESSION}/${ACCESSION}.sra \
  --split-files \
  --threads 4 \
  --temp ${WORKDIR}/tmp \
  --outdir ${WORKDIR}

# Upload FASTQ files to S3
aws s3 cp ${WORKDIR}/${ACCESSION}_1.fastq s3://atlas-pipeline/fastq/${TISSUE}/${ACCESSION}/${ACCESSION}_1.fastq
aws s3 cp ${WORKDIR}/${ACCESSION}_2.fastq s3://atlas-pipeline/fastq/${TISSUE}/${ACCESSION}/${ACCESSION}_2.fastq

# Clean up local storage
rm -rf ${WORKDIR}
```

**Resource requirements**: 4 vCPUs, 16 GB RAM, 500 GB local EBS (largest SRA files decompress to ~100 GB+ as FASTQ).

**Expected runtime**: 10–60 minutes per sample depending on file size and network throughput.

**Note**: We use `fasterq-dump` (multi-threaded) instead of the older `fastq-dump` used in the original SLURM scripts, for a 5–10x speed improvement.

#### 4.3 Stage 2: STAR Alignment (Per Sample)

Each job runs in the `star-aligner` container:

```bash
#!/bin/bash
set -euo pipefail

ACCESSION=$1
TISSUE=$2
WORKDIR=/scratch/${ACCESSION}
INDEX_DIR=/scratch/star-index
mkdir -p ${WORKDIR} ${INDEX_DIR}

# Download STAR index from S3 (if not already cached)
aws s3 sync s3://atlas-pipeline/star-index/ ${INDEX_DIR}/

# Download FASTQ files from S3
aws s3 cp s3://atlas-pipeline/fastq/${TISSUE}/${ACCESSION}/${ACCESSION}_1.fastq ${WORKDIR}/
aws s3 cp s3://atlas-pipeline/fastq/${TISSUE}/${ACCESSION}/${ACCESSION}_2.fastq ${WORKDIR}/

# Run STAR alignment with gene counting
STAR --runThreadN 12 \
     --genomeDir ${INDEX_DIR} \
     --readFilesIn ${WORKDIR}/${ACCESSION}_1.fastq ${WORKDIR}/${ACCESSION}_2.fastq \
     --quantMode GeneCounts \
     --outSAMtype None \
     --outFileNamePrefix ${WORKDIR}/STAR_${ACCESSION}_

# Extract mapping rate from STAR log
MAPPING_RATE=$(grep "Uniquely mapped reads %" ${WORKDIR}/STAR_${ACCESSION}_Log.final.out | awk '{print $NF}' | tr -d '%')

# Upload results to S3
aws s3 cp ${WORKDIR}/STAR_${ACCESSION}_ReadsPerGene.out.tab \
  s3://atlas-pipeline/counts/${TISSUE}/${ACCESSION}/ReadsPerGene.out.tab
aws s3 cp ${WORKDIR}/STAR_${ACCESSION}_Log.final.out \
  s3://atlas-pipeline/logs/${TISSUE}/${ACCESSION}/Log.final.out

# Write mapping rate for downstream quality filtering
echo "${ACCESSION},${MAPPING_RATE}" > ${WORKDIR}/mapping_rate.csv
aws s3 cp ${WORKDIR}/mapping_rate.csv \
  s3://atlas-pipeline/logs/${TISSUE}/${ACCESSION}/mapping_rate.csv

# Delete FASTQ files from S3 (no longer needed)
aws s3 rm s3://atlas-pipeline/fastq/${TISSUE}/${ACCESSION}/ --recursive

# Clean up local
rm -rf ${WORKDIR}

# Fail the job if mapping rate is too low (picked up by Step Functions)
if (( $(echo "${MAPPING_RATE} < 50.0" | bc -l) )); then
  echo "QUALITY_FAIL: Mapping rate ${MAPPING_RATE}% below 50% threshold for ${ACCESSION}"
  exit 1
fi
```

**Key differences from the original SLURM script**:
- Uses `--quantMode GeneCounts` to produce gene counts directly (no BAM output needed, saving storage and time)
- Uses `--outSAMtype None` since we only need gene counts, not BAM files
- Reduces thread count from 12 (HPC) to 12 (adequate for r6i.8xlarge — can tune up to 32)
- Adds quality filtering based on uniquely mapped reads percentage

**Resource requirements**: 32 vCPUs, 64 GB RAM (STAR index ~32 GB + working memory), 500 GB local EBS.

**Expected runtime**: 15–45 minutes per sample (index loading ~5 min, alignment ~10–40 min).

#### 4.4 Stage 3: DESeq2 Normalization (Per Tissue)

Triggered once all samples in a tissue have completed alignment. Runs in the `deseq2` container:

```r
library(DESeq2)
library(readr)
library(dplyr)

args <- commandArgs(trailingOnly = TRUE)
tissue <- args[1]
counts_dir <- args[2]       # local dir with downloaded count files
output_file <- args[3]

# List all ReadsPerGene.out.tab files
count_files <- list.files(counts_dir, pattern = "ReadsPerGene.out.tab",
                          recursive = TRUE, full.names = TRUE)

# Read and merge count matrices
# STAR ReadsPerGene.out.tab has 4 columns: GeneID, Unstranded, Sense, Antisense
# Use column 2 (unstranded) by default
read_star_counts <- function(filepath) {
  df <- read.table(filepath, header = FALSE, sep = "\t", skip = 4)
  colnames(df) <- c("gene_id", "unstranded", "sense", "antisense")
  sample_name <- basename(dirname(filepath))
  result <- data.frame(gene_id = df$gene_id, count = df$unstranded)
  colnames(result)[2] <- sample_name
  return(result)
}

count_list <- lapply(count_files, read_star_counts)
count_matrix <- Reduce(function(x, y) merge(x, y, by = "gene_id"), count_list)
rownames(count_matrix) <- count_matrix$gene_id
count_matrix$gene_id <- NULL
count_matrix <- as.matrix(count_matrix)

# Create minimal colData (all same tissue, no differential comparison)
col_data <- data.frame(
  sample = colnames(count_matrix),
  tissue = rep(tissue, ncol(count_matrix)),
  row.names = colnames(count_matrix)
)

# Run DESeq2 size factor normalization
dds <- DESeqDataSetFromMatrix(countData = count_matrix,
                               colData = col_data,
                               design = ~ 1)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

# Export
write.table(normalized_counts, file = output_file,
            sep = "\t", quote = FALSE, col.names = NA)
```

The wrapper bash script downloads all count files for the tissue from S3, runs the R script, and uploads the result:

```bash
#!/bin/bash
set -euo pipefail

TISSUE=$1
WORKDIR=/scratch/deseq2/${TISSUE}
mkdir -p ${WORKDIR}/counts ${WORKDIR}/output

# Download all gene count files for this tissue
aws s3 sync s3://atlas-pipeline/counts/${TISSUE}/ ${WORKDIR}/counts/

# Filter out low-quality samples using mapping rate logs
aws s3 sync s3://atlas-pipeline/logs/${TISSUE}/ ${WORKDIR}/logs/

# Remove count directories for samples with mapping rate < 50%
for rate_file in ${WORKDIR}/logs/*/mapping_rate.csv; do
  ACCESSION=$(basename $(dirname ${rate_file}))
  RATE=$(cut -d',' -f2 ${rate_file})
  if (( $(echo "${RATE} < 50.0" | bc -l) )); then
    echo "Excluding ${ACCESSION} (mapping rate: ${RATE}%)"
    rm -rf ${WORKDIR}/counts/${ACCESSION}
  fi
done

# Run DESeq2
Rscript deseq2_normalize.R "${TISSUE}" "${WORKDIR}/counts" \
  "${WORKDIR}/output/${TISSUE}_normalized_counts.tsv"

# Upload results
aws s3 cp ${WORKDIR}/output/${TISSUE}_normalized_counts.tsv \
  s3://atlas-pipeline/normalized/${TISSUE}/${TISSUE}_normalized_counts.tsv

rm -rf ${WORKDIR}
```

**Resource requirements**: 8 vCPUs, 64 GB RAM, 100 GB local EBS.

**Expected runtime**: 10–30 minutes per tissue type.

---

### 5. STAR Genome Index Distribution Strategy

The STAR genome index (~30 GB) must be available to every alignment job. Three approaches, in order of preference:

#### Recommended: S3 Download per Instance with EBS Caching

- Store the index in `s3://atlas-pipeline/star-index/`.
- Each alignment job downloads the index to local EBS at startup via `aws s3 sync`.
- With S3 transfer speeds of ~5 Gbps within us-east-1, the 30 GB index downloads in ~1 minute.
- If running multiple STAR jobs sequentially on the same Batch instance (via array jobs or multi-job allocation), the index persists on the local EBS volume across jobs.

#### Alternative: Custom AMI with Pre-baked Index

- Create a custom AMI with the STAR index already on disk at `/star-index/`.
- Configure the AWS Batch compute environment to use this AMI.
- Eliminates download latency entirely but requires AMI updates when the index changes.

#### Alternative: Amazon FSx for Lustre

- Create an FSx for Lustre filesystem backed by the S3 bucket containing the index.
- Mount the filesystem on all Batch instances.
- Provides shared, high-performance access (~hundreds of GB/s aggregate throughput).
- Higher cost (~$0.145/GB-month) but eliminates per-job download overhead.
- Best suited if pipeline runs frequently or continuously.

**Recommendation**: Use the S3 download approach for the initial run (simplest, 1-minute overhead is negligible vs. 15–45 min alignment time). Switch to FSx for Lustre if the pipeline becomes recurring.

---

### 6. Error Handling

#### 6.1 Download Failures

| Failure Mode | Detection | Response |
|---|---|---|
| Network timeout / transient SRA error | `prefetch` or `fasterq-dump` exits non-zero | AWS Batch auto-retry (3 attempts with exponential backoff) |
| SRA file not found (invalid accession) | `prefetch` exits with specific error | Log and skip sample (Step Functions catches error, marks as skipped) |
| Disk full during FASTQ conversion | `fasterq-dump` exits non-zero | Increase EBS volume size in job definition; alert via SNS |
| Corrupted SRA file | `fasterq-dump` produces truncated output | Retry once; if fails again, skip sample |

#### 6.2 Alignment Failures

| Failure Mode | Detection | Response |
|---|---|---|
| STAR exits non-zero | Exit code check | Retry once (may be transient memory issue); log and skip on second failure |
| Low mapping rate (< 50%) | Parse `Log.final.out` | Mark sample as `QUALITY_FAIL`; exclude from DESeq2 normalization |
| Very low mapping rate (< 10%) | Parse `Log.final.out` | Flag as likely non-human sample; log for manual review |
| Out of memory | STAR exits with OOM signal | Escalate to larger instance type or reduce `--limitBAMsortRAM`; alert |
| Index loading failure | STAR error log | Re-download index from S3; retry |

#### 6.3 Normalization Failures

| Failure Mode | Detection | Response |
|---|---|---|
| Too few samples after quality filtering (< 20) | Pre-check in script | Alert; consider lowering quality threshold for this tissue |
| DESeq2 R errors | R script exits non-zero | Log error; retry; escalate for manual review |
| Memory exhaustion during normalization | OOM signal | Move to larger instance (r6i.4xlarge with 128 GB) |

#### 6.4 Retry and Dead Letter Strategy

- AWS Batch jobs configured with `attempts: 3` for automatic retry on failure.
- Step Functions `Catch` blocks handle persistent failures by logging to a DynamoDB "dead letter" table and continuing with remaining samples.
- An SNS topic sends failure alerts via email for monitoring.

---

### 7. Data Flow and Storage Lifecycle

```
SRA (NCBI AWS)
     │
     ▼ prefetch
  SRA file (local EBS, ~1-30 GB compressed)
     │
     ▼ fasterq-dump
  FASTQ pair (local EBS, ~3-100 GB uncompressed)
     │
     ▼ upload to S3
  s3://atlas-pipeline/fastq/{tissue}/{accession}/
     │
     ▼ download to STAR instance
  FASTQ pair (local EBS)
     │
     ▼ STAR --quantMode GeneCounts
  ReadsPerGene.out.tab (~1 MB) + Log.final.out
     │
     ▼ upload to S3
  s3://atlas-pipeline/counts/{tissue}/{accession}/
  s3://atlas-pipeline/logs/{tissue}/{accession}/
     │
     ├── DELETE s3://...fastq/... (FASTQ no longer needed)
     │
     ▼ (after all tissue samples complete)
  DESeq2 normalization
     │
     ▼
  s3://atlas-pipeline/normalized/{tissue}/
     └── {tissue}_normalized_counts.tsv  ← FINAL OUTPUT
```

**Storage sizing at peak**:
- FASTQ files in S3 at peak (with 200 concurrent samples): ~200 × 20 GB avg = ~4 TB transient
- Gene count files (all 7,250 samples): ~7 GB total (tiny)
- Normalized matrices (20 tissues): < 1 GB total
- STAR index in S3: ~30 GB

**Cleanup rules**:
1. Local EBS is cleaned at the end of each job script (`rm -rf ${WORKDIR}`)
2. FASTQ files in S3 are deleted immediately after successful alignment
3. S3 lifecycle policy auto-deletes `fastq/` prefix objects after 7 days (safety net)
4. `sra-cache/` objects auto-deleted after 3 days

---

### 8. Quality Filtering

Quality filtering occurs at two points:

#### 8.1 Pre-alignment Filtering (Manifest Stage)

During manifest generation, apply metadata-based filters via SRA queries:
- Organism: Homo sapiens (taxon 9606)
- Platform: Illumina
- Layout: PAIRED
- Source: TRANSCRIPTOMIC
- File size: 200 MB – 30 GB (too small = likely low coverage; too large = likely whole-genome)
- Exclude known problematic BioProjects

#### 8.2 Post-alignment Filtering (After STAR)

Parse `Log.final.out` for each sample and apply thresholds:

| Metric | Threshold | Action |
|---|---|---|
| Uniquely mapped reads % | < 50% | Exclude from normalization |
| Uniquely mapped reads % | < 10% | Flag as likely non-human; exclude |
| Number of input reads | < 1,000,000 | Exclude (insufficient depth) |
| % of reads mapped to multiple loci | > 40% | Flag for review (possible contamination) |

Expected attrition: ~50% of the initial 400 samples per tissue may be filtered, leaving the target of 100–200 high-quality samples per tissue.

#### 8.3 Quality Report

Generate a per-tissue quality summary CSV:

```
tissue, total_downloaded, alignment_success, passed_qc, failed_qc, median_mapping_rate
adipose tissue, 400, 385, 195, 190, 72.3%
...
```

---

### 9. Cost Estimation

#### 9.1 Compute Costs

All costs based on us-east-1 Spot pricing (approx. 60-70% discount vs. on-demand):

| Stage | Instance | Spot $/hr | Jobs | Avg Runtime | Total Hours | Cost |
|---|---|---|---|---|---|---|
| Download + Convert | r6i.xlarge | ~$0.06 | 7,250 | 0.5 hr | 3,625 | $218 |
| STAR Alignment | r6i.8xlarge | ~$0.48 | 7,250 | 0.5 hr | 3,625 | $1,740 |
| DESeq2 Normalization | r6i.2xlarge | ~$0.12 | 20 | 0.3 hr | 6 | $1 |
| Index Build (one-time) | r6i.8xlarge | ~$0.48 | 1 | 1.5 hr | 1.5 | $1 |
| **Total Compute** | | | | | **~7,258 hrs** | **~$1,960** |

#### 9.2 Storage Costs

| Storage | Amount | Duration | Monthly Rate | Cost |
|---|---|---|---|---|
| S3 FASTQ (transient) | ~4 TB peak | ~1 week | $0.023/GB-month | ~$8 |
| S3 Gene counts (permanent) | ~7 GB | ongoing | $0.023/GB-month | < $1 |
| S3 STAR index | 30 GB | ongoing | $0.023/GB-month | < $1 |
| S3 data transfer (intra-region) | ~40 TB total | one-time | Free (same region) | $0 |
| EBS gp3 volumes | 500 GB × ~200 concurrent | ~1 week | $0.08/GB-month | ~$180 |
| **Total Storage** | | | | **~$190** |

#### 9.3 Other Costs

| Service | Estimated Cost |
|---|---|
| AWS Step Functions (state transitions) | ~$15 (7,250 × 3 stages × $0.000025/transition) |
| ECR image storage | < $5 |
| DynamoDB (tracking table) | < $5 |
| CloudWatch Logs | ~$20 |
| **Total Other** | **~$45** |

#### 9.4 Total Estimated Cost

| Category | Cost |
|---|---|
| Compute (Spot) | ~$1,960 |
| Storage | ~$190 |
| Other services | ~$45 |
| **Grand Total** | **~$2,200** |

**With on-demand instances**: ~$5,500 (2.5–3x higher). Spot is strongly recommended.

**Cost optimization levers**:
- Use Graviton (r7g) instances for download jobs: ~20% cheaper
- Compress FASTQ files with gzip before S3 upload (STAR supports `--readFilesCommand zcat`): reduces S3 storage costs by ~70% but adds CPU time
- Skip S3 intermediary for FASTQ: stream directly from `fasterq-dump` to STAR on the same instance (requires larger instance but eliminates S3 FASTQ transfer — see Section 10.2)

---

### 10. Alternative Architecture Considerations

#### 10.1 Combined Download+Alignment on a Single Instance

Instead of separating Stages 1 and 2 into distinct jobs with S3 as intermediary, run both on the same r6i.8xlarge instance:

```
prefetch → fasterq-dump → STAR (all on local EBS, no S3 for FASTQ)
```

**Pros**: Eliminates ~20 GB S3 upload + download per sample; faster end-to-end per sample.
**Cons**: The large (expensive) instance sits idle during download; less granular retry capability.

**Recommendation**: Start with the separated architecture for cleaner error handling and observability. Optimize to combined jobs later if S3 transfer becomes a bottleneck.

#### 10.2 AWS Batch Array Jobs

For each tissue type, submit an AWS Batch array job of size 400 (one child job per sample). This simplifies orchestration compared to Step Functions for the per-sample level, while Step Functions still manages the tissue-level and normalization dependencies.

---

### 11. Testing Approach

#### 11.1 Phase 1: Single-Sample Smoke Test

**Goal**: Validate that each pipeline stage works end-to-end on AWS.

1. Pick one known-good SRA accession (e.g., from the original HPC run).
2. Run Stage 1 (download + convert) manually on an EC2 instance.
3. Run Stage 2 (STAR alignment) manually, verify gene count output matches HPC results.
4. Run Stage 3 (DESeq2) with count files from a few samples.
5. Compare outputs against the original SLURM pipeline results.

**Duration**: 1–2 hours.

#### 11.2 Phase 2: Single-Tissue Pilot (50 Samples)

**Goal**: Validate orchestration, concurrency, error handling, and quality filtering.

1. Select one tissue type (e.g., "liver tissues") with 50 accessions.
2. Deploy the full Step Functions workflow.
3. Run with concurrency limit of 10.
4. Verify:
   - All stages complete or fail gracefully
   - Quality filtering produces expected attrition (~50%)
   - DESeq2 normalization runs successfully on passing samples
   - Logs and metrics are captured in CloudWatch
   - S3 cleanup (FASTQ deletion) works correctly

**Expected cost**: ~$15. **Duration**: ~4 hours.

#### 11.3 Phase 3: Multi-Tissue Scale Test (3 Tissues, 100 Samples Each)

**Goal**: Validate at moderate scale, test Spot interruption handling.

1. Select 3 tissue types with 100 accessions each.
2. Run with concurrency limit of 50.
3. Verify:
   - Batch scheduling handles concurrent jobs correctly
   - Spot interruptions are handled (jobs retried on new instances)
   - Cost tracking aligns with estimates
   - No resource leaks (orphaned EBS volumes, dangling S3 objects)

**Expected cost**: ~$100. **Duration**: ~6 hours.

#### 11.4 Phase 4: Full Production Run (20 Tissues, ~7,250 Samples)

1. Run with full concurrency (100–200 concurrent alignment jobs).
2. Monitor via CloudWatch dashboard.
3. Expected wall-clock time: ~36–72 hours (depending on concurrency and Spot availability).

#### 11.5 Validation Criteria

- Gene count files are non-empty and have expected row count (~60,000 genes for GRCh38)
- Mapping rates for passing samples are all ≥ 50%
- Each tissue's normalized matrix has 100–200 columns (samples)
- Normalized count values are within biologically reasonable ranges
- Results for overlapping samples match the original HPC pipeline output (within floating-point tolerance for normalization)

---

### 12. Monitoring and Observability

#### 12.1 CloudWatch Dashboard

Create a dashboard with:
- **Active jobs by stage** (download, alignment, normalization)
- **Completed vs. failed samples** per tissue
- **Spot interruption count**
- **Average job duration** per stage
- **S3 storage usage** over time
- **Cost accumulator** (via Cost Explorer API)

#### 12.2 Tracking Database (DynamoDB)

A DynamoDB table tracks each sample's status:

| Partition Key | Sort Key | Attributes |
|---|---|---|
| tissue | accession | status (PENDING/DOWNLOADING/ALIGNING/COMPLETE/FAILED), mapping_rate, download_time, alignment_time, error_message, retry_count |

Step Functions updates this table at each state transition. The DESeq2 job queries it to determine which samples passed quality filtering.

#### 12.3 Alerts

- **SNS Topic**: `atlas-pipeline-alerts`
- Triggers: >10% failure rate in any tissue, Spot capacity warnings, DESeq2 failures, budget threshold exceeded

---

### 13. Security and IAM

#### 13.1 IAM Roles

| Role | Attached To | Permissions |
|---|---|---|
| `atlas-batch-execution-role` | AWS Batch jobs | S3 read/write to `atlas-pipeline` bucket, ECR pull, CloudWatch Logs write, DynamoDB read/write |
| `atlas-stepfunctions-role` | Step Functions | Batch SubmitJob, DynamoDB read/write, SNS publish |

#### 13.2 Network

- VPC with private subnets for Batch instances
- NAT Gateway for outbound internet access (SRA downloads)
- VPC Endpoint for S3 (free, avoids NAT Gateway charges for S3 traffic)
- Security groups: outbound HTTPS only

---

### 14. Deployment and Infrastructure as Code

Use **AWS CDK** (TypeScript or Python) to define all infrastructure:
- Batch compute environments, job queues, job definitions
- Step Functions state machine
- S3 bucket with lifecycle policies
- ECR repositories
- DynamoDB table
- IAM roles and policies
- VPC and networking
- CloudWatch dashboard and alarms
- SNS topics

This ensures reproducibility and enables easy teardown after the pipeline completes.

---

### 15. Summary of Key Decisions

| Decision | Choice | Rationale |
|---|---|---|
| Orchestrator | AWS Step Functions + AWS Batch | Managed, scalable, handles dependencies natively |
| Compute | EC2 Spot (r6i family) | 60-70% cost savings; STAR needs high memory |
| Index distribution | S3 download per job | Simple, fast (1 min in-region), no extra infrastructure |
| STAR output mode | `--quantMode GeneCounts --outSAMtype None` | Only gene counts needed; no BAM saves storage and time |
| Quality threshold | 50% uniquely mapped reads | Standard threshold; filters non-human and low-quality samples |
| Intermediate storage | S3 with lifecycle policies | Durable, scalable, auto-cleanup |
| FASTQ transfer | Via S3 between stages | Clean separation; easier retry; moderate overhead |
| Region | us-east-1 | Colocated with NCBI SRA data |
