# Plan

## AWS-Based RNA-seq Pipeline for the Human Transcriptomics Atlas

---

## 1. Architecture Overview

The pipeline migrates a SLURM-based HPC workflow to a cloud-native AWS architecture in `us-east-1` — the same AWS region where NCBI hosts its SRA data. This co-location eliminates inter-region egress costs and maximizes download throughput from the NCBI S3 buckets.

The core design is a **pull-based worker fleet** coordinated through a job queue: EC2 spot instances in an Auto Scaling Group (ASG) poll an SQS queue for SRA accession IDs, run the full three-stage pipeline (download → align → count), upload results to S3, and record metadata in DynamoDB. An NFS server on a dedicated EC2 instance pre-loads the STAR genome index and serves it to all workers at startup. DESeq2 normalization runs as a separate final step per tissue type once all alignment jobs for that tissue are complete.

**Services used:**

| AWS Service | Role |
|---|---|
| EC2 Auto Scaling Group | Spot compute workers running the full per-sample pipeline |
| Amazon SQS | Job queue distributing SRA accession IDs to workers |
| Amazon S3 | Storage for results (gene count TSVs), logs, reference data |
| Amazon EBS (GP3) | Local ephemeral scratch storage per worker |
| Amazon DynamoDB | Sample-level job tracking, deduplication, status |
| Amazon CloudWatch | Metrics, logs, alarms |
| EC2 (NFS server) | Dedicated instance serving the pre-built STAR genome index |
| Terraform | Infrastructure-as-code deployment and teardown |

**High-level data flow:**

```
NCBI SRA (S3, us-east-1)
       │
       │ prefetch (HTTPS)
       ▼
EC2 Worker (EBS scratch, 550 GiB)
  ├─ fasterq-dump → FASTQ pair
  ├─ STAR (index loaded from NFS into RAM)
  │     └─ ReadsPerGene.out.tab
  └─ Upload count file + log → S3
       │
       ▼
S3 (count files, per tissue)
       │
       │ after all tissue samples complete
       ▼
DESeq2 on r5.xlarge → normalized TSV → S3
```

---

## 2. Pre-Pipeline Setup

### 2.1 STAR Genome Index Build (One-Time)

The STAR genome index is built once from the Ensembl GRCh38 release 111 "toplevel" FASTA and matching GTF annotation file. Release 111 produces a **29.5 GiB index** — significantly smaller and approximately 12× faster to align against than the older release 108 (85 GiB), while maintaining <1% difference in mapping rate. Using the smaller index directly reduces RAM requirements for workers, enables cheaper instance types, and cuts the index-loading initialization time per worker from ~20 minutes to ~5–10 minutes.

**Instance for index generation:** `r5.2xlarge` (8 vCPU, 64 GiB RAM, ~$0.504/hr on-demand). The 64 GiB RAM is sufficient for release 111 index generation (the older release 108 required ~168 GiB). Estimated build time: 2–4 hours.

**Command (adapted from reference scripts):**
```bash
STAR \
  --runMode genomeGenerate \
  --runThreadN 8 \
  --genomeDir /star_index \
  --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
  --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
  --limitGenomeGenerateRAM 60000000000
```

After the build:
1. Upload the index directory to S3 (`s3://atlas-reference/star_index_grch38_r111/`) for archival.
2. Copy the index to a dedicated EBS volume that will be attached to the NFS server.
3. Take an EBS snapshot of the index volume for recovery.

**One-time cost:** ~$2 (r5.2xlarge × 4h on-demand).

### 2.2 SQS Queue Population

Before launching workers, populate the SQS queue with the 7,250 SRA accession IDs:

```bash
# Python script using boto3
for srr_id in sra_accessions:
    sqs.send_message(
        QueueUrl=QUEUE_URL,
        MessageBody=json.dumps({
            "srr_id": srr_id,
            "tissue": tissue_label,
            "sra_size_gb": expected_size_gb
        }),
        MessageGroupId=tissue_label,        # for FIFO ordering by tissue
        MessageDeduplicationId=srr_id       # prevent duplicate submissions
    )
```

Use an **SQS FIFO queue** to enable deduplication via `MessageDeduplicationId`. Organize by tissue (MessageGroupId) to allow tissue-level monitoring of completion. Set the **visibility timeout to 4 hours** initially; workers extend it via `ChangeMessageVisibility` heartbeat calls every 30 minutes. This ensures that if a worker crashes mid-job (e.g., spot interruption), the message becomes visible again within 4 hours and is retried.

### 2.3 Custom AMI Build

Build a custom AMI containing all required software to minimize per-worker startup time:

- STAR 2.7.10b
- SRA Toolkit 3.0+ (`prefetch`, `fasterq-dump`)
- Python 3.x with `boto3`, `psutil`
- R with DESeq2, tximport, readr, dplyr (for DESeq2 workers)
- AWS CLI v2
- NFS client (`nfs-utils`)
- Pipeline orchestration script (Python daemon)
- CloudWatch agent

Build the AMI using EC2 Image Builder or a Packer template, tag it `atlas-worker-v1`. This avoids re-installing software at boot time and reduces worker startup to under 3 minutes (excluding NFS index loading).

### 2.4 Terraform Infrastructure

Deploy all infrastructure via Terraform for reproducibility and clean teardown:

```
modules/
  networking/       VPC, subnets, security groups
  nfs_server/       c6in.xlarge, EBS index volume, EFS alternative
  worker_asg/       Launch template, ASG, spot fleet config
  sqs/              FIFO queue, dead-letter queue
  s3/               Results bucket, lifecycle rules
  dynamodb/         Sample tracking table
  iam/              Worker instance profile, least-privilege policies
  cloudwatch/       Dashboard, alarms, log groups
```

---

## 3. Index Distribution: NFS Server

The STAR index (29.5 GiB) must be loaded into each worker's RAM before alignment can begin. Loading it from S3 directly would take 3–5 minutes with adequate bandwidth but imposes S3 GET costs and per-worker download time with no caching. The chosen approach — validated by the published experiments — is an **NFS server in the same Availability Zone as the workers**.

**NFS server instance:** `c6in.xlarge` (4 vCPU, 8 GiB RAM, up to 12.5 Gbps network). This instance serves the 29.5 GiB index to 50 concurrent workers in approximately 14 minutes, as measured in the published experiments. The server runs Amazon Linux 2 with `nfsd`, mounting an EBS GP3 volume (100 GiB, 1000 MiB/s provisioned throughput) containing the pre-built index.

**Worker mount and load procedure:**
```bash
# At instance startup (User Data script)
mkdir -p /mnt/star_index
mount -t nfs4 ${NFS_SERVER_IP}:/star_index /mnt/star_index

# STAR will read index files from the NFS mount directly into process RAM.
# Loading time: 5-10 minutes per worker.
```

STAR reads the index via mmap from the NFS-mounted path. The first worker to start triggers full read-through of the 29.5 GiB; subsequent workers may benefit from NFS server-side page cache for files already read.

**Staggered startup to prevent NFS saturation:** The Auto Scaling Group launches workers in batches of 10, with a 3-minute cooldown between batches. This prevents all 50 workers from hammering the NFS server simultaneously at t=0, which would saturate the 12.5 Gbps link (29.5 GiB × 50 = 1,475 GiB total reads at once = ~10 minutes to saturation). Staggering spreads the load and keeps each worker's load time under 10 minutes.

**Alternative considered (not selected for full scale):** EFS (Amazon Elastic File System) can serve the index to unlimited workers with automatic horizontal scaling, at approximately $0.30/GiB-month. For the 29.5 GiB index: ~$9/month. EFS throughput is burstable but may not sustain 50 concurrent reads without Provisioned Throughput mode, which adds cost. The NFS-on-EC2 approach is more cost-effective for a bounded, predictable workload. EFS is recommended if worker count scales beyond 100 or if the pipeline runs repeatedly.

**Availability Zone pinning:** All workers and the NFS server must be in the **same AZ** to avoid cross-AZ data transfer charges ($0.01/GB). The index is 29.5 GiB; loading it from another AZ would cost $0.295 per worker × 50 workers = $14.75 — avoidable by pinning.

---

## 4. Worker Resource Sizing

### 4.1 Instance Type Selection

Based on the benchmarks from the published experiments comparing memory-optimized instance types:

| Instance | vCPU | Cores | RAM (GiB) | On-demand $/hr | STAR exec (50 files) | Total cost (50 files) |
|---|---|---|---|---|---|---|
| r6a.2xlarge | 8 | 4 | 64 | $0.4536 | 8.00h | $3.63 |
| r6i.2xlarge | 8 | 4 | 64 | $0.5040 | 8.04h | $4.05 |
| **r7a.2xlarge** | 8 | 8 | 64 | $0.6086 | **5.48h** | **$3.33** |
| r7i.2xlarge | 8 | 4 | 64 | $0.5292 | 7.66h | $4.05 |

**Selected: `r7a.2xlarge`** — the AMD EPYC 9R14 (Genoa) processor provides the fastest STAR alignment due to superior single-thread performance and 8 physical cores (no SMT overhead), making it the best cost-efficiency ratio despite having a higher hourly rate than older generation instances.

**Why 64 GiB RAM is necessary:**
- STAR index in memory: 29.5 GiB
- STAR working memory during alignment: 2–4 GiB
- BAM sort buffer: skipped (see Section 6 optimization)
- fasterq-dump working memory: ~2 GiB
- OS + pipeline daemon: ~1 GiB
- Total: ~35 GiB. The 64 GiB provides comfortable headroom for alignment outliers (large FASTQ files) without OOM risk.

**STAR thread count:** 8 threads (`--runThreadN 8`), matching the 8 physical cores. The benchmarks show near-linear scaling up to 8 cores, with efficiency dropping to 72–84% at 16 threads due to memory bus saturation and SMT effects. Setting threads = physical cores is optimal.

### 4.2 EBS Storage per Worker

Each worker requires a single EBS GP3 volume:

| Storage need | Size |
|---|---|
| SRA file (max 30 GB per file) | 30 GiB |
| FASTQ pair (7.5× average expansion; 17× worst case) | up to 510 GiB |
| STAR temporary files | ~5 GiB |
| Output count files | ~10 MB (negligible) |
| OS + software | 20 GiB |
| **Total (worst case)** | **~565 GiB → provision 600 GiB** |

**Specification:** 600 GiB EBS GP3, 500 MiB/s throughput (provisioned), 3000 IOPS (default).

Provisioning 500 MiB/s (vs. the default 125 MiB/s) is essential because `fasterq-dump` is I/O-bound: it writes 7.5× the SRA file size in FASTQ output while reading the SRA file. At 500 MiB/s effective throughput, a 30 GB SRA file decompresses to FASTQ in ~8 minutes. At the default 125 MiB/s, this would take 32 minutes — a meaningful fraction of total per-sample time.

**EBS cost per worker per hour:**
- Base: 600 GiB × $0.08/GiB-month ÷ 730 h/month = $0.0658/hr
- Extra throughput: 375 MiB/s × $0.040/MiB/s-month ÷ 730 = $0.0205/hr
- **Total: ~$0.086/hr per worker**

### 4.3 Auto Scaling Group Configuration

```hcl
# Terraform (simplified)
resource "aws_autoscaling_group" "atlas_workers" {
  min_size         = 0
  max_size         = 60
  desired_capacity = 50

  mixed_instances_policy {
    instances_distribution {
      on_demand_base_capacity                  = 0
      on_demand_percentage_above_base_capacity = 0
      spot_allocation_strategy                 = "price-capacity-optimized"
    }
    launch_template {
      launch_template_specification { ... }
      overrides {
        instance_type = "r7a.2xlarge"
        weighted_capacity = 1
      }
      overrides {
        instance_type = "r7i.2xlarge"   # fallback
        weighted_capacity = 1
      }
      overrides {
        instance_type = "r6a.2xlarge"   # fallback
        weighted_capacity = 1
      }
    }
  }
}
```

Use `price-capacity-optimized` spot allocation strategy to balance lowest price with lowest interruption risk. Include `r7i.2xlarge` and `r6a.2xlarge` as fallbacks in the instance override list; these have the same 64 GiB RAM and acceptable STAR performance per the benchmarks.

---

## 5. Per-Sample Processing: Stages 1–2

Each worker runs a Python daemon that implements the following loop:

```python
# Pseudocode for worker daemon
load_star_index_from_nfs()     # blocks until STAR index is in RAM
while True:
    message = sqs_poll()       # long-poll, 20s wait
    if message is None:
        break                  # queue exhausted, shut down
    srr_id = message['srr_id']
    if dynamodb_is_processed(srr_id):
        sqs_delete(message)
        continue
    dynamodb_set_status(srr_id, 'IN_PROGRESS')
    try:
        result = process_sample(srr_id)
        dynamodb_set_status(srr_id, result.status, result.mapping_rate)
        sqs_delete(message)
    except Exception as e:
        dynamodb_set_status(srr_id, 'ERROR', str(e))
        sqs_change_visibility(message, 0)  # make immediately re-visible for retry
    finally:
        cleanup_scratch(srr_id)
```

### 5.1 Stage 1: Download and Convert

**Step 1a — SRA Download (prefetch):**
```bash
prefetch \
  --max-size 30g \
  --transport http \
  --output-file /data/sra/${SRR}.sra \
  ${SRR}
```

The `--transport http` flag instructs prefetch to use HTTPS to access NCBI's AWS-hosted SRA files (S3, us-east-1), rather than routing through NCBI's external network. This maximizes download speed (typically 1–3 Gbps between AWS services in the same region) and avoids inter-network latency.

**Step 1b — FASTQ Conversion (fasterq-dump):**
```bash
fasterq-dump \
  --threads 8 \
  --split-files \
  --outdir /data/fastq/${SRR}/ \
  --temp /data/tmp/${SRR}/ \
  /data/sra/${SRR}.sra
```

`--split-files` produces `${SRR}_1.fastq` and `${SRR}_2.fastq` for paired-end reads. fasterq-dump is multi-threaded and I/O-intensive; the 500 MiB/s EBS throughput is the bottleneck. After conversion, the SRA file is deleted to reclaim disk space before the larger FASTQ files are written in full.

**Disk lifecycle during Stage 1:**
```
t0: SRA file written (up to 30 GiB)
t1: fasterq-dump writes FASTQ files (up to 510 GiB) while reading SRA
t2: SRA file deleted → net peak usage = FASTQ size only
```

This sequential delete-after-conversion is important for disk management. Peak disk usage is the FASTQ pair alone, not FASTQ + SRA simultaneously (fasterq-dump streams from SRA while writing FASTQ).

### 5.2 Stage 2: STAR Alignment

**STAR command for bulk paired-end RNA-seq (--quantMode GeneCounts):**
```bash
STAR \
  --runMode alignReads \
  --runThreadN 8 \
  --genomeDir /mnt/star_index \
  --readFilesIn /data/fastq/${SRR}/${SRR}_1.fastq \
                /data/fastq/${SRR}/${SRR}_2.fastq \
  --quantMode GeneCounts \
  --outSAMtype None \
  --outFileNamePrefix /data/star_output/${SRR}/ \
  --outTmpDir /data/tmp/${SRR}/star_tmp/
```

Key parameter choices:
- **`--outSAMtype None`**: Skips BAM/SAM output entirely. Since only gene-level counts (`ReadsPerGene.out.tab`) are needed for DESeq2, generating and sorting a BAM file is unnecessary. This eliminates BAM sorting (which requires 1–20 GiB of RAM and significant I/O) and saves up to 20 GiB of EBS space per sample, reducing EBS throughput pressure and alignment wall-clock time.
- **`--quantMode GeneCounts`**: Produces `ReadsPerGene.out.tab` (4 columns: gene ID, unstranded count, strand-1 count, strand-2 count). This file is the direct input to DESeq2.
- **`--runThreadN 8`**: Matches the 8 physical cores of r7a.2xlarge. Near-linear scaling validated up to 8 threads in benchmarks.
- **`--genomeDir /mnt/star_index`**: Points to the NFS-mounted index, already loaded into RAM at worker startup.

**Output files used downstream:**
- `/data/star_output/${SRR}/ReadsPerGene.out.tab` → uploaded to S3
- `/data/star_output/${SRR}/Log.final.out` → alignment summary (mapping rate) → uploaded to S3
- `/data/star_output/${SRR}/Log.progress.out` → read by early stopping monitor

After uploading outputs, all local FASTQ and STAR output files are deleted immediately to free EBS space for the next sample.

---

## 6. Quality Filtering: Early Stopping

The STAR aligner writes intermediate progress to `Log.progress.out`, including the current mapping rate as a percentage. This enables early termination of low-quality or misidentified samples (e.g., non-human data that passed metadata filtering, single-cell data mislabeled as bulk RNA-seq) before the full alignment completes.

**Implementation:** A background Python thread monitors `Log.progress.out` while STAR runs in a subprocess:

```python
def early_stopping_monitor(star_pid, progress_log_path, threshold=0.30, check_after_pct=0.10):
    while star_process.is_running():
        time.sleep(30)
        stats = parse_progress_log(progress_log_path)
        if stats.pct_reads_processed >= check_after_pct:
            if stats.mapping_rate < threshold:
                os.kill(star_pid, signal.SIGKILL)
                return 'EARLY_STOPPED', stats.mapping_rate
    return 'COMPLETED', stats.mapping_rate
```

**Threshold parameters (configurable):**
- `check_after_pct = 0.10`: Begin evaluating after 10% of reads are processed. Validated in published experiments as sufficient for reliable prediction.
- `mapping_rate_threshold = 0.30`: Abort if mapping rate is below 30%. This setting targets the Transcriptomics Atlas use case (standard mRNA bulk sequencing), where high mapping rates are expected. Samples with mapping rates below 30% are likely non-human, degraded, or wrong library type.

**Impact:** Early stopping eliminates approximately 19.5–23% of total STAR compute time across the full dataset, based on experimental results with this specific dataset. The savings come from terminating single-cell data mislabeled as bulk (these tend to have very low bulk mapping rates) and non-human contamination early in alignment.

**Post-alignment quality filter:** Even for samples that complete alignment, a final check on `Log.final.out` rejects samples with a mapping rate below 30%. These are marked `FAILED_QC` in DynamoDB and excluded from DESeq2 input.

**DynamoDB sample status model:**

| Status | Meaning |
|---|---|
| `QUEUED` | In SQS, not yet started |
| `IN_PROGRESS` | Worker has claimed the job |
| `COMPLETED` | Aligned, counts uploaded to S3 |
| `EARLY_STOPPED` | Aborted (low mapping rate at 10% reads) |
| `FAILED_QC` | Completed but final mapping rate < 30% |
| `ERROR` | Download or tool failure, will retry |
| `SKIPPED` | Duplicate (already processed) |

Target: 100–200 `COMPLETED` samples per tissue. Up to 400 samples are queued per tissue to account for expected rejection rates.

---

## 7. Stage 3: DESeq2 Normalization

DESeq2 normalization runs **once per tissue type** after all alignment jobs for that tissue are complete (i.e., no more `IN_PROGRESS` records in DynamoDB for that tissue, and at least 100 `COMPLETED` samples available).

This can be triggered automatically: a CloudWatch Event or Step Functions state machine polls DynamoDB per-tissue completion status every 30 minutes and launches a DESeq2 job when the tissue is ready.

**DESeq2 instance:** `r5.xlarge` (4 vCPU, 32 GiB RAM, $0.252/hr on-demand). For 200 samples × ~33,000 genes, the count matrix fits easily in 32 GiB. On-demand is used (not spot) because DESeq2 runs for only 15–30 minutes per tissue and interruption would require restarting the R session.

**DESeq2 workflow (R script, adapted from reference):**

```r
library(DESeq2)
library(readr)
library(dplyr)

tissue <- Sys.getenv("TISSUE")
s3_prefix <- paste0("s3://atlas-results/counts/", tissue, "/")

# Download count files from S3
system(paste("aws s3 sync", s3_prefix, "/tmp/counts/"))

# Load all ReadsPerGene.out.tab files (column 2 = unstranded counts)
sample_dirs <- list.dirs("/tmp/counts", recursive=FALSE)
count_list <- lapply(sample_dirs, function(d) {
  tab <- read.table(file.path(d, "ReadsPerGene.out.tab"),
                    skip=4, col.names=c("gene_id","unstranded","fwd","rev"))
  tab$unstranded
})
genes <- read.table(file.path(sample_dirs[1], "ReadsPerGene.out.tab"),
                    skip=4)[,1]
count_matrix <- do.call(cbind, count_list)
rownames(count_matrix) <- genes
colnames(count_matrix) <- basename(sample_dirs)

# Filter: require at least 1 count in >50% of samples
keep <- rowSums(count_matrix > 0) > ncol(count_matrix) * 0.5
count_matrix <- count_matrix[keep, ]

# DESeq2 normalization (no experimental design: ~1 for atlas baseline)
coldata <- data.frame(row.names=colnames(count_matrix), tissue=tissue)
dds <- DESeqDataSetFromMatrix(countData=count_matrix,
                              colData=coldata, design=~1)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized=TRUE)

# Export
output_file <- paste0("/tmp/", tissue, "_normalized_counts.tsv")
write.table(normalized_counts, file=output_file, sep="\t",
            quote=FALSE, col.names=NA)
system(paste("aws s3 cp", output_file,
             paste0("s3://atlas-results/normalized/", tissue, "_normalized_counts.tsv")))
```

The `skip=4` in `read.table` skips the first 4 lines of `ReadsPerGene.out.tab` which contain unmapped/multimapper aggregate counts, not per-gene rows.

**DESeq2 parallelism:** All 20 tissue DESeq2 jobs can run in parallel on 20 separate `r5.xlarge` instances, completing the normalization phase in under 30 minutes total.

---

## 8. Pipeline Orchestration

### 8.1 Job Scheduling

Jobs are orchestrated through SQS pull-based scheduling: workers are autonomous and self-scheduling. No central scheduler is needed. The SQS queue provides:

- **Durability**: Messages persist until explicitly deleted after successful processing
- **Deduplication**: FIFO queue with `MessageDeduplicationId` = SRR accession prevents duplicate submissions
- **Retry semantics**: Messages become re-visible after visibility timeout expires (e.g., worker crash)
- **Tissue-level tracking**: `MessageGroupId` = tissue label enables per-tissue completion detection

### 8.2 Stage Dependencies

```
[Build STAR index] → [Populate SQS] → [Launch NFS server] → [Launch worker ASG]
                                                                      │
                                    ┌─────────────────────────────────┘
                                    │ (per-sample, parallel across 50 workers)
                                    ▼
                          [prefetch → fasterq-dump → STAR → upload to S3]
                                    │
                      [DynamoDB: mark COMPLETED]
                                    │
                     [CloudWatch/StepFunctions: check per-tissue completion]
                                    │
                          [DESeq2 job launched per tissue]
                                    │
                          [Normalized TSV → S3]
```

### 8.3 Auto Scaling Policy

Scale the ASG based on the **SQS queue depth**:

```
Scale out: if ApproximateNumberOfMessagesVisible > 50, target desired = 50
Scale in:  if ApproximateNumberOfMessagesVisible < 10, scale down
Cooldown:  10 minutes (allow index loading before evaluating scale)
```

Use a **Target Tracking policy** on `ApproximateNumberOfMessagesVisible` divided by the number of instances in service, targeting 1 message per instance (each worker processes one file at a time).

### 8.4 DynamoDB Schema

```
Table: atlas_sample_tracking
PK: srr_id (String)
SK: tissue (String)

Attributes:
  status: String         (QUEUED | IN_PROGRESS | COMPLETED | FAILED_QC | ERROR | EARLY_STOPPED)
  worker_id: String      (EC2 instance ID)
  mapping_rate: Number   (final or early-stopped rate)
  download_time_s: Number
  alignment_time_s: Number
  timestamp_start: String (ISO 8601)
  timestamp_end: String
  s3_count_key: String   (path to count file in S3)
  error_msg: String      (if ERROR)
```

Use DynamoDB conditional writes (`condition_expression="attribute_not_exists(status)"` or `status = QUEUED`) to prevent two workers from claiming the same sample in a race condition.

---

## 9. Error Handling

### 9.1 Download Failures (prefetch)

- **Cause**: Network timeout, NCBI rate-limiting, SRA file unavailable.
- **Detection**: prefetch non-zero exit code.
- **Action**: Mark `ERROR` in DynamoDB, call `ChangeMessageVisibility(0)` to immediately re-queue for retry. After 3 retries (tracked in DynamoDB `retry_count`), move to a **SQS Dead Letter Queue (DLQ)** and mark `PERMANENTLY_FAILED`. Retry window: up to 3 attempts with 30-minute backoff.

### 9.2 Low Mapping Rate (Early Stopping)

- **Cause**: Non-human data, single-cell data mislabeled as bulk, severely degraded RNA.
- **Detection**: Mapping rate < 30% after 10% of reads processed.
- **Action**: Kill STAR subprocess, delete FASTQ files, mark `EARLY_STOPPED` in DynamoDB with the mapping rate recorded. Upload the partial `Log.progress.out` to S3 for audit. Do **not** re-queue — this is a data quality rejection, not a transient error.

### 9.3 Spot Instance Interruption

- **Detection**: EC2 spot interruption notice (2-minute warning via instance metadata at `http://169.254.169.254/latest/meta-data/spot/termination-time`). The pipeline daemon polls this endpoint every 30 seconds.
- **Action**: On receiving interruption notice:
  1. Kill STAR/fasterq-dump processes.
  2. Call `ChangeMessageVisibility(0)` to immediately re-queue the current SRA ID.
  3. Set DynamoDB status back to `QUEUED`.
  4. Clean up local scratch files.
  5. Allow instance to terminate gracefully.
- The message is picked up by another worker within seconds.

### 9.4 Out-of-Disk Errors

- **Cause**: FASTQ expansion exceeding 600 GiB for very large outlier files (>35 GB SRA with high expansion ratio).
- **Detection**: Disk space monitor in pipeline daemon (checks available space every 60 seconds during fasterq-dump).
- **Action**: If available space drops below 20 GiB, kill fasterq-dump, clean up, mark the sample `SKIPPED_TOO_LARGE` in DynamoDB. These are edge cases (the dataset is filtered to 200MB–30GB SRA files, and 97% are under 10 GB per the published size distribution).

### 9.5 STAR OOM / Crash

- **Cause**: Pathological FASTQ files requiring more STAR working memory than available.
- **Detection**: STAR non-zero exit code or OOM-kill signal.
- **Action**: Mark `ERROR`, re-queue once. If second attempt fails, mark `PERMANENTLY_FAILED`.

### 9.6 DynamoDB Deduplication

Before processing any SRA ID, the worker performs an atomic conditional write to DynamoDB to claim the job. If two workers race on the same ID (e.g., due to SQS at-least-once delivery or a long visibility timeout expiry), only one will succeed in the conditional write; the other will abort processing immediately and re-poll the queue. This prevents duplicate processing and double-charging.

---

## 10. Data Flow and Storage Lifecycle

### 10.1 File Lifecycle Per Sample

```
Worker EBS (600 GiB scratch):
├── /data/sra/${SRR}.sra          [written at prefetch, deleted after fasterq-dump]
├── /data/fastq/${SRR}/${SRR}_1.fastq  [written at fasterq-dump, deleted after STAR]
├── /data/fastq/${SRR}/${SRR}_2.fastq  [written at fasterq-dump, deleted after STAR]
├── /data/star_output/${SRR}/
│   ├── ReadsPerGene.out.tab      [uploaded to S3, then deleted]
│   ├── Log.final.out             [uploaded to S3, then deleted]
│   └── Log.progress.out          [read by monitor, uploaded to S3, then deleted]
└── /data/tmp/${SRR}/             [STAR temp dir, deleted after STAR]
```

**Invariant**: Only one sample's files exist on disk at any time. Strict sequential cleanup after upload ensures the 600 GiB EBS volume is never more than ~80% utilized.

### 10.2 S3 Organization

```
s3://atlas-results/
├── counts/
│   └── {tissue}/
│       └── {SRR}/
│           ├── ReadsPerGene.out.tab
│           ├── Log.final.out
│           └── Log.progress.out
├── normalized/
│   └── {tissue}_normalized_counts.tsv
└── logs/
    └── {SRR}_pipeline.log
```

Apply **S3 lifecycle rules** to the `counts/` prefix: transition to S3 Intelligent-Tiering after 30 days. The normalized matrices in `normalized/` are the primary output and should be retained in S3 Standard. Raw count files may be archived or deleted after DESeq2 normalization completes, depending on storage budget.

### 10.3 S3 Estimated Storage

| Data | Volume | S3 Standard cost/month |
|---|---|---|
| Count files (50 MB/sample × 7250) | ~362 GB | $8.33 |
| Logs (5 MB/sample × 7250) | ~36 GB | $0.83 |
| Normalized matrices (20 tissues × ~500 MB) | ~10 GB | $0.23 |
| **Total** | **~408 GB** | **~$9.39/month** |

---

## 11. Cost Estimation

All prices are AWS us-east-1, March 2026 public rates. Spot prices are estimated at 65–70% discount from on-demand, consistent with historical r7a-family spot pricing.

### 11.1 Compute: Alignment Workers

Benchmark basis: 1000 files processed in 138.6 total worker-hours on r7a.2xlarge (from published experiment).

- Per-file average: 138.6h / 1000 = **0.1386 worker-hours/file**
- 7250 files total worker-hours (no early stopping): 7250 × 0.1386 = **1,005 worker-hours**
- With 23% early stopping savings: 1,005 × 0.77 = **774 worker-hours**
- Wall-clock with 50 concurrent workers: 774 / 50 = **~15.5 hours**

| Pricing model | Rate | Total compute cost |
|---|---|---|
| On-demand r7a.2xlarge | $0.6086/hr | $471 |
| **Spot r7a.2xlarge (est. 65% discount)** | **~$0.21/hr** | **$163** |

### 11.2 Storage: EBS Volumes

- Per worker: 600 GiB GP3 base ($0.0658/hr) + 375 MiB/s extra throughput ($0.0205/hr) = $0.0863/hr
- Total: 774 worker-hours × $0.0863 = **$67**

### 11.3 Index Server (NFS)

- c6in.xlarge on-demand: $0.216/hr × 16h wall-clock = **$3.50**

### 11.4 One-Time Index Build

- r5.2xlarge on-demand: $0.504/hr × 3h = **$1.50**

### 11.5 DESeq2 Normalization

- 20 × r5.xlarge on-demand × 30 min = 20 × $0.252/hr × 0.5h = **$2.52**

### 11.6 S3 Storage and Operations

- Storage (one month): $9.39
- PUT requests (7250 uploads × 3 files): negligible ($0.01)
- **~$10**

### 11.7 Other Services

| Service | Cost |
|---|---|
| CloudWatch (metrics, logs, dashboard) | $10 |
| SQS (7250 messages × sends/receives) | $0.01 |
| DynamoDB (7250 writes + 14,500 reads) | $0.10 |
| Data transfer (within us-east-1, same AZ) | $0 |
| NFS cross-AZ (if avoided by AZ pinning) | $0 |

### 11.8 Total Cost Summary

| Component | Cost |
|---|---|
| EC2 Spot workers (alignment) | $163 |
| EBS GP3 (600 GiB per worker) | $67 |
| NFS index server | $4 |
| Index build (one-time) | $2 |
| DESeq2 compute | $3 |
| S3 storage + operations | $10 |
| CloudWatch, SQS, DynamoDB | $10 |
| Spot interruption retry overhead (~5%) | $13 |
| **Total (spot pricing)** | **~$272** |
| Total (on-demand pricing, no spot) | **~$560** |

**Cost per sample processed:** ~$0.038 (spot) to ~$0.077 (on-demand).

**Savings vs. naive on-demand approach:** ~$288 saved by using spot instances. The pipeline is tolerant of spot interruptions through the SQS re-queue mechanism, making spot highly appropriate.

---

## 12. Testing Approach

Testing proceeds in three stages, each validating correctness before scaling to the next:

### 12.1 Stage 0: Unit Tests (Local / Single Instance)

Before deploying to AWS, validate each pipeline component in isolation:

1. **prefetch + fasterq-dump**: Run on 5 known SRR IDs (covering small, medium, large files). Verify paired FASTQ files are produced, sizes are consistent with expected expansion.
2. **STAR alignment**: Run on pre-downloaded FASTQ pair. Verify `ReadsPerGene.out.tab` has the correct format (skip first 4 rows, gene IDs match GTF), `Log.final.out` shows expected mapping rates for known-good samples.
3. **Early stopping**: Use a known low-mapping-rate sample (single-cell mislabeled data). Verify the monitor correctly triggers SIGKILL at the appropriate threshold.
4. **DynamoDB writes**: Confirm status transitions, conditional write race conditions.
5. **DESeq2 script**: Run on a subset (10 samples, 1 tissue). Verify normalized count matrix dimensions and that `estimateSizeFactors` converges.

### 12.2 Stage 1: Small-Scale AWS Test (10 Samples, 3 Tissues)

Deploy full infrastructure via Terraform. Select 10 SRA IDs: 3–4 per tissue from 3 tissue types (adipose tissue, liver tissue, kidney cells), covering a range of file sizes (small: <1 GB, medium: 2–5 GB, large: >10 GB).

**Validation checklist:**
- [ ] All 10 samples downloaded and converted successfully
- [ ] STAR alignment completes with mapping rates > 70% for known-good samples
- [ ] `ReadsPerGene.out.tab` uploaded to correct S3 path per tissue
- [ ] DynamoDB shows `COMPLETED` for all 10 samples
- [ ] CloudWatch metrics show worker CPU, memory, EBS IOPS in expected ranges
- [ ] DESeq2 runs on 3-tissue subsets and produces valid TSV matrices
- [ ] One artificially injected "bad" sample (low mapping rate) is correctly early-stopped
- [ ] Simulate spot interruption (via EC2 API): verify message re-queued, sample reprocessed successfully

**Benchmark at this stage:** Record per-sample wall-clock time, disk peak usage, and mapping rates. Compare against reference experiment data (average 0.1386 worker-hours per file). Deviations > 20% indicate a configuration problem.

### 12.3 Stage 2: Medium-Scale Test (100 Samples, 5 Tissues)

Scale to 100 SRA IDs across 5 tissue types. Launch 10 concurrent workers.

**Validation additions:**
- [ ] Verify NFS server is not saturated during simultaneous index load across 10 workers
- [ ] Verify ASG scaling behavior (scales up to 10, scales down when queue empty)
- [ ] End-to-end wall-clock time matches prediction (100 files / 10 workers × 0.107h = ~1h)
- [ ] Monitor S3 costs: ensure lifecycle rules are applied correctly
- [ ] Verify per-tissue completion detection triggers DESeq2 job correctly

### 12.4 Stage 3: Full-Scale Production Run (7,250 Samples, 20 Tissues)

After Stage 2 validation, run the full dataset:

- Pre-populate SQS with all 7,250 accession IDs
- Launch 50-worker ASG
- Monitor via CloudWatch dashboard:
  - Queue depth (should decrease at ~50 samples/worker/day rate)
  - Worker CPU utilization (should be ~90% during STAR, low during prefetch)
  - DynamoDB `COMPLETED` count per tissue (monitor for uneven tissue completion)
  - Error rate (DLQ message count should be < 2% of total)
- Estimated wall-clock: ~16–18 hours (including startup and DESeq2)

**Go/no-go criteria after 10% of files processed (725 samples):**
- Error rate < 5%
- Early stopping rate < 25% (consistent with expected data quality)
- Average mapping rate for completed samples > 70%
- Cost-per-sample within 20% of estimate

---

## 13. Performance Analysis, Bottlenecks, and Scalability

### 13.1 Expected Time Behavior

| Phase | Duration | Parallelism |
|---|---|---|
| Infrastructure provisioning (Terraform) | 5–8 min | — |
| NFS server ready | 2 min | — |
| Worker ASG scale-out (50 instances, staggered) | 10–15 min | 5 batches of 10 |
| STAR index load per worker (NFS → RAM) | 5–10 min | per worker |
| Full alignment phase (7250 files, 50 workers) | ~15.5 hours | 50 parallel |
| DESeq2 normalization (20 tissues in parallel) | 20–30 min | 20 parallel |
| **Total wall-clock (end-to-end)** | **~17–18 hours** | |

### 13.2 Identified Bottlenecks

**Bottleneck 1: NFS Server Bandwidth at Mass Startup**

When 50 workers launch simultaneously and begin loading the 29.5 GiB index, the c6in.xlarge NFS server's 12.5 Gbps link is shared across all workers. Theoretical saturation time: 29.5 GiB × 50 workers ÷ 12.5 Gbps ≈ 16 minutes. The staggered launch mitigates this to ~8–10 minutes per worker observed load time.

**Risk**: If more than 50 workers are ever launched (e.g., due to ASG misconfiguration), the NFS server becomes the sole bottleneck and load times grow super-linearly. **Ceiling: 50 workers per NFS c6in.xlarge.**

**Mitigation options for larger scale:**
- Upgrade to `c6in.4xlarge` (50 Gbps network) → supports ~200 workers
- Use Amazon EFS with Provisioned Throughput → unlimited workers, at higher cost
- Pre-copy index to worker's local EBS at launch (adds 5 minutes startup, eliminates NFS at runtime) — use S3 as source with Transfer Acceleration

**Bottleneck 2: fasterq-dump I/O Throughput**

fasterq-dump is the most I/O-intensive step: it reads the SRA file and writes the FASTQ pair simultaneously. With 500 MiB/s EBS throughput, a 10 GB SRA file (expanding to ~75 GB FASTQ) takes approximately 2.5 minutes. A 30 GB file takes ~7.5 minutes.

At the default 125 MiB/s EBS throughput, these times quadruple: a 30 GB file would take 30 minutes just for conversion. The provisioned throughput is non-negotiable for time efficiency, though it adds ~$20/worker per 15-hour run.

**Missing benchmark**: There is no published measurement of fasterq-dump throughput as a function of SRA file size and FASTQ expansion ratio in this exact configuration. Before the full-scale run, measure fasterq-dump I/O during Stage 2 testing to validate the 500 MiB/s assumption is sufficient and that fasterq-dump itself is not CPU-bound.

**Bottleneck 3: NCBI SRA Download Rate**

prefetch accesses SRA files from NCBI's AWS S3 bucket. In us-east-1, HTTPS speeds to these buckets typically reach 1–3 Gbps. For a 10 GB SRA file, download completes in 27–80 seconds. This is not the primary bottleneck for typical files, but could be rate-limited by NCBI if 50 workers are simultaneously fetching files at maximum speed.

**Missing benchmark**: The NCBI SRA concurrent download rate limit for cloud clients in us-east-1 is not publicly documented. Monitor HTTP 503/429 errors from prefetch during Stage 2 to characterize any rate limiting. If rate limiting is observed, add exponential backoff in the retry logic.

**Bottleneck 4: Spot Interruption Rate for r7a.2xlarge**

Spot interruption rates vary by instance type and AZ. The r7a family is relatively new; historical interruption rates may be higher than for more established r6a or r5 families. During Stage 2, monitor spot interruption frequency and ECS Spot interruption notices.

If interruption rates are > 10%, switch to a combination of on-demand base (10 instances) + spot for the remainder, or expand the instance type list to include r6a.2xlarge and r6i.2xlarge as fallbacks.

**Bottleneck 5: STAR Alignment Time for Large Files**

For a 30 GB SRA file expanding to ~225 GB FASTQ, STAR alignment at 8 threads may take 4–6 hours. During this time, the SQS visibility timeout must be extended via heartbeat. If the heartbeat process fails (Python daemon crash), the message becomes visible after the initial timeout and another worker begins the same alignment. This wastes compute.

**Mitigation**: Use a separate heartbeat thread that runs independently of the main pipeline thread, with exception handling and logging. Set the initial visibility timeout to 4 hours (well above median alignment time of ~8 minutes per million spots), and extend by 2 hours every 90 minutes for large files.

**Bottleneck 6: Per-Tissue Sample Balance**

Some tissues may have many more SRA samples available in NCBI than others, creating queue depth imbalance. If lymphocytes (high data availability) queues thousands of jobs and retina (low availability) queues only 200, the workers will exhaust the retina queue early and begin processing lymphocytes only. DESeq2 for retina could start while lymphocyte workers are still running.

**Mitigation**: Sort the SQS population to interleave tissues evenly, or use separate queues per tissue with weighted polling. Monitor per-tissue completion in DynamoDB and alert if any tissue falls below 100 `COMPLETED` samples when the overall queue is < 10% remaining.

### 13.3 Scalability Ceilings

| Dimension | Current design ceiling | Mitigation for larger scale |
|---|---|---|
| Worker count | ~50 (NFS bandwidth) | Upgrade NFS instance or switch to EFS |
| Total files | No practical ceiling (SQS holds millions of messages) | — |
| Tissue types | 20 (current) | Add more tissues, more DESeq2 jobs |
| Per-tissue samples | 400 queued, 200 target | Increase as needed by adjusting SQS population |
| DESeq2 sample count | ~1000 samples comfortably in 32 GiB | Use r5.4xlarge (128 GiB) for >2000 samples |
| STAR index size | 29.5 GiB (release 111) | Release 111 is current; future releases may grow |

### 13.4 Resource Utilization Profile

**Per-worker CPU utilization over a typical sample cycle:**

| Phase | Duration | CPU% | EBS IOPS | RAM (GiB) |
|---|---|---|---|---|
| prefetch (download) | 0.5–8 min | 10–20% | 200–500 | 2 |
| fasterq-dump (convert) | 2–30 min | 70–90% | 2000–3000 | 4 |
| STAR loading (from NFS) | 5–10 min | 20–30% | low | 30→64 (loading) |
| STAR alignment | 5 min–6 hr | 90–100% | 500–1000 | 35–40 |
| S3 upload (results) | < 1 min | 5% | 100 | 35 |
| Cleanup + next SQS poll | < 1 min | 5% | 500 | 5 |

The worker is CPU-bound during STAR alignment (90–100% of 8 cores). The EBS IOPS budget of 3000 is not saturated during alignment (STAR reads the index from RAM, not disk). During fasterq-dump, disk I/O is the bottleneck. These phases do not overlap, so there is no resource contention within a single worker.

**STAR is not disk I/O-bound during alignment** (the index is in RAM after loading). The EBS volume is only heavily used during fasterq-dump. This means EBS IOPS provisioning at 3000 is appropriate — higher provisioned IOPS would not accelerate the alignment phase.

### 13.5 Missing Benchmarks to Collect Before Full-Scale Run

1. **fasterq-dump throughput vs. SRA file size**: Measure actual MB/s from SRA file download + FASTQ write at various file sizes (1 GB, 5 GB, 15 GB, 30 GB).
2. **NCBI concurrent download rate limit**: Test prefetch with 10, 25, 50 simultaneous workers pulling different SRA IDs. Look for HTTP 503 responses or throughput degradation.
3. **NFS load time with 50 workers at staggered intervals**: Measure actual per-worker index load time with 10-batch staggered launch.
4. **Spot interruption rate for r7a.2xlarge in us-east-1**: Measure during Stage 2 over 24 hours to estimate risk.
5. **Early stopping false-positive rate**: Estimate the fraction of valid bulk RNA-seq samples incorrectly terminated (mapping rate drops temporarily at 10% before recovering). This should be near zero but should be verified.
6. **DESeq2 runtime vs. sample count**: Measure DESeq2 normalization time for 50, 100, 150, 200 samples to ensure r5.xlarge is adequate.

---

## 14. Monitoring and Observability

### 14.1 CloudWatch Dashboard

A single CloudWatch dashboard provides real-time visibility:

- **Queue depth** (`ApproximateNumberOfMessagesVisible`): Overall pipeline progress
- **Samples completed** (from DynamoDB via Lambda-triggered metric): Per tissue and total
- **Worker CPU utilization** (average across ASG): Should be ~85% during active processing
- **EBS throughput** (per worker): Validates fasterq-dump performance
- **Early stopping rate** (custom metric, emitted by pipeline daemon): Should be ~20–25%
- **Error rate** (DLQ message count over time): Alert if > 5%
- **Spot interruption count**: Alert if > 10% of workers interrupted in 1-hour window

### 14.2 Alerting

| Alert | Trigger | Action |
|---|---|---|
| Error rate high | DLQ > 50 messages in 30 min | Investigate prefetch/fasterq-dump failures |
| Early stopping rate anomalous | > 40% or < 5% | Check data quality / threshold tuning |
| Worker utilization low | ASG CPU < 50% for 30 min | Check if workers are stalled on NFS load or SQS empty |
| NFS server high CPU | c6in.xlarge CPU > 80% | Consider upgrading or staggering further |
| Tissue stuck | No COMPLETED samples in tissue for 2 hours | Check DynamoDB for all-ERROR tissue |

---

## 15. Infrastructure-as-Code and Deployment

All infrastructure is defined in Terraform. The complete deployment and teardown cycle:

```bash
# 1. Build AMI (one-time, using Packer)
packer build worker-ami.pkr.hcl

# 2. Build STAR index (one-time, manual)
terraform apply -target=module.index_builder
# ... wait for completion, snapshot EBS ...

# 3. Deploy full infrastructure
terraform apply

# 4. Populate SQS queue
python3 populate_queue.py --tissue-list tissues_list.txt --sra-metadata sra_metadata.tsv

# 5. Monitor (CloudWatch dashboard URL output by Terraform)

# 6. Tear down workers when complete
terraform apply -var="worker_desired_capacity=0"

# 7. Run DESeq2 (triggered automatically or manually)
python3 trigger_deseq2.py --tissues completed_tissues.txt

# 8. Full teardown (retain S3 and DynamoDB)
terraform destroy -target=module.worker_asg -target=module.nfs_server
```

Separate Terraform workspaces for `dev` (reduced scale, on-demand), `staging` (10 workers, mixed), and `prod` (50 workers, spot) allow environment isolation without duplicating configuration.

---

## Summary

This plan describes a cost-efficient, scalable, and operationally robust pipeline for processing 7,250 RNA-seq samples from NCBI SRA into a 20-tissue human Transcriptomics Atlas on AWS.

**Key design decisions and their justifications:**

| Decision | Rationale |
|---|---|
| r7a.2xlarge spot workers | Best STAR cost-efficiency (AMD EPYC 9R14, 8 physical cores, 64 GiB RAM); validated by published benchmarks |
| STAR Ensembl release 111 index | 12× faster alignment, 65% smaller index (29.5 GiB vs. 85 GiB), <1% accuracy difference |
| `--outSAMtype None` | Skips BAM generation/sorting; only gene counts needed; saves disk space, RAM, and I/O |
| NFS-on-EC2 for index distribution | Simpler and cheaper than EFS for ≤50 workers; c6in.xlarge validated to serve 50 workers in 14 min |
| SQS pull-based scheduling | No central scheduler; fault-tolerant; trivially scales with worker count |
| Early stopping at 10% reads, 30% threshold | Eliminates ~23% of compute waste on misidentified/low-quality samples |
| EBS GP3 with provisioned 500 MiB/s | Required for fasterq-dump I/O performance; bottleneck without it |
| DynamoDB conditional writes | Prevents duplicate processing in at-least-once SQS delivery model |
| Spot with multi-instance-type fallback | 65% cost reduction; r7i.2xlarge and r6a.2xlarge as fallbacks for availability |

**Estimated total cost: ~$272 (spot) to ~$560 (on-demand) for the full 7,250-sample dataset.**

**Estimated wall-clock time: ~17–18 hours from queue population to final normalized TSV outputs.**
