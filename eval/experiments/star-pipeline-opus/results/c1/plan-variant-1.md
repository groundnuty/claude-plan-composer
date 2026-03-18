# Plan

## AWS-Based RNA-seq Pipeline for Building a Human Transcriptomics Atlas

This plan describes the design and implementation of a scalable, cost-efficient AWS pipeline that processes ~7,250 publicly available RNA-seq samples from the NCBI Sequence Read Archive (SRA) into uniformly normalized gene expression matrices covering 20 human tissue types.

---

## 1. Architecture Overview

The pipeline follows a cloud-native architecture validated by prior work (Kica et al., 2025) with the following AWS services:

| Component | AWS Service | Role |
|---|---|---|
| Job queue | **Amazon SQS** | Distributes SRA IDs to workers; decouples submission from processing |
| Compute workers | **EC2 Spot Instances** (AutoScaling Group) | Run the per-sample pipeline (download, align, count) |
| STAR index distribution | **NFS on a dedicated EC2 instance** (or Amazon EFS) | Serves the 29.5 GiB STAR genome index to all workers |
| Results storage | **Amazon S3** | Stores gene count files, normalized matrices, and logs |
| Metadata / tracking | **Amazon DynamoDB** | Records per-sample status, metrics, mapping rates; prevents reprocessing |
| Monitoring | **Amazon CloudWatch** | Instance metrics, custom alarms for queue depth and error rates |
| Infrastructure-as-Code | **Terraform** | Reproducible deployment of all resources |

### Architecture Diagram (logical)

```
                                    ┌──────────────┐
                                    │ NFS Instance  │
                                    │ (STAR index)  │
                                    └──────┬───────┘
                                           │ NFS mount
┌──────────┐    ┌─────────┐    ┌───────────┴───────────┐    ┌─────────┐
│ NCBI SRA │    │   SQS   │───▶│  EC2 Spot Workers     │───▶│   S3    │
│ (us-east-1)│  │  Queue  │    │  (AutoScaling Group)  │    │ Bucket  │
└──────────┘    └─────────┘    │  r7a.2xlarge × 50     │    └─────────┘
                               └───────────┬───────────┘
                                           │
                                    ┌──────┴───────┐
                                    │  DynamoDB    │
                                    │  (metadata)  │
                                    └──────────────┘
```

All resources are deployed in **us-east-1** to colocate with the NCBI SRA data hosted on AWS, minimizing data transfer costs and download latency.

---

## 2. Pipeline Stages — Detailed Design

### 2.1 Stage 0: Preparation (one-time)

#### 2.1.1 Build the STAR genome index

Build the index once on a high-memory instance (e.g., `r7a.4xlarge`, 16 vCPU, 128 GiB RAM):

```bash
STAR --runThreadN 8 \
     --runMode genomeGenerate \
     --genomeDir /data/star_index \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
     --limitGenomeGenerateRAM 120000000000
```

**Key decisions:**
- Use **Ensembl release 111** of the GRCh38 toplevel genome. This produces a 29.5 GiB index (versus 85 GiB for release 108), which is 12x faster for alignment with nearly identical mapping rates (<1% difference). This was validated experimentally by Kica et al. (2024).
- Include the GTF annotation file with `--sjdbGTFfile` so splice junctions are incorporated at index-build time, enabling `--quantMode GeneCounts` during alignment.
- Store the finished index on the NFS instance and also archive it to S3 for disaster recovery.

#### 2.1.2 Prepare the SRA ID manifest

For each of the 20 tissue types, query the NCBI SRA metadata database:
- Filter: `organism="Homo sapiens"`, `platform="ILLUMINA"`, `library_layout="PAIRED"`, `source="TRANSCRIPTOMIC"`
- Size filter: compressed SRA file between 200 MB and 30 GB
- Sample up to 400 SRA Run IDs per tissue (to yield 100–200 after quality filtering)
- Store the manifest as a CSV: `(sra_id, tissue_type, expected_size_gb)`

**Target tissues** (20 types):
adipose tissue, breast cells, endometrium, endothelium, epithelium, fibrocytes, heart muscle, intestine, kidney cells, liver tissues, lymphocytes, lymphoid tissue, nervous cells, neutrophiles, ovarian cells, prostate tissue, retina, smooth muscle, thyroid cells, urinary bladder

#### 2.1.3 Prepare the worker AMI

Build a custom Amazon Machine Image containing:
- SRA Toolkit 3.0+ (`prefetch`, `fasterq-dump`)
- STAR 2.7.10b (or later)
- R 4.x with DESeq2, tximport, dplyr, readr
- Python 3.x with boto3 (for SQS/DynamoDB/S3 interaction)
- A worker script that implements the processing loop (Section 2.5)
- NFS client utilities

#### 2.1.4 Provision infrastructure with Terraform

Deploy:
- VPC, subnets, security groups in us-east-1
- SQS queue (with dead-letter queue for failed messages)
- DynamoDB table `sample_status` (partition key: `sra_id`)
- S3 bucket for results
- NFS server instance (c6in.xlarge) with the STAR index on an attached EBS volume
- Launch template for worker instances
- AutoScaling Group (desired: 50, min: 0, max: 60)

### 2.2 Stage 1: Download and Convert (per sample)

Each worker pulls an SRA ID from the SQS queue and executes:

```bash
# Download the SRA file from NCBI
prefetch --max-size 35G "$SRA_ID" -O /data/sra/

# Convert SRA to paired-end FASTQ
fasterq-dump --split-files --threads 4 \
    /data/sra/"$SRA_ID"/"$SRA_ID".sra \
    -O /data/fastq/ \
    --temp /data/tmp/

# Compress FASTQs to save disk space (optional, STAR can read .gz)
pigz -p 4 /data/fastq/"$SRA_ID"_1.fastq /data/fastq/"$SRA_ID"_2.fastq

# Clean up the SRA file
rm -rf /data/sra/"$SRA_ID"/
```

**Resource notes:**
- `fasterq-dump` requires temporary disk space during conversion. FASTQ files average 7.5x the SRA file size (outliers up to 17x). For a 30 GB SRA file, this means up to ~550 GiB of disk.
- Disk: 550 GB gp3 EBS volume per worker (3,000 IOPS, 500 MiB/s throughput).
- `prefetch` downloads from NCBI's S3-hosted SRA archive in us-east-1 — same-region transfer is fast and free.

### 2.3 Stage 2: STAR Alignment (per sample)

```bash
STAR --runThreadN 8 \
     --genomeDir /mnt/nfs/star_index \
     --readFilesIn /data/fastq/"${SRA_ID}"_1.fastq.gz \
                   /data/fastq/"${SRA_ID}"_2.fastq.gz \
     --readFilesCommand zcat \
     --outSAMtype BAM SortedByCoordinate \
     --quantMode GeneCounts \
     --outFileNamePrefix /data/star_out/"${SRA_ID}"_ \
     --outTmpDir /data/tmp/star_"${SRA_ID}"
```

**Key parameters:**
- `--quantMode GeneCounts` produces `*_ReadsPerGene.out.tab` with per-gene read counts (columns: unstranded, sense, antisense). This eliminates the need for a separate counting tool (e.g., HTSeq or featureCounts).
- `--runThreadN 8` — optimal thread count for 8-vCPU instances; efficiency drops beyond 8 threads per the scalability analysis (Kica et al., 2025).
- `--genomeDir /mnt/nfs/star_index` — the index is accessed via NFS mount. STAR loads it fully into RAM (~30 GiB) on first use; subsequent alignments on the same worker reuse the loaded index.
- `--outSAMtype BAM SortedByCoordinate` — STAR sorts BAM output, requiring additional RAM (typically 1-2 GiB, outliers up to 20 GiB).

**Early stopping optimization:**
Monitor `Log.progress.out` during alignment. After 10% of reads have been processed, check the intermediate mapping rate. If it falls below 30%, terminate the STAR process early. This saves ~23% of total STAR compute time across the full dataset by discarding low-quality or non-human samples before they consume full alignment resources.

```python
# Early stopping logic (simplified)
import subprocess, time, re

proc = subprocess.Popen(star_cmd, ...)
while proc.poll() is None:
    time.sleep(30)
    progress = parse_log_progress(f"/data/star_out/{sra_id}_Log.progress.out")
    if progress.pct_done >= 10 and progress.mapping_rate < 0.30:
        proc.terminate()
        record_failure(sra_id, "early_stop", progress.mapping_rate)
        break
```

### 2.4 Stage 3: Normalization with DESeq2 (per tissue, batch)

Normalization runs **once per tissue type** after all samples for that tissue have been aligned. This is a fundamentally different step — it requires all gene count files for a tissue to be available simultaneously.

```r
library(DESeq2)

# Load gene counts from all STAR ReadsPerGene.out.tab files for this tissue
count_files <- list.files(path = tissue_dir, pattern = "*_ReadsPerGene.out.tab", full.names = TRUE)
# Parse column 2 (unstranded counts) from each file
count_matrix <- build_count_matrix(count_files)  # genes × samples matrix

# Create minimal DESeq2 dataset (no differential expression design needed)
col_data <- data.frame(tissue = rep(tissue_name, ncol(count_matrix)))
dds <- DESeqDataSetFromMatrix(countData = count_matrix,
                               colData = col_data,
                               design = ~ 1)

# Size factor normalization
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

# Export
write.table(normalized_counts,
            file = paste0(tissue_name, "_normalized_counts.tsv"),
            sep = "\t", quote = FALSE, col.names = NA)
```

**Execution:** Run on a single instance (e.g., `r7a.xlarge`, 4 vCPU, 32 GiB RAM). DESeq2 normalization for 100–200 samples is lightweight and completes in minutes. This step can run on the orchestrator node or a dedicated small instance after collecting all count files from S3.

### 2.5 Worker Processing Loop

Each EC2 worker instance executes a continuous processing loop:

```
1. Boot from custom AMI
2. Mount NFS share containing STAR index
3. Load STAR index into shared memory (STAR --genomeLoad LoadAndExit)
4. Loop:
   a. Poll SQS queue for next SRA ID (long-polling, 20s)
   b. If no message after timeout → self-terminate (scale-in)
   c. Download + convert SRA → FASTQ (Stage 1)
   d. Run STAR alignment with early stopping (Stage 2)
   e. Extract mapping rate and gene counts from STAR output
   f. Upload ReadsPerGene.out.tab + Log.final.out to S3
   g. Record status + metrics to DynamoDB
   h. Delete intermediate files (SRA, FASTQ, BAM)
   i. Delete SQS message (acknowledge completion)
   j. Go to step (a)
```

**STAR genome loading strategy:**
- On first use, STAR loads the 29.5 GiB index into memory (~5-10 minutes via NFS).
- Use `--genomeLoad LoadAndKeep` on the first alignment so the index remains in shared memory.
- Subsequent alignments on the same worker use `--genomeLoad LoadAndKeep` and skip the loading step entirely.
- This is critical: each worker processes many samples sequentially, amortizing the index load cost.

---

## 3. Resource Management

### 3.1 Instance Selection

Based on the cost-efficiency analysis from the research papers:

| Resource | Specification | Rationale |
|---|---|---|
| **Worker instances** | `r7a.2xlarge` (8 vCPU, 64 GiB RAM) | Best cost-efficiency for STAR; AMD EPYC 9R14 processors; high memory-per-CPU ratio avoids waste during alignment |
| **NFS index server** | `c6in.xlarge` (4 vCPU, 8 GiB RAM, 25 Gbps network) | High network bandwidth distributes the 29.5 GiB index to 50 workers in ~14 minutes |
| **Normalization node** | `r7a.xlarge` (4 vCPU, 32 GiB RAM) | Sufficient for DESeq2 on 200 samples; runs only during the normalization phase |

### 3.2 Storage Provisioning

| Storage | Type | Size | Purpose |
|---|---|---|---|
| Worker local disk | EBS gp3 | 550 GB per worker | SRA files, FASTQ intermediates, STAR temp files, BAM output. Configured for 500 MiB/s throughput and 3,000 IOPS. |
| NFS index volume | EBS gp3 | 50 GB | Hosts the 29.5 GiB STAR index |
| Results bucket | S3 Standard | ~50 GB total | Gene count files (~100 KB each), logs, normalized matrices |
| Archive | S3 Infrequent Access | As needed | Long-term storage of final outputs |

### 3.3 Memory Budget (per worker)

| Component | RAM |
|---|---|
| STAR genome index (in shared memory) | ~30 GiB |
| STAR alignment working memory | ~8–12 GiB |
| BAM sorting overhead | ~2–20 GiB (file-dependent) |
| OS + other processes | ~2 GiB |
| **Headroom** | ~0–22 GiB |
| **Total instance RAM** | **64 GiB** |

The 64 GiB on an `r7a.2xlarge` is sufficient for 99% of files. The ~1% that fail with out-of-memory errors during BAM sorting are logged and can be retried on a larger instance (see Section 5).

### 3.4 Spot Instance Configuration

- **Spot instances** provide 50–60% cost savings for `r7a.2xlarge` in us-east-1.
- **Interruption handling:** Spot instances can be terminated with 2-minute notice. Since mean per-sample processing time is ~8 minutes, interruptions affect at most the current sample. The SQS message becomes visible again after the visibility timeout expires, and another worker retries it. No checkpointing is needed — interrupted samples are simply reprocessed from scratch.
- **Observed interruption rate:** In the 7,216-file large-scale experiment, 138 interruptions occurred across 50 instances, wasting only 2.9% of total instance runtime — an acceptable overhead given the 50%+ cost savings.
- **Fallback:** If spot capacity is unavailable at launch (observed at the start of the large-scale experiment), the AutoScaling Group can be configured with a mixed instances policy including a small percentage of on-demand instances to ensure baseline availability.

---

## 4. Pipeline Orchestration

### 4.1 Job Scheduling and Dependencies

The pipeline has a simple dependency structure:

```
[Index build] ──▶ [Populate SQS queue] ──▶ [Workers process samples] ──▶ [DESeq2 normalization]
  (one-time)         (one-time)              (massively parallel)          (per tissue, batch)
```

1. **Index build** (Stage 0): One-time, single-instance job. Must complete before workers start.
2. **Queue population**: A Python script reads the SRA manifest and sends all ~7,250 SRA IDs as SQS messages (each message includes `sra_id` and `tissue_type`). Runs in seconds.
3. **Parallel per-sample processing** (Stages 1-2): Up to 50 workers process samples independently. No inter-sample dependencies. Workers pull from SQS and self-coordinate.
4. **Normalization** (Stage 3): Triggered per tissue type after all samples for that tissue have completed (checked via DynamoDB query). This is the only synchronization point.

### 4.2 Orchestration Script

A lightweight Python orchestration script running on a small EC2 instance (or locally) manages the pipeline lifecycle:

```python
# Pseudocode for orchestrator
def run_pipeline():
    # Phase 1: Ensure index is built and on NFS
    ensure_star_index()

    # Phase 2: Load SRA IDs into SQS
    manifest = load_manifest("sra_manifest.csv")
    for sra_id, tissue in manifest:
        sqs.send_message(QueueUrl=QUEUE_URL,
                         MessageBody=json.dumps({"sra_id": sra_id, "tissue": tissue}))

    # Phase 3: Launch workers via AutoScaling Group
    asg.update(DesiredCapacity=50)

    # Phase 4: Monitor progress
    while not all_tissues_complete():
        stats = query_dynamodb_progress()
        log_progress(stats)

        for tissue in TISSUES:
            if tissue_complete(tissue) and not tissue_normalized(tissue):
                run_deseq2_normalization(tissue)

        time.sleep(300)  # Check every 5 minutes

    # Phase 5: Scale down
    asg.update(DesiredCapacity=0)
```

### 4.3 SQS Queue Configuration

| Parameter | Value | Rationale |
|---|---|---|
| Visibility timeout | 90 minutes | Must exceed the maximum single-sample processing time (large 30 GB files can take up to ~60 minutes) |
| Message retention | 14 days | Allows time for full processing and retries |
| Dead-letter queue | After 3 receives | Messages that fail 3 times move to DLQ for manual inspection |
| Long-poll wait time | 20 seconds | Reduces empty polls and API costs |

### 4.4 Double Queue Strategy (optimization)

As suggested in the research, separate samples by size into two queues:
- **Standard queue**: SRA files < 10 GiB (97% of files). Workers use 300 GB EBS.
- **Large queue**: SRA files 10–30 GiB (3% of files). Workers use 550 GB EBS, possibly with more IOPS.

This reduces EBS costs for the majority of samples and isolates large files (which are more affected by spot interruptions) for targeted handling.

---

## 5. Error Handling

### 5.1 Download Failures

| Failure mode | Detection | Response |
|---|---|---|
| Network timeout during `prefetch` | Non-zero exit code | Retry up to 3 times with exponential backoff (30s, 60s, 120s). `prefetch` supports resume for partial downloads. |
| SRA file not found / access denied | `prefetch` error message | Log to DynamoDB as `download_failed`, skip sample. |
| Disk full during `fasterq-dump` | Exit code / disk monitoring | Log error; likely a very large file. Move to DLQ for retry on a worker with more disk. |
| SRA Toolkit transient errors | Non-zero exit code | Retry up to 3 times. If persistent, move to DLQ. |

### 5.2 Alignment Failures

| Failure mode | Detection | Response |
|---|---|---|
| Low mapping rate (< 30%) | Early stopping: monitor `Log.progress.out` after 10% of reads processed | Terminate STAR early. Record in DynamoDB as `low_mapping_rate` with the observed rate. Save compute by not processing the full file. |
| STAR out-of-memory | STAR exit code / kernel OOM killer | Log as `oom_error`. Record the SRA ID for retry on a high-memory instance (`r7a.4xlarge`, 128 GiB). Affects ~1% of samples. |
| STAR crash / segfault | Non-zero exit code | Retry once on same worker. If persistent, log as `star_error` and move to DLQ. |
| Spot interruption during alignment | 2-minute warning signal / instance termination | SQS message becomes visible again after visibility timeout. Another worker retries. No special handling needed. |

### 5.3 Post-alignment Quality Gate

After STAR completes successfully, check `Log.final.out` for the final mapping statistics:
- **Uniquely mapped reads percentage**: Must be ≥ 30% (configurable threshold).
- **Total number of reads**: Flag samples with < 1 million reads as potentially low-quality.
- Samples that pass → gene counts uploaded to S3, status set to `completed` in DynamoDB.
- Samples that fail → status set to `qc_failed`, counts still uploaded but excluded from normalization.

### 5.4 Normalization Failures

DESeq2 normalization is lightweight and unlikely to fail. If it does:
- Check for zero-count samples or corrupt count files.
- Remove problematic samples and re-run.
- All inputs are preserved in S3, so normalization is fully idempotent.

### 5.5 Idempotency and Reprocessing

- Each worker checks DynamoDB before processing a sample. If the sample is already marked `completed`, the SQS message is deleted without reprocessing.
- This ensures that spot interruptions, retries, and duplicate SQS deliveries do not cause redundant work.
- To reprocess a specific sample, reset its DynamoDB status and re-enqueue its SRA ID.

---

## 6. Data Flow and Intermediate Storage

### 6.1 Per-Sample Data Flow on Worker

```
/data/
├── sra/                      # Stage 1: prefetch downloads here
│   └── SRR12345678/
│       └── SRR12345678.sra   (0.2–30 GB)       ← DELETED after FASTQ conversion
├── fastq/                    # Stage 1: fasterq-dump outputs here
│   ├── SRR12345678_1.fastq.gz (1.5–225 GB)     ← DELETED after alignment
│   └── SRR12345678_2.fastq.gz
├── tmp/                      # Temp space for fasterq-dump and STAR
│   └── ...                                      ← DELETED after each step
└── star_out/                 # Stage 2: STAR outputs here
    ├── SRR12345678_Aligned.sortedByCoord.out.bam ← DELETED after counts extracted
    ├── SRR12345678_ReadsPerGene.out.tab           ← UPLOADED to S3, then deleted
    ├── SRR12345678_Log.final.out                  ← UPLOADED to S3, then deleted
    └── SRR12345678_Log.progress.out               ← Used for early stopping
```

### 6.2 Cleanup Strategy

**Aggressive cleanup** is essential — each worker has only 550 GB of disk:
1. After FASTQ conversion completes: **delete the SRA file** immediately (~saves 0.2–30 GB).
2. After STAR alignment completes: **delete FASTQ files** immediately (~saves 1.5–225 GB).
3. After uploading gene counts and logs to S3: **delete BAM and all STAR outputs** (~saves 1–50 GB).
4. The worker disk is now clean for the next sample.

**Only the gene count files and logs are retained** (uploaded to S3). BAM files are not kept to save storage costs. If BAMs are needed later, individual samples can be reprocessed.

### 6.3 S3 Bucket Structure

```
s3://transcriptomics-atlas/
├── counts/
│   ├── adipose_tissue/
│   │   ├── SRR12345678_ReadsPerGene.out.tab
│   │   ├── SRR12345679_ReadsPerGene.out.tab
│   │   └── ...
│   ├── breast_cells/
│   │   └── ...
│   └── ... (20 tissue directories)
├── logs/
│   ├── SRR12345678_Log.final.out
│   └── ...
├── normalized/
│   ├── adipose_tissue_normalized_counts.tsv
│   ├── breast_cells_normalized_counts.tsv
│   └── ... (20 tissue files)
└── index/
    └── star_index_grch38_r111.tar.gz   (backup)
```

---

## 7. STAR Index Distribution

### 7.1 Chosen Approach: NFS Server

A dedicated EC2 instance (`c6in.xlarge`, 25 Gbps network) hosts the STAR index (29.5 GiB) on an attached EBS volume and exports it via NFS.

**Worker initialization:**
1. Worker instance boots and mounts the NFS share: `mount nfs-server:/export/star_index /mnt/nfs/star_index`
2. STAR loads the index from the NFS mount directly into shared memory.
3. Index loading takes ~5–10 minutes per worker; with 50 workers starting concurrently, the NFS server can serve all of them within ~14 minutes.

**Advantages:**
- Simple, portable, no proprietary dependencies.
- Workers load the index directly to memory — no need to copy 30 GiB to local disk first.
- The NFS server is a negligible cost (~$0.10/hr for c6in.xlarge) running for the duration of the experiment.

**Cost:** Cross-AZ data transfer is $0.01/GB. Each worker loads 29.5 GiB once = ~$0.30 per worker. For 50 workers = ~$15 total. Mitigate by placing all workers in the same Availability Zone as the NFS server.

### 7.2 Alternative: Amazon EFS

Amazon Elastic File System could replace the self-managed NFS:
- Fully managed, no instance to maintain.
- Higher per-GB cost but simpler operations.
- Consider **EFS One Zone** storage class to avoid cross-AZ transfer costs.
- Suitable if operational simplicity is prioritized over cost.

### 7.3 Alternative: S3 + Local Copy

Each worker could download the index from S3 to local EBS on boot:
- Download time: ~3 minutes at 1.5 Gbps.
- Requires 30 GB additional local disk per worker.
- More resilient (no NFS single point of failure) but wastes disk and incurs repeated S3 GET costs.

**Recommendation:** Use NFS for the primary approach (proven in the large-scale experiment). If the NFS server becomes a bottleneck with >50 workers, switch to EFS One Zone or S3-based distribution.

---

## 8. Quality Filtering

Quality filtering occurs at multiple stages:

### 8.1 Pre-processing Filters (metadata level)

Applied during manifest creation, before any compute:
- **Species verification**: Only SRA records with `organism="Homo sapiens"`.
- **Platform**: Only Illumina sequencing data.
- **Library layout**: Only paired-end reads.
- **File size**: 200 MB–30 GB compressed. Files outside this range are likely non-standard (too small = failed run; too large = whole-genome or unusual protocol).
- **Source**: Only `TRANSCRIPTOMIC` source type.

**Limitation:** NCBI metadata can contain false positives (e.g., non-human data labeled as human). These are caught downstream during alignment.

### 8.2 During Alignment (early stopping)

- **Mapping rate threshold**: 30%. If after processing ≥10% of reads the mapping rate is below 30%, STAR is terminated early.
- **Rationale**: Low mapping rates indicate non-human contamination, single-cell data (which lacks mRNA coverage), or severely degraded libraries. Early termination at 30% threshold saves ~23% of total STAR compute time.
- **Minimum reads processed**: At least 10% of total spots must be processed before the early stopping decision is made, to ensure a statistically reliable mapping rate estimate.

### 8.3 Post-alignment QC

After STAR completes, extract from `Log.final.out`:
- **Uniquely mapped reads %**: Primary quality metric. Reject samples < 30%.
- **% of reads mapped to multiple loci**: Flag if > 30% (potential DNA contamination or unusual library).
- **Total number of input reads**: Flag if < 1 million (insufficient depth).

### 8.4 Tissue-level QC (before normalization)

Before running DESeq2 for a tissue:
- Verify at least 100 good-quality samples are available.
- If a tissue has fewer than 100 passing samples, expand the input manifest with additional SRA IDs and re-process.
- Remove outlier samples (e.g., by PCA on raw count matrix — samples that cluster far from the tissue group may be mislabeled).

### 8.5 Expected Yield

Based on the large-scale experiment results:
- Average mapping rates per tissue: 57%–87%.
- ~99% of samples process without errors.
- ~1% fail due to OOM during BAM sorting.
- Early stopping catches ~4% of samples (single-cell data, contamination).
- Expected good-quality yield: ~100–200 samples per tissue from the initial 400 sampled per tissue.

---

## 9. Cost Estimation

### 9.1 Compute Costs

**Workers (EC2 Spot):**
- Instance: `r7a.2xlarge` — On-demand: $0.6086/hr; Spot: ~$0.27/hr (55% discount)
- Large-scale experiment processed 7,216 files in 1,102.5 node-hours on 50 instances
- Scaling to 7,250 files: ~1,105 node-hours
- Spot cost: 1,105 hr × $0.27/hr = **~$298**
- On-demand cost (fallback): 1,105 hr × $0.6086/hr = **~$673**

**NFS server:**
- Instance: `c6in.xlarge` — ~$0.228/hr
- Runtime: ~24 hours (full pipeline runs in ~22 hours with 50 workers)
- Cost: **~$6**

**Normalization instance:**
- Instance: `r7a.xlarge` — ~$0.30/hr
- Runtime: ~2 hours (20 tissues × ~5 min each)
- Cost: **~$1**

### 9.2 Storage Costs

**EBS volumes (workers):**
- 50 workers × 550 GB gp3 = 27.5 TB
- gp3 pricing: $0.08/GB-month; prorated for ~24 hours = ~$0.003/GB
- Cost: 27,500 GB × $0.003 = **~$73**

**S3 storage:**
- Gene count files + logs: ~50 GB. Cost: negligible (~$1.15/month)
- S3 PUT requests: ~14,500 × $0.005/1000 = **~$0.07**

### 9.3 Data Transfer Costs

- SRA downloads from NCBI (same region): **Free** (S3 to EC2, same region)
- NFS index distribution (same AZ): **Free**. Cross-AZ: ~$15 total.
- S3 uploads from EC2: **Free**

### 9.4 Other AWS Service Costs

- **SQS**: ~7,250 messages × a few API calls each. **< $1**
- **DynamoDB**: ~7,250 items, light read/write. On-demand pricing: **< $1**
- **CloudWatch**: Basic metrics free; custom metrics: **~$3**

### 9.5 Total Cost Summary

| Category | Spot estimate | On-demand estimate |
|---|---|---|
| EC2 Compute (workers) | $298 | $673 |
| EC2 Compute (NFS + normalization) | $7 | $7 |
| EBS Storage | $73 | $73 |
| Data Transfer | $0–15 | $0–15 |
| AWS Services (SQS, DynamoDB, S3) | $5 | $5 |
| **Total** | **~$385–400** | **~$760–775** |
| **Per sample** | **~$0.055** | **~$0.105** |

This aligns with the experimentally observed cost of ~$477 (including all optimizations) for 7,216 files reported in the large-scale experiment paper, where compute accounted for 70%, storage 18.5%, and data transfer 11.5%.

---

## 10. Testing Approach

### 10.1 Phase 1: Single-Sample Smoke Test

**Goal:** Verify all tools work end-to-end on one sample.

1. Launch a single `r7a.2xlarge` on-demand instance from the custom AMI.
2. Manually run the pipeline on one known-good SRA ID (e.g., `SRR13696760` from the original SLURM scripts).
3. Verify:
   - `prefetch` downloads successfully.
   - `fasterq-dump` produces two FASTQ files (paired-end).
   - STAR aligns with reasonable mapping rate (>50%).
   - `ReadsPerGene.out.tab` contains expected gene count columns.
   - File uploads to S3 succeed.
   - DynamoDB record is written correctly.
4. Check resource usage: peak RAM, disk usage, processing time.

**Estimated time:** 1–2 hours. **Cost:** ~$1.

### 10.2 Phase 2: Small-Scale Integration Test (10 samples)

**Goal:** Validate the full orchestration (SQS queue, multiple workers, DynamoDB tracking).

1. Select 10 SRA IDs spanning 3 tissue types: include 1 known low-quality sample to test early stopping.
2. Load IDs into SQS.
3. Launch 2 worker instances via the AutoScaling Group.
4. Verify:
   - Workers pick up messages from SQS correctly.
   - Early stopping triggers on the low-quality sample.
   - DynamoDB records show correct status for all 10 samples.
   - S3 bucket contains all expected count files and logs.
   - No SQS messages remain in the queue (all processed or in DLQ).
5. Test idempotency: re-enqueue a completed sample and verify it is skipped.
6. Test error handling: enqueue a non-existent SRA ID and verify it ends up in the DLQ after 3 retries.

**Estimated time:** 2–3 hours. **Cost:** ~$5.

### 10.3 Phase 3: Medium-Scale Validation (100 samples, 1 tissue)

**Goal:** Validate at scale with one complete tissue, including normalization.

1. Select 100 SRA IDs for one tissue type (e.g., liver tissues).
2. Launch 5 worker instances.
3. Run the full pipeline through normalization.
4. Verify:
   - Processing completes for all samples (or fails gracefully).
   - Mapping rate distribution looks reasonable for the tissue.
   - DESeq2 normalization produces a valid output matrix.
   - Normalized counts are biologically plausible (check known liver-specific genes like ALB, AFP show high expression).
5. Measure actual throughput, resource utilization, and per-sample cost.
6. Compare gene count distributions against published liver expression data.

**Estimated time:** 4–6 hours. **Cost:** ~$15–20.

### 10.4 Phase 4: Spot Instance Resilience Test (50 samples)

**Goal:** Validate that spot interruptions are handled gracefully.

1. Launch 5 spot instances, process 50 samples.
2. Manually terminate 1–2 instances mid-processing (simulating spot interruption).
3. Verify:
   - The terminated samples' SQS messages become visible again.
   - Replacement workers pick them up and reprocess.
   - No data corruption or duplicate entries in DynamoDB.
   - All 50 samples eventually complete.

**Estimated time:** 2–3 hours. **Cost:** ~$5–10.

### 10.5 Phase 5: Full-Scale Execution

After all test phases pass:
1. Load all ~7,250 SRA IDs into SQS.
2. Launch 50 spot instances.
3. Monitor via CloudWatch dashboards and the orchestrator script.
4. Expected runtime: ~22 hours.
5. After all tissues complete, run DESeq2 normalization for all 20 tissues.
6. Final validation: spot-check normalized matrices, verify tissue count, publish to S3.

---

## 11. Monitoring and Observability

### 11.1 CloudWatch Dashboard

Create a custom dashboard with:
- **SQS metrics**: Messages visible (remaining work), messages in-flight (active processing), DLQ depth (failures)
- **ASG metrics**: Running instances, pending instances, spot interruptions
- **Custom metrics** (published from workers): Samples completed per minute, average processing time, mapping rate distribution

### 11.2 CloudWatch Alarms

| Alarm | Trigger | Action |
|---|---|---|
| DLQ depth > 20 | Unusual failure rate | SNS notification to operator |
| Running instances = 0 while queue not empty | Workers died / spot unavailable | Scale up on-demand instances |
| Queue age > 2 hours | Processing stalled | Investigate worker health |

### 11.3 DynamoDB Progress Table

Schema:
```
sra_id (PK) | tissue | status | mapping_rate | total_reads | processing_time_sec | error_msg | timestamp
```

Status values: `queued`, `processing`, `completed`, `low_mapping_rate`, `early_stopped`, `oom_error`, `download_failed`, `qc_failed`

Query this table for real-time progress tracking, per-tissue completion counts, and post-experiment analytics.

---

## 12. Timeline and Execution Schedule

| Phase | Duration | Dependencies |
|---|---|---|
| Infrastructure setup (Terraform) | 1 day | None |
| AMI build and STAR index generation | 2–3 hours | Infrastructure ready |
| Manifest preparation (SRA metadata queries) | 1 day | None (can run in parallel with infra) |
| Testing Phase 1–4 | 2 days | AMI + index ready |
| Full-scale execution | ~22–24 hours | All tests passed |
| Normalization (all 20 tissues) | 2–3 hours | All samples processed |
| Validation and cleanup | 1 day | Normalization complete |
| **Total** | **~5–6 days** | |

---

## 13. Deliverables

1. **20 normalized gene expression matrices** (TSV files, one per tissue) — the Transcriptomics Atlas
2. **Per-sample metadata table** (exported from DynamoDB) with mapping rates, processing times, and quality flags
3. **Terraform configuration** for reproducible infrastructure deployment
4. **Docker image / AMI** with all pipeline software
5. **Pipeline scripts** (worker loop, orchestrator, DESeq2 normalization)
6. **Processing report** summarizing sample counts per tissue, mapping rate distributions, quality filtering results, and total costs
