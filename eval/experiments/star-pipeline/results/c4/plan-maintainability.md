# Plan

## AWS RNA-seq Transcriptomics Atlas Pipeline — Maintainability & Modularity Focus

**Lens**: Modularity · Reusability · Analysability · Testability (ISO 25010 Maintainability)
**Date**: 2026-03-18
**Scale**: ~7,250 SRA samples · 20 tissue types · ~17 TB compressed input · us-east-1

---

## Table of Contents

1. [Architecture Overview](#1-architecture-overview)
2. [Pipeline Orchestration](#2-pipeline-orchestration)
3. [Container Strategy & Environment Versioning](#3-container-strategy--environment-versioning)
4. [Reference Data & STAR Index Distribution](#4-reference-data--star-index-distribution)
5. [Stage 1 — Download & FASTQ Conversion](#5-stage-1--download--fastq-conversion)
6. [Stage 2 — STAR Alignment & Gene Counting](#6-stage-2--star-alignment--gene-counting)
7. [Stage 3 — DESeq2 Normalization](#7-stage-3--deseq2-normalization)
8. [Data Flow & Storage Lifecycle](#8-data-flow--storage-lifecycle)
9. [Error Handling Strategy](#9-error-handling-strategy)
10. [Quality Filtering](#10-quality-filtering)
11. [Cost Estimation](#11-cost-estimation)
12. [Testing Approach](#12-testing-approach)
13. [Maintainability Analysis](#13-maintainability-analysis)
14. [Identified Coupling Risks & Mitigations](#14-identified-coupling-risks--mitigations)

---

## 1. Architecture Overview

### 1.1 High-Level System Diagram

```
┌─────────────────────────────────────────────────────────────────────────────┐
│  CONTROL PLANE                                                              │
│  ┌─────────────────────────┐    ┌──────────────────────────────────────┐   │
│  │ Step Functions           │    │ DynamoDB: atlas_samples              │   │
│  │ (Express Workflow)       │◄───│  PK: sample_id                      │   │
│  │                          │    │  SK: tissue_id                      │   │
│  │  [submit batches]        │    │  stage, status, mapping_rate,       │   │
│  │  [monitor completion]    │    │  timestamps, error_msg              │   │
│  │  [trigger normalization] │    └──────────────────────────────────────┘   │
│  └────────────┬────────────┘                                                │
└───────────────┼─────────────────────────────────────────────────────────────┘
                │
┌───────────────▼─────────────────────────────────────────────────────────────┐
│  COMPUTE: AWS Batch (Spot fleet, us-east-1)                                 │
│                                                                             │
│  Job Queue: atlas-download     Job Queue: atlas-align    Job Queue: atlas-norm  │
│  (m5.2xlarge Spot)             (r5.2xlarge Spot)         (r5.xlarge On-Demand) │
│                                                                             │
│  [Stage 1 Container]           [Stage 2 Container]       [Stage 3 Container] │
│  sra-toolkit 3.1.x             STAR 2.7.11b              R 4.3 + DESeq2 1.42 │
│  prefetch + fasterq-dump       --quantMode GeneCounts     DESeq2 VST / rlog   │
└─────────────────────────────────────────────────────────────────────────────┘
                │
┌───────────────▼─────────────────────────────────────────────────────────────┐
│  STORAGE                                                                    │
│                                                                             │
│  S3: atlas-rnaseq-ref          S3: atlas-rnaseq-data                       │
│  ├── star-index/               ├── counts/{tissue}/{sample}.tsv             │
│  ├── genome/GRCh38.fa          ├── logs/{tissue}/{sample}.Log.final.out     │
│  └── annotations/Ensembl.gtf  ├── normalized/{tissue}_expression.tsv       │
│                                ├── qc/sample_manifest.tsv                   │
│  FSx for Lustre                └── [intermediates: 7-day lifecycle]         │
│  (30 GB, linked to             (SRA files downloaded from                   │
│   star-index/ S3 prefix)        s3://sra-pub-run-odp/ — free transfer)     │
└─────────────────────────────────────────────────────────────────────────────┘
```

### 1.2 Key Architectural Decisions

| Decision | Choice | Rationale |
|---|---|---|
| Orchestration | AWS Step Functions Express + AWS Batch | Native AWS, per-sample parallelism, retry/state management built-in |
| Compute | AWS Batch Spot (Stages 1-2), On-Demand (Stage 3) | ~80% cost savings on interruptible stages; Spot less safe for hours-long normalization |
| STAR index serving | FSx for Lustre linked to S3 | Eliminates 5-min download overhead per alignment job (~600 job-hours saved); ~$4/month |
| Intermediate FASTQ | Written to local NVMe only (NOT to S3) | Avoids $10-30 of S3 PUT costs and ~50 TB of intermediate storage |
| State tracking | DynamoDB | Enables pipeline restartability, cross-stage observability, and QC filtering decisions |
| Container registry | Amazon ECR | Private, regionally co-located, Batch-native |
| SRA download | Direct from `s3://sra-pub-run-odp/` (NCBI's S3 mirror) | Free intra-region transfer; prefetch reads from S3 within us-east-1 |

---

## 2. Pipeline Orchestration

### 2.1 Workflow Design

The pipeline is orchestrated by a Step Functions Express Workflow. Express workflows are used (not Standard) because:
- Duration limit: Express = 5 min (per execution) — each execution submits a batch and waits
- No 1-year execution limit that would block if the full run takes days
- Lower cost for high-volume executions

A lightweight **orchestrator Lambda** runs on a schedule (EventBridge, every 5 min) to drive the pipeline forward using the DynamoDB state table — it queries samples by status and submits Batch jobs accordingly. This decouples orchestration from the compute.

```
┌──────────────────────────────────────────────────────────┐
│  Orchestrator Lambda (EventBridge schedule: 5 min)       │
│                                                          │
│  1. Query DynamoDB: status=PENDING → submit Stage 1 jobs │
│     (respect Batch job queue concurrency limits)         │
│                                                          │
│  2. Query DynamoDB: status=DOWNLOADED → submit Stage 2   │
│                                                          │
│  3. Per tissue: if all samples ALIGNED or FAILED →       │
│     submit Stage 3 normalization job                     │
│                                                          │
│  4. Write Batch job IDs back to DynamoDB                 │
└──────────────────────────────────────────────────────────┘
```

**Why not pure Step Functions Map state over 7,250 samples?**
Step Functions Map state has a default concurrency limit of 40 concurrent iterations, and at 7,250 samples it creates a state machine with 7,250 individual states that is difficult to inspect. The orchestrator-Lambda pattern avoids payload size limits (256KB between states), is more observable (DynamoDB is the source of truth), and allows the pipeline to be paused, resumed, or modified mid-run.

### 2.2 Job Dependency Model

```
Sample lifecycle (per sample):

PENDING → [Stage 1 Batch Job] → DOWNLOADED
          (download + fasterq-dump)         ↓ (on success)
                                    [Stage 2 Batch Job] → ALIGNED (mapping rate written)
                                    (STAR alignment)    ↓
                                                QC check:
                                        ≥50% mapping → PASSED
                                        <50% mapping → QC_FAILED

                                         ↓ per tissue, when all samples reach terminal state

                                    [Stage 3 Batch Job] → NORMALIZED (per tissue)
                                    (DESeq2, R)
```

### 2.3 Batch Job Queues & Compute Environments

Three separate Batch job queues with separate Managed Compute Environments:

| Queue | Instance Family | vCPU Range | Memory | Spot/OD | Max Concurrency |
|---|---|---|---|---|---|
| `atlas-download` | m5.2xlarge | 8 vCPU | 32 GB | Spot | 200 simultaneous |
| `atlas-align` | r5.2xlarge | 8 vCPU | 64 GB | Spot | 150 simultaneous |
| `atlas-norm` | r5.xlarge | 4 vCPU | 32 GB | On-Demand | 20 simultaneous |

**Rationale for separate queues:**
- Alignment jobs are RAM-constrained (STAR index requires ~30 GB RAM loaded). Download jobs are I/O-constrained. Separate queues allow independent scaling and prevent download jobs from consuming RAM-optimized capacity.
- Normalization uses On-Demand instances because Spot interruption mid-DESeq2 run (1-3 hours) is expensive to recover from.

### 2.4 DynamoDB State Schema

```
Table: atlas_samples
  PK: sample_id       (SRR accession, e.g. "SRR12345678")
  SK: tissue_id       (e.g. "liver")

Attributes:
  status              PENDING | DOWNLOADING | DOWNLOADED | ALIGNING | ALIGNED
                    | PASSED | QC_FAILED | NORMALIZATION_SUBMITTED | NORMALIZED | ERROR
  batch_job_id_stage1 Batch job ID for Stage 1
  batch_job_id_stage2 Batch job ID for Stage 2
  download_started_at ISO timestamp
  download_finished_at ISO timestamp
  alignment_started_at ISO timestamp
  alignment_finished_at ISO timestamp
  mapping_rate_pct    Float (e.g. 82.4)
  uniquely_mapped_pct Float
  error_message       String (last error, if any)
  retry_count         Integer (0-3)
  sra_size_gb         Float (compressed size)
  output_s3_key       Key for counts file
```

This table is the single source of truth for pipeline progress. Any operator can query it to understand pipeline state without grepping log files.

---

## 3. Container Strategy & Environment Versioning

### 3.1 Three Versioned Container Images

Each pipeline stage runs in its own container, stored in ECR:

```
123456789012.dkr.ecr.us-east-1.amazonaws.com/atlas-pipeline/
  stage1-download:1.0.0    # SRA Toolkit 3.1.1, ubuntu 22.04
  stage2-align:1.0.0       # STAR 2.7.11b, samtools 1.19, ubuntu 22.04
  stage3-normalize:1.0.0   # R 4.3.2, DESeq2 1.42.0, BiocManager 1.30
```

**Modularity benefit**: Container versions are independently upgradeable. When NCBI releases a new SRA Toolkit that fixes a download bug, only `stage1-download` needs to be rebuilt and retested. The alignment and normalization containers are unaffected.

### 3.2 Stage 1 Container (Dockerfile sketch)

```dockerfile
FROM ubuntu:22.04
ARG SRA_VERSION=3.1.1
RUN apt-get update && apt-get install -y curl pigz python3

# SRA Toolkit via official AWS mirror
RUN curl -L "https://ftp-trace.ncbi.nlm.nih.gov/sra/sdk/${SRA_VERSION}/\
sratoolkit.${SRA_VERSION}-ubuntu64.tar.gz" | tar xz -C /opt/
ENV PATH="/opt/sratoolkit.${SRA_VERSION}-ubuntu64/bin:${PATH}"

# Stage 1 entrypoint script (sourced from S3 scripts bucket at runtime)
COPY scripts/stage1_entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh
ENTRYPOINT ["/entrypoint.sh"]
```

### 3.3 Stage 2 Container (Dockerfile sketch)

```dockerfile
FROM ubuntu:22.04
ARG STAR_VERSION=2.7.11b
RUN apt-get update && apt-get install -y wget

RUN wget -qO /tmp/STAR.tar.gz \
  "https://github.com/alexdobin/STAR/releases/download/${STAR_VERSION}/STAR_${STAR_VERSION}.tar.gz" \
  && tar xzf /tmp/STAR.tar.gz -C /opt/

COPY scripts/stage2_entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh
ENTRYPOINT ["/entrypoint.sh"]
```

### 3.4 Stage 3 Container (Dockerfile sketch)

```dockerfile
FROM rocker/r-ver:4.3.2
RUN Rscript -e "install.packages('BiocManager'); \
  BiocManager::install(c('DESeq2', 'tximport'), version='3.18')"

COPY scripts/stage3_normalize.R /opt/scripts/
COPY scripts/stage3_entrypoint.sh /entrypoint.sh
ENTRYPOINT ["/entrypoint.sh"]
```

**Key principle**: Logic lives in scripts stored in S3 (pulled at runtime via `aws s3 cp`), NOT baked into container images. This means scripts can be updated without rebuilding images — a critical operational convenience during the initial pipeline development phase.

---

## 4. Reference Data & STAR Index Distribution

### 4.1 Reference Genome Setup (One-Time)

The GRCh38 reference genome and Ensembl GTF annotations are downloaded and stored in S3 once:

```
s3://atlas-rnaseq-ref/
  genome/
    Homo_sapiens.GRCh38.dna.toplevel.fa     (~3 GB)
    Homo_sapiens.GRCh38.dna.toplevel.fa.fai
  annotations/
    Homo_sapiens.GRCh38.109.gtf             (~1.5 GB)
  star-index/
    GRCh38_Ensembl109/                      (~28 GB total)
      SA, SAindex, Genome, genomeParameters.txt,
      sjdbInfo.txt, sjdbList.out.tab, ...
```

### 4.2 STAR Index Build (One-Time Job)

Run once on an `r5.4xlarge` (128 GB RAM, 16 vCPU) Batch job:

```bash
STAR \
  --runMode genomeGenerate \
  --genomeDir /tmp/star_index/ \
  --genomeFastaFiles /ref/GRCh38.fa \
  --sjdbGTFfile /ref/Homo_sapiens.GRCh38.109.gtf \
  --sjdbOverhang 100 \           # read_length - 1; use 100 as general default
  --runThreadN 16 \
  --genomeSAindexNbases 14 \     # standard for human genome
  --limitGenomeGenerateRAM 120000000000   # 120 GB limit
```

Index size: ~28 GB. Build time: ~2.5 hours. Upload to S3 after build.

### 4.3 FSx for Lustre for Index Serving

A 1.2 TB FSx for Lustre filesystem (minimum provisioned size) is created in the same VPC and AZ as the Batch compute environments, **linked to the `star-index/` S3 prefix**. On first access, Lustre hydrates the index from S3 (takes ~2 min for 28 GB). Subsequent reads are from the Lustre cache.

**Benefits over alternatives:**
- **vs. S3 download per job**: Eliminates 5-min download overhead × 7,250 jobs = 604 wasted job-hours (~$60 in compute)
- **vs. EFS**: Lustre delivers ~3 GB/s throughput vs. EFS's ~100 MB/s per mount; STAR loads the full index at startup in ~10s vs. 5 min
- **vs. Index in AMI**: Decouples instance type from index; AMI-based approach breaks when AWS adds newer instance families

**FSx cost**: 1.2 TB × $0.14/GB/month × 1 month = $172 for the pipeline run. This is the largest non-compute cost but saves substantial compute time.

**Teardown**: FSx filesystem is deleted after normalization completes. Index remains in S3 for future reruns.

### 4.4 Mount Configuration in Batch Jobs (Stage 2 only)

```json
{
  "mountPoints": [{
    "containerPath": "/ref/star_index",
    "readOnly": true,
    "sourceVolume": "lustre-index"
  }],
  "volumes": [{
    "name": "lustre-index",
    "host": { "sourcePath": "/mnt/fsx-lustre" }
  }]
}
```

The FSx filesystem is mounted at the EC2 host level via a launch template. Stage 1 and Stage 3 containers do not mount FSx — they have no need for the genome index.

---

## 5. Stage 1 — Download & FASTQ Conversion

### 5.1 What the Job Does

```bash
#!/bin/bash
# stage1_entrypoint.sh
set -euo pipefail

SAMPLE_ID="${SAMPLE_ID}"        # e.g., SRR12345678
TISSUE_ID="${TISSUE_ID}"        # e.g., liver
WORK_DIR="/tmp/work/${SAMPLE_ID}"
COUNTS_BUCKET="atlas-rnaseq-data"

mkdir -p "${WORK_DIR}"
cd "${WORK_DIR}"

# Update DynamoDB: DOWNLOADING
python3 /opt/scripts/update_status.py "${SAMPLE_ID}" "${TISSUE_ID}" DOWNLOADING

# NCBI SRA files are available at s3://sra-pub-run-odp/sra/{accession}/{accession}.sra
# prefetch uses this S3 path automatically within us-east-1 (free transfer)
prefetch \
  --type sra \
  --location s3 \
  --output-directory "${WORK_DIR}" \
  "${SAMPLE_ID}"

# Convert SRA to FASTQ (paired-end)
fasterq-dump \
  --outdir "${WORK_DIR}" \
  --temp "${WORK_DIR}/tmp" \
  --threads 7 \
  --split-3 \               # handles paired-end and single-end gracefully
  --bufsize 1000MB \
  "${WORK_DIR}/${SAMPLE_ID}/${SAMPLE_ID}.sra"

# Verify paired-end output exists
if [[ ! -f "${WORK_DIR}/${SAMPLE_ID}_1.fastq" ]] || \
   [[ ! -f "${WORK_DIR}/${SAMPLE_ID}_2.fastq" ]]; then
  echo "ERROR: Expected paired-end FASTQ not found. May be single-end sample." >&2
  python3 /opt/scripts/update_status.py "${SAMPLE_ID}" "${TISSUE_ID}" ERROR \
    "Paired-end FASTQ not produced. Sample may be single-end."
  exit 1
fi

# Compress FASTQs for handoff to Stage 2 (optional: if writing to S3)
# NOTE: In the primary design, FASTQ files are consumed locally by Stage 2
#       if run on the same instance. In the decoupled design described here,
#       FASTQs are written to S3 with a 7-day lifecycle policy.
pigz -p 7 "${WORK_DIR}/${SAMPLE_ID}_1.fastq" "${WORK_DIR}/${SAMPLE_ID}_2.fastq"

aws s3 cp "${WORK_DIR}/${SAMPLE_ID}_1.fastq.gz" \
  "s3://${COUNTS_BUCKET}/fastq/${TISSUE_ID}/${SAMPLE_ID}_1.fastq.gz"
aws s3 cp "${WORK_DIR}/${SAMPLE_ID}_2.fastq.gz" \
  "s3://${COUNTS_BUCKET}/fastq/${TISSUE_ID}/${SAMPLE_ID}_2.fastq.gz"

python3 /opt/scripts/update_status.py "${SAMPLE_ID}" "${TISSUE_ID}" DOWNLOADED
```

### 5.2 Instance Sizing for Stage 1

| Resource | Requirement | Instance |
|---|---|---|
| CPU | fasterq-dump uses 8 threads (`--threads 7` + 1 main) | m5.2xlarge (8 vCPU) |
| RAM | fasterq-dump peak: ~4 GB for 30 GB SRA file | 32 GB (m5.2xlarge) sufficient |
| Scratch disk | SRA file + temp dir + output FASTQ: up to 3× SRA size | 200 GB EBS gp3 |
| Network | NCBI S3 to EC2 same-region: up to 10 Gbps | m5.2xlarge supports 10 Gbps |

**EBS storage per job**: For a 30 GB SRA file (max case), FASTQ can be ~90 GB uncompressed. With SRA + temp + FASTQ + compressed output: ~250 GB peak. Provision 300 GB gp3 EBS via launch template.

### 5.3 Note on Single-Stage Combined Option

It is technically possible to combine download and alignment into one job (fasterq-dump pipes to STAR via named pipes), eliminating the FASTQ intermediate entirely. This is faster and cheaper in storage. However, **it couples two stages that have different resource profiles and failure modes**, making it harder to retry only the alignment when STAR crashes (you'd have to re-download). The separate-stage design is preferred for maintainability, with the cost being S3 FASTQ storage subject to a 7-day lifecycle rule.

---

## 6. Stage 2 — STAR Alignment & Gene Counting

### 6.1 What the Job Does

```bash
#!/bin/bash
# stage2_entrypoint.sh
set -euo pipefail

SAMPLE_ID="${SAMPLE_ID}"
TISSUE_ID="${TISSUE_ID}"
WORK_DIR="/tmp/work/${SAMPLE_ID}"
COUNTS_BUCKET="atlas-rnaseq-data"
STAR_INDEX="/ref/star_index/GRCh38_Ensembl109"   # Lustre mount

mkdir -p "${WORK_DIR}/star_out"

# Download FASTQ from S3
aws s3 cp "s3://${COUNTS_BUCKET}/fastq/${TISSUE_ID}/${SAMPLE_ID}_1.fastq.gz" \
  "${WORK_DIR}/${SAMPLE_ID}_1.fastq.gz"
aws s3 cp "s3://${COUNTS_BUCKET}/fastq/${TISSUE_ID}/${SAMPLE_ID}_2.fastq.gz" \
  "${WORK_DIR}/${SAMPLE_ID}_2.fastq.gz"

python3 /opt/scripts/update_status.py "${SAMPLE_ID}" "${TISSUE_ID}" ALIGNING

STAR \
  --runMode alignReads \
  --genomeDir "${STAR_INDEX}" \
  --readFilesIn "${WORK_DIR}/${SAMPLE_ID}_1.fastq.gz" \
                "${WORK_DIR}/${SAMPLE_ID}_2.fastq.gz" \
  --readFilesCommand zcat \
  --runThreadN 8 \
  --outSAMtype BAM SortedByCoordinate \
  --outSAMattributes NH HI AS NM \
  --quantMode GeneCounts \           # Produces ReadsPerGene.out.tab
  --outFileNamePrefix "${WORK_DIR}/star_out/${SAMPLE_ID}." \
  --outBAMsortingThreadN 4 \
  --limitBAMsortRAM 20000000000 \    # 20 GB for BAM sorting buffer
  --outSAMstrandField intronMotif \  # for unstranded libraries
  --outFilterIntronMotifs RemoveNoncanonical  # standard for RNA-seq

# Extract mapping rate from Log.final.out
MAPPING_RATE=$(grep "Uniquely mapped reads %" \
  "${WORK_DIR}/star_out/${SAMPLE_ID}.Log.final.out" | \
  awk '{print $NF}' | tr -d '%')

# Upload gene counts and log
aws s3 cp \
  "${WORK_DIR}/star_out/${SAMPLE_ID}.ReadsPerGene.out.tab" \
  "s3://${COUNTS_BUCKET}/counts/${TISSUE_ID}/${SAMPLE_ID}.ReadsPerGene.out.tab"

aws s3 cp \
  "${WORK_DIR}/star_out/${SAMPLE_ID}.Log.final.out" \
  "s3://${COUNTS_BUCKET}/logs/${TISSUE_ID}/${SAMPLE_ID}.Log.final.out"

# Update DynamoDB with mapping rate (status updated by orchestrator after QC check)
python3 /opt/scripts/update_status.py \
  "${SAMPLE_ID}" "${TISSUE_ID}" ALIGNED \
  --mapping-rate "${MAPPING_RATE}"

# Cleanup local files
rm -rf "${WORK_DIR}"
```

### 6.2 STAR Parameter Notes

| Parameter | Value | Rationale |
|---|---|---|
| `--quantMode GeneCounts` | Required | Produces `ReadsPerGene.out.tab` with 4 columns: gene ID, unstranded, + strand, − strand |
| `--runThreadN` | 8 | Match vCPU count of r5.2xlarge |
| `--outSAMtype BAM SortedByCoordinate` | Required | Needed for downstream BAM inspection; skip with `None` to save time if only counts needed |
| `--limitBAMsortRAM` | 20 GB | Prevents OOM during BAM sort on 64 GB instance |
| `--outFilterIntronMotifs` | RemoveNoncanonical | Standard filter; reduces false splice junctions |
| Strandedness | Determined from metadata | `GeneCounts` output provides all three count columns; normalization script selects correct column |

**BAM output decision**: Writing sorted BAMs is optional since only `ReadsPerGene.out.tab` is needed for normalization. BAMs are useful for QC (IGV inspection, RSeQC) and forensic debugging. They are written to the 7-day lifecycle prefix in S3 and deleted automatically. If BAMs are not needed, replace `--outSAMtype BAM SortedByCoordinate` with `--outSAMtype None` to reduce Stage 2 runtime by ~30%.

### 6.3 Instance Sizing for Stage 2

| Resource | Requirement | Instance |
|---|---|---|
| RAM | STAR index: ~28-30 GB loaded into RAM; alignment working set: ~8 GB | r5.2xlarge (64 GB) |
| CPU | STAR `--runThreadN 8`; BAM sort threads | r5.2xlarge (8 vCPU) |
| Scratch disk | FASTQ input (~5-15 GB gz) + BAM output (~5-15 GB) | 100 GB EBS gp3 |
| FSx Lustre | STAR index read at startup | Mount on EC2 host |

**Key constraint**: STAR loads the entire genome index into RAM at startup. Using an instance with less than ~34 GB RAM (index + working memory) causes an OOM crash. The r5.2xlarge with 64 GB provides a comfortable 2× headroom.

---

## 7. Stage 3 — DESeq2 Normalization

### 7.1 Normalization Trigger

Stage 3 is triggered per tissue type, by the orchestrator Lambda, when **all samples for a tissue** have reached a terminal state (PASSED or QC_FAILED). The normalization job uses only QC-PASSED samples.

**Minimum sample threshold**: If fewer than 50 samples pass QC for a tissue, the normalization job logs a warning and produces a normalized matrix with a caveat flag in the output metadata. DESeq2's size-factor estimation is unreliable below ~6 samples, but 50 is a conservative practical minimum for atlas-quality data.

### 7.2 What the Job Does

```bash
#!/bin/bash
# stage3_entrypoint.sh
TISSUE_ID="${TISSUE_ID}"
COUNTS_BUCKET="atlas-rnaseq-data"
WORK_DIR="/tmp/norm/${TISSUE_ID}"
mkdir -p "${WORK_DIR}/counts"

# Retrieve list of PASSED sample IDs for this tissue from DynamoDB
python3 /opt/scripts/get_passed_samples.py "${TISSUE_ID}" > \
  "${WORK_DIR}/passed_samples.txt"

SAMPLE_COUNT=$(wc -l < "${WORK_DIR}/passed_samples.txt")
echo "Normalizing ${SAMPLE_COUNT} samples for tissue: ${TISSUE_ID}"

# Download all count files for PASSED samples
while IFS= read -r sample_id; do
  aws s3 cp \
    "s3://${COUNTS_BUCKET}/counts/${TISSUE_ID}/${sample_id}.ReadsPerGene.out.tab" \
    "${WORK_DIR}/counts/${sample_id}.ReadsPerGene.out.tab"
done < "${WORK_DIR}/passed_samples.txt"

# Run DESeq2 normalization
Rscript /opt/scripts/stage3_normalize.R \
  --counts-dir "${WORK_DIR}/counts" \
  --sample-list "${WORK_DIR}/passed_samples.txt" \
  --tissue "${TISSUE_ID}" \
  --output-dir "${WORK_DIR}/output" \
  --count-column 4              # Column 4 = unstranded counts from GeneCounts
                                # (or 2/3 for stranded; determined by metadata)

# Upload normalized expression matrix
aws s3 cp "${WORK_DIR}/output/${TISSUE_ID}_normalized_vst.tsv" \
  "s3://${COUNTS_BUCKET}/normalized/${TISSUE_ID}_normalized_vst.tsv"

aws s3 cp "${WORK_DIR}/output/${TISSUE_ID}_normalized_rlog.tsv" \
  "s3://${COUNTS_BUCKET}/normalized/${TISSUE_ID}_normalized_rlog.tsv"

aws s3 cp "${WORK_DIR}/output/${TISSUE_ID}_metadata.json" \
  "s3://${COUNTS_BUCKET}/normalized/${TISSUE_ID}_metadata.json"
```

### 7.3 DESeq2 R Script (stage3_normalize.R — core logic)

```r
library(DESeq2)
library(optparse)

# ... argument parsing ...

# Load count files (STAR GeneCounts column 4 = unstranded)
count_files <- list.files(counts_dir, pattern="*.ReadsPerGene.out.tab",
                          full.names=TRUE)
sample_names <- gsub(".ReadsPerGene.out.tab", "", basename(count_files))

# Read and merge counts (skip first 4 header lines from STAR output)
counts_list <- lapply(count_files, function(f) {
  dat <- read.table(f, sep="\t", header=FALSE, skip=4)
  dat[, c(1, as.integer(count_column))]  # gene_id, count
})

counts_matrix <- Reduce(function(x, y) merge(x, y, by="V1"), counts_list)
rownames(counts_matrix) <- counts_matrix$V1
counts_matrix <- counts_matrix[, -1]
colnames(counts_matrix) <- sample_names

# Build DESeq2 object
coldata <- data.frame(
  row.names = sample_names,
  condition = rep("baseline", length(sample_names))
)
dds <- DESeqDataSetFromMatrix(countData=counts_matrix,
                              colData=coldata,
                              design=~1)   # intercept-only; no groups

# Filter low-count genes: remove genes with <10 counts in ≥90% of samples
keep <- rowSums(counts(dds) >= 10) >= (0.1 * ncol(counts_matrix))
dds <- dds[keep, ]

# Size factor estimation and normalization
dds <- estimateSizeFactors(dds)
vst_mat <- assay(varianceStabilizingTransformation(dds, blind=TRUE))
rlog_mat <- assay(rlog(dds, blind=TRUE))

# Write outputs
write.table(vst_mat,  paste0(output_dir, "/", tissue, "_normalized_vst.tsv"),
            sep="\t", quote=FALSE)
write.table(rlog_mat, paste0(output_dir, "/", tissue, "_normalized_rlog.tsv"),
            sep="\t", quote=FALSE)

# Write metadata JSON
metadata <- list(
  tissue = tissue,
  n_samples = ncol(counts_matrix),
  n_genes_before_filter = nrow(counts(dds)),
  n_genes_after_filter = nrow(vst_mat),
  size_factors = as.list(sizeFactors(dds)),
  normalization_methods = c("VST", "rlog"),
  deseq2_version = as.character(packageVersion("DESeq2")),
  run_date = Sys.time()
)
jsonlite::write_json(metadata, paste0(output_dir, "/", tissue, "_metadata.json"),
                     pretty=TRUE, auto_unbox=TRUE)
```

**Both VST and rlog** are produced: VST is fast and appropriate for large sample counts (N > 30); rlog is preferred for small N but slower. Users of the Atlas can choose based on their downstream analysis needs.

### 7.4 Strandedness Handling

STAR `GeneCounts` produces three count columns:
- Column 2: unstranded
- Column 3: sense strand
- Column 4: antisense strand

The correct column is determined by the SRA metadata (LibraryLayout, experiment protocol). The orchestrator records strandedness in DynamoDB per sample. If samples within a tissue have mixed strandedness (which would indicate a metadata curation problem), Stage 3 logs this as a warning and uses unstranded (column 2) as a safe fallback.

---

## 8. Data Flow & Storage Lifecycle

### 8.1 S3 Bucket Layout

```
s3://atlas-rnaseq-ref/              (reference data, permanent)
  genome/GRCh38.dna.toplevel.fa
  annotations/Ensembl.GRCh38.109.gtf
  star-index/GRCh38_Ensembl109/

s3://atlas-rnaseq-data/             (pipeline outputs)
  fastq/
    {tissue}/
      {sample}_1.fastq.gz           ← 7-day expiry lifecycle rule
      {sample}_2.fastq.gz           ← 7-day expiry lifecycle rule
  counts/
    {tissue}/
      {sample}.ReadsPerGene.out.tab ← KEEP (permanent; ~1 MB each)
  bam/
    {tissue}/
      {sample}.Aligned.sortedByCoord.out.bam  ← 30-day expiry lifecycle
  logs/
    {tissue}/
      {sample}.Log.final.out        ← KEEP (permanent; ~5 KB each)
      {sample}.Log.out              ← 30-day expiry lifecycle
  normalized/
    {tissue}_normalized_vst.tsv     ← KEEP (final output)
    {tissue}_normalized_rlog.tsv    ← KEEP (final output)
    {tissue}_metadata.json          ← KEEP (final output)
  qc/
    sample_manifest.tsv             ← KEEP (all samples, all statuses, mapping rates)
    qc_failed_samples.tsv           ← KEEP (samples removed, with reason)
```

### 8.2 S3 Lifecycle Rules

| Prefix | Expiry | Rationale |
|---|---|---|
| `fastq/*` | 7 days | Stage 1 output consumed by Stage 2; not needed after alignment |
| `bam/*` | 30 days | Useful for QC/debugging for 30 days; too expensive to keep long-term |
| `logs/*/Log.out` | 30 days | Full STAR log; verbose; keep for debugging window |
| `counts/*` | None (permanent) | Core intermediate; needed for rerunning normalization |
| `normalized/*` | None (permanent) | Final atlas output |
| `logs/*/Log.final.out` | None (permanent) | Per-sample QC metrics |
| `qc/*` | None (permanent) | Pipeline audit trail |

### 8.3 Data Volume Estimates

| Data Type | Per Sample | Total (7,250 samples) | Duration |
|---|---|---|---|
| SRA file (at NCBI S3) | 2.3 GB avg (17TB / 7250) | ~17 TB | Source; never in our S3 |
| FASTQ compressed (Stage 1 output) | ~8 GB (≈3× SRA avg) | ~58 TB peak | 7-day lifecycle → 0 |
| BAM (Stage 2, optional) | ~8 GB | ~58 TB | 30-day lifecycle → 0 |
| Gene counts (Stage 2 output) | ~1 MB | ~7 GB | Permanent |
| STAR log (final) | 5 KB | ~37 MB | Permanent |
| Normalized matrices (Stage 3) | 100-500 MB | ~4 GB (20 tissues) | Permanent |

**Peak intermediate storage (S3)**: ~116 TB (FASTQ + BAM simultaneously). With lifecycle rules and staggered processing, the actual peak is much lower — approximately 30-50 TB at any given time depending on batch submission cadence.

**Permanent storage (S3 after completion)**: ~11 GB. At $0.023/GB/month, this is <$1/month ongoing.

---

## 9. Error Handling Strategy

### 9.1 Error Categories & Responses

| Error | Stage | Detection | Response |
|---|---|---|---|
| SRA file not in S3 (wrong accession) | Stage 1 | prefetch exits non-zero | Retry 1× with direct HTTPS; if still fails, mark ERROR; continue other samples |
| Download interrupted (network or Spot) | Stage 1 | Batch job FAILED | Batch automatic retry up to 3×; exponential backoff |
| SRA converts to single-end FASTQ only | Stage 1 | Missing `_2.fastq` file | Mark ERROR "single-end"; log; skip Stage 2 |
| fasterq-dump disk exhaustion | Stage 1 | Exit code 1 + "No space" in stderr | Mark ERROR "disk-full"; alert; increase EBS if systematic |
| STAR OOM (genome index + working set) | Stage 2 | Batch job FAILED (exit 137) | Retry on larger instance (`r5.4xlarge` 128GB); if systematic, investigate |
| STAR malformed input | Stage 2 | STAR error in Log.out | Mark ERROR "malformed-fastq"; sample excluded |
| Spot interruption during Stage 2 | Stage 2 | Batch job FAILED | Batch retry up to 3×; Stage 2 is idempotent (S3 output is overwritten) |
| Low mapping rate (<50%) | Stage 2 | Parsed from Log.final.out | Mark QC_FAILED; record rate in DynamoDB; do NOT fail the job |
| Tissue has <50 QC-passing samples | Stage 3 | Checked before DESeq2 | Produce matrix with warning flag in metadata; proceed anyway |
| DESeq2 convergence failure | Stage 3 | R error | Log full R traceback to S3; mark tissue NORMALIZATION_FAILED; alert |

### 9.2 Retry Configuration (AWS Batch)

```json
{
  "attempts": 3,
  "evaluateOnExit": [
    {
      "onStatusReason": "Host EC2*terminated",
      "action": "RETRY"
    },
    {
      "onReason": "CannotPullContainerError*",
      "action": "RETRY"
    },
    {
      "onExitCode": "1",
      "action": "FAILED"
    }
  ]
}
```

Spot interruptions are retried automatically. Application-level failures (non-zero exit from scripts) are NOT retried at the Batch level — instead, the orchestrator Lambda handles intelligent retry decisions based on the error type logged in DynamoDB.

### 9.3 Dead-Letter Handling

Samples that fail all 3 Batch retries are written to a DynamoDB status of `ERROR`. The orchestrator Lambda does not resubmit ERROR samples automatically. An operator can:
1. Query DynamoDB for `status = ERROR` samples
2. Inspect the error message
3. Fix the underlying issue (e.g., update the SRA accession list)
4. Reset the sample status to `PENDING` via a provided script (`reset_samples.py --status ERROR --tissue liver`)
5. The orchestrator will pick them up on the next poll cycle

---

## 10. Quality Filtering

### 10.1 Mapping Rate Threshold

Primary QC criterion: **≥50% uniquely mapped reads** (from STAR `Log.final.out`).

This threshold is chosen because:
- Human bulk RNA-seq to GRCh38 typically achieves 75-90% unique mapping
- Samples below 50% likely represent non-human contamination, highly degraded RNA, library preparation artifacts, or SRA metadata errors (e.g., non-human sample mislabeled as human)
- ENCODE uses 70% as its threshold; 50% is more permissive to accommodate older or lower-quality public datasets

A secondary criterion: **minimum 500,000 total reads** (from STAR log). Samples with very few reads produce unreliable count estimates.

### 10.2 QC Decision Point in Workflow

```
Stage 2 completes → mapping rate written to DynamoDB
                          ↓
Orchestrator Lambda evaluates:
  mapping_rate_pct ≥ 50 AND total_reads ≥ 500000 → status = PASSED
  otherwise                                        → status = QC_FAILED
                                                     (reason written to DynamoDB)
```

QC filtering happens in the orchestrator (Python), not in the container script. This means the threshold can be changed and reapplied to existing alignment results without rerunning STAR — just reset ALIGNED samples back through the QC evaluation.

### 10.3 QC Report Output

After all samples in a tissue are processed, the orchestrator writes a QC report:

```
s3://atlas-rnaseq-data/qc/sample_manifest.tsv:
  sample_id, tissue_id, status, mapping_rate_pct, total_reads, error_message

s3://atlas-rnaseq-data/qc/qc_summary.json:
  {
    "liver": {
      "submitted": 387,
      "downloaded": 380,
      "aligned": 375,
      "qc_passed": 312,
      "qc_failed": 63,
      "qc_failed_reasons": {
        "low_mapping_rate": 58,
        "low_read_count": 5
      },
      "median_mapping_rate_pct": 83.4
    },
    ...
  }
```

This report is the primary instrument for deciding whether to expand or contract the target SRA accession list for a given tissue.

---

## 11. Cost Estimation

### 11.1 Compute Costs

Spot pricing for us-east-1 as of early 2026 (estimates):

| Stage | Instance | Spot Price | Avg Runtime | Samples | Total |
|---|---|---|---|---|---|
| Stage 1 (Download + FASTQ) | m5.2xlarge | ~$0.10/hr | 45 min | 7,250 | **~$544** |
| Stage 2 (STAR Alignment) | r5.2xlarge | ~$0.15/hr | 60 min | 7,250 | **~$1,088** |
| Stage 3 (DESeq2 Norm) | r5.xlarge OD | $0.252/hr | 90 min | 20 tissues | **~$13** |
| Index build (one-time) | r5.4xlarge OD | $1.008/hr | 2.5 hr | 1 | **~$3** |

**Total compute (Spot for Stages 1-2): ~$1,648**

With Spot interruption overhead (estimate 5% of jobs need one retry): +$82

**Realistic compute total: ~$1,730**

On-Demand equivalent (if Spot is avoided): ~$6,200

### 11.2 Storage Costs

| Resource | Size | Price | Duration | Total |
|---|---|---|---|---|
| FSx for Lustre (STAR index) | 1.2 TB min | $0.14/GB/month | 3 weeks | **~$130** |
| S3 intermediate (FASTQ, 7-day lifecycle) | ~50 TB peak-average | $0.023/GB/month | ~3 weeks rolling | **~$800** |
| S3 BAM (30-day lifecycle) | ~50 TB | $0.023/GB/month | ~4 weeks | **~$1,150** |
| S3 permanent (counts, logs, output) | ~11 GB | $0.023/GB/month | Ongoing | **<$1/month** |
| Reference data (S3) | ~32 GB | $0.023/GB/month | Ongoing | **<$1/month** |
| EBS (scratch, per job lifecycle) | 200 GB × N parallel | $0.08/GB/month | Per-job | **~$150** |

**Note**: BAM storage is optional. If BAMs are not needed, eliminate the 30-day BAM prefix and save ~$1,150. Replace `--outSAMtype BAM SortedByCoordinate` with `--outSAMtype None` in Stage 2.

### 11.3 Data Transfer Costs

| Transfer | Cost |
|---|---|
| NCBI SRA → EC2 (same region, us-east-1) | **$0** (NCBI S3 bucket is public in same region) |
| EC2 → S3 (FASTQ, counts, logs) | **$0** (no charge for EC2 to S3 in same region) |
| FSx → EC2 (STAR index reads) | **$0** (intra-VPC) |
| S3 → users (final output download) | ~$0.09/GB × 4 GB = **~$0.36** |

### 11.4 Total Cost Summary

| Category | Cost |
|---|---|
| Compute (Spot) | $1,730 |
| Storage (S3 intermediates) | $1,950 |
| FSx for Lustre | $130 |
| EBS scratch | $150 |
| Misc (Lambda, DynamoDB, CloudWatch) | ~$50 |
| **Total (without BAMs)** | **~$2,010** |
| **Total (with BAMs)** | **~$3,160** |

**Recommendation**: Run without BAMs ($2,010). BAMs can be regenerated from SRA+FASTQ if needed for specific samples. The savings of ~$1,150 are substantial relative to the total.

### 11.5 Cost Optimization Opportunities

1. **Fargate for Stage 1**: fasterq-dump is CPU-bound and low-memory. AWS Fargate Spot could reduce Stage 1 cost by ~40% vs EC2 Spot for some instance families.
2. **S3 Intelligent-Tiering for counts/logs**: Since counts may not be accessed after normalization, move to IA tier after 30 days. Saves ~40% on storage for these objects.
3. **Parallelism tuning**: Running 200 Stage 1 jobs simultaneously requires only ~5 days for all downloads. Reducing to 100 simultaneous doubles the wall-clock time but has identical compute cost.

---

## 12. Testing Approach

### 12.1 Phase 0 — Unit Testing of Scripts

Before any AWS resources are used:

**Stage 1 script unit tests:**
- Test `update_status.py` with a DynamoDB local mock (DynamoDB Local via Docker)
- Verify FASTQ validation logic: provide a test .sra file with known properties
- Test error path: simulate missing `_2.fastq` → verify ERROR status update

**Stage 2 script unit tests:**
- Test mapping rate parsing: feed known Log.final.out files with different rates
- Verify STAR command construction (dry-run mode: `--runMode alignReads --readFilesIn /dev/null ... --outSAMtype None`)

**Stage 3 R script unit tests (testthat):**
- Test with synthetic count matrix (small toy dataset: 100 genes × 10 samples)
- Verify low-count gene filtering logic
- Verify metadata JSON schema output

### 12.2 Phase 1 — Micro Test (2 tissues × 5 samples = 10 samples)

Select 5 SRA accessions per tissue for 2 tissues (e.g., liver and brain). Choose accessions with:
- Small SRA files (<500 MB each) for fast turnaround
- Known mapping rates from published studies (to validate our pipeline matches expected rates)

**Goal**: Validate the full pipeline from DynamoDB initialization through normalized output in <4 hours.

**Checklist:**
- [ ] All 10 samples reach PASSED status
- [ ] Gene count files produced for all 10 samples
- [ ] Mapping rates within 10% of published rates for the same samples
- [ ] DESeq2 produces normalized matrices for both tissues
- [ ] S3 lifecycle rules correctly tag FASTQ files
- [ ] DynamoDB state table accurately reflects terminal states
- [ ] CloudWatch logs show complete execution traces

### 12.3 Phase 2 — Pilot Run (2 tissues × 400 samples each)

**Goal**: Validate at scale for 2 tissues, stress-test error handling, and calibrate cost estimates.

Run the pipeline at full scale for 2 representative tissues (e.g., liver, brain). This validates:
- Batch concurrency and queue depth behavior at 400 simultaneous jobs
- Spot interruption recovery (statistically expected ~5-10 interruptions)
- QC failure rate (expected 15-25% of samples fail mapping rate threshold)
- FSx Lustre performance under concurrent read load from 150 STAR jobs
- Actual runtime vs. estimate (key for cost validation)

**Success criteria**:
- ≥75% of submitted samples reach PASSED
- Normalized matrices produced for both tissues with N_passed ≥ 100
- Total cost for 800 samples ≤ $250 (scales linearly from full-run estimate)
- Wall-clock time for 800 samples ≤ 8 hours

### 12.4 Phase 3 — Full Production Run

After Phase 2 succeeds, run all 20 tissues with no changes to pipeline configuration.

**Canary approach**: Submit the 20 tissues in waves of 5, with a 30-minute hold between waves to catch systematic failures early.

### 12.5 Reproducibility Test

A critical test: re-run normalization for one tissue (without re-running alignment) by resetting only Stage 3 and feeding the same count files. The normalized output must be **bit-for-bit identical** (DESeq2 uses a deterministic algorithm when `set.seed()` is called in the R script). This validates that the pipeline is reproducible.

---

## 13. Maintainability Analysis

This section provides the lens-focused assessment requested: modularity, reusability, analysability, and testability.

### 13.1 Modularity Assessment

**Strong modular boundaries:**

| Boundary | Coupling Type | Strength |
|---|---|---|
| Stage 1 ↔ Stage 2 | S3 objects (FASTQ.gz) | Loose: well-defined file format, independent container images |
| Stage 2 ↔ Stage 3 | S3 objects (ReadsPerGene.out.tab) | Loose: STAR output format is a versioned standard |
| All stages ↔ State | DynamoDB (string status fields) | Loose: any stage can be rerun without affecting others |
| Orchestrator ↔ Compute | Batch job submission (JSON event) | Loose: container logic is fully opaque to orchestrator |
| Scripts ↔ Containers | S3-hosted scripts pulled at startup | Loose: scripts updated without container rebuild |

**Weak modular boundaries (risks):**

1. **STAR version ↔ Index format**: STAR index built by version X can only be used by the same version X. If the container is upgraded to STAR 2.7.12, the entire index must be rebuilt. This creates a hidden coupling between container version and reference data.

2. **GTF annotation ↔ Count column schema**: The `ReadsPerGene.out.tab` gene list is determined by the GTF file used for index building. If the GTF is updated (e.g., Ensembl 110 → 111), old count files and new count files have different gene sets. This breaks normalization if samples from different GTF versions are mixed.

3. **Strandedness ↔ Count column selection**: The column of `ReadsPerGene.out.tab` used (column 2, 3, or 4) is determined by experiment metadata. If metadata is wrong, counts are incorrect but the pipeline produces no error. This is a semantic coupling not enforced by the file schema.

### 13.2 Reusability Assessment

| Component | Reusability | Notes |
|---|---|---|
| Stage 1 container | High | Any SRA-based pipeline can reuse `stage1-download` image |
| Stage 2 container | High | STAR container is standard; reusable for any STAR-based RNA-seq pipeline |
| Stage 3 container | Medium | DESeq2 R container is standard; normalization script is specific to this pipeline's input format |
| DynamoDB schema | Medium | The status state machine is general enough for multi-stage bioinformatics pipelines |
| Orchestrator Lambda | Low | The orchestrator is tightly coupled to this specific 3-stage structure |
| `update_status.py` | High | Generic DynamoDB state updater; reusable across pipeline stages |

**Opportunity**: The orchestrator Lambda could be parameterized with a stage graph description (JSON config) to become a reusable multi-stage batch pipeline manager. This would be a meaningful refactoring investment if the team expects to run other multi-tissue omics pipelines.

### 13.3 Analysability Assessment

**What is easy to analyze:**
- DynamoDB table provides a real-time, queryable view of all 7,250 samples by status
- Per-sample STAR `Log.final.out` files provide detailed alignment statistics
- The `qc_summary.json` aggregates QC outcomes per tissue
- CloudWatch Logs Insights can query across all Batch job logs by tissue/sample

**What is hard to analyze:**
- **Batch job attribution**: CloudWatch logs for AWS Batch jobs do not automatically include `SAMPLE_ID` unless the script explicitly prefixes log lines with it. If this is not enforced, diagnosing failures requires correlating Batch job IDs with DynamoDB records.
- **Cross-stage timing**: There is no automatic trace linking Stage 1 and Stage 2 for the same sample. Adding AWS X-Ray tracing or embedding a correlation ID in all log lines would close this gap.

**Recommendation**: Mandate that all container scripts prepend `[SAMPLE_ID=${SAMPLE_ID}]` to every log line written to stdout/stderr. This makes CloudWatch Logs Insights queries like `filter @message like /SRR12345678/` work across all three stages.

### 13.4 Testability Assessment

| Component | Testability | Current Design |
|---|---|---|
| Stage 1 script | High | Stateless bash + Python; inputs/outputs are files and DynamoDB; mockable |
| Stage 2 STAR alignment | Medium | STAR itself is not unit-testable; testable via small reference genome (1 chr) |
| Stage 3 DESeq2 script | High | Pure R function with synthetic count matrix inputs; `testthat` compatible |
| Orchestrator Lambda | High | Can be unit-tested by mocking DynamoDB and Batch API calls |
| End-to-end | Medium | Requires actual AWS infrastructure (no offline simulation of S3 + Batch + FSx) |

**Key testability gap**: STAR alignment cannot be tested without the 28 GB genome index. For integration testing, a **reduced reference genome** (e.g., only chr22, ~50 MB) should be provided in the test environment. This allows Stage 2 to complete in ~30 seconds during CI, producing correct (if genomically incomplete) count files.

The test `GRCh38_chr22_index/` S3 prefix should be maintained alongside the production index for this purpose.

---

## 14. Identified Coupling Risks & Mitigations

### 14.1 STAR Version ↔ Genome Index

**Risk**: STAR index format is version-locked. Upgrading STAR (for bug fixes or performance improvements) requires re-indexing the entire genome (2.5 hours, one-time compute cost).

**Mitigation**:
- Store STAR index with a version-tagged S3 prefix: `star-index/GRCh38_Ensembl109_STAR2711b/`
- The Stage 2 Batch job definition references this prefix as an environment variable (`STAR_INDEX_S3_PREFIX`)
- When upgrading STAR, build a new index into a new prefix; update only the environment variable in the Batch job definition — no pipeline code changes required
- Both old and new indices can coexist in S3 (28 GB × 2 versions = $1.50/month) during transition

### 14.2 GTF Annotation Version ↔ Gene Counts Schema

**Risk**: Gene IDs in `ReadsPerGene.out.tab` are determined by the GTF. If the GTF is updated between runs, the gene sets will differ, breaking cross-tissue or cross-run comparisons.

**Mitigation**:
- Lock GTF version explicitly in the index prefix: `star-index/GRCh38_Ensembl109_STAR2711b/`
- Record `ensembl_version: "109"` in the normalization metadata JSON
- Document that mixing annotation versions requires a recount step; provide a recount script that re-runs Stage 2 with the new GTF for affected samples
- Treat an annotation upgrade as equivalent to a schema migration: it requires reprocessing all samples

### 14.3 Strandedness Metadata Correctness

**Risk**: If SRA metadata incorrectly reports strandedness (common for older submissions), the wrong count column is used in Stage 3. The pipeline produces no error — only silently wrong counts.

**Mitigation**:
- Run an automated strandedness inference check using `RSeQC infer_experiment.py` on a random subset of reads for each sample (add to Stage 2 as an optional step)
- Compare inferred strandedness to SRA metadata; flag discrepancies in DynamoDB (`strandedness_warning = true`)
- In Stage 3, treat samples with strandedness warnings as `unstranded` (column 2) and record this in metadata
- Document the known failure mode so downstream users of the Atlas understand the caveat

### 14.4 Orchestrator Lambda as Monolithic Controller

**Risk**: The orchestrator Lambda currently implements all coordination logic: QC evaluation, stage transition, tissue aggregation logic, error escalation. As the pipeline evolves (new QC steps, new output formats, additional normalization methods), the orchestrator grows into a controller monolith.

**Mitigation**:
- Factor the orchestrator into three single-responsibility modules:
  - `sample_state_machine.py` — per-sample status transitions
  - `tissue_aggregator.py` — per-tissue readiness checks
  - `batch_submitter.py` — Batch job submission logic
- Each module is independently unit-testable and deployable as a separate Lambda function
- The EventBridge rule triggers `batch_submitter.py`; state transitions are event-driven via DynamoDB Streams → Lambda

### 14.5 FSx for Lustre as Single Point of Failure

**Risk**: All 150 concurrent STAR jobs read the genome index from the same FSx filesystem. An FSx availability event would stall all alignment jobs simultaneously.

**Mitigation**:
- FSx for Lustre is deployed in a specific AZ; Batch compute environment is constrained to the same AZ (avoiding cross-AZ latency and failure isolation issues)
- If FSx is unavailable for > 10 minutes (CloudWatch alarm), automatically fall back to S3 direct download mode (controlled by an environment variable `INDEX_SOURCE=s3` vs `INDEX_SOURCE=fsx`)
- The fallback adds 5 min per job but allows work to continue
- FSx has a 99.9% SLA; expected annual downtime is <9 hours

### 14.6 Per-Sample Scratch Disk Sizing

**Risk**: SRA files are selected in the range 200 MB–30 GB (compressed). A 30 GB SRA file expands to ~90 GB FASTQ. The EBS volume must accommodate the worst-case size, but most samples will not use it — paying for provisioned but unused capacity.

**Mitigation**:
- Record compressed SRA size per sample in DynamoDB (obtainable from SRA metadata before download)
- Use the `sra_size_gb` field to select the appropriate EBS volume size when submitting Batch jobs
- Provide three job definition variants: `atlas-align-small` (50 GB EBS, <2 GB SRA), `atlas-align-medium` (150 GB EBS, 2-10 GB SRA), `atlas-align-large` (350 GB EBS, 10-30 GB SRA)
- The orchestrator selects the correct variant based on `sra_size_gb` in DynamoDB

---

## Appendix A — Tissue Types Reference

The 20 target tissue types (consistent with GTEx v8 tissue classification):

| # | Tissue | Expected Samples (post-QC) |
|---|---|---|
| 1 | Brain (cortex) | 100–200 |
| 2 | Brain (cerebellum) | 100–200 |
| 3 | Heart (left ventricle) | 100–200 |
| 4 | Liver | 100–200 |
| 5 | Kidney (cortex) | 100–200 |
| 6 | Lung | 100–200 |
| 7 | Skeletal muscle | 100–200 |
| 8 | Whole blood | 100–200 |
| 9 | Skin | 100–200 |
| 10 | Colon (sigmoid) | 100–200 |
| 11 | Small intestine (terminal ileum) | 100–200 |
| 12 | Stomach | 100–200 |
| 13 | Pancreas | 100–200 |
| 14 | Thyroid | 100–200 |
| 15 | Ovary | 100–200 |
| 16 | Testis | 100–200 |
| 17 | Placenta | 100–200 |
| 18 | Adipose tissue | 100–200 |
| 19 | Spleen | 100–200 |
| 20 | Lymph node | 100–200 |

---

## Appendix B — AWS Infrastructure Checklist

```
□ S3 Buckets
  □ atlas-rnaseq-ref          (versioning enabled, lifecycle: none)
  □ atlas-rnaseq-data         (versioning disabled, lifecycle rules configured)

□ IAM Roles
  □ atlas-batch-job-role      (S3 read/write, DynamoDB read/write)
  □ atlas-orchestrator-role   (Batch submit, DynamoDB read/write, FSx describe)
  □ atlas-ecr-build-role      (ECR push for container builds)

□ Networking
  □ VPC with private subnets in us-east-1a, us-east-1b
  □ VPC endpoints: S3, DynamoDB, ECR, Batch (avoids NAT Gateway costs)
  □ NAT Gateway for outbound HTTPS (SRA metadata, package installs)

□ ECR Repositories
  □ atlas-pipeline/stage1-download
  □ atlas-pipeline/stage2-align
  □ atlas-pipeline/stage3-normalize

□ AWS Batch
  □ Compute Environment: atlas-ce-download (Spot, m5.2xlarge, max 200 vCPU × 8 = 1600 vCPU)
  □ Compute Environment: atlas-ce-align (Spot, r5.2xlarge, max 150 vCPU × 8 = 1200 vCPU)
  □ Compute Environment: atlas-ce-norm (On-Demand, r5.xlarge, max 20 vCPU × 4 = 80 vCPU)
  □ Job Queues: atlas-download, atlas-align, atlas-norm
  □ Job Definitions: stage1, stage2 (×3 sizes), stage3
  □ Launch Templates: scratch disk sizing per job definition variant

□ DynamoDB
  □ Table: atlas_samples (PK: sample_id, SK: tissue_id)
  □ GSI: by_status_and_tissue (GSI PK: tissue_id, GSI SK: status) for orchestrator queries

□ FSx for Lustre
  □ Filesystem in same AZ as Batch compute environments
  □ Linked to s3://atlas-rnaseq-ref/star-index/ prefix
  □ Hydrate trigger: submit a one-time Batch job that reads the index on first setup

□ Monitoring
  □ CloudWatch Log Groups: /aws/batch/job/atlas-{stage1,stage2,stage3}
  □ CloudWatch Alarms: FSx unavailable, Batch job failure rate > 20%, DynamoDB throttling
  □ SNS Topic: atlas-pipeline-alerts → email/Slack

□ Scripts S3 Prefix
  □ s3://atlas-rnaseq-ref/scripts/stage1_entrypoint.sh
  □ s3://atlas-rnaseq-ref/scripts/stage2_entrypoint.sh
  □ s3://atlas-rnaseq-ref/scripts/stage3_entrypoint.sh
  □ s3://atlas-rnaseq-ref/scripts/stage3_normalize.R
  □ s3://atlas-rnaseq-ref/scripts/update_status.py
  □ s3://atlas-rnaseq-ref/scripts/get_passed_samples.py
```

---

## Appendix C — Pipeline Initialization

Before the first sample runs, the following initialization sequence must be executed:

```bash
# 1. Populate DynamoDB with sample manifest
python3 init_pipeline.py \
  --sample-manifest tissues_list.txt \   # SRR accessions + tissue assignments
  --table atlas_samples

# 2. Build STAR index (one-time, submit as a single Batch job)
aws batch submit-job \
  --job-name "build-star-index" \
  --job-queue atlas-align \
  --job-definition atlas-build-index

# 3. Hydrate FSx Lustre from S3 (trigger data repository import)
aws fsx create-data-repository-task \
  --file-system-id fs-xxxx \
  --type IMPORT_METADATA_ON_CREATE \
  --paths ["star-index/GRCh38_Ensembl109_STAR2711b/"]

# 4. Start orchestrator EventBridge rule
aws events enable-rule --name atlas-orchestrator-schedule
```

The orchestrator then drives the pipeline to completion autonomously, with human intervention required only when the `ERROR` count exceeds a configurable threshold (default: 10% of submitted samples for a tissue).
