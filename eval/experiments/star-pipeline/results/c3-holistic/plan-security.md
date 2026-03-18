# Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas — Security-Focused Implementation Plan

---

## 1. Executive Summary

This plan describes the migration and scale-out of the Transcriptomics Atlas RNA-seq pipeline from a SLURM HPC cluster to AWS, targeting ~7,250 SRA files (~17 TB compressed) across 20 human tissue types. The architecture is cloud-native: a dynamic cluster of EC2 Spot instances (r7a.2xlarge) pulling work from an SQS queue, with the STAR genome index served over NFS, results stored in S3, and job state tracked in DynamoDB. Infrastructure is provisioned with Terraform.

**This variant extends the baseline plan with a systematic security analysis.** Every architectural decision is examined for confidentiality, integrity, authentication, and accountability risks. A dedicated security section (§19) catalogues attack surfaces, access-control gaps, and data-protection requirements. Security controls are integrated throughout each section rather than bolted on as an afterthought.

**Key design choices:**
- **r7a.2xlarge** (8 vCPU / 64 GB RAM) is the optimal instance type: 5.48 h STAR runtime for 50 files, $3.33 compute cost per batch.
- **Ensembl GRCh38 Release 111 toplevel** produces a 29.5 GB STAR index — 12× faster alignment than Release 108, <1% mapping rate difference.
- **Early stopping** aborts STAR when mapping rate < 30% after 10% of reads are processed, saving ~23% of STAR CPU time.
- **Spot instances** at 50–60% discount reduce compute cost roughly in half; 138 interruptions across 7,216 files wasted <3% of run time.
- **Estimated total cost**: ~$380–$480 for the full dataset.
- **IMDSv2 required**, all S3 buckets private with bucket policies, VPC-only NFS, encryption at rest and in transit, least-privilege IAM, CloudTrail enabled.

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

**Input**: Up to 400 SRA files sampled per tissue; 100–200 high-quality files retained per tissue after quality filtering. Total: ~7,250 files, ~17 TB compressed. NCBI SRA files are hosted on AWS in us-east-1 (same region as compute cluster), eliminating egress charges.

**Selection criteria**: human origin, Illumina platform, paired-end reads, compressed file size 200 MB–30 GB.

**Security note on input data**: NCBI SRA data is publicly available and derived from human RNA sequencing. While samples are not individually identifiable (gene expression patterns are not directly identifying), the data is of human biological origin. Processing it does not create new privacy obligations under GDPR or HIPAA; however, downstream results (normalized expression matrices) should be treated as potentially sensitive if combined with clinical metadata. The pipeline itself handles no personally identifiable information (PII).

---

## 3. Pipeline Overview

The pipeline is a three-stage linear workflow per sample:

```
NCBI SRA (public S3, us-east-1)
        │
        ▼  Stage 1: Download & Convert
   prefetch  →  {sra_id}.sra
   fasterq-dump  →  {sra_id}_1.fastq + {sra_id}_2.fastq
        │
        ▼  Stage 2: Alignment + Early Stopping
   STAR 2.7.10b (--quantMode GeneCounts, --runThreadN 8)
   ├── Log.progress.out  ──►  monitored (early stop at <30% after 10% reads)
   ├── {sra_id}_ReadsPerGene.out.tab  →  uploaded to S3 if mapping rate ≥ 30%
   └── {sra_id}_Log.final.out         →  always uploaded to S3
        │
        ▼  Stage 3: Per-tissue Normalization (batch, triggers per tissue)
   DESeq2 (R): collect ReadsPerGene.out.tab for tissue from S3
   estimateSizeFactors() → counts(dds, normalized=TRUE)
   → normalized_counts_{tissue}.tsv  →  uploaded to S3
```

Stage 3 runs once per tissue after ≥100 successful samples are collected; it does not wait for all tissues.

---

## 4. AWS Architecture

### 4.1 Services Used

| AWS Service | Role |
|---|---|
| **EC2 Spot** (r7a.2xlarge) | Worker nodes: download, convert, align, upload results |
| **EC2 AutoScaling Group** | Launch and terminate workers based on SQS queue depth |
| **SQS Standard Queue** | Distributes SRA IDs to workers; decouples job submission from execution |
| **SQS Dead-Letter Queue (DLQ)** | Receives messages after 3 failed processing attempts |
| **S3** | Reference genome, STAR index backup, per-sample count outputs, logs, normalized results |
| **EBS GP3** | Worker local scratch storage (550 GB per instance) |
| **EC2 NFS Server** (c6in.xlarge) | Serves the precomputed STAR index to all workers over the VPC |
| **DynamoDB** | Per-sample processing state; prevents duplicate work after Spot interruptions |
| **CloudWatch Logs + Metrics** | Custom metrics, log streams, alarms, operational dashboard |
| **CloudTrail** | API-level audit log for all AWS actions (S3, IAM, EC2, SQS, DynamoDB) |
| **AWS Secrets Manager** | Stores any runtime credentials (e.g., NCBI API keys) |
| **IAM** | Fine-grained least-privilege roles for workers, NFS server, coordinator |
| **VPC** | Network isolation; private subnets; no public IPs on workers |
| **Terraform** | Infrastructure-as-code for reproducible deployment and full teardown |
| **Custom AMI** (Amazon Linux 2023) | Worker base image with STAR 2.7.10b, SRA Toolkit 3.x, R/DESeq2, pipeline scripts pre-installed |

### 4.2 Architecture Diagram (Logical)

```
NCBI SRA (public S3, us-east-1)
         │  (no egress cost, same region, accessed via S3 VPC Endpoint)
         ▼
┌──────────────────────────────────────────────────────────────────┐
│                      us-east-1 VPC (Private)                     │
│                                                                  │
│  ┌──────────┐    SRA IDs    ┌──────────────────────────────┐    │
│  │ SRA ID   │──────────────▶│  SQS Standard Queue           │    │
│  │ loader   │               │  (encrypted, VPC endpoint)    │    │
│  │(t3.micro)│               └──────────┬────────────────────┘    │
│  └──────────┘                         │ poll                    │
│                                       ▼                         │
│  ┌────────────────────────────────────────────────────────────┐  │
│  │    EC2 AutoScaling Group (Spot r7a.2xlarge, private subnet)│  │
│  │  ┌──────────┐  ┌──────────┐  ...   ┌──────────┐           │  │
│  │  │ Worker 1 │  │ Worker 2 │        │ Worker N │           │  │
│  │  │ 550GB EBS│  │ 550GB EBS│        │ 550GB EBS│           │  │
│  │  │ IMDSv2   │  │ IMDSv2   │        │ IMDSv2   │           │  │
│  │  └────┬─────┘  └────┬─────┘        └────┬─────┘           │  │
│  └───────┼─────────────┼─────────────────── ┼─────────────────┘  │
│          │   NFS (port 2049, SG-restricted)  │                   │
│          └────────────▼─────────────────────┘                   │
│                 ┌─────────────┐                                  │
│                 │ NFS Server  │ (c6in.xlarge, private subnet)    │
│                 │ STAR index  │ (29.5 GB, read-only export)      │
│                 └─────────────┘                                  │
│                                                                  │
│  ┌─────────────┐  ┌───────────┐  ┌──────────────┐              │
│  │     S3      │  │ DynamoDB  │  │ CloudWatch   │              │
│  │ (private,   │  │(encrypted,│  │ Logs+Metrics │              │
│  │ encrypted,  │  │ VPC endpt)│  │ + CloudTrail │              │
│  │ VPC endpt)  │  └───────────┘  └──────────────┘              │
│  └─────────────┘                                                 │
└──────────────────────────────────────────────────────────────────┘
         │  NAT Gateway (outbound only, no inbound)
         ▼
    Internet (NCBI API calls for metadata, if needed)
```

---

## 5. Resource Configuration

### 5.1 Worker Instances

| Parameter | Value | Rationale |
|---|---|---|
| Instance type | **r7a.2xlarge** | 8 vCPU / 8 physical AMD EPYC cores, 64 GB RAM. Benchmarks: 5.48h STAR time for 50 files, $3.33 per batch — best cost-efficiency. |
| Purchasing model | **Spot** (On-Demand fallback) | 50–60% cost reduction; low interruption rate for r7a.2xlarge in us-east-1. |
| vCPU / STAR threads | 8 | Matches physical core count; diminishing returns beyond 8 threads. |
| RAM | 64 GB | STAR index: 29.5 GB. BAM sort buffer: up to 20 GB. Remainder for FASTQ buffering, OS, fasterq-dump. |
| EBS volume | 550 GB, GP3, 500 MiB/s | Worst-case FASTQ: ~220 GB for a 30 GB SRA file. Total peak: ~400 GB. 550 GB provides safe margin. |
| EBS encryption | **AES-256 (AWS-managed CMK)** | Encrypts all scratch data at rest; zero performance impact with AES-NI. |
| Number of workers | 50 (target; AutoScaling min=0, max=100) | Validated in large-scale run (7,216 files, ~22h wall time). |
| Public IP | **None** | Workers in private subnet only; NAT Gateway for outbound. |
| IMDSv2 | **Required (hop limit = 1)** | Mitigates SSRF attacks that could steal IAM credentials via the metadata endpoint. |

### 5.2 NFS Index Server

| Parameter | Value |
|---|---|
| Instance type | c6in.xlarge (4 vCPU, 8 GB RAM, 25 Gbps network) |
| Storage | 32 GB EBS GP3, encrypted with AWS-managed CMK |
| NFS export | Read-only (`ro` option in `/etc/exports`) |
| Network access | Security group allows TCP/UDP 2049 from worker security group only |
| Public IP | None |
| Role | Serves STAR index directory over NFS to all workers in same AZ |

### 5.3 DESeq2 Normalization Node

| Parameter | Value |
|---|---|
| Instance type | r6i.xlarge (4 vCPU, 32 GB RAM), on-demand |
| Role | Runs R/DESeq2 normalization per tissue after alignment completes |
| Execution | AWS Batch job per tissue, or single EC2 instance with per-tissue loop |
| EBS | Encrypted; holds downloaded count files temporarily |

---

## 6. Pipeline Orchestration

### 6.1 SRA ID Queue Population

Before workers start, a lightweight coordinator (t3.micro EC2, or AWS Lambda with step function) queries NCBI SRA metadata and populates the SQS queue:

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

Each SQS message body:
```json
{
  "sra_id": "SRR13696760",
  "tissue": "liver tissues",
  "file_size_bytes": 2400000000
}
```

**Security note**: The coordinator authenticates to NCBI SRA only via its public API (NCBI E-utilities), which does not require credentials for read access. If an NCBI API key is used for rate-limit increases, it is stored in **AWS Secrets Manager** and fetched at runtime — never embedded in scripts, AMIs, or SQS message bodies.

### 6.2 Worker Lifecycle

Each EC2 worker runs a loop on startup:

```
1. Enforce IMDSv2 (metadata endpoint must require session token)
2. Mount NFS share → /mnt/star-index/ (read-only)
3. Load STAR index into memory (first alignment warms page cache)
4. Poll SQS queue for next SRA ID
5. Check DynamoDB: if SRA ID already processed successfully → delete message, continue
6. Run Stage 1: prefetch + fasterq-dump (see §7.1)
7. Run Stage 2: STAR alignment with early stopping (see §7.2)
8. Parse mapping rate from Log.final.out; record in DynamoDB
9. If mapping rate ≥ 30%: upload ReadsPerGene.out.tab to S3
10. Upload per-sample log to S3
11. Mark SRA ID as complete in DynamoDB
12. Delete SQS message
13. Clean up local scratch (EBS): `rm -rf /mnt/scratch/${SRA_ID}/`
14. Go to step 4
```

Workers continue until the SQS queue is empty, then terminate gracefully.

### 6.3 AutoScaling Policy

- **Scale-out**: Add instances when `ApproximateNumberOfMessagesVisible` > 10 per running instance; target 50 instances at peak.
- **Scale-in**: Terminate idle instances (no SQS message received in 5 min) after completing current job.
- **Spot interruption handling**: Poll EC2 metadata endpoint (`/latest/meta-data/spot/termination-time`) every 5 seconds. On 2-minute warning, the worker marks the current SRA ID as `interrupted` in DynamoDB and allows the SQS visibility timeout to expire so another worker picks it up.

### 6.4 DESeq2 Normalization Trigger

A CloudWatch Event Rule or AWS Lambda triggers DESeq2 normalization for a tissue once DynamoDB shows ≥100 `status=success` records for that tissue:

```
for each tissue with ≥100 successes:
    download all ReadsPerGene.out.tab files for tissue from S3
    run DESeq2 R script:
        - import gene counts
        - estimateSizeFactors()
        - normalized_counts = counts(dds, normalized=TRUE)
        - write.table(normalized_counts, "normalized_{tissue}.tsv")
    upload result TSV to S3: s3://atlas-results/{tissue}/normalized_counts.tsv
```

---

## 7. Detailed Stage Implementation

### 7.1 Stage 1: Download and Convert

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

# Convert to paired FASTQ (multi-threaded)
fasterq-dump \
    --outdir ${SCRATCH} \
    --temp ${SCRATCH}/tmp \
    --threads 8 \
    --split-files \
    --skip-technical \
    ${SCRATCH}/${SRA_ID}/${SRA_ID}.sra

# Remove .sra file immediately to free EBS space before alignment
rm -rf ${SCRATCH}/${SRA_ID}/
```

**Key parameters**:
- `fasterq-dump --split-files`: produces `${SRA_ID}_1.fastq` and `${SRA_ID}_2.fastq` for paired-end reads.
- `--threads 8`: parallel I/O for conversion.
- `.sra` file deleted before alignment to stay within 550 GB EBS budget.

**Failure handling**: Non-zero exit from `prefetch` or `fasterq-dump` → mark DynamoDB `status=download_failed`, log to CloudWatch, leave SQS message to reappear for retry (max 3 attempts, then DLQ).

### 7.2 Stage 2: STAR Alignment

```bash
#!/bin/bash
SRA_ID=$1
TISSUE=$2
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
        PCTS_DONE=$(grep "% of reads" ${OUT_DIR}/${SRA_ID}_Log.progress.out | \
                    tail -1 | awk '{print $1}' | tr -d '%')
        MAP_RATE=$(grep "Mapped" ${OUT_DIR}/${SRA_ID}_Log.progress.out | \
                   tail -1 | awk '{print $NF}' | tr -d '%')
        if [ ! -z "$PCTS_DONE" ] && [ ! -z "$MAP_RATE" ]; then
            if (( $(echo "$PCTS_DONE >= 10" | bc -l) )); then
                if (( $(echo "$MAP_RATE < 30" | bc -l) )); then
                    echo "Early stopping: ${SRA_ID} at ${MAP_RATE}% mapping rate"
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
    # Record low_quality; do not upload counts
    record_dynamo_status "$SRA_ID" "low_quality" "$MAP_RATE"
else
    FINAL_MAP=$(grep "Uniquely mapped reads %" ${OUT_DIR}/${SRA_ID}_Log.final.out | \
                awk '{print $NF}' | tr -d '%')
    if (( $(echo "$FINAL_MAP >= 30" | bc -l) )); then
        aws s3 cp ${OUT_DIR}/${SRA_ID}_ReadsPerGene.out.tab \
            s3://atlas-results/counts/${TISSUE}/${SRA_ID}_counts.tab \
            --sse aws:kms
        record_dynamo_status "$SRA_ID" "success" "$FINAL_MAP"
    else
        record_dynamo_status "$SRA_ID" "low_quality" "$FINAL_MAP"
    fi
    aws s3 cp ${OUT_DIR}/${SRA_ID}_Log.final.out \
        s3://atlas-logs/${SRA_ID}_Log.final.out \
        --sse aws:kms
fi

# Mandatory cleanup — scrubs human genomic data from ephemeral EBS
rm -rf ${SCRATCH}/
```

**Key STAR parameters**:
- `--quantMode GeneCounts`: produces `ReadsPerGene.out.tab` with strand-aware gene-level counts.
- `--limitBAMsortRAM 20000000000`: caps BAM sort RAM at 20 GB.
- `--sse aws:kms` on all S3 uploads: enforces SSE-KMS encryption at the client level.

### 7.3 Stage 3: DESeq2 Normalization

```r
library(DESeq2)
library(dplyr)

tissue <- Sys.getenv("TISSUE_NAME")
counts_dir <- Sys.getenv("COUNTS_DIR")  # local directory with downloaded count files

count_files <- list.files(counts_dir, pattern = "_counts.tab$", full.names = TRUE)
sample_ids <- sub("_counts.tab", "", basename(count_files))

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

col_data <- data.frame(sample = sample_ids, row.names = sample_ids)
dds <- DESeqDataSetFromMatrix(countData = as.matrix(count_matrix),
                               colData = col_data,
                               design = ~ 1)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

out_file <- paste0("normalized_counts_", tissue, ".tsv")
write.table(normalized_counts, file = out_file, sep = "\t",
            quote = FALSE, col.names = NA)
```

The normalized TSV is uploaded to `s3://atlas-results/{tissue}/normalized_counts.tsv` with `--sse aws:kms`.

---

## 8. STAR Genome Index: Build and Distribution

### 8.1 Index Generation (One-Time)

```bash
#!/bin/bash
# Run on r6i.8xlarge (256 GB RAM) for index generation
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

# Compute checksums before upload for integrity verification
sha256sum ${INDEX_DIR}/* > ${INDEX_DIR}/SHA256SUMS

# Upload to S3 with SSE-KMS
aws s3 sync ${INDEX_DIR}/ s3://atlas-reference/star-index-grch38-r111/ \
    --sse aws:kms
```

**Output**: ~29.5 GB index directory (Ensembl Release 111 toplevel).

**Integrity**: SHA-256 checksums for all index files are stored alongside the index in S3. Workers verify checksums after NFS mount at startup. If checksums fail, the worker aborts and alarms CloudWatch.

**Reference FASTA authenticity**: The FASTA and GTF are downloaded from Ensembl FTP over HTTPS, and SHA-256 checksums are verified against the published Ensembl checksums before the index is built.

### 8.2 Index Distribution to Workers

**Strategy**: NFS server (single c6in.xlarge) hosts the index and serves it read-only to all workers in the same AZ.

**NFS server setup** (via Terraform + user-data):
```bash
# On NFS server (c6in.xlarge)
aws s3 sync s3://atlas-reference/star-index-grch38-r111/ /data/star-index/
# Verify checksums
cd /data/star-index && sha256sum -c SHA256SUMS

apt-get install -y nfs-kernel-server
# Export read-only; restrict to worker subnet CIDR
echo "/data/star-index 10.0.1.0/24(ro,sync,no_subtree_check,no_root_squash)" \
    >> /etc/exports
exportfs -a
systemctl enable --now nfs-server
```

**Worker mount** (in worker user-data):
```bash
NFS_HOST=<nfs-server-private-ip>
mkdir -p /mnt/star-index
mount -t nfs -o ro,nosuid,nodev ${NFS_HOST}:/data/star-index /mnt/star-index
# Verify index checksums after mount
cd /mnt/star-index && sha256sum -c SHA256SUMS || { echo "Index checksum failure"; exit 1; }
```

**Index load time**: ~8.3 minutes for 50 workers to concurrently load the 29.5 GB index into RAM from NFS.

**Network access**: NFS is restricted by security group to port 2049 (TCP/UDP) from the worker security group only. The NFS server has no public IP and no internet gateway route.

---

## 9. Quality Filtering

### 9.1 Pre-alignment: Metadata-Based Filtering

Applied during SRA ID selection:
- **File size**: 200 MB–30 GB compressed
- **Platform**: ILLUMINA only
- **Library layout**: PAIRED
- **Organism**: Homo sapiens (metadata may return false positives; downstream mapping rate filtering catches these)
- **Library strategy**: Prefer RNA-Seq; exclude WGS, WXS, AMPLICON

### 9.2 During Alignment: Early Stopping

- **Trigger**: After STAR processes ≥10% of total reads
- **Threshold**: Mapping rate <30% → terminate STAR immediately
- **Effect**: Saves ~23% of STAR CPU time; most early-stopped samples are single-cell or misannotated data
- **Recording**: `status=low_quality` in DynamoDB; SQS message deleted (not retried — quality is a data property, not a transient error)

### 9.3 Post-alignment: Final Mapping Rate Check

Final check on `Log.final.out` applies the 30% threshold before uploading counts to S3. Catches borderline cases that passed the early-stopping check.

### 9.4 Target Sample Count per Tissue

- Goal: 100–200 high-quality samples per tissue
- Up to 400 SRA IDs queued per tissue to account for expected quality losses
- Once 200 successful samples are reached for a tissue, workers skip remaining messages for that tissue (checked via DynamoDB GSI query)

---

## 10. Error Handling

### 10.1 Download Failures

| Failure | Action |
|---|---|
| `prefetch` network timeout | Retry up to 3×; exponential backoff; after 3 failures → DLQ + CloudWatch alarm |
| File not found (SRA ID invalid) | Mark `status=not_found` in DynamoDB; delete SQS message; do not retry |
| Disk full during download | CloudWatch alarm on EBS space; instance terminates; SQS message reappears after visibility timeout |

### 10.2 Alignment Failures

| Failure | Action |
|---|---|
| STAR OOM (BAM sort RAM exceeded) | Mark `status=oom_error`; DLQ; consider reprocessing on r7a.4xlarge (128 GB) |
| STAR crash (non-zero exit) | Mark `status=alignment_error`; retry up to 2× before DLQ |
| Early stopping | Mark `status=low_quality`; delete SQS message; no retry |
| FASTQ malformed | Caught by fasterq-dump exit code; mark `status=conversion_error`; DLQ |

### 10.3 Spot Instance Interruption

- 2-minute warning detected by polling `/latest/meta-data/spot/termination-time` every 5 seconds
- On detection: stop accepting new SQS messages; complete current task if within 90 seconds; otherwise let SQS visibility timeout expire
- SQS visibility timeout: **90 minutes** (covers longest expected STAR alignment)
- DynamoDB `status=interrupted` written on graceful shutdown

### 10.4 Dead-Letter Queue

SQS messages that fail 3 processing attempts are moved to DLQ. Daily CloudWatch alarm triggers SNS notification when DLQ depth > 0. Manual inspection determines whether to requeue or discard.

### 10.5 DESeq2 Normalization Failures

R script runs with `tryCatch`; failures logged to CloudWatch Logs. Tissue-level job re-run after investigation.

---

## 11. Data Flow and Storage Lifecycle

### 11.1 S3 Bucket Structure

```
s3://atlas-reference/           (private, versioned, SSE-KMS)
    genome/
        Homo_sapiens.GRCh38.dna.toplevel.fa
        Homo_sapiens.GRCh38.111.gtf
        SHA256SUMS
    star-index-grch38-r111/
        <index files>
        SHA256SUMS

s3://atlas-results/             (private, versioned, SSE-KMS)
    counts/{tissue}/{sra_id}_counts.tab
    normalized/{tissue}/normalized_counts.tsv

s3://atlas-logs/                (private, SSE-KMS, lifecycle: expire after 90 days)
    {sra_id}/
        {sra_id}_Log.final.out
        {sra_id}_pipeline.log
```

**Bucket policies**: All buckets have `aws:SecureTransport: true` condition (deny HTTP), `Block Public Access` enabled on all four settings, and access restricted to the worker IAM role and the pipeline administrator role only.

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
    ReadsPerGene.out.tab      → uploaded to S3 (SSE-KMS), then deleted
    Log.final.out             → uploaded to S3 (SSE-KMS), then deleted
    BAM files                 → deleted (not needed after count extraction)
    All remaining scratch     → rm -rf /mnt/scratch/{sra_id}/

End of sample:
    EBS restored to clean state
```

**Security note on scratch data**: FASTQ files contain human RNA sequences. Although not directly identifying, they should not persist longer than necessary. The mandatory `rm -rf` cleanup after each sample is enforced by the pipeline and monitored via CloudWatch (alarm if `/mnt/scratch` usage does not drop after the expected sample processing window). EBS encryption ensures data at rest on the scratch volume is protected even if the volume snapshot is inadvertently exposed.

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

**Security**: DynamoDB table encrypted with AWS-managed KMS key. Access restricted to the worker IAM role and pipeline administrator only.

---

## 12. Infrastructure as Code (Terraform)

All AWS resources are defined in Terraform. Key modules:

```hcl
# Enforced security settings across all resources:

# 1. VPC with private subnets only (no public subnets for workers)
#    - S3 VPC endpoint (gateway) — S3 traffic stays within AWS backbone
#    - SQS VPC endpoint (interface) — SQS traffic stays within VPC
#    - DynamoDB VPC endpoint (gateway)
# 2. SQS queue: SSE with KMS key; DLQ configured
# 3. DynamoDB table: encryption with AWS-managed KMS key; PITR enabled
# 4. S3 buckets:
#    - block_public_acls = true, block_public_policy = true
#    - ignore_public_acls = true, restrict_public_buckets = true
#    - server_side_encryption = aws:kms
#    - bucket_policy: deny s3:* unless aws:SecureTransport = true
#    - versioning enabled on atlas-reference and atlas-results
# 5. IAM roles (see §13 for details):
#    - Worker role: least-privilege (see below)
#    - NFS server role: s3:GetObject on atlas-reference/* only
#    - Coordinator role: s3:PutObject on SQS only
# 6. Launch Template for workers:
#    - No public IP: associate_public_ip_address = false
#    - IMDSv2: http_tokens = "required", http_put_response_hop_limit = 1
#    - EBS encrypted: encrypted = true
# 7. CloudTrail: enabled, S3 log bucket with MFA delete
# 8. VPC Flow Logs: enabled, CloudWatch Logs destination

# Spot configuration:
resource "aws_launch_template" "worker" {
  metadata_options {
    http_tokens                 = "required"   # IMDSv2 mandatory
    http_put_response_hop_limit = 1            # blocks container SSRF
    http_endpoint               = "enabled"
  }
  instance_market_options {
    market_type = "spot"
    spot_options {
      instance_interruption_behavior = "terminate"
      max_price                      = "0.40"
    }
  }
  network_interfaces {
    associate_public_ip_address = false
    security_groups             = [aws_security_group.worker.id]
  }
}
```

**Custom AMI build**: Use EC2 Image Builder pipeline or Packer:
- Amazon Linux 2023 (latest, no public internet access required post-build)
- STAR 2.7.10b (compiled from source, SHA-256 verified)
- SRA Toolkit 3.x (official tarball, SHA-256 verified)
- R 4.x + DESeq2 (from Bioconductor, pinned package versions)
- NFS client (`nfs-utils`)
- Pipeline wrapper scripts
- AWS CLI v2
- CIS Amazon Linux 2023 Benchmark Level 1 hardening applied (unnecessary services disabled, kernel parameters hardened, SSH key-only authentication, root login disabled)

---

## 13. IAM Roles and Least-Privilege Access

### 13.1 Worker IAM Role (`atlas-worker-role`)

Permissions granted to all EC2 worker instances via instance profile:

```json
{
  "Statement": [
    {
      "Sid": "S3ReadReference",
      "Effect": "Allow",
      "Action": ["s3:GetObject"],
      "Resource": "arn:aws:s3:::atlas-reference/*"
    },
    {
      "Sid": "S3WriteResults",
      "Effect": "Allow",
      "Action": ["s3:PutObject"],
      "Resource": [
        "arn:aws:s3:::atlas-results/counts/*",
        "arn:aws:s3:::atlas-logs/*"
      ]
    },
    {
      "Sid": "SQSConsumeQueue",
      "Effect": "Allow",
      "Action": [
        "sqs:ReceiveMessage",
        "sqs:DeleteMessage",
        "sqs:GetQueueAttributes",
        "sqs:ChangeMessageVisibility"
      ],
      "Resource": "arn:aws:sqs:us-east-1:ACCOUNT:atlas-sra-queue"
    },
    {
      "Sid": "DynamoDBSampleState",
      "Effect": "Allow",
      "Action": [
        "dynamodb:GetItem",
        "dynamodb:PutItem",
        "dynamodb:UpdateItem",
        "dynamodb:Query"
      ],
      "Resource": [
        "arn:aws:dynamodb:us-east-1:ACCOUNT:table/atlas-pipeline-state",
        "arn:aws:dynamodb:us-east-1:ACCOUNT:table/atlas-pipeline-state/index/*"
      ]
    },
    {
      "Sid": "CloudWatchMetricsAndLogs",
      "Effect": "Allow",
      "Action": [
        "cloudwatch:PutMetricData",
        "logs:CreateLogGroup",
        "logs:CreateLogStream",
        "logs:PutLogEvents"
      ],
      "Resource": "*"
    }
  ]
}
```

**What workers cannot do**:
- `s3:DeleteObject` — cannot delete reference data or results
- `s3:GetObject` on `atlas-results` — workers write counts but cannot read other samples' counts
- `iam:*` — no IAM manipulation
- `ec2:*` — no EC2 management (workers cannot spawn additional instances)
- `sqs:SendMessage` — workers cannot inject new jobs into the queue
- `dynamodb:DeleteItem` — workers cannot delete state records

### 13.2 NFS Server IAM Role (`atlas-nfs-role`)

```json
{
  "Statement": [
    {
      "Sid": "S3ReadIndexOnly",
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:ListBucket"],
      "Resource": [
        "arn:aws:s3:::atlas-reference",
        "arn:aws:s3:::atlas-reference/star-index-grch38-r111/*"
      ]
    }
  ]
}
```

### 13.3 Coordinator / Loader Role (`atlas-coordinator-role`)

```json
{
  "Statement": [
    {
      "Sid": "SQSSendMessages",
      "Effect": "Allow",
      "Action": ["sqs:SendMessage", "sqs:GetQueueUrl"],
      "Resource": "arn:aws:sqs:us-east-1:ACCOUNT:atlas-sra-queue"
    },
    {
      "Sid": "DynamoDBInitState",
      "Effect": "Allow",
      "Action": ["dynamodb:PutItem", "dynamodb:BatchWriteItem"],
      "Resource": "arn:aws:dynamodb:us-east-1:ACCOUNT:table/atlas-pipeline-state"
    }
  ]
}
```

### 13.4 Pipeline Administrator Role (`atlas-admin-role`)

Used only by the human operator:
- Full access to all atlas S3 buckets, DynamoDB, SQS
- `ec2:DescribeInstances`, `autoscaling:*`
- Access via AWS SSO / Identity Center with MFA required
- Session duration limited to 8 hours
- All API calls logged by CloudTrail

### 13.5 No Long-Lived Credentials

- Workers authenticate exclusively via EC2 instance profile (short-lived STS credentials, auto-rotated by EC2)
- No `~/.aws/credentials` files on any instance
- No IAM access keys in scripts, AMI, environment variables, or SQS messages
- Terraform state stored in S3 with DynamoDB locking; S3 bucket access restricted to the CI/CD role and administrators

---

## 14. Network Security

### 14.1 VPC Architecture

```
VPC: 10.0.0.0/16 (us-east-1)
    Private Subnet A: 10.0.1.0/24 (us-east-1a) — workers + NFS server
    NAT Gateway: in Public Subnet (outbound internet only)
    No public subnets for pipeline resources

VPC Endpoints (Gateway type, no data transfer cost):
    S3 endpoint: routes S3 traffic within AWS backbone (no internet exposure)
    DynamoDB endpoint: same

VPC Endpoints (Interface type):
    SQS endpoint: SQS API traffic stays within VPC
    CloudWatch Logs endpoint: log traffic stays within VPC
    Secrets Manager endpoint: secrets fetched within VPC
```

### 14.2 Security Groups

**Worker Security Group** (`sg-worker`):
- Inbound: None (workers make outbound connections only)
- Outbound: TCP 2049 to `sg-nfs` (NFS); HTTPS 443 to VPC endpoints; no direct internet

**NFS Server Security Group** (`sg-nfs`):
- Inbound: TCP 2049 + UDP 2049 from `sg-worker` only
- Outbound: HTTPS 443 to VPC endpoint (S3 for index download)

**Coordinator Security Group** (`sg-coordinator`):
- Inbound: None (runs as ephemeral job)
- Outbound: HTTPS 443 to SQS/DynamoDB VPC endpoints; TCP 443 to NCBI API (via NAT)

### 14.3 Network Access Control Lists (NACLs)

Subnet-level NACLs as defense-in-depth:
- Block all inbound traffic from 0.0.0.0/0 to private subnets
- Allow outbound to S3, DynamoDB, SQS prefix lists and NCBI IP range
- Deny all other outbound from worker subnet (except NFS to NFS server subnet)

### 14.4 No SSH / Bastion Access

Workers have no SSH port open and no key pairs associated. For debugging:
- **AWS Systems Manager Session Manager** (SSM) is the only allowed interactive access
- SSM access requires IAM permission `ssm:StartSession` with MFA-enforced policy
- All SSM sessions are logged to CloudWatch Logs and S3

---

## 15. Monitoring and Observability

### 15.1 CloudWatch Metrics (Custom)

Workers emit metrics via `aws cloudwatch put-metric-data`:

| Metric | Description |
|---|---|
| `SamplesProcessed` | Total successful alignments |
| `SamplesLowQuality` | Early-stopped or low mapping rate |
| `MappingRate` | Per-sample mapping rate (%) |
| `STARRuntimeSeconds` | Per-sample STAR wall time |
| `EBSUsedGB` | Current scratch disk usage per instance |
| `SpotInterruptions` | Count of spot termination warnings received |

### 15.2 CloudWatch Dashboard

Real-time view of SQS queue depth, running instance count, successful samples per tissue, average mapping rate (rolling 1h), spot interruptions, and EBS usage distribution.

### 15.3 Operational Alarms

| Alarm | Threshold | Action |
|---|---|---|
| DLQ depth > 0 | Immediate | SNS notification |
| Average mapping rate < 40% (rolling 1h) | 2 consecutive periods | SNS notification |
| SQS queue empty but success count < 7000 | End of run | SNS — pipeline ended early |
| EBS available < 50 GB per instance | Immediate | Log warning; instance self-terminates |
| Scratch disk not cleared after 120 min post-job | Per-instance | SNS alarm (possible data leak) |

### 15.4 CloudTrail

- **Enabled in all regions** (prevent shadow activity in non-primary regions)
- **S3 data event logging**: `s3:GetObject` and `s3:PutObject` on all atlas buckets
- **Multi-region trail**: records IAM, EC2, SQS, DynamoDB, KMS API calls
- **CloudTrail log integrity validation** enabled (SHA-256 digest files)
- **Log storage**: dedicated `atlas-audit-logs` S3 bucket with:
  - MFA delete enabled
  - Object lock (governance mode, 90-day retention)
  - No access from worker or coordinator roles

### 15.5 VPC Flow Logs

Enabled on the VPC; stored in CloudWatch Logs with 30-day retention. Used to detect unexpected outbound connections from workers (e.g., if a compromised worker attempts to exfiltrate data to an external host).

---

## 16. Cost Estimation

All costs for AWS us-east-1. Spot prices are approximate.

### 16.1 Compute (EC2 Spot)

| Parameter | Value |
|---|---|
| Instance type | r7a.2xlarge |
| On-demand price | ~$0.6086/h |
| Spot price (estimated) | ~$0.24–$0.30/h |
| Total node-hours (7,250 files) | ~1,102 h |
| Compute cost at $0.27/h | **~$298** |

### 16.2 Storage (EBS)

| Item | Calculation | Cost |
|---|---|---|
| EBS GP3 per instance (550 GB) | 50 × 550 GB × 22h / 730h/month × $0.08/GB/month | ~$66 |
| S3: gene count files | 7,250 × ~2 MB × $0.023/GB/month | ~$0.33 |
| S3: logs | 7,250 × ~1 MB | ~$0.17 |
| S3: reference + index | 30 GB × $0.023/GB/month | ~$0.69/month |
| **Storage total** | | **~$67** |

### 16.3 Data Transfer

| Item | Cost |
|---|---|
| SRA downloads from NCBI S3 (same region, via VPC endpoint) | $0 |
| NFS index transfer (intra-AZ) | ~$0 |
| S3 uploads (results + logs, via VPC endpoint) | ~$1 |
| CloudWatch metrics | ~$2 |
| **Transfer total** | **~$3** |

### 16.4 Security-Related Costs

| Item | Cost |
|---|---|
| KMS key usage (~100,000 requests) | ~$1 |
| CloudTrail (management + data events) | ~$5 |
| VPC interface endpoints (SQS, CloudWatch Logs, Secrets Manager) × 22h | ~$3 |
| VPC Flow Logs storage | ~$2 |
| **Security overhead** | **~$11** |

### 16.5 Other Services

| Service | Cost |
|---|---|
| NFS server (c6in.xlarge, ~22h) | ~$5 |
| DynamoDB (on-demand, ~7,250 writes) | ~$1 |
| SQS (7,250 messages) | <$1 |
| DESeq2 normalization (r6i.xlarge, 20 tissues × 10 min) | ~$1 |
| **Other total** | **~$8** |

### 16.6 Total Cost Summary

| Category | Cost |
|---|---|
| Compute (EC2 Spot) | ~$298 |
| Storage (EBS + S3) | ~$67 |
| Data transfer | ~$3 |
| Security overhead | ~$11 |
| Other services | ~$8 |
| **Grand total** | **~$387–$490** |
| Cost per sample | **~$0.053–$0.068** |

Security controls add ~$11 (~2.3%) to the total — negligible relative to the risk mitigation value.

---

## 17. Testing Approach

### 17.1 Unit Tests (Local / CI)

- Shell scripts linted with `shellcheck`
- R script tested with `Rscript --vanilla` on synthetic 3-sample count matrices
- DynamoDB state machine tested with DynamoDB Local
- SQS message flow tested with LocalStack
- IAM policy documents validated with `aws iam simulate-principal-policy` (dry-run)

### 17.2 Security-Specific Tests

Before any real AWS deployment:
- **IAM privilege escalation check**: Run `aws iam simulate-principal-policy` for the worker role to confirm it cannot call `iam:CreateRole`, `iam:AttachRolePolicy`, `ec2:RunInstances`, or `s3:DeleteObject`
- **S3 public access check**: `aws s3api get-bucket-policy-status` must return `"IsPublic": false` for all three buckets
- **IMDSv2 enforcement test**: From a test instance, confirm that requests to `http://169.254.169.254/latest/meta-data/` without a session token return HTTP 401
- **NFS access boundary test**: Confirm that a host outside `sg-worker` cannot connect to port 2049 on the NFS server
- **CloudTrail integrity check**: Verify SHA-256 digest chain is unbroken after initial setup

### 17.3 Small-Scale Smoke Test (5 Files)

Before any large run, validate the full pipeline end-to-end with 5 SRA IDs covering the file size range (200 MB, 1 GB, 5 GB, 15 GB, 29 GB):

```bash
./scripts/populate-queue.sh --tissue "liver tissues" --limit 5 --test-mode
terraform apply -var="worker_count=2" -var="max_workers=2"
```

**Validate**:
- [ ] All 5 SRA files downloaded and converted to FASTQ
- [ ] STAR alignment completes (or early-stops as appropriate)
- [ ] `ReadsPerGene.out.tab` uploaded to S3 with SSE-KMS for mapping rate ≥ 30%
- [ ] DynamoDB records correct status for each SRA ID
- [ ] DESeq2 normalization runs on 5-sample matrix
- [ ] CloudWatch receives custom metrics
- [ ] Full EBS cleanup after each sample
- [ ] CloudTrail shows expected API calls, no unexpected IAM or EC2 actions
- [ ] VPC Flow Logs show no unexpected outbound connections
- [ ] Cost for 5 files: <$2

### 17.4 Medium-Scale Validation (100 Files, 2 Tissues)

Run 100 files across liver and kidney with 10 workers:
- Validate mapping rate distribution matches published benchmarks
- Validate early stopping triggers on ≥1 low-quality sample
- Test spot interruption recovery (manually terminate 1 worker)
- DLQ remains empty
- DESeq2 outputs per-tissue matrix
- **Security**: Confirm no sample's FASTQ remains on any worker's EBS after job completion

### 17.5 Pre-Production Canary Run (500 Files, 10 Tissues)

50 files per tissue, 20 workers, all 20 tissues. Validates:
- Per-tissue DynamoDB count tracking and early tissue completion
- AutoScaling policy
- CloudWatch dashboard readability
- End-to-end S3 structure and encryption
- Total cost extrapolation
- **Security**: Run `aws cloudtrail lookup-events` to confirm no unexpected privilege use

### 17.6 Full Production Run

```bash
./scripts/populate-queue.sh --tissues-file tissues_list.txt --limit 400-per-tissue
terraform apply -var="worker_count=50" -var="max_workers=100"
```

Expected wall-clock time: ~22–24 hours. Expected total cost: ~$390–$490.

---

## 18. Pre-Run Checklist

- [ ] **STAR index built and uploaded** to `s3://atlas-reference/star-index-grch38-r111/` with SHA-256 checksums
- [ ] **Reference GTF** downloaded from Ensembl HTTPS, SHA-256 verified, stored in S3
- [ ] **NFS server AMI** pre-built with index synced and checksums verified
- [ ] **Worker AMI** baked with pinned, SHA-256-verified tool versions; CIS hardening applied
- [ ] **IMDSv2 enforced** in Launch Template (`http_tokens = "required"`)
- [ ] **All EBS volumes** configured with encryption = true
- [ ] **All S3 buckets** have Block Public Access enabled on all 4 settings
- [ ] **KMS keys** created and applied to S3, DynamoDB, SQS, EBS
- [ ] **VPC endpoints** for S3, DynamoDB, SQS, CloudWatch Logs in place
- [ ] **CloudTrail enabled** with integrity validation and data event logging on atlas buckets
- [ ] **VPC Flow Logs enabled**
- [ ] **IAM roles validated** via `simulate-principal-policy` (workers cannot escalate privileges)
- [ ] **Terraform plan reviewed** (`terraform plan`) and applied to staging environment first
- [ ] **SQS visibility timeout** set to 90 minutes
- [ ] **DLQ configured** with maxReceiveCount = 3
- [ ] **Smoke test passed** (§17.3)
- [ ] **AWS Budget alert set** at $200, $400, $600

---

## 19. Security Analysis: Attack Surfaces, Gaps, and Controls

This section systematically reviews confidentiality, integrity, authentication, and accountability concerns specific to this pipeline.

### 19.1 Threat Model Summary

The pipeline processes publicly available human genomic data and produces gene expression matrices. There is no PII in the pipeline by design. However, several attack surfaces exist that could compromise the integrity of the atlas, disrupt the pipeline, or enable unauthorized access to cloud resources.

**Threat actors considered**:
- External attacker (no cloud access): phishing, supply chain, public exploit
- Compromised worker instance: lateral movement, credential abuse, data exfiltration
- Insider threat (malicious researcher): privilege escalation, data tampering
- Accidental misconfiguration: public S3 bucket, overly permissive IAM role

### 19.2 Attack Surface: EC2 Instance Metadata Service (IMDS)

**Risk**: The EC2 instance metadata service exposes temporary IAM credentials at `http://169.254.169.254/latest/meta-data/iam/security-credentials/`. On IMDSv1, any process on the instance (or any SSRF-exploitable application) can fetch these credentials without authentication.

**Attack scenario**: If a malicious FASTQ file or SRA conversion artifact triggers a vulnerability in fasterq-dump or STAR that allows arbitrary code execution, the attacker could:
1. Curl the IMDS endpoint to retrieve the instance's IAM credentials
2. Use those credentials to upload data to S3, exfiltrate results, or inject messages into SQS

**Mitigations applied**:
- **IMDSv2 required** (`http_tokens = "required"`, `http_put_response_hop_limit = 1`): Requires a session token PUT request before credential retrieval; cannot be exploited by simple SSRF or curl. Hop limit of 1 blocks container-to-host IMDS access.
- **Least-privilege IAM role** (§13.1): Even if credentials are stolen, the attacker can only write to specific S3 prefixes and update DynamoDB. They cannot launch new EC2 instances, assume other roles, or delete existing data.
- **No `s3:DeleteObject`** permission on the worker role: Prevents data destruction.

### 19.3 Attack Surface: Malicious Input Data (FASTQ / SRA Files)

**Risk**: SRA files are downloaded from NCBI and processed by fasterq-dump and STAR, both of which parse complex binary/text formats. A maliciously crafted SRA or FASTQ file could trigger:
- Buffer overflow or memory corruption in fasterq-dump/STAR
- Path traversal (e.g., a filename embedded in SRA metadata that includes `../../`)
- Resource exhaustion (e.g., an extremely large FASTQ that fills EBS)

**Mitigations applied**:
- **Sandboxed scratch directory**: All per-sample files go into `/mnt/scratch/${SRA_ID}/` with the SRA ID sanitized (alphanumeric + underscore only, validated before use). No path traversal is possible if the SRA ID is sanitized.
- **`--max-size 35g` on prefetch**: Limits the maximum download size to 35 GB; files larger than the SRA metadata threshold are rejected.
- **EBS size limit**: At 550 GB, runaway FASTQ expansion is bounded. A CloudWatch alarm triggers at <50 GB remaining.
- **Process isolation**: Each sample runs in a separate scratch directory. STAR is a well-maintained, widely deployed bioinformatics tool with no known active CVEs for the target version.
- **Tool version pinning**: STAR 2.7.10b and SRA Toolkit are pinned in the AMI build. SHA-256 verified before inclusion.

**Residual risk**: Zero-day vulnerabilities in fasterq-dump or STAR cannot be ruled out. Mitigation: restrict worker outbound network access (workers cannot reach the internet directly; NAT Gateway outbound only; VPC endpoints for AWS APIs). Even in the event of compromise, lateral movement to other instances is blocked by security group rules.

### 19.4 Attack Surface: SQS Message Injection

**Risk**: The SQS queue contains `sra_id` values that are passed as arguments to shell scripts. If the queue is not access-controlled, an attacker could inject a message with a malicious `sra_id` value such as `"; rm -rf / #"`.

**Mitigations applied**:
- **SQS access restricted**: Only the coordinator role can send messages (`sqs:SendMessage`). Workers can only receive and delete messages. No public access to the queue.
- **Input validation on SRA ID**: The worker script validates that the SRA ID matches the regex `^[A-Z]{3}[0-9]{6,10}$` before use. Any message not matching this pattern is moved to DLQ without processing.
- **Shell quoting**: The SRA ID is always quoted in shell scripts (`"$SRA_ID"`) to prevent word-splitting and glob expansion.

### 19.5 Attack Surface: NFS Server

**Risk**: The NFS server exports the STAR genome index over the network. Risks include:
- NFS misconfiguration allowing access from outside the worker subnet
- Index tampering: an attacker who gains access to the NFS server modifies the index to alter alignment results, corrupting the atlas

**Mitigations applied**:
- **Network restriction**: NFS export restricted to worker subnet CIDR (`10.0.1.0/24`). Security group allows only TCP/UDP 2049 from `sg-worker`.
- **Read-only export**: `/etc/exports` uses `ro` option. Workers cannot write to the NFS share.
- **Checksum verification**: Workers verify `SHA256SUMS` after mounting. If the index has been tampered with, the worker aborts and alarms CloudWatch.
- **S3 as ground truth**: The canonical index is stored in S3 with versioning and object lock. If the NFS server is ever suspected of compromise, it can be rebuilt from the immutable S3 copy.
- **IMDSv2 on NFS server**: Same credential-protection controls as workers.

### 19.6 Attack Surface: S3 Buckets

**Risk**: S3 buckets containing reference data or output results could be:
- Made public (accidental misconfiguration)
- Read by unauthorized parties
- Modified (data tampering)
- Used for unauthorized data exfiltration

**Mitigations applied**:
- **Block Public Access**: All four Block Public Access settings enabled on all buckets at both account and bucket level.
- **Bucket policy with `aws:SecureTransport`**: Denies all S3 actions not made over TLS. Prevents data interception.
- **SSE-KMS encryption**: All objects encrypted at rest with AWS-managed KMS keys. Even if S3 credentials are compromised, data cannot be read without KMS key access.
- **Versioning + Object Lock**: On `atlas-reference` (genome, index) and `atlas-results` (normalized outputs). Prevents accidental or malicious deletion of canonical data. CloudTrail DLQ bucket uses governance-mode object lock.
- **Least-privilege access**: Workers can write to `counts/*` and `atlas-logs/*` but cannot read other workers' intermediate results or delete objects.
- **No cross-account access**: Bucket policies do not include any `aws:PrincipalAccount` conditions that allow external accounts.

### 19.7 Attack Surface: DynamoDB State Poisoning

**Risk**: An attacker who gains write access to DynamoDB could mark all samples as `status=success` without actual processing, producing a corrupted or empty atlas; or mark all samples as `low_quality` to deny service.

**Mitigations applied**:
- **Write access limited to worker role and admin role**: No external or anonymous access.
- **Workers can only update their own records**: A condition expression `attribute_exists(sra_id) AND instance_id = :my_instance_id` prevents a compromised worker from updating records belonging to other workers.
- **Monitoring**: CloudWatch alarm fires if success rate per tissue drops below 10% of expected (likely attack or major failure).
- **DynamoDB PITR (Point-in-Time Recovery)**: Enabled on the state table. In the event of mass-poisoning, the table can be restored to any point in the last 35 days.

### 19.8 Attack Surface: Terraform State and CI/CD

**Risk**: Terraform state file contains resource IDs, ARNs, and potentially sensitive configuration. If the state file is compromised, an attacker gains a detailed map of the infrastructure. If the CI/CD pipeline that applies Terraform is compromised, arbitrary infrastructure changes can be made.

**Mitigations applied**:
- **Remote state**: Terraform state stored in a dedicated `atlas-terraform-state` S3 bucket with:
  - SSE-KMS encryption
  - Block Public Access enabled
  - Versioning + MFA delete
  - Access restricted to the CI/CD role and pipeline administrators only
- **State locking**: DynamoDB table used for Terraform state locking to prevent concurrent applies
- **Least-privilege CI/CD role**: The CI/CD role can create/modify pipeline infrastructure resources only; cannot access the production data buckets or modify IAM policies beyond the predefined set
- **`terraform plan` review gate**: All infrastructure changes require human review of `terraform plan` output before `terraform apply` runs

### 19.9 Attack Surface: Custom AMI and Supply Chain

**Risk**: The custom worker AMI bundles STAR, SRA Toolkit, R, and DESeq2. If any of these are compromised at download time (e.g., DNS hijacking of the download source, or a malicious package in a mirror), the pipeline could be backdoored.

**Mitigations applied**:
- **SHA-256 verification**: All tool tarballs are verified against published checksums from official sources (STAR GitHub releases, NCBI SRA Toolkit releases, Bioconductor) before installation in the AMI build pipeline
- **Pinned versions**: Exact versions are pinned in the AMI build script; no `latest` or floating version references
- **EC2 Image Builder provenance**: AMI build is performed via EC2 Image Builder, which records a full software bill of materials (SBOM) in the image metadata
- **AMI sharing restricted**: The custom AMI is not shared publicly; only the atlas AWS account can launch it
- **Regular AMI rebuilds**: AMI is rebuilt when OS security patches are released, even if tool versions are unchanged

### 19.10 Accountability: Audit Trail Coverage

| Action | Logged By | Retention |
|---|---|---|
| S3 object put/get | CloudTrail data events | 90 days (object lock) |
| IAM role assumption | CloudTrail management events | 90 days |
| EC2 instance launch/terminate | CloudTrail management events | 90 days |
| SQS message send/receive | CloudTrail management events | 90 days |
| DynamoDB read/write | CloudTrail data events (optional; enable if audit required) | 90 days |
| Per-sample pipeline events | CloudWatch Logs (`/atlas/pipeline/{sra_id}`) | 30 days |
| Network flows | VPC Flow Logs → CloudWatch Logs | 30 days |
| Interactive access (SSM sessions) | SSM Session History → CloudWatch Logs + S3 | 90 days |

**Accountability gap (addressed)**: Without CloudTrail data events on S3, it is impossible to determine which IAM principal accessed which object. This gap is closed by enabling S3 data event logging on all atlas buckets.

### 19.11 Data Confidentiality Assessment

**Input data (SRA files)**: Publicly available. No confidentiality obligation.

**Intermediate data (FASTQ on EBS)**: Derived from human RNA sequences. Not directly identifying. However, FASTQ files could in principle be used in combination with other datasets for re-identification of specific donors. Mitigations:
- FASTQ files exist only in memory and on encrypted EBS during processing
- Mandatory deletion immediately after alignment completes (enforced; monitored via CloudWatch)
- EBS volumes are encrypted at rest; ephemeral storage is not retained after instance termination
- Workers have no internet egress except through NAT; no direct path to exfiltrate FASTQs

**Output data (normalized gene expression matrices)**: Tissue-level aggregates. Not individually identifying. Appropriate for public release or sharing under open data policies (e.g., NIH data sharing plans).

**Regulatory note**: The pipeline does not process clinical data, patient records, or data subject to HIPAA, GDPR (data subjects are research donors who have consented to public release via NCBI SRA), or GxP regulations. No special regulatory controls are required beyond general AWS security best practices.

### 19.12 Residual Risks and Accepted Trade-offs

| Risk | Severity | Mitigation Gap | Accepted? |
|---|---|---|---|
| Zero-day in STAR/fasterq-dump | Medium | No code sandboxing (e.g., seccomp) applied to STAR | Yes — tool is trusted; egress restrictions limit blast radius |
| Spot interruption mid-sample leaves partial scratch | Low | EBS encryption + instance termination clears volume | Yes — verified via spot interruption testing |
| NFS server single point of failure | Low (availability) | S3 backup; can rebuild NFS server in ~15 min | Yes — this is a batch pipeline, not latency-sensitive |
| SQS Standard Queue message duplication | Low | DynamoDB idempotency check prevents double-processing | Yes |
| Terraform state exposure if admin laptop compromised | Medium | State in encrypted S3 + MFA-protected access | Accepted; mitigated by MFA requirement |

---

## 20. Output Artifacts

Upon completion:

```
s3://atlas-results/
    counts/{tissue}/{sra_id}_counts.tab        # 7,250 per-sample count files (SSE-KMS)
    normalized/{tissue}/normalized_counts.tsv  # 20 tissue-level normalized matrices (SSE-KMS)

s3://atlas-logs/
    {sra_id}/pipeline.log                      # Per-sample processing logs
    {sra_id}/Log.final.out                     # STAR alignment metrics
    pipeline_summary.tsv                        # Per-sample: tissue, status, mapping_rate, runtime

s3://atlas-audit-logs/
    CloudTrail/                                # Full API audit trail (object locked)
    VPCFlowLogs/                               # Network flow records
```

**`pipeline_summary.tsv` columns**:
`sra_id | tissue | status | mapping_rate | star_runtime_sec | file_size_bytes | instance_id | start_time | end_time`

This summary provides full provenance for the atlas, enabling downstream filtering by mapping rate or tissue sample count, and satisfying data governance requirements for reproducibility.

---

## 21. Summary of Key Design Decisions

| Decision | Choice | Rationale |
|---|---|---|
| Compute | EC2 Spot r7a.2xlarge | Best cost-efficiency benchmark result; 8 physical AMD EPYC cores = optimal STAR thread count |
| Orchestration | SQS + AutoScaling | Simple, serverless job dispatch; handles spot interruptions via message visibility |
| Index distribution | NFS (c6in.xlarge, read-only) | ~$5 total; workers load index into RAM from NFS in 8.3 min; checksum-verified on mount |
| Genome release | Ensembl GRCh38 Release 111 | 29.5 GB vs. 85 GB for Release 108; 12× faster alignment; <1% mapping rate difference |
| STAR threads | 8 | Matches physical core count; diminishing returns beyond 8 threads (SMT adds overhead) |
| Early stopping | 30% mapping rate threshold after 10% reads | Saves 23% total STAR compute; rejects false-positive non-human samples |
| Quality threshold | Mapping rate ≥ 30% | Atlas use case requires high-quality sequences |
| State tracking | DynamoDB | Idempotent re-processing; prevents duplicate work after spot interruptions; PITR for recovery |
| Storage | EBS GP3 550GB (encrypted) + S3 (SSE-KMS) | GP3 at 500 MiB/s avoids I/O bottlenecks; encryption on all tiers |
| Normalization | DESeq2 (size factor method) | Standard for bulk RNA-seq; consistent with original pipeline; per-tissue |
| Infrastructure | Terraform | Reproducible deployment; full teardown after run |
| Credentials | IMDSv2 + instance profiles only | No long-lived credentials anywhere in the pipeline |
| Network | Private subnets + VPC endpoints | Workers never exposed to internet; S3/SQS/DynamoDB traffic stays on AWS backbone |
| Audit | CloudTrail (management + data events) + VPC Flow Logs | Full accountability for all data access and API calls |
| Access control | Least-privilege IAM per component | Worker cannot escalate privileges, launch instances, or delete data |
