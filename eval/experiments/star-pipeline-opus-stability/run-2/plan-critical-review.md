# Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas — Implementation Plan with Critical Review

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Critical Review of Existing Scripts](#2-critical-review-of-existing-scripts)
3. [Architecture Overview](#3-architecture-overview)
4. [Pipeline Orchestration](#4-pipeline-orchestration)
5. [Resource Management](#5-resource-management)
6. [Data Flow and Storage](#6-data-flow-and-storage)
7. [STAR Index Distribution](#7-star-index-distribution)
8. [Per-Stage Implementation Details](#8-per-stage-implementation-details)
9. [Quality Filtering](#9-quality-filtering)
10. [Error Handling](#10-error-handling)
11. [Cost Estimation](#11-cost-estimation)
12. [Testing Approach](#12-testing-approach)
13. [Devil's Advocate: Risks and Weaknesses](#13-devils-advocate-risks-and-weaknesses)
14. [Implementation Timeline](#14-implementation-timeline)

---

## 1. Executive Summary

This plan describes a scalable AWS pipeline to uniformly process ~7,250 RNA-seq samples from 20 human tissue types into normalized gene expression matrices (a Transcriptomics Atlas). The pipeline uses AWS Batch with Spot Instances for per-sample parallelism, S3 for durable storage, and Docker containers for reproducibility. The estimated compute cost is **$550–$900** using Spot pricing, with total project cost (including storage, data transfer, and testing) of approximately **$1,200–$1,800**.

The pipeline has three stages: (1) SRA download and FASTQ conversion, (2) STAR alignment with gene counting, and (3) DESeq2 normalization per tissue. Stages 1–2 are embarrassingly parallel across samples; Stage 3 runs once per tissue type after all samples in that tissue complete.

---

## 2. Critical Review of Existing Scripts

Before migrating to AWS, the existing SLURM scripts contain **several serious errors** that must be corrected:

### 2.1 STAR Alignment Script (`star/star.slurm`) — Wrong Mode

The script invokes STAR with `--soloType CB_UMI_Simple --soloCBwhitelist None`, which is **single-cell RNA-seq mode**. This is fundamentally wrong for bulk RNA-seq data. Bulk RNA-seq alignment should use:

```bash
STAR --runThreadN 8 \
     --genomeDir "$INDEX" \
     --readFilesIn sample_R1.fastq sample_R2.fastq \
     --quantMode GeneCounts \
     --outSAMtype BAM SortedByCoordinate \
     --outFileNamePrefix STAR_${SAMPLE_ID}_
```

The `--quantMode GeneCounts` flag is **missing** from the existing script, yet the pipeline design requires STAR to produce per-gene read counts. Without it, STAR produces only BAM files — making the entire downstream normalization impossible with the described approach.

**Challenge**: Was the original pipeline actually processing single-cell data masquerading as bulk? If so, the entire tissue sampling strategy needs rethinking.

### 2.2 STAR Index Generation (`star/star_index.slurm`) — Missing GTF Annotations

The index generation command lacks `--sjdbGTFfile`, meaning the genome index has **no gene annotation**. Without annotations baked into the index, STAR cannot produce meaningful gene-level counts via `--quantMode GeneCounts`. The correct command is:

```bash
STAR --runMode genomeGenerate \
     --runThreadN 8 \
     --genomeDir "$INDEX" \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.110.gtf \
     --sjdbOverhang 100
```

The `--sjdbOverhang` should ideally be set to (read length - 1), but 100 is a robust default for varying read lengths across SRA samples.

### 2.3 SRA Download (`sra/sra.slurm`) — Outdated Tool

The script uses `fastq-dump --split-files`, which is **single-threaded and deprecated** in favor of `fasterq-dump`. For 7,250 samples, this would dramatically increase download wall time.

### 2.4 DESeq2 Script — Uses Salmon, Not STAR Counts

The R script (`DESeq2/salmon_deseq_tximport_export_atlas.R`) uses `tximport` to import **Salmon** quantification files (`quant.sf`), not STAR `ReadsPerGene.out.tab` files. If the pipeline uses STAR for counting, the DESeq2 import logic must change to use `DESeqDataSetFromMatrix()` with STAR's count matrix. Additionally, the script has a broken line (`dds = estimate` / `SizeFactors(dds)` split across two lines, though the correct call follows on line 39).

### 2.5 Memory Allocation — Wildly Inconsistent

- SRA download: 80 GB RAM allocation — **excessive** for a download/conversion step (4–8 GB is sufficient).
- STAR alignment: 180 GB — **far more than needed**. Human genome STAR alignment requires ~32–38 GB for the index plus working memory; 64 GB is sufficient.

**Summary of corrections needed**: The AWS pipeline must use corrected tool invocations. Do NOT blindly translate the existing SLURM scripts.

---

## 3. Architecture Overview

### 3.1 Selected Architecture: AWS Batch + Step Functions + S3

```
┌─────────────────────────────────────────────────────────────┐
│                    AWS Step Functions                        │
│         (orchestrate per-tissue and per-sample flow)        │
└──────────┬──────────────────┬───────────────┬───────────────┘
           │                  │               │
    ┌──────▼──────┐   ┌──────▼──────┐  ┌─────▼──────┐
    │  Stage 1    │   │  Stage 2    │  │  Stage 3   │
    │  AWS Batch  │   │  AWS Batch  │  │  AWS Batch │
    │  Download   │   │  STAR       │  │  DESeq2    │
    │  + FASTQ    │   │  Alignment  │  │  Normalize │
    └──────┬──────┘   └──────┬──────┘  └─────┬──────┘
           │                  │               │
    ┌──────▼──────────────────▼───────────────▼───────────────┐
    │                     Amazon S3                            │
    │   s3://atlas-pipeline/{sra,fastq,star_out,normalized}/  │
    └─────────────────────────────────────────────────────────┘
```

### 3.2 Why AWS Batch (Not ECS/EKS/Lambda/Step Functions Alone)?

| Alternative | Why Not |
|---|---|
| **AWS Lambda** | 15-minute timeout, 10 GB memory limit — STAR needs 38+ GB RAM and 15–45 min per sample |
| **ECS Fargate** | Max 120 GB memory (sufficient) but no Spot pricing model as flexible as EC2 Spot; also limited to 200 GB ephemeral storage |
| **EKS (Kubernetes)** | Viable but substantially more operational complexity; no clear advantage for a batch workload |
| **AWS ParallelCluster** | Closest to existing SLURM approach; viable but less cloud-native than Batch |
| **Nextflow + AWS Batch** | **Strong alternative** — Nextflow is the de facto standard for bioinformatics pipelines and has native AWS Batch integration. This is arguably the better choice for teams with bioinformatics expertise (see Section 13 for critical discussion) |

**Decision**: Use **AWS Batch** for compute with **Step Functions** for orchestration. However, strongly consider **Nextflow on AWS Batch** as an alternative if the team has Nextflow experience (see Section 13.2).

### 3.3 Region

Deploy in **us-east-1** — same region as NCBI SRA data on S3. This eliminates data transfer costs for SRA downloads and minimizes latency.

---

## 4. Pipeline Orchestration

### 4.1 Job Dependencies

```
For each tissue (20 tissues):
  For each sample (up to 400 samples):
    Stage 1: Download + FASTQ conversion  →  Stage 2: STAR alignment + gene counting
  Stage 3: DESeq2 normalization (runs after ALL samples in this tissue pass QC)
```

Stages 1 and 2 for a given sample can be combined into a single Batch job (download → align → upload counts → cleanup) or kept separate. Combining them into a **single job per sample** is preferred because:
- Avoids writing large intermediate FASTQ files to S3 (FASTQ files are 3–10x larger than compressed SRA)
- Simpler error handling: one job succeeds or fails atomically
- Reduces S3 PUT/GET operations and costs

**Counter-argument for splitting**: If downloads fail frequently but alignment rarely does, splitting allows retrying only the failed stage. However, SRA download from within us-east-1 should be highly reliable, making the combined approach acceptable.

### 4.2 Step Functions Workflow

```json
{
  "StartAt": "ProcessAllTissues",
  "States": {
    "ProcessAllTissues": {
      "Type": "Map",
      "ItemsPath": "$.tissues",
      "MaxConcurrency": 5,
      "Iterator": {
        "StartAt": "ProcessSamplesForTissue",
        "States": {
          "ProcessSamplesForTissue": {
            "Type": "Map",
            "ItemsPath": "$.samples",
            "MaxConcurrency": 50,
            "Iterator": {
              "StartAt": "DownloadAndAlign",
              "States": {
                "DownloadAndAlign": {
                  "Type": "Task",
                  "Resource": "arn:aws:states:::batch:submitJob.sync",
                  "End": true
                }
              }
            },
            "Next": "FilterAndNormalize"
          },
          "FilterAndNormalize": {
            "Type": "Task",
            "Resource": "arn:aws:states:::batch:submitJob.sync",
            "End": true
          }
        }
      },
      "End": true
    }
  }
}
```

**Concurrency control**: Limit to ~50 concurrent Batch jobs per tissue (up to ~250 total) to avoid overwhelming Spot capacity and NCBI download throttling.

### 4.3 Sample Manifest

Maintain a DynamoDB table (or a simple JSON/TSV manifest on S3) tracking:
- `sample_id` (SRR accession)
- `tissue_type`
- `status`: `pending | downloading | aligning | completed | failed | filtered`
- `mapping_rate`: populated after STAR alignment
- `error_message`: populated on failure
- `retry_count`

---

## 5. Resource Management

### 5.1 Instance Sizing

| Stage | vCPUs | RAM | Instance Type | Justification |
|---|---|---|---|---|
| Stage 1+2 (combined) | 8 | 64 GB | `r6i.2xlarge` | STAR index (~32 GB) + working memory (~10 GB) + OS + fasterq-dump. 8 threads for STAR alignment is the sweet spot. |
| Stage 3 (DESeq2) | 4 | 32 GB | `r6i.xlarge` | DESeq2 normalization of 100–200 samples is memory-moderate; 32 GB is ample |
| Index generation (one-time) | 16 | 64 GB | `r6i.4xlarge` | One-time job; faster with more threads |

**Challenge**: The existing SLURM scripts allocate 180 GB for STAR. Is 64 GB actually enough?

- STAR's genome index for GRCh38 **with full toplevel (including scaffolds)** is larger than for primary assembly only. The `toplevel.fa` includes ~3.1 GB of sequence plus unlocalized scaffolds. The resulting index is ~28–32 GB.
- During alignment, STAR needs the index in memory plus working buffers. With 8 threads, peak usage is typically 35–42 GB.
- **64 GB provides ~50% headroom**, which should be safe. But test this — if alignment OOMs, fall back to `r6i.4xlarge` (128 GB) at 2x cost.
- Alternative: use `Homo_sapiens.GRCh38.dna.primary_assembly.fa` (excludes unlocalized scaffolds) for a smaller index (~26 GB). This is standard practice and **recommended** unless unlocalized scaffold mapping is specifically needed.

### 5.2 Spot Instance Strategy

- Use **Spot Instances** for all compute jobs (Stages 1–3).
- Configure AWS Batch compute environment with **allocation strategy: SPOT_CAPACITY_OPTIMIZED** to minimize interruptions.
- Set a **Spot price cap at 60% of On-Demand** to balance savings vs. availability.
- Configure multiple instance types in the Batch compute environment: `r6i.2xlarge, r6a.2xlarge, r5.2xlarge, r5a.2xlarge, r5n.2xlarge` — broader selection increases Spot availability.
- Enable **Batch retry strategy** (max 3 retries) to handle Spot interruptions transparently.

**Risk**: During high-demand periods, Spot availability for memory-optimized instances may be limited. Mitigation: include general-purpose instances like `m6i.4xlarge` (64 GB RAM, 16 vCPUs) as fallback — they cost more per GB of RAM but are more available.

### 5.3 Storage Provisioning

| Storage | Type | Size | Cost/month |
|---|---|---|---|
| S3 bucket (primary) | S3 Standard | ~20 TB peak | ~$460 |
| EBS per worker (ephemeral) | gp3 | 500 GB | $0.08/GB = ~$40 per volume, but transient |
| STAR index (shared) | S3 + EBS or FSx | ~30 GB | Negligible |

Workers need **local scratch space** on EBS for:
- Downloaded SRA file: up to 30 GB
- Extracted FASTQ files: up to 150 GB (for largest samples, paired-end FASTQ can be 5x the SRA size)
- STAR output BAM: up to 50 GB (though we only keep the counts file)
- Total peak per worker: **up to 230 GB for the largest samples**

Provision **300 GB gp3 EBS** per worker instance. For the median sample (~2.3 GB SRA), actual usage will be ~50–80 GB.

**Challenge**: The largest SRA files (30 GB compressed) will expand to ~150 GB+ FASTQ. A 300 GB disk may be tight. Add a pre-flight check: estimate FASTQ size from SRA metadata (spot count × read length × 2 for paired-end) and provision larger EBS for outliers, or simply use 500 GB to be safe (adds ~$0.03/sample at $0.08/GB-month prorated to hours of use).

---

## 6. Data Flow and Storage

### 6.1 Per-Sample Data Flow (Stages 1+2 Combined Job)

```
1. Job starts on Batch worker (r6i.2xlarge, 300 GB EBS)
2. Copy STAR index from S3 to local EBS (or use pre-loaded AMI — see Section 7)
3. Load STAR index into shared memory (--genomeLoad LoadAndKeep)
4. Download SRA file: prefetch SRR... → /scratch/sra/
5. Convert to FASTQ: fasterq-dump --split-files --threads 4 → /scratch/fastq/
6. Delete SRA file from local disk
7. Run STAR alignment: reads from /scratch/fastq/, output to /scratch/star_out/
8. Delete FASTQ files from local disk
9. Upload STAR ReadsPerGene.out.tab to s3://atlas-pipeline/counts/{tissue}/{sample}_ReadsPerGene.out.tab
10. Upload STAR Log.final.out to s3://atlas-pipeline/logs/{tissue}/{sample}_Log.final.out
11. Parse mapping rate from Log.final.out, write to manifest/DynamoDB
12. Delete all local files, job completes
```

### 6.2 Intermediate File Lifecycle

| File | Created | Deleted | Persisted to S3? |
|---|---|---|---|
| SRA file (.sra) | Step 4 | Step 6 | No |
| FASTQ files (_1.fastq, _2.fastq) | Step 5 | Step 8 | No |
| BAM file (Aligned.sortedByCoord.out.bam) | Step 7 | Step 12 | No (not needed for gene counts) |
| ReadsPerGene.out.tab | Step 7 | Step 12 | **Yes** |
| Log.final.out | Step 7 | Step 12 | **Yes** |

**Key design decision**: Do NOT persist BAM files to S3. They are large (5–50 GB each), totaling 50–200 TB for all samples. The gene count files are tiny (~200 KB each). If BAMs are ever needed, rerunning alignment is cheaper than storing 100+ TB.

**Challenge**: What if downstream analysis reveals a systematic problem (wrong GTF version, wrong STAR parameters) and all alignments need re-running? This is a real risk. Mitigation: (a) validate thoroughly on a subset first, (b) document exact parameters and container versions, (c) accept that re-running is the cost of not storing BAMs.

### 6.3 Final Output on S3

```
s3://atlas-pipeline/
├── reference/
│   ├── Homo_sapiens.GRCh38.dna.primary_assembly.fa
│   ├── Homo_sapiens.GRCh38.110.gtf
│   └── star_index/  (genome index files)
├── counts/{tissue}/{sample}_ReadsPerGene.out.tab
├── logs/{tissue}/{sample}_Log.final.out
├── normalized/{tissue}_normalized_counts.tsv
├── manifest.json  (sample metadata, statuses, QC metrics)
└── qc_report.html  (summary report)
```

---

## 7. STAR Index Distribution

The STAR genome index for GRCh38 is ~28–32 GB. Every alignment worker needs this index. Distribution strategy options:

### Option A: Pre-baked AMI (Recommended)

1. Build a custom AMI with the STAR index pre-loaded at `/data/star_index/`.
2. All Batch workers launch from this AMI.
3. **Pros**: No download time at job start; workers can begin alignment immediately.
4. **Cons**: AMI must be updated if the index changes (rare); AMI storage cost ~$0.80/month for 30 GB EBS snapshot.

### Option B: S3 Download at Job Start

1. Store the index on S3. Each worker downloads it (~30 GB) at job start.
2. From within us-east-1, this takes ~30–60 seconds at S3 throughput rates.
3. **Pros**: Simple, no custom AMI management.
4. **Cons**: 30–60 seconds overhead per job; 30 GB × 7,250 downloads = ~217 TB of S3 GET traffic (free within same region, but adds up in wall time).

### Option C: Amazon FSx for Lustre

1. Create an FSx for Lustre filesystem backed by S3, containing the index.
2. All workers mount FSx and read the index directly.
3. **Pros**: Index is loaded once into FSx cache; subsequent reads are fast; workers share one copy.
4. **Cons**: FSx has a minimum size (1.2 TB), costing ~$0.14/GB-month = ~$170/month minimum. Overkill for a 30 GB index. Also adds networking complexity.

### Recommendation

**Option A (pre-baked AMI)** for production, with **Option B (S3 download)** as the simpler alternative for testing. FSx is not justified for this use case.

**Challenge with Option A**: AWS Batch needs to use this custom AMI. This is configured via a custom Launch Template on the Batch Compute Environment. This works but requires careful AMI lifecycle management (building, testing, region-specific AMI IDs).

**Challenge with `--genomeLoad`**: STAR supports `--genomeLoad LoadAndRemove` to load the index into shared memory. If processing multiple samples sequentially on the same instance, `LoadAndKeep` avoids reloading. But with AWS Batch, each job typically gets its own container — shared memory may not persist between jobs on the same host. If Batch reuses instances (which it does by default), careful configuration of `--genomeLoad` can save significant time. However, this adds complexity and is a premature optimization. Start with `--genomeLoad NoSharedMemory` (default) for simplicity.

---

## 8. Per-Stage Implementation Details

### 8.1 Stage 1+2: Download, Convert, Align (Combined Docker Container)

**Dockerfile**:
```dockerfile
FROM ubuntu:22.04

RUN apt-get update && apt-get install -y \
    wget curl pigz \
    && rm -rf /var/lib/apt/lists/*

# SRA Toolkit
RUN wget -q https://ftp-trace.ncbi.nlm.nih.gov/sra/sdk/3.0.7/sratoolkit.3.0.7-ubuntu64.tar.gz \
    && tar xzf sratoolkit.3.0.7-ubuntu64.tar.gz \
    && mv sratoolkit.3.0.7-ubuntu64/bin/* /usr/local/bin/ \
    && rm -rf sratoolkit*

# STAR
RUN wget -q https://github.com/alexdobin/STAR/releases/download/2.7.11b/STAR_2.7.11b.zip \
    && unzip STAR_2.7.11b.zip \
    && mv STAR_2.7.11b/Linux_x86_64_static/STAR /usr/local/bin/ \
    && rm -rf STAR_2.7.11b*

# AWS CLI
RUN curl "https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip" -o "awscliv2.zip" \
    && unzip awscliv2.zip && ./aws/install && rm -rf aws awscliv2.zip

COPY process_sample.sh /usr/local/bin/
RUN chmod +x /usr/local/bin/process_sample.sh

ENTRYPOINT ["process_sample.sh"]
```

**process_sample.sh**:
```bash
#!/bin/bash
set -euo pipefail

SAMPLE_ID=$1
TISSUE=$2
S3_BUCKET=$3
INDEX_PATH=${4:-/data/star_index}
SCRATCH=/scratch

mkdir -p $SCRATCH/{sra,fastq,star_out}

# --- Stage 1: Download and convert ---
echo "[$(date)] Downloading $SAMPLE_ID"
prefetch $SAMPLE_ID --output-directory $SCRATCH/sra --max-size 35G

echo "[$(date)] Converting to FASTQ"
fasterq-dump $SCRATCH/sra/$SAMPLE_ID/$SAMPLE_ID.sra \
    --outdir $SCRATCH/fastq \
    --split-files \
    --threads 4 \
    --temp $SCRATCH/tmp

# Clean up SRA file
rm -rf $SCRATCH/sra/$SAMPLE_ID

# Verify paired-end files exist
if [[ ! -f $SCRATCH/fastq/${SAMPLE_ID}_1.fastq ]] || \
   [[ ! -f $SCRATCH/fastq/${SAMPLE_ID}_2.fastq ]]; then
    echo "ERROR: Expected paired-end FASTQ files not found"
    echo "Files present: $(ls $SCRATCH/fastq/)"
    exit 1
fi

# --- Stage 2: STAR Alignment ---
echo "[$(date)] Running STAR alignment"
STAR --runThreadN 8 \
     --genomeDir $INDEX_PATH \
     --readFilesIn $SCRATCH/fastq/${SAMPLE_ID}_1.fastq \
                   $SCRATCH/fastq/${SAMPLE_ID}_2.fastq \
     --quantMode GeneCounts \
     --outSAMtype BAM Unsorted \
     --outFileNamePrefix $SCRATCH/star_out/STAR_${SAMPLE_ID}_ \
     --outTmpDir $SCRATCH/star_tmp

# Clean up FASTQ files immediately
rm -f $SCRATCH/fastq/${SAMPLE_ID}_*.fastq

# --- Extract QC metrics ---
LOG_FILE=$SCRATCH/star_out/STAR_${SAMPLE_ID}_Log.final.out
MAPPING_RATE=$(grep "Uniquely mapped reads %" $LOG_FILE | awk '{print $NF}' | tr -d '%')

echo "[$(date)] Mapping rate: ${MAPPING_RATE}%"

# --- Upload results ---
aws s3 cp $SCRATCH/star_out/STAR_${SAMPLE_ID}_ReadsPerGene.out.tab \
    s3://${S3_BUCKET}/counts/${TISSUE}/${SAMPLE_ID}_ReadsPerGene.out.tab

aws s3 cp $LOG_FILE \
    s3://${S3_BUCKET}/logs/${TISSUE}/${SAMPLE_ID}_Log.final.out

# Write status record (could be DynamoDB or S3 JSON)
echo "{\"sample\":\"${SAMPLE_ID}\",\"tissue\":\"${TISSUE}\",\"mapping_rate\":${MAPPING_RATE},\"status\":\"completed\"}" | \
    aws s3 cp - s3://${S3_BUCKET}/status/${TISSUE}/${SAMPLE_ID}.json

echo "[$(date)] Done processing $SAMPLE_ID"
```

**Key parameter choices**:
- `--outSAMtype BAM Unsorted`: We don't need sorted BAMs since we're only using gene counts. Sorted BAM output consumes substantial additional memory and disk for the sorting step. Unsorted is faster and uses less memory. Alternatively, `--outSAMtype None` skips BAM output entirely if only gene counts are needed — **recommended** to save disk and time.
- `--quantMode GeneCounts`: Produces `ReadsPerGene.out.tab` with counts per gene using the annotation from the genome index.
- `--runThreadN 8`: Matches the 8 vCPUs on r6i.2xlarge.

### 8.2 Stage 3: DESeq2 Normalization (Per-Tissue)

**R script (`normalize_tissue.R`)**:
```r
library(DESeq2)

args <- commandArgs(trailingOnly = TRUE)
tissue <- args[1]
counts_dir <- args[2]
output_file <- args[3]
min_mapping_rate <- as.numeric(args[4])  # e.g., 70

# Read all count files for this tissue
count_files <- list.files(counts_dir, pattern = "_ReadsPerGene.out.tab$", full.names = TRUE)
sample_names <- sub("_ReadsPerGene.out.tab$", "", basename(count_files))

# STAR ReadsPerGene.out.tab format:
# Column 1: gene ID
# Column 2: unstranded counts
# Column 3: sense strand counts
# Column 4: antisense strand counts
# Use column 2 (unstranded) as default; adjust if library is stranded

# Build count matrix
count_list <- lapply(count_files, function(f) {
    d <- read.table(f, header = FALSE, sep = "\t", skip = 4)  # skip first 4 summary lines
    setNames(d$V2, d$V1)  # unstranded counts
})
count_matrix <- do.call(cbind, count_list)
colnames(count_matrix) <- sample_names

# Create minimal colData (no experimental design — atlas normalization only)
col_data <- data.frame(
    sample = sample_names,
    tissue = rep(tissue, length(sample_names)),
    row.names = sample_names
)

# DESeq2 size factor normalization
dds <- DESeqDataSetFromMatrix(
    countData = count_matrix,
    colData = col_data,
    design = ~ 1  # no design — just normalization
)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

# Export
write.table(
    normalized_counts,
    file = output_file,
    sep = "\t",
    quote = FALSE,
    col.names = NA
)

cat(sprintf("Wrote normalized counts for %s: %d genes x %d samples\n",
            tissue, nrow(normalized_counts), ncol(normalized_counts)))
```

**Critical note on `design = ~ 1`**: The existing script uses `design = ~ condition` (stimulous vs. control), which implies differential expression analysis between conditions. For an atlas providing baseline expression levels, `design = ~ 1` is correct — we just want size-factor-normalized counts, not differential expression. However, this means DESeq2's variance-stabilizing or differential expression features are not leveraged. If the atlas will be used for cross-tissue comparisons, consider whether **between-tissue normalization** (e.g., quantile normalization or TMM) is also needed on top of within-tissue DESeq2 normalization.

**Challenge**: DESeq2's `estimateSizeFactors` assumes most genes are NOT differentially expressed across samples. If tissue samples come from heterogeneous sources (different labs, different conditions), this assumption may be violated. This could lead to biased normalization. Mitigation: strict metadata curation to select healthy/baseline samples only.

### 8.3 Index Generation (One-Time Job)

```bash
#!/bin/bash
set -euo pipefail

# Download reference files
wget https://ftp.ensembl.org/pub/release-110/fasta/homo_sapiens/dna/Homo_sapiens.GRCh38.dna.primary_assembly.fa.gz
wget https://ftp.ensembl.org/pub/release-110/gtf/homo_sapiens/Homo_sapiens.GRCh38.110.gtf.gz
gunzip Homo_sapiens.GRCh38.dna.primary_assembly.fa.gz
gunzip Homo_sapiens.GRCh38.110.gtf.gz

# Generate STAR index
mkdir -p star_index
STAR --runMode genomeGenerate \
     --runThreadN 16 \
     --genomeDir star_index \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.primary_assembly.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.110.gtf \
     --sjdbOverhang 100

# Upload to S3
aws s3 sync star_index/ s3://atlas-pipeline/reference/star_index/
aws s3 cp Homo_sapiens.GRCh38.dna.primary_assembly.fa s3://atlas-pipeline/reference/
aws s3 cp Homo_sapiens.GRCh38.110.gtf s3://atlas-pipeline/reference/
```

**Use `primary_assembly.fa`**, not `toplevel.fa`. The toplevel file includes haplotype scaffolds and unlocalized contigs that (a) inflate index size, (b) cause multi-mapping ambiguity, and (c) are not useful for gene-level quantification. The existing scripts use `toplevel.fa` — this should be changed.

---

## 9. Quality Filtering

### 9.1 Filtering Strategy

Quality filtering occurs at **two checkpoints**:

**Checkpoint 1: Post-alignment (automated)**
After STAR alignment completes, parse `Log.final.out` and apply:

| Metric | Threshold | Rationale |
|---|---|---|
| Uniquely mapped reads % | ≥ 60% | Below this, the sample likely contains substantial contamination, adapter dimers, or non-human content |
| Total mapped reads | ≥ 5 million | Minimum for reliable gene quantification |
| % reads mapped to multiple loci | ≤ 30% | High multi-mapping suggests rRNA contamination or degraded library |
| Mismatch rate per base | ≤ 1% | High mismatch suggests species contamination |

Samples failing any threshold are marked as `filtered` in the manifest and excluded from normalization.

**Checkpoint 2: Pre-normalization (semi-automated)**
Before running DESeq2 for a tissue:
- Remove outlier samples using PCA on raw count matrices. Samples >3 SD from the tissue centroid are flagged.
- Verify minimum sample count: require ≥ 50 passing samples per tissue. If a tissue falls below this, flag for manual review and consider downloading additional SRA accessions.

**Challenge**: The 60% uniquely mapped threshold is somewhat arbitrary. GTEx uses ~70%. Lowering it risks including contaminated samples; raising it may discard usable data from tissues with high rRNA content (e.g., liver). Consider tissue-specific thresholds if early testing reveals systematic differences.

### 9.2 Species Contamination Check

Some SRA entries labeled as "Homo sapiens" may contain mouse (xenograft), bacterial, or other non-human sequences. A uniquely-mapped-reads threshold catches most cases, but consider adding a lightweight pre-screen:
- After FASTQ conversion, subsample 100,000 reads and run a quick Kraken2 or BLAST classification.
- If <80% of subsampled reads classify as human, skip the sample entirely.

**Trade-off**: This adds ~2 minutes per sample and requires a Kraken2 database (~8 GB). For 7,250 samples, this is ~240 CPU-hours — negligible cost. However, it adds pipeline complexity. Defer this to a second iteration unless contamination rates are high in testing.

---

## 10. Error Handling

### 10.1 Error Categories and Responses

| Error | Detection | Response |
|---|---|---|
| SRA download fails (network) | Non-zero exit from `prefetch` | Retry up to 3 times with exponential backoff (30s, 120s, 300s). AWS Batch retry strategy handles this. |
| SRA file not found / unavailable | `prefetch` returns specific error code | Mark sample as `unavailable` in manifest, skip. Notify via CloudWatch alarm if >5% fail. |
| fasterq-dump OOM or disk full | Non-zero exit, check `dmesg` | If disk full: the SRA file is likely much larger than expected. Flag for manual review. If OOM: unlikely with 64 GB, but retry on larger instance. |
| STAR alignment fails (OOM) | STAR exit code or killed by OOM killer | Retry on `r6i.4xlarge` (128 GB). If it still fails, mark as `error` and skip. |
| STAR alignment produces 0 counts | `ReadsPerGene.out.tab` has all zeros | Likely a single-end sample mislabeled as paired-end, or completely unmappable reads. Mark as `filtered`. |
| Low mapping rate | `Log.final.out` parsed post-alignment | Mark as `filtered`, exclude from normalization. |
| Spot Instance interruption | AWS Batch receives 2-minute warning | Batch automatically retries the job on a new instance (up to 3 retries). |
| DESeq2 normalization fails | Non-zero R exit code | Likely caused by degenerate count matrix (too few samples, too many zeros). Investigate manually. |

### 10.2 Monitoring and Alerting

- **CloudWatch Metrics**: Track job success/failure rates, queue depth, active instances.
- **CloudWatch Alarms**: Alert if failure rate exceeds 10% in any 1-hour window.
- **CloudWatch Logs**: All container stdout/stderr flows to CloudWatch Logs for debugging.
- **Dashboard**: Create a CloudWatch dashboard showing per-tissue completion progress, cumulative costs, and error rates.

### 10.3 Idempotency

Every job must be idempotent: re-running a sample that already succeeded should either skip (check if output exists on S3) or overwrite cleanly. The `process_sample.sh` script should begin with:

```bash
# Check if already completed
if aws s3 ls "s3://${S3_BUCKET}/counts/${TISSUE}/${SAMPLE_ID}_ReadsPerGene.out.tab" &>/dev/null; then
    echo "Sample $SAMPLE_ID already processed, skipping"
    exit 0
fi
```

---

## 11. Cost Estimation

### 11.1 Compute Costs

**Per-sample timing estimates** (based on typical RNA-seq sample ~2.3 GB SRA, ~30M read pairs):

| Step | Duration |
|---|---|
| Download (prefetch, same-region) | 2–5 min |
| FASTQ conversion (fasterq-dump) | 3–8 min |
| STAR alignment | 10–25 min |
| Upload results to S3 | <1 min |
| **Total per sample** | **15–40 min (median ~25 min)** |

**Compute costs (Spot pricing)**:

| Item | Calculation | Cost |
|---|---|---|
| r6i.2xlarge Spot (alignment) | ~$0.15/hr × 0.42 hr/sample × 7,250 samples | **$457** |
| Spot premium (assume 30% of On-Demand) | Included above | — |
| DESeq2 normalization (20 tissues) | r6i.xlarge × 20 × 0.5 hr × $0.08/hr | **$0.80** |
| Index generation (one-time) | r6i.4xlarge × 2 hr × $0.30/hr | **$0.60** |
| **Total compute** | | **~$460** |

**Sensitivity analysis**: If Spot prices spike to 50% of On-Demand, cost rises to ~$760. If samples are larger than assumed (median 40 min instead of 25 min), cost rises to ~$730. **Worst case: ~$1,150** at 50% On-Demand with longer runtimes.

### 11.2 Storage Costs

| Item | Calculation | Cost |
|---|---|---|
| S3: gene count files (7,250 × 200 KB) | 1.5 GB, negligible | ~$0.04/month |
| S3: log files | 1 GB, negligible | ~$0.02/month |
| S3: normalized matrices (20 × 50 MB) | 1 GB | ~$0.02/month |
| S3: STAR index | 30 GB | ~$0.69/month |
| S3 requests (PUT/GET) | ~50,000 operations | ~$0.30 |
| EBS ephemeral (per-worker, prorated) | 300 GB × $0.08/GB-month × hours used | ~$50 total |
| **Total storage (1 month)** | | **~$52** |

### 11.3 Data Transfer Costs

| Item | Cost |
|---|---|
| SRA download from S3 (same region) | **$0** (free within us-east-1) |
| S3 uploads (same region) | **$0** |
| Outbound data transfer (downloading results) | Negligible (<100 GB) |

### 11.4 Other Costs

| Item | Cost |
|---|---|
| Step Functions (state transitions) | ~7,250 × 4 transitions × $0.025/1000 = ~$0.73 |
| CloudWatch Logs | ~$5–10 |
| ECR (Docker image storage) | ~$0.50 |
| DynamoDB (if used for manifest) | ~$1–2 |
| NAT Gateway (if in private subnet) | **$30–100** (this can be a hidden cost trap; use VPC endpoints for S3 and ECR instead) |

### 11.5 Total Cost Summary

| Category | Estimate |
|---|---|
| Compute (Spot) | $460–$760 |
| Storage | $52 |
| Other AWS services | $10–15 |
| Testing/development runs (~500 samples) | $50–80 |
| **Total** | **$570–$910** |

**Critical cost risk**: NAT Gateway charges. If Batch instances are in a private subnet and route S3/SRA traffic through a NAT Gateway, data transfer charges are $0.045/GB. For 17 TB of SRA downloads alone, this would add **$765** — nearly doubling the total cost. **Always use VPC Gateway Endpoints for S3** and Interface Endpoints for ECR/CloudWatch.

---

## 12. Testing Approach

### 12.1 Phase 1: Unit Testing (1–2 days)

**Objective**: Verify each pipeline component works correctly in isolation.

1. **Index generation**: Build the STAR index on a single EC2 instance. Verify the output contains expected files (`Genome`, `SA`, `SAindex`, etc.). Confirm size is ~28–32 GB.

2. **Single sample end-to-end**: Process one known-good SRA sample (e.g., from GTEx) through download → FASTQ → STAR → counts. Verify:
   - FASTQ files have expected read count and paired-end structure
   - `ReadsPerGene.out.tab` has non-zero counts for expected genes
   - `Log.final.out` shows reasonable metrics (>70% uniquely mapped)
   - Output matches what the same sample produces on the HPC cluster (if available)

3. **Error case testing**: Test with:
   - A non-existent SRR accession (verify graceful failure)
   - A single-end sample (verify detection and rejection)
   - An intentionally corrupted SRA file (verify error handling)

### 12.2 Phase 2: Integration Testing (2–3 days)

**Objective**: Verify AWS Batch orchestration, Spot handling, and S3 data flow.

1. **Small batch (10 samples, 1 tissue)**: Submit 10 samples from one tissue via AWS Batch. Verify:
   - All 10 jobs launch, complete, and upload results to correct S3 paths
   - Job dependencies work (DESeq2 runs after all samples complete)
   - Failed jobs are retried correctly
   - CloudWatch logs capture all output

2. **Spot interruption simulation**: Manually terminate a running Batch instance. Verify that Batch retries the job on a new instance.

3. **Concurrent scaling (50 samples, 3 tissues)**: Submit 150 samples across 3 tissues. Verify:
   - Batch scales up to expected concurrency
   - No resource contention (EBS, Spot capacity)
   - Per-tissue normalization runs correctly after all samples complete

### 12.3 Phase 3: Validation Testing (3–5 days)

**Objective**: Validate scientific correctness at modest scale.

1. **Compare with GTEx**: Select 50 samples from GTEx (which has known good expression data) and process through the pipeline. Compare normalized expression values against published GTEx values. Expect strong correlation (Pearson r > 0.95 for well-expressed genes).

2. **Cross-tissue sanity checks**: For 3 tissues (e.g., liver, brain, muscle), verify that known tissue-specific genes show expected expression patterns:
   - Albumin (ALB) highly expressed in liver
   - SYN1 (Synapsin I) highly expressed in nervous cells
   - MYH7 (beta-myosin heavy chain) highly expressed in heart muscle

3. **Strandedness assessment**: Different SRA samples may have different library strandedness (unstranded, sense, antisense). STAR's `ReadsPerGene.out.tab` provides all three columns. The pipeline must select the correct column per sample or per batch. During validation, check whether column selection significantly affects counts.

### 12.4 Phase 4: Full-Scale Execution

After validation, submit all ~7,250 samples. Monitor via CloudWatch dashboard. Expected wall time with ~100 concurrent workers: **~30 hours**.

---

## 13. Devil's Advocate: Risks and Weaknesses

### 13.1 The Existing Scripts Are Fundamentally Broken

The most alarming finding is that the existing SLURM scripts would **not produce the intended results** even on the HPC cluster:
- STAR is invoked in single-cell mode for bulk RNA-seq data
- No gene counts are produced (`--quantMode GeneCounts` missing)
- The genome index lacks gene annotations
- The DESeq2 script imports Salmon output, not STAR output

This raises the question: **has this pipeline ever been run successfully end-to-end?** If not, the AWS migration plan is building on unvalidated foundations. The testing phase (Section 12) must be treated as **developing and validating a new pipeline**, not merely porting an existing one.

### 13.2 Should You Use Nextflow Instead of Step Functions + Batch?

The plan proposes Step Functions + Batch, but **Nextflow** (or Snakemake) is arguably the better choice:

**Arguments for Nextflow**:
- Native AWS Batch executor — Nextflow handles job submission, dependencies, retries, and S3 staging automatically
- DSL specifically designed for bioinformatics pipelines
- Built-in resume/retry: if the pipeline crashes halfway through 7,250 samples, Nextflow resumes from where it left off (using cached results)
- Reproducibility: Nextflow pipelines with container hashes are fully reproducible
- Community: nf-core has a validated RNA-seq pipeline (`nf-core/rnaseq`) that does exactly what this plan describes — download, align, count, normalize — battle-tested on thousands of samples
- Caris Life Sciences (cited in AWS case study) used Nextflow + AWS Batch for 400,000 RNA-seq samples

**Arguments against Nextflow**:
- Learning curve if team has no Nextflow experience
- Another moving part (Nextflow Tower/Seqera Platform for monitoring adds cost)
- Step Functions + Batch is more "AWS-native" and may be preferred by cloud-focused teams

**Honest assessment**: For an RNA-seq pipeline specifically, **nf-core/rnaseq on AWS Batch is the industry standard**. Building a custom Step Functions orchestration is reinventing the wheel. The plan should at minimum evaluate nf-core/rnaseq before building from scratch.

### 13.3 SRA Metadata Quality Is a Bigger Problem Than Acknowledged

The plan treats SRA metadata issues as a minor filtering concern. In reality:
- **Tissue ontology is inconsistent**: "brain" vs "cerebral cortex" vs "hippocampus" vs "nervous tissue" — mapping SRA metadata to the 20 target tissues requires significant manual curation or an NLP/ontology mapping step.
- **"Paired-end" labels may be wrong**: Some samples labeled as paired-end in SRA metadata are actually single-end (or interleaved). The pipeline assumes paired-end and will fail on these.
- **Library prep varies**: polyA-selected vs. ribo-depleted vs. total RNA libraries have systematically different expression profiles. Mixing them within a tissue will introduce batch effects that DESeq2 normalization cannot correct.
- **Biological replicates vs. technical replicates**: Some BioProjects contribute hundreds of replicates of the same cell line, which would dominate a tissue category and bias the atlas.

**Mitigation**: Invest significant effort in sample curation BEFORE running the pipeline. Create a curated manifest with manual review of library prep, tissue ontology, and sample independence.

### 13.4 DESeq2 May Not Be the Right Normalization for an Atlas

DESeq2's `estimateSizeFactors` assumes:
1. Most genes are not differentially expressed across samples
2. Samples are from similar biological conditions

For an atlas combining samples from dozens of labs, different library preparations, different sequencing depths, and potentially different biological states, **these assumptions are strained**. Alternatives to consider:
- **TPM (Transcripts Per Million)**: Simple, interpretable, widely used for cross-sample comparison. Does not require any assumption about gene expression similarity.
- **TMM (edgeR)**: More robust to outlier genes than DESeq2 size factors.
- **Quantile normalization**: Commonly used in large-scale expression atlases (e.g., GTEx uses TMM-normalized TPM).

**Recommendation**: Provide both raw counts and TPM alongside DESeq2-normalized counts. Let downstream users choose the normalization appropriate for their analysis.

### 13.5 Cost Estimation Assumes Best-Case Spot Availability

The $460–$760 compute estimate assumes consistent Spot availability at ~30% of On-Demand. Risks:
- Memory-optimized instances (r6i family) are popular and may have limited Spot capacity
- Large-scale burst requests (100+ instances simultaneously) may exhaust Spot pools
- If forced to On-Demand for >30% of jobs, costs could reach $1,500+

**Mitigation**: Diversify instance types aggressively (r6i, r6a, r5, r5a, r5n, m6i.4xlarge) and implement a fallback to On-Demand with a cost cap alert.

### 13.6 17 TB Download in us-east-1 Is Not Free If You're Outside AWS

The plan assumes all processing happens in us-east-1. But:
- Downloading final results (normalized matrices, ~1 GB) to an on-premise location is negligible.
- However, if anyone needs to debug by downloading intermediate data or BAMs, egress charges apply at $0.09/GB.
- If the pipeline is accidentally deployed in the wrong region, the 17 TB SRA download incurs $0.01–$0.02/GB cross-region charges = **$170–$340** in unexpected costs.

### 13.7 `--outSAMtype None` Risk

The plan recommends `--outSAMtype None` to skip BAM output. This saves disk and time but means:
- No way to visually inspect alignments in IGV for troubleshooting
- No way to run post-hoc QC tools (RSeQC, Qualimap) on alignments
- If a systematic alignment issue is discovered, everything must be rerun

**Compromise**: Use `--outSAMtype BAM Unsorted` and delete the BAM after extracting QC metrics. Or: keep BAMs for a random 5% of samples (for spot-checking) and discard the rest.

### 13.8 Strandedness Detection Is Missing

The pipeline does not detect library strandedness. STAR's `ReadsPerGene.out.tab` outputs three count columns (unstranded, strand 1, strand 2). Choosing the wrong column can underestimate counts by 50%. The pipeline should:
1. Run a strandedness inference tool (e.g., `infer_experiment.py` from RSeQC) on a subsample of reads.
2. Or: compare the three STAR count columns — the correct strand will have the highest total count. Use heuristic: if strand1/strand2 ratio > 3, the library is stranded; use the higher strand. If ratio is near 1, use unstranded counts.

### 13.9 Scalability Bottleneck: NCBI Throttling

NCBI SRA may throttle high-concurrency downloads. If 100+ workers simultaneously run `prefetch`, NCBI may rate-limit or block the IP range. Mitigations:
- SRA data on AWS is in an S3 bucket (`s3://sra-pub-run-odp`), which does not have the same throttling as NCBI FTP.
- Use `prefetch` with cloud-native S3 access (configure SRA Toolkit to use AWS S3 paths).
- Still, implement a download rate limiter: stagger job starts and add jitter to avoid thundering herd.

---

## 14. Implementation Timeline

| Week | Activity |
|---|---|
| 1 | **Sample curation**: Query SRA metadata, build curated manifest per tissue, review library prep and tissue ontology. Set up AWS infrastructure (VPC, Batch, S3, IAM roles). |
| 2 | **Build containers and scripts**: Create Docker images for alignment and normalization. Build STAR index. Fix all issues identified in existing scripts (Section 2). |
| 3 | **Unit and integration testing**: Phase 1 and 2 testing (Sections 12.1–12.2). Debug and iterate. |
| 4 | **Validation testing**: Phase 3 (Section 12.3). Compare with GTEx. Tune quality thresholds. Implement strandedness detection. |
| 5 | **Full-scale execution**: Submit all ~7,250 samples. Monitor. Handle failures. |
| 6 | **QC, normalization, and delivery**: Run DESeq2 normalization for all tissues. Generate QC report. Package final atlas. |

**Total estimated timeline: 6 weeks** (assuming one person working full-time with AWS experience).

**Challenge**: This timeline is optimistic. Sample curation alone (Week 1) could take 2–3 weeks if SRA metadata is messy. Budget 8–10 weeks for realistic execution.

---

## Appendix A: AWS Infrastructure Setup (Terraform Sketch)

```hcl
# Batch Compute Environment
resource "aws_batch_compute_environment" "star_alignment" {
  compute_environment_name = "star-alignment"
  type                     = "MANAGED"

  compute_resources {
    type                = "SPOT"
    allocation_strategy = "SPOT_CAPACITY_OPTIMIZED"
    bid_percentage      = 60
    max_vcpus           = 800   # ~100 r6i.2xlarge instances
    min_vcpus           = 0
    desired_vcpus       = 0

    instance_type = [
      "r6i.2xlarge", "r6a.2xlarge", "r5.2xlarge",
      "r5a.2xlarge", "r5n.2xlarge", "m6i.4xlarge"
    ]

    launch_template {
      launch_template_id = aws_launch_template.star_worker.id
      version            = "$Latest"
    }

    subnets            = [aws_subnet.private.id]
    security_group_ids = [aws_security_group.batch.id]
    instance_role      = aws_iam_instance_profile.batch.arn
    spot_iam_fleet_role = aws_iam_role.spot_fleet.arn
  }
}

# Launch Template (custom AMI with STAR index + larger EBS)
resource "aws_launch_template" "star_worker" {
  name = "star-worker"

  block_device_mappings {
    device_name = "/dev/xvda"
    ebs {
      volume_size = 500  # GB
      volume_type = "gp3"
    }
  }

  # Custom AMI with STAR index pre-loaded at /data/star_index
  image_id = "ami-XXXXXXXXXXXXXXXXX"
}

# S3 VPC Gateway Endpoint (critical for avoiding NAT Gateway costs)
resource "aws_vpc_endpoint" "s3" {
  vpc_id       = aws_vpc.main.id
  service_name = "com.amazonaws.us-east-1.s3"
  route_table_ids = [aws_route_table.private.id]
}
```

## Appendix B: Corrected STAR Alignment Command

For reference, the corrected STAR alignment command (replacing the broken existing script):

```bash
STAR --runThreadN 8 \
     --genomeDir /data/star_index \
     --readFilesIn ${SAMPLE}_1.fastq ${SAMPLE}_2.fastq \
     --quantMode GeneCounts \
     --outSAMtype None \
     --outFileNamePrefix STAR_${SAMPLE}_ \
     --outTmpDir /scratch/star_tmp_${SAMPLE}
```

Key differences from existing `star.slurm`:
1. **Removed** `--soloType CB_UMI_Simple --soloCBwhitelist None` (single-cell parameters)
2. **Removed** `--outSAMtype BAM SortedByCoordinate` (unnecessary for gene counting)
3. **Removed** `--outSAMattributes CR UR CY UY CB UB` (single-cell barcode attributes)
4. **Added** `--quantMode GeneCounts` (the actual goal of the pipeline)
5. **Added** `--outSAMtype None` (skip BAM output to save disk/time)
6. **Added** `--outTmpDir` (explicit temp directory on scratch storage)

## Appendix C: Target Tissue List

The 20 target tissues from `tissues_list.txt`:

1. Adipose tissue
2. Breast cells
3. Endometrium
4. Endothelium
5. Epithelium
6. Fibrocytes
7. Heart muscle
8. Intestine
9. Kidney cells
10. Liver tissues
11. Lymphocytes
12. Lymphoid tissue
13. Nervous cells
14. Neutrophiles
15. Ovarian cells
16. Prostate tissue
17. Retina
18. Smooth muscle
19. Thyroid cells
20. Urinary bladder

**Critical note on tissue categories**: Several of these are **cell types** (lymphocytes, neutrophils, fibrocytes, endothelium, epithelium), not tissues. SRA metadata queries for "epithelium" will return samples from skin, lung, gut, cervix, etc. — vastly different biological contexts. The tissue/cell-type classification needs careful ontology mapping before querying SRA.
