# Plan

## AWS-Based RNA-seq Pipeline for Human Transcriptomics Atlas

---

## 1. Overview

This plan describes a cloud-native, scalable AWS pipeline for processing ~7,250 SRA files (~17 TB compressed) from NCBI into a uniformly normalized Transcriptomics Atlas covering 20 human tissue types. The pipeline translates the existing SLURM/HPC scripts into a fully managed, auto-scaling AWS architecture.

### Pipeline Stages (per sample)

```
NCBI SRA (S3, us-east-1)
    │
    ▼  [prefetch]
  .sra file (local EBS)
    │
    ▼  [fasterq-dump]
  _1.fastq + _2.fastq (local EBS, ~7.5× SRA size on average)
    │
    ▼  [STAR --quantMode GeneCounts, 8 threads, early stopping]
  ReadsPerGene.out.tab (gene counts)
    │
    ▼  [upload to S3]
  s3://atlas-results/<tissue>/<SRR_ID>/
    │
    ▼  [DESeq2, per tissue, batch]
  normalized_counts_<tissue>.tsv → S3
```

### Key design decisions (grounded in published benchmarks)

| Decision | Rationale |
|---|---|
| EC2 spot instances, not ECS Fargate or Lambda | VM-based approach is 33% cheaper at scale (EC2: $96 vs ECS: $127 for 1 TB dataset per Kica et al. 2025 CCGrid) |
| r7a.2xlarge (8 vCPU AMD EPYC, 64 GB RAM) | Most cost-efficient for STAR: lowest total cost ($3.33 / 50 files on-demand) of all tested types |
| STAR with Ensembl GRCh38 Release 111 ("toplevel") | Release 111 index = 29.5 GiB vs 85 GiB for release 108 — 12× faster alignment, smaller memory footprint (<1% accuracy difference) |
| NFS server for STAR index | Workers mount the 29.5 GiB index directly into RAM without local copy; single c6in.xlarge serves 50 workers in 14 minutes |
| Early stopping at 30% mapping rate threshold (after 10% reads processed) | Saves 19.5–23% of total STAR compute time by aborting low-quality or misidentified samples |
| SQS + DynamoDB + AutoScaling Group | Decouples job scheduling from compute; handles worker failures via visibility timeout; DynamoDB prevents double-processing |
| STAR `--quantMode GeneCounts` | Produces per-gene read counts directly, eliminating need for a separate count step |
| STAR version 2.7.10b | Latest stable version at time of benchmarks; use this exact version in the Docker image |

---

## 2. AWS Infrastructure

### 2.1 Region

All compute runs in **us-east-1** — the same region where NCBI hosts its SRA data on S3. This eliminates cross-region data transfer costs and maximises download throughput.

### 2.2 Infrastructure as Code

All resources are provisioned with **Terraform**. The repository layout:

```
infra/
  main.tf          # root module, wires sub-modules
  variables.tf
  outputs.tf
  modules/
    networking/    # VPC, subnets, security groups
    iam/           # instance profiles, roles
    storage/       # S3 buckets, EBS defaults
    compute/       # AMI, launch template, ASG
    queue/         # SQS queues (main + DLQ)
    nfs/           # NFS server instance
    monitoring/    # CloudWatch dashboards, alarms
    dynamodb/      # metadata table
```

### 2.3 Core AWS Services

| Service | Role |
|---|---|
| **EC2 Auto Scaling Group** | Worker fleet; spot r7a.2xlarge instances |
| **Amazon SQS** | Work queue holding SRA IDs; one primary queue + one dead-letter queue |
| **Amazon DynamoDB** | Per-sample state tracking (prevents duplicate processing, stores mapping rates, logs) |
| **Amazon S3** | Stores STAR gene count outputs, logs, final DESeq2 matrices |
| **Amazon EFS (NFS)** | Serves the 29.5 GiB STAR genome index to all workers |
| **AWS CloudWatch** | Metrics (mapping rates, queue depth, CPU, disk) + alarms |
| **Amazon EC2 (NFS host)** | c6in.xlarge running an NFS server exporting the STAR index |
| **AWS Systems Manager Parameter Store** | Stores configuration (queue URLs, S3 bucket names, thresholds) |

### 2.4 Networking

- Dedicated **VPC** with private subnets across 3 AZs (us-east-1a/b/c) for spot availability
- Workers have **no public IP**; internet access via **NAT Gateway** (for SRA downloads and package updates)
- NFS server and workers are in the **same subnet** to avoid cross-AZ transfer charges on EFS
- Security groups: workers can reach NFS on port 2049 (TCP/UDP); all outbound open

---

## 3. Container / AMI Design

### 3.1 Custom AMI (preferred over Docker for performance)

Build a custom **Amazon Linux 2023 AMI** containing:

```
- STAR 2.7.10b (compiled from source or bioconda)
- SRA Toolkit 3.1.x (prefetch + fasterq-dump)
- Python 3.11 (worker orchestration script)
- AWS CLI v2
- NFS client (nfs-utils)
- R 4.3+ with DESeq2 (for the normalization stage, installed separately on a small normalization instance)
```

Build the AMI with **EC2 Image Builder** or a Packer script. Store the AMI ID in Terraform variables.

Alternatively, use a **Docker image** (pushed to ECR) and run via EC2 user-data — this is slightly slower due to container startup but simplifies software versioning.

### 3.2 Worker Startup Sequence (User Data Script)

Each worker instance executes this on boot:

```bash
#!/bin/bash
# 1. Mount NFS / EFS volume containing STAR index
mkdir -p /mnt/star-index
mount -t nfs4 <NFS_SERVER_IP>:/star_index /mnt/star-index

# 2. Load STAR index into shared memory (one-time per instance lifetime)
STAR --genomeLoad LoadAndExit \
     --genomeDir /mnt/star-index/GRCh38_release111

# 3. Attach and format EBS working volume (550 GB GP3)
mkfs.xfs /dev/nvme1n1
mkdir -p /data
mount /dev/nvme1n1 /data

# 4. Start the worker poll loop
python3 /opt/atlas/worker.py \
  --queue-url ${SQS_QUEUE_URL} \
  --s3-bucket ${RESULTS_BUCKET} \
  --dynamodb-table ${DYNAMO_TABLE} \
  --star-index /mnt/star-index/GRCh38_release111 \
  --workdir /data
```

The shared memory genome load (`--genomeLoad LoadAndExit` + `--genomeLoad LoadAndKeep` on subsequent STAR calls) means the 29.5 GiB index is loaded once per instance and reused for all samples processed by that worker. This eliminates the 5–10 minute index-load overhead for each sample.

---

## 4. STAR Genome Index

### 4.1 Index Generation (one-time)

Run on a **large memory instance** (e.g., r6a.4xlarge or r7a.4xlarge, 128 GB RAM) as a one-time task:

```bash
STAR --runThreadN 16 \
     --runMode genomeGenerate \
     --genomeDir /mnt/star-index/GRCh38_release111 \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
     --limitGenomeGenerateRAM 120000000000
```

Reference files:
- **FASTA**: `Homo_sapiens.GRCh38.dna.toplevel.fa` — Ensembl Release 111, toplevel (all contigs including unlocalized scaffolds)
- **GTF**: Ensembl Release 111 annotations (required for `--quantMode GeneCounts`)

Index size: **~29.5 GiB** (Release 111 "toplevel"). Save to S3 as a tar.gz archive for reproducibility: `s3://atlas-reference/star-index/GRCh38_release111.tar.gz`.

### 4.2 Index Distribution: NFS Server

A dedicated **c6in.xlarge** instance (4 vCPU, 8 GB RAM, 25 Gbps network) runs an NFS server exporting the pre-extracted index:

```
/star_index/GRCh38_release111/   → exported to worker subnet
```

Benchmark: this configuration serves the 29.5 GiB index to 50 concurrent workers in **~14 minutes** (Kica et al. 2025). Workers load directly from NFS into RAM — no local copy needed. The NFS instance runs for the entire duration of the pipeline (typically 24–48 hours) and accounts for a negligible fraction of total cost (~$5–10).

**Alternative**: Amazon EFS with Provisioned Throughput (1 GB/s) is simpler to operate (no NFS server management, highly available) at higher cost (~$0.30/GB-month = ~$9/month for the index). For a pipeline running a few days per year, either approach is acceptable; EFS is recommended for operational simplicity.

---

## 5. Pipeline Orchestration

### 5.1 SRA ID Queue Population

Before pipeline launch, populate the SQS queue with SRA IDs:

```python
# populate_queue.py
# For each tissue in tissues_list.txt:
#   1. Query NCBI Entrez API for SRA IDs matching:
#      - tissue keyword
#      - organism: Homo sapiens
#      - platform: Illumina
#      - library layout: PAIRED
#      - file size: 200 MB – 30 GB compressed
#   2. Sample up to 400 IDs per tissue
#   3. Send each SRA ID as an SQS message:
#      {"srr_id": "SRR12345678", "tissue": "liver tissues", "priority": 0}

import boto3, json
sqs = boto3.client('sqs', region_name='us-east-1')
for srr_id, tissue in selected_samples:
    sqs.send_message(
        QueueUrl=QUEUE_URL,
        MessageBody=json.dumps({"srr_id": srr_id, "tissue": tissue}),
        MessageGroupId=tissue  # for FIFO queue, group by tissue
    )
```

Use a **standard SQS queue** (not FIFO) for higher throughput. With 7,250 messages, queue population completes in seconds.

### 5.2 DynamoDB State Table

Table name: `atlas-sample-state`

| Attribute | Type | Notes |
|---|---|---|
| `srr_id` (PK) | String | SRA accession |
| `tissue` | String | Tissue label |
| `status` | String | `queued` / `downloading` / `aligning` / `done` / `failed` / `low_quality` |
| `worker_id` | String | EC2 instance ID |
| `mapping_rate` | Number | Final STAR mapping rate (%) |
| `start_time` | String | ISO8601 |
| `end_time` | String | ISO8601 |
| `error_msg` | String | Error description if failed |
| `sra_size_gb` | Number | Compressed SRA size |
| `fastq_size_gb` | Number | Combined FASTQ size after conversion |

GSI on `tissue + status` enables per-tissue progress queries.

### 5.3 Worker Poll Loop

Each worker instance runs a Python daemon that continuously:

1. **Calls `SQS.receive_message`** (long-polling, 20s, batch size 1)
2. **Checks DynamoDB**: if `srr_id` already has `status=done`, delete message and skip
3. **Marks DynamoDB**: `status=downloading`, `worker_id=<instance-id>`
4. **Processes sample** (see §6)
5. **Updates DynamoDB**: `status=done` or `status=failed` or `status=low_quality`
6. **Deletes SQS message** on success; leaves it for redelivery on unhandled failure
7. **Loops** to next message

SQS **visibility timeout** is set to **3 hours** (longer than the maximum expected processing time for a 30 GB file). If a worker crashes mid-processing, the message becomes visible again after 3 hours and is picked up by another worker. DynamoDB conditional writes prevent double-processing.

### 5.4 Auto Scaling

The ASG scales based on the SQS `ApproximateNumberOfMessagesVisible` metric:

```
Target: 1 worker per 10 queued messages  (adjust based on testing)
Min instances: 0
Max instances: 100
Scale-in cooldown: 5 minutes
Scale-out cooldown: 2 minutes
```

Use **Spot Instance diversification** across multiple instance families (r7a, r6a, r7i) and all 3 AZs to minimize interruption risk. Configure **Spot interruption handling**: workers catch the 2-minute interruption notice (via IMDSv2 metadata endpoint polling), checkpoint progress to DynamoDB (`status=interrupted`), and release the SQS message early (change visibility to 0) so another worker picks it up immediately.

---

## 6. Per-Sample Processing Detail

### 6.1 Stage 1: Download and Convert

```bash
# Working directory per sample
WORKDIR=/data/${SRR_ID}
mkdir -p ${WORKDIR}
cd ${WORKDIR}

# Step 1: Download SRA file from NCBI's S3 bucket
# NCBI SRA files are publicly accessible on S3 in us-east-1
# prefetch uses the NCBI SRA data linkage to find the S3 URI
prefetch --max-size 30G \
         --progress \
         --output-directory ${WORKDIR} \
         ${SRR_ID}

# Step 2: Convert SRA to FASTQ (paired-end)
# fasterq-dump is significantly faster than fastq-dump
# --split-files produces _1.fastq and _2.fastq
fasterq-dump --split-files \
             --threads 4 \
             --temp ${WORKDIR}/tmp \
             --outdir ${WORKDIR} \
             ${WORKDIR}/${SRR_ID}.sra

# Compress FASTQ to reduce I/O pressure during alignment
# (STAR can read gzip directly with --readFilesCommand zcat)
pigz -p 4 ${WORKDIR}/${SRR_ID}_1.fastq
pigz -p 4 ${WORKDIR}/${SRR_ID}_2.fastq

# Remove SRA file immediately after conversion to free space
rm ${WORKDIR}/${SRR_ID}.sra
```

**Expected FASTQ sizes**: 7.5× the SRA file on average; outliers up to 17×. For a 30 GB SRA file, FASTQ may reach ~510 GB during conversion (before compression). The 550 GB EBS volume is sized to handle this. Files >30 GB SRA are excluded by the metadata query filter.

**Monitoring**: Log download speed and FASTQ sizes to DynamoDB after conversion.

### 6.2 Stage 2: STAR Alignment with Early Stopping

```bash
STAR_OUTDIR=${WORKDIR}/star_out
mkdir -p ${STAR_OUTDIR}

STAR \
  --genomeDir /mnt/star-index/GRCh38_release111 \
  --genomeLoad LoadAndKeep \           # reuse pre-loaded shared memory index
  --readFilesIn ${WORKDIR}/${SRR_ID}_1.fastq.gz \
               ${WORKDIR}/${SRR_ID}_2.fastq.gz \
  --readFilesCommand zcat \
  --runThreadN 8 \
  --quantMode GeneCounts \             # produce ReadsPerGene.out.tab
  --outSAMtype BAM SortedByCoordinate \
  --outSAMattributes NH HI AS NM \
  --outFileNamePrefix ${STAR_OUTDIR}/${SRR_ID}_ \
  --outTmpDir ${WORKDIR}/star_tmp &

STAR_PID=$!
```

**Early stopping monitor** (runs concurrently with STAR):

```python
# early_stopping_monitor.py
# Polls STAR's Log.progress.out every 30 seconds
# After 10% of total spots have been processed:
#   if mapping_rate < 30%: kill STAR, mark sample as low_quality

import subprocess, time, re, os, signal

def monitor_star(pid, log_path, threshold=30.0, min_pct_processed=10.0):
    while True:
        time.sleep(30)
        if not os.path.exists(log_path):
            continue
        with open(log_path) as f:
            content = f.read()
        # Parse lines like: "Mapped reads %    |   45.12%"
        # and "% of reads mapped to multiple loci | 5.23%"
        pct_processed = parse_pct_processed(content)
        mapping_rate  = parse_mapping_rate(content)
        if pct_processed >= min_pct_processed:
            if mapping_rate < threshold:
                os.kill(pid, signal.SIGTERM)
                return "early_stopped", mapping_rate
        if not is_running(pid):
            return "completed", mapping_rate
```

This approach yields a **19.5–23% reduction in total STAR compute time** by aborting samples that would never reach acceptable quality.

### 6.3 Post-Alignment

```bash
# Check mapping rate from STAR's Log.final.out
MAPPING_RATE=$(grep "Uniquely mapped reads %" ${STAR_OUTDIR}/${SRR_ID}_Log.final.out \
              | awk '{print $NF}' | tr -d '%')

if (( $(echo "$MAPPING_RATE < 30.0" | bc -l) )); then
  # Mark as low quality — do not include in atlas
  update_dynamodb status=low_quality mapping_rate=$MAPPING_RATE
  cleanup_workdir
  continue
fi

# Upload gene count table to S3
aws s3 cp ${STAR_OUTDIR}/${SRR_ID}_ReadsPerGene.out.tab \
          s3://atlas-results/${TISSUE}/${SRR_ID}/ReadsPerGene.out.tab

# Upload alignment log
aws s3 cp ${STAR_OUTDIR}/${SRR_ID}_Log.final.out \
          s3://atlas-results/${TISSUE}/${SRR_ID}/Log.final.out

# BAM files are NOT uploaded (too large; gene counts are sufficient)
# Remove all local files
rm -rf ${WORKDIR}
```

---

## 7. Stage 3: DESeq2 Normalization

DESeq2 normalization runs **once per tissue** after all samples for that tissue have been processed (or after the quality-filtered sample count reaches 100–200). It does not need to wait for all 20 tissues — tissue-level normalization jobs can be triggered independently.

### 7.1 Trigger

A CloudWatch Events rule (or Step Functions state machine) polls DynamoDB for each tissue. When `status=done OR status=low_quality` for all SRA IDs of a tissue, and `COUNT(status=done) >= 100`, it launches the DESeq2 normalization job.

### 7.2 Compute

Run DESeq2 on a **single r6a.xlarge** (4 vCPU, 32 GB RAM) — sufficient for matrices with up to 200 samples × 60,000 genes.

```R
# deseq2_normalize.R
library(DESeq2)
library(dplyr)

tissue <- commandArgs(trailingOnly=TRUE)[1]
s3_prefix <- paste0("s3://atlas-results/", tissue, "/")

# Download all ReadsPerGene.out.tab files for this tissue
# (STAR GeneCounts format: col1=gene_id, col2=unstranded, col3=strand1, col4=strand2)
count_files <- list.files("/tmp/counts/", pattern="ReadsPerGene.out.tab", recursive=TRUE)

# Read and combine counts — use unstranded column (col2) for standard RNA-seq
counts_list <- lapply(count_files, function(f) {
  srr_id <- basename(dirname(f))
  df <- read.table(f, header=FALSE, skip=4, col.names=c("gene_id","unstranded","s1","s2"))
  setNames(df[, c("gene_id","unstranded")], c("gene_id", srr_id))
})
count_matrix <- Reduce(function(a,b) merge(a,b,by="gene_id"), counts_list)
rownames(count_matrix) <- count_matrix$gene_id
count_matrix$gene_id <- NULL

# Quality check: exclude samples where total counts < 1M (additional filter)
low_count_samples <- colSums(count_matrix) < 1e6
count_matrix <- count_matrix[, !low_count_samples]

# DESeq2 size factor normalization
col_data <- data.frame(row.names=colnames(count_matrix), condition=rep("baseline", ncol(count_matrix)))
dds <- DESeqDataSetFromMatrix(countData=count_matrix, colData=col_data, design=~1)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized=TRUE)

# Export
output_file <- paste0("/tmp/", tissue, "_normalized_counts.tsv")
write.table(normalized_counts, file=output_file, sep="\t", quote=FALSE, col.names=NA)
system(paste0("aws s3 cp ", output_file,
              " s3://atlas-results/atlas/", gsub(" ", "_", tissue), "_normalized_counts.tsv"))
```

### 7.3 Output Files (S3)

```
s3://atlas-results/
  atlas/
    adipose_tissue_normalized_counts.tsv
    breast_cells_normalized_counts.tsv
    ... (20 tissue files)
  <tissue>/
    <SRR_ID>/
      ReadsPerGene.out.tab
      Log.final.out
  logs/
    pipeline_run_summary.json
```

---

## 8. Error Handling

### 8.1 Download Failures

| Failure type | Response |
|---|---|
| `prefetch` network timeout / HTTP error | Retry up to 3× with exponential backoff (30s, 60s, 120s) |
| SRA file not found / access denied | Mark `status=failed`, log error, delete SQS message |
| Disk full during fasterq-dump | Abort, mark `status=failed`, trigger CloudWatch alarm on disk utilization |
| Worker spot interruption during download | SQS message visibility expires; another worker restarts from scratch |

### 8.2 Alignment Failures

| Failure type | Response |
|---|---|
| STAR exits non-zero (corrupt FASTQ, memory error) | Catch exit code; mark `status=failed`, record error in DynamoDB |
| Early stopping (mapping rate < 30%) | Mark `status=low_quality`, record final mapping rate; sample excluded from atlas |
| STAR OOM (occasional outlier files >29.5 GiB FASTQ) | Detected via exit code 137; mark `status=failed`; can retry on a larger instance if needed |
| Worker interruption during alignment | SQS visibility timeout expires; next worker re-downloads and re-aligns from scratch |

### 8.3 Dead Letter Queue (DLQ)

Configure SQS DLQ with `maxReceiveCount=3`. After 3 failed delivery attempts, messages move to the DLQ. A CloudWatch alarm fires when DLQ depth > 0. DLQ messages are reviewed manually — they typically represent corrupt SRA files or samples that genuinely cannot be processed.

### 8.4 Retry Strategy Summary

```
Download: up to 3 automatic retries per worker
Alignment: no automatic retry (re-queuing handles it via SQS timeout)
Per-sample max attempts: 3 (SQS maxReceiveCount)
After 3 failures: moves to DLQ for manual inspection
```

### 8.5 CloudWatch Alarms

- **DLQ depth > 0** → SNS notification
- **Worker disk utilization > 85%** → SNS notification (risk of fasterq-dump failure)
- **SQS queue depth drops to 0** → pipeline complete signal
- **Average mapping rate < 40% (over 100 samples)** → possible reference genome or metadata issue

---

## 9. Data Flow and Storage Lifecycle

### 9.1 Storage Architecture

| Storage tier | What lives there | Lifecycle |
|---|---|---|
| **Worker EBS (550 GB GP3)** | Active: .sra, _1.fastq.gz, _2.fastq.gz, STAR temp, BAM | Deleted after each sample; EBS volume deleted when instance terminates |
| **NFS / EFS** | STAR genome index (29.5 GiB, read-only) | Persistent for the full pipeline run |
| **S3 `atlas-results/`** | ReadsPerGene.out.tab, Log.final.out per sample; final TSV matrices | Permanent (standard storage class) |
| **S3 `atlas-reference/`** | STAR index tar.gz, GRCh38 FASTA, GTF | Permanent; infrequent access class |
| **DynamoDB** | Sample state, metrics | Permanent (operational record) |

### 9.2 EBS Volume Sizing Rationale

```
SRA input (max): 30 GB
FASTQ output: 30 × 7.5 = 225 GB (average), up to 30 × 17 = 510 GB (extreme outlier)
STAR temp (sorting BAM): 20 GB typical, up to 20.5 GB extreme
Buffer: ~20 GB
Total: 550 GB
```

EBS type: **GP3** with provisioned throughput of **500 MiB/s** and **3000 IOPS**. This matches the bandwidth benchmarks used in the research papers. Faster storage accelerates fasterq-dump (which is I/O-bound) and STAR's output BAM sorting.

### 9.3 Intermediate File Cleanup

Within the worker script, cleanup runs immediately after each upload confirmation:

```python
# After successful S3 upload of gene counts:
shutil.rmtree(workdir)  # removes SRA, FASTQ, BAM, STAR temp

# BAM files are never uploaded to S3 — gene counts (ReadsPerGene.out.tab)
# are the only persistent alignment output.
```

This ensures the 550 GB EBS volume is never exhausted even when a worker processes large files sequentially.

---

## 10. Index Distribution Detail

### 10.1 NFS Server Setup

Launch a **c6in.xlarge** (4 vCPU, 8 GB RAM, 25 Gbps network) in the same VPC/subnet as the workers:

```bash
# On the NFS server:
mkdir -p /exports/star_index
aws s3 cp s3://atlas-reference/star-index/GRCh38_release111.tar.gz - \
  | tar -xz -C /exports/star_index

# Configure NFS exports
echo "/exports/star_index  10.0.0.0/16(ro,sync,no_subtree_check,no_root_squash)" >> /etc/exports
exportfs -ra
systemctl enable --now nfs-server
```

### 10.2 Worker Mount and Genome Load

```bash
# On each worker, during boot (user data):
mount -t nfs4 ${NFS_SERVER_IP}:/exports/star_index /mnt/star-index

# Load index into shared memory once:
STAR --genomeLoad LoadAndExit \
     --genomeDir /mnt/star-index/GRCh38_release111 \
     --outSAMtype None

# All subsequent STAR runs use --genomeLoad LoadAndKeep
# to access the already-loaded shared memory index
```

Loading 29.5 GiB takes **5–10 minutes** per worker. With 50 workers starting simultaneously, the NFS server delivers the index to all workers within **~14 minutes** (benchmarked on c6in.xlarge).

### 10.3 Shared Memory Cleanup on Termination

```bash
# Lifecycle hook (runs before instance termination):
STAR --genomeLoad Remove --genomeDir /mnt/star-index/GRCh38_release111
```

This releases the shared memory segment cleanly on graceful termination (not needed for spot interruptions, where the OS reclaims memory).

---

## 11. Quality Filtering

Quality filtering happens at two points:

### 11.1 Pre-alignment Filter (Metadata-based)

Applied when populating the SQS queue from NCBI SRA metadata:

- **Platform**: Illumina only
- **Library layout**: PAIRED
- **Organism**: Homo sapiens
- **Compressed file size**: 200 MB – 30 GB
- **Library strategy**: RNA-Seq (excludes ChIP-seq, ATAC-seq, etc.)

This reduces the 100,000+ raw SRA results per tissue to the ~400 candidate samples per tissue. Note: false positives (non-human data despite metadata filters) are expected and handled by the mapping rate check.

### 11.2 Post-alignment Filter (Mapping Rate)

After STAR alignment, samples are filtered by mapping rate:

| Mapping rate | Action |
|---|---|
| ≥ 30% | Include in tissue atlas |
| < 30% (after 10% of reads processed) | Early stop; mark `low_quality`; exclude |
| < 30% (completed alignment) | Mark `low_quality`; exclude |

Target: achieve 100–200 high-quality samples per tissue after filtering. The up-to-400 candidate samples per tissue provides sufficient headroom.

### 11.3 Post-normalization Filter (Count-based)

Before DESeq2 normalization, exclude samples where total mapped read counts < 1,000,000. This catches samples that technically had acceptable mapping rates but very low sequencing depth, which would distort the normalization.

### 11.4 Monitoring Quality Across the Run

A CloudWatch dashboard shows per-tissue quality metrics in real time:
- Fraction of samples with mapping rate ≥ 30%
- Average mapping rate per tissue
- Current pass/fail counts per tissue

This allows early intervention if an entire tissue's sample set is problematic (e.g., systematic metadata misannotation).

---

## 12. Cost Estimation

### 12.1 Assumptions

- 7,250 SRA files to process
- ~20% early-stopped (low quality, ~1,450 files) → ~5,800 complete alignments
- Average processing time per file: based on paper benchmarks for r7a.2xlarge (50 files in 5.48h on-demand = 6.6 min/file for STAR; ~15 min total per sample including download and conversion for typical file sizes)
- Run with **50 concurrent spot workers**
- Spot price for r7a.2xlarge us-east-1: ~$0.10/h (roughly 83% discount from on-demand $0.6086; actual savings vary)

### 12.2 Compute

```
Total worker-hours:
  7,250 files × 15 min/file = 108,750 min = 1,812 worker-hours
  (early-stopped files save time, approximately -23%: 1,812 × 0.77 ≈ 1,395 worker-hours)

Wall-clock time with 50 workers:
  1,395 / 50 ≈ 28 hours

Spot cost:
  1,395 worker-hours × $0.10/h = ~$140

On-demand cost (if spot unavailable):
  1,395 × $0.6086/h = ~$849
```

### 12.3 Storage

| Item | Calculation | Cost |
|---|---|---|
| EBS (550 GB GP3, 50 workers, 28h) | 50 × 550 GB × $0.08/GB-month × (28h/720h) | **~$86** |
| S3 results storage | ~50 GB gene count files + logs | **~$1/month** |
| S3 reference data | ~60 GB (index archive + FASTA) | **~$2/month** |
| EFS / NFS (c6in.xlarge, 30h) | $0.216/h × 30h | **~$7** |

### 12.4 Other Services

| Item | Cost |
|---|---|
| SQS (7,250 messages, ~10 API calls/message) | < $1 |
| DynamoDB (7,250 items, ~5 writes/item) | < $1 |
| CloudWatch (metrics + logs) | ~$5 |
| NAT Gateway (17 TB data processed; NCBI data free in us-east-1) | ~$5 |
| DESeq2 normalization (r6a.xlarge, 20 tissue runs × 30 min each) | < $2 |
| Index generation (r7a.4xlarge, one-time, 6h) | ~$4 |

### 12.5 Total Cost Summary

| Category | Spot / optimized | On-demand |
|---|---|---|
| EC2 compute | $140 | $849 |
| EBS storage | $86 | $86 |
| NFS server | $7 | $7 |
| Other (SQS, DDB, CW, NAT, DESeq2) | $13 | $13 |
| **Total** | **~$246** | **~$955** |

**Recommended approach**: spot instances with on-demand fallback (Mixed Instances Policy in ASG). Expected actual cost: **$250–$350** accounting for spot price variability and some on-demand fill-in.

> **Cost note**: These estimates are based on us-east-1 pricing as of early 2026. NCBI SRA data originates in us-east-1, so inbound data transfer to EC2 instances in the same region incurs no data transfer charges. Verify current spot pricing with `aws ec2 describe-spot-price-history`.

---

## 13. Testing Approach

### 13.1 Phase 1: Single-Sample Smoke Test (Day 1)

1. Launch a single r7a.2xlarge **on-demand** instance manually
2. Manually run the full pipeline for **3 SRA files** of varying sizes (small: ~500 MB, medium: ~5 GB, large: ~20 GB)
3. Verify:
   - `prefetch` successfully downloads from NCBI S3
   - `fasterq-dump` produces paired FASTQ files
   - STAR aligns and produces `ReadsPerGene.out.tab`
   - Mapping rates are in expected range (>30% for known good samples)
   - Gene count files upload to S3 correctly
   - Cleanup removes all temp files

### 13.2 Phase 2: Mini-Scale Integration Test (Day 2–3)

1. Deploy full Terraform infrastructure (SQS, DynamoDB, ASG, NFS)
2. Populate queue with **50 SRA IDs** across **3 tissues** (adipose, liver, kidney)
3. Launch **5 spot workers**
4. Verify:
   - Workers poll SQS correctly
   - DynamoDB state updates correctly
   - Early stopping triggers on known low-quality samples
   - SQS message redelivery works when a worker is terminated mid-job (manually kill one instance)
   - DLQ catches samples that fail 3 times
   - 50 gene count files appear in S3
5. Run DESeq2 normalization for the 3 tissues (if ≥10 passing samples per tissue)
6. Validate output TSV format and gene count ranges

### 13.3 Phase 3: Tissue-Scale Test (Week 1)

1. Populate queue with **400 SRA IDs** for **5 tissues**
2. Launch **20 spot workers**
3. Monitor CloudWatch dashboard for mapping rate distribution
4. Validate final DESeq2 outputs against known reference expression patterns (e.g., liver should show high expression of albumin ALB, APOB; kidney of SLC genes)
5. Check that 100–200 high-quality samples per tissue pass the mapping rate filter

### 13.4 Phase 4: Full Production Run

1. Populate queue with all 7,250 SRA IDs across 20 tissues
2. Launch 50 spot workers
3. Monitor daily:
   - Queue depth (CloudWatch)
   - Per-tissue pass rates (DynamoDB query)
   - Cost (AWS Cost Explorer)
4. Trigger DESeq2 normalization per tissue as each tissue reaches 100+ passing samples
5. Estimated wall-clock time: **28–36 hours**

### 13.5 Validation Criteria

| Check | Threshold |
|---|---|
| Mapping rate (passing samples) | ≥ 30% (target: >60% average) |
| Samples per tissue (final atlas) | 100–200 |
| DLQ depth | < 1% of total samples |
| Gene count file completeness | All genes in GTF represented (60,000+ entries) |
| DESeq2 convergence | No size factor estimation warnings |

---

## 14. Implementation Checklist

### Pre-Run Setup
- [ ] Build STAR genome index on r7a.4xlarge, upload to S3 and NFS export volume
- [ ] Build and test custom AMI with STAR 2.7.10b, SRA Toolkit, Python worker script
- [ ] Deploy Terraform infrastructure (VPC, ASG, SQS, DynamoDB, NFS server, S3 buckets)
- [ ] Populate DynamoDB and SQS with SRA IDs from NCBI metadata queries
- [ ] Configure CloudWatch alarms and dashboard

### Per-Run
- [ ] Set ASG desired capacity to 50 (or desired concurrency)
- [ ] Monitor SQS queue depth and DynamoDB completion counts
- [ ] Trigger DESeq2 jobs as tissues complete
- [ ] Verify final S3 outputs

### Post-Run
- [ ] Scale ASG to 0
- [ ] Download and archive final normalized TSV files
- [ ] Generate per-run summary report from DynamoDB (mapping rate histograms, failure counts)
- [ ] Terminate NFS server if no further runs planned
- [ ] Review DLQ contents for systematic issues

---

## 15. Summary of Key Tool Invocations

### STAR Alignment Command (production)

```bash
STAR \
  --genomeDir /mnt/star-index/GRCh38_release111 \
  --genomeLoad LoadAndKeep \
  --readFilesIn ${SRR_ID}_1.fastq.gz ${SRR_ID}_2.fastq.gz \
  --readFilesCommand zcat \
  --runThreadN 8 \
  --quantMode GeneCounts \
  --outSAMtype BAM SortedByCoordinate \
  --outSAMattributes NH HI AS NM \
  --outFileNamePrefix ${OUTDIR}/${SRR_ID}_ \
  --outTmpDir ${WORKDIR}/star_tmp \
  --limitBAMsortRAM 30000000000
```

### fasterq-dump Command

```bash
fasterq-dump \
  --split-files \
  --threads 4 \
  --temp /data/tmp \
  --outdir /data/${SRR_ID} \
  /data/${SRR_ID}/${SRR_ID}.sra
```

### STAR Index Build Command

```bash
STAR \
  --runMode genomeGenerate \
  --runThreadN 16 \
  --genomeDir /mnt/star-index/GRCh38_release111 \
  --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
  --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
  --limitGenomeGenerateRAM 120000000000
```

---

## References

- Kica P. et al., "Optimizing STAR Aligner for High Throughput Computing in the Cloud," IEEE Cluster Workshops, 2024 — source of instance type benchmarks, early stopping (19.5% savings), index size comparison (Release 108 vs 111)
- Kica P. et al., "Accelerating Cloud-Based Transcriptomics: Performance Analysis and Optimization of the STAR Aligner Workflow," ICCS 2025 — source of r7a.2xlarge selection, NFS distribution benchmark, 23% early-stopping savings, cloud architecture diagram
- Kica P. et al., "Serverless Approach to Running Resource-Intensive STAR Aligner," CCGrid 2025 — source of ECS vs EC2 cost comparison ($127 vs $96 for 1 TB dataset), EBS sizing recommendation (550 GB, GP3, 500 MiB/s)
