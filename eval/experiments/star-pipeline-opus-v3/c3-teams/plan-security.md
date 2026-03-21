# Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas — Implementation Plan (Security-Focused)

---

## 1. Architecture Overview

The pipeline migrates a SLURM-based HPC workflow to AWS, processing ~7,250 RNA-seq samples across 20 human tissue types through three stages: (1) SRA download and FASTQ conversion, (2) STAR alignment with gene counting, and (3) DESeq2 normalization. The architecture uses AWS Batch for compute orchestration, S3 for storage, and Step Functions for workflow coordination.

### High-Level Architecture

```
┌─────────────────────────────────────────────────────────────────────┐
│                        AWS Step Functions                           │
│              (per-tissue-type state machine)                        │
│                                                                     │
│  ┌──────────┐     ┌──────────────┐     ┌─────────────────────┐     │
│  │ Stage 1:  │────▶│  Stage 2:     │────▶│  Stage 3:           │     │
│  │ Download  │     │  Alignment   │     │  Normalization      │     │
│  │ + Convert │     │  (STAR)      │     │  (DESeq2)           │     │
│  │ [Batch]   │     │  [Batch]     │     │  [Batch]            │     │
│  └──────────┘     └──────────────┘     └─────────────────────┘     │
│       │                  │                        │                  │
│       ▼                  ▼                        ▼                  │
│  ┌──────────────────────────────────────────────────────────┐      │
│  │                    Amazon S3                              │      │
│  │  s3://atlas-pipeline-{account-id}/                        │      │
│  │    fastq/ | star_out/ | normalized/ | logs/ | index/      │      │
│  └──────────────────────────────────────────────────────────┘      │
└─────────────────────────────────────────────────────────────────────┘
```

### AWS Services Used

| Service | Role |
|---|---|
| **AWS Batch** | Managed job scheduling on EC2 (Fargate for Stage 1, EC2 for Stage 2) |
| **AWS Step Functions** | Workflow orchestration, state management, retries |
| **Amazon S3** | Persistent storage for all input/output/intermediate data |
| **Amazon ECR** | Private container registry for pipeline Docker images |
| **AWS CloudWatch** | Logging, metrics, alerting |
| **AWS IAM** | Fine-grained access control |
| **AWS Secrets Manager** | (If needed) NCBI API key storage |
| **Amazon DynamoDB** | Sample tracking and status database |

---

## 2. Pipeline Orchestration

### 2.1 Workflow Engine: AWS Step Functions

Each tissue type is processed as an independent Step Functions state machine, enabling parallelism across tissues while maintaining sequential dependencies within each sample.

**State Machine per Tissue:**

```
StartExecution
  │
  ├─▶ PrepareManifest (Lambda)
  │     - Query SRA for up to 400 sample accessions for this tissue
  │     - Write manifest to S3 and DynamoDB
  │
  ├─▶ Map State: ProcessSamples (max concurrency = 50)
  │     │
  │     ├─▶ Stage1_Download (AWS Batch job)
  │     │     - prefetch + fasterq-dump
  │     │     - Upload FASTQ to S3
  │     │     - Record status in DynamoDB
  │     │
  │     ├─▶ Stage2_Alignment (AWS Batch job)
  │     │     - STAR alignment with --quantMode GeneCounts
  │     │     - Upload ReadsPerGene.out.tab to S3
  │     │     - Parse mapping rate from Log.final.out
  │     │     - Record metrics in DynamoDB
  │     │
  │     └─▶ QualityGate (Lambda)
  │           - Check uniquely mapped reads rate >= 60%
  │           - Mark sample as PASS or FAIL in DynamoDB
  │
  ├─▶ FilterSamples (Lambda)
  │     - Select top 100–200 PASS samples per tissue
  │     - Write final sample list
  │
  └─▶ Stage3_Normalization (AWS Batch job)
        - DESeq2 on all passing samples for this tissue
        - Write normalized TSV to S3
```

### 2.2 Per-Sample Parallelism

- Step Functions Map state processes up to 50 samples concurrently per tissue type
- AWS Batch manages the actual EC2/Fargate fleet capacity
- With 20 tissues, up to 1,000 samples can be in flight simultaneously (bounded by Batch compute environment limits)
- DynamoDB tracks sample state: `QUEUED → DOWNLOADING → ALIGNING → PASSED/FAILED → NORMALIZED`

### 2.3 Job Dependencies

- Stage 2 for sample X starts only after Stage 1 for sample X succeeds (enforced by Step Functions sequential steps within the Map iteration)
- Stage 3 starts only after all Stage 1+2 jobs for that tissue complete and quality filtering is done (enforced by Step Functions flow)
- STAR genome index must be built once before any Stage 2 job runs (a separate one-time Batch job)

---

## 3. Resource Management

### 3.1 Container Definitions (ECR)

**Image 1: sra-tools** (Stage 1)
```dockerfile
FROM ubuntu:22.04
RUN apt-get update && apt-get install -y wget pigz && \
    wget https://ftp-trace.ncbi.nlm.nih.gov/sra/sdk/3.0.7/sratoolkit.3.0.7-ubuntu64.tar.gz && \
    tar xzf sratoolkit.3.0.7-ubuntu64.tar.gz && \
    cp sratoolkit.3.0.7-ubuntu64/bin/* /usr/local/bin/
# Configure SRA toolkit for cloud access
RUN mkdir -p /root/.ncbi && \
    printf '/LIBS/GUID = "%s"\n/libs/cloud/report_instance_identity = "true"\n/libs/cloud/accept_aws_charges = "true"\n' \
    "$(cat /proc/sys/kernel/random/uuid)" > /root/.ncbi/user-settings.mkfg
COPY download_and_convert.sh /opt/
ENTRYPOINT ["/opt/download_and_convert.sh"]
```

**Image 2: star-aligner** (Stage 2)
```dockerfile
FROM ubuntu:22.04
RUN apt-get update && apt-get install -y wget build-essential && \
    wget https://github.com/alexdobin/STAR/archive/2.7.11b.tar.gz && \
    tar xzf 2.7.11b.tar.gz && \
    cd STAR-2.7.11b/source && make STAR && \
    cp STAR /usr/local/bin/ && \
    apt-get install -y awscli
COPY align.sh /opt/
ENTRYPOINT ["/opt/align.sh"]
```

**Image 3: deseq2** (Stage 3)
```dockerfile
FROM rocker/r-ver:4.3.2
RUN R -e 'BiocManager::install(c("DESeq2"), ask=FALSE)'
RUN apt-get update && apt-get install -y awscli
COPY normalize.R /opt/
ENTRYPOINT ["Rscript", "/opt/normalize.R"]
```

### 3.2 Instance Sizing

| Stage | Compute Type | Instance | vCPUs | Memory | Local Storage | Rationale |
|---|---|---|---|---|---|---|
| **Index Build** | EC2 (one-time) | r6i.4xlarge | 16 | 128 GB | 500 GB EBS gp3 | STAR genome generate needs ~100 GB RAM |
| **Stage 1: Download** | Fargate | — | 4 | 16 GB | 200 GB ephemeral | I/O bound; fasterq-dump needs temp space |
| **Stage 2: Alignment** | EC2 (Batch) | r6i.4xlarge | 16 | 128 GB | 500 GB NVMe/EBS | STAR loads 32 GB genome index into RAM; alignment is memory + CPU intensive |
| **Stage 3: Normalization** | Fargate | — | 4 | 30 GB | 20 GB ephemeral | DESeq2 needs moderate RAM for 100–200 sample matrices |

**Key insight from HPC scripts:** The original SLURM scripts allocate 180 GB RAM and 12 threads for STAR alignment. The 180 GB is generous — STAR with `--genomeLoad NoSharedMemory` for GRCh38 toplevel uses ~32 GB for the index plus working memory. An r6i.4xlarge (128 GB) is sufficient. Using `--genomeLoad LoadAndKeep` with shared memory across multiple STAR processes on the same node could reduce per-job memory but adds complexity.

### 3.3 Batch Compute Environments

```yaml
# Stage 2 Compute Environment (memory-intensive)
AlignmentComputeEnv:
  Type: MANAGED
  ComputeResources:
    Type: EC2
    AllocationStrategy: BEST_FIT_PROGRESSIVE
    InstanceTypes: [r6i.4xlarge, r6i.2xlarge, r5.4xlarge]
    MinvCpus: 0
    MaxvCpus: 512  # Up to 32 r6i.4xlarge instances
    Ec2Configuration:
      - ImageType: ECS_AL2
    LaunchTemplate:
      # Attach 500 GB gp3 EBS for scratch
    Subnets: [private-subnet-1a, private-subnet-1b]
    SecurityGroupIds: [sg-batch-workers]
    InstanceRole: ecsInstanceRole
```

### 3.4 Storage Provisioning

| Storage | Type | Size | Purpose | Lifecycle |
|---|---|---|---|---|
| `s3://atlas-pipeline/index/` | S3 Standard | ~30 GB | STAR genome index (shared) | Retain |
| `s3://atlas-pipeline/fastq/` | S3 Standard | ~50 TB peak | FASTQ intermediates | Delete after alignment |
| `s3://atlas-pipeline/star_out/` | S3 Standard | ~500 GB | ReadsPerGene counts + logs | Retain passing, delete failing |
| `s3://atlas-pipeline/normalized/` | S3 Standard | ~2 GB | Final TSV matrices | Retain (long-term) |
| `s3://atlas-pipeline/logs/` | S3 Standard-IA | ~5 GB | Processing logs | Retain 1 year |
| Local scratch (per worker) | EBS gp3 / Fargate ephemeral | 200–500 GB | Temporary working space | Deleted with instance |

---

## 4. Detailed Stage Implementation

### 4.1 Stage 0: STAR Genome Index Build (One-Time)

```bash
#!/bin/bash
# star_index_build.sh — runs once before pipeline starts
set -euo pipefail

aws s3 cp s3://atlas-pipeline/reference/Homo_sapiens.GRCh38.dna.toplevel.fa /scratch/ref/
aws s3 cp s3://atlas-pipeline/reference/Homo_sapiens.GRCh38.110.gtf /scratch/ref/

mkdir -p /scratch/star_index

STAR --runMode genomeGenerate \
     --runThreadN 16 \
     --genomeDir /scratch/star_index \
     --genomeFastaFiles /scratch/ref/Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile /scratch/ref/Homo_sapiens.GRCh38.110.gtf \
     --limitGenomeGenerateRAM 120000000000

# Upload index to S3
aws s3 sync /scratch/star_index/ s3://atlas-pipeline/index/star_grch38/
```

**Runtime:** ~1–2 hours on r6i.4xlarge.

### 4.2 Stage 1: Download and Convert

```bash
#!/bin/bash
# download_and_convert.sh
set -euo pipefail

SRR_ID=$1
SCRATCH="/scratch/${SRR_ID}"
mkdir -p "$SCRATCH"
cd "$SCRATCH"

echo "[$(date)] Starting download for $SRR_ID"

# prefetch downloads the compressed SRA file
prefetch "$SRR_ID" --max-size 35G --output-directory "$SCRATCH" \
  2>&1 | tee prefetch.log

# fasterq-dump converts SRA to paired FASTQ (uses temp disk)
fasterq-dump "$SCRATCH/$SRR_ID/$SRR_ID.sra" \
  --split-3 \
  --threads 4 \
  --temp "$SCRATCH/tmp" \
  --outdir "$SCRATCH/fastq" \
  2>&1 | tee fasterq.log

# Compress FASTQ files
pigz -p 4 "$SCRATCH/fastq/${SRR_ID}_1.fastq"
pigz -p 4 "$SCRATCH/fastq/${SRR_ID}_2.fastq"

# Upload to S3
aws s3 cp "$SCRATCH/fastq/${SRR_ID}_1.fastq.gz" "s3://atlas-pipeline/fastq/${SRR_ID}/"
aws s3 cp "$SCRATCH/fastq/${SRR_ID}_2.fastq.gz" "s3://atlas-pipeline/fastq/${SRR_ID}/"
aws s3 cp prefetch.log "s3://atlas-pipeline/logs/${SRR_ID}/prefetch.log"
aws s3 cp fasterq.log "s3://atlas-pipeline/logs/${SRR_ID}/fasterq.log"

# Clean up local scratch
rm -rf "$SCRATCH"

echo "[$(date)] Download complete for $SRR_ID"
```

**Note:** The original HPC script uses `fastq-dump --split-files`. We upgrade to `fasterq-dump --split-3` which is significantly faster (multi-threaded) and correctly handles unpaired reads by placing them in a separate file.

### 4.3 Stage 2: Alignment

```bash
#!/bin/bash
# align.sh
set -euo pipefail

SRR_ID=$1
SCRATCH="/scratch/${SRR_ID}"
INDEX_DIR="/scratch/star_index"
mkdir -p "$SCRATCH" "$INDEX_DIR"

# Download STAR index from S3 (if not already cached via EBS AMI)
if [ ! -f "$INDEX_DIR/SA" ]; then
  echo "[$(date)] Downloading STAR index..."
  aws s3 sync s3://atlas-pipeline/index/star_grch38/ "$INDEX_DIR/"
fi

# Download FASTQ files
aws s3 cp "s3://atlas-pipeline/fastq/${SRR_ID}/${SRR_ID}_1.fastq.gz" "$SCRATCH/"
aws s3 cp "s3://atlas-pipeline/fastq/${SRR_ID}/${SRR_ID}_2.fastq.gz" "$SCRATCH/"

echo "[$(date)] Starting STAR alignment for $SRR_ID"

STAR --runMode alignReads \
     --runThreadN 12 \
     --genomeDir "$INDEX_DIR" \
     --readFilesIn "$SCRATCH/${SRR_ID}_1.fastq.gz" "$SCRATCH/${SRR_ID}_2.fastq.gz" \
     --readFilesCommand zcat \
     --outSAMtype BAM SortedByCoordinate \
     --quantMode GeneCounts \
     --outFileNamePrefix "$SCRATCH/STAR_${SRR_ID}_" \
     --outTmpDir "$SCRATCH/STARtmp" \
     --limitBAMsortRAM 30000000000

# Upload gene counts and alignment log
aws s3 cp "$SCRATCH/STAR_${SRR_ID}_ReadsPerGene.out.tab" \
          "s3://atlas-pipeline/star_out/${SRR_ID}/ReadsPerGene.out.tab"
aws s3 cp "$SCRATCH/STAR_${SRR_ID}_Log.final.out" \
          "s3://atlas-pipeline/logs/${SRR_ID}/STAR_Log.final.out"

# Parse mapping rate for quality gate
UNIQUE_RATE=$(grep "Uniquely mapped reads %" "$SCRATCH/STAR_${SRR_ID}_Log.final.out" | awk '{print $NF}' | tr -d '%')
echo "{\"srr_id\": \"$SRR_ID\", \"unique_mapped_pct\": $UNIQUE_RATE}" > "$SCRATCH/metrics.json"
aws s3 cp "$SCRATCH/metrics.json" "s3://atlas-pipeline/logs/${SRR_ID}/metrics.json"

# We do NOT upload the BAM to save storage (gene counts are sufficient)
rm -rf "$SCRATCH"

echo "[$(date)] Alignment complete for $SRR_ID — Uniquely mapped: ${UNIQUE_RATE}%"
```

**Key differences from HPC script:**
- Added `--quantMode GeneCounts` (the original uses `--soloType CB_UMI_Simple` which is for single-cell; bulk RNA-seq should use GeneCounts)
- Added `--readFilesCommand zcat` for gzipped input
- Removed `--soloCBwhitelist` and single-cell parameters
- Added GTF annotation via index build (sjdbGTFfile) rather than at alignment time

### 4.4 Stage 3: DESeq2 Normalization

```r
#!/usr/bin/env Rscript
# normalize.R — runs once per tissue type on all passing samples
args <- commandArgs(trailingOnly = TRUE)
tissue <- args[1]
manifest_file <- args[2]  # S3 path to list of passing sample IDs

library(DESeq2)

# Read manifest of passing samples
samples <- read.table(manifest_file, header = FALSE, stringsAsFactors = FALSE)
colnames(samples) <- c("srr_id")

# Read all ReadsPerGene.out.tab files (column 2 = unstranded counts)
count_list <- lapply(samples$srr_id, function(srr) {
  f <- file.path("/scratch/counts", srr, "ReadsPerGene.out.tab")
  tab <- read.table(f, header = FALSE, sep = "\t", skip = 4)
  setNames(tab$V2, tab$V1)
})

count_matrix <- do.call(cbind, count_list)
colnames(count_matrix) <- samples$srr_id

# Create minimal colData (all same tissue, no differential comparison)
col_data <- data.frame(
  row.names = samples$srr_id,
  tissue = rep(tissue, nrow(samples))
)

# DESeq2 size factor normalization (no design, just normalization)
dds <- DESeqDataSetFromMatrix(
  countData = count_matrix,
  colData = col_data,
  design = ~ 1
)

dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

# Export
output_file <- paste0("/scratch/output/", gsub(" ", "_", tissue), "_normalized_counts.tsv")
write.table(normalized_counts, file = output_file, sep = "\t", quote = FALSE, col.names = NA)

# Upload to S3
system(paste0("aws s3 cp ", output_file,
              " s3://atlas-pipeline/normalized/", gsub(" ", "_", tissue), "_normalized_counts.tsv"))
```

---

## 5. STAR Genome Index Distribution Strategy

The STAR genome index for GRCh38 is ~30 GB. Every Stage 2 worker needs it in local storage (or shared memory). This is a critical bottleneck.

### Strategy: Custom AMI with Pre-Baked Index

1. **Build the index** once via a Batch job (Stage 0)
2. **Upload to S3** (`s3://atlas-pipeline/index/star_grch38/`)
3. **Create a custom EC2 AMI** for the Batch compute environment:
   - Launch an r6i.4xlarge, attach a 500 GB gp3 EBS volume
   - Download the STAR index to `/data/star_index/` on the EBS volume
   - Create an AMI snapshot
   - Use this AMI as the base image for the Stage 2 Batch compute environment

**Advantages:**
- Zero download time per worker — index is available immediately on boot
- All workers share the same pre-baked volume snapshot (copy-on-write via EBS)
- Eliminates redundant S3 downloads (~30 GB x N workers)

**Alternative (simpler, higher latency):** Each worker downloads the index from S3 on startup (~3–5 min at EC2 network speeds). Acceptable if workers process multiple samples sequentially, amortizing the download cost.

**Alternative (shared filesystem):** Amazon FSx for Lustre backed by S3. Workers mount a shared POSIX filesystem. Useful if running many concurrent workers — the index is cached once in FSx and available to all nodes.

### Recommended Approach

Use **FSx for Lustre** linked to the S3 index prefix:
- Provision a 1.2 TB Lustre filesystem (minimum practical size) in the same VPC
- Link to `s3://atlas-pipeline/index/`
- Mount at `/fsx/` on all Batch worker instances via launch template user data
- STAR reads the index from `/fsx/star_grch38/` — no per-worker download
- Cost: ~$0.14/GB/month = ~$170/month; can be deleted after pipeline completes

---

## 6. Error Handling

### 6.1 Download Failures (Stage 1)

| Failure Mode | Detection | Response |
|---|---|---|
| SRA server timeout / transient error | Non-zero exit from `prefetch` | Retry up to 3 times with exponential backoff (30s, 120s, 480s) via Step Functions retry policy |
| File not found / withdrawn | `prefetch` error "item not found" | Mark sample as UNAVAILABLE in DynamoDB; skip to next sample |
| Disk full during fasterq-dump | Non-zero exit | Increase ephemeral storage in job definition and retry (alert via CloudWatch) |
| Corrupted download | MD5 mismatch (prefetch validates internally) | Retry; if persistent, mark as CORRUPT and skip |

### 6.2 Alignment Failures (Stage 2)

| Failure Mode | Detection | Response |
|---|---|---|
| Out of memory (OOM) | Exit code 137 or STAR error in Log.final.out | Retry on larger instance (r6i.8xlarge fallback) |
| STAR segfault / crash | Non-zero exit code | Log, retry once; if persistent, mark as FAILED |
| Low mapping rate (<60% uniquely mapped) | Parse `Log.final.out` in quality gate | Mark as LOW_QUALITY; exclude from normalization |
| Very low mapping rate (<20%) | Parse `Log.final.out` | Flag as likely non-human sample; exclude |
| Corrupted FASTQ / truncated | STAR error about read format | Mark as CORRUPT; do not retry |

### 6.3 Normalization Failures (Stage 3)

| Failure Mode | Detection | Response |
|---|---|---|
| Too few passing samples for a tissue (<30) | Check in FilterSamples Lambda | Alert operator; do not run normalization for this tissue |
| DESeq2 convergence failure | R non-zero exit | Log; attempt with fewer samples or different parameters |
| Memory exhaustion | OOM exit | Increase Fargate memory allocation |

### 6.4 Step Functions Retry Configuration

```json
{
  "Retry": [
    {
      "ErrorEquals": ["States.TaskFailed"],
      "IntervalSeconds": 60,
      "MaxAttempts": 3,
      "BackoffRate": 2.0
    }
  ],
  "Catch": [
    {
      "ErrorEquals": ["States.ALL"],
      "Next": "RecordFailure"
    }
  ]
}
```

---

## 7. Data Flow and Intermediate Cleanup

### 7.1 Data Flow Diagram

```
NCBI SRA (us-east-1)
    │
    │  prefetch (within AWS, same region → fast)
    ▼
Local scratch: /scratch/{SRR_ID}/{SRR_ID}.sra   [2–30 GB]
    │
    │  fasterq-dump --split-3
    ▼
Local scratch: /scratch/{SRR_ID}/fastq/          [5–100 GB uncompressed]
    │
    │  pigz compression
    ▼
Local scratch: /scratch/{SRR_ID}/fastq/*.gz       [2–30 GB]
    │
    │  aws s3 cp
    ▼
S3: s3://atlas-pipeline/fastq/{SRR_ID}/           [persisted until Stage 2 done]
    │
    │  aws s3 cp (download to Stage 2 worker)
    ▼
Local scratch: /scratch/{SRR_ID}/*.fastq.gz
    │
    │  STAR --quantMode GeneCounts
    ▼
Local scratch: /scratch/{SRR_ID}/ReadsPerGene.out.tab  [~1 MB]
    │
    │  aws s3 cp
    ▼
S3: s3://atlas-pipeline/star_out/{SRR_ID}/         [persisted for Stage 3]
    │
    │  DESeq2 (all passing samples per tissue)
    ▼
S3: s3://atlas-pipeline/normalized/{tissue}.tsv    [final output]
```

### 7.2 Cleanup Policy

1. **FASTQ intermediates** (`s3://atlas-pipeline/fastq/`): Delete after Stage 2 completes for that sample. Implement via an S3 lifecycle rule with a 7-day expiration, or explicitly delete in the Step Functions workflow after alignment succeeds.

2. **BAM files**: NOT uploaded to S3. Only gene counts are persisted. This saves ~40 TB of storage.

3. **Local scratch**: Cleaned at the end of each container run (`rm -rf /scratch/$SRR_ID`). If the container crashes, the storage is reclaimed when the EC2 instance terminates.

4. **STAR output for failed samples**: Delete after 30 days via S3 lifecycle rule. Logs are retained longer.

5. **S3 Intelligent-Tiering** on the `normalized/` prefix for long-term cost optimization.

---

## 8. Quality Filtering

### 8.1 Pre-Alignment Filters (During SRA Query)

Applied when building the sample manifest:
- **Organism**: Homo sapiens (taxonomy ID 9606)
- **Platform**: Illumina
- **Library strategy**: RNA-Seq
- **Library layout**: Paired-end
- **File size**: 200 MB – 30 GB compressed
- **Sample up to 400 per tissue** to allow for ~50% attrition

### 8.2 Post-Alignment Quality Gate

Extracted from STAR `Log.final.out`:

| Metric | Threshold | Action |
|---|---|---|
| Uniquely mapped reads % | >= 60% | PASS |
| Uniquely mapped reads % | 40–60% | WARN (include with flag) |
| Uniquely mapped reads % | < 40% | FAIL (exclude) |
| % of reads unmapped: too short | > 40% | FAIL (likely adapter contamination) |
| Number of input reads | < 1,000,000 | FAIL (insufficient depth) |
| % mapped to multiple loci | > 30% | WARN |

### 8.3 Tissue-Level Selection

After quality filtering:
- If > 200 samples pass per tissue: select top 200 by uniquely mapped reads %
- If 100–200 pass: use all
- If < 100 pass but > 50: use all with a quality warning on the tissue
- If < 50 pass: flag tissue as underrepresented; consider expanding SRA query

---

## 9. Security, Confidentiality, and Compliance Analysis

### 9.1 Threat Model and Attack Surfaces

| Attack Surface | Threat | Mitigation |
|---|---|---|
| **S3 Bucket** | Public exposure of pipeline data or intermediate files | Bucket policy: deny all public access; enable S3 Block Public Access at account level; bucket is private by default |
| **S3 Bucket** | Unauthorized access from other AWS accounts | Explicit deny on `s3:*` for non-pipeline principals; no cross-account access policies |
| **ECR Images** | Supply chain attack via tampered container images | Enable ECR image scanning; pin base images to digest; use private ECR (no public pulls in production) |
| **EC2 / Batch Workers** | Compromised worker escalation | Workers run in private subnets with no public IPs; security group allows only outbound HTTPS to S3/SRA endpoints |
| **IAM Roles** | Over-privileged execution role | Separate IAM roles per stage with least-privilege (see 9.3) |
| **NCBI SRA** | Man-in-the-middle on data download | SRA Toolkit uses HTTPS by default; validate file integrity via vdb-validate |
| **DynamoDB** | Injection via malicious SRR IDs | Validate SRR IDs match pattern `^SRR[0-9]{6,10}$` before use in commands |
| **CloudWatch Logs** | Sensitive data in logs | No PHI/PII expected (public SRA data), but enable log encryption with KMS |
| **Step Functions** | Unauthorized execution or manipulation | IAM policy restricts `states:StartExecution` to authorized principals only |
| **Network** | Data exfiltration from workers | VPC endpoints for S3 and ECR; no internet gateway in worker subnets (use NAT only for SRA access) |

### 9.2 Data Protection

**Data classification:** All input data is publicly available from NCBI SRA. No Protected Health Information (PHI), no Personally Identifiable Information (PII), and no controlled-access data (dbGaP) is processed. This significantly simplifies compliance requirements.

However:
- **Integrity**: Enable S3 versioning on `normalized/` and `star_out/` to protect against accidental overwrite or deletion
- **Encryption at rest**: Enable SSE-S3 (AES-256) as the default bucket encryption; use SSE-KMS with a customer-managed key (CMK) if institutional policy requires it
- **Encryption in transit**: All AWS API calls use TLS 1.2+; S3 bucket policy enforces `aws:SecureTransport`
- **Backup**: S3 cross-region replication for `normalized/` bucket prefix to a secondary region

### 9.3 IAM Least-Privilege Roles

**Stage 1 Task Role (sra-download-role):**
```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:PutObject"],
      "Resource": [
        "arn:aws:s3:::atlas-pipeline/fastq/*",
        "arn:aws:s3:::atlas-pipeline/logs/*"
      ]
    },
    {
      "Effect": "Allow",
      "Action": ["dynamodb:UpdateItem"],
      "Resource": "arn:aws:dynamodb:us-east-1:*:table/atlas-sample-tracker"
    }
  ]
}
```

**Stage 2 Task Role (star-alignment-role):**
```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject"],
      "Resource": [
        "arn:aws:s3:::atlas-pipeline/fastq/*",
        "arn:aws:s3:::atlas-pipeline/index/*"
      ]
    },
    {
      "Effect": "Allow",
      "Action": ["s3:PutObject"],
      "Resource": [
        "arn:aws:s3:::atlas-pipeline/star_out/*",
        "arn:aws:s3:::atlas-pipeline/logs/*"
      ]
    },
    {
      "Effect": "Allow",
      "Action": ["dynamodb:UpdateItem"],
      "Resource": "arn:aws:dynamodb:us-east-1:*:table/atlas-sample-tracker"
    }
  ]
}
```

**Stage 3 Task Role (deseq2-normalization-role):**
```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject"],
      "Resource": "arn:aws:s3:::atlas-pipeline/star_out/*"
    },
    {
      "Effect": "Allow",
      "Action": ["s3:PutObject"],
      "Resource": [
        "arn:aws:s3:::atlas-pipeline/normalized/*",
        "arn:aws:s3:::atlas-pipeline/logs/*"
      ]
    }
  ]
}
```

**Key principle:** No role has `s3:DeleteObject` permission. Deletion is handled only by S3 lifecycle rules or an admin role.

### 9.4 Network Security

```
┌───────────────────────────────────────────────────────┐
│  VPC: 10.0.0.0/16 (us-east-1)                        │
│                                                        │
│  ┌─────────────────┐    ┌─────────────────┐           │
│  │ Public Subnet   │    │ Private Subnet  │           │
│  │ NAT Gateway     │◀───│ Batch Workers   │           │
│  │                 │    │ (no public IP)  │           │
│  └────────┬────────┘    └────────┬────────┘           │
│           │                      │                     │
│           │              ┌───────┴────────┐           │
│           │              │ VPC Endpoints   │           │
│           │              │ - S3 (Gateway)  │           │
│           │              │ - ECR (Interface)│          │
│           │              │ - CloudWatch    │           │
│           │              │ - DynamoDB      │           │
│           │              └────────────────┘           │
│           │                                           │
│  ┌────────▼────────┐                                  │
│  │ Internet Gateway │ (only for NAT GW outbound)     │
│  └─────────────────┘                                  │
└───────────────────────────────────────────────────────┘
```

- **Batch workers in private subnets** — no direct internet ingress
- **S3 Gateway VPC Endpoint** — S3 traffic stays within AWS network (no internet traversal); critical for high-throughput data transfer
- **NAT Gateway** — only for SRA downloads from NCBI (external HTTPS)
- **Security Group for Batch workers**: Inbound: none. Outbound: HTTPS (443) to VPC endpoints and NAT gateway
- **VPC Flow Logs** enabled and shipped to CloudWatch for audit

### 9.5 Container Security

- **No root processes**: Dockerfiles should use `USER nonroot` where possible (STAR and SRA tools may require adjustment)
- **Read-only root filesystem**: Set `readonlyRootFilesystem: true` in Batch job definitions; mount `/scratch` and `/tmp` as writable volumes
- **No privileged containers**: AWS Batch job definitions set `privileged: false`
- **ECR image scanning**: Enable on push; block deployment of images with CRITICAL CVEs
- **Pin base images to SHA256 digest** rather than mutable tags (e.g., `ubuntu:22.04@sha256:abc...`)
- **No secrets in images**: NCBI API key (if used) stored in AWS Secrets Manager and injected via environment variable at runtime

### 9.6 Audit and Accountability

- **CloudTrail** enabled for all API calls (S3 data events, Batch API, Step Functions, IAM)
- **S3 access logging** enabled on the pipeline bucket
- **DynamoDB** sample tracker provides a complete audit trail: who queued each sample, when each stage started/completed, what the outcome was
- **CloudWatch Logs** for all container stdout/stderr, with 1-year retention
- **Step Functions execution history** retained (90 days default; export to S3 for longer retention)
- **Tagging**: All resources tagged with `Project=TranscriptomicsAtlas`, `Environment=Production`, `CostCenter=...`

### 9.7 Identified Gaps and Recommendations

| Gap | Risk Level | Recommendation |
|---|---|---|
| **No data integrity verification after S3 upload** | Medium | Enable S3 checksums (SHA-256) on PutObject; compare with local checksum before deleting local file |
| **SRA data is not cryptographically verified** | Low | SRA Toolkit's `vdb-validate` checks internal consistency but not authenticity. Acceptable given data is public. |
| **No MFA-delete on S3 bucket** | Low | Enable MFA-delete on `normalized/` prefix to prevent accidental deletion of final outputs |
| **Container images may drift** | Medium | Implement image immutability: tag images with pipeline version and git commit SHA; never use `latest` |
| **No network segmentation between stages** | Low | All stages share the same private subnet. For defense-in-depth, use separate subnets per stage with NACLs. Likely overkill for public data. |
| **Batch job definitions allow arbitrary commands** | Medium | Lock down container command overrides; use fixed ENTRYPOINT and pass only the SRR_ID as a parameter. Validate SRR_ID format before passing to shell. |
| **No rate limiting on SRA downloads** | Medium | NCBI may throttle or block IPs making excessive parallel requests. Implement concurrency limit (20–30 simultaneous downloads) and use NCBI API key for higher rate limits. |
| **Log injection via malformed SRR IDs** | Low | Strict input validation: `^SRR[0-9]+$` regex. Never interpolate SRR IDs into shell commands without validation. |

---

## 10. Cost Estimation

### 10.1 Compute Costs

**Stage 1: Download + Convert (~7,250 samples)**
- Fargate: 4 vCPU, 16 GB RAM, ~30 min avg per sample
- Cost per sample: 4 * $0.04048/hr * 0.5hr + 16 * $0.004445/hr * 0.5hr = $0.081 + $0.036 = ~$0.12
- **Total: ~$870**

**Stage 2: STAR Alignment (~7,250 samples)**
- r6i.4xlarge: 16 vCPU, 128 GB RAM, $1.008/hr on-demand (us-east-1)
- Avg alignment time: ~30–45 min per sample (varies by file size)
- With index already loaded from AMI/FSx: ~30 min avg
- Spot pricing (~60% discount): ~$0.40/hr
- Cost per sample (spot): $0.40 * 0.5hr = $0.20
- **Total (spot): ~$1,450**
- **Total (on-demand): ~$3,650**

**Stage 3: Normalization (20 tissue types)**
- Fargate: 4 vCPU, 30 GB RAM, ~15 min per tissue
- Cost per tissue: ~$0.10
- **Total: ~$2** (negligible)

**Index Build (one-time):**
- r6i.4xlarge for 2 hours: ~$2

### 10.2 Storage Costs

| Item | Size | Duration | Monthly Cost | Total |
|---|---|---|---|---|
| FASTQ intermediates (S3) | ~50 TB peak | ~2 weeks | $1,150 * 0.5 = $575 | $575 |
| STAR gene counts (S3) | ~500 GB | 1 month | $11.50 | $12 |
| Normalized outputs (S3) | ~2 GB | Ongoing | $0.05 | $0.05 |
| Logs (S3-IA) | ~5 GB | 12 months | $0.06 | $0.75 |
| STAR index (S3) | ~30 GB | 1 month | $0.69 | $0.69 |
| FSx for Lustre | 1.2 TB | 1 month | $168 | $168 |

**Total Storage: ~$760**

### 10.3 Data Transfer Costs

- S3 transfers within us-east-1: **Free** (same-region)
- SRA downloads within us-east-1: **Free** (NCBI SRA is hosted on S3 in us-east-1)
- NAT Gateway data processing: $0.045/GB for SRA traffic that goes through NAT
  - If SRA downloads go through NAT: 17 TB * $0.045 = **$765**
  - **Optimization**: Configure SRA Toolkit to use the S3 native protocol (`/libs/cloud/accept_aws_charges = true`) which routes through the S3 VPC endpoint, avoiding NAT costs

### 10.4 Other Costs

| Item | Cost |
|---|---|
| NAT Gateway (hourly) | $0.045/hr * 720hr = $32/month |
| VPC Endpoints (Interface) | ~$0.01/hr * 3 endpoints * 720hr = $22/month |
| DynamoDB (on-demand) | ~$5 for 7,250 * 5 writes + reads |
| Step Functions | $0.025/1000 transitions * ~150,000 transitions = $3.75 |
| CloudWatch Logs | ~$10 |

### 10.5 Cost Summary

| Category | Estimated Cost |
|---|---|
| Compute (Spot for Stage 2) | $2,322 |
| Storage | $760 |
| Data Transfer (optimized) | $50 |
| Infrastructure (NAT, VPC, etc.) | $70 |
| **Total** | **~$3,200** |

**With on-demand instead of Spot:** ~$5,400

**Cost optimization strategies:**
1. Use Spot Instances for Stage 2 (STAR is stateless per sample; interrupted jobs simply restart)
2. Enable SRA cloud-native download to bypass NAT Gateway
3. Delete FASTQ intermediates immediately after successful alignment
4. Process tissues sequentially rather than all at once to reduce peak storage

---

## 11. Testing Approach

### 11.1 Phase 1: Unit Test (1 sample, ~1 hour)

**Goal:** Validate each stage works in isolation on AWS.

1. Pick one well-known sample (e.g., `SRR13696760` from the HPC scripts)
2. Run Stage 1 (Batch/Fargate) → verify FASTQ files in S3
3. Run Stage 2 (Batch/EC2) → verify `ReadsPerGene.out.tab` in S3, check alignment metrics
4. Run Stage 3 with just this one sample → verify DESeq2 output (trivial with 1 sample, but validates plumbing)
5. Compare STAR output metrics to those from the original HPC run (if available) to confirm equivalent results

### 11.2 Phase 2: Integration Test (10 samples / 1 tissue, ~2 hours)

**Goal:** Validate the full Step Functions workflow, including parallelism, quality gating, and normalization.

1. Select 10 samples from one tissue type (e.g., liver tissues)
2. Include at least 1 known-bad sample (non-human or very small) to test quality filtering
3. Run the complete tissue-level state machine
4. Verify:
   - All samples tracked correctly in DynamoDB
   - Quality gate correctly excludes the bad sample
   - DESeq2 normalization produces a valid output matrix
   - All logs are present in CloudWatch and S3
   - Intermediate FASTQ cleanup works

### 11.3 Phase 3: Scale Test (100 samples / 2 tissues, ~4 hours)

**Goal:** Validate concurrency, resource limits, and cost model.

1. Select 2 tissue types with 50 samples each
2. Run both tissue state machines simultaneously
3. Monitor:
   - AWS Batch scaling behavior (are enough instances launched?)
   - S3 throughput and any throttling
   - Step Functions concurrency limits
   - Spot Instance interruption handling
   - SRA download rate limiting by NCBI
4. Measure actual cost and compare to estimates
5. Identify bottlenecks and tune parameters

### 11.4 Phase 4: Full Production Run (7,250 samples / 20 tissues)

**Goal:** Complete atlas generation.

1. Roll out 2–3 tissues at a time to avoid overwhelming Batch capacity
2. Monitor via CloudWatch dashboard showing:
   - Samples in each state (downloading, aligning, passed, failed)
   - Batch job queue depth
   - Compute utilization
   - S3 storage growth
3. After all tissues complete, validate:
   - Each tissue has 100–200 passing samples
   - Normalized count matrices are non-empty and have expected dimensions (~60,000 genes x 100–200 samples)
   - No duplicate samples across tissue types (or handle intentionally)

### 11.5 Validation Checks

| Check | Method |
|---|---|
| STAR version consistency | All Log.final.out files report same STAR version |
| Gene count dimensions | All ReadsPerGene.out.tab files have same number of rows (genes) |
| Normalized matrix validity | No NaN/Inf values; all values >= 0; reasonable range |
| Reproducibility | Re-run 5 samples and compare outputs bit-for-bit |
| Cross-tissue sanity | Known tissue-specific genes (e.g., ALB for liver) show expected expression patterns |

---

## 12. Infrastructure as Code

All infrastructure should be defined in **AWS CloudFormation** or **Terraform** for reproducibility:

```
infrastructure/
├── vpc.tf                    # VPC, subnets, NAT, VPC endpoints
├── s3.tf                     # Pipeline S3 bucket with lifecycle rules
├── ecr.tf                    # ECR repositories for 3 images
├── iam.tf                    # IAM roles and policies (per-stage)
├── batch.tf                  # Batch compute environments, job queues, job definitions
├── dynamodb.tf               # Sample tracker table
├── stepfunctions.tf          # State machine definitions
├── fsx.tf                    # FSx for Lustre filesystem
├── cloudwatch.tf             # Dashboards, alarms, log groups
├── variables.tf              # Configurable parameters
└── outputs.tf                # S3 bucket names, state machine ARNs
```

---

## 13. Operational Runbook

### Starting a Full Run
1. Build and push Docker images to ECR
2. Run STAR index build job (if not already done)
3. Trigger Step Functions execution for each tissue type
4. Monitor CloudWatch dashboard

### Handling Spot Interruptions
- AWS Batch automatically retries Spot-terminated jobs on new instances
- Set `attemptDurationSeconds` in job definition to limit total retry window
- DynamoDB status will show `ALIGNING` for interrupted samples; Batch retry resets them

### Handling NCBI Rate Limiting
- If download failures spike, reduce Map state concurrency from 50 to 20
- Register an NCBI API key to increase rate limits (from 3 to 10 requests/second)
- Store API key in AWS Secrets Manager, inject into Stage 1 containers

### Post-Run Cleanup
1. Verify all normalized outputs are present in S3
2. Delete FASTQ intermediates: `aws s3 rm s3://atlas-pipeline/fastq/ --recursive`
3. Terminate FSx for Lustre filesystem
4. Scale Batch compute environments to 0 vCPUs
5. Archive logs to S3 Glacier

---

## 14. Summary of Security Posture

| Control | Status |
|---|---|
| Data encryption at rest (S3 SSE) | Implemented |
| Data encryption in transit (TLS) | Implemented |
| Least-privilege IAM roles | Implemented (per-stage) |
| No public S3 access | Implemented (Block Public Access) |
| Network isolation (private subnets) | Implemented |
| VPC endpoints for AWS services | Implemented |
| Container image scanning | Implemented |
| Audit logging (CloudTrail + S3 access logs) | Implemented |
| Input validation (SRR ID format) | Implemented |
| No secrets in container images | Implemented |
| S3 versioning for final outputs | Implemented |
| VPC Flow Logs | Implemented |
| MFA-delete on final outputs | Recommended |
| Separate subnets per stage | Optional (defense-in-depth) |
| NCBI download integrity verification | Partial (vdb-validate) |

The primary residual risk is **supply chain**: base Docker images and bioinformatics tools (STAR, SRA Toolkit) are pulled from external sources. Mitigate by pinning versions, scanning images, and maintaining an internal mirror of tool binaries.
