# Plan

## AWS-based RNA-seq Pipeline for Building a Human Transcriptomics Atlas — Performance Analysis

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
   │ c6i.xlarge│     │ r6i.4xlarge│          │ r6i.2xlarge│
   │ 4 vCPU   │     │ 16 vCPU  │            │ 8 vCPU   │
   │ 8 GB RAM │     │ 128 GB RAM│           │ 64 GB RAM│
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

A Step Functions state machine drives the entire pipeline:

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
- **Alignment queue**: max 3,200 vCPUs (up to 200 concurrent STAR jobs × 16 vCPU each)
- **Normalization queue**: max 160 vCPUs (20 concurrent DESeq2 jobs × 8 vCPU each)

These limits prevent runaway costs while maintaining high throughput. The alignment queue is the critical path and should be scaled first.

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

All compute environments use **EC2 Spot instances** (with on-demand fallback) for cost savings of ~60–70%.

| Compute Env | Instance Types | vCPUs | Memory | Storage | Purpose |
|---|---|---|---|---|---|
| `download-env` | c6i.xlarge | 4 | 8 GB | 500 GB gp3 EBS | SRA download + FASTQ conversion |
| `alignment-env` | r6i.4xlarge | 16 | 128 GB | 500 GB gp3 EBS | STAR alignment (needs ~32 GB RAM for index + working memory) |
| `normalize-env` | r6i.2xlarge | 8 | 64 GB | 100 GB gp3 EBS | DESeq2 normalization |

**Why r6i.4xlarge for STAR**: The STAR genome index for GRCh38 requires ~32 GB of RAM to load. With `--quantMode GeneCounts --outSAMtype None` (no BAM output), the alignment working memory is modest. The r6i.4xlarge provides 128 GB — comfortable headroom. STAR scales well to 12–16 threads for typical paired-end samples; additional threads beyond that show diminishing returns for single-sample alignment.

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

Run once before the pipeline starts, using a single r6i.4xlarge instance:

```bash
STAR --runThreadN 16 \
     --runMode genomeGenerate \
     --genomeDir /star-index \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.110.gtf \
     --limitGenomeGenerateRAM 120000000000
```

This produces an index of approximately 30 GB. Upload the completed index to `s3://atlas-pipeline/star-index/`. Estimated time: ~2 hours on 16 threads.

**Sample Manifest Generation**

Query the NCBI SRA metadata (via Entrez or the SRA Run Selector) to build a manifest of accessions per tissue type. The manifest is a JSON file:

```json
{
  "tissues": [
    {
      "name": "adipose tissue",
      "accessions": ["SRR1234567", "SRR1234568", "..."]
    }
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

**Resource requirements**: 4 vCPUs, 8 GB RAM, 500 GB local EBS (largest SRA files decompress to ~100 GB+ as FASTQ).

**Expected runtime**: 10–60 minutes per sample depending on file size and network throughput.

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

**Resource requirements**: 16 vCPUs, 64 GB RAM (STAR index ~32 GB + working memory), 500 GB local EBS.

**Expected runtime**: 15–45 minutes per sample (index loading ~5 min, alignment ~10–40 min).

#### 4.4 Stage 3: DESeq2 Normalization (Per Tissue)

Triggered once all samples in a tissue have completed alignment. Runs in the `deseq2` container:

```r
library(DESeq2)
library(readr)
library(dplyr)

args <- commandArgs(trailingOnly = TRUE)
tissue <- args[1]
counts_dir <- args[2]
output_file <- args[3]

# List all ReadsPerGene.out.tab files
count_files <- list.files(counts_dir, pattern = "ReadsPerGene.out.tab",
                          recursive = TRUE, full.names = TRUE)

# Read and merge count matrices (STAR column 2 = unstranded counts)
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

col_data <- data.frame(
  sample = colnames(count_matrix),
  tissue = rep(tissue, ncol(count_matrix)),
  row.names = colnames(count_matrix)
)

# Size factor normalization only (no differential expression)
dds <- DESeqDataSetFromMatrix(countData = count_matrix,
                               colData = col_data,
                               design = ~ 1)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

write.table(normalized_counts, file = output_file,
            sep = "\t", quote = FALSE, col.names = NA)
```

Wrapper bash script:

```bash
#!/bin/bash
set -euo pipefail

TISSUE=$1
WORKDIR=/scratch/deseq2/${TISSUE}
mkdir -p ${WORKDIR}/counts ${WORKDIR}/output

aws s3 sync s3://atlas-pipeline/counts/${TISSUE}/ ${WORKDIR}/counts/
aws s3 sync s3://atlas-pipeline/logs/${TISSUE}/ ${WORKDIR}/logs/

for rate_file in ${WORKDIR}/logs/*/mapping_rate.csv; do
  ACCESSION=$(basename $(dirname ${rate_file}))
  RATE=$(cut -d',' -f2 ${rate_file})
  if (( $(echo "${RATE} < 50.0" | bc -l) )); then
    echo "Excluding ${ACCESSION} (mapping rate: ${RATE}%)"
    rm -rf ${WORKDIR}/counts/${ACCESSION}
  fi
done

Rscript deseq2_normalize.R "${TISSUE}" "${WORKDIR}/counts" \
  "${WORKDIR}/output/${TISSUE}_normalized_counts.tsv"

aws s3 cp ${WORKDIR}/output/${TISSUE}_normalized_counts.tsv \
  s3://atlas-pipeline/normalized/${TISSUE}/${TISSUE}_normalized_counts.tsv

rm -rf ${WORKDIR}
```

**Resource requirements**: 8 vCPUs, 64 GB RAM, 100 GB gp3 EBS.

**Expected runtime**: 10–30 minutes per tissue type.

---

### 5. STAR Genome Index Distribution Strategy

The STAR genome index (~30 GB) must be available to every alignment job. Three approaches, in order of preference:

#### Recommended: Custom AMI with Pre-baked Index

- Create a custom AMI with the STAR index already on disk at `/star-index/`.
- Configure the AWS Batch compute environment to use this AMI.
- Eliminates download latency entirely (~5 min per job × 7,250 jobs = ~600 wasted instance-hours if downloading from S3 each time).
- Requires AMI updates when the index changes — acceptable since the index is built once.

#### Alternative: S3 Download per Instance with EBS Caching

- Store the index in `s3://atlas-pipeline/star-index/`.
- Each alignment job downloads the index to local EBS at startup via `aws s3 sync`.
- With S3 transfer speeds of ~5 Gbps within us-east-1, the 30 GB index downloads in ~1 minute.
- Simpler to set up, but multiplied across thousands of jobs, the overhead adds up.

#### Alternative: Amazon FSx for Lustre

- Create an FSx for Lustre filesystem backed by the S3 bucket containing the index.
- Mount the filesystem on all Batch instances.
- Provides shared, high-performance access (~hundreds of GB/s aggregate throughput).
- Higher cost (~$0.145/GB-month) but eliminates per-job download overhead.
- Best suited if pipeline runs frequently or continuously.

**Recommendation for performance**: Use the custom AMI approach. The index is built once and baked into the AMI, eliminating all download latency. For a one-time run of 7,250 jobs, this saves ~600 instance-hours of idle time (30 GB download at practical ~100 MB/s = ~5 min per job) and avoids 7,250 × 30 GB = ~218 TB of redundant S3 GET traffic.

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

#### 6.4 Spot Instance Interruptions

AWS Batch jobs on Spot instances may be interrupted with 2-minute warning:

| Strategy | Detail |
|---|---|
| Retry policy | AWS Batch jobs configured with `attempts: 3`; Spot interruptions trigger automatic retry on a new instance |
| Allocation strategy | Use `SPOT_CAPACITY_OPTIMIZED` to select instances from deepest capacity pools, reducing interruption rate |
| Instance diversity | Allow multiple instance types (r6i.4xlarge, r6i.2xlarge, r5.4xlarge, r5a.4xlarge) in alignment compute environment to increase Spot availability |
| On-demand fallback | Configure a mixed compute environment with on-demand allocation percentage of 20% as baseline |

#### 6.5 Retry and Dead Letter Strategy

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

#### 8.1 Pre-alignment Filtering (Manifest Stage)

During manifest generation, apply metadata-based filters via SRA queries:
- Organism: Homo sapiens (taxon 9606)
- Platform: Illumina
- Layout: PAIRED
- Source: TRANSCRIPTOMIC
- File size: 200 MB – 30 GB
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
```

---

### 9. Cost Estimation

#### 9.1 Compute Costs

All costs based on us-east-1 Spot pricing (approx. 60–70% discount vs. on-demand):

| Stage | Instance | Spot $/hr | Jobs | Avg Runtime | Total Hours | Cost |
|---|---|---|---|---|---|---|
| Download + Convert | c6i.xlarge | ~$0.04 | 7,250 | 0.5 hr | 3,625 | $145 |
| STAR Alignment | r6i.4xlarge | ~$0.24 | 7,250 | 0.5 hr | 3,625 | $870 |
| DESeq2 Normalization | r6i.2xlarge | ~$0.12 | 20 | 0.3 hr | 6 | $1 |
| Index Build (one-time) | r6i.4xlarge | ~$0.24 | 1 | 2 hr | 2 | $1 |
| **Total Compute** | | | | | **~7,258 hrs** | **~$1,017** |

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
| AWS Step Functions (state transitions) | ~$15 |
| ECR image storage | < $5 |
| DynamoDB (tracking table) | < $5 |
| CloudWatch Logs | ~$20 |
| Custom AMI (EBS snapshot, ~30 GB) | ~$2 |
| **Total Other** | **~$47** |

#### 9.4 Total Estimated Cost

| Category | Cost |
|---|---|
| Compute (Spot) | ~$1,017 |
| Storage | ~$190 |
| Other services | ~$47 |
| **Grand Total** | **~$1,254** |

**With on-demand instances**: ~$3,300 (2.5–3× higher). Spot is strongly recommended.

---

### 10. Performance Analysis — Time Behavior

#### 10.1 Per-Stage Timing Breakdown

| Stage | Per-Job Time | Components | Parallelism |
|---|---|---|---|
| Download + Convert | 10–60 min (avg 30 min) | prefetch: 5–40 min, fasterq-dump: 5–15 min, S3 upload: 1–5 min | Up to 50 concurrent |
| STAR Alignment | 15–45 min (avg 30 min) | Index load: 0 min (AMI), S3 FASTQ download: 1–3 min, STAR: 10–40 min, S3 upload: <1 min | Up to 200 concurrent |
| DESeq2 Normalization | 10–30 min (avg 15 min) | S3 download: <1 min, R processing: 10–25 min | 20 concurrent (one per tissue) |

#### 10.2 Critical Path Analysis

The wall-clock time is determined by the longest tissue (most samples) passing through both stages sequentially:

**Scenario: 200 concurrent alignment jobs, 50 concurrent downloads**

- **Download throughput**: 50 jobs × 2 completions/hr = 100 samples/hr
- **Alignment throughput**: 200 jobs × 2 completions/hr = 400 samples/hr
- **Bottleneck**: Download stage (100 samples/hr) feeds alignment stage (400 samples/hr capacity)

With 7,250 samples and download as bottleneck:
- Download phase: 7,250 / 100 = ~72.5 hours if purely sequential tissue-by-tissue
- But tissues run in parallel, so effective: max(per-tissue) × overlap
- Largest tissue: 400 samples / 100 per-hr download rate ≈ 4 hours for downloads
- All 20 tissues downloading simultaneously = 20 × 400 = 8,000 requests competing for 50 download slots
- Effective drain time: 8,000 / 100 = **~80 hours** for all downloads

**With 200 concurrent downloads instead of 50:**
- Download throughput: 200 × 2/hr = 400 samples/hr
- Drain time: 7,250 / 400 = **~18 hours**
- Alignment matches at 200 concurrent, so no backlog

**Recommended configuration**: Scale download concurrency to 200 (matching alignment). The c6i.xlarge download instances are cheap (~$0.04/hr Spot), so higher concurrency adds negligible cost but halves the wall-clock time.

#### 10.3 Estimated End-to-End Wall-Clock Time

| Configuration | Downloads Concurrent | Alignments Concurrent | Wall-Clock | Cost |
|---|---|---|---|---|
| Conservative | 50 | 100 | ~80 hours | ~$1,254 |
| Balanced | 200 | 200 | ~20 hours | ~$1,254 |
| Aggressive | 400 | 400 | ~10 hours | ~$1,300 |

Cost is roughly the same — higher concurrency completes faster with the same total instance-hours, just consumed in a shorter window. The marginal cost increase at aggressive concurrency comes from Spot price fluctuations under higher demand.

---

### 11. Performance Analysis — Resource Utilization

#### 11.1 Instance Right-Sizing Evaluation

**Download stage (c6i.xlarge: 4 vCPU, 8 GB RAM)**

| Resource | Expected Utilization | Assessment |
|---|---|---|
| CPU | 30–50% (fasterq-dump uses 4 threads during conversion; idle during download) | Slightly oversized but minimizing instance count |
| Memory | 10–20% (prefetch and fasterq-dump are not memory-intensive) | Oversized; c6i.large (2 vCPU, 4 GB) would suffice |
| Network | 50–90% (download-bound during prefetch) | Appropriately sized; up to 12.5 Gbps |
| Disk I/O | 60–80% (fasterq-dump is I/O-bound during conversion) | gp3 baseline 3,000 IOPS is adequate |

**Recommendation**: Consider c6i.large (2 vCPU, 4 GB) for download to reduce cost by ~50% per download job, doubling concurrency within the same vCPU budget.

**Alignment stage (r6i.4xlarge: 16 vCPU, 128 GB RAM)**

| Resource | Expected Utilization | Assessment |
|---|---|---|
| CPU | 70–85% (STAR uses 12 of 16 threads) | Well-sized |
| Memory | 30–50% (index ~32 GB + ~10–20 GB working memory out of 128 GB) | Over-provisioned by ~2×; r6i.2xlarge (64 GB) may work |
| Network | 10–20% (only FASTQ download and count upload) | Under-utilized |
| Disk I/O | 40–60% (FASTQ reads are sequential) | Adequate |

**Memory over-provisioning risk**: The r6i.4xlarge provides 128 GB, but STAR with `--outSAMtype None` typically uses 40–50 GB total (32 GB index + working memory). An r6i.2xlarge (64 GB) would be tight but feasible. **Recommendation**: Benchmark on r6i.2xlarge during testing phase; if OOM occurs on any samples, fall back to r6i.4xlarge.

**Normalization stage (r6i.2xlarge: 8 vCPU, 64 GB RAM)**

| Resource | Expected Utilization | Assessment |
|---|---|---|
| CPU | 30–50% (DESeq2 size factor estimation is partially parallelizable) | Slightly oversized |
| Memory | 20–40% (~8–16 GB for 200 samples × 60K genes matrix) | Well-provisioned with headroom |

#### 11.2 Wasted Resources — Quantified

| Source of Waste | Magnitude | Mitigation |
|---|---|---|
| Download instance idle during prefetch (network-bound, CPU idle) | ~50% CPU waste × 3,625 hrs = ~1,812 wasted vCPU-hrs | Use smaller instances (c6i.large) |
| Alignment memory over-provisioning (128 GB used ~50 GB) | ~60% memory waste × 3,625 hrs | Benchmark on r6i.2xlarge |
| Index download per job (if not using AMI) | ~5 min idle × 7,250 jobs = 604 instance-hours | Use custom AMI (eliminates this entirely) |
| FASTQ S3 round-trip (upload from download, download for alignment) | ~3–8 min per sample × 7,250 = ~360–970 hrs | Consider combined download+align on single instance |

#### 11.3 Combined Download+Alignment Architecture (Optimization)

Instead of separating Stages 1 and 2, run both on the same r6i.4xlarge instance:

```
prefetch → fasterq-dump → STAR (all on local EBS, no S3 for FASTQ)
```

**Performance impact**:
- Eliminates ~20 GB S3 upload + download per sample (saves 3–8 min per sample)
- Eliminates ~40 TB of total S3 transfer
- Reduces total wall-clock by ~10–15%

**Tradeoff**: The expensive r6i.4xlarge instance sits idle during the download phase (~10–40 min at ~$0.24/hr). At 7,250 samples × 0.5 hr idle = ~3,625 idle hours × $0.24 = ~$870 wasted on idle memory during downloads.

**Verdict**: The separated architecture is more cost-efficient unless S3 transfer is a bottleneck. Benchmark both during testing.

---

### 12. Performance Analysis — Capacity Under Expected and Peak Loads

#### 12.1 AWS Service Limits and Bottlenecks

| Service | Default Limit | Pipeline Requirement | Risk |
|---|---|---|---|
| AWS Batch max vCPUs per compute environment | 256 (default) | 3,200 for alignment | **Must request increase** to at least 4,000 vCPUs |
| EC2 Spot vCPU limit per region | Varies (often 640 for r-family) | 3,200 for r6i.4xlarge | **Must request increase** — critical blocker |
| S3 request rate (per prefix) | 5,500 GET/s, 3,500 PUT/s | ~200 concurrent uploads ≈ low | No risk |
| S3 bandwidth (single account) | Effectively unlimited within region | ~40 TB total | No risk |
| Step Functions Map state concurrency | 40 (default) → 10,000 (max) | 200–400 concurrent | Increase from default |
| Step Functions state transitions/sec | 800 (Standard) | ~20/sec at peak | No risk |
| NAT Gateway bandwidth | 100 Gbps per AZ | SRA downloads ~50 Gbps peak | Low risk; use multiple AZs if needed |
| EBS volume creation rate | ~1000/day per region (soft limit) | 200 concurrent × churn | May need increase for aggressive ramp |

#### 12.2 SRA Download Throughput Ceiling

The NCBI SRA repository is publicly hosted but is a shared resource. Individual download speeds from SRA are not guaranteed:

- **Observed typical**: 100–500 MB/s from within us-east-1
- **Worst case**: SRA may throttle high-volume downloaders to 50 MB/s
- **Risk**: 200 concurrent `prefetch` operations may trigger rate limiting

**Mitigation**:
- Start with 50 concurrent downloads, increase gradually while monitoring throughput
- Use SRA cloud-native access (vdb-config set to prefer cloud paths) to avoid NCBI FTP
- Implement per-job download rate monitoring; if throughput drops below 10 MB/s for >5 min, log a warning

#### 12.3 Spot Capacity Availability

Running 200 concurrent r6i.4xlarge (3,200 vCPUs) on Spot in us-east-1:

- **Expected interruption rate**: 5–15% for r6i family in us-east-1
- **Capacity risk**: Requesting 200 concurrent large instances may not be fully available during peak hours

**Mitigations**:
- Enable multiple instance types: r6i.4xlarge, r5.4xlarge, r5a.4xlarge, r5n.4xlarge, m6i.4xlarge (if memory-flexible after benchmarking)
- Use `SPOT_CAPACITY_OPTIMIZED` allocation strategy
- Set on-demand percentage to 20% (40 instances always available)
- Monitor Spot interruption rate; if >20%, shift to higher on-demand ratio

#### 12.4 Throughput Scaling Curve

| Concurrent Alignment Jobs | Estimated Spot Availability | Wall-Clock (alignment only) | Cost Risk |
|---|---|---|---|
| 50 | >99% | ~72 hrs | Low |
| 100 | ~98% | ~36 hrs | Low |
| 200 | ~90–95% | ~20 hrs | Medium — occasional delays from Spot shortages |
| 400 | ~70–85% | ~12 hrs | High — significant Spot price spikes and interruptions |

**Recommended operating point**: 200 concurrent alignment jobs. This balances wall-clock time (~20 hrs) with reliable Spot availability. Beyond 200, diminishing returns set in as Spot capacity becomes the limiting factor.

---

### 13. Bottleneck Identification and Missing Benchmarks

#### 13.1 Identified Bottlenecks (Ranked by Impact)

| # | Bottleneck | Impact | Severity |
|---|---|---|---|
| 1 | **EC2 Spot vCPU service limit** | Blocks scaling above default limit (~640 vCPUs for r-family); must be requested days in advance | **Critical** — pipeline cannot start at scale without this |
| 2 | **SRA download throughput** | Shared public resource with no SLA; 200 concurrent downloads may be throttled | **High** — could 3× the download stage duration |
| 3 | **STAR index distribution** | Without custom AMI, 30 GB download per job adds ~5 min × 7,250 jobs = 604 wasted instance-hours | **Medium** — solved by AMI bake or FSx |
| 4 | **FASTQ S3 round-trip** | Uploading and re-downloading ~20 GB FASTQ per sample adds ~5 min overhead and ~40 TB S3 I/O | **Medium** — solved by combined architecture |
| 5 | **Spot interruption on long-running samples** | Large samples (30 GB SRA) may take >1 hr for alignment; Spot interruption loses all progress | **Medium** — retry policy handles but wastes compute |
| 6 | **EBS volume provisioning latency** | Creating 200+ EBS volumes simultaneously may incur API throttling or provisioning delays | **Low** — use launch template with pre-configured volumes |

#### 13.2 Missing Benchmarks (Must Measure During Testing)

| Benchmark | Why It Matters | How to Measure |
|---|---|---|
| **STAR memory on r6i.2xlarge (64 GB)** | Could halve alignment cost if 64 GB is sufficient | Run 10 diverse samples (small, medium, large) on r6i.2xlarge; monitor peak RSS |
| **fasterq-dump throughput on c6i.large** | Could use smaller download instance if 2 vCPU is sufficient | Time fasterq-dump on c6i.large vs c6i.xlarge for 5 samples of varying size |
| **SRA prefetch rate at 200 concurrency** | Need to establish whether NCBI throttles high-concurrency downloaders | Gradually ramp from 10 to 200 concurrent downloads; plot throughput per job vs concurrency |
| **STAR alignment time distribution** | The 15–45 min range is estimated; need P50/P95/P99 for scheduling | Align 100 diverse samples; histogram the runtimes |
| **Spot interruption rate for r6i.4xlarge** | Determines on-demand fallback percentage | Monitor over 24-hour test run; use Spot placement score API |
| **Combined vs separated architecture wall-clock** | Determines if eliminating FASTQ S3 round-trip is worth the idle memory cost | Run 50 samples each way; compare end-to-end time and cost |
| **DESeq2 memory at 200 samples** | 200 samples × 60K genes may exceed 16 GB; confirms r6i.2xlarge sizing | Run DESeq2 with synthetic 200-sample count matrix; monitor peak memory |
| **EBS gp3 IOPS adequacy for fasterq-dump** | fasterq-dump does random I/O during join phase; may need provisioned IOPS | Monitor IOPS utilization during fasterq-dump on gp3 baseline (3,000 IOPS) |

#### 13.3 Scalability Ceilings

| Ceiling | Limit | Effect |
|---|---|---|
| **Step Functions Map state** | 10,000 concurrent iterations (hard limit) | Not a problem for 7,250 samples but limits future scaling |
| **S3 prefix throughput** | 5,500 GET/s per prefix | Not a problem with per-accession prefixes distributing load |
| **Single-AZ Spot capacity** | Finite pool per instance type per AZ | Use multi-AZ compute environment to access larger pool |
| **AWS Batch job scheduling latency** | Batch queues may take 30–120s to place jobs on new instances | At 200 concurrent, scheduling overhead is amortized; at 1000+, queue depth causes delays |
| **NAT Gateway single-flow throughput** | ~10 Gbps per flow | SRA downloads are single-flow per job; 200 concurrent flows aggregate to ~200 Gbps theoretical (exceeds NAT capacity); **use VPC endpoint for S3 and ensure SRA access doesn't bottleneck on NAT** |

---

### 14. Testing Approach

#### 14.1 Phase 1: Single-Sample Smoke Test

**Goal**: Validate that each pipeline stage works end-to-end on AWS.

1. Pick one known-good SRA accession.
2. Run Stage 1 (download + convert) manually on an EC2 instance.
3. Run Stage 2 (STAR alignment) manually, verify gene count output matches HPC results.
4. Run Stage 3 (DESeq2) with count files from a few samples.
5. **Performance baseline**: Record timing for each stage, peak memory, disk usage.

**Duration**: 1–2 hours. **Cost**: ~$1.

#### 14.2 Phase 2: Instance Right-Sizing (10 Samples)

**Goal**: Establish the minimum viable instance types.

1. Run 10 diverse samples (spanning 200 MB to 30 GB SRA files).
2. Test STAR on r6i.2xlarge (64 GB) and r6i.4xlarge (128 GB) — monitor peak RSS.
3. Test download on c6i.large (2 vCPU) vs c6i.xlarge (4 vCPU).
4. Record P50/P95 timing per stage.

**Duration**: ~4 hours. **Cost**: ~$10.

#### 14.3 Phase 3: Single-Tissue Pilot (50 Samples)

**Goal**: Validate orchestration, concurrency, error handling, and quality filtering.

1. Select one tissue type with 50 accessions.
2. Deploy the full Step Functions workflow with concurrency limit of 10.
3. Verify: all stages complete or fail gracefully, quality filtering works, logs captured, S3 cleanup works.
4. **Measure SRA download throughput** at 10 concurrent.

**Duration**: ~4 hours. **Cost**: ~$15.

#### 14.4 Phase 4: Concurrency Ramp Test (3 Tissues, 100 Samples Each)

**Goal**: Validate at moderate scale, test Spot behavior, measure SRA throttling.

1. Select 3 tissue types with 100 accessions each.
2. Ramp concurrency from 10 → 50 → 100 → 200 over the run.
3. Measure:
   - Per-job download throughput vs concurrency (looking for SRA throttling inflection point)
   - Spot interruption rate
   - EBS provisioning latency
   - End-to-end per-sample time at each concurrency level
4. Cost tracking alignment with estimates.

**Duration**: ~6 hours. **Cost**: ~$100.

#### 14.5 Phase 5: Full Production Run (20 Tissues, ~7,250 Samples)

1. Run with optimal concurrency (determined from Phase 4).
2. Monitor via CloudWatch dashboard.
3. Expected wall-clock time: ~20–36 hours (depending on concurrency and Spot availability).

#### 14.6 Validation Criteria

- Gene count files are non-empty and have expected row count (~60,000 genes for GRCh38)
- Mapping rates for passing samples are all ≥ 50%
- Each tissue's normalized matrix has 100–200 columns (samples)
- Normalized count values are within biologically reasonable ranges
- Results for overlapping samples match the original HPC pipeline output (within floating-point tolerance)

---

### 15. Monitoring and Observability

#### 15.1 CloudWatch Dashboard

Create a dashboard with:
- **Active jobs by stage** (download, alignment, normalization)
- **Completed vs. failed samples** per tissue
- **Spot interruption count**
- **Average job duration** per stage (with P50/P95 overlay)
- **S3 storage usage** over time
- **Cost accumulator** (via Cost Explorer API)
- **SRA download throughput** (avg MB/s per download job)

#### 15.2 Tracking Database (DynamoDB)

A DynamoDB table tracks each sample's status:

| Partition Key | Sort Key | Attributes |
|---|---|---|
| tissue | accession | status, mapping_rate, download_time, alignment_time, error_message, retry_count, instance_type, spot_interrupted |

Step Functions updates this table at each state transition. The DESeq2 job queries it to determine which samples passed quality filtering.

#### 15.3 Performance-Specific Alerts

- **SRA throttling**: Avg download throughput drops below 20 MB/s for >10 min → reduce download concurrency
- **Spot interruption spike**: >20% interruption rate in 1-hour window → increase on-demand percentage
- **Job queue depth growing**: >500 pending alignment jobs for >30 min → check if Spot capacity is exhausted
- **Budget threshold**: 80% of estimated budget consumed → alert for review

---

### 16. Infrastructure as Code

Use **AWS CDK** (TypeScript or Python) to define all infrastructure:
- Batch compute environments, job queues, job definitions
- Step Functions state machine
- S3 bucket with lifecycle policies
- ECR repositories
- DynamoDB table
- IAM roles and policies
- VPC with private subnets, NAT Gateway, S3 VPC endpoint
- CloudWatch dashboard and alarms
- SNS topics
- Custom AMI build pipeline (Packer or EC2 Image Builder)

---

### 17. Summary of Key Decisions

| Decision | Choice | Performance Rationale |
|---|---|---|
| Orchestrator | AWS Step Functions + AWS Batch | Managed, scalable, handles dependencies natively |
| Compute (alignment) | EC2 Spot r6i.4xlarge (benchmark r6i.2xlarge) | Right-sized for STAR memory; Spot saves 60–70% |
| Compute (download) | EC2 Spot c6i.xlarge (benchmark c6i.large) | CPU/memory-light task; cheaper than r-family |
| Index distribution | Custom AMI with pre-baked index | Eliminates ~604 instance-hours of download overhead |
| STAR output mode | `--quantMode GeneCounts --outSAMtype None` | Only gene counts needed; no BAM saves storage and time |
| Quality threshold | 50% uniquely mapped reads | Standard threshold; filters non-human and low-quality |
| Intermediate storage | S3 with lifecycle policies | Durable, scalable, auto-cleanup |
| Architecture | Separated download + alignment (benchmark combined) | Cleaner retry; measure combined to verify |
| Concurrency target | 200 alignment jobs concurrent | Sweet spot: ~20 hr wall-clock, reliable Spot availability |
| Region | us-east-1 | Colocated with NCBI SRA data — zero egress cost |
| Spot strategy | SPOT_CAPACITY_OPTIMIZED with multi-type pool | Minimizes interruptions from capacity-deepest pools |
