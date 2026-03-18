# Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas

---

## 1. Executive Summary

This plan describes the migration and scale-out of the Transcriptomics Atlas RNA-seq pipeline from a SLURM HPC cluster to AWS, targeting the processing of approximately 7,250 SRA files (~17 TB compressed) across 20 human tissue types. The architecture follows a cloud-native design validated in published research on this exact dataset: a dynamic cluster of EC2 Spot instances (r7a.2xlarge) pulling work from an SQS queue, with the STAR genome index served over NFS, results stored in S3, and job state tracked in DynamoDB. Infrastructure is provisioned with Terraform.

Key design choices grounded in experimental evidence from the accompanying papers:
- **r7a.2xlarge** (8 vCPU / 8 physical cores AMD EPYC, 64 GB RAM) is the most cost-efficient instance type for STAR alignment on this workload ($3.33 total cost per 50-file batch, fastest wall time).
- **Ensembl GRCh38 Release 111 toplevel** genome produces a 29.5 GB STAR index — 12× faster alignment and 3× smaller than Release 108 (85 GB) at <1% mean difference in mapping rate.
- **Early stopping** monitors STAR's `Log.progress.out` after 10% of reads are processed and aborts alignment if the mapping rate is below 30%, saving ~23% of total STAR CPU time.
- **Spot instances** with r7a.2xlarge (50–60% discount, low interruption rate) save ~50% of compute cost; in a large-scale run of 7,216 files with 50 instances, only 138 interruptions occurred, wasting less than 3% of total run time.
- **Estimated total cost**: ~$480–$550 for the full 7,250-file dataset with all optimizations applied.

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

**Input**: Up to 400 SRA files sampled per tissue; 100–200 high-quality files retained per tissue after quality filtering. Total: ~7,250 files, ~17 TB compressed. NCBI SRA files are hosted on AWS in us-east-1 (same region as the compute cluster), eliminating egress charges for downloads.

**Selection criteria applied during SRA metadata query**: human origin, Illumina platform, paired-end reads, compressed file size 200 MB–30 GB.

---

## 3. Pipeline Overview

The pipeline is a three-stage linear workflow per sample:

```
NCBI SRA (S3, us-east-1)
        │
        ▼ Stage 1: Download & Convert
   prefetch → .sra file
   fasterq-dump → _1.fastq + _2.fastq
        │
        ▼ Stage 2: Alignment
   STAR (--quantMode GeneCounts, --readFilesIn)
   → ReadsPerGene.out.tab (gene counts)
   → Log.progress.out (real-time mapping rate for early stopping)
   [BAM output optional; discard after counts extracted]
        │
        ▼ Stage 3: Normalization (per tissue, batch job)
   DESeq2 (R): import gene count matrices,
   estimateSizeFactors(), counts(normalized=TRUE)
   → normalized_counts_{tissue}.tsv (uploaded to S3)
```

Stage 3 runs once per tissue after sufficient high-quality samples have been collected, not per-sample.

---

## 4. AWS Architecture

### 4.1 Services Used

| AWS Service | Role |
|---|---|
| **EC2 Spot** (r7a.2xlarge) | Worker nodes: download, convert, align |
| **EC2 AutoScaling Group** | Launch and terminate workers based on SQS queue depth |
| **SQS Standard Queue** | Distributes SRA IDs to workers |
| **S3** | Reference data, STAR index backup, output results, logs |
| **EBS (GP3)** | Worker local scratch storage (550 GB per instance) |
| **EC2 NFS Server** (c6in.xlarge) | Serves the precomputed STAR index to all workers over the network |
| **DynamoDB** | Tracks processed SRA IDs to prevent re-processing; stores per-sample metadata |
| **CloudWatch** | Metrics, logs, alarms; real-time visibility into pipeline health |
| **Terraform** | Infrastructure-as-code for reproducible deployment |
| **Amazon Linux 2023 AMI** (custom) | Worker base image with STAR, SRA Toolkit, R/DESeq2, pipeline scripts pre-installed |

### 4.2 Architecture Diagram (Logical)

```
NCBI SRA (public S3, us-east-1)
         │
         │ (no egress cost, same region)
         ▼
┌─────────────────────────────────────────────────────────────┐
│                      us-east-1 VPC                          │
│                                                             │
│  ┌──────────┐    SRA IDs    ┌──────────────────────────┐   │
│  │ SRA ID   │──────────────▶│  SQS Standard Queue      │   │
│  │ loader   │               └──────────┬───────────────┘   │
│  └──────────┘                         │ poll               │
│                                       ▼                    │
│  ┌─────────────────────────────────────────────────────┐   │
│  │        EC2 AutoScaling Group (Spot r7a.2xlarge)     │   │
│  │  ┌──────────┐  ┌──────────┐  ...  ┌──────────┐     │   │
│  │  │ Worker 1 │  │ Worker 2 │       │ Worker N │     │   │
│  │  │ 550GB EBS│  │ 550GB EBS│       │ 550GB EBS│     │   │
│  │  └────┬─────┘  └────┬─────┘       └────┬─────┘     │   │
│  └───────┼─────────────┼────────────────── ┼───────────┘   │
│          │             │  mount NFS        │               │
│          └─────────────▼───────────────────┘               │
│                  ┌─────────────┐                           │
│                  │ NFS Server  │ (c6in.xlarge, 32GB EBS)   │
│                  │ STAR index  │ (29.5 GB in RAM/disk)     │
│                  │ (GRCh38 r111│                           │
│                  └─────────────┘                           │
│                                                             │
│  Results ──────────────────────────────────────────────▶   │
│  ┌─────────┐  ┌───────────┐  ┌────────────┐               │
│  │   S3    │  │ DynamoDB  │  │ CloudWatch │               │
│  │ results │  │ metadata  │  │ metrics    │               │
│  │ + logs  │  │ dedup     │  │ + logs     │               │
│  └─────────┘  └───────────┘  └────────────┘               │
└─────────────────────────────────────────────────────────────┘
```

---

## 5. Resource Configuration

### 5.1 Worker Instances

| Parameter | Value | Rationale |
|---|---|---|
| Instance type | **r7a.2xlarge** | 8 vCPU / 8 physical AMD EPYC cores, 64 GB RAM. Fastest and cheapest in benchmarks: 5.48h total STAR time for 50 files vs. 7.66–8.04h for r6/r7i equivalents. STAR scales nearly linearly to 8 physical cores; SMT (hyperthreading) provides diminishing returns beyond 8 threads. |
| Purchasing model | **Spot** (with On-Demand fallback) | 50–60% cost reduction; r7a.2xlarge has low interruption rate in us-east-1. Mean processing time per file ~8 min, short enough that spot interruptions have limited impact. |
| vCPU / STAR threads | 8 | Matches physical core count for optimal STAR efficiency (~84–100% CPU efficiency at 8 threads). |
| RAM | 64 GB | STAR index: 29.5 GB. BAM sorting buffer: 1–20 GB (typical 1–2 GB). Remaining for FASTQ buffering, OS, and fasterq-dump (multi-thread cache). |
| EBS volume | 550 GB, GP3, 500 MiB/s, 3000 IOPS | Worst-case FASTQ is 17× the SRA file size; for a 30 GB SRA file, FASTQ can reach ~220 GB. With SRA + FASTQ + BAM intermediate: up to 550 GB peak. GP3 at 500 MiB/s avoids I/O bottlenecks during fasterq-dump. |
| Number of workers | 50 (scale target) | Validated in large-scale experiment: 50 r7a.2xlarge spot instances processed 7,216 files in ~22h wall time. AutoScaling adjusts between 10 and 100 based on SQS queue depth. |

### 5.2 NFS Index Server

| Parameter | Value |
|---|---|
| Instance type | c6in.xlarge (4 vCPU, 8 GB RAM, 25 Gbps network) |
| Storage | 32 GB EBS GP3 for the index (29.5 GB) |
| Role | Serves STAR index directory over NFS to all workers |
| Scaling | Single instance is sufficient for 50 workers; index is read-only and served in ~14 min to 50 workers concurrently |
| Lifecycle | Keep running for the entire pipeline duration (negligible cost fraction) |

**Note**: Workers mount the NFS share and load the index directly from it into RAM at startup — no local copy required. This eliminates per-worker EBS space for the index and allows instant worker launch without a local index copy step.

### 5.3 DESeq2 Normalization Node

| Parameter | Value |
|---|---|
| Instance type | r6i.xlarge (4 vCPU, 32 GB RAM) or similar; runs on-demand |
| Role | Runs R/DESeq2 normalization per tissue after alignment completes |
| Execution model | Single on-demand instance or AWS Batch job per tissue group |
| Runtime | Minutes per tissue (normalization is not compute-intensive compared to alignment) |

---

## 6. Pipeline Orchestration

### 6.1 SRA ID Queue Population

Before workers start, a lightweight coordinator script (runs on a small EC2 instance or locally) queries NCBI SRA metadata for each tissue type and populates the SQS queue:

```
for each tissue in tissues_list.txt:
    query NCBI Entrez/esearch for SRA IDs matching:
        - organism: Homo sapiens
        - platform: ILLUMINA
        - library layout: PAIRED
        - file size: 200MB–30GB
    select up to 400 SRA IDs per tissue
    push SRA IDs + tissue label as SQS messages
    record SRA ID → tissue mapping in DynamoDB
```

Total: ~8,000 SQS messages (7,250 target + ~750 buffer for quality filtering).

Each SQS message body:
```json
{
  "sra_id": "SRR13696760",
  "tissue": "liver tissues",
  "file_size_bytes": 2400000000
}
```

### 6.2 Worker Lifecycle

Each EC2 worker runs a loop on startup:

```
1. Mount NFS share → /mnt/star-index/
2. Load STAR index into memory (first alignment warms page cache):
   STAR --genomeDir /mnt/star-index --genomeLoad LoadAndExit
3. Poll SQS queue for next SRA ID
4. Check DynamoDB: if SRA ID already processed successfully → delete message, continue
5. Run Stage 1: prefetch + fasterq-dump (see §7.1)
6. Run Stage 2: STAR alignment with early stopping (see §7.2)
7. Parse mapping rate from Log.final.out; record in DynamoDB
8. If mapping rate ≥ 30%: upload ReadsPerGene.out.tab to S3
9. Upload per-sample log to S3
10. Mark SRA ID as complete in DynamoDB
11. Delete SQS message
12. Clean up local scratch (EBS)
13. Go to step 3
```

Workers continue until the SQS queue is empty, then terminate.

### 6.3 AutoScaling Policy

- **Scale-out**: Add instances when `ApproximateNumberOfMessagesVisible` > 10 per running instance; target 50 instances at peak.
- **Scale-in**: Terminate idle instances (no SQS message received in 5 min) after completing current job.
- **Spot interruption handling**: Use EC2 instance metadata service to detect 2-minute termination warning; the worker script catches SIGTERM, marks the current SRA ID as `interrupted` in DynamoDB (not completed), and the message becomes visible again after the SQS visibility timeout expires (set to 90 minutes to cover the longest expected alignment).

### 6.4 DESeq2 Normalization Trigger

After all alignment jobs for a tissue type complete (DynamoDB query: count of `status=success` rows for tissue ≥ threshold), an AWS Lambda function or CloudWatch Event Rule triggers a DESeq2 normalization job (AWS Batch or EC2):

```
for each tissue:
    download all ReadsPerGene.out.tab files for tissue from S3
    run DESeq2 R script:
        - filter samples with mapping_rate < 30% (redundant check)
        - import gene counts
        - estimateSizeFactors()
        - normalized_counts = counts(dds, normalized=TRUE)
        - write.table(normalized_counts, "normalized_{tissue}.tsv", sep="\t")
    upload result TSV to S3: s3://atlas-results/{tissue}/normalized_counts.tsv
```

Per-tissue normalization can begin as soon as 100 successful samples are collected for that tissue; it does not need to wait for all 20 tissues.

---

## 7. Detailed Stage Implementation

### 7.1 Stage 1: Download and Convert

**Tool chain**: `prefetch` (SRA Toolkit 3.x) → `fasterq-dump`

```bash
#!/bin/bash
SRA_ID=$1
SCRATCH=/mnt/scratch/${SRA_ID}
mkdir -p ${SCRATCH}

# Download compressed SRA file (NCBI S3 bucket, us-east-1, no egress cost)
prefetch --output-directory ${SCRATCH} \
         --max-size 35g \
         --progress \
         ${SRA_ID}

# Convert to paired FASTQ (multi-threaded, uses temp dir for buffering)
fasterq-dump \
    --outdir ${SCRATCH} \
    --temp ${SCRATCH}/tmp \
    --threads 8 \
    --split-files \
    --skip-technical \
    ${SCRATCH}/${SRA_ID}/${SRA_ID}.sra

# Remove .sra file immediately to free space before alignment
rm -rf ${SCRATCH}/${SRA_ID}/
```

**Key notes**:
- `fasterq-dump` with `--threads 8` uses parallel I/O for conversion; it requires ~2–3× the FASTQ output size in temp space during conversion.
- `--split-files` produces `${SRA_ID}_1.fastq` and `${SRA_ID}_2.fastq` for paired-end reads.
- Remove the `.sra` file before alignment to avoid exceeding the 550 GB EBS budget.

**Failure handling**: If `prefetch` or `fasterq-dump` exits non-zero, mark DynamoDB status as `download_failed`, log the error to CloudWatch, and do not delete the SQS message (let it re-appear after visibility timeout for retry up to 3 times; after 3 failures, move to a dead-letter queue for manual inspection).

### 7.2 Stage 2: STAR Alignment

**STAR version**: 2.7.10b
**Index**: GRCh38 Ensembl Release 111 toplevel (29.5 GB)

```bash
#!/bin/bash
SRA_ID=$1
SCRATCH=/mnt/scratch/${SRA_ID}
INDEX=/mnt/star-index
OUT_DIR=${SCRATCH}/star_out

mkdir -p ${OUT_DIR}

STAR \
    --runThreadN 8 \
    --genomeDir ${INDEX} \
    --readFilesIn ${SCRATCH}/${SRA_ID}_1.fastq ${SCRATCH}/${SRA_ID}_2.fastq \
    --outSAMtype BAM SortedByCoordinate \
    --outSAMattributes NH HI AS NM \
    --quantMode GeneCounts \
    --outFileNamePrefix ${OUT_DIR}/${SRA_ID}_ \
    --outTmpDir ${SCRATCH}/star_tmp \
    --limitBAMsortRAM 20000000000 &

STAR_PID=$!

# Early stopping: monitor Log.progress.out
EARLY_STOP_TRIGGERED=false
while kill -0 $STAR_PID 2>/dev/null; do
    sleep 30
    if [ -f "${OUT_DIR}/${SRA_ID}_Log.progress.out" ]; then
        # Extract % of reads processed and current mapping rate
        PCTS_DONE=$(grep "% of reads" ${OUT_DIR}/${SRA_ID}_Log.progress.out | \
                    tail -1 | awk '{print $1}' | tr -d '%')
        MAP_RATE=$(grep "Mapped" ${OUT_DIR}/${SRA_ID}_Log.progress.out | \
                   tail -1 | awk '{print $NF}' | tr -d '%')

        if [ ! -z "$PCTS_DONE" ] && [ ! -z "$MAP_RATE" ]; then
            # After 10% of reads processed, check mapping rate
            if (( $(echo "$PCTS_DONE >= 10" | bc -l) )); then
                if (( $(echo "$MAP_RATE < 30" | bc -l) )); then
                    echo "Early stopping: ${SRA_ID} mapping rate ${MAP_RATE}% < 30% at ${PCTS_DONE}% reads"
                    kill $STAR_PID
                    EARLY_STOP_TRIGGERED=true
                    break
                fi
            fi
        fi
    fi
done

wait $STAR_PID
STAR_EXIT=$?

if [ "$EARLY_STOP_TRIGGERED" = "true" ]; then
    # Record as low_quality in DynamoDB; do not upload counts
    aws dynamodb update-item ... --status low_quality --mapping_rate ${MAP_RATE}
    # Clean up and move to next sample
else
    # Extract final mapping rate from Log.final.out
    FINAL_MAP=$(grep "Uniquely mapped reads %" ${OUT_DIR}/${SRA_ID}_Log.final.out | \
                awk '{print $NF}' | tr -d '%')

    if (( $(echo "$FINAL_MAP >= 30" | bc -l) )); then
        # Upload gene counts to S3
        aws s3 cp ${OUT_DIR}/${SRA_ID}_ReadsPerGene.out.tab \
            s3://atlas-results/counts/${TISSUE}/${SRA_ID}_counts.tab
        # Mark success in DynamoDB
    else
        # Mark as low_quality
    fi

    # Upload logs regardless of outcome
    aws s3 cp ${OUT_DIR}/${SRA_ID}_Log.final.out \
        s3://atlas-logs/${SRA_ID}_Log.final.out
fi
```

**Key STAR parameters**:
- `--quantMode GeneCounts`: Produces `ReadsPerGene.out.tab` with strand-aware gene-level counts directly from alignment. This is the primary output; BAM files can optionally be discarded.
- `--limitBAMsortRAM 20000000000`: Caps BAM sort RAM at 20 GB. Typical use is 1–2 GB; 1.7% of samples in benchmarks exceeded 60% of 64 GB RAM.
- `--outTmpDir`: Separate temp directory for STAR's internal sort; isolate from FASTQ files.

### 7.3 Stage 3: DESeq2 Normalization

The DESeq2 R script collects all per-sample `ReadsPerGene.out.tab` files for a given tissue from S3 and produces a normalized count matrix:

```r
library(DESeq2)
library(dplyr)

tissue <- Sys.getenv("TISSUE_NAME")
counts_dir <- Sys.getenv("COUNTS_DIR")   # local directory with downloaded count files

# List all per-sample count files
count_files <- list.files(counts_dir, pattern = "_counts.tab$", full.names = TRUE)
sample_ids <- sub("_counts.tab", "", basename(count_files))

# Read and merge STAR GeneCounts output (column 2 = unstranded counts)
read_star_counts <- function(f) {
    d <- read.table(f, header=FALSE, skip=4, sep="\t")
    setNames(d[, c(1, 2)], c("gene_id", "count"))
}

count_list <- lapply(count_files, read_star_counts)
names(count_list) <- sample_ids
count_matrix <- Reduce(function(a, b) merge(a, b, by="gene_id", all=TRUE), count_list)
rownames(count_matrix) <- count_matrix$gene_id
count_matrix <- count_matrix[, -1]
count_matrix[is.na(count_matrix)] <- 0

# Build DESeqDataSet (design ~ 1 for atlas without experimental contrasts)
col_data <- data.frame(sample = sample_ids, row.names = sample_ids)
dds <- DESeqDataSetFromMatrix(countData = as.matrix(count_matrix),
                               colData = col_data,
                               design = ~ 1)

# Size factor estimation and normalization
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

# Export
out_file <- paste0("normalized_counts_", tissue, ".tsv")
write.table(normalized_counts, file = out_file, sep = "\t",
            quote = FALSE, col.names = NA)
```

The normalized TSV is uploaded to `s3://atlas-results/{tissue}/normalized_counts.tsv`.

---

## 8. STAR Genome Index: Build and Distribution

### 8.1 Index Generation (One-Time)

The STAR index is built once from the reference FASTA and GTF, then stored on S3 and the NFS server. This matches the `star_index.slurm` script adapted for AWS:

```bash
#!/bin/bash
# Run on a memory-optimized instance: r6i.8xlarge (256 GB RAM) or similar
# Index generation requires ~168 GB RAM for GRCh38 toplevel

INDEX_DIR=/data/star-index-grch38-r111
REF_FASTA=/data/ref/Homo_sapiens.GRCh38.dna.toplevel.fa  # Ensembl Release 111
GTF=/data/ref/Homo_sapiens.GRCh38.111.gtf

mkdir -p ${INDEX_DIR}

STAR \
    --runMode genomeGenerate \
    --runThreadN 16 \
    --genomeDir ${INDEX_DIR} \
    --genomeFastaFiles ${REF_FASTA} \
    --sjdbGTFfile ${GTF} \
    --limitGenomeGenerateRAM 168000000000

# Package and upload to S3
aws s3 sync ${INDEX_DIR}/ s3://atlas-reference/star-index-grch38-r111/
```

**Output**: ~29.5 GB index directory (Ensembl Release 111 toplevel). This is the critical optimization: Release 111 is 3× smaller and 12× faster than Release 108 (85 GB), with mapping rate difference < 1%.

The reference FASTA (`Homo_sapiens.GRCh38.dna.toplevel.fa`) and GTF are downloaded once from Ensembl FTP and stored in S3: `s3://atlas-reference/genome/`.

### 8.2 Index Distribution to Workers

**Strategy**: NFS server (single c6in.xlarge) hosts the index and serves it to all workers over the network within the same AZ.

**NFS server setup** (via Terraform + user-data):
```bash
# On NFS server (c6in.xlarge, 25 Gbps NIC)
aws s3 sync s3://atlas-reference/star-index-grch38-r111/ /data/star-index/
apt-get install -y nfs-kernel-server
echo "/data/star-index *(ro,sync,no_subtree_check)" >> /etc/exports
exportfs -a
systemctl enable --now nfs-server
```

**Worker mount** (in worker user-data or startup script):
```bash
NFS_HOST=<nfs-server-private-ip>
mkdir -p /mnt/star-index
mount -t nfs ${NFS_HOST}:/data/star-index /mnt/star-index
```

**Index load time**: Benchmarks show 50 workers concurrently loading the 29.5 GB index from an NFS c6in.xlarge takes ~8.3 minutes (index is loaded into each worker's RAM from NFS, not copied to local disk). This is the initialization overhead per worker launch.

**Data transfer cost**: At $0.01/GB within the same AWS region (cross-AZ), loading 29.5 GB to 50 workers = ~$14.75 in data transfer — a minor fraction of total cost. Deploy all instances in the **same AZ** as the NFS server to minimize this to intra-AZ rates ($0.00/GB within the same AZ for NFS traffic on ENA).

**Alternative** (future improvement): Amazon EFS One Zone or S3 Express One Zone could replace the NFS server for managed durability, but the custom NFS approach is cheaper and avoids provisioned throughput costs at this scale.

---

## 9. Quality Filtering

Quality filtering happens at two points:

### 9.1 Pre-alignment: Metadata-Based Filtering

Applied during SRA ID selection before populating the SQS queue:
- **File size**: 200 MB–30 GB compressed (filters out tiny test files and extremely large single-cell datasets)
- **Platform**: ILLUMINA only
- **Library layout**: PAIRED
- **Organism**: Homo sapiens (note: metadata may return false positives; downstream mapping rate filtering catches these)
- **Library strategy**: Prefer RNA-Seq; exclude WGS, WXS, AMPLICON

### 9.2 During Alignment: Early Stopping

Implemented in the worker's alignment monitoring loop (described in §7.2):

- **Trigger**: After STAR has processed ≥ 10% of total reads
- **Threshold**: If current mapping rate < 30%, terminate STAR immediately
- **Effect**: Saves ~23% of total STAR CPU time across the full dataset; most early-stopped samples are single-cell or misannotated non-human data
- **Recording**: The sample is marked `status=low_quality` in DynamoDB with `mapping_rate` stored; it is not uploaded to S3 as a valid count file
- **SQS**: Message is deleted (sample is not retried — low quality is a data property, not a transient error)

### 9.3 Post-alignment: Final Mapping Rate Check

Even for samples that complete alignment without early stopping, a final check on `Log.final.out` applies the 30% mapping rate threshold before uploading counts to S3. This catches borderline cases that passed the 10% early-stopping check but ultimately produced poor alignments.

### 9.4 Target Sample Count per Tissue

The goal is 100–200 high-quality samples per tissue:
- Up to 400 SRA IDs are queued per tissue to account for expected quality losses
- DynamoDB tracks `success` and `low_quality` counts per tissue
- Once 200 successful samples are reached for a tissue, remaining queued messages for that tissue can be filtered (the worker checks the tissue count before starting and skips messages if the tissue target is met)

---

## 10. Error Handling

### 10.1 Download Failures

| Failure | Action |
|---|---|
| `prefetch` network timeout | Retry up to 3×; exponential backoff; after 3 failures → DLQ + CloudWatch alarm |
| File not found (SRA ID invalid) | Mark `status=not_found` in DynamoDB; delete SQS message; do not retry |
| Disk full during download | CloudWatch alarm on EBS space; instance terminates and respawns (AutoScaling); SQS message reappears |

### 10.2 Alignment Failures

| Failure | Action |
|---|---|
| STAR OOM (BAM sort RAM exceeded) | Mark `status=oom_error` in DynamoDB; log error; delete SQS message; consider reprocessing on r7a.4xlarge (128GB) for oversized samples |
| STAR crash (non-zero exit, not OOM) | Mark `status=alignment_error`; retry up to 2× before DLQ |
| Early stopping (mapping rate < 30%) | Mark `status=low_quality`; delete SQS message; no retry |
| FASTQ file malformed | Caught by fasterq-dump exit code; mark `status=conversion_error`; DLQ |

### 10.3 Spot Instance Interruption

- **2-minute warning**: EC2 metadata endpoint (`/latest/meta-data/spot/termination-time`) is polled every 5 seconds in a background process on each worker.
- **On detection**: Worker stops accepting new SQS messages; completes the current task if it will finish within 90 seconds; otherwise leaves the SQS message visibility timeout to expire naturally.
- **SQS visibility timeout**: Set to **90 minutes** (covers the longest expected STAR alignment for a 30 GB SRA file). When a spot instance is interrupted mid-job, the message becomes visible again after 90 minutes and is picked up by another worker.
- **DynamoDB**: On interruption, the worker writes `status=interrupted` if it has time; this prevents double-processing.
- **Re-processing**: Workers check DynamoDB before starting any sample — if status is `success`, they skip it and delete the SQS message.

### 10.4 Dead-Letter Queue

SQS messages that fail 3 processing attempts are moved to a Dead-Letter Queue (DLQ). A daily CloudWatch alarm notifies the team when DLQ depth > 0. Manual inspection determines whether to requeue, escalate disk/memory, or discard.

### 10.5 DESeq2 Normalization Failures

- R script runs with `tryCatch`; failures are logged to CloudWatch Logs.
- If normalization fails for a tissue, the tissue-level job is re-run after investigation (typically insufficient sample count or a corrupt count file).

---

## 11. Data Flow and Storage Lifecycle

### 11.1 S3 Bucket Structure

```
s3://atlas-reference/
    genome/
        Homo_sapiens.GRCh38.dna.toplevel.fa    # GRCh38 Ensembl Release 111
        Homo_sapiens.GRCh38.111.gtf
    star-index-grch38-r111/                     # Precomputed index (29.5 GB)

s3://atlas-results/
    counts/{tissue}/{sra_id}_counts.tab         # Per-sample GeneCounts output
    normalized/{tissue}/normalized_counts.tsv   # Final DESeq2 output per tissue

s3://atlas-logs/
    {sra_id}/
        {sra_id}_Log.final.out                  # STAR alignment summary
        {sra_id}_Log.progress.out               # STAR progress (optional)
        {sra_id}_pipeline.log                   # Full per-sample pipeline log
```

### 11.2 Temporary Storage Lifecycle (Per Worker, EBS)

```
Start of sample:
/mnt/scratch/{sra_id}/
    {sra_id}.sra              (~2.5 GB avg, up to 30 GB)  → deleted after fasterq-dump

During FASTQ conversion:
    tmp/                      (fasterq-dump temp, ~2× FASTQ size)
    {sra_id}_1.fastq          (~7.5× SRA size avg)
    {sra_id}_2.fastq

During alignment:
    star_out/                 (BAM, ReadsPerGene.out.tab, logs)
    star_tmp/                 (STAR internal sort temp)

After alignment:
    ReadsPerGene.out.tab      → uploaded to S3, then deleted
    Log.final.out             → uploaded to S3, then deleted
    BAM files                 → deleted (not needed after count extraction)
    All remaining scratch     → rm -rf /mnt/scratch/{sra_id}/

End of sample:
    EBS restored to clean state for next sample
```

**Peak EBS usage per sample**:
- SRA (30 GB) + FASTQ pair (~220 GB) + fasterq-dump temp (~100 GB) + STAR outputs (~50 GB) ≈ 400 GB peak for a worst-case 30 GB SRA file.
- 97% of files are < 10 GB SRA, producing < 100 GB FASTQ — well within 550 GB budget.
- The 550 GB EBS budget provides a comfortable margin for the tail of large files.

### 11.3 DynamoDB Schema

Table: `atlas-pipeline-state`

| Attribute | Type | Description |
|---|---|---|
| `sra_id` (PK) | String | SRA accession number |
| `tissue` | String | Tissue type label |
| `status` | String | `queued`, `processing`, `success`, `low_quality`, `download_failed`, `alignment_error`, `oom_error`, `interrupted` |
| `mapping_rate` | Number | Final or early-stopping mapping rate (%) |
| `instance_id` | String | EC2 instance that processed this sample |
| `start_time` | String | ISO 8601 timestamp |
| `end_time` | String | ISO 8601 timestamp |
| `star_runtime_sec` | Number | STAR wall-clock time |
| `file_size_bytes` | Number | SRA file size |
| `error_message` | String | Error details if failed |

GSI on `(tissue, status)` for counting successful samples per tissue.

---

## 12. Infrastructure as Code (Terraform)

All AWS resources are defined in Terraform for reproducibility and teardown. Key modules:

```hcl
# Key resources managed by Terraform:

# 1. VPC, subnets, security groups (single AZ for NFS locality)
# 2. SQS queue (atlas-sra-queue) + DLQ (atlas-sra-dlq)
# 3. DynamoDB table (atlas-pipeline-state)
# 4. S3 buckets (atlas-reference, atlas-results, atlas-logs)
# 5. IAM roles: worker role (S3 read/write, SQS consume, DynamoDB write, CloudWatch)
# 6. NFS server EC2 instance (c6in.xlarge) + user-data to download and export index
# 7. Launch Template: r7a.2xlarge spot, custom AMI, EBS 550GB GP3, IAM profile
# 8. AutoScaling Group: min=0, max=100, target=50
#    - Scaling policy: target tracking on SQS ApproximateNumberOfMessagesVisible / running instances
# 9. CloudWatch dashboards and alarms
# 10. Custom AMI: Amazon Linux 2023 + STAR 2.7.10b + SRA Toolkit 3.x + R + DESeq2

# Spot configuration in Launch Template:
resource "aws_launch_template" "worker" {
  instance_market_options {
    market_type = "spot"
    spot_options {
      instance_interruption_behavior = "terminate"
      max_price                      = "0.40"   # ~2/3 of on-demand; adjust to market
    }
  }
}
```

**Custom AMI build**: Use EC2 Image Builder or a Packer script to bake:
- STAR 2.7.10b (compiled from source or conda)
- SRA Toolkit 3.x
- R 4.x + DESeq2 (Bioconductor)
- NFS client (`nfs-utils`)
- Pipeline wrapper scripts
- AWS CLI v2

---

## 13. Monitoring and Observability

### 13.1 CloudWatch Metrics (Custom)

Workers emit custom metrics via `aws cloudwatch put-metric-data`:

| Metric | Description |
|---|---|
| `SamplesProcessed` | Total successful alignments |
| `SamplesLowQuality` | Early-stopped or low mapping rate |
| `MappingRate` | Per-sample mapping rate (%) |
| `STARRuntimeSeconds` | Per-sample STAR wall time |
| `EBSUsedGB` | Current scratch disk usage per instance |

### 13.2 CloudWatch Dashboard

Real-time view of:
- SQS queue depth (remaining work)
- Running EC2 instance count (AutoScaling)
- Successful samples per tissue (from DynamoDB scans emitted every 5 min)
- Average mapping rate (rolling 1h)
- Spot interruption count
- EBS usage distribution

### 13.3 Alarms

| Alarm | Threshold | Action |
|---|---|---|
| DLQ depth > 0 | Immediate | SNS notification to team |
| Average mapping rate < 40% (rolling 1h) | 2 consecutive periods | SNS notification (data quality concern) |
| SQS queue empty but success count < 7000 | End of run | SNS — pipeline ended early |
| EBS available < 50 GB | Per-instance | Log warning; instance self-terminates cleanly |

---

## 14. Cost Estimation

All costs are for AWS us-east-1. Spot prices are approximate (50–60% below on-demand for r7a.2xlarge).

### 14.1 Compute (EC2 Spot)

| Parameter | Value |
|---|---|
| Instance type | r7a.2xlarge |
| On-demand price | ~$0.6086/h |
| Spot price (estimated) | ~$0.24–0.30/h (50–60% discount) |
| Total node-hours (7,216 files at 1102.5h) | 1,102.5 h |
| Compute cost at $0.27/h spot | **~$298** |

### 14.2 Storage (EBS)

| Item | Calculation | Cost |
|---|---|---|
| EBS GP3 per instance (550 GB) | 50 instances × 550 GB × ~22h runtime / 730h/month × $0.08/GB/month | ~$66 |
| S3: gene count files | 7,250 files × ~2 MB avg = 14.5 GB × $0.023/GB/month | ~$0.33 |
| S3: logs | 7,250 × ~1 MB = 7.25 GB | ~$0.17 |
| S3: reference + index (stored) | 30 GB × $0.023/GB/month | ~$0.69/month |
| **Storage total** | | **~$67** |

### 14.3 Data Transfer

| Item | Calculation | Cost |
|---|---|---|
| SRA downloads from NCBI S3 (same region) | No egress; NCBI covers within-region transfer | $0 |
| NFS index transfer (intra-AZ) | ~0 (same AZ) | ~$0 |
| S3 uploads (results + logs) | ~20 GB total output; S3 PUT requests | ~$1 |
| CloudWatch metrics | ~7,250 samples × 10 metrics = 72,500 metrics | ~$2 |
| **Transfer total** | | **~$3** |

### 14.4 Other Services

| Service | Cost |
|---|---|
| NFS server (c6in.xlarge, ~22h on-demand ~$0.216/h) | ~$5 |
| DynamoDB (on-demand mode, ~7,250 writes + reads) | ~$1 |
| SQS (7,250 messages × ~20 API calls) | <$1 |
| DESeq2 normalization (r6i.xlarge, 20 tissues × 10 min) | ~$1 |
| **Other total** | | **~$8** |

### 14.5 Total Cost Summary

| Category | Cost |
|---|---|
| Compute (EC2 Spot) | ~$298 |
| Storage (EBS + S3) | ~$67 |
| Data transfer | ~$3 |
| Other services | ~$8 |
| **Grand total** | **~$376–$480** |
| Cost per sample | **~$0.052–$0.066** |

**Note**: The published large-scale experiment (7,216 files, 50 × r7a.2xlarge spot, with early stopping) reported **$477** including compute (70%), storage (18.5%), and data transfer (11.5%). The estimate above is consistent with this. Spot price fluctuations can shift the total by ±30%.

**Cost reduction levers**:
- Spot vs. on-demand: saves ~50% on compute
- Early stopping: saves ~23% of STAR CPU time → ~$50 savings
- Ensembl Release 111 vs. 108: 12× faster STAR → ~80% fewer compute hours for alignment step
- Without spot instances (on-demand only): total ~$750–$900

---

## 15. Testing Approach

### 15.1 Unit Tests (Local / CI)

- **Script validation**: Shell scripts are linted with `shellcheck`; R script is tested with `Rscript --vanilla` on synthetic 3-sample count matrices.
- **DynamoDB mock**: Use `moto` (Python) or DynamoDB Local to test state machine transitions without AWS costs.
- **SQS mock**: LocalStack for end-to-end message flow testing.

### 15.2 Small-Scale Smoke Test (5 Files)

Before any large run, validate the full pipeline end-to-end with 5 manually selected SRA IDs (one from each of 5 distinct tissues, covering the file size range: 200 MB, 1 GB, 5 GB, 15 GB, 29 GB):

```bash
# Launch 2 spot workers; push 5 SRA IDs to SQS; monitor to completion
./scripts/populate-queue.sh --tissue "liver tissues" --limit 5 --test-mode
terraform apply -var="worker_count=2" -var="max_workers=2"
```

**Validate**:
- [ ] All 5 SRA files downloaded and converted to FASTQ
- [ ] STAR alignment completes for all 5 (or early-stops where appropriate)
- [ ] `ReadsPerGene.out.tab` uploaded to S3 for samples with mapping rate ≥ 30%
- [ ] DynamoDB records correct status for each SRA ID
- [ ] DESeq2 normalization runs successfully on 5-sample matrix (verifies R environment and script)
- [ ] CloudWatch receives custom metrics
- [ ] Full cleanup: scratch EBS empty after each sample
- [ ] Cost for 5 files: < $2 (spot pricing)

**Expected runtime**: ~30–60 min for 5 files on 2 workers.

### 15.3 Medium-Scale Validation (100 Files, 2 Tissues)

Run 100 files across 2 tissue types (e.g., liver and kidney) with 10 workers:

```bash
./scripts/populate-queue.sh --tissues "liver tissues,kidney cells" --limit 50-each
terraform apply -var="worker_count=10" -var="max_workers=10"
```

**Validate**:
- [ ] Mapping rate distribution matches published benchmarks (57–87% range)
- [ ] Early stopping triggers on ≥ 1 low-quality sample (verify with deliberately injected SRA ID of known low quality)
- [ ] Spot interruption recovery: manually terminate 1 worker, confirm the interrupted sample is re-processed
- [ ] DLQ remains empty
- [ ] DESeq2 outputs per-tissue normalized matrix with expected gene count (~60,000 rows for GRCh38 toplevel)
- [ ] Cost for 100 files: < $10

**Expected runtime**: ~2–3h for 100 files on 10 workers.

### 15.4 Pre-Production Canary Run (500 Files, 10 Tissues)

Run 50 files per tissue across all 20 tissues with 20 workers. This validates:
- Per-tissue DynamoDB count tracking and early tissue completion logic
- AutoScaling policy behavior
- CloudWatch dashboard readability
- End-to-end S3 output structure
- Total cost extrapolation accuracy

**Expected cost**: ~$35–50. **Expected runtime**: ~5–6h.

### 15.5 Full Production Run

After canary validation, execute the full 7,250-file run:

```bash
./scripts/populate-queue.sh --tissues-file tissues_list.txt --limit 400-per-tissue
terraform apply -var="worker_count=50" -var="max_workers=100"
```

**Monitor via CloudWatch dashboard**:
- SQS queue draining rate
- Success rate per tissue
- Spot interruption frequency
- EBS usage percentiles

**Expected wall-clock time**: ~22–24 hours with 50 workers.
**Expected total cost**: ~$380–$480.

---

## 16. Pre-Run Checklist

Before launching the production run:

- [ ] **STAR index built and uploaded** to S3 (`s3://atlas-reference/star-index-grch38-r111/`) using Ensembl Release 111 toplevel
- [ ] **Reference GTF** downloaded and available on S3
- [ ] **NFS server AMI** pre-built with index synced from S3
- [ ] **Worker AMI** baked with STAR 2.7.10b, SRA Toolkit, R, DESeq2, pipeline scripts
- [ ] **Terraform plan reviewed** (`terraform plan`) and applied to staging environment
- [ ] **IAM permissions validated**: worker role can read NCBI SRA S3 bucket, write atlas S3 buckets, read/write DynamoDB, write CloudWatch metrics
- [ ] **SQS visibility timeout set to 90 minutes**
- [ ] **DLQ configured** with maxReceiveCount = 3
- [ ] **Small-scale smoke test passed** (§15.2)
- [ ] **Budget alert set** in AWS Cost Explorer: alarm at $200, $400, $600
- [ ] **Spot instance availability verified** for r7a.2xlarge in us-east-1a

---

## 17. Output Artifacts

Upon completion, the following outputs are available in S3:

```
s3://atlas-results/
    counts/{tissue}/{sra_id}_counts.tab        # 7,250 per-sample count files
    normalized/{tissue}/normalized_counts.tsv  # 20 tissue-level normalized matrices

s3://atlas-logs/
    {sra_id}/pipeline.log                      # Per-sample processing logs
    {sra_id}/Log.final.out                     # STAR alignment metrics
    pipeline_summary.tsv                        # Per-sample: tissue, status, mapping_rate, runtime
```

**`pipeline_summary.tsv` columns**:
`sra_id | tissue | status | mapping_rate | star_runtime_sec | file_size_bytes | instance_id | start_time | end_time`

This summary provides full provenance for the atlas and enables downstream filtering by mapping rate or tissue sample count.

---

## 18. Summary of Key Design Decisions

| Decision | Choice | Rationale |
|---|---|---|
| Compute | EC2 Spot r7a.2xlarge | Best cost-efficiency benchmark result; 8 physical AMD EPYC cores = optimal STAR thread count |
| Orchestration | SQS + AutoScaling | Simple, serverless job dispatch; handles spot interruptions via message visibility |
| Index distribution | NFS (c6in.xlarge) | ~$5 total; workers load index into RAM from NFS in 8.3 min; no per-worker EBS needed for index |
| Genome release | Ensembl GRCh38 Release 111 | 29.5 GB vs. 85 GB for Release 108; 12× faster alignment; <1% mapping rate difference |
| STAR threads | 8 | Matches physical core count; diminishing returns beyond 8 threads (SMT adds overhead) |
| Early stopping | 30% mapping rate threshold after 10% reads | Saves 23% total STAR compute; rejects false-positive non-human samples |
| Quality threshold | Mapping rate ≥ 30% | Atlas use case requires high-quality sequences; tunable per use case |
| State tracking | DynamoDB | Idempotent re-processing; prevents duplicate work after spot interruptions |
| Storage | EBS GP3 550GB + S3 | GP3 gives 500 MiB/s without provisioned IOPS cost; S3 for durable outputs |
| Normalization | DESeq2 (size factor method) | Standard for bulk RNA-seq; consistent with original pipeline; per-tissue |
| Infrastructure | Terraform | Reproducible deployment; full teardown after run to stop storage costs |
