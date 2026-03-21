# Merged Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas — Implementation Plan

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Critical Review of Existing Scripts](#2-critical-review-of-existing-scripts)
3. [Architecture Overview](#3-architecture-overview)
4. [Pipeline Orchestration](#4-pipeline-orchestration)
5. [Resource Management](#5-resource-management)
6. [STAR Index Distribution](#6-star-index-distribution)
7. [Per-Stage Implementation Details](#7-per-stage-implementation-details)
8. [Data Flow and Storage Lifecycle](#8-data-flow-and-storage-lifecycle)
9. [Quality Filtering](#9-quality-filtering)
10. [Error Handling and Fault Tolerance](#10-error-handling-and-fault-tolerance)
11. [Security, IAM, and Compliance](#11-security-iam-and-compliance)
12. [Cost Estimation](#12-cost-estimation)
13. [Bottleneck Analysis and Scalability](#13-bottleneck-analysis-and-scalability)
14. [Testing Approach](#14-testing-approach)
15. [Infrastructure as Code](#15-infrastructure-as-code)
16. [Operational Runbook](#16-operational-runbook)
17. [Risks, Weaknesses, and Alternatives](#17-risks-weaknesses-and-alternatives)
18. [Implementation Timeline](#18-implementation-timeline)

---

## 1. Executive Summary

This plan describes a scalable AWS pipeline to uniformly process ~7,250 RNA-seq samples from 20 human tissue types into normalized gene expression matrices (a Transcriptomics Atlas). The pipeline uses AWS Batch with Spot Instances for per-sample parallelism, S3 for durable storage, and Docker containers for reproducibility. All resources deploy in **us-east-1**, co-located with NCBI SRA data on S3, to eliminate cross-region data transfer costs.

The pipeline has three logical stages: (1) SRA download and FASTQ conversion, (2) STAR alignment with gene counting, and (3) DESeq2 normalization per tissue. Stages 1–2 are combined into a single atomic Batch job per sample to avoid persisting large intermediate FASTQ files to S3. Stage 3 runs once per tissue type after all samples in that tissue complete.

**Estimated cost: $750–$1,100** using Spot pricing (including storage, testing, and safety margin). **Estimated wall time: ~30–40 hours** with ~100 concurrent workers.

**Critical finding**: The existing SLURM scripts contain fundamental errors (STAR invoked in single-cell mode, missing gene annotations, wrong DESeq2 import method) that must be corrected — this migration is effectively building and validating a new pipeline, not porting an existing one. [Source: critical-review]

---

## 2. Critical Review of Existing Scripts

Before migrating to AWS, the existing SLURM scripts contain **several serious errors** that must be corrected. The AWS pipeline must use corrected tool invocations — do NOT blindly translate the existing scripts. [Source: critical-review]

### 2.1 STAR Alignment Script (`star/star.slurm`) — Wrong Mode

The script invokes STAR with `--soloType CB_UMI_Simple --soloCBwhitelist None`, which is **single-cell RNA-seq mode**. This is fundamentally wrong for bulk RNA-seq data. Additionally, `--quantMode GeneCounts` is **missing**, so STAR produces only BAM files — making downstream gene-level normalization impossible.

**Corrected command:**
```bash
STAR --runThreadN 8 \
     --genomeDir "$INDEX" \
     --readFilesIn sample_R1.fastq sample_R2.fastq \
     --quantMode GeneCounts \
     --outSAMtype None \
     --outFileNamePrefix STAR_${SAMPLE_ID}_
```

### 2.2 STAR Index Generation (`star/star_index.slurm`) — Missing GTF Annotations

The index generation command lacks `--sjdbGTFfile`, meaning the genome index has **no gene annotation**. Without annotations baked into the index, STAR cannot produce meaningful gene-level counts via `--quantMode GeneCounts`.

**Corrected command:**
```bash
STAR --runMode genomeGenerate \
     --runThreadN 16 \
     --genomeDir "$INDEX" \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.primary_assembly.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.110.gtf \
     --sjdbOverhang 100
```

**Use `primary_assembly.fa`**, not `toplevel.fa`. The toplevel file includes haplotype scaffolds and unlocalized contigs that inflate index size, cause multi-mapping ambiguity, and are not useful for gene-level quantification.

### 2.3 SRA Download (`sra/sra.slurm`) — Outdated Tool

The script uses `fastq-dump --split-files`, which is **single-threaded and deprecated** in favor of `fasterq-dump`. For 7,250 samples, this would dramatically increase download wall time.

### 2.4 DESeq2 Script — Uses Salmon, Not STAR Counts

The R script uses `tximport` to import **Salmon** quantification files (`quant.sf`), not STAR `ReadsPerGene.out.tab` files. The pipeline must use `DESeqDataSetFromMatrix()` with STAR's count matrix instead.

### 2.5 Memory Allocation — Wildly Inconsistent

- SRA download: 80 GB RAM allocation — **excessive** (4–8 GB is sufficient).
- STAR alignment: 180 GB — **far more than needed**. Human genome STAR alignment requires ~32–38 GB for the index plus working memory; 64 GB is sufficient.

### 2.6 Read File Order

The original `star.slurm` reads `_2.fastq` then `_1.fastq` (reversed). For standard paired-end alignment, `_1.fastq` (R1) should come first. [Source: maintainability]

---

## 3. Architecture Overview

### 3.1 Selected Architecture: AWS Batch + Step Functions + S3

```
┌─────────────────────────────────────────────────────────────┐
│                    AWS Step Functions                        │
│         (orchestrate per-tissue and per-sample flow)        │
└──────────┬──────────────────┬───────────────────────────────┘
           │                  │
    ┌──────▼──────┐    ┌─────▼──────┐
    │  Stage 1+2  │    │  Stage 3   │
    │  AWS Batch  │    │  AWS Batch │
    │  Download + │    │  DESeq2    │
    │  STAR Align │    │  Normalize │
    │ (per sample)│    │(per tissue)│
    └──────┬──────┘    └─────┬──────┘
           │                  │
    ┌──────▼──────────────────▼───────────────────────────────┐
    │                     Amazon S3                            │
    │   s3://atlas-pipeline/{reference,counts,logs,normalized} │
    └──────────────────────────┬───────────────────────────────┘
                               │
    ┌──────────────────────────▼───────────────────────────────┐
    │                   Amazon DynamoDB                         │
    │        (sample tracking, status, QC metadata)            │
    └──────────────────────────────────────────────────────────┘
```

### 3.2 Why AWS Batch (Not Alternatives)?

| Alternative | Why Not |
|---|---|
| **AWS Lambda** | 15-minute timeout, 10 GB memory limit — STAR needs 38+ GB RAM and 15–45 min per sample |
| **ECS Fargate** | Max 120 GB memory (sufficient) but no Spot pricing model as flexible as EC2 Spot; limited to 200 GB ephemeral storage |
| **EKS (Kubernetes)** | Substantially more operational complexity; no clear advantage for a batch workload |
| **AWS ParallelCluster** | Closest to existing SLURM approach; viable but less cloud-native than Batch |

**Alternative strongly worth evaluating — Nextflow on AWS Batch**: Nextflow is the de facto standard for bioinformatics pipelines and has native AWS Batch integration. The nf-core community has a validated RNA-seq pipeline (`nf-core/rnaseq`) that is battle-tested on thousands of samples. If the team has Nextflow experience, this is arguably the better choice. See Section 17.2 for detailed discussion. [Source: critical-review]

**Decision**: Use **AWS Batch** for compute with **Step Functions** for orchestration. This provides a cloud-native solution with managed scaling, retry logic, and Spot instance support without requiring Nextflow expertise.

### 3.3 Why Combined Stage 1+2 Per Sample

Stages 1 (download/convert) and 2 (STAR alignment) are combined into a **single Batch job per sample** because: [Source: critical-review]
- **Avoids persisting large FASTQ files to S3**: FASTQ files are 3–10x larger than compressed SRA files. Writing ~58 TB of FASTQ to S3 and reading it back adds ~$200+ in request costs and significant wall time.
- **Simpler error handling**: One job succeeds or fails atomically.
- **Reduces S3 PUT/GET operations**: Eliminates ~14,500 S3 operations for FASTQ transfer.

**Trade-off**: If downloads fail frequently but alignment rarely does, splitting would allow retrying only the failed stage. However, SRA download from within us-east-1 (using the S3-hosted SRA mirror) should be highly reliable, making the combined approach acceptable. [Source: critical-review]

### 3.4 Region

Deploy in **us-east-1** — same region as NCBI SRA data on S3 (`s3://sra-pub-run-odp/`). This eliminates data transfer costs for SRA downloads and minimizes latency.

---

## 4. Pipeline Orchestration

### 4.1 Job Dependencies

```
For each tissue (20 tissues):
  For each sample (up to 400 samples):
    Stage 1+2: Download + FASTQ conversion + STAR alignment + gene counting
  Stage 3: DESeq2 normalization (runs after ALL passing samples in this tissue complete)
```

### 4.2 Step Functions State Machine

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
                  "Retry": [
                    {
                      "ErrorEquals": ["States.TaskFailed"],
                      "MaxAttempts": 3,
                      "BackoffRate": 2,
                      "IntervalSeconds": 60
                    }
                  ],
                  "Catch": [
                    {
                      "ErrorEquals": ["States.ALL"],
                      "Next": "RecordFailure"
                    }
                  ],
                  "End": true
                },
                "RecordFailure": {
                  "Type": "Task",
                  "Resource": "arn:aws:lambda:...:recordFailure",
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

**Concurrency control**: Limit to ~50 concurrent Batch jobs per tissue (up to ~250 total) to avoid overwhelming Spot capacity and NCBI download throttling. AWS Batch compute environment `maxvCpus` provides a secondary ceiling. Fair-share scheduling policy ensures equal weight across tissue types to prevent any single tissue from monopolizing the fleet. [Source: maintainability]

### 4.3 Sample Manifest

Maintain a DynamoDB table tracking sample state, plus a version-controlled manifest CSV as the input contract:

**DynamoDB table: `atlas-sample-tracking`**

| Attribute | Type | Description |
|-----------|------|-------------|
| `accession` (PK) | String | SRA accession (SRRxxxxxxx) |
| `tissue` (SK) | String | Tissue type |
| `status` | String | `pending | in_progress | completed | failed | filtered` |
| `mapping_rate` | Number | Uniquely mapped reads % |
| `total_reads` | Number | Input read count |
| `qc_pass` | Boolean | Whether sample passed QC thresholds |
| `error_message` | String | Error details if failed |
| `retry_count` | Number | Number of retries attempted |
| `config_version` | String | Quality config version used |
| `timestamp` | String | ISO 8601 timestamp |

The manifest CSV is the single source of truth for input selection. Adding tissues, removing samples, or changing selection criteria requires editing only the manifest — no pipeline code changes. [Source: maintainability]

---

## 5. Resource Management

### 5.1 Instance Sizing

| Stage | vCPUs | RAM | Instance Types | Justification |
|---|---|---|---|---|
| Stage 1+2 (combined) | 8 | 64 GB | `r6i.2xlarge, r6a.2xlarge, r5.2xlarge, r5a.2xlarge, r5n.2xlarge` | STAR index (~32 GB) + working memory (~10 GB) + fasterq-dump + OS. 8 threads is STAR's sweet spot. Multiple families for Spot resilience. |
| Stage 3 (DESeq2) | 4 | 32 GB | `r6i.xlarge, r6a.xlarge` | DESeq2 normalization of 100–200 samples is memory-moderate; 32 GB is ample |
| Index generation (one-time) | 16 | 64 GB | `r6i.4xlarge` | One-time job; faster with more threads |

**Why 64 GB, not 128 GB**: STAR's genome index for GRCh38 primary assembly is ~26–32 GB. During alignment with 8 threads, peak usage is typically 35–42 GB. 64 GB provides ~50% headroom. The original SLURM scripts allocate 180 GB, but this is over-provisioned for dedicated instances. If alignment OOMs, the retry strategy escalates to `r6i.4xlarge` (128 GB). [Source: critical-review]

**Why 8 vCPUs, not 16**: The original SLURM `--runThreadN 8` in `star_index.slurm` suggests 8 threads is the intended parallelism. 8 physical cores on AMD EPYC provide the best throughput-per-dollar for STAR. Using 16 threads provides diminishing returns. [Source: maintainability]

### 5.2 Spot Instance Strategy

- Use **Spot Instances** for all compute jobs (Stages 1–3).
- Configure AWS Batch compute environment with **allocation strategy: SPOT_CAPACITY_OPTIMIZED** to minimize interruptions.
- Set a **Spot price cap at 60% of On-Demand** to balance savings vs. availability.
- Configure **5+ instance families** per compute environment to increase Spot availability.
- Enable **Batch retry strategy** (max 3 retries) to handle Spot interruptions transparently.
- After 3 Spot failures for the same job, fall back to **On-Demand** to guarantee completion. [Source: performance]

**Risk**: During high-demand periods, Spot availability for memory-optimized instances may be limited. Mitigation: include general-purpose instances like `m6i.4xlarge` (64 GB RAM, 16 vCPUs) as fallback — they cost more per GB of RAM but are more available.

**EC2 Spot vCPU quota**: The default Spot vCPU quota in us-east-1 is 640. This pipeline needs up to ~2,000 vCPUs. **Request a quota increase to 5,000+ before starting.** [Source: performance]

### 5.3 Storage Provisioning per Worker

Each Batch compute instance includes an EBS volume configured via launch template:

| Parameter | Value | Rationale |
|---|---|---|
| Volume type | gp3 | Cost-effective with configurable throughput |
| Size | 500 GB | Worst-case: 30 GB SRA + 150 GB FASTQ + 50 GB STAR tmp + headroom |
| Throughput | 500 MiB/s | Supports parallel fasterq-dump and STAR I/O |
| IOPS | 3,000 | Default gp3, sufficient for sequential workload |

**Sizing rationale**: The largest SRA files (30 GB compressed) can expand to ~150 GB+ FASTQ. With STAR's temporary files, peak local disk usage can reach ~230 GB. 500 GB provides safe headroom. For the median sample (~2.3 GB SRA), actual usage is ~50–80 GB. [Source: maintainability]

Workers use local scratch space (`/scratch`) and clean up on exit. The EBS volume persists across jobs on the same instance — no per-job volume provisioning overhead. A `trap cleanup EXIT` handler ensures cleanup even on failure. [Source: maintainability]

```bash
cleanup() {
    rm -rf "${SCRATCH}" 2>/dev/null || true
}
trap cleanup EXIT
```

---

## 6. STAR Index Distribution

The STAR genome index for GRCh38 primary assembly is ~26–32 GB. Every alignment worker needs this index.

### 6.1 Recommended Strategy: S3 Download at Job Start with Instance-Level Caching

1. Build the index once and upload to `s3://atlas-pipeline/reference/star_index/`.
2. Each Stage 1+2 job checks if the index already exists on local EBS (from a previous job on the same instance). If not, it copies the ~30 GB index from S3 to local EBS (~60 seconds at 500 MB/s within us-east-1).
3. STAR reads the index from local EBS with `--genomeLoad NoSharedMemory` (default).

**Instance-level caching optimization**: AWS Batch reuses EC2 instances across jobs by default. The STAR index is stored outside the per-sample scratch directory (at `/scratch/star_index/`) and persists between jobs on the same instance. The orchestrator script checks for the index before downloading: if a previous job already downloaded it, the ~60-second overhead is eliminated for subsequent jobs. With ~7,250 jobs across ~100 instances, approximately 7,150 jobs skip the download entirely. [Source: performance — addresses the 30 GB × 7,250 = 218 TB of redundant S3 transfer]

**Rationale** [Source: performance]:
- Eliminates EFS entirely, saving ~$240 in provisioned throughput costs.
- The 60-second overhead is per-instance (not per-job, thanks to caching), making it negligible.
- S3 within-region transfer is free and scales to arbitrary concurrency.
- Simpler than AMI management (no custom AMI lifecycle, no region-specific AMI IDs).

### 6.2 Alternatives Considered

| Alternative | Why Not |
|---|---|
| **Pre-baked AMI** | Works well but adds AMI management complexity. Recommended as optimization if many samples will be processed on the same instance (shared memory). |
| **Amazon EFS** | Managed and easy to mount, but provisioned throughput at 1 GiB/s costs ~$6/hr = ~$240 over 40 hours. Without provisioned throughput, burst credits deplete quickly with 100 concurrent readers. |
| **FSx for Lustre** | Minimum 1.2 TB ($170/month minimum). Overkill for a 30 GB index. |

### 6.3 One-Time Index Build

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

---

## 7. Per-Stage Implementation Details

### 7.1 Container Structure

The container is organized as composable modules for testability, with an orchestrator calling each stage sequentially: [Source: maintainability]

```
alignment/
├── stages/
│   ├── download.sh          # prefetch + fasterq-dump
│   ├── align.sh             # STAR execution
│   ├── quality_check.sh     # Parse Log.final.out, apply thresholds
│   └── upload.sh            # S3 upload + DynamoDB write
├── orchestrator.sh          # Calls stages sequentially, handles errors
├── early_stop_monitor.py    # Background process for early termination
├── record_metadata.py       # DynamoDB metadata writer
└── config/
    └── quality_config.yaml  # All quality thresholds (centralized)
```

### 7.2 Dockerfile (Stage 1+2: Combined Download + Align)

```dockerfile
FROM public.ecr.aws/amazonlinux/amazonlinux:2023

RUN yum install -y aws-cli pigz python3 python3-pip bc && \
    pip3 install boto3

# SRA Toolkit (version pinned, checksum verified)
RUN curl -L -o sratoolkit.tar.gz \
    https://ftp-trace.ncbi.nlm.nih.gov/sra/sdk/3.0.7/sratoolkit.3.0.7-centos_linux64.tar.gz && \
    echo "EXPECTED_SHA256  sratoolkit.tar.gz" | sha256sum -c - && \
    tar xzf sratoolkit.tar.gz && \
    mv sratoolkit.3.0.7-centos_linux64/bin/* /usr/local/bin/ && \
    rm -rf sratoolkit*

# STAR (version pinned, checksum verified)
RUN curl -L -o STAR.tar.gz \
    https://github.com/alexdobin/STAR/releases/download/2.7.11b/STAR_2.7.11b.tar.gz && \
    echo "EXPECTED_SHA256  STAR.tar.gz" | sha256sum -c - && \
    tar xzf STAR.tar.gz && \
    mv STAR-2.7.11b/bin/Linux_x86_64_static/STAR /usr/local/bin/ && \
    rm -rf STAR*

COPY stages/ /opt/stages/
COPY orchestrator.sh early_stop_monitor.py record_metadata.py /opt/
COPY config/quality_config.yaml /opt/config/
RUN chmod +x /opt/orchestrator.sh /opt/stages/*.sh

ENTRYPOINT ["/opt/orchestrator.sh"]
```

**Supply chain security**: Pin base image digests (not just tags). Verify SHA-256 checksums of all downloaded tool binaries. Scan images with ECR image scanning. Use private ECR repositories with immutable tags. [Source: security]

### 7.3 Orchestrator Script (`orchestrator.sh`)

```bash
#!/bin/bash
set -euo pipefail

SRA_ID="${SRA_ID}"
TISSUE="${TISSUE_TYPE}"
S3_BUCKET="${S3_BUCKET:-atlas-pipeline}"
DYNAMO_TABLE="${DYNAMO_TABLE:-atlas-sample-tracking}"
SCRATCH="/scratch/${SRA_ID}"
INDEX_PATH="/scratch/star_index"
CONFIG="/opt/config/quality_config.yaml"

cleanup() {
    rm -rf "${SCRATCH}" 2>/dev/null || true
    # NOTE: Do NOT delete INDEX_PATH — it persists across jobs on the same instance
}
trap cleanup EXIT

mkdir -p "${SCRATCH}"/{sra,fastq,star_out,tmp}

# ---- Idempotency check ----
EXISTING_STATUS=$(python3 /opt/record_metadata.py \
    --table "${DYNAMO_TABLE}" --sra-id "${SRA_ID}" --check-status 2>/dev/null || echo "none")

if [[ "${EXISTING_STATUS}" == "completed" ]]; then
    echo "[$(date)] Sample ${SRA_ID} already completed, skipping"
    exit 0
fi

if [[ "${EXISTING_STATUS}" == "in_progress" ]]; then
    # Check if recent (< 2 hours) — another worker may be processing
    AGE=$(python3 /opt/record_metadata.py \
        --table "${DYNAMO_TABLE}" --sra-id "${SRA_ID}" --check-age 2>/dev/null || echo "999")
    if (( AGE < 7200 )); then
        echo "[$(date)] Sample ${SRA_ID} in progress by another worker, skipping"
        exit 0
    fi
fi

# Mark as in_progress
python3 /opt/record_metadata.py \
    --table "${DYNAMO_TABLE}" --sra-id "${SRA_ID}" --tissue "${TISSUE}" \
    --status "in_progress"

# ---- Download STAR index from S3 (with instance-level caching) ----
if [[ -f "${INDEX_PATH}/Genome" ]] && [[ -f "${INDEX_PATH}/SA" ]]; then
    echo "[$(date)] STAR index already cached on this instance, skipping download"
else
    echo "[$(date)] Downloading STAR index from S3..."
    mkdir -p "${INDEX_PATH}"
    aws s3 sync "s3://${S3_BUCKET}/reference/star_index/" "${INDEX_PATH}/" --only-show-errors
fi

# ---- Stage 1: Download and convert ----
/opt/stages/download.sh "${SRA_ID}" "${SCRATCH}"
DOWNLOAD_EXIT=$?
if [[ ${DOWNLOAD_EXIT} -ne 0 ]]; then
    python3 /opt/record_metadata.py \
        --table "${DYNAMO_TABLE}" --sra-id "${SRA_ID}" --tissue "${TISSUE}" \
        --status "failed" --error "download_failed"
    exit 1  # Retryable
fi

# ---- Stage 2: STAR Alignment with early stopping ----
/opt/stages/align.sh "${SRA_ID}" "${SCRATCH}" "${INDEX_PATH}"
ALIGN_EXIT=$?

# ---- Quality check ----
/opt/stages/quality_check.sh "${SRA_ID}" "${SCRATCH}" "${CONFIG}"
QC_EXIT=$?

if [[ ${QC_EXIT} -ne 0 ]]; then
    # Non-retryable: low quality sample
    MAPPING_RATE=$(grep "Uniquely mapped reads %" "${SCRATCH}/star_out/STAR_${SRA_ID}_Log.final.out" \
        | awk '{print $NF}' | tr -d '%' || echo "0")
    python3 /opt/record_metadata.py \
        --table "${DYNAMO_TABLE}" --sra-id "${SRA_ID}" --tissue "${TISSUE}" \
        --status "filtered" --mapping-rate "${MAPPING_RATE}" --error "qc_failed"
    # Upload log for audit
    aws s3 cp "${SCRATCH}/star_out/STAR_${SRA_ID}_Log.final.out" \
        "s3://${S3_BUCKET}/logs/${TISSUE}/${SRA_ID}_Log.final.out" 2>/dev/null || true
    exit 0  # Exit 0 = non-retryable (sample is bad, not a transient error)
fi

# ---- Upload results ----
/opt/stages/upload.sh "${SRA_ID}" "${TISSUE}" "${SCRATCH}" "${S3_BUCKET}" "${DYNAMO_TABLE}"

echo "[$(date)] Done processing ${SRA_ID}"
```

**Exit code semantics** [Source: maintainability]:
- **Exit 0**: Success, or non-retryable failure (corrupt data, low mapping rate). The script writes the actual status to DynamoDB before exiting.
- **Exit 1**: Retryable failure (network error, transient OOM). Batch will retry.

This is critical for cost efficiency: retrying a sample that produces a 5% mapping rate wastes resources, while retrying a network timeout is worthwhile.

### 7.4 Download Stage (`stages/download.sh`)

```bash
#!/bin/bash
set -euo pipefail

SRA_ID=$1
SCRATCH=$2

echo "[$(date)] Downloading ${SRA_ID}"
prefetch "${SRA_ID}" --output-directory "${SCRATCH}/sra" --max-size 35G

echo "[$(date)] Converting to FASTQ"
fasterq-dump "${SCRATCH}/sra/${SRA_ID}/${SRA_ID}.sra" \
    --outdir "${SCRATCH}/fastq" \
    --split-files \
    --threads 4 \
    --temp "${SCRATCH}/tmp"

# Clean up SRA file immediately to reclaim disk space
rm -rf "${SCRATCH}/sra/${SRA_ID}"

# Verify paired-end files exist
if [[ ! -f "${SCRATCH}/fastq/${SRA_ID}_1.fastq" ]] || \
   [[ ! -f "${SCRATCH}/fastq/${SRA_ID}_2.fastq" ]]; then
    echo "ERROR: Expected paired-end FASTQ files not found"
    echo "Files present: $(ls ${SCRATCH}/fastq/ 2>/dev/null)"
    exit 1
fi

# Pre-alignment file size check
FASTQ_SIZE=$(du -sb "${SCRATCH}/fastq/" | cut -f1)
if (( FASTQ_SIZE < 100000000 )); then  # < 100 MB
    echo "ERROR: FASTQ files too small (${FASTQ_SIZE} bytes), likely truncated"
    exit 1
fi
```

### 7.5 Alignment Stage (`stages/align.sh`)

```bash
#!/bin/bash
set -euo pipefail

SRA_ID=$1
SCRATCH=$2
INDEX_PATH=$3

echo "[$(date)] Running STAR alignment"

# Start early stopping monitor in background
python3 /opt/early_stop_monitor.py \
    "${SCRATCH}/star_out/STAR_${SRA_ID}_Log.progress.out" \
    --threshold 0.30 --min-progress 0.10 &
MONITOR_PID=$!

STAR --runThreadN 8 \
     --genomeDir "${INDEX_PATH}" \
     --readFilesIn "${SCRATCH}/fastq/${SRA_ID}_1.fastq" \
                   "${SCRATCH}/fastq/${SRA_ID}_2.fastq" \
     --quantMode GeneCounts \
     --outSAMtype None \
     --outFileNamePrefix "${SCRATCH}/star_out/STAR_${SRA_ID}_" \
     --outTmpDir "${SCRATCH}/star_tmp"

STAR_EXIT=$?

# Stop monitor
kill ${MONITOR_PID} 2>/dev/null || true

# Clean up FASTQ files immediately
rm -f "${SCRATCH}/fastq/${SRA_ID}_"*.fastq

exit ${STAR_EXIT}
```

**Key parameter choices**:
- `--outSAMtype None`: Skips BAM output entirely since only gene counts are needed. Saves significant disk and time. [Source: critical-review]
- `--quantMode GeneCounts`: Produces `ReadsPerGene.out.tab` with counts per gene.
- `--runThreadN 8`: Matches the 8 vCPUs on r6i.2xlarge.

### 7.6 Early Stopping Monitor [Source: maintainability]

```python
#!/usr/bin/env python3
"""Monitor STAR alignment and kill if mapping rate is too low."""
import time, os, signal, sys, argparse

def monitor_star(progress_file, threshold=0.30, min_pct=0.10):
    star_pid = os.getppid()  # Parent process is STAR (via bash)
    while True:
        time.sleep(30)
        if not os.path.exists(progress_file):
            continue
        try:
            with open(progress_file) as f:
                lines = f.readlines()
            if len(lines) < 2:
                continue
            last = lines[-1].strip().split('|')
            if len(last) < 6:
                continue
            mapped_pct = float(last[5].strip().rstrip('%')) / 100.0
            started = int(last[1].strip())
            # Check if enough reads processed to make a decision
            if started > 1000000 and mapped_pct < threshold:
                print(f"Early stopping: mapping rate {mapped_pct:.1%} < {threshold:.0%}")
                os.kill(star_pid, signal.SIGTERM)
                sys.exit(0)
        except (ValueError, IndexError, ProcessLookupError):
            continue

if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("progress_file")
    parser.add_argument("--threshold", type=float, default=0.30)
    parser.add_argument("--min-progress", type=float, default=0.10)
    args = parser.parse_args()
    monitor_star(args.progress_file, args.threshold, args.min_progress)
```

This optimization avoids wasting 15–120 minutes of alignment time on samples that will be discarded anyway. SRA metadata filtering cannot reliably exclude all low-quality or non-human samples.

### 7.7 Upload Stage (`stages/upload.sh`)

```bash
#!/bin/bash
set -euo pipefail

SRA_ID=$1
TISSUE=$2
SCRATCH=$3
S3_BUCKET=$4
DYNAMO_TABLE=$5

LOG_FILE="${SCRATCH}/star_out/STAR_${SRA_ID}_Log.final.out"
COUNTS_FILE="${SCRATCH}/star_out/STAR_${SRA_ID}_ReadsPerGene.out.tab"

# Extract QC metrics
MAPPING_RATE=$(grep "Uniquely mapped reads %" "${LOG_FILE}" | awk '{print $NF}' | tr -d '%')
TOTAL_READS=$(grep "Number of input reads" "${LOG_FILE}" | awk '{print $NF}')

echo "[$(date)] Mapping rate: ${MAPPING_RATE}%, Total reads: ${TOTAL_READS}"

# Upload gene counts with checksum verification
aws s3 cp "${COUNTS_FILE}" \
    "s3://${S3_BUCKET}/counts/${TISSUE}/${SRA_ID}_ReadsPerGene.out.tab" \
    --checksum-algorithm SHA256

# Upload alignment log
aws s3 cp "${LOG_FILE}" \
    "s3://${S3_BUCKET}/logs/${TISSUE}/${SRA_ID}_Log.final.out" \
    --checksum-algorithm SHA256

# Record metadata in DynamoDB
python3 /opt/record_metadata.py \
    --table "${DYNAMO_TABLE}" \
    --sra-id "${SRA_ID}" \
    --tissue "${TISSUE}" \
    --mapping-rate "${MAPPING_RATE}" \
    --total-reads "${TOTAL_READS}" \
    --status "completed"
```

### 7.8 Stage 3: DESeq2 Normalization (Per-Tissue)

**Dockerfile:**
```dockerfile
FROM rocker/r-ver:4.3
RUN R -e 'BiocManager::install(c("DESeq2"), ask=FALSE)'
RUN pip3 install boto3
COPY normalize_tissue.R get_qualifying_samples.py /opt/
ENTRYPOINT ["Rscript", "/opt/normalize_tissue.R"]
```

**R script (`normalize_tissue.R`)**:
```r
library(DESeq2)

args <- commandArgs(trailingOnly = TRUE)
tissue <- args[1]
counts_dir <- args[2]
output_dir <- args[3]

# Read all count files for this tissue
count_files <- list.files(counts_dir, pattern = "_ReadsPerGene.out.tab$", full.names = TRUE)
sample_names <- sub("_ReadsPerGene.out.tab$", "", basename(count_files))

# STAR ReadsPerGene.out.tab format:
# Column 1: gene ID
# Column 2: unstranded counts
# Column 3: sense strand counts
# Column 4: antisense strand counts
# Use column 2 (unstranded) as default; see Section 9.4 for strandedness detection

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

# Outlier detection via size factors [Source: maintainability]
size_factors <- sizeFactors(dds)
sf_median <- median(size_factors)
sf_mad <- mad(size_factors)
outliers <- abs(size_factors - sf_median) > 3 * sf_mad
if (any(outliers)) {
    cat(sprintf("Removing %d outlier samples based on size factors\n", sum(outliers)))
    dds <- dds[, !outliers]
    dds <- estimateSizeFactors(dds)
}

normalized_counts <- counts(dds, normalized = TRUE)

# Export normalized counts
output_file <- file.path(output_dir, paste0(tissue, "_normalized_counts.tsv"))
write.table(normalized_counts, file = output_file, sep = "\t", quote = FALSE, col.names = NA)

# Export size factors for reproducibility
sf <- sizeFactors(dds)
sf_file <- file.path(output_dir, paste0(tissue, "_size_factors.tsv"))
write.table(data.frame(sample = names(sf), size_factor = sf),
            file = sf_file, sep = "\t", quote = FALSE, row.names = FALSE)

# Export sample metadata
meta_file <- file.path(output_dir, paste0(tissue, "_sample_metadata.tsv"))
write.table(data.frame(sample = colnames(dds), tissue = tissue),
            file = meta_file, sep = "\t", quote = FALSE, row.names = FALSE)

cat(sprintf("Wrote normalized counts for %s: %d genes x %d samples\n",
            tissue, nrow(normalized_counts), ncol(normalized_counts)))
```

**Design choice `~ 1`**: For an atlas providing baseline expression levels, `design = ~ 1` is correct — we just want size-factor-normalized counts, not differential expression. The original script uses `~ condition`, which implies DE analysis between conditions — not appropriate here. [Source: critical-review]

---

## 8. Data Flow and Storage Lifecycle

### 8.1 Per-Sample Data Flow (Combined Stage 1+2)

```
1. Job starts on Batch worker (r6i.2xlarge, 500 GB EBS)
2. Check DynamoDB for idempotency (skip if already completed)
3. Check if STAR index cached on local EBS; if not, download from S3 (~60 seconds)
4. Download SRA file: prefetch SRR... → /scratch/{SRA_ID}/sra/
5. Convert to FASTQ: fasterq-dump --split-files --threads 4 → /scratch/{SRA_ID}/fastq/
6. Delete SRA file from local disk
7. Run STAR alignment (with early stopping monitor): /scratch/{SRA_ID}/star_out/
8. Delete FASTQ files from local disk
9. Parse QC metrics from Log.final.out
10. If QC passes: upload ReadsPerGene.out.tab + Log.final.out to S3
11. Update DynamoDB with status and metrics
12. Delete per-sample scratch files (index stays cached for next job)
```

### 8.2 Intermediate File Lifecycle

| File | Created | Deleted | Persisted to S3? |
|---|---|---|---|
| SRA file (.sra) | Step 4 | Step 6 | No |
| FASTQ files (_1.fastq, _2.fastq) | Step 5 | Step 8 | No |
| STAR output (ReadsPerGene.out.tab) | Step 7 | Step 12 | **Yes** (~200 KB) |
| STAR log (Log.final.out) | Step 7 | Step 12 | **Yes** (~2 KB) |

**Key design decision**: Do NOT persist BAM files or FASTQ files to S3. Gene count files total ~1.5 GB for all samples. If BAMs are ever needed, rerunning alignment is cheaper than storing 50–200 TB. [Source: critical-review]

### 8.3 S3 Bucket Structure

```
s3://atlas-pipeline/
├── reference/
│   ├── Homo_sapiens.GRCh38.dna.primary_assembly.fa
│   ├── Homo_sapiens.GRCh38.110.gtf
│   └── star_index/  (genome index files, ~30 GB)
├── manifests/
│   └── manifest_v1.csv  (version-controlled input list)
├── counts/{tissue}/{sample}_ReadsPerGene.out.tab
├── logs/{tissue}/{sample}_Log.final.out
├── normalized/
│   ├── {tissue}_normalized_counts.tsv
│   ├── {tissue}_size_factors.tsv
│   └── {tissue}_sample_metadata.tsv
└── failed/{stage}/{sample}.json  (dead letter records)
```

### 8.4 Final Data Volume

| Data | Size | Lifecycle |
|---|---|---|
| Gene count files (7,250 x 200 KB) | ~1.5 GB | Permanent |
| Log files (7,250 x 2 KB) | ~15 MB | Permanent |
| Normalized matrices (20 x 50 MB) | ~1 GB | Permanent |
| STAR index | ~30 GB | Permanent (reusable) |
| **Total permanent S3 storage** | **~33 GB** | ~$0.76/month |

---

## 9. Quality Filtering

All quality thresholds are centralized in a single configuration file for maintainability: [Source: maintainability]

```yaml
# quality_config.yaml
quality_thresholds:
  metadata_selection:
    organism: "Homo sapiens"
    platform: "ILLUMINA"
    layout: "PAIRED"
    min_size_mb: 200
    max_size_mb: 30000
    samples_per_tissue: 400  # oversample to account for ~50% attrition
  early_stopping:
    enabled: true
    min_reads_processed: 1000000
    min_mapping_rate: 0.30
  post_alignment:
    min_uniquely_mapped_pct: 60
    min_total_reads: 5000000
    max_multi_mapped_pct: 30
    max_mismatch_rate_pct: 1.0
  normalization:
    max_size_factor_zscore: 3.0
    min_samples_per_tissue: 50
    target_samples_per_tissue: [100, 200]
```

### 9.1 Pre-Pipeline (Metadata-Level)

SRA metadata queries via NCBI Entrez API filter for:
- Organism: Homo sapiens
- Platform: Illumina
- Library layout: paired-end
- Compressed size: 200 MB – 30 GB

Up to 400 SRA IDs are sampled per tissue to account for ~50% attrition. The manifest CSV is version-controlled.

**Pre-validate accessions against NCBI Entrez to confirm open-access status. Reject any accession in dbGaP controlled tiers.** [Source: security]

### 9.2 Optional: Species Contamination Pre-Screen [Source: critical-review]

Some SRA entries labeled as "Homo sapiens" may contain mouse (xenograft), bacterial, or other non-human sequences. Consider a lightweight pre-screen after FASTQ conversion:
- Subsample 100,000 reads and run a quick Kraken2 classification
- If <80% of subsampled reads classify as human, skip the sample entirely
- Adds ~2 minutes per sample and requires a Kraken2 database (~8 GB)
- For 7,250 samples, this is ~240 CPU-hours — negligible cost (~$5 on Spot)

**Recommendation**: Defer to a second iteration unless testing (Phase 3) reveals high contamination rates. The post-alignment mapping rate threshold catches most contaminated samples anyway.

### 9.3 During Alignment (Early Stopping) [Source: maintainability]

The early stopping monitor terminates STAR if mapping rate falls below 30% after processing at least 1 million reads. This catches non-human contamination and single-cell data that passed metadata filters, saving 15–120 minutes of wasted compute.

### 9.4 Post-Alignment (Automated)

After STAR alignment completes, parse `Log.final.out`:

| Metric | Threshold | Rationale |
|---|---|---|
| Uniquely mapped reads % | >= 60% | Below this, substantial contamination or non-human content likely |
| Total input reads | >= 5 million | Minimum for reliable gene quantification |
| % reads mapped to multiple loci | <= 30% | High multi-mapping suggests rRNA contamination |
| Mismatch rate per base | <= 1% | High mismatch suggests species contamination |

Samples failing any threshold are marked as `filtered` in DynamoDB and excluded from normalization. All QC metrics are recorded regardless of pass/fail.

### 9.5 Strandedness Detection [Source: critical-review]

The pipeline must handle library strandedness correctly. STAR's `ReadsPerGene.out.tab` outputs three count columns (unstranded, strand 1, strand 2). Choosing the wrong column can underestimate counts by 50%.

**Heuristic approach**: Compare the three STAR count columns per sample. If the strand1/strand2 total ratio > 3, the library is stranded — use the higher strand column. If ratio is near 1, use unstranded counts (column 2). This heuristic is applied during normalization when building the count matrix.

### 9.6 Pre-Normalization (Outlier Detection)

During DESeq2 normalization, samples with size factors > 3 MAD from the tissue median are removed and normalization is re-run. This catches mislabeled tissues, library preparation artifacts, and systematic biases not detectable from alignment metrics alone. [Source: maintainability]

### 9.7 Expected Attrition

Starting with ~400 samples per tissue (~8,000 total):
- ~10% fail download (corrupt, withdrawn, non-public): ~800
- ~15% fail alignment QC (low mapping, contamination): ~1,200
- ~5% removed as outliers in normalization: ~400
- **Expected yield: 100–200 high-quality samples per tissue** (matching design target)

---

## 10. Error Handling and Fault Tolerance

### 10.1 Error Categories and Responses

| Error | Detection | Response | Exit Code | Retry? |
|---|---|---|---|---|
| SRA download timeout/throttle | Non-zero exit from `prefetch` | Batch automatic retry | 1 | Yes (3x) |
| SRA file not found/unavailable | `prefetch` specific error | Mark as `unavailable` in DynamoDB | 0 | No |
| Corrupt SRA file | `fasterq-dump` failure | Mark as `corrupt` in DynamoDB | 0 | No |
| Disk space exhaustion | I/O error from fasterq-dump | Log and fail (retry on fresh instance) | 1 | Yes (1x) |
| STAR OOM | Exit code 137 (OOM killed) | Retry on `r6i.4xlarge` (128 GB) | 1 | Yes (1x, escalated) |
| Low mapping rate | Early stopping or post-alignment QC | Mark as `filtered` in DynamoDB | 0 | No |
| STAR crash (non-OOM) | Non-zero exit, no output files | Batch automatic retry | 1 | Yes (2x) |
| Spot Instance interruption | AWS Batch 2-minute warning | Job returns to queue, retried on new instance | N/A | Yes (auto) |
| S3 upload failure | AWS CLI non-zero exit | Retry with backoff (3x) | 1 | Yes |
| DESeq2 failure | Non-zero R exit code | Manual investigation | 1 | Yes (1x) |

### 10.2 Idempotency [Source: maintainability]

Before processing, the container checks DynamoDB:
- If `status = "completed"` -> exit immediately (duplicate job)
- If `status = "in_progress"` with a recent timestamp (< 2 hours) -> exit (another worker handling it)
- Otherwise -> set `status = "in_progress"` and proceed

This prevents duplicate work from Batch retries or duplicate job submissions.

### 10.3 Dead Letter Records

Failed samples (after all retries) are recorded to:
- S3: `s3://atlas-pipeline/failed/{stage}/{SRR_ID}.json` (with error details)
- DynamoDB: status = "failed" with error message

A summary report is generated after all jobs complete, listing per-tissue pass/fail counts.

### 10.4 Monitoring and Alerting

| Alert | Condition | Action |
|---|---|---|
| High failure rate | > 20% of jobs failed in 1-hour window | Check NCBI service status, review container logs |
| Worker launch failures | Batch cannot start instances for > 30 min | Add more instance types, check Spot quotas |
| Budget threshold | Cost exceeds $1,000 | Review processing efficiency, consider pausing |
| Tissue insufficient samples | < 50 passing samples after all jobs complete | Flag for additional SRA sourcing |

CloudWatch Dashboard: Per-tissue completion progress, cumulative costs, failure rates, mapping rate distribution.

---

## 11. Security, IAM, and Compliance

### 11.1 Network Architecture [Source: security]

```
+-------------------- VPC (us-east-1) ------------------+
|  +------- Private Subnet --------------------------+  |
|  |  AWS Batch Compute (EC2 Spot fleet)             |  |
|  |  - No public IPs                                |  |
|  |  - SG: egress to S3 VPC Endpoint,               |  |
|  |    NCBI (443), ECR VPC Endpoint, DynamoDB       |  |
|  +--------------+----------------------------------+  |
|                 |                                      |
|  +--------------v----------------------------------+  |
|  |  S3 Gateway VPC Endpoint                        |  |
|  |  - Policy: restrict to atlas-pipeline bucket    |  |
|  +-------------------------------------------------+  |
|  +-------------------------------------------------+  |
|  |  Interface VPC Endpoints: ECR, CloudWatch,      |  |
|  |  DynamoDB, Step Functions                       |  |
|  +-------------------------------------------------+  |
|  +-------------------------------------------------+  |
|  |  NAT Gateway (public subnet)                    |  |
|  |  - For NCBI SRA access only                     |  |
|  +-------------------------------------------------+  |
+--------------------------------------------------------+
```

**CRITICAL**: Use **S3 VPC Gateway Endpoint** to keep S3 traffic within AWS network. Without it, S3 traffic routes through the NAT Gateway at $0.045/GB — for 17 TB of SRA downloads, this would add **$765** in unexpected costs. [Source: critical-review]

### 11.2 IAM Role Design (Least Privilege) [Source: security]

**Role: `atlas-alignment-role`** (for Stage 1+2 Batch jobs)
```json
{
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject"],
      "Resource": ["arn:aws:s3:::atlas-pipeline/reference/*"]
    },
    {
      "Effect": "Allow",
      "Action": ["s3:PutObject"],
      "Resource": [
        "arn:aws:s3:::atlas-pipeline/counts/*",
        "arn:aws:s3:::atlas-pipeline/logs/*",
        "arn:aws:s3:::atlas-pipeline/failed/*"
      ]
    },
    {
      "Effect": "Allow",
      "Action": ["dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:GetItem"],
      "Resource": "arn:aws:dynamodb:us-east-1:*:table/atlas-sample-tracking"
    }
  ]
}
```

**Role: `atlas-normalization-role`** (for Stage 3 Batch jobs)
```json
{
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject"],
      "Resource": "arn:aws:s3:::atlas-pipeline/counts/*"
    },
    {
      "Effect": "Allow",
      "Action": ["s3:PutObject"],
      "Resource": "arn:aws:s3:::atlas-pipeline/normalized/*"
    },
    {
      "Effect": "Allow",
      "Action": ["dynamodb:Query", "dynamodb:GetItem"],
      "Resource": "arn:aws:dynamodb:us-east-1:*:table/atlas-sample-tracking"
    }
  ]
}
```

**Role: `atlas-stepfunctions-role`**
- `batch:SubmitJob`, `batch:DescribeJobs` on specific job queues
- `dynamodb:PutItem`, `dynamodb:UpdateItem`, `dynamodb:GetItem` on the tracking table
- `states:StartExecution` (for nested workflows, if needed)

### 11.3 Encryption [Source: security]

| Data State | Encryption | Mechanism |
|-----------|-----------|-----------|
| S3 at rest | Yes | SSE-S3 (AES-256) default bucket encryption |
| EBS at rest | Yes | Encrypted via `aws/ebs` KMS key in launch template |
| DynamoDB at rest | Yes | AWS-owned key (default) |
| Data in transit (S3) | Yes | TLS 1.2+ enforced via bucket policy |

**S3 bucket policy enforcing TLS:**
```json
{
  "Effect": "Deny",
  "Principal": "*",
  "Action": "s3:*",
  "Resource": ["arn:aws:s3:::atlas-pipeline/*"],
  "Condition": {
    "Bool": {"aws:SecureTransport": "false"}
  }
}
```

### 11.4 Audit Trail [Source: security]

| Log Source | Destination | Purpose |
|-----------|-------------|---------|
| S3 access logs | Separate S3 bucket (`atlas-access-logs`) | Track data access |
| CloudTrail | S3 + CloudWatch Logs | API-level audit |
| AWS Batch job logs | CloudWatch Logs (`/aws/batch/job`) | Container debugging |
| Step Functions history | Built-in (90-day retention) | Workflow audit |
| VPC Flow Logs | CloudWatch Logs (optional) | Network traffic audit |

Enable CloudTrail Log File Validation and S3 data events for the atlas bucket.

### 11.5 Data Classification

Although SRA data is publicly available, the pipeline must:
- Target **open-access SRA only** — pre-validate accessions against NCBI Entrez to reject dbGaP-controlled accessions
- Disable SRA Toolkit cloud provider integration: set `/libs/cloud/accept_aws_charges = "false"` in SRA config
- Not store any PHI or clinical metadata in DynamoDB or S3

### 11.6 Container Security

- Pin base image digests, not just tags
- Verify SHA-256 checksums of all downloaded tool binaries in Dockerfiles
- Scan images with ECR image scanning before deployment
- Use private ECR repositories with immutable tags
- Disable privileged mode in Batch job definitions
- No hardcoded credentials in Dockerfiles or scripts (use IAM task roles)

### 11.7 Security Findings and Recommendations [Source: security]

| # | Finding | Severity | Recommendation |
|---|---------|----------|----------------|
| 1 | No input validation on SRA accessions — manifest could contain dbGaP controlled data | Medium | Pre-validate accessions against NCBI Entrez before pipeline launch |
| 2 | STAR binary downloaded from GitHub at build time — supply chain risk | Medium | Verify SHA-256 checksum in Dockerfile; consider building from source |
| 3 | No data integrity verification after S3 upload | Medium | Use `--checksum-algorithm SHA256` with AWS CLI v2 (implemented in upload.sh) |
| 4 | Container images could drift on rebuild | Medium | Pin versions, tag with Git SHA, enable ECR immutability |
| 5 | No MFA or approval gate for production runs | Medium | Require IAM role assumption with MFA for `states:StartExecution` on production state machine |
| 6 | DynamoDB table lacks fine-grained access control | Low | Use `dynamodb:LeadingKeys` condition to restrict writes to the specific accession being processed |
| 7 | NAT Gateway allows outbound to any IP | Medium | Restrict Security Group egress to known NCBI IP ranges and AWS service endpoints |

---

## 12. Cost Estimation

### 12.1 Compute Costs

**Per-sample timing estimates** (based on typical RNA-seq sample ~2.3 GB SRA, ~30M read pairs):

| Step | Duration |
|---|---|
| S3 index download (first job per instance only) | ~60 sec |
| SRA download (prefetch, same-region) | 2–5 min |
| FASTQ conversion (fasterq-dump) | 3–8 min |
| STAR alignment | 10–25 min |
| Upload results to S3 | <1 min |
| **Total per sample** | **15–40 min (median ~25 min)** |

**Compute costs (Spot pricing):**

| Item | Calculation | Cost |
|---|---|---|
| r6i.2xlarge Spot (alignment) | ~$0.15/hr x 0.42 hr/sample x 7,250 samples | **$457** |
| r6i.xlarge Spot (DESeq2, 20 tissues) | $0.08/hr x 0.5 hr x 20 | **$0.80** |
| r6i.4xlarge (index build, one-time) | $0.30/hr x 2 hr | **$0.60** |
| Spot overhead (interruptions, retries ~15%) | 15% of compute | **$69** |
| **Total compute** | | **~$527** |

### 12.2 Storage Costs

| Item | Cost |
|---|---|
| S3: permanent data (~33 GB) | ~$0.76/month |
| S3 requests (~50,000 PUT/GET) | ~$0.30 |
| EBS ephemeral (500 GB x workers, prorated) | ~$50 total |
| **Total storage** | **~$52** |

### 12.3 Network and Service Costs

| Item | Cost |
|---|---|
| SRA download from S3 (same region) | **$0** |
| S3 via VPC Gateway Endpoint | **$0** |
| NAT Gateway (NCBI access only, minimal traffic) | ~$15 |
| Step Functions (~25,000 transitions) | ~$0.63 |
| DynamoDB (on-demand, ~30K operations) | ~$1 |
| CloudWatch Logs | ~$10 |
| ECR image storage | ~$0.50 |
| VPC Interface Endpoints (ECR, etc.) | ~$15 |
| **Total other** | **~$42** |

**CRITICAL COST TRAP**: If Batch instances route S3/SRA traffic through NAT Gateway instead of VPC endpoints, data transfer charges at $0.045/GB would add **$765** for 17 TB of SRA downloads alone. Always use VPC Gateway Endpoints for S3 and Interface Endpoints for ECR/CloudWatch/DynamoDB. [Source: critical-review]

### 12.4 Total Cost Summary

| Category | Estimate |
|---|---|
| Compute (Spot) | $527 |
| Storage | $52 |
| Network and services | $42 |
| Testing/development runs (~500 samples) | $50–80 |
| **Total (expected)** | **$670–$700** |
| **Total (with 50% safety margin)** | **$1,000–$1,100** |

**Sensitivity analysis**: If Spot prices spike to 50% of On-Demand (from ~30%), compute rises to ~$760. If samples are larger than assumed (median 40 min), compute rises to ~$730. If forced to On-Demand for >30% of jobs, total could reach ~$1,500.

---

## 13. Bottleneck Analysis and Scalability

### 13.1 Identified Bottlenecks [Source: performance]

| Bottleneck | Impact | Severity | Mitigation |
|-----------|--------|----------|------------|
| **NCBI SRA download throttling** | 200+ concurrent downloads may be throttled | High | Use S3-hosted SRA (`s3://sra-pub-run-odp/`) where available. Configure SRA Toolkit for cloud-native S3 access. Stagger job starts with jitter. |
| **EC2 Spot capacity (r6i family)** | 100+ concurrent memory-optimized instances may face capacity constraints | Medium | Use 5+ instance families. Enable SPOT_CAPACITY_OPTIMIZED allocation. Include `m6i.4xlarge` as general-purpose fallback. |
| **S3 index download (32 GB x many jobs)** | 60-second overhead per *instance* (cached across jobs); ~100 downloads total | Low | Instance-level caching eliminates per-job overhead. S3 within-region scales to arbitrary concurrency. |
| **S3 request rate** | With aggressive parallelism, single prefix may throttle | Low | Tissue-based prefix structure provides natural sharding. S3 auto-partitions by prefix. |

### 13.2 Scalability Ceilings [Source: performance]

| Resource | Limit | Pipeline Usage | Headroom |
|----------|-------|---------------|----------|
| AWS Batch max vCPUs per CE | 262,144 | ~800 (100 instances x 8 vCPU) | >99% |
| EC2 Spot vCPU quota (default) | 640 | ~800 | **Must request increase to 5,000+** |
| S3 PUT rate per prefix | 3,500/s | ~200/s peak | 94% |
| Step Functions transitions | 25,000/s | ~3/s | >99% |

### 13.3 Missing Benchmarks (Measure During Testing)

1. Actual STAR wall time for representative SRA files of different sizes (1, 5, 15, 30 GB compressed) on r6i.2xlarge
2. S3 index download time under concurrent access (10, 50, 100 simultaneous jobs)
3. SRA download bandwidth from `s3://sra-pub-run-odp/` vs NCBI API
4. `fasterq-dump` temp space usage as a function of SRA file size
5. Memory high-water mark for STAR on the largest samples

### 13.4 Time Estimates

**Wall time calculation**: With combined stages, each job takes ~25 min median. With 100 concurrent workers processing 7,250 jobs: 7,250 / 100 = 72.5 batches x 25 min = ~30 hours. No stage overlap is needed since download and alignment are combined into a single job.

| Scenario | Concurrency | Wall Time |
|----------|------------|-----------|
| Optimistic (100 workers, no issues) | 100 | ~30 hours |
| Expected (80 effective workers, 15% retries) | 80 | ~40 hours |
| Pessimistic (50% Spot interruption, throttling) | 50 | ~80 hours |

---

## 14. Testing Approach

### 14.1 Phase 0: Local Validation (1 day) [Source: maintainability]

**Goal**: Verify the container processes one sample correctly without AWS costs.

1. Build the Docker image locally
2. Run with a small test SRA file, local STAR index, and mock AWS services (LocalStack or filesystem stubs)
3. Verify: FASTQ produced, STAR produces `ReadsPerGene.out.tab` with expected format and non-zero counts, cleanup works
4. Test error cases: non-existent SRR accession, single-end sample, intentionally corrupted SRA file

**Cost**: $0

### 14.2 Phase 1: Single-Sample AWS Integration (1 day)

**Goal**: Validate AWS infrastructure wiring.

1. Deploy Terraform infrastructure
2. Submit one Batch job for a known-good SRA ID (e.g., `SRR13696760`)
3. Verify: Batch schedules job, EC2 launches, S3 index downloads, STAR completes, results in S3, metadata in DynamoDB, CloudWatch logs captured

**Cost**: ~$0.50

### 14.3 Phase 2: Small Batch (20 samples, 2 tissues) — 2 days

**Goal**: Validate orchestration, error handling, and quality filtering.

1. Submit 20 jobs (10 per tissue, including 2 known-bad SRA IDs per tissue)
2. Verify: parallel execution, failed samples logged without blocking pipeline, DESeq2 normalization produces valid matrix
3. Manually terminate one instance to test Spot interruption recovery
4. Verify early stopping triggers on a known low-mapping-rate sample

**Cost**: ~$5–10

### 14.4 Phase 3: Medium-Scale Validation (500 samples, 4 tissues) — 3 days

**Goal**: Performance validation, cost calibration, and scientific correctness.

1. Process 500 samples across 4 tissues with 15–20 concurrent workers
2. Measure: actual per-sample timings, Spot interruption rate, S3 throughput, actual vs. estimated costs
3. **Scientific validation**: Compare results against published data
   - Select 50 samples from GTEx; compare normalized expression (expect Pearson r > 0.95 for well-expressed genes) [Source: critical-review]
   - Cross-tissue sanity checks: ALB high in liver, SYN1 high in nervous cells, MYH7 high in heart muscle
   - PCA plots per tissue to detect batch effects
4. **Strandedness assessment**: Check whether column selection (unstranded vs stranded) significantly affects counts
5. Validate quality filtering yields (expect ~60–70% pass rate)
6. **Contamination check**: If >10% of samples fail with low mapping rates, consider adding Kraken2 pre-screening (see Section 9.2)

**Cost**: ~$30–60

### 14.5 Phase 4: Full-Scale Execution

1. Submit all ~7,250 samples with ~100 concurrent workers
2. Progressive rollout: start with 5 tissues, verify, then expand to all 20
3. Monitor via CloudWatch dashboard
4. Expected wall time: ~40 hours
5. Post-completion: review DynamoDB for failure rates, run all 20 normalization jobs

**Cost**: ~$700

### 14.6 Validation Criteria

| Criterion | Expected |
|-----------|----------|
| >=100 high-quality samples per tissue | 20/20 tissues |
| Mean uniquely mapped reads % (passing samples) | >75% |
| Correlation of replicates within tissue | Spearman >0.85 |
| Gene count matrix dimensions | ~60,000 genes x 100–200 samples per tissue |
| Known tissue-specific genes show expected patterns | Yes (manual spot-check) |

---

## 15. Infrastructure as Code

### 15.1 Terraform Structure [Source: maintainability]

```
terraform/
├── main.tf                  # Provider config, backend (S3 + DynamoDB state lock)
├── variables.tf             # Configurable parameters
├── modules/
│   ├── networking/
│   │   ├── vpc.tf           # VPC, private subnets, S3 VPC endpoint, NAT Gateway
│   │   ├── endpoints.tf     # VPC Interface Endpoints (ECR, CloudWatch, DynamoDB)
│   │   └── security_groups.tf  # Egress restricted to S3 endpoint, NCBI, ECR
│   ├── storage/
│   │   ├── s3.tf            # Results bucket, encryption, TLS policy, lifecycle rules
│   │   ├── dynamodb.tf      # Sample tracking table with point-in-time recovery
│   │   └── s3_access_logs.tf  # Separate bucket for S3 access logging
│   ├── compute/
│   │   ├── batch.tf         # Compute environments, job definitions, job queues
│   │   ├── launch_template.tf  # EC2 config (EBS 500GB gp3, encryption)
│   │   ├── iam.tf           # Least-privilege roles per stage
│   │   └── ecr.tf           # Container repositories with immutable tags
│   ├── orchestration/
│   │   ├── step_functions.tf   # State machine definition
│   │   └── lambda.tf          # Failure recorder, completion checker
│   └── monitoring/
│       ├── cloudwatch.tf    # Dashboards, alarms, log groups
│       ├── cloudtrail.tf    # API audit with log file validation
│       └── budgets.tf       # Cost alerts at $1,000
├── environments/
│   ├── dev.tfvars           # Local testing (2 workers, 20 samples)
│   ├── staging.tfvars       # Medium-scale (15 workers, 500 samples)
│   └── prod.tfvars          # Full run (100 workers, 7,250 samples)
└── outputs.tf
```

### 15.2 Key Terraform Resources

```hcl
# Batch Compute Environment
resource "aws_batch_compute_environment" "alignment" {
  compute_environment_name = "atlas-alignment"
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
      launch_template_id = aws_launch_template.alignment_worker.id
      version            = "$Latest"
    }

    subnets            = [aws_subnet.private.id]
    security_group_ids = [aws_security_group.batch.id]
    instance_role      = aws_iam_instance_profile.batch.arn
    spot_iam_fleet_role = aws_iam_role.spot_fleet.arn
  }
}

# Launch Template (500 GB gp3, encrypted)
resource "aws_launch_template" "alignment_worker" {
  name = "atlas-alignment-worker"

  block_device_mappings {
    device_name = "/dev/xvda"
    ebs {
      volume_size = 500
      volume_type = "gp3"
      throughput  = 500
      encrypted   = true
    }
  }
}

# S3 VPC Gateway Endpoint (CRITICAL for avoiding NAT Gateway costs)
resource "aws_vpc_endpoint" "s3" {
  vpc_id       = aws_vpc.main.id
  service_name = "com.amazonaws.us-east-1.s3"
  route_table_ids = [aws_route_table.private.id]

  policy = jsonencode({
    Statement = [{
      Effect    = "Allow"
      Principal = "*"
      Action    = "s3:*"
      Resource  = [
        "arn:aws:s3:::atlas-pipeline",
        "arn:aws:s3:::atlas-pipeline/*",
        "arn:aws:s3:::sra-pub-run-odp",
        "arn:aws:s3:::sra-pub-run-odp/*"
      ]
    }]
  })
}
```

### 15.3 Container Images

| Image | Base | Tools | Tag Format |
|-------|------|-------|------------|
| `atlas-alignment` | `amazonlinux:2023` (digest-pinned) | SRA Toolkit 3.0.7, STAR 2.7.11b, Python 3, boto3, awscli | `v1.0.0-<git-sha>` |
| `atlas-normalization` | `rocker/r-ver:4.3` (digest-pinned) | R 4.3, DESeq2, boto3, awscli | `v1.0.0-<git-sha>` |

**Version pinning**: All tool versions pinned in Dockerfiles with SHA-256 verification. Container images tagged with pipeline version + Git commit SHA. ECR image immutability enabled. [Source: security, maintainability]

---

## 16. Operational Runbook

### 16.1 Pre-Flight Checklist

1. [ ] EC2 Spot vCPU quota increased to 5,000+ in us-east-1
2. [ ] Terraform infrastructure deployed (`terraform apply -var-file=environments/prod.tfvars`)
3. [ ] STAR genome index built and uploaded to S3
4. [ ] Container images built, scanned, and pushed to ECR
5. [ ] DynamoDB table created with point-in-time recovery enabled
6. [ ] S3 bucket has Block Public Access, TLS policy, encryption, access logging
7. [ ] VPC Gateway Endpoint for S3 is active
8. [ ] Phase 1 test (single sample) passed
9. [ ] Sample manifest generated and version-controlled
10. [ ] CloudWatch dashboard and budget alarm configured
11. [ ] All dbGaP-controlled accessions excluded from manifest [Source: security]

### 16.2 Launching a Production Run

```bash
# 1. Deploy infrastructure
cd terraform && terraform apply -var-file=environments/prod.tfvars

# 2. Submit all alignment jobs
python3 submit_jobs.py --manifest manifests/manifest_v1.csv \
    --job-queue atlas-alignment-queue \
    --job-definition atlas-alignment:latest

# 3. Monitor progress via CloudWatch dashboard
aws cloudwatch get-dashboard --dashboard-name atlas-pipeline

# 4. After all alignment jobs complete, normalization triggers automatically via Step Functions
# Or manually trigger:
python3 submit_normalization.py --tissues all --dynamo-table atlas-sample-tracking
```

### 16.3 Post-Run Validation

1. Query DynamoDB for completion summary per tissue
2. Review failed samples in S3 `failed/` prefix
3. Verify all 20 normalization outputs exist in S3
4. Spot-check: known housekeeping genes show consistent expression across tissues
5. Generate PCA plots per tissue to detect batch effects
6. Cross-check subset against GTEx for known tissue-specific genes

---

## 17. Risks, Weaknesses, and Alternatives

### 17.1 Existing Scripts Are Fundamentally Broken [Source: critical-review]

The most alarming finding is that the existing SLURM scripts would **not produce the intended results** even on the HPC cluster:
- STAR is invoked in single-cell mode for bulk RNA-seq data
- No gene counts are produced (`--quantMode GeneCounts` missing)
- The genome index lacks gene annotations
- The DESeq2 script imports Salmon output, not STAR output

**Implication**: This AWS migration is building and validating a new pipeline, not porting an existing one. The testing phase must be treated as pipeline development and validation.

### 17.2 Should You Use Nextflow Instead? [Source: critical-review]

**Arguments for Nextflow on AWS Batch**:
- Native AWS Batch executor with automatic job submission, dependencies, retries, S3 staging
- Built-in resume/retry: resumes from where it left off using cached results
- `nf-core/rnaseq` is a battle-tested pipeline doing exactly what this plan describes
- Industry standard for bioinformatics (Caris Life Sciences used it for 400,000 RNA-seq samples)

**Arguments for Step Functions + Batch (chosen approach)**:
- No Nextflow learning curve required
- More "AWS-native" — better integration with CloudWatch, IAM, DynamoDB
- Simpler for teams without bioinformatics workflow engine experience

**Recommendation**: Evaluate `nf-core/rnaseq` before building from scratch. If the team has or can acquire Nextflow experience, it is likely the better choice for an RNA-seq pipeline specifically.

### 17.3 SRA Metadata Quality [Source: critical-review]

SRA metadata issues are a bigger problem than they might appear:
- **Tissue ontology inconsistency**: "brain" vs "cerebral cortex" vs "hippocampus" — requires manual curation or ontology mapping
- **Mislabeled layouts**: Some "paired-end" samples are actually single-end or interleaved
- **Library prep variation**: polyA-selected vs ribo-depleted vs total RNA have systematically different profiles that DESeq2 cannot correct
- **Replicate bias**: Some BioProjects contribute hundreds of replicates of the same cell line

**Mitigation**: Invest significant effort in sample curation BEFORE running the pipeline. Several of the 20 "tissue" categories are actually **cell types** (lymphocytes, neutrophils, epithelium) — SRA queries for "epithelium" will return samples from vastly different biological contexts.

### 17.4 DESeq2 Normalization Limitations [Source: critical-review]

DESeq2's `estimateSizeFactors` assumes most genes are NOT differentially expressed across samples. For an atlas combining samples from dozens of labs, different library preparations, and different biological states, this assumption is strained.

**Recommendation**: Provide both raw counts and DESeq2-normalized counts. Consider also providing TPM (Transcripts Per Million) for cross-sample comparison, which doesn't require the same-distribution assumption.

### 17.5 `--outSAMtype None` Trade-off [Source: critical-review]

Skipping BAM output saves disk and time but means no way to visually inspect alignments (IGV) or run post-hoc QC tools (RSeQC, Qualimap).

**Compromise**: Keep BAMs for a random 5% of samples (for spot-checking) and discard the rest. Or accept the trade-off and re-run individual samples if issues are discovered.

### 17.6 Cost Risk: Spot Availability [Source: critical-review, performance]

The cost estimate assumes consistent Spot availability at ~30% of On-Demand. If forced to On-Demand for >30% of jobs, total compute could reach $1,500+.

**Mitigation**: Diversify instance types aggressively (6+ families specified) and implement On-Demand fallback after 3 Spot failures per job.

---

## 18. Implementation Timeline

| Week | Activity |
|---|---|
| 1 | **Sample curation**: Query SRA metadata, build curated manifest per tissue, review library prep and tissue ontology. Set up AWS infrastructure (Terraform). Request Spot vCPU quota increase. |
| 2 | **Build containers and index**: Create Docker images, build STAR index, push to ECR/S3. Implement all corrections from Section 2. Run Phase 0 (local testing). |
| 3 | **Integration testing**: Phase 1 (single sample on AWS) and Phase 2 (20 samples). Debug infrastructure wiring, error handling, Spot behavior. |
| 4 | **Validation testing**: Phase 3 (500 samples). Compare with GTEx. Tune quality thresholds. Implement strandedness detection. Calibrate cost estimates. |
| 5 | **Full-scale execution**: Submit all ~7,250 samples. Monitor via CloudWatch. Handle failures. |
| 6 | **QC, normalization, and delivery**: Run DESeq2 for all tissues. Generate QC report. Validate output. Package final atlas. |

**Total estimated timeline: 6 weeks** (assuming one person working full-time with AWS experience).

**Realistic timeline: 8-10 weeks** — sample curation (Week 1) could take 2-3 weeks if SRA metadata is messy, and integration testing often requires more iteration. [Source: critical-review]

---

## Appendix A: Target Tissue List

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

**Critical note**: Several of these are **cell types** (lymphocytes, neutrophils, fibrocytes, endothelium, epithelium), not tissues. The tissue/cell-type classification needs careful ontology mapping before querying SRA. [Source: critical-review]

## Appendix B: Maintainability Assessment [Source: maintainability]

### Modularity Strengths

1. **Clean separation between scheduling and processing.** AWS Batch handles compute orchestration; the container handles only bioinformatics logic. Either can be modified independently.
2. **Per-sample independence.** Each Batch job processes exactly one SRA ID with no cross-sample state. Trivially testable and resilient to individual failures.
3. **Normalization fully decoupled from alignment.** Can be re-run independently with different filtering criteria or normalization methods.
4. **Infrastructure parameterized via Terraform variables.** Switching environments requires only changing a `.tfvars` file.
5. **Input selection decoupled from processing.** The manifest CSV is the sole input contract.

### Known Coupling Points

1. **STAR-specific architecture**: Instance sizing, S3 index distribution, and early stopping are tailored to STAR. Switching to an alternative aligner (HISAT2, Salmon) would require changes across compute environment, container, and monitoring.
2. **Tissue-specific S3 paths**: Organized for normalization convenience. If other dimensions are needed later, use DynamoDB as the primary query index and treat S3 paths as an implementation detail.
3. **DynamoDB query limitations**: Simple for tracking but limited for ad-hoc analytics. Periodically export to S3 as Parquet and query with Athena if analytical queries become frequent.

### Aligner Abstraction (Future-Proofing) [Source: maintainability]

To reduce switching cost if the aligner changes:
```python
class Aligner:
    def get_resource_requirements(self) -> dict:
        """Return {'vcpus': N, 'memory_gib': M, 'index_size_gib': I}"""
    def load_index(self, index_path: str) -> None: ...
    def align(self, r1: str, r2: str, output_dir: str, threads: int) -> int: ...
    def get_gene_counts_path(self, output_dir: str) -> str: ...
    def get_mapping_rate(self, output_dir: str) -> float: ...
    def supports_early_stopping(self) -> bool: ...
```

## Appendix C: Compliance Checklist [Source: security]

- [ ] S3 Block Public Access enabled at account level
- [ ] All S3 buckets encrypted (SSE-S3)
- [ ] S3 bucket policy enforces TLS
- [ ] CloudTrail enabled for all regions with log file validation
- [ ] VPC Flow Logs enabled
- [ ] No public IP addresses on compute instances
- [ ] IAM roles follow least privilege principle
- [ ] Container images scanned for vulnerabilities
- [ ] DynamoDB point-in-time recovery enabled
- [ ] CloudWatch Alarms for security-relevant events
- [ ] All dbGaP-controlled accessions excluded from manifest
- [ ] No hardcoded credentials in container images or scripts
- [ ] EC2 Spot vCPU quota increased to 5,000+
