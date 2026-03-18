# Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas

---

## Table of Contents

1. [Executive Summary](#1-executive-summary)
2. [Target Dataset and Tissue Types](#2-target-dataset-and-tissue-types)
3. [HPC Reference Scripts — Issues to Correct Before AWS Implementation](#3-hpc-reference-scripts--issues-to-correct-before-aws-implementation)
4. [Pipeline Overview](#4-pipeline-overview)
5. [AWS Architecture](#5-aws-architecture)
6. [Resource Configuration](#6-resource-configuration)
7. [Pipeline Orchestration](#7-pipeline-orchestration)
8. [Detailed Stage Implementation](#8-detailed-stage-implementation)
9. [STAR Genome Index: Build and Distribution](#9-star-genome-index-build-and-distribution)
10. [Quality Filtering](#10-quality-filtering)
11. [Error Handling](#11-error-handling)
12. [Data Flow and Storage Lifecycle](#12-data-flow-and-storage-lifecycle)
13. [Infrastructure as Code](#13-infrastructure-as-code)
14. [Monitoring and Observability](#14-monitoring-and-observability)
15. [Cost Estimation](#15-cost-estimation)
16. [Testing Approach](#16-testing-approach)
17. [Pre-Run Checklist](#17-pre-run-checklist)
18. [Output Artifacts](#18-output-artifacts)
19. [Summary of Key Design Decisions](#19-summary-of-key-design-decisions)

---

## 1. Executive Summary

This plan describes the migration and scale-out of the Transcriptomics Atlas RNA-seq pipeline from a SLURM HPC cluster to AWS, processing approximately 7,250 SRA files (~17 TB compressed) across 20 human tissue types. The architecture is cloud-native: a dynamic cluster of EC2 Spot instances pull work from an SQS queue, the precomputed STAR genome index is served over NFS, results are stored in S3, and per-sample state is tracked in DynamoDB. Infrastructure is provisioned with Terraform.

**Key design choices:**

- **r7a.2xlarge** (8 vCPU / 64 GB RAM, AMD EPYC): most cost-efficient instance type for STAR alignment on this workload — fastest wall time, best cost per sample in comparative benchmarks.
- **Ensembl GRCh38 Release 111 toplevel** genome produces a ~29.5 GB STAR index — significantly smaller and faster than older releases — enabling all 64 GB of worker RAM to accommodate the index with headroom for alignment.
- **Early stopping**: STAR's `Log.progress.out` is monitored in real time; alignment is aborted when mapping rate falls below 30% after 10% of reads are processed, saving roughly 23% of total STAR CPU time across the full dataset.
- **Spot instances** with a 50–60% discount vs. on-demand pricing, with SQS-based fault tolerance for interruptions.
- **Estimated total cost**: approximately **$380–$500** for the full 7,250-file dataset with all optimizations applied, or roughly $0.05–0.07 per sample.

---

## 2. Target Dataset and Tissue Types

**20 tissue types** (from `tissues_list.txt`):

| # | Tissue | # | Tissue |
|---|--------|---|--------|
| 1 | adipose tissue | 11 | lymphocytes |
| 2 | breast cells | 12 | lymphoid tissue |
| 3 | endometrium | 13 | nervous cells |
| 4 | endothelium | 14 | neutrophiles |
| 5 | epithelium | 15 | ovarian cells |
| 6 | fibrocytes | 16 | prostate tissue |
| 7 | heart muscle | 17 | retina |
| 8 | intestine | 18 | smooth muscle |
| 9 | kidney cells | 19 | thyroid cells |
| 10 | liver tissues | 20 | urinary bladder |

**Input**: Up to 400 SRA files sampled per tissue; 100–200 high-quality files are expected to pass quality filtering per tissue. Total: ~7,250 files targeted, ~17 TB compressed.

**SRA hosting**: NCBI SRA files for human data are hosted in AWS S3 in `us-east-1`. Running the pipeline in the same region eliminates egress charges for downloads.

**Selection criteria applied at SRA metadata query time**: human origin, Illumina platform, paired-end reads, compressed file size 200 MB–30 GB.

---

## 3. HPC Reference Scripts — Issues to Correct Before AWS Implementation

The `star_pipeline/` directory contains SLURM scripts used as a reference for this migration. Examining them reveals issues that **must be corrected** in the AWS implementation; running the HPC scripts verbatim on AWS would produce scientifically invalid output or fail at scale.

### Issue 1: Wrong STAR Mode (Scientific Invalidity)

`star/star.slurm` invokes STAR with:
```bash
STAR --genomeDir "$INDEX" \
     --readFilesIn "$DIR_DATA"/"$i"_2.fastq "$DIR_DATA"/"$i"_1.fastq \
     --soloCBwhitelist None \
     --soloType CB_UMI_Simple \
     --outSAMtype BAM SortedByCoordinate \
     --outSAMattributes CR UR CY UY CB UB \
     --outFileNamePrefix STAR_"$i"
```

`--soloType CB_UMI_Simple` activates **STARsolo**, STAR's single-cell RNA-seq mode. This mode interprets reads as carrying cell barcodes and UMIs — assumptions that are false for bulk RNA-seq from SRA. It will produce garbage output and miss the gene-level counts entirely. The `--quantMode GeneCounts` flag specified by the task description is completely absent.

**Correction**: Replace the STARsolo invocation with bulk RNA-seq parameters including `--quantMode GeneCounts`. See §8.2 for the correct command.

### Issue 2: Read Order Reversal

The HPC script passes reads as `"$i"_2.fastq "$i"_1.fastq` (R2 before R1). While STAR handles strand-agnostic counting via the unstranded column of `ReadsPerGene.out.tab`, this ordering is non-standard. The canonical order is R1 first, R2 second. The AWS implementation uses the standard `_1.fastq _2.fastq` order.

### Issue 3: Outdated Download Tool

`sra/sra.slurm` uses `fastq-dump --split-files`, the older single-threaded SRA Toolkit conversion tool. Its replacement, `fasterq-dump`, is multi-threaded, significantly faster, and is the current recommendation from NCBI. The AWS implementation uses `prefetch` + `fasterq-dump`.

### Issue 4: DESeq2 Script Designed for Salmon, Not STAR

`DESeq2/salmon_deseq_tximport_export_atlas.R` imports data via `tximport` reading Salmon's `quant.sf` files — not STAR's `ReadsPerGene.out.tab`. Since the pipeline uses STAR for alignment and counting, the normalization script must read STAR GeneCounts output directly using `DESeqDataSetFromMatrix`, not `DESeqDataSetFromTximport`. See §8.3 for the corrected R script.

---

## 4. Pipeline Overview

The pipeline is a three-stage linear workflow per sample, followed by a per-tissue normalization stage:

```
NCBI SRA (public S3, us-east-1)
        │
        │  (no egress cost: same AWS region)
        ▼
┌─ Stage 1: Download & Convert ─────────────────────────┐
│  prefetch  →  {SRA_ID}.sra                            │
│  fasterq-dump  →  {SRA_ID}_1.fastq + {SRA_ID}_2.fastq│
│  delete .sra to reclaim EBS space                     │
└────────────────────────────────────────────────────────┘
        │
        ▼
┌─ Stage 2: Alignment (per sample) ─────────────────────┐
│  STAR --quantMode GeneCounts                          │
│       --readFilesIn _1.fastq _2.fastq                 │
│  → {SRA_ID}_ReadsPerGene.out.tab  (primary output)   │
│  → {SRA_ID}_Log.final.out         (alignment metrics) │
│  → {SRA_ID}_Log.progress.out      (real-time monitor) │
│  Early stopping if mapping rate < 30% at 10% reads   │
│  Upload counts to S3; delete local intermediates      │
└────────────────────────────────────────────────────────┘
        │  (after ≥100 successful samples per tissue)
        ▼
┌─ Stage 3: Normalization (per tissue, batch job) ───────┐
│  DESeq2 (R):                                          │
│    download all ReadsPerGene.out.tab for tissue       │
│    merge into count matrix                            │
│    estimateSizeFactors() + counts(normalized=TRUE)    │
│  → normalized_counts_{tissue}.tsv  → S3              │
└────────────────────────────────────────────────────────┘
```

Stage 3 runs once per tissue, triggered automatically when the target number of successful aligned samples is reached for that tissue. It does not wait for all 20 tissues to complete.

---

## 5. AWS Architecture

### 5.1 Services Used

| AWS Service | Role |
|---|---|
| **EC2 Spot** (r7a.2xlarge) | Worker nodes: download, convert, align |
| **EC2 AutoScaling Group** | Launch and terminate workers based on SQS queue depth |
| **SQS Standard Queue** | Distributes SRA IDs to workers; handles spot interruption recovery via visibility timeout |
| **SQS Dead-Letter Queue** | Captures persistently failing messages for manual inspection |
| **S3** | Reference genome + STAR index, per-sample count files, normalized outputs, logs |
| **EBS GP3** (550 GB per worker) | Worker local scratch storage for FASTQ, STAR temp, BAM intermediates |
| **EC2 NFS Server** (c6in.xlarge) | Serves precomputed STAR index to all workers over the network |
| **DynamoDB** | Per-sample state tracking (status, mapping rate, timestamps); deduplication across spot interruptions |
| **CloudWatch** | Custom metrics, logs, dashboards, alarms |
| **Terraform** | Infrastructure-as-code for reproducible deployment and full teardown |
| **Custom AMI** (Amazon Linux 2023) | Worker base image with STAR, SRA Toolkit, R/DESeq2, pipeline scripts pre-installed |

### 5.2 Architecture Diagram (Logical)

```
NCBI SRA (public S3, us-east-1)
         │
         │  no egress cost (same region)
         ▼
┌────────────────────────────────────────────────────────────────┐
│                        us-east-1 VPC (single AZ)               │
│                                                                │
│  ┌──────────────┐    SRA IDs     ┌───────────────────────┐     │
│  │  Queue loader│────────────────▶  SQS: atlas-sra-queue │     │
│  │  (coordinator│                │  visibility: 90 min   │     │
│  │   script)    │                └──────────┬────────────┘     │
│  └──────────────┘                           │ poll             │
│                                             ▼                  │
│  ┌──────────────────────────────────────────────────────────┐  │
│  │       EC2 AutoScaling Group (Spot r7a.2xlarge)           │  │
│  │  ┌──────────┐   ┌──────────┐  ...  ┌──────────┐         │  │
│  │  │ Worker 1 │   │ Worker 2 │       │ Worker N │         │  │
│  │  │ 550GB EBS│   │ 550GB EBS│       │ 550GB EBS│         │  │
│  │  └────┬─────┘   └────┬─────┘       └────┬─────┘         │  │
│  └───────┼──────────────┼─────────────────-┼────────────────┘  │
│          │  NFS mount   │                  │                   │
│          └──────────────▼──────────────────┘                   │
│                  ┌────────────────────┐                        │
│                  │   NFS Server       │                        │
│                  │   c6in.xlarge      │                        │
│                  │   32 GB EBS GP3    │                        │
│                  │   STAR index 29.5GB│                        │
│                  └────────────────────┘                        │
│                                                                │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────────────┐  │
│  │  S3 Buckets  │  │  DynamoDB    │  │  CloudWatch          │  │
│  │  reference   │  │  pipeline    │  │  metrics / logs /    │  │
│  │  results     │  │  state table │  │  alarms / dashboard  │  │
│  │  logs        │  │              │  │                      │  │
│  └──────────────┘  └──────────────┘  └──────────────────────┘  │
└────────────────────────────────────────────────────────────────┘
```

**Single Availability Zone**: All EC2 instances (workers and NFS server) are deployed in the same AZ (e.g., us-east-1a). This eliminates cross-AZ data transfer charges for NFS traffic and maximizes network throughput between the index server and workers.

---

## 6. Resource Configuration

### 6.1 Worker Instances

| Parameter | Value | Rationale |
|---|---|---|
| Instance type | **r7a.2xlarge** | 8 vCPU (8 physical AMD EPYC cores), 64 GB RAM. Benchmarked as the most cost-efficient type for STAR alignment on this workload: lowest wall time and lowest cost per 50-file batch among tested instance families. |
| Purchasing model | **Spot** with On-Demand fallback | 50–60% cost reduction. The r7a.2xlarge has a low interruption rate in us-east-1. Mean per-sample processing time is ~8 min, short enough that spot interruptions waste minimal work. |
| STAR threads | **8** | Matches physical core count. STAR scales nearly linearly to 8 physical cores; hyperthreading (SMT) provides diminishing returns for STAR's alignment workload beyond 8 threads. |
| RAM allocation | 64 GB | STAR index in RAM: ~29.5 GB. BAM sort buffer: up to 20 GB (typical 1–2 GB). fasterq-dump multi-thread cache: ~2–4 GB. OS + pipeline overhead: ~2 GB. Total headroom is comfortable. |
| EBS volume | **550 GB, GP3, 500 MiB/s, 3000 IOPS** | Worst-case: 30 GB SRA → ~220 GB FASTQ pair + ~100 GB fasterq-dump temp + ~50 GB STAR outputs ≈ 400 GB peak. 550 GB provides margin. GP3 at 500 MiB/s avoids I/O bottlenecks during multi-threaded fasterq-dump. |
| Concurrency per worker | **1 sample at a time** | Each worker processes one SRA ID sequentially: download → convert → align → upload → clean. This simplifies disk management and state tracking. |
| Target worker count | **50** | Empirically validated for this dataset: 50 × r7a.2xlarge spot processed ~7,200 files in approximately 22 hours wall time. AutoScaling adjusts between 0 and 100 based on SQS queue depth. |

### 6.2 NFS Index Server

| Parameter | Value |
|---|---|
| Instance type | c6in.xlarge (4 vCPU, 8 GB RAM, 25 Gbps network) |
| Storage | 32 GB EBS GP3 for the STAR index (29.5 GB) |
| Role | Serves the STAR index directory over NFS to all workers (read-only) |
| Scaling | Single instance is sufficient for 50 concurrent workers |
| Index load time | ~8–14 min for 50 workers to concurrently load the 29.5 GB index from NFS into their own RAM |
| Lifecycle | Running for the full duration of the pipeline (~22–24 h); cost is negligible relative to worker compute |

Workers mount the NFS share and STAR loads the index from it directly into the worker's RAM at the start of each alignment. There is no need to copy the index to each worker's local EBS. This eliminates the index copy overhead at instance startup and conserves worker EBS space.

### 6.3 DESeq2 Normalization Node

| Parameter | Value |
|---|---|
| Instance type | r6i.xlarge (4 vCPU, 32 GB RAM) on-demand |
| Role | Runs the R/DESeq2 normalization script per tissue type |
| Trigger | Launched (via AWS Batch or a CloudWatch Events rule) when ≥100 successful samples are recorded for a tissue in DynamoDB |
| Runtime | Minutes per tissue (normalization is computationally trivial compared to alignment) |
| Concurrency | Can run 20 normalization jobs in parallel, one per tissue |

---

## 7. Pipeline Orchestration

### 7.1 SRA ID Queue Population

Before workers launch, a lightweight coordinator script (runs locally or on a small EC2 instance) populates the SQS queue. It uses NCBI's Entrez API to query SRA metadata:

```
for each tissue in tissues_list.txt:
    query NCBI Entrez/esearch with:
        - organism: Homo sapiens
        - platform: ILLUMINA
        - library_layout: PAIRED
        - file size: 200MB–30GB
        - library strategy: RNA-Seq
    select up to 400 SRA accession IDs
    for each SRA ID:
        send SQS message:
            {
              "sra_id": "SRR13696760",
              "tissue": "liver tissues",
              "file_size_bytes": 2400000000
            }
        record in DynamoDB: status = "queued"
```

Total: ~8,000 SQS messages. The queue is populated before any worker instances are launched, so AutoScaling sees messages immediately and scales up.

### 7.2 Worker Instance Lifecycle

Each EC2 worker runs the following loop from instance user-data on startup:

```
1.  Mount NFS share:
      mount -t nfs ${NFS_HOST}:/data/star-index /mnt/star-index

2.  Start spot-termination monitor (background process):
      polls EC2 metadata every 5 s for termination notice

3.  Loop:
    a. Poll SQS queue (long-poll, 20 s wait)
       - If no message after queue empty: exit (instance self-terminates)

    b. Parse message: SRA_ID, TISSUE

    c. Check DynamoDB:
       - If status == "success": delete SQS message; continue
       - If tissue success_count >= 200: delete SQS message; continue (tissue complete)
       - Otherwise: update status = "processing", instance_id = self

    d. Stage 1 — Download & Convert (see §8.1)
       - On failure: update DynamoDB status; increment failure counter
       - After 3 failures: message goes to DLQ automatically via SQS redrive policy

    e. Stage 2 — STAR Alignment with early stopping (see §8.2)
       - Monitor Log.progress.out in background loop
       - Kill STAR if mapping_rate < 30% at ≥10% reads processed

    f. Evaluate alignment result:
       - If early-stopped or final mapping_rate < 30%:
           update DynamoDB: status = "low_quality", mapping_rate = X
           delete SQS message
       - If success:
           upload ReadsPerGene.out.tab to S3
           upload Log.final.out + pipeline.log to S3
           update DynamoDB: status = "success", mapping_rate = X, ...
           delete SQS message
           emit CloudWatch metrics

    g. Clean up scratch EBS:
       rm -rf /mnt/scratch/${SRA_ID}/

    h. Go to step 3a
```

### 7.3 AutoScaling Policy

- **Scale-out trigger**: `ApproximateNumberOfMessagesVisible / NumberOfRunningInstances > 10` — add instances, targeting 50 workers at peak.
- **Scale-in**: Workers self-terminate when the SQS queue is empty (no message received in one long-poll cycle). AutoScaling Group min=0 ensures no idle instances after the run completes.
- **Spot interruption handling**:
  - The background spot-termination monitor detects the 2-minute EC2 termination warning.
  - On detection: stop accepting new SQS messages; attempt to update DynamoDB status to `interrupted` if within the last 90 seconds.
  - The SQS message visibility timeout is set to **90 minutes** (covering the longest expected STAR alignment for a 30 GB SRA file). When the instance is terminated, the message becomes visible again after the timeout and is picked up by another worker.
  - Workers always check DynamoDB for `status = success` before processing — no double-processing after recovery.

### 7.4 Per-Tissue Normalization Trigger

A CloudWatch Events rule (or a lightweight Lambda polling DynamoDB) checks, every 30 minutes, whether any tissue has reached ≥100 successful samples. When the threshold is met for a tissue:

1. A DESeq2 normalization job is submitted to AWS Batch (or a dedicated EC2 instance is started).
2. The job downloads all `ReadsPerGene.out.tab` files for that tissue from S3.
3. DESeq2 normalizes the counts and writes a TSV to S3.
4. The job terminates.

Per-tissue normalization can begin as soon as a tissue's sample count threshold is met, independent of other tissues.

---

## 8. Detailed Stage Implementation

### 8.1 Stage 1: Download and Convert

```bash
#!/bin/bash
set -euo pipefail

SRA_ID="$1"
SCRATCH="/mnt/scratch/${SRA_ID}"
mkdir -p "${SCRATCH}/tmp"

log() { echo "[$(date -u +%FT%TZ)] [${SRA_ID}] $*"; }

# ── Download SRA file from NCBI S3 (us-east-1, no egress cost) ──────────────
log "Starting prefetch"
prefetch \
    --output-directory "${SCRATCH}" \
    --max-size 35g \
    --progress \
    "${SRA_ID}"
log "prefetch complete"

SRA_FILE="${SCRATCH}/${SRA_ID}/${SRA_ID}.sra"

# ── Convert to paired FASTQ (multi-threaded) ─────────────────────────────────
log "Starting fasterq-dump"
fasterq-dump \
    --outdir "${SCRATCH}" \
    --temp "${SCRATCH}/tmp" \
    --threads 8 \
    --split-files \
    --skip-technical \
    "${SRA_FILE}"
log "fasterq-dump complete"

# Remove the .sra file immediately to free EBS before alignment begins
rm -rf "${SCRATCH}/${SRA_ID}/"

# Verify paired-end files were produced
if [[ ! -f "${SCRATCH}/${SRA_ID}_1.fastq" || ! -f "${SCRATCH}/${SRA_ID}_2.fastq" ]]; then
    log "ERROR: paired FASTQ files not found after fasterq-dump"
    exit 1
fi
log "FASTQ files verified"
```

**Key notes**:
- `fasterq-dump --threads 8`: parallelises I/O; requires ~2–3× the output FASTQ size in temp space during conversion.
- `--split-files`: produces `{SRA_ID}_1.fastq` and `{SRA_ID}_2.fastq` for paired-end reads.
- `--skip-technical`: excludes technical reads (barcodes, linkers) that are not biological sequence.
- The `.sra` file is removed before alignment; with a 30 GB SRA file this frees up to 30 GB before the 220 GB FASTQ pair is fully resident on disk.
- **Failure handling**: non-zero exit from either tool → mark DynamoDB status as `download_failed`; do not delete the SQS message (retry up to 3×, then DLQ).

### 8.2 Stage 2: STAR Alignment

```bash
#!/bin/bash
set -euo pipefail

SRA_ID="$1"
TISSUE="$2"
SCRATCH="/mnt/scratch/${SRA_ID}"
INDEX="/mnt/star-index"          # NFS-mounted STAR index
OUT_DIR="${SCRATCH}/star_out"

mkdir -p "${OUT_DIR}" "${SCRATCH}/star_tmp"

log() { echo "[$(date -u +%FT%TZ)] [${SRA_ID}] $*"; }

# ── Launch STAR in background ─────────────────────────────────────────────────
log "Starting STAR alignment"
STAR \
    --runThreadN 8 \
    --genomeDir "${INDEX}" \
    --readFilesIn "${SCRATCH}/${SRA_ID}_1.fastq" "${SCRATCH}/${SRA_ID}_2.fastq" \
    --outSAMtype BAM SortedByCoordinate \
    --outSAMattributes NH HI AS NM \
    --quantMode GeneCounts \
    --outFileNamePrefix "${OUT_DIR}/${SRA_ID}_" \
    --outTmpDir "${SCRATCH}/star_tmp" \
    --limitBAMsortRAM 20000000000 \
    --outBAMsortingThreadN 4 &

STAR_PID=$!
PROGRESS_LOG="${OUT_DIR}/${SRA_ID}_Log.progress.out"
EARLY_STOP=false

# ── Early stopping monitor ────────────────────────────────────────────────────
# Kill STAR if mapping rate < 30% after 10% of reads have been processed.
# This saves ~23% of total STAR CPU time for low-quality / non-human samples.
while kill -0 "${STAR_PID}" 2>/dev/null; do
    sleep 30
    if [[ -f "${PROGRESS_LOG}" ]]; then
        # Log.progress.out columns: time | reads | % done | mapped% | unmapped%
        LAST_LINE=$(tail -1 "${PROGRESS_LOG}")
        PCT_DONE=$(echo "${LAST_LINE}" | awk '{print $3}' | tr -d '%')
        MAP_RATE=$(echo "${LAST_LINE}" | awk '{print $4}' | tr -d '%')

        if [[ -n "${PCT_DONE}" && -n "${MAP_RATE}" ]]; then
            if awk "BEGIN{exit !(${PCT_DONE}+0 >= 10)}"; then
                if awk "BEGIN{exit !(${MAP_RATE}+0 < 30)}"; then
                    log "EARLY STOP: mapping rate ${MAP_RATE}% < 30% at ${PCT_DONE}% reads"
                    kill "${STAR_PID}"
                    EARLY_STOP=true
                    break
                fi
            fi
        fi
    fi
done

wait "${STAR_PID}"
STAR_EXIT=$?

# ── Evaluate outcome ──────────────────────────────────────────────────────────
FINAL_LOG="${OUT_DIR}/${SRA_ID}_Log.final.out"

if [[ "${EARLY_STOP}" == "true" ]]; then
    # Record as low_quality; do not upload counts
    update_dynamodb "${SRA_ID}" "low_quality" "${MAP_RATE}"
    log "Sample discarded: low mapping rate (early stop)"

elif [[ ${STAR_EXIT} -ne 0 ]]; then
    log "ERROR: STAR exited with code ${STAR_EXIT}"
    update_dynamodb "${SRA_ID}" "alignment_error" ""
    exit ${STAR_EXIT}

else
    # Extract final mapping rate from Log.final.out
    FINAL_MAP=$(grep "Uniquely mapped reads %" "${FINAL_LOG}" | \
                awk -F'|' '{print $2}' | tr -d '[:space:]%')

    if awk "BEGIN{exit !(${FINAL_MAP}+0 >= 30)}"; then
        log "Alignment succeeded: mapping rate ${FINAL_MAP}%"
        aws s3 cp "${OUT_DIR}/${SRA_ID}_ReadsPerGene.out.tab" \
            "s3://atlas-results/counts/${TISSUE}/${SRA_ID}_counts.tab"
        aws s3 cp "${FINAL_LOG}" \
            "s3://atlas-logs/${SRA_ID}/Log.final.out"
        update_dynamodb "${SRA_ID}" "success" "${FINAL_MAP}"
    else
        log "Sample discarded: final mapping rate ${FINAL_MAP}% < 30%"
        update_dynamodb "${SRA_ID}" "low_quality" "${FINAL_MAP}"
    fi
fi

# Upload pipeline log regardless of outcome
aws s3 cp /var/log/pipeline_${SRA_ID}.log "s3://atlas-logs/${SRA_ID}/pipeline.log"
```

**Correct STAR parameters for bulk RNA-seq** (contrasted with the HPC reference scripts which incorrectly use STARsolo):

| Parameter | Value | Purpose |
|---|---|---|
| `--quantMode GeneCounts` | required | Produces `ReadsPerGene.out.tab` with per-gene counts (unstranded, fwd, rev columns). **This is the correct output for bulk RNA-seq. It is absent from the HPC reference scripts.** |
| `--runThreadN 8` | matches physical cores | Optimal for r7a.2xlarge |
| `--outSAMtype BAM SortedByCoordinate` | coordinate-sorted BAM | Needed for downstream tools if BAM is kept; can switch to `None` to skip BAM for count-only pipelines (saves ~30 GB EBS per sample) |
| `--limitBAMsortRAM 20000000000` | 20 GB cap | Prevents runaway memory use during BAM coordinate sorting |
| `--outTmpDir` | separate directory | STAR's internal sort temp; isolated from FASTQ files |

**Note on BAM output**: For a pure count-based atlas, `--outSAMtype None` can be used instead of writing a BAM file. This eliminates BAM writing time and ~30–80 GB of temporary EBS usage per sample, enabling a smaller 300 GB EBS volume and faster per-sample runtime.

### 8.3 Stage 3: DESeq2 Normalization (Per Tissue)

The normalization R script reads STAR `ReadsPerGene.out.tab` files directly (not Salmon `quant.sf` files as in the reference DESeq2 script, which uses `tximport` and is incompatible with STAR output):

```r
#!/usr/bin/env Rscript
library(DESeq2)
library(dplyr)

tissue     <- Sys.getenv("TISSUE_NAME")     # e.g. "liver_tissues"
counts_dir <- Sys.getenv("COUNTS_DIR")      # local directory with downloaded count files
out_bucket <- Sys.getenv("OUT_BUCKET")      # S3 bucket for results

# ── Load all per-sample STAR GeneCounts files ─────────────────────────────────
count_files  <- list.files(counts_dir, pattern = "_counts\\.tab$", full.names = TRUE)
sample_ids   <- sub("_counts\\.tab$", "", basename(count_files))

if (length(count_files) < 2) {
    stop("Need at least 2 samples for DESeq2 normalization; found: ", length(count_files))
}

read_star_counts <- function(f) {
    # ReadsPerGene.out.tab: 4 header lines, then gene_id | unstranded | fwd | rev
    # Column 2 (unstranded) is used for atlas-level normalization
    d <- read.table(f, header = FALSE, skip = 4, sep = "\t",
                    col.names = c("gene_id", "unstranded", "fwd", "rev"))
    d[, c("gene_id", "unstranded")]
}

count_list <- lapply(count_files, read_star_counts)
names(count_list) <- sample_ids

# Merge all samples on gene_id (all=TRUE fills missing with NA → 0)
count_matrix <- Reduce(function(a, b) merge(a, b, by = "gene_id", all = TRUE), count_list)
rownames(count_matrix) <- count_matrix$gene_id
count_matrix <- count_matrix[, -1]
count_matrix[is.na(count_matrix)] <- 0L
count_matrix <- as.matrix(count_matrix)
colnames(count_matrix) <- sample_ids

# ── DESeq2 normalization ──────────────────────────────────────────────────────
col_data <- data.frame(sample = sample_ids, row.names = sample_ids)
dds <- DESeqDataSetFromMatrix(
    countData = count_matrix,
    colData   = col_data,
    design    = ~ 1         # no experimental contrast; atlas-level normalization
)

dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

# ── Export ────────────────────────────────────────────────────────────────────
out_file <- file.path(counts_dir, paste0("normalized_counts_", tissue, ".tsv"))
write.table(normalized_counts, file = out_file,
            sep = "\t", quote = FALSE, col.names = NA)

# Upload to S3
system(paste0(
    "aws s3 cp ", out_file,
    " s3://", out_bucket, "/normalized/", tissue, "/normalized_counts.tsv"
))
message("Normalization complete for tissue: ", tissue,
        " — ", ncol(normalized_counts), " samples, ", nrow(normalized_counts), " genes")
```

**Key corrections vs. the HPC reference R script**:
- Uses `DESeqDataSetFromMatrix` instead of `DESeqDataSetFromTximport` (which is for Salmon).
- Reads STAR's `ReadsPerGene.out.tab` (4-column tab-separated, 4 header lines to skip) rather than Salmon's `quant.sf`.
- Uses `design = ~ 1` because the atlas does not model experimental contrasts; size factor estimation is done for cross-sample normalization only.

---

## 9. STAR Genome Index: Build and Distribution

### 9.1 Index Generation (One-Time Setup)

The STAR index is built once from the human reference genome and annotation, then stored on S3. This is run on a memory-optimized instance before any pipeline workers launch.

```bash
#!/bin/bash
# Instance: r6i.8xlarge (256 GB RAM) or r6i.4xlarge (128 GB, sufficient for Release 111)
# Ensembl Release 111 toplevel FASTA requires ~100–168 GB RAM for genomeGenerate

INDEX_DIR=/data/star-index-grch38-r111
REF_FASTA=/data/ref/Homo_sapiens.GRCh38.dna.toplevel.fa  # Ensembl Release 111
GTF=/data/ref/Homo_sapiens.GRCh38.111.gtf

mkdir -p "${INDEX_DIR}"

# Download reference from Ensembl FTP (one-time)
# wget -P /data/ref/ "https://ftp.ensembl.org/pub/release-111/fasta/homo_sapiens/dna/Homo_sapiens.GRCh38.dna.toplevel.fa.gz"
# wget -P /data/ref/ "https://ftp.ensembl.org/pub/release-111/gtf/homo_sapiens/Homo_sapiens.GRCh38.111.gtf.gz"
# gunzip /data/ref/*.gz

STAR \
    --runMode genomeGenerate \
    --runThreadN 16 \
    --genomeDir "${INDEX_DIR}" \
    --genomeFastaFiles "${REF_FASTA}" \
    --sjdbGTFfile "${GTF}" \
    --limitGenomeGenerateRAM 168000000000

# Upload index to S3 (one-time; index is reused for all workers)
aws s3 sync "${INDEX_DIR}/" s3://atlas-reference/star-index-grch38-r111/

# Also upload reference files for reproducibility
aws s3 cp "${REF_FASTA}" s3://atlas-reference/genome/
aws s3 cp "${GTF}"       s3://atlas-reference/genome/
```

**Genome release choice**: Ensembl GRCh38 **Release 111** (toplevel FASTA) produces a ~29.5 GB STAR index. This is substantially smaller and faster to load than earlier releases (e.g., Release 108 produced an ~85 GB index, taking 3× longer to load and requiring significantly more RAM). The mapping rate difference between releases is less than 1% for this dataset.

### 9.2 Index Distribution to Workers

**Strategy**: A dedicated NFS server (c6in.xlarge) hosts the index and serves it read-only to all workers in the same AZ over the network.

**NFS server setup** (via Terraform + EC2 user-data):
```bash
# ── NFS Server (c6in.xlarge) user-data ────────────────────────────────────────
yum install -y nfs-utils

# Download index from S3
aws s3 sync s3://atlas-reference/star-index-grch38-r111/ /data/star-index/

# Export over NFS (read-only, same-AZ subnet)
echo "/data/star-index 10.0.0.0/24(ro,sync,no_subtree_check,no_root_squash)" \
    >> /etc/exports
exportfs -a
systemctl enable --now nfs-server
```

**Worker mount** (in worker user-data):
```bash
NFS_HOST=$(aws ssm get-parameter --name /atlas/nfs-server-ip --query 'Parameter.Value' --output text)
mkdir -p /mnt/star-index
mount -t nfs -o ro,hard,timeo=60,retrans=3 \
    "${NFS_HOST}:/data/star-index" /mnt/star-index
```

**Why NFS instead of per-worker S3 download or EBS snapshot**:
- **NFS**: Workers load the index into RAM from NFS (~8–14 min for 50 concurrent workers). No per-worker EBS space needed for the index. NFS server cost for ~22 h is ~$5.
- **Per-worker S3 download**: Would cost ~$14.75 in S3 data transfer (29.5 GB × 50 workers × $0.01/GB) and add 5–10 min initialization per worker.
- **EBS snapshot + pre-warm**: More complex to manage; NFS is simpler for a homogeneous fleet.

**Index loaded into RAM**: STAR loads the genome index into memory on first use (`--genomeLoad LoadAndKeep` or default load). With the 29.5 GB index and 64 GB RAM on r7a.2xlarge, there is ~30 GB remaining for FASTQ buffers and BAM sorting.

---

## 10. Quality Filtering

Quality control occurs at three distinct points in the pipeline.

### 10.1 Pre-Alignment: Metadata-Based Filtering

Applied during SRA ID selection before populating the SQS queue:

| Filter | Value | Purpose |
|---|---|---|
| Organism | Homo sapiens | Primary species filter (may produce false positives) |
| Platform | ILLUMINA | Short-read platform required for STAR |
| Library layout | PAIRED | Required for paired-end `--readFilesIn` |
| Compressed file size | 200 MB – 30 GB | Excludes tiny test files (<200 MB) and oversized datasets (>30 GB) |
| Library strategy | RNA-Seq preferred | Exclude WGS, WXS, AMPLICON — wrong library prep for transcriptomics |

**Important caveat**: SRA metadata queries return false positives. Samples labeled as "Homo sapiens" may contain data from other organisms, mouse xenografts, or contaminated libraries. These are caught by the mapping rate threshold in the next step.

### 10.2 During Alignment: Early Stopping

Implemented in the STAR monitoring loop (§8.2):

- **Trigger**: STAR's `Log.progress.out` is polled every 30 seconds.
- **Activation**: After ≥10% of total reads have been processed.
- **Threshold**: If the current mapping rate is <30%, STAR is killed immediately.
- **Savings**: Approximately 23% of total STAR CPU time is saved across the full dataset by aborting non-human / low-quality samples early.
- **Recording**: The sample is marked `status = low_quality` in DynamoDB with the actual mapping rate stored. The SQS message is deleted (the sample is not retried — low quality is an intrinsic data property, not a transient error).

### 10.3 Post-Alignment: Final Mapping Rate Check

For samples that complete alignment without early stopping, a final check on `Log.final.out` applies the same 30% mapping rate threshold before uploading counts to S3. This catches borderline cases that narrowly passed the early-stop check at 10% reads but ultimately produced poor alignments overall.

### 10.4 Per-Tissue Sample Count Tracking

- Up to 400 SRA IDs are queued per tissue to account for quality losses.
- DynamoDB tracks `status = success` count per tissue via a GSI on `(tissue, status)`.
- Workers check this count before starting a new sample: if the tissue has already accumulated ≥200 successful samples, the worker deletes the SQS message and moves to the next one.
- This prevents over-processing once tissue targets are met.

---

## 11. Error Handling

### 11.1 Download Failures

| Failure Scenario | Worker Action |
|---|---|
| `prefetch` network timeout / transient AWS error | Retry up to 3×; exponential backoff (30 s, 60 s, 120 s); after 3 failures → mark `download_failed`, do not delete SQS message → goes to DLQ after maxReceiveCount=3 |
| SRA accession not found / not public | Mark `status = not_found`; delete SQS message; no retry |
| Disk full on EBS during download | CloudWatch alarm on low EBS space; instance writes error to log, exits loop, terminates itself; SQS message becomes visible again after timeout |
| `fasterq-dump` produces single-end output (not paired) | Detected by file existence check; mark `status = conversion_error`; retry once; then DLQ |

### 11.2 Alignment Failures

| Failure Scenario | Worker Action |
|---|---|
| STAR OOM (exceeds `--limitBAMsortRAM`) | Mark `status = oom_error`; upload error log to S3; delete message (do not retry on same instance type — requeue to a high-memory DLQ for manual reprocessing on r7a.4xlarge) |
| STAR crash (non-zero exit, not OOM) | Mark `status = alignment_error`; retry up to 2×; then DLQ |
| Early stopping (mapping rate < 30%) | Mark `status = low_quality`; delete SQS message; no retry |
| FASTQ file malformed / truncated | `fasterq-dump` exits non-zero; mark `status = conversion_error`; DLQ |
| NFS mount lost mid-alignment | STAR exits with I/O error; worker attempts re-mount once; on failure, marks status as `alignment_error` and exits |

### 11.3 Spot Instance Interruption

- A background process on each worker polls the EC2 instance metadata endpoint (`/latest/meta-data/spot/termination-time`) every 5 seconds.
- On detection of a 2-minute termination notice:
  1. Stop accepting new SQS messages.
  2. If the current sample has >90 seconds remaining (estimated), leave the SQS message alone — the 90-minute visibility timeout will cause it to reappear for another worker.
  3. Write `status = interrupted` to DynamoDB if time allows.
- The SQS visibility timeout of **90 minutes** covers the worst-case alignment duration (a 30 GB SRA file). This ensures interrupted samples are eventually retried by another worker.
- Workers always check DynamoDB for `status = success` before beginning a sample — no double-processing after recovery.

### 11.4 Dead-Letter Queue

SQS messages that exceed `maxReceiveCount = 3` are moved to a Dead-Letter Queue (`atlas-sra-dlq`). A CloudWatch Alarm fires when DLQ depth > 0. Manual inspection determines whether to:
- Requeue the message for retry.
- Escalate the instance type (e.g., for OOM errors).
- Discard the sample (corrupt SRA file).

### 11.5 DESeq2 Normalization Failures

- The R script wraps the main body in `tryCatch`; failures are logged to CloudWatch Logs and an SNS notification is sent.
- Typical failure causes: insufficient samples (<2 in DESeq2), a corrupt count file producing `NA`s throughout, or R package version mismatches in the AMI.
- On failure: fix the root cause and re-run the normalization job for the affected tissue.

---

## 12. Data Flow and Storage Lifecycle

### 12.1 S3 Bucket Structure

```
s3://atlas-reference/
    genome/
        Homo_sapiens.GRCh38.dna.toplevel.fa    # GRCh38 Ensembl Release 111
        Homo_sapiens.GRCh38.111.gtf
    star-index-grch38-r111/                     # Precomputed index (~29.5 GB)

s3://atlas-results/
    counts/{tissue}/{sra_id}_counts.tab         # STAR GeneCounts per sample
    normalized/{tissue}/normalized_counts.tsv   # DESeq2 normalized matrix per tissue

s3://atlas-logs/
    {sra_id}/
        Log.final.out                           # STAR alignment summary
        pipeline.log                            # Full per-sample worker log
    pipeline_summary.tsv                        # Aggregated: tissue/status/mapping_rate/runtime per sample
```

### 12.2 Temporary Storage Lifecycle (Per Worker, EBS)

The EBS volume is the transient workspace for each sample. Files are created and deleted in strict sequence:

```
── Sequence of disk events for one sample ─────────────────────────────────
[1] prefetch:
    /mnt/scratch/{sra_id}/{sra_id}.sra          ~2.5 GB avg, up to 30 GB

[2] fasterq-dump:
    /mnt/scratch/{sra_id}/tmp/                   temp buffers (~2× FASTQ size)
    /mnt/scratch/{sra_id}/{sra_id}_1.fastq       ~half of pair (3–100+ GB)
    /mnt/scratch/{sra_id}/{sra_id}_2.fastq       ~half of pair

[3] delete .sra (immediately after fasterq-dump):
    rm -rf /mnt/scratch/{sra_id}/{sra_id}/       frees 2.5–30 GB

[4] STAR alignment:
    /mnt/scratch/{sra_id}/star_tmp/              STAR internal sort temp
    /mnt/scratch/{sra_id}/star_out/*.bam         coordinate-sorted BAM
    /mnt/scratch/{sra_id}/star_out/*ReadsPerGene.out.tab  ← primary output
    /mnt/scratch/{sra_id}/star_out/*.Log.*       alignment logs

[5] upload results to S3 → delete:
    ReadsPerGene.out.tab → S3 → deleted locally
    Log.final.out        → S3 → deleted locally
    BAM files            → deleted (not archived)

[6] full cleanup:
    rm -rf /mnt/scratch/{sra_id}/

Peak EBS usage:
    Worst case (30 GB SRA): SRA(30) + FASTQ(220) + temp(100) + STAR(50) ≈ 400 GB
    Typical (2.5 GB SRA): SRA(2.5) + FASTQ(18) + temp(8) + STAR(5) ≈ 34 GB
    EBS budget: 550 GB — comfortable for worst case, 6× headroom for typical case
```

### 12.3 DynamoDB Schema

**Table**: `atlas-pipeline-state`
**Billing mode**: On-demand (pay-per-request; ~7,250 rows, minimal cost)

| Attribute | Type | Notes |
|---|---|---|
| `sra_id` (PK) | String | SRA accession (e.g., `SRR13696760`) |
| `tissue` | String | Tissue label (e.g., `liver tissues`) |
| `status` | String | `queued` / `processing` / `success` / `low_quality` / `download_failed` / `alignment_error` / `oom_error` / `interrupted` / `not_found` |
| `mapping_rate` | Number | Final or early-stop mapping rate (%) |
| `instance_id` | String | EC2 instance ID that processed this sample |
| `start_time` | String | ISO 8601 UTC |
| `end_time` | String | ISO 8601 UTC |
| `star_runtime_sec` | Number | STAR alignment wall-clock time |
| `file_size_bytes` | Number | SRA compressed file size |
| `error_message` | String | Error details for failed statuses |

**GSI**: `(tissue, status)` — used to count successful samples per tissue and to trigger normalization.

---

## 13. Infrastructure as Code

All AWS resources are defined in Terraform for reproducible deployment and clean teardown after the run.

```hcl
# ── Key Terraform resources ────────────────────────────────────────────────────

# VPC + single-AZ subnet (all instances in same AZ for NFS locality)
# Security groups: workers↔NFS on port 2049 (NFS), workers→internet (SRA download)

# SQS queues
resource "aws_sqs_queue" "main" {
  name                       = "atlas-sra-queue"
  visibility_timeout_seconds = 5400   # 90 minutes
  message_retention_seconds  = 604800 # 7 days
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.dlq.arn
    maxReceiveCount     = 3
  })
}
resource "aws_sqs_queue" "dlq" {
  name = "atlas-sra-dlq"
}

# DynamoDB
resource "aws_dynamodb_table" "state" {
  name         = "atlas-pipeline-state"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "sra_id"
  attribute { name = "sra_id" type = "S" }
  attribute { name = "tissue" type = "S" }
  attribute { name = "status" type = "S" }
  global_secondary_index {
    name            = "tissue-status-index"
    hash_key        = "tissue"
    range_key       = "status"
    projection_type = "ALL"
  }
}

# S3 buckets (reference, results, logs)
# IAM: worker role with S3 read on atlas-reference, S3 write on atlas-results + atlas-logs,
#       SQS receive/delete, DynamoDB put/get/update, CloudWatch put-metric-data

# Launch Template for worker (Spot)
resource "aws_launch_template" "worker" {
  name_prefix   = "atlas-worker-"
  image_id      = var.worker_ami_id     # custom AMI with STAR, SRA Toolkit, R, DESeq2
  instance_type = "r7a.2xlarge"

  instance_market_options {
    market_type = "spot"
    spot_options {
      instance_interruption_behavior = "terminate"
      max_price                      = "0.45"  # ~75% of on-demand; adjust to market
    }
  }

  block_device_mappings {
    device_name = "/dev/xvda"
    ebs {
      volume_size           = 550
      volume_type           = "gp3"
      throughput            = 500
      iops                  = 3000
      delete_on_termination = true
    }
  }

  iam_instance_profile { arn = aws_iam_instance_profile.worker.arn }
  vpc_security_group_ids = [aws_security_group.worker.id]
  user_data = base64encode(file("${path.module}/scripts/worker-userdata.sh"))
}

# AutoScaling Group
resource "aws_autoscaling_group" "workers" {
  name                = "atlas-workers"
  min_size            = 0
  max_size            = 100
  desired_capacity    = 0
  vpc_zone_identifier = [var.single_az_subnet_id]

  launch_template {
    id      = aws_launch_template.worker.id
    version = "$Latest"
  }
}

# Target tracking: scale based on SQS depth relative to running instances
resource "aws_autoscaling_policy" "sqs_tracking" {
  name                   = "atlas-sqs-tracking"
  autoscaling_group_name = aws_autoscaling_group.workers.name
  policy_type            = "TargetTrackingScaling"
  target_tracking_configuration {
    customized_metric_specification {
      metrics {
        label = "SQS messages per running instance"
        id    = "m1"
        metric_stat {
          metric { namespace = "AWS/SQS"; metric_name = "ApproximateNumberOfMessagesVisible"
                   dimensions { name = "QueueName"; value = aws_sqs_queue.main.name } }
          stat = "Sum"
        }
        return_data = false
      }
      metrics {
        label = "Running instances"
        id    = "m2"
        metric_stat {
          metric { namespace = "AWS/AutoScaling"; metric_name = "GroupInServiceInstances"
                   dimensions { name = "AutoScalingGroupName"; value = aws_autoscaling_group.workers.name } }
          stat = "Average"
        }
        return_data = false
      }
      metrics {
        label       = "SQS depth per instance"
        id          = "e1"
        expression  = "m1 / m2"
        return_data = true
      }
    }
    target_value = 10.0   # trigger scale-out when >10 messages per running instance
  }
}
```

**Custom AMI** (built with EC2 Image Builder or Packer):
- Base: Amazon Linux 2023
- STAR 2.7.10b (compiled from source or conda-forge)
- SRA Toolkit 3.x (latest)
- R 4.x + Bioconductor DESeq2
- `nfs-utils` (NFS client)
- Pipeline wrapper scripts (installed to `/usr/local/bin/atlas-worker.sh`)
- AWS CLI v2

---

## 14. Monitoring and Observability

### 14.1 Custom CloudWatch Metrics

Workers emit custom metrics via `aws cloudwatch put-metric-data` at the end of each sample:

| Metric Name | Unit | Description |
|---|---|---|
| `SamplesCompleted` | Count | Successful alignments per tissue |
| `SamplesLowQuality` | Count | Early-stopped or final mapping rate < 30% |
| `MappingRatePct` | Percent | Per-sample uniquely mapped reads % |
| `STARRuntimeSeconds` | Seconds | Per-sample STAR wall time |
| `EBSUsedGB` | Gigabytes | Peak scratch disk usage per sample |
| `SpotInterruptions` | Count | Interruptions detected per instance |

### 14.2 CloudWatch Dashboard

Real-time view of pipeline health:
- SQS `ApproximateNumberOfMessagesVisible` (remaining work)
- AutoScaling `GroupInServiceInstances` (running worker count)
- Successful sample count per tissue (from DynamoDB GSI query emitted every 5 min by a lightweight Lambda)
- Rolling average mapping rate (1-hour window)
- Spot interruption rate
- EBS usage percentiles (P50, P95)
- DLQ depth

### 14.3 CloudWatch Alarms

| Alarm | Threshold | Action |
|---|---|---|
| DLQ depth > 0 | Any | SNS alert to team immediately |
| Average mapping rate < 40% (rolling 1h) | 2 consecutive periods | SNS alert — data quality concern |
| SQS queue empty but total success count < 6,500 | End of run | SNS alert — pipeline ended early |
| EBS free space < 80 GB on any instance | Per-instance | CloudWatch Logs warning; instance exits cleanly |
| Worker count stuck at 0 for > 30 min with messages in queue | — | SNS alert — AutoScaling issue |

### 14.4 Per-Sample Logs

Each worker writes a timestamped log (`/var/log/pipeline_{SRA_ID}.log`) capturing:
- Download start/end times
- fasterq-dump output
- STAR progress samples (mapping rate checkpoints)
- Early stop decisions
- S3 upload confirmations
- DynamoDB update results
- Cleanup status

This log is uploaded to `s3://atlas-logs/{SRA_ID}/pipeline.log` regardless of alignment outcome.

---

## 15. Cost Estimation

All costs in AWS us-east-1. Spot pricing estimated at ~55% below on-demand for r7a.2xlarge.

### 15.1 Compute (EC2 Spot)

| Parameter | Value |
|---|---|
| Instance type | r7a.2xlarge |
| On-demand price | ~$0.6086/h |
| Estimated spot price | ~$0.24–0.30/h |
| Worker-hours for 7,250 files | ~50 workers × 22 h ≈ 1,100 worker-hours |
| Compute cost at $0.27/h | **~$297** |

### 15.2 Storage (EBS + S3)

| Item | Calculation | Cost |
|---|---|---|
| EBS GP3 per instance | 50 × 550 GB × 22h/730h × $0.08/GB-mo | ~$66 |
| S3: gene count files (7,250 × ~2 MB) | 14.5 GB × $0.023/GB-mo | ~$0.33 |
| S3: logs (7,250 × ~1 MB) | 7.25 GB × $0.023/GB-mo | ~$0.17 |
| S3: reference + index (29.5 + 3 GB reference) | 32.5 GB × $0.023/GB-mo | ~$0.75/mo |
| **Storage total** | | **~$67** |

### 15.3 Data Transfer

| Item | Cost |
|---|---|
| SRA downloads from NCBI S3 (same region, no egress) | $0 |
| NFS index traffic (same AZ, intra-AZ) | ~$0 |
| S3 uploads (results + logs, ~20 GB total) | ~$1 |
| CloudWatch custom metrics (~72,500 data points) | ~$2 |
| **Transfer total** | **~$3** |

### 15.4 Other Services

| Service | Cost |
|---|---|
| NFS server (c6in.xlarge, 22h on-demand at ~$0.22/h) | ~$5 |
| DynamoDB (on-demand, ~7,250 writes + reads) | ~$1 |
| SQS (7,250 messages × ~20 API calls) | <$1 |
| DESeq2 normalization (r6i.xlarge, 20 tissues × 15 min) | ~$1 |
| **Other total** | **~$8** |

### 15.5 Total Cost Summary

| Category | Estimated Cost |
|---|---|
| Compute (EC2 Spot) | ~$297 |
| Storage (EBS + S3) | ~$67 |
| Data transfer | ~$3 |
| Other services | ~$8 |
| **Grand total** | **~$375–$480** |
| **Cost per sample** | **~$0.052–$0.066** |

**Key cost levers**:
- Spot vs. on-demand: ~50–60% savings on compute (~$370 savings vs. on-demand)
- Early stopping: ~23% reduction in STAR CPU → ~$50 compute savings
- Ensembl Release 111 (29.5 GB) vs. Release 108 (85 GB): 3× smaller index → faster load time, more RAM headroom
- Without spot instances (on-demand only): ~$750–$950 total

**Budget safeguards**: Set AWS Budgets alarms at $200, $400, and $600 thresholds. At $600, trigger an SNS alarm and optionally pause the AutoScaling Group.

---

## 16. Testing Approach

Testing proceeds in four escalating stages, gating on each stage's success before proceeding.

### 16.1 Unit and Static Tests (Local / CI)

Before deploying any AWS infrastructure:

- **Shell scripts**: Lint all worker scripts with `shellcheck`; fix all warnings.
- **STAR command dry run**: Run STAR with a tiny synthetic FASTQ (100 reads) locally with `--quantMode GeneCounts`; verify `ReadsPerGene.out.tab` is produced and has the expected 4-column format.
- **R script unit test**: Run the DESeq2 normalization script against a synthetic 3-sample count matrix (generated from Poisson distribution); verify normalization produces finite non-negative values and correct file format.
- **DynamoDB state machine**: Use DynamoDB Local or `moto` (Python) to simulate all state transitions; verify idempotency (re-processing a `success` sample is a no-op).
- **Terraform plan**: Run `terraform plan` against a test AWS account; confirm no unintended resource modifications.

### 16.2 Small-Scale Smoke Test (5 Samples, 2 Workers)

Validate the complete AWS pipeline end-to-end with 5 hand-selected SRA IDs covering the file size range:

| Test SRA ID | Tissue | Compressed Size | Expected Outcome |
|---|---|---|---|
| A (known good) | liver tissues | 200 MB | success, mapping rate ~70% |
| B (known good) | kidney cells | 1 GB | success |
| C (known good) | liver tissues | 5 GB | success |
| D (known large) | breast cells | 15 GB | success; verify EBS handling |
| E (known low quality) | any | any | early stop, `low_quality` |

```bash
# Populate queue with 5 test SRA IDs
./scripts/populate-queue.sh --sra-ids A,B,C,D,E --tissues "liver tissues,kidney cells,breast cells"
# Launch 2 workers
terraform apply -var="desired_capacity=2" -var="max_capacity=2"
```

**Validation checklist**:
- [ ] All 5 SRA files download without error
- [ ] fasterq-dump produces `_1.fastq` and `_2.fastq` for each
- [ ] STAR produces `ReadsPerGene.out.tab` for samples with mapping rate ≥ 30%
- [ ] `ReadsPerGene.out.tab` has 4 columns and >60,000 gene rows (GRCh38 toplevel)
- [ ] Early-stop triggers correctly for sample E; DynamoDB records `low_quality`
- [ ] Count files for successful samples are present in S3 at correct paths
- [ ] DynamoDB records correct status and mapping rate for all 5 samples
- [ ] DESeq2 normalization runs on the 3 successful liver samples (minimum ≥2)
- [ ] Normalized TSV is non-empty and uploadable to S3
- [ ] CloudWatch receives custom metrics from workers
- [ ] EBS scratch is clean after each sample
- [ ] Workers terminate after queue is empty (AutoScaling scales to 0)
- [ ] Cost for 5-file test: < $2

**Expected runtime**: 30–60 minutes with 2 workers.

### 16.3 Medium-Scale Validation (100 Files, 2 Tissues)

Run 50 files per tissue for 2 tissues (e.g., liver and kidney) with 10 workers:

```bash
./scripts/populate-queue.sh --tissues "liver tissues,kidney cells" --limit 50
terraform apply -var="desired_capacity=10" -var="max_capacity=10"
```

**Validation checklist**:
- [ ] Mapping rate distribution is realistic (most samples >60%, some outliers <30% caught by early stop)
- [ ] Early stopping triggers on at least 1–2 samples across 100 inputs
- [ ] Spot interruption recovery: manually terminate 1 worker mid-job; confirm the sample is re-processed correctly by another worker
- [ ] DLQ remains empty; all messages processed successfully or legitimately discarded
- [ ] DESeq2 normalization produces matrices for both tissues with expected dimensions (~60,000 genes × ~30-50 samples)
- [ ] Cost for 100 files: < $10
- [ ] Wall time for 100 files on 10 workers: ~2–3 hours

### 16.4 Pre-Production Canary Run (500 Files, All 20 Tissues)

Run ~25 files per tissue across all 20 tissues with 20 workers. This validates:
- Per-tissue DynamoDB count tracking and the tissue-complete guard in workers
- AutoScaling behavior across a realistic load profile (queue draining)
- DESeq2 normalization for all 20 tissue types (some tissues may not reach ≥100 samples in this canary; check DESeq2 requires ≥2)
- CloudWatch dashboard readability and alarm accuracy
- End-to-end S3 output structure consistency
- Wall time and cost extrapolation to full scale

**Expected cost**: ~$30–$50. **Expected wall time**: ~4–6 hours.

After canary: review mapping rate statistics per tissue; flag any tissue with <50% mean mapping rate for metadata investigation before the full run.

### 16.5 Full Production Run (7,250 Files)

After canary validation passes:

```bash
# Populate queue: up to 400 SRA IDs per tissue for all 20 tissues
./scripts/populate-queue.sh --tissues-file tissues_list.txt --limit 400

# Launch 50 workers; allow AutoScaling up to 100
terraform apply -var="desired_capacity=50" -var="max_capacity=100"
```

**Monitor via CloudWatch dashboard** throughout the run:
- SQS queue drain rate (should be ~330 samples/hour at 50 workers)
- Success rate per tissue
- Spot interruption frequency
- EBS usage percentiles
- DLQ depth

**Expected wall time**: ~22–24 hours with 50 workers.
**Expected total cost**: ~$375–$480.

---

## 17. Pre-Run Checklist

Before launching the production run:

**Reference Data**
- [ ] `Homo_sapiens.GRCh38.dna.toplevel.fa` downloaded from Ensembl Release 111 FTP
- [ ] `Homo_sapiens.GRCh38.111.gtf` downloaded from Ensembl Release 111 FTP
- [ ] Both files uploaded to `s3://atlas-reference/genome/`

**STAR Index**
- [ ] Index built on a memory-optimized instance (≥128 GB RAM) using `genomeGenerate`
- [ ] Index includes `--sjdbGTFfile` for splice junction annotation (enables gene counting)
- [ ] Resulting index is ~29.5 GB; uploaded to `s3://atlas-reference/star-index-grch38-r111/`

**AMI**
- [ ] Custom AMI built and tested: STAR 2.7.10b, SRA Toolkit 3.x, R 4.x, DESeq2
- [ ] AMI ID recorded in Terraform variables
- [ ] Worker script `/usr/local/bin/atlas-worker.sh` passes `shellcheck` with no errors

**Infrastructure**
- [ ] Terraform plan reviewed and applied to production environment
- [ ] SQS visibility timeout set to 5400 seconds (90 minutes)
- [ ] DLQ configured with `maxReceiveCount = 3`
- [ ] AutoScaling Group min=0, max=100; initial desired=0
- [ ] NFS server running and exporting the index; tested from a test worker

**IAM**
- [ ] Worker IAM role: `s3:GetObject` on atlas-reference, `s3:PutObject` on atlas-results and atlas-logs
- [ ] Worker IAM role: `sqs:ReceiveMessage`, `sqs:DeleteMessage`, `sqs:ChangeMessageVisibility`
- [ ] Worker IAM role: `dynamodb:PutItem`, `dynamodb:GetItem`, `dynamodb:UpdateItem`, `dynamodb:Query`
- [ ] Worker IAM role: `cloudwatch:PutMetricData`, `logs:PutLogEvents`
- [ ] Worker IAM role: `ec2:DescribeInstances` (for self-identification in DynamoDB records)

**Validation**
- [ ] Small-scale smoke test (§16.2) passed
- [ ] Medium-scale validation (§16.3) passed
- [ ] Canary run (§16.4) passed

**Cost Controls**
- [ ] AWS Budget alarm set at $200, $400, $600 thresholds
- [ ] Spot max price set to 75% of on-demand (~$0.45/h for r7a.2xlarge)
- [ ] Terraform destroy script tested in staging to confirm full resource teardown

---

## 18. Output Artifacts

Upon pipeline completion, the following outputs are available in S3:

```
s3://atlas-results/
    counts/{tissue}/{sra_id}_counts.tab       # ~7,250 per-sample STAR GeneCounts files
    normalized/{tissue}/normalized_counts.tsv # 20 tissue-level DESeq2 normalized matrices

s3://atlas-logs/
    {sra_id}/
        Log.final.out                         # STAR alignment summary per sample
        pipeline.log                          # Full worker log per sample
    pipeline_summary.tsv                      # Aggregated per-sample statistics
```

**`pipeline_summary.tsv` columns**:
```
sra_id | tissue | status | mapping_rate | star_runtime_sec | file_size_bytes | instance_id | start_time | end_time
```

**Normalized count matrix format** (`normalized_counts.tsv`):
- Rows: Ensembl gene IDs (ENSGXXXXXXXXXXX)
- Columns: SRA sample accession IDs
- Values: DESeq2 size-factor-normalized counts (non-integer floating point)
- Header row: column names
- ~60,000 rows (all genes in GRCh38 toplevel including unlocalized scaffolds) × 100–200 columns per tissue

The `pipeline_summary.tsv` provides full provenance for the atlas: every processed sample (successful or not) is recorded with its tissue label, mapping rate, and processing outcome.

---

## 19. Summary of Key Design Decisions

| Decision | Choice | Rationale |
|---|---|---|
| **Compute** | EC2 Spot r7a.2xlarge | 8 physical AMD EPYC cores, 64 GB RAM; benchmarked as fastest and most cost-efficient for STAR on this workload |
| **Orchestration** | SQS + AutoScaling | Simple, serverless job dispatch; spot interruption recovery via message visibility timeout; no orchestration server required |
| **STAR mode** | `--quantMode GeneCounts` (bulk mode) | Correct mode for bulk RNA-seq; produces `ReadsPerGene.out.tab` directly; absent from the HPC reference scripts (STARsolo was used there — a critical error) |
| **Index distribution** | NFS server (c6in.xlarge, 25 Gbps) | ~$5 total; 50 workers load 29.5 GB index from NFS into RAM in ~14 min; no per-worker EBS index copy; simpler than EFS at this scale |
| **Genome release** | Ensembl GRCh38 Release 111 | ~29.5 GB index vs. ~85 GB for Release 108; significantly faster load and alignment with <1% mapping rate difference |
| **STAR threads** | 8 | Matches physical core count on r7a.2xlarge; SMT/hyperthreading gives diminishing returns for STAR beyond 8 physical threads |
| **Early stopping** | 30% mapping rate threshold after 10% reads | Saves ~23% total STAR CPU time; catches non-human / misannotated samples quickly |
| **Quality threshold** | Mapping rate ≥ 30% | Consistent minimum for atlas inclusion; tunable without pipeline changes |
| **State tracking** | DynamoDB | Idempotent processing; deduplication after spot interruptions; per-tissue success counting |
| **Scratch storage** | EBS GP3, 550 GB, 500 MiB/s | Covers worst-case 30 GB SRA file (400 GB peak usage); GP3 gives guaranteed throughput without provisioned IOPS premium |
| **Normalization** | DESeq2 `estimateSizeFactors()` from STAR GeneCounts | Standard bulk RNA-seq normalization; uses `DESeqDataSetFromMatrix` (not tximport which is for Salmon, unlike the HPC reference script) |
| **Infrastructure** | Terraform | Reproducible deployment; full teardown after run eliminates idle resource costs |
| **Deployment region** | us-east-1 | NCBI SRA is hosted here; same-region access eliminates egress charges for 17 TB of downloads |
