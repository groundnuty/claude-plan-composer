# Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas — Security-Focused Implementation Plan

---

## 1. Executive Summary

This plan describes the architecture and implementation of a scalable AWS pipeline that processes ~7,250 publicly available RNA-seq samples from the NCBI Sequence Read Archive (SRA) into a uniformly processed Transcriptomics Atlas covering 20 human tissue types. The pipeline migrates an existing SLURM-based HPC workflow to a cloud-native architecture using EC2 Spot instances pulling work from SQS, with the STAR genome index distributed via NFS, results persisted in S3, and job state tracked in DynamoDB.

**This variant integrates security analysis throughout every architectural decision.** Confidentiality, integrity, authentication, and accountability concerns are addressed inline in each section, with a dedicated threat model and attack surface catalogue in §18.

**Key design choices:**

- **r7a.2xlarge Spot instances** (8 vCPU / 64 GB RAM) — optimal for STAR alignment at ~$0.24–0.30/h Spot pricing
- **Ensembl GRCh38 Release 111** reference genome with a ~29.5 GB STAR index, served read-only over NFS
- **Early stopping** terminates STAR when mapping rate < 30% after 10% of reads are processed, saving ~20–25% of compute
- **SQS + DynamoDB** for queue-based orchestration with idempotent retry and Spot interruption recovery
- **All data encrypted** at rest (EBS, S3, DynamoDB, SQS via KMS) and in transit (TLS, VPC endpoints)
- **IMDSv2 required**, private subnets only, least-privilege IAM, CloudTrail audit logging
- **Estimated total cost**: ~$380–$500 for the full dataset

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

**Input**: Up to 400 SRA files sampled per tissue type; 100–200 high-quality files retained per tissue after quality filtering. Total: ~7,250 files, ~17 TB compressed. NCBI SRA data is hosted on AWS in us-east-1, eliminating cross-region egress charges.

**Selection criteria**: Human origin, Illumina platform, paired-end reads, compressed file size 200 MB–30 GB.

**Security note — human-origin data**: NCBI SRA data is publicly released with donor consent. The pipeline handles no personally identifiable information (PII). Gene expression data is not directly identifying, but intermediate FASTQ files contain human RNA sequences. These are ephemeral (deleted immediately after alignment) and encrypted at rest on EBS. Output normalized matrices are tissue-level aggregates and appropriate for open sharing.

---

## 3. Pipeline Overview

The pipeline processes each sample through three sequential stages:

```
NCBI SRA (public S3, us-east-1)
        │
        ▼  Stage 1: Download & Convert
   prefetch  →  {sra_id}.sra
   fasterq-dump  →  {sra_id}_1.fastq + {sra_id}_2.fastq
        │
        ▼  Stage 2: Alignment + Quality Check
   STAR 2.7.10b (--quantMode GeneCounts, --runThreadN 8)
   ├── Log.progress.out  ──►  early stopping monitor (<30% mapping after 10% reads)
   ├── {sra_id}_ReadsPerGene.out.tab  →  uploaded to S3 if mapping rate ≥ 30%
   └── {sra_id}_Log.final.out         →  always uploaded to S3
        │
        ▼  Stage 3: Per-Tissue Normalization (batch)
   DESeq2 (R): collect all ReadsPerGene.out.tab for tissue
   estimateSizeFactors() → counts(dds, normalized=TRUE)
   → normalized_counts_{tissue}.tsv  →  uploaded to S3
```

Stages 1 and 2 run per-sample on worker instances. Stage 3 runs once per tissue after sufficient successful samples (≥100) have been collected.

---

## 4. AWS Architecture

### 4.1 Services Used

| AWS Service | Role | Security Control |
|---|---|---|
| **EC2 Spot** (r7a.2xlarge) | Worker nodes: download, convert, align | IMDSv2, private subnet, encrypted EBS, least-privilege IAM |
| **EC2 AutoScaling Group** | Scale workers based on queue depth | Launch template enforces security settings |
| **SQS Standard Queue** | Distributes SRA IDs to workers | SSE-KMS encryption, VPC endpoint, restricted IAM access |
| **SQS Dead-Letter Queue** | Captures messages after 3 failed attempts | Same encryption; monitored via CloudWatch alarm |
| **S3** | Reference data, results, logs | Block Public Access, SSE-KMS, bucket policies, versioning |
| **EBS GP3** | Worker local scratch (550 GB) | Encrypted with AWS-managed KMS key |
| **EC2 NFS Server** (c6in.xlarge) | Serves STAR index read-only | Private subnet, SG-restricted port 2049, checksum-verified |
| **DynamoDB** | Per-sample processing state | Encryption at rest, PITR enabled, VPC endpoint |
| **CloudWatch** | Metrics, logs, alarms, dashboard | Log group encryption, retention policies |
| **CloudTrail** | API-level audit trail | Integrity validation, S3 log bucket with object lock |
| **AWS Secrets Manager** | NCBI API key (if used) | VPC endpoint, IAM-restricted access |
| **IAM** | Role-based access control | Least-privilege per component (§12) |
| **VPC** | Network isolation | Private subnets, VPC endpoints, no public IPs on workers |
| **Terraform** | Infrastructure-as-code | Remote state in encrypted S3 with state locking |
| **Custom AMI** (Amazon Linux 2023) | Pre-baked worker image | Pinned/SHA-256-verified tools, CIS hardening |

### 4.2 Architecture Diagram

```
NCBI SRA (public S3, us-east-1)
         │  (no egress cost — same region, via S3 VPC Endpoint)
         ▼
┌──────────────────────────────────────────────────────────────────┐
│                      us-east-1 VPC (Private)                     │
│                                                                  │
│  ┌──────────┐    SRA IDs    ┌──────────────────────────────┐    │
│  │ SRA ID   │──────────────▶│  SQS Standard Queue           │    │
│  │ Loader   │               │  (SSE-KMS, VPC endpoint)      │    │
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
│  └───────┼─────────────┼──────────────────  ┼─────────────────┘  │
│          │   NFS (port 2049, SG-restricted)  │                   │
│          └─────────────▼─────────────────────┘                   │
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
         │  NAT Gateway (outbound only — NCBI API metadata calls)
         ▼
    Internet
```

---

## 5. Resource Configuration

### 5.1 Worker Instances

| Parameter | Value | Rationale |
|---|---|---|
| Instance type | **r7a.2xlarge** | 8 vCPU / 64 GB RAM. STAR requires ~30 GB for the genome index plus ~20 GB for BAM sort buffers. 64 GB provides safe margin. |
| Purchasing model | **Spot** (On-Demand fallback) | 50–60% cost reduction; Spot interruption rate for r7a in us-east-1 is low for batch workloads. |
| vCPU / STAR threads | 8 | Matches physical core count; diminishing returns beyond 8 threads. |
| RAM | 64 GB | STAR index: ~29.5 GB. BAM sort buffer: up to 20 GB. OS + fasterq-dump: ~5 GB. |
| EBS volume | 550 GB, GP3, 500 MiB/s throughput | Worst-case: 30 GB SRA → ~220 GB FASTQ pair + fasterq-dump temp. Peak ~400 GB. 550 GB gives safe margin. |
| EBS encryption | **AES-256 (AWS-managed CMK)** | Encrypts all scratch data at rest; negligible performance impact with AES-NI. |
| Worker count | 50 target (ASG min=0, max=100) | Balances parallelism vs. NFS load and Spot availability. |
| Public IP | **None** | Workers in private subnet; outbound via NAT Gateway. |
| IMDSv2 | **Required** (`http_tokens = "required"`, `http_put_response_hop_limit = 1`) | Prevents SSRF-based credential theft from the metadata endpoint. |

### 5.2 NFS Index Server

| Parameter | Value |
|---|---|
| Instance type | c6in.xlarge (4 vCPU, 8 GB RAM, 25 Gbps network) |
| Storage | 32 GB EBS GP3, encrypted with AWS-managed CMK |
| NFS export | Read-only (`ro` in `/etc/exports`), restricted to worker subnet CIDR |
| Network access | SG allows TCP/UDP 2049 from worker SG only |
| Public IP | None |

### 5.3 DESeq2 Normalization Node

| Parameter | Value |
|---|---|
| Instance type | r6i.xlarge (4 vCPU, 32 GB RAM), on-demand |
| Role | R/DESeq2 normalization per tissue |
| Execution | Single EC2 instance (or AWS Batch job per tissue) |
| EBS | Encrypted; holds downloaded count files temporarily |

---

## 6. Pipeline Orchestration

### 6.1 SRA ID Queue Population

A lightweight coordinator (t3.micro EC2 or Lambda) queries NCBI SRA metadata and populates the SQS queue before workers start:

```
for each tissue in tissues_list.txt:
    query NCBI Entrez/esearch for SRA IDs matching:
        - organism: Homo sapiens
        - platform: ILLUMINA
        - library layout: PAIRED
        - library strategy: RNA-Seq (exclude WGS, WXS, AMPLICON)
        - file size: 200 MB–30 GB
    select up to 400 SRA IDs per tissue
    push SRA IDs + tissue label as SQS messages
    record SRA ID → tissue mapping in DynamoDB (status=queued)
```

Each SQS message body:
```json
{
  "sra_id": "SRR13696760",
  "tissue": "liver tissues",
  "file_size_bytes": 2400000000
}
```

**Security**: The coordinator authenticates to NCBI only via its public API (E-utilities), which requires no credentials for read access. If an NCBI API key is used for higher rate limits, it is stored in **AWS Secrets Manager** and fetched at runtime — never embedded in scripts, AMIs, or message bodies.

### 6.2 Worker Lifecycle

Each EC2 worker runs a processing loop on startup (via user-data script):

```
1. Mount NFS share → /mnt/star-index/ (read-only)
2. Verify STAR index integrity (sha256sum -c SHA256SUMS)
3. Poll SQS queue for next SRA ID message
4. Validate SRA ID format (regex: ^[A-Z]{3}[0-9]{6,10}$) — reject invalid IDs to DLQ
5. Check DynamoDB: if SRA ID already processed successfully → delete message, continue
6. Update DynamoDB: status=processing, instance_id, start_time
7. Run Stage 1: prefetch + fasterq-dump (§7.1)
8. Run Stage 2: STAR alignment with early stopping (§7.2)
9. Parse mapping rate from Log.final.out; record in DynamoDB
10. If mapping rate ≥ 30%: upload ReadsPerGene.out.tab to S3 (SSE-KMS)
11. Upload Log.final.out + pipeline log to S3 (SSE-KMS)
12. Update DynamoDB: status=success or status=low_quality
13. Delete SQS message
14. Clean up local scratch: rm -rf /mnt/scratch/${SRA_ID}/
15. Go to step 3
```

Workers continue until the SQS queue is empty for 5 consecutive minutes, then terminate gracefully.

### 6.3 AutoScaling Policy

- **Scale-out**: Target 50 instances when `ApproximateNumberOfMessagesVisible` > 50; ASG capacity max=100.
- **Scale-in**: Terminate idle instances (no SQS message received for 5 minutes) after completing current job.
- **Spot interruption handling**: Poll EC2 metadata endpoint (`/latest/meta-data/spot/termination-time`) every 5 seconds. On 2-minute warning:
  1. Stop accepting new SQS messages
  2. If current job can complete within 90 seconds, let it finish
  3. Otherwise, mark DynamoDB `status=interrupted`; let SQS visibility timeout expire so another worker picks it up

### 6.4 DESeq2 Normalization Trigger

A CloudWatch Event Rule or Lambda monitors the DynamoDB GSI on `(tissue, status)`. When a tissue reaches ≥100 `status=success` records:

```
1. Download all ReadsPerGene.out.tab files for that tissue from S3
2. Run DESeq2 R script (§7.3)
3. Upload normalized_counts_{tissue}.tsv to S3 (SSE-KMS)
4. Record normalization status in DynamoDB
```

Normalization runs incrementally — it does not wait for all tissues to complete.

---

## 7. Detailed Stage Implementation

### 7.1 Stage 1: Download and Convert

```bash
#!/bin/bash
set -euo pipefail
SRA_ID="$1"  # validated against regex before reaching this point
SCRATCH="/mnt/scratch/${SRA_ID}"
mkdir -p "${SCRATCH}"

# Download compressed SRA file (NCBI S3 bucket, us-east-1)
prefetch --output-directory "${SCRATCH}" \
         --max-size 35g \
         --progress \
         "${SRA_ID}"

# Convert to paired FASTQ (multi-threaded)
fasterq-dump \
    --outdir "${SCRATCH}" \
    --temp "${SCRATCH}/tmp" \
    --threads 8 \
    --split-files \
    --skip-technical \
    "${SCRATCH}/${SRA_ID}/${SRA_ID}.sra"

# Remove .sra file immediately to free EBS space before alignment
rm -rf "${SCRATCH}/${SRA_ID}/"
```

**Key parameters**:
- `fasterq-dump --split-files`: produces `{SRA_ID}_1.fastq` and `{SRA_ID}_2.fastq` for paired-end reads.
- `--threads 8`: parallel I/O for conversion.
- `.sra` file deleted before alignment to stay within 550 GB EBS budget.
- `--max-size 35g`: rejects unexpectedly large files.

**Failure handling**: Non-zero exit from `prefetch` or `fasterq-dump` → mark DynamoDB `status=download_failed`, log to CloudWatch, leave SQS message to reappear for retry (max 3 attempts; then DLQ).

### 7.2 Stage 2: STAR Alignment with Early Stopping

```bash
#!/bin/bash
set -euo pipefail
SRA_ID="$1"
TISSUE="$2"
SCRATCH="/mnt/scratch/${SRA_ID}"
INDEX="/mnt/star-index"
OUT_DIR="${SCRATCH}/star_out"

mkdir -p "${OUT_DIR}"

STAR \
    --runThreadN 8 \
    --genomeDir "${INDEX}" \
    --readFilesIn "${SCRATCH}/${SRA_ID}_1.fastq" "${SCRATCH}/${SRA_ID}_2.fastq" \
    --outSAMtype BAM SortedByCoordinate \
    --outSAMattributes NH HI AS NM \
    --quantMode GeneCounts \
    --outFileNamePrefix "${OUT_DIR}/${SRA_ID}_" \
    --outTmpDir "${SCRATCH}/star_tmp" \
    --limitBAMsortRAM 20000000000 &

STAR_PID=$!

# Early stopping: monitor Log.progress.out
EARLY_STOP_TRIGGERED=false
while kill -0 "$STAR_PID" 2>/dev/null; do
    sleep 30
    if [ -f "${OUT_DIR}/${SRA_ID}_Log.progress.out" ]; then
        PCTS_DONE=$(tail -1 "${OUT_DIR}/${SRA_ID}_Log.progress.out" | \
                    awk '{print $1}' | tr -d '%' || echo "")
        MAP_RATE=$(tail -1 "${OUT_DIR}/${SRA_ID}_Log.progress.out" | \
                   awk '{print $NF}' | tr -d '%' || echo "")
        if [ -n "$PCTS_DONE" ] && [ -n "$MAP_RATE" ]; then
            if (( $(echo "$PCTS_DONE >= 10" | bc -l) )); then
                if (( $(echo "$MAP_RATE < 30" | bc -l) )); then
                    echo "Early stopping: ${SRA_ID} at ${MAP_RATE}% mapping rate"
                    kill "$STAR_PID" || true
                    EARLY_STOP_TRIGGERED=true
                    break
                fi
            fi
        fi
    fi
done

wait "$STAR_PID" || true
STAR_EXIT=$?

if [ "$EARLY_STOP_TRIGGERED" = "true" ]; then
    record_dynamo_status "$SRA_ID" "low_quality" "$MAP_RATE"
else
    FINAL_MAP=$(grep "Uniquely mapped reads %" "${OUT_DIR}/${SRA_ID}_Log.final.out" | \
                awk '{print $NF}' | tr -d '%')
    if (( $(echo "$FINAL_MAP >= 30" | bc -l) )); then
        aws s3 cp "${OUT_DIR}/${SRA_ID}_ReadsPerGene.out.tab" \
            "s3://atlas-results/counts/${TISSUE}/${SRA_ID}_counts.tab" \
            --sse aws:kms
        record_dynamo_status "$SRA_ID" "success" "$FINAL_MAP"
    else
        record_dynamo_status "$SRA_ID" "low_quality" "$FINAL_MAP"
    fi
    aws s3 cp "${OUT_DIR}/${SRA_ID}_Log.final.out" \
        "s3://atlas-logs/${SRA_ID}_Log.final.out" \
        --sse aws:kms
fi

# Mandatory cleanup — scrubs human genomic data from ephemeral EBS
rm -rf "${SCRATCH}/"
```

**Key STAR parameters**:
- `--quantMode GeneCounts`: produces `ReadsPerGene.out.tab` with strand-aware gene-level counts.
- `--limitBAMsortRAM 20000000000`: caps BAM sort RAM at 20 GB.
- `--outSAMtype BAM SortedByCoordinate`: BAM output (deleted after count extraction; not uploaded).
- `--sse aws:kms` on all S3 uploads: enforces server-side encryption at upload time.

### 7.3 Stage 3: DESeq2 Normalization

```r
library(DESeq2)

tissue <- Sys.getenv("TISSUE_NAME")
counts_dir <- Sys.getenv("COUNTS_DIR")

count_files <- list.files(counts_dir, pattern = "_counts.tab$", full.names = TRUE)
sample_ids <- sub("_counts.tab", "", basename(count_files))

read_star_counts <- function(f) {
    d <- read.table(f, header = FALSE, skip = 4, sep = "\t")
    setNames(d[, c(1, 2)], c("gene_id", "count"))
}

count_list <- lapply(count_files, read_star_counts)
names(count_list) <- sample_ids
count_matrix <- Reduce(function(a, b) merge(a, b, by = "gene_id", all = TRUE), count_list)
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

The normalized TSV is uploaded to `s3://atlas-results/normalized/{tissue}/normalized_counts.tsv` with `--sse aws:kms`.

---

## 8. STAR Genome Index: Build and Distribution

### 8.1 Index Generation (One-Time)

```bash
#!/bin/bash
# Run on r6i.8xlarge (256 GB RAM) for index generation
INDEX_DIR=/data/star-index-grch38-r111
REF_FASTA=/data/ref/Homo_sapiens.GRCh38.dna.toplevel.fa  # Ensembl Release 111
GTF=/data/ref/Homo_sapiens.GRCh38.111.gtf

# Download from Ensembl via HTTPS and verify checksums
wget https://ftp.ensembl.org/pub/release-111/fasta/homo_sapiens/dna/Homo_sapiens.GRCh38.dna.toplevel.fa.gz
wget https://ftp.ensembl.org/pub/release-111/fasta/homo_sapiens/dna/CHECKSUMS
# Verify against published Ensembl checksums
sha256sum -c CHECKSUMS

mkdir -p ${INDEX_DIR}

STAR \
    --runMode genomeGenerate \
    --runThreadN 16 \
    --genomeDir ${INDEX_DIR} \
    --genomeFastaFiles ${REF_FASTA} \
    --sjdbGTFfile ${GTF} \
    --limitGenomeGenerateRAM 168000000000

# Compute checksums for integrity verification during distribution
sha256sum ${INDEX_DIR}/* > ${INDEX_DIR}/SHA256SUMS

# Upload to S3 with SSE-KMS
aws s3 sync ${INDEX_DIR}/ s3://atlas-reference/star-index-grch38-r111/ \
    --sse aws:kms
```

**Output**: ~29.5 GB index directory.

**Integrity chain**: Ensembl FASTA → verified via published HTTPS checksums → STAR index built → SHA-256 checksums computed → stored in S3 with versioning → served via NFS → workers verify checksums after mount. Any tampering at any stage is detectable.

### 8.2 Index Distribution via NFS

**NFS server setup** (via Terraform user-data):
```bash
# On NFS server (c6in.xlarge, private subnet)
aws s3 sync s3://atlas-reference/star-index-grch38-r111/ /data/star-index/
cd /data/star-index && sha256sum -c SHA256SUMS

yum install -y nfs-utils
# Export read-only; restrict to worker subnet CIDR
echo "/data/star-index 10.0.1.0/24(ro,sync,no_subtree_check,no_root_squash)" \
    >> /etc/exports
exportfs -a
systemctl enable --now nfs-server
```

**Worker mount** (in user-data):
```bash
NFS_HOST=<nfs-server-private-ip>
mkdir -p /mnt/star-index
mount -t nfs -o ro,nosuid,nodev,noexec ${NFS_HOST}:/data/star-index /mnt/star-index
# Verify checksums after mount
cd /mnt/star-index && sha256sum -c SHA256SUMS || { echo "Index checksum failure"; exit 1; }
```

**NFS mount options**: `ro,nosuid,nodev,noexec` — prevents any execution of files from the NFS share and blocks device/setuid attacks via the mount point.

**Network**: Security group allows only TCP/UDP 2049 from worker security group. NFS server has no public IP.

**Startup cost**: ~8 minutes for 50 workers to concurrently load the 29.5 GB index into RAM via page cache.

---

## 9. Quality Filtering

### 9.1 Pre-alignment: Metadata-Based Filtering

Applied during SRA ID selection (coordinator stage):
- **File size**: 200 MB–30 GB compressed
- **Platform**: ILLUMINA only
- **Library layout**: PAIRED
- **Organism**: Homo sapiens (metadata may return false positives — downstream mapping rate filtering catches non-human samples)
- **Library strategy**: RNA-Seq; exclude WGS, WXS, AMPLICON

### 9.2 During Alignment: Early Stopping

- **Trigger**: After STAR processes ≥10% of total reads
- **Threshold**: Mapping rate <30% → terminate STAR immediately
- **Effect**: Saves ~20–25% of total STAR CPU time; most early-stopped samples are single-cell, misannotated non-human data, or heavily degraded libraries
- **Recording**: `status=low_quality` in DynamoDB; SQS message deleted (not retried — quality is a data property, not a transient error)

### 9.3 Post-alignment: Final Mapping Rate Check

If STAR completes normally, the final mapping rate from `Log.final.out` is checked against the 30% threshold. Samples below 30% are marked `low_quality`; their counts are not uploaded to S3.

### 9.4 Per-Tissue Target Management

- Goal: 100–200 high-quality samples per tissue
- Up to 400 SRA IDs queued per tissue to account for quality filtering losses
- Once 200 successful samples are reached for a tissue, workers skip remaining messages for that tissue (checked via DynamoDB GSI on `(tissue, status)`)
- This prevents unnecessary processing while ensuring sufficient sample depth

---

## 10. Error Handling

### 10.1 Download Failures

| Failure | Action |
|---|---|
| `prefetch` network timeout | Retry via SQS visibility timeout (up to 3 attempts); after 3 failures → DLQ + CloudWatch alarm |
| File not found (invalid SRA ID) | Mark `status=not_found` in DynamoDB; delete SQS message; no retry |
| Disk full during download | CloudWatch alarm on EBS space; worker self-terminates; SQS message reappears |
| `fasterq-dump` conversion error | Mark `status=conversion_error`; retry once; then DLQ |

### 10.2 Alignment Failures

| Failure | Action |
|---|---|
| STAR OOM (BAM sort RAM exceeded) | Mark `status=oom_error`; DLQ; consider reprocessing on r7a.4xlarge (128 GB) |
| STAR crash (non-zero exit) | Mark `status=alignment_error`; retry up to 2× before DLQ |
| Early stopping (<30% mapping) | Mark `status=low_quality`; delete SQS message; no retry |
| NFS mount failure (index unavailable) | Worker retries mount 3× with 30s backoff; if persistent, self-terminates with CloudWatch alarm |

### 10.3 Spot Instance Interruption

- **Detection**: Poll `/latest/meta-data/spot/termination-time` every 5 seconds (IMDSv2 session token required)
- **On 2-minute warning**:
  1. Stop accepting new SQS messages
  2. If current STAR job can complete within 90 seconds (based on progress), let it finish
  3. Otherwise, mark DynamoDB `status=interrupted`; let SQS visibility timeout expire
- **SQS visibility timeout**: 90 minutes (covers longest expected alignment for a 30 GB SRA file)
- **DynamoDB idempotency**: When a new worker picks up the re-appeared message, it checks DynamoDB and skips if already `status=success`

### 10.4 Dead-Letter Queue

SQS messages failing 3 processing attempts move to DLQ. CloudWatch alarm fires immediately when DLQ depth > 0. DLQ messages are inspected manually to distinguish between:
- Transient infrastructure issues (requeue)
- Data quality issues (discard)
- Tool bugs (investigate)

### 10.5 DESeq2 Failures

R script wrapped in `tryCatch`; failures logged to CloudWatch Logs. Root causes investigated before re-run (e.g., corrupt count file, insufficient samples). Tissue normalization can be re-triggered independently.

---

## 11. Data Flow and Storage Lifecycle

### 11.1 S3 Bucket Structure

```
s3://atlas-reference/               (private, versioned, SSE-KMS, object lock)
    genome/
        Homo_sapiens.GRCh38.dna.toplevel.fa
        Homo_sapiens.GRCh38.111.gtf
        SHA256SUMS
    star-index-grch38-r111/
        <index files>
        SHA256SUMS

s3://atlas-results/                 (private, versioned, SSE-KMS)
    counts/{tissue}/{sra_id}_counts.tab
    normalized/{tissue}/normalized_counts.tsv

s3://atlas-logs/                    (private, SSE-KMS, lifecycle: expire after 90 days)
    {sra_id}/
        {sra_id}_Log.final.out
        {sra_id}_pipeline.log
    pipeline_summary.tsv

s3://atlas-audit-logs/              (private, SSE-KMS, object lock, MFA delete)
    CloudTrail/
    VPCFlowLogs/
```

**Bucket policies**: All buckets enforce:
- `Block Public Access` enabled on all four settings (account-level and bucket-level)
- `aws:SecureTransport: true` condition (deny all HTTP; require HTTPS)
- Access restricted to specific IAM roles only
- No cross-account access grants

### 11.2 Temporary Storage Lifecycle (Per Worker, EBS)

```
Start of sample:
    /mnt/scratch/{sra_id}/
        {sra_id}.sra              (~2.5 GB avg, up to 30 GB)

After fasterq-dump:
    {sra_id}_1.fastq              (~7.5× SRA size avg)
    {sra_id}_2.fastq
    .sra file DELETED

During alignment:
    star_out/                     (BAM, ReadsPerGene.out.tab, logs)
    star_tmp/                     (STAR internal sort temp)

After alignment:
    ReadsPerGene.out.tab → uploaded to S3 (SSE-KMS) → deleted locally
    Log.final.out        → uploaded to S3 (SSE-KMS) → deleted locally
    BAM files            → deleted (not needed after count extraction)
    All remaining scratch → rm -rf /mnt/scratch/{sra_id}/

End of sample:
    EBS restored to clean state; ready for next sample
```

**Security**: FASTQ files contain human RNA sequences. They are ephemeral — never uploaded to S3, deleted immediately after alignment completes. EBS encryption ensures protection at rest. CloudWatch alarm fires if `/mnt/scratch` usage does not drop within the expected processing window (indicating a cleanup failure).

### 11.3 DynamoDB Schema

Table: `atlas-pipeline-state`

| Attribute | Type | Description |
|---|---|---|
| `sra_id` (PK) | String | SRA accession number |
| `tissue` | String | Tissue type label |
| `status` | String | `queued`, `processing`, `success`, `low_quality`, `download_failed`, `alignment_error`, `oom_error`, `interrupted`, `not_found` |
| `mapping_rate` | Number | Final or early-stopping mapping rate (%) |
| `instance_id` | String | EC2 instance that processed this sample |
| `start_time` | String | ISO 8601 timestamp |
| `end_time` | String | ISO 8601 timestamp |
| `star_runtime_sec` | Number | STAR wall-clock time |
| `file_size_bytes` | Number | SRA file size |
| `error_message` | String | Error details if failed |

**GSI**: On `(tissue, status)` for counting successful samples per tissue and checking tissue completion thresholds.

**Security**: Encrypted with AWS-managed KMS key. Point-in-time recovery (PITR) enabled. Access restricted to worker role (read/write own records) and admin role (full access).

---

## 12. IAM Roles and Least-Privilege Access

### 12.1 Worker IAM Role (`atlas-worker-role`)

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
    },
    {
      "Sid": "KMSDecryptForS3",
      "Effect": "Allow",
      "Action": ["kms:Decrypt", "kms:GenerateDataKey"],
      "Resource": "arn:aws:kms:us-east-1:ACCOUNT:key/ATLAS-KMS-KEY-ID"
    }
  ]
}
```

**Explicitly denied** (by absence of grant):
- `s3:DeleteObject` — workers cannot delete reference data or results
- `s3:GetObject` on `atlas-results` — workers cannot read other samples' output
- `iam:*` — no IAM manipulation
- `ec2:*` — workers cannot launch or manage instances
- `sqs:SendMessage` — workers cannot inject jobs into the queue
- `dynamodb:DeleteItem` — workers cannot erase state records

### 12.2 NFS Server IAM Role (`atlas-nfs-role`)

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

### 12.3 Coordinator Role (`atlas-coordinator-role`)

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
    },
    {
      "Sid": "SecretsManagerReadAPIKey",
      "Effect": "Allow",
      "Action": ["secretsmanager:GetSecretValue"],
      "Resource": "arn:aws:secretsmanager:us-east-1:ACCOUNT:secret:ncbi-api-key-*"
    }
  ]
}
```

### 12.4 Pipeline Administrator Role (`atlas-admin-role`)

- Full access to atlas S3 buckets, DynamoDB, SQS, CloudWatch
- `ec2:Describe*`, `autoscaling:*` for monitoring and scaling
- Accessed via AWS SSO / Identity Center with **MFA required**
- Session duration limited to 8 hours
- All API calls logged by CloudTrail

### 12.5 No Long-Lived Credentials

- Workers authenticate **exclusively** via EC2 instance profiles (short-lived STS credentials, auto-rotated)
- No `~/.aws/credentials` files on any instance
- No IAM access keys in scripts, AMIs, environment variables, or SQS messages
- NCBI API key (if used) in Secrets Manager only

---

## 13. Network Security

### 13.1 VPC Architecture

```
VPC: 10.0.0.0/16 (us-east-1)
    Private Subnet A: 10.0.1.0/24 (us-east-1a) — workers + NFS server
    Public Subnet: NAT Gateway only (outbound internet for NCBI metadata API)
    No public subnets for pipeline compute resources

VPC Endpoints (Gateway type — no data transfer cost):
    S3 endpoint: S3 traffic stays on AWS backbone
    DynamoDB endpoint: same

VPC Endpoints (Interface type):
    SQS endpoint: SQS API traffic stays within VPC
    CloudWatch Logs endpoint: log traffic stays within VPC
    Secrets Manager endpoint: secrets fetched within VPC
    STS endpoint: credential refresh stays within VPC
```

### 13.2 Security Groups

**Worker Security Group** (`sg-worker`):
- **Inbound**: None (workers only make outbound connections)
- **Outbound**: TCP 2049 to `sg-nfs`; HTTPS 443 to VPC endpoints; NAT Gateway for NCBI SRA downloads

**NFS Server Security Group** (`sg-nfs`):
- **Inbound**: TCP 2049 + UDP 2049 from `sg-worker` only
- **Outbound**: HTTPS 443 to S3 VPC endpoint (for initial index download)

**Coordinator Security Group** (`sg-coordinator`):
- **Inbound**: None
- **Outbound**: HTTPS 443 to VPC endpoints + NCBI API (via NAT)

### 13.3 Network Access Control Lists (NACLs)

Subnet-level NACLs as defense-in-depth:
- Block all inbound from 0.0.0.0/0 to private subnets
- Allow outbound to S3/DynamoDB/SQS prefix lists and NCBI IP ranges
- Deny all other outbound from worker subnet (except NFS traffic)

### 13.4 No SSH / Bastion Access

Workers have **no SSH port open** and no key pairs. For debugging:
- **AWS Systems Manager Session Manager** (SSM) is the only interactive access path
- SSM access requires IAM permission `ssm:StartSession` with MFA-enforced policy
- All SSM sessions logged to CloudWatch Logs and S3

---

## 14. Infrastructure as Code (Terraform)

All AWS resources defined in Terraform:

```hcl
# Key security settings enforced in the Launch Template:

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

  block_device_mappings {
    device_name = "/dev/xvdf"
    ebs {
      volume_size = 550
      volume_type = "gp3"
      throughput  = 500
      encrypted   = true  # AWS-managed KMS key
    }
  }
}
```

**Terraform state security**:
- Remote state stored in `atlas-terraform-state` S3 bucket with SSE-KMS, versioning, MFA delete
- DynamoDB locking table prevents concurrent applies
- Access restricted to CI/CD role and administrators
- `terraform plan` requires human review before `terraform apply`

**Custom AMI build** (EC2 Image Builder or Packer):
- Amazon Linux 2023 base (latest patches)
- STAR 2.7.10b — compiled from source, SHA-256 verified against GitHub release
- SRA Toolkit 3.x — official tarball, SHA-256 verified
- R 4.x + DESeq2 — from Bioconductor, pinned package versions
- NFS client (`nfs-utils`), AWS CLI v2
- Pipeline wrapper scripts
- CIS Amazon Linux 2023 Benchmark Level 1 hardening (unnecessary services disabled, SSH root login disabled, kernel parameters hardened)
- AMI not shared publicly; restricted to atlas AWS account

---

## 15. Monitoring and Observability

### 15.1 Custom CloudWatch Metrics

Workers emit via `aws cloudwatch put-metric-data`:

| Metric | Description |
|---|---|
| `SamplesProcessed` | Total successful alignments (per tissue) |
| `SamplesLowQuality` | Early-stopped or low mapping rate |
| `MappingRate` | Per-sample mapping rate (%) |
| `STARRuntimeSeconds` | Per-sample STAR wall time |
| `EBSUsedGB` | Current scratch disk usage per instance |
| `SpotInterruptions` | Spot termination warnings received |
| `DownloadFailures` | Download retry count |

### 15.2 CloudWatch Dashboard

Real-time view:
- SQS queue depth (messages visible + in-flight)
- Running worker instance count
- Successful samples per tissue (bar chart)
- Average mapping rate (rolling 1h)
- Spot interruption count
- EBS usage distribution
- DLQ depth

### 15.3 Operational Alarms

| Alarm | Threshold | Action |
|---|---|---|
| DLQ depth > 0 | Immediate | SNS notification to operator |
| Average mapping rate < 40% (1h rolling) | 2 consecutive periods | SNS — potential data quality issue |
| SQS queue empty but success count < 7000 | End of run | SNS — pipeline ended early |
| EBS available < 50 GB per instance | Immediate | Worker self-terminates |
| Scratch disk not cleared 120 min post-job | Per-instance | SNS — possible data leak or stuck job |
| AWS Budget alert | $200, $400, $600 | SNS notification |

### 15.4 Audit Logging

**CloudTrail** (enabled for all regions):
- Management events: IAM, EC2, SQS, DynamoDB API calls
- S3 data events: `s3:GetObject` and `s3:PutObject` on all atlas buckets
- Integrity validation enabled (SHA-256 digest chain)
- Logs stored in `atlas-audit-logs` S3 bucket with object lock (governance mode, 90-day retention) and MFA delete

**VPC Flow Logs**: Enabled on VPC; stored in CloudWatch Logs (30-day retention). Used to detect unexpected outbound connections from workers.

---

## 16. Cost Estimation

All costs for AWS us-east-1. Spot prices are approximate (March 2026).

### 16.1 Compute (EC2 Spot)

| Parameter | Value |
|---|---|
| Instance type | r7a.2xlarge |
| On-demand price | ~$0.61/h |
| Spot price (estimated) | ~$0.24–$0.30/h |
| Avg processing time per sample | ~9 min (including download, convert, align) |
| Total node-hours (7,250 files) | ~1,100 h |
| Compute cost at $0.27/h | **~$297** |

### 16.2 Storage

| Item | Calculation | Cost |
|---|---|---|
| EBS GP3 per instance (550 GB × 50 workers × ~22h) | $0.08/GB/month prorated | ~$66 |
| S3: gene count files (7,250 × ~2 MB) | $0.023/GB/month | <$1 |
| S3: logs and metadata | ~15 MB total | <$1 |
| S3: reference + index (30 GB) | Monthly storage | ~$1/month |
| **Storage total** | | **~$68** |

### 16.3 Data Transfer

| Item | Cost |
|---|---|
| SRA downloads (NCBI S3, same region, VPC endpoint) | $0 |
| NFS index transfer (intra-AZ) | ~$0 |
| S3 uploads via VPC endpoint | ~$1 |
| **Transfer total** | **~$1** |

### 16.4 Security-Related Costs

| Item | Cost |
|---|---|
| KMS key usage (~100k encrypt/decrypt requests) | ~$1 |
| CloudTrail (management + data events) | ~$5 |
| VPC interface endpoints (SQS, CloudWatch, Secrets Manager, STS × ~22h) | ~$4 |
| VPC Flow Logs storage | ~$2 |
| **Security overhead total** | **~$12** |

### 16.5 Other Services

| Service | Cost |
|---|---|
| NFS server (c6in.xlarge, ~24h) | ~$6 |
| DynamoDB on-demand (~7,250 writes + reads) | ~$1 |
| SQS (~7,250 messages) | <$1 |
| NAT Gateway (data processing for NCBI metadata) | ~$2 |
| DESeq2 normalization (r6i.xlarge, 20 tissues × ~10 min) | ~$1 |
| **Other total** | **~$11** |

### 16.6 Total Cost Summary

| Category | Cost |
|---|---|
| Compute (EC2 Spot) | ~$297 |
| Storage (EBS + S3) | ~$68 |
| Data transfer | ~$1 |
| Security overhead | ~$12 |
| Other services | ~$11 |
| **Grand total** | **~$389–$500** |
| **Cost per sample** | **~$0.054–$0.069** |

Security controls add ~$12 (~3%) to the total — negligible relative to the risk mitigation value.

---

## 17. Testing Approach

### 17.1 Unit Tests (Local / CI)

- Shell scripts linted with `shellcheck`; validated for proper quoting and `set -euo pipefail`
- SRA ID validation regex tested with edge cases (valid IDs, injection attempts, empty strings)
- R normalization script tested with synthetic 3-sample count matrices
- DynamoDB state transitions tested with DynamoDB Local
- SQS message flow tested with LocalStack
- IAM policy documents validated with `aws iam simulate-principal-policy` (dry-run)

### 17.2 Security-Specific Tests

Before any real AWS deployment:

1. **IAM privilege escalation check**: Run `aws iam simulate-principal-policy` for the worker role — confirm it cannot call `iam:CreateRole`, `iam:AttachRolePolicy`, `ec2:RunInstances`, `s3:DeleteObject`, `sqs:SendMessage`
2. **S3 public access check**: `aws s3api get-bucket-policy-status` returns `"IsPublic": false` for all buckets
3. **IMDSv2 enforcement test**: From a test instance, confirm `curl http://169.254.169.254/latest/meta-data/` without session token returns HTTP 401
4. **NFS access boundary test**: Confirm a host outside `sg-worker` cannot connect to port 2049
5. **SQS injection test**: Attempt to send a message with `sra_id: "; rm -rf / #"` and verify the worker rejects it without executing
6. **CloudTrail integrity check**: Verify SHA-256 digest chain is unbroken
7. **VPC endpoint policy test**: Confirm workers cannot access S3 buckets outside the atlas account

### 17.3 Small-Scale Smoke Test (5 Files)

Validate the full pipeline end-to-end with 5 SRA IDs covering the file size range (200 MB, 1 GB, 5 GB, 15 GB, 29 GB):

```bash
./scripts/populate-queue.sh --tissue "liver tissues" --limit 5 --test-mode
terraform apply -var="worker_count=2" -var="max_workers=2"
```

**Validate**:
- [ ] All 5 SRA files downloaded and converted to FASTQ
- [ ] STAR alignment completes (or early-stops where appropriate)
- [ ] `ReadsPerGene.out.tab` uploaded to S3 with SSE-KMS for samples with mapping rate ≥ 30%
- [ ] DynamoDB records correct status for each SRA ID
- [ ] Low-quality sample (if any) correctly marked and counts not uploaded
- [ ] DESeq2 normalization runs on available successful samples
- [ ] CloudWatch receives custom metrics and pipeline logs
- [ ] Full EBS cleanup after each sample (no FASTQ remnants)
- [ ] CloudTrail shows expected API calls, no unexpected IAM or EC2 actions
- [ ] VPC Flow Logs show no unexpected outbound connections
- [ ] Estimated cost for 5 files: < $3

### 17.4 Medium-Scale Validation (100 Files, 2 Tissues)

Run 100 files across liver and kidney with 10 workers:
- Validate mapping rate distribution matches expected patterns
- Confirm early stopping triggers on ≥1 low-quality sample
- Test Spot interruption recovery (manually terminate 1 worker mid-alignment)
- Verify DLQ remains empty under normal conditions
- Confirm DESeq2 outputs per-tissue normalized matrix
- **Security**: Verify no sample's FASTQ persists on any worker's EBS after job completion
- Validate cost extrapolation: ~$5–7 expected

### 17.5 Pre-Production Canary (500 Files, 10 Tissues)

50 files per tissue, 20 workers:
- Per-tissue DynamoDB count tracking and tissue completion threshold
- AutoScaling policy correctness (scale-out and scale-in)
- CloudWatch dashboard readability
- End-to-end S3 structure, encryption, and bucket policies
- Total cost extrapolation to full run
- **Security**: `aws cloudtrail lookup-events` confirms no unexpected privilege use

### 17.6 Full Production Run

```bash
./scripts/populate-queue.sh --tissues-file tissues_list.txt --limit 400-per-tissue
terraform apply -var="worker_count=50" -var="max_workers=100"
```

Expected wall-clock time: ~22–24 hours. Expected cost: ~$390–$500.

---

## 18. Security Analysis: Threat Model and Attack Surfaces

This section systematically reviews confidentiality, integrity, authentication, and accountability concerns.

### 18.1 Threat Model

**Assets to protect**:
1. **Atlas integrity** — the normalized gene expression matrices must be derived from authentic, unmodified SRA data
2. **Cloud resources** — EC2, S3, DynamoDB must not be misused for unauthorized purposes
3. **Intermediate data** — human RNA sequences (FASTQ) must not be exfiltrated or persisted unnecessarily

**Threat actors**:
- **External attacker**: Phishing, supply chain compromise, public exploit targeting exposed services
- **Compromised worker instance**: Lateral movement, credential abuse, data exfiltration
- **Insider threat**: Privilege escalation, data tampering, unauthorized data access
- **Accidental misconfiguration**: Public S3 bucket, overly permissive IAM role, unencrypted storage

### 18.2 Attack Surface: EC2 Instance Metadata Service (IMDS)

**Risk**: IMDSv1 allows any process (or SSRF exploit) to fetch IAM credentials from `http://169.254.169.254/`.

**Attack scenario**: A vulnerability in fasterq-dump or STAR triggered by a crafted SRA file could allow arbitrary code execution → IMDS credential theft → unauthorized S3/SQS/DynamoDB access.

**Mitigations**:
- **IMDSv2 required** (`http_tokens = "required"`, `hop_limit = 1`): Requires PUT request for session token; blocks simple SSRF
- **Least-privilege IAM**: Even stolen credentials only allow writing to specific S3 prefixes, updating own DynamoDB records, and consuming SQS messages
- **No `s3:DeleteObject`**: Prevents data destruction even with credential theft

### 18.3 Attack Surface: Malicious Input Data

**Risk**: SRA/FASTQ files are processed by fasterq-dump and STAR — complex parsers that could have buffer overflows, path traversals, or resource exhaustion vulnerabilities.

**Mitigations**:
- **SRA ID sanitization**: Validated against `^[A-Z]{3}[0-9]{6,10}$` before any shell use; shell-quoted
- **Sandboxed scratch directory**: All files in `/mnt/scratch/${SRA_ID}/`; no path traversal possible with sanitized ID
- **`--max-size 35g`** on prefetch: Bounds download size
- **EBS size limit (550 GB)**: Caps runaway expansion; CloudWatch alarm at <50 GB remaining
- **Tool version pinning**: SHA-256-verified binaries in AMI; no runtime downloads
- **Network egress restriction**: Workers cannot reach arbitrary internet hosts; VPC endpoints for AWS services; NAT Gateway for NCBI only

**Residual risk**: Zero-day in STAR/fasterq-dump. Mitigated by network isolation limiting blast radius.

### 18.4 Attack Surface: SQS Message Injection

**Risk**: Injected SRA IDs could contain shell metacharacters (e.g., `"; rm -rf / #"`).

**Mitigations**:
- **IAM**: Only coordinator role has `sqs:SendMessage`; workers can only receive/delete
- **Input validation**: SRA ID regex check before use
- **Shell quoting**: `"${SRA_ID}"` everywhere in scripts; `set -euo pipefail` enforced
- **SQS encryption**: SSE-KMS prevents message tampering in transit within AWS

### 18.5 Attack Surface: NFS Server

**Risk**: Index tampering could silently corrupt all alignment results. NFS misconfiguration could expose the server.

**Mitigations**:
- **Network**: SG allows only TCP/UDP 2049 from `sg-worker`; no public IP
- **Read-only export**: `/etc/exports` uses `ro`; workers mount with `ro,nosuid,nodev,noexec`
- **Checksum verification**: Workers verify `SHA256SUMS` after mount; abort on mismatch
- **S3 ground truth**: Canonical index in versioned S3 with object lock; NFS server rebuildable from S3 in ~15 min

### 18.6 Attack Surface: S3 Buckets

**Risk**: Public exposure, unauthorized read/write, data tampering.

**Mitigations**:
- **Block Public Access**: All four settings on all buckets (account-level and bucket-level)
- **Bucket policy**: `aws:SecureTransport: true` (deny HTTP)
- **SSE-KMS**: All objects encrypted at rest
- **Versioning + Object Lock**: On reference and results buckets; prevents deletion
- **Least-privilege**: Workers write only to `counts/*` and `atlas-logs/*`; cannot read other results or delete objects
- **No cross-account access**: No external account principals in bucket policies

### 18.7 Attack Surface: DynamoDB State Poisoning

**Risk**: Compromised worker marks all samples `success` (empty atlas) or `low_quality` (denial of service).

**Mitigations**:
- **Condition expressions**: Workers can only update records where `instance_id` matches their own
- **Monitoring**: CloudWatch alarm if success rate per tissue drops below 10%
- **PITR**: Table restorable to any point in last 35 days
- **Write-only for workers**: Workers use PutItem/UpdateItem; no DeleteItem permission

### 18.8 Attack Surface: Terraform State

**Risk**: State file exposes full infrastructure topology (ARNs, IPs, resource IDs).

**Mitigations**:
- Remote state in encrypted S3 with versioning and MFA delete
- DynamoDB locking prevents concurrent applies
- Access restricted to CI/CD role and administrators
- `terraform plan` reviewed before apply

### 18.9 Attack Surface: Supply Chain (AMI Build)

**Risk**: Compromised tool binary (STAR, SRA Toolkit, R packages) could backdoor the pipeline.

**Mitigations**:
- **SHA-256 verification**: All tool tarballs verified against published checksums from official sources
- **Pinned versions**: No `latest` or floating references
- **AMI not shared publicly**: Restricted to atlas AWS account
- **Regular rebuilds**: AMI rebuilt for OS security patches

### 18.10 Data Confidentiality Assessment

| Data Type | Classification | Protection |
|---|---|---|
| SRA files (input) | Public | No confidentiality obligation |
| FASTQ (intermediate) | Ephemeral, human-origin | Encrypted EBS, mandatory deletion, no egress path |
| Gene counts (per-sample) | Low sensitivity | SSE-KMS in S3, access-restricted |
| Normalized matrices (output) | Low sensitivity, tissue-level aggregate | SSE-KMS in S3; appropriate for public release |
| Pipeline logs | Operational | SSE-KMS, 90-day retention |
| CloudTrail / audit logs | Sensitive (security) | Object lock, MFA delete, restricted access |

**Regulatory**: No HIPAA, GDPR, or GxP obligations. SRA data is publicly released with donor consent. No PII in the pipeline.

### 18.11 Accountability: Audit Trail Coverage

| Action | Logged By | Retention |
|---|---|---|
| S3 object access | CloudTrail data events | 90 days (object lock) |
| IAM role assumption | CloudTrail management events | 90 days |
| EC2 instance lifecycle | CloudTrail management events | 90 days |
| SQS operations | CloudTrail management events | 90 days |
| Per-sample pipeline events | CloudWatch Logs | 30 days |
| Network flows | VPC Flow Logs | 30 days |
| Interactive access (SSM) | SSM Session History | 90 days |

**Gap addressed**: Without S3 data event logging, individual object access is invisible. This is closed by enabling data events on all atlas buckets.

### 18.12 Residual Risks

| Risk | Severity | Mitigation Gap | Accepted? |
|---|---|---|---|
| Zero-day in STAR/fasterq-dump | Medium | No seccomp/AppArmor sandboxing | Yes — network isolation limits blast radius |
| Spot interruption leaves partial scratch | Low | EBS encryption + instance termination | Yes |
| NFS server SPOF | Low (availability) | Rebuildable from S3 in ~15 min | Yes — batch pipeline, not latency-sensitive |
| SQS Standard Queue duplicate delivery | Low | DynamoDB idempotency check | Yes |
| Terraform state exposure via admin laptop | Medium | Encrypted S3 + MFA | Accepted |
| CloudWatch Logs `Resource: "*"` in worker IAM | Low | Workers could write to arbitrary log groups | Accepted — scope to specific log group names in production if needed |

---

## 19. Pre-Run Checklist

- [ ] STAR index built and uploaded to `s3://atlas-reference/star-index-grch38-r111/` with SHA-256 checksums
- [ ] Reference FASTA and GTF downloaded from Ensembl HTTPS, checksum-verified, stored in S3
- [ ] NFS server provisioned; index synced and checksums verified
- [ ] Worker AMI baked with pinned, SHA-256-verified tool versions; CIS hardening applied
- [ ] IMDSv2 enforced in Launch Template (`http_tokens = "required"`)
- [ ] All EBS volumes configured with `encrypted = true`
- [ ] All S3 buckets have Block Public Access on all 4 settings (verified)
- [ ] KMS keys created and applied to S3, DynamoDB, SQS, EBS
- [ ] VPC endpoints in place for S3, DynamoDB, SQS, CloudWatch Logs, Secrets Manager, STS
- [ ] CloudTrail enabled with integrity validation and S3 data event logging
- [ ] VPC Flow Logs enabled
- [ ] IAM roles validated via `simulate-principal-policy` (workers cannot escalate)
- [ ] Security groups reviewed (no 0.0.0.0/0 inbound rules)
- [ ] Terraform plan reviewed and applied to staging first
- [ ] SQS visibility timeout = 90 minutes; DLQ with maxReceiveCount = 3
- [ ] Smoke test passed (§17.3)
- [ ] AWS Budget alerts set at $200, $400, $600

---

## 20. Output Artifacts

Upon completion:

```
s3://atlas-results/
    counts/{tissue}/{sra_id}_counts.tab        # ~7,250 per-sample count files (SSE-KMS)
    normalized/{tissue}/normalized_counts.tsv   # 20 tissue-level normalized matrices (SSE-KMS)

s3://atlas-logs/
    {sra_id}/{sra_id}_Log.final.out            # STAR alignment metrics
    {sra_id}/{sra_id}_pipeline.log             # Per-sample processing log
    pipeline_summary.tsv                        # Aggregated per-sample summary

s3://atlas-audit-logs/
    CloudTrail/                                # Full API audit trail (object locked)
    VPCFlowLogs/                               # Network flow records
```

**`pipeline_summary.tsv` columns**:
`sra_id | tissue | status | mapping_rate | star_runtime_sec | file_size_bytes | instance_id | start_time | end_time`

This summary provides full provenance for the atlas, enabling downstream filtering and satisfying data governance requirements for reproducibility.

---

## 21. Summary of Key Design Decisions

| Decision | Choice | Rationale |
|---|---|---|
| Compute | EC2 Spot r7a.2xlarge | 8 physical cores / 64 GB RAM — optimal for STAR; 50–60% Spot savings |
| Orchestration | SQS + AutoScaling + DynamoDB | Simple queue-based dispatch; idempotent retry; handles Spot interruptions |
| Index distribution | NFS (c6in.xlarge, read-only, checksum-verified) | ~$6 total; 29.5 GB index loaded by 50 workers in ~8 min |
| Genome release | Ensembl GRCh38 Release 111 | ~29.5 GB index (smaller than older releases); well-annotated |
| STAR threads | 8 | Matches physical core count; diminishing returns beyond 8 |
| Early stopping | 30% mapping rate after 10% reads | Saves ~20–25% STAR compute; rejects non-human/degraded data |
| Quality threshold | Mapping rate ≥ 30% | Filters low-quality samples before they enter the atlas |
| State tracking | DynamoDB | Idempotent re-processing; Spot recovery; PITR for rollback |
| Storage | EBS GP3 550 GB (encrypted) + S3 (SSE-KMS) | GP3 at 500 MiB/s avoids I/O bottlenecks; encryption everywhere |
| Normalization | DESeq2 size factor method | Standard for bulk RNA-seq; per-tissue normalization |
| Infrastructure | Terraform | Reproducible; full teardown after run; reviewable plan |
| Credentials | IMDSv2 + instance profiles only | No long-lived credentials anywhere |
| Network | Private subnets + VPC endpoints | Workers never on public internet; AWS traffic on backbone |
| Audit | CloudTrail (mgmt + data events) + VPC Flow Logs | Full accountability for all data and API access |
| Access control | Least-privilege IAM per component | Workers cannot escalate, launch instances, or delete data |
| Input sanitization | Regex validation + shell quoting | Prevents injection via SQS messages or malformed SRA IDs |
