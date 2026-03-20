# Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas

### Implementation plan for uniformly processing ~7,250 SRA samples across 20 human tissue types

---

## 1. Architecture Overview

The pipeline migrates the existing SLURM-based workflow (prefetch → fasterq-dump → STAR → DESeq2) to a cloud-native architecture on AWS. The design follows the proven pattern from Kica et al. (2024, 2025): an SQS-driven autoscaling cluster of EC2 spot instances, with an NFS-served STAR index and S3 for durable storage.

```
                                NFS instance (c6in.xlarge)
                                    [STAR index]
                                         |
NCBI SRA ──► Metadata ──► SQS Queue ──► EC2 Spot Autoscaling Group ──► S3 (results)
  (S3)        query         (SRA IDs)    (r7a.2xlarge workers)           ▲
                                         │                              │
                                         ├── DynamoDB (metadata/logs) ──┘
                                         └── CloudWatch (metrics)
```

**Key design decisions (derived from published benchmarks):**

| Decision | Rationale |
|---|---|
| r7a.2xlarge (8 vCPU, 64 GiB RAM) | Fastest and cheapest for STAR alignment ($3.33 for 50 files); AMD EPYC with 8 physical cores avoids SMT efficiency loss |
| 8 STAR threads per worker | Best cost-efficiency; beyond 8 threads efficiency drops to 72–84% |
| Ensembl release 111 toplevel genome | Index is 29.5 GiB (vs 85 GiB for release 108), alignment is 12× faster |
| NFS-based index distribution | Workers mount index directly into memory; ~14 min to serve 50 workers from a single c6in.xlarge |
| EC2 Spot instances | 50–60% cost reduction; low interruption rate on r7a.2xlarge (5 interruptions per 1000 files in testing) |
| Early stopping at 30% mapping rate | Saves ~23% of total STAR execution time by aborting low-quality/non-human samples |

---

## 2. Pipeline Steps — Detailed Implementation

### 2.1 Step 0: Reference Preparation (one-time)

**Build the STAR genome index** on a dedicated r7a.2xlarge instance:

```bash
STAR --runThreadN 8 \
     --runMode genomeGenerate \
     --genomeDir /data/star_index \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
     --limitGenomeGenerateRAM 60000000000
```

- **Input**: `Homo_sapiens.GRCh38.dna.toplevel.fa` + Ensembl GTF (release 111)
- **Output**: ~29.5 GiB genome index directory
- **Time**: ~1–2 hours
- **Storage**: Upload finished index to S3 for durability; copy to NFS instance for serving

**Note**: The original SLURM script (`star_index.slurm`) allocates 180 GB RAM and 8 threads. With release 111 the index is much smaller, so 64 GiB RAM suffices. The `--sjdbGTFfile` parameter was missing from the original script and must be added for `--quantMode GeneCounts` to work correctly.

### 2.2 Step 1: Download and Convert (per sample)

Each worker pulls an SRA ID from SQS and runs:

```bash
# Download compressed SRA file from NCBI (hosted on S3 in us-east-1)
prefetch "$SRA_ID" --output-directory /scratch/sra/

# Convert to paired-end FASTQ
fasterq-dump "$SRA_ID" \
    --split-files \
    --outdir /scratch/fastq/ \
    --temp /scratch/tmp/ \
    --threads 4

# Clean up SRA file immediately
rm -rf /scratch/sra/"$SRA_ID"
```

**Resource profile:**
- CPU: Low-moderate (fasterq-dump uses 4 threads for decompression)
- Disk: FASTQ files average 7.5× the SRA file size (outliers up to 17×); for a 30 GB SRA file this can reach ~510 GB. With the SRA file itself and temp space, the 550 GB EBS volume is sized for worst case.
- Network: NCBI SRA data is in us-east-1 S3 buckets — no cross-region transfer cost
- Time: Variable, typically 2–15 minutes depending on file size

**Change from original scripts**: The SLURM script uses `fastq-dump` (single-threaded); `fasterq-dump` is the multi-threaded replacement and is 3–10× faster.

### 2.3 Step 2: STAR Alignment with Gene Counting (per sample)

```bash
STAR --runThreadN 8 \
     --genomeDir /mnt/nfs/star_index \
     --readFilesIn /scratch/fastq/${SRA_ID}_1.fastq /scratch/fastq/${SRA_ID}_2.fastq \
     --outSAMtype BAM SortedByCoordinate \
     --quantMode GeneCounts \
     --outFileNamePrefix /scratch/star/${SRA_ID}_ \
     --outTmpDir /scratch/tmp/star_${SRA_ID}
```

**Resource profile:**
- CPU: High (8 threads, ~78% utilization during alignment)
- RAM: ~32–36 GiB (29.5 GiB index + 1–6 GiB working memory + BAM sorting buffer)
- Disk: BAM output + GeneCounts file; BAM sorting may need up to 20 GiB additional temp space
- Time: Median ~8 minutes; ranges from <1 min (small files) to ~2.5 hours (30 GB SRA / ~80 GiB FASTQ)

**Critical outputs:**
- `${SRA_ID}_ReadsPerGene.out.tab` — gene-level read counts (input to DESeq2)
- `${SRA_ID}_Log.final.out` — alignment summary with mapping rate
- `${SRA_ID}_Log.progress.out` — live progress (used for early stopping)

**Change from original scripts**: The SLURM `star.slurm` uses `--soloCBwhitelist None --soloType CB_UMI_Simple` (single-cell parameters) which are not appropriate for bulk RNA-seq. The migrated version uses `--quantMode GeneCounts` for direct gene counting from bulk paired-end data.

### 2.4 Step 3: DESeq2 Normalization (per tissue, batch)

After all samples for a tissue type complete alignment, run normalization on a single instance:

```r
library(DESeq2)

# Collect all ReadsPerGene.out.tab files for this tissue
count_files <- list.files("/data/counts/adipose_tissue/", pattern = "ReadsPerGene.out.tab$", full.names = TRUE)

# Build count matrix from STAR GeneCounts (column 2 = unstranded counts)
count_matrix <- do.call(cbind, lapply(count_files, function(f) {
  d <- read.table(f, header = FALSE, skip = 4)
  setNames(d$V2, d$V1)
}))

# Create DESeq2 dataset (no design for normalization-only)
coldata <- data.frame(sample = basename(count_files), row.names = basename(count_files))
dds <- DESeqDataSetFromMatrix(countData = count_matrix, colData = coldata, design = ~ 1)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

write.table(normalized_counts,
            file = "adipose_tissue_normalized_counts.tsv",
            sep = "\t", quote = FALSE, col.names = NA)
```

**Resource profile:**
- CPU: Moderate (single-threaded R)
- RAM: ~4–8 GiB for 200 samples × ~60,000 genes
- Time: Minutes per tissue type
- Instance: Can run on a t3.xlarge or any general-purpose instance

**Change from original scripts**: The original R script uses tximport with Salmon quant.sf files. Since we use STAR `--quantMode GeneCounts`, we load counts directly via `DESeqDataSetFromMatrix` instead of `DESeqDataSetFromTximport`.

---

## 3. Pipeline Orchestration

### 3.1 Job Scheduling via SQS

```
┌─────────────────────────────────────────────────────┐
│  Metadata Query System (Python/Lambda)              │
│  - Query NCBI SRA for each of 20 tissue types       │
│  - Filter: human, Illumina, paired-end, 200MB-30GB  │
│  - Sample up to 400 IDs per tissue                   │
│  - Enqueue SRA IDs into SQS                          │
└──────────────┬──────────────────────────────────────┘
               ▼
┌─────────────────────────────────────────────────────┐
│  SQS Queue                                           │
│  - Visibility timeout: 60 min (covers largest files) │
│  - Message retention: 14 days                        │
│  - Dead-letter queue after 3 failed attempts         │
└──────────────┬──────────────────────────────────────┘
               ▼
┌─────────────────────────────────────────────────────┐
│  Worker Loop (on each EC2 instance)                  │
│  1. Poll SQS for next SRA ID                         │
│  2. Run prefetch + fasterq-dump                      │
│  3. Run STAR alignment (with early stopping monitor) │
│  4. Upload ReadsPerGene.out.tab + logs to S3         │
│  5. Write metadata to DynamoDB                       │
│  6. Delete SQS message                               │
│  7. Clean up local disk                              │
│  8. Loop back to step 1                              │
└─────────────────────────────────────────────────────┘
```

### 3.2 Dependencies Between Steps

- **Steps 1–2 are sequential per sample** and run on the same worker instance (avoids transferring large FASTQ files between instances)
- **Step 3 (DESeq2) depends on all samples for a tissue completing Steps 1–2**. Trigger via a Lambda that monitors DynamoDB for tissue-level completion counts.
- **No cross-sample dependencies in Steps 1–2**, enabling full parallelism across the autoscaling group

### 3.3 Autoscaling Group Configuration

```
- AMI: Custom image with SRA Toolkit, STAR 2.7.10b, R + DESeq2 pre-installed
- Instance type: r7a.2xlarge (primary), r6a.2xlarge (fallback)
- Capacity: min=0, desired=50, max=80
- Scaling policy: Target tracking on SQS ApproximateNumberOfMessagesVisible
  - Scale out when messages > 0
  - Scale in when queue is empty for 10 min
- Spot allocation: capacity-optimized strategy
- Instance startup script:
    1. Mount NFS share from index server
    2. Load STAR index into shared memory (STAR --genomeLoad LoadAndExit)
    3. Begin worker loop
```

---

## 4. Resource Management

### 4.1 Compute Sizing

| Component | Instance Type | vCPU | RAM | Count | Lifecycle |
|---|---|---|---|---|---|
| STAR workers | r7a.2xlarge | 8 | 64 GiB | 50 (scalable to 80) | Spot |
| NFS index server | c6in.xlarge | 4 | 8 GiB | 1 | On-demand |
| Orchestrator / DESeq2 | t3.xlarge | 4 | 16 GiB | 1 | On-demand |

### 4.2 Storage Provisioning

| Storage | Type | Size | IOPS / Throughput | Purpose |
|---|---|---|---|---|
| Worker scratch | EBS gp3 | 550 GiB per worker | 3000 IOPS, 500 MiB/s | SRA/FASTQ/BAM temp files |
| NFS index volume | EBS gp3 | 50 GiB | 3000 IOPS, 500 MiB/s | STAR genome index |
| Results bucket | S3 Standard | ~50 GiB total | N/A | GeneCounts files, logs, normalized matrices |
| Archive bucket | S3 Infrequent Access | ~50 GiB | N/A | Final atlas TSV files |

**Disk sizing rationale**: The papers report that FASTQ files are on average 7.5× the SRA size, with outliers up to 17×. For the max 30 GB SRA file: 30 GB (SRA) + 510 GB (FASTQ worst case) + temp space ≈ 550 GiB. 97% of files are < 10 GB SRA, so most jobs use a small fraction of the disk.

### 4.3 Memory Allocation

| Process | RAM Usage |
|---|---|
| STAR index (release 111) | 29.5 GiB (loaded into shared memory) |
| STAR alignment working set | 2–6 GiB |
| BAM sorting buffer | 1–20 GiB (outliers) |
| fasterq-dump | ~1–2 GiB |
| **Total peak per worker** | **~36–55 GiB** (fits in 64 GiB) |

The 1% out-of-memory errors observed in the large-scale experiment (Kica et al. 2025) occur during BAM sorting for the largest files. Mitigation: set `--limitBAMsortRAM 20000000000` to cap STAR's sort buffer.

---

## 5. Error Handling

### 5.1 Download Failures

| Failure Mode | Detection | Response |
|---|---|---|
| Network timeout during prefetch | Non-zero exit code | Retry up to 3 times with exponential backoff; SQS visibility timeout re-enqueues message automatically |
| SRA file not found / withdrawn | prefetch error message | Log to DynamoDB with status `NOT_FOUND`; delete SQS message; skip |
| Corrupted download | fasterq-dump validation error | Delete partial files; retry from prefetch |
| Disk full during conversion | fasterq-dump exit code | Log error; this indicates an exceptionally large file — mark as `SKIPPED_TOO_LARGE` |

### 5.2 Alignment Failures

| Failure Mode | Detection | Response |
|---|---|---|
| Low mapping rate (< 30%) | **Early stopping**: monitor `Log.progress.out` after 10% of reads processed | Kill STAR process; log with status `LOW_MAPPING_RATE`; clean up and proceed to next sample |
| Out of memory (BAM sort) | STAR exit code / OOM killer | Log as `OOM_ERROR`; re-enqueue to dead-letter queue for manual review |
| Non-human data (false positive) | Very low mapping rate (< 5%) detected early | Abort immediately; log as `NON_HUMAN` |
| STAR crash / segfault | Non-zero exit code | Retry once; if persistent, move to dead-letter queue |

**Early stopping implementation** (from Kica et al. 2024):
```bash
# Background monitor process
while STAR is running:
    parse Log.progress.out
    if processed_reads > 10% of total AND mapping_rate < 30%:
        kill STAR process
        log "early_stopped" to DynamoDB
        break
    sleep 10
```

### 5.3 Spot Instance Interruptions

- **Detection**: EC2 metadata endpoint provides a 2-minute warning
- **Response**: Gracefully terminate current STAR process; the SQS message visibility timeout expires and the message becomes available for another worker
- **Impact**: Mean processing time ~8 min, so interrupted work is small. The large-scale experiment showed only 2.9% of total run time wasted from 138 interruptions across 7,216 files

### 5.4 Dead-Letter Queue

SQS messages that fail 3 times are routed to a dead-letter queue. A monitoring Lambda sends an SNS alert. These samples are reviewed manually — typical causes are single-cell data mislabeled as bulk RNA-seq, or extremely large files that exceed disk capacity.

---

## 6. Data Flow and Storage Lifecycle

### 6.1 Per-Sample Data Flow

```
NCBI S3 ──prefetch──► /scratch/sra/{SRA_ID}/       (SRA file, 0.2–30 GB)
                       │
              fasterq-dump
                       │
                       ▼
              /scratch/fastq/{SRA_ID}_1.fastq       (FASTQ pair, 1.5–510 GB)
              /scratch/fastq/{SRA_ID}_2.fastq
                       │
                    [delete SRA file]
                       │
                     STAR
                       │
                       ▼
              /scratch/star/{SRA_ID}_ReadsPerGene.out.tab   (~2 MB)
              /scratch/star/{SRA_ID}_Log.final.out          (~2 KB)
              /scratch/star/{SRA_ID}_Aligned.sortedByCoord.out.bam  (1–50 GB)
                       │
                    [upload counts + logs to S3]
                    [write metadata to DynamoDB]
                    [delete ALL local files for this sample]
```

### 6.2 Cleanup Strategy

- SRA file: deleted immediately after FASTQ conversion completes
- FASTQ files: deleted immediately after STAR alignment completes
- BAM file: **not retained** (only gene counts are needed for the atlas; BAM can be regenerated from SRA if needed)
- GeneCounts + logs: uploaded to S3 then deleted locally
- **Net local disk residency**: Only one sample's files exist at a time per worker

### 6.3 S3 Bucket Structure

```
s3://transcriptomics-atlas/
├── index/                          # STAR genome index backup
│   └── star_index_grch38_r111/
├── counts/                         # Per-tissue gene count files
│   ├── adipose_tissue/
│   │   ├── SRR12345678_ReadsPerGene.out.tab
│   │   └── ...
│   ├── breast_cells/
│   └── ... (20 tissue directories)
├── logs/                           # Per-sample alignment logs
│   └── {SRA_ID}_Log.final.out
├── normalized/                     # Final DESeq2 output
│   ├── adipose_tissue_normalized_counts.tsv
│   └── ... (20 TSV files)
└── metadata/                       # Pipeline run metadata exports
```

---

## 7. STAR Index Distribution

### 7.1 Primary Approach: NFS Server

Based on the published architecture (Kica et al. 2025):

1. **Launch a c6in.xlarge instance** (4 vCPU, 8 GiB RAM, up to 25 Gbps network) with a 50 GiB gp3 EBS volume
2. **Install and configure NFS server** (e.g., `nfs-kernel-server` on Ubuntu)
3. **Copy the 29.5 GiB index from S3** to the NFS export directory
4. **Workers mount the NFS share** at `/mnt/nfs/star_index` during initialization
5. **STAR loads index into shared memory** using `--genomeLoad LoadAndExit` (takes ~5–10 minutes per worker)

**Performance**: A single c6in.xlarge can serve 50 workers in ~14 minutes. The NFS instance is lightly loaded after the initialization burst — network bandwidth is the bottleneck only during the initial loading phase.

**Cost**: The NFS instance runs for the full duration of the experiment. At ~$0.22/hr for c6in.xlarge, running for 24 hours costs ~$5.28 — negligible relative to compute costs. Cross-AZ data transfer at $0.01/GB adds ~$0.30 per worker initialization.

### 7.2 Alternative: Amazon Elastic File System (EFS)

- Fully managed, no NFS server to maintain
- Bursting throughput model may be slower for the initial 50-worker burst
- Provisioned throughput mode (1 GiB/s) can match the NFS approach
- Higher per-GB-month cost but eliminates operational overhead
- **Trade-off**: Simpler operations vs. higher cost and slightly less predictable burst performance

### 7.3 Alternative: S3 Express One Zone

- Workers download the index directly from S3 Express (single-AZ, high throughput)
- Eliminates cross-AZ transfer costs
- Requires each worker to copy ~30 GiB to local EBS before loading — adds 1–3 min vs. NFS mount
- Better for very large clusters (>100 workers) where NFS becomes a bottleneck

---

## 8. Quality Filtering

### 8.1 Pre-Alignment Filtering (metadata level)

Applied during the SRA metadata query phase:

- **Organism**: `Homo sapiens` (note: false positives are known to occur)
- **Platform**: Illumina
- **Library layout**: Paired-end
- **File size**: 200 MB – 30 GB compressed
- **Library strategy**: RNA-seq
- **Sample up to 400 IDs per tissue** (expect ~50% to pass all quality filters, yielding 100–200 good samples)

### 8.2 During-Alignment Filtering (early stopping)

Monitor `Log.progress.out` in real time:

- After processing ≥ 10% of total reads:
  - If mapping rate < 30%: **abort alignment** (likely non-human data, single-cell, or heavily degraded sample)
- This catches false positives from SRA metadata and saves ~23% of total STAR compute time

### 8.3 Post-Alignment Filtering

Applied after STAR completes:

- **Mapping rate threshold**: Discard samples with final uniquely-mapped rate < 30% (from `Log.final.out`)
- **Total reads threshold**: Discard samples with fewer than 1 million mapped reads (insufficient depth)
- **Duplication rate**: Flag samples with >80% duplicate reads for manual review
- **Gene detection**: Discard samples detecting fewer than 5,000 genes above a minimum count threshold

### 8.4 Per-Tissue Sample Sufficiency

- Target: 100–200 good-quality samples per tissue type
- If a tissue has fewer than 100 passing samples after filtering: flag for additional SRA queries with relaxed metadata criteria
- Tissues with mapping rates consistently below 57% (the low end observed in the large-scale experiment) are flagged for manual review of query terms

---

## 9. Cost Estimation

### 9.1 Compute Costs

Based on the published large-scale experiment results (7,216 files, 50 r7a.2xlarge spot instances, 1,102.5 node-hours):

| Component | Unit Cost | Quantity | Subtotal |
|---|---|---|---|
| r7a.2xlarge Spot (50–60% discount) | ~$0.24–0.30/hr | 1,103 node-hours | **$265 – $331** |
| NFS server (c6in.xlarge, on-demand) | $0.22/hr | 24 hours | **$5** |
| Orchestrator (t3.xlarge, on-demand) | $0.17/hr | 30 hours | **$5** |
| **Compute total** | | | **$275 – $341** |

### 9.2 Storage Costs

| Component | Unit Cost | Quantity | Subtotal |
|---|---|---|---|
| EBS gp3 (550 GiB × 50 workers, ~24h) | $0.08/GiB-month | 27,500 GiB for 1 day | **$59** |
| S3 storage (results, ~50 GiB ongoing) | $0.023/GiB-month | 50 GiB | **$1.15/month** |
| EBS for NFS (50 GiB, 24h) | $0.08/GiB-month | 50 GiB for 1 day | **$0.13** |
| **Storage total (run)** | | | **~$60** |

### 9.3 Data Transfer Costs

| Component | Unit Cost | Quantity | Subtotal |
|---|---|---|---|
| SRA download (same region, S3→EC2) | Free | 17 TB | **$0** |
| Cross-AZ NFS transfer | $0.01/GB | 29.5 GiB × 50 workers | **$15** |
| S3 uploads (results) | Free (inbound) | ~50 GiB | **$0** |
| **Transfer total** | | | **~$15** |

### 9.4 Total Estimated Cost

| Category | Cost |
|---|---|
| Compute | $275 – $341 |
| Storage | ~$60 |
| Data transfer | ~$15 |
| DynamoDB, SQS, CloudWatch | ~$5 |
| **Grand total** | **~$355 – $421** |

This aligns with the published figure of ~$477 (which included all optimizations and was measured at actual spot prices). The estimate of ~$0.066 per FASTQ file from the paper is a useful per-sample benchmark.

**On-demand fallback cost**: If spot instances are unavailable, on-demand r7a.2xlarge at $0.6086/hr would approximately double compute costs to ~$670, bringing the total to ~$750.

---

## 10. Testing Approach

### 10.1 Phase 1: Single-Sample Smoke Test (1–2 hours)

**Goal**: Validate tool invocations, parameters, and data flow end-to-end.

1. Launch one r7a.2xlarge instance manually
2. Run the full pipeline on a single known-good SRA ID (e.g., a small file ~1 GiB from one of the target tissues)
3. Verify:
   - prefetch downloads successfully
   - fasterq-dump produces valid paired FASTQ files
   - STAR produces `ReadsPerGene.out.tab` with expected gene count format
   - Mapping rate is reasonable (>50% for a known-good sample)
   - Upload to S3 works
   - DynamoDB record is created
4. Run on one known-bad sample (e.g., a file known to have low mapping rate) to verify early stopping triggers correctly

### 10.2 Phase 2: Small Batch Test (4–6 hours)

**Goal**: Validate orchestration, autoscaling, and error handling with 50–100 samples.

1. Select 5 samples per tissue type (100 total) — mix of small, medium, and large files
2. Deploy the full infrastructure via Terraform/CloudFormation
3. Enqueue all 100 SRA IDs into SQS
4. Launch autoscaling group with desired=5 instances
5. Monitor:
   - Worker loop stability (do workers process multiple samples in sequence?)
   - SQS message lifecycle (are messages deleted on success, re-enqueued on failure?)
   - Spot interruption handling (can force-test by manually terminating an instance)
   - EBS disk usage (does cleanup prevent disk exhaustion?)
   - NFS index loading time for 5 workers
6. Run DESeq2 normalization on one tissue type's completed counts
7. Validate output TSV format and gene count values

### 10.3 Phase 3: Medium-Scale Validation (12–24 hours)

**Goal**: Stress-test at ~10% scale (700 samples).

1. Select 35 samples per tissue type (700 total)
2. Run with 20 spot instances
3. Measure:
   - End-to-end wall clock time
   - Per-sample processing time distribution
   - Spot interruption rate and recovery
   - Cost tracking (AWS Cost Explorer tags)
   - Early stopping trigger rate
4. Verify DESeq2 normalization across all 20 tissue types
5. Compare mapping rate distributions against published benchmarks (57–87% per tissue)

### 10.4 Phase 4: Full-Scale Execution (24–30 hours)

1. Enqueue all ~7,250 SRA IDs
2. Run with 50 instances (scale up to 80 if queue drains slowly)
3. Expected wall clock: ~22 hours (based on published 1,102 node-hours / 50 instances)
4. Monitor via CloudWatch dashboards:
   - SQS queue depth
   - Active instance count
   - Per-instance CPU/memory utilization
   - DynamoDB write throughput
5. Post-run:
   - Generate per-tissue sample counts and mapping rate histograms
   - Run DESeq2 for all 20 tissue types
   - Validate final atlas completeness (≥100 good samples per tissue)

---

## 11. Infrastructure as Code

### 11.1 Terraform Modules

```
terraform/
├── modules/
│   ├── networking/         # VPC, subnets, security groups
│   ├── nfs_server/         # NFS instance, EBS, NFS config
│   ├── sqs/                # Main queue + dead-letter queue
│   ├── dynamodb/           # Metadata table
│   ├── s3/                 # Results bucket
│   ├── autoscaling/        # Launch template, ASG, scaling policies
│   ├── ami/                # Packer config for custom AMI
│   └── monitoring/         # CloudWatch dashboards, SNS alerts
├── environments/
│   ├── test/               # 5 instances, small queue
│   └── production/         # 50 instances, full dataset
└── main.tf
```

### 11.2 Custom AMI Contents

Built with Packer:

- Base: Amazon Linux 2023 or Ubuntu 22.04
- SRA Toolkit 3.0.x (`prefetch`, `fasterq-dump`)
- STAR 2.7.10b
- R 4.x + DESeq2 + dependencies
- AWS CLI v2
- NFS client utilities (`nfs-common`)
- Pipeline worker script (Python or Bash)
- CloudWatch agent

---

## 12. Portability and Adaptability Assessment

### 12.1 AWS Service Dependencies and Vendor Lock-in

| AWS Service | Lock-in Risk | Portable Alternative |
|---|---|---|
| **EC2 + Autoscaling** | Medium | Any cloud VM service (GCE, Azure VMs); Kubernetes for cloud-agnostic orchestration |
| **SQS** | Medium | RabbitMQ, Redis queues, Apache Kafka; any message broker |
| **S3** | Low | Any object storage (GCS, Azure Blob); MinIO for on-premise |
| **DynamoDB** | Medium | PostgreSQL, MongoDB, any key-value store |
| **EBS gp3** | Low | Any cloud block storage; local NVMe on bare metal |
| **CloudWatch** | Low | Prometheus + Grafana (widely used, fully portable) |
| **EC2 Spot** | Medium | GCP Preemptible VMs, Azure Spot VMs; SLURM preemption on HPC |
| **Custom AMI** | Medium | Docker containers (fully portable); Singularity for HPC |

**Overall lock-in assessment**: The architecture uses AWS services for convenience, but no component is deeply coupled to AWS-specific APIs. The core pipeline logic (prefetch → fasterq-dump → STAR → DESeq2) is entirely portable — it's the same toolchain as the original SLURM scripts.

### 12.2 Hard-Coded Assumptions

| Assumption | Impact | Mitigation |
|---|---|---|
| **us-east-1 region** | SRA data is hosted here; running elsewhere incurs cross-region transfer costs (~$0.02/GB × 17 TB = ~$340) | Keep in us-east-1, or replicate a subset of SRA data to target region |
| **STAR version 2.7.10b** | Specific version for reproducibility; index format may differ across versions | Pin version in AMI/container; document version |
| **Ensembl release 111** | Newer releases may change gene annotations | Parameterize genome release; rebuild index when updating |
| **GRCh38 toplevel assembly** | Includes all scaffolds; alternative "primary_assembly" is also common | Make assembly choice configurable |
| **30% mapping rate threshold** | Appropriate for bulk RNA-seq atlas but may be too strict or too lenient for other use cases | Expose as configurable parameter |
| **Paired-end reads only** | Excludes single-end libraries | Add single-end mode as pipeline parameter |
| **r7a.2xlarge instance type** | Best cost-efficiency today; may change with new instance generations | Parameterize instance type in launch template |

### 12.3 Ease of Installation

| Component | Installation Complexity | Notes |
|---|---|---|
| SRA Toolkit | Simple | Pre-built binaries; `conda install sra-tools` also works |
| STAR | Moderate | Requires compilation from source on some platforms; ~5 min build; conda also available |
| DESeq2 | Moderate | R package from Bioconductor; dependency chain can be complex; use pre-built Docker image |
| Terraform | Simple | Single binary download |
| Pipeline worker script | Simple | Python or Bash; minimal dependencies |

**Docker-based deployment** is strongly recommended: a single Dockerfile encapsulating all bioinformatics tools eliminates installation complexity and ensures reproducibility. This also enables deployment on:
- **Kubernetes** (any cloud or on-premise)
- **AWS ECS/Fargate** (serverless containers, validated by Kica et al. 2025 — but 50% more expensive than EC2)
- **HPC with Singularity** (convert Docker → Singularity image)

### 12.4 Component Replaceability

| Component | Alternatives | Switching Effort |
|---|---|---|
| **STAR** (aligner) | HISAT2 (less RAM, faster, slightly less accurate); Salmon/Kallisto (pseudoaligners, faster, less accurate, no BAM) | Medium — different parameters, different output formats; downstream normalization unchanged if using GeneCounts-equivalent output |
| **DESeq2** (normalization) | edgeR (R), TPM/FPKM calculation (simpler but less rigorous), Salmon + tximport (already in original scripts) | Low — different R functions but same input/output concept |
| **SRA Toolkit** (download) | Direct HTTPS/FTP download from NCBI; AWS CLI `aws s3 cp` from SRA S3 bucket | Low — just a different download command |
| **SQS** (queue) | Any message queue; a simple file listing + progress tracking in a database | Low — queue interface is minimal (send, receive, delete) |
| **EC2** (compute) | AWS Batch, ECS/Fargate, Kubernetes, SLURM cluster, Nextflow + any executor | Medium — requires rewriting orchestration layer |
| **Terraform** (IaC) | CloudFormation (AWS-only), Pulumi, manual setup | Medium — rewrite IaC templates |

### 12.5 Workflow Manager Alternatives

The proposed architecture uses a custom SQS-based worker loop, which is simple and proven. For teams preferring established workflow managers:

| Workflow Manager | Pros | Cons |
|---|---|---|
| **Nextflow** | Native AWS Batch integration; DSL for bioinformatics pipelines; excellent resume/retry; large community | Additional abstraction layer; learning curve |
| **Snakemake** | Familiar to bioinformaticians; supports cloud execution | Less mature cloud support than Nextflow |
| **AWS Step Functions** | Fully managed; visual workflow; native AWS integration | Vendor lock-in; 25,000 event history limit |
| **Apache Airflow** | Widely used; DAG-based; portable | Heavy infrastructure; designed for scheduling rather than HPC-scale parallel data processing |
| **Cromwell/WDL** | Broad Institute standard; strong bioinformatics ecosystem | Complex setup; Java-based |

**Recommendation**: For maximum portability, containerize the per-sample pipeline logic and use Nextflow as the orchestrator. Nextflow can target AWS Batch, Google Life Sciences, Azure Batch, SLURM, Kubernetes, or local execution with minimal configuration changes — making the same pipeline definition runnable across all major platforms. For maximum simplicity and cost-efficiency on AWS specifically, the custom SQS-based approach from the published papers is well-validated.

### 12.6 Multi-Cloud / On-Premise Portability Path

To run this pipeline outside AWS:

1. **Containerize**: Package all tools into a Docker image (already recommended above)
2. **Replace SQS**: Use RabbitMQ, Redis, or a simple task file
3. **Replace S3**: Use any object store, or a shared filesystem (NFS/Lustre on HPC)
4. **Replace DynamoDB**: Use PostgreSQL or SQLite for metadata tracking
5. **Replace EC2 Spot**: Use equivalent preemptible VMs, or a SLURM partition
6. **Replace Autoscaling**: Use Kubernetes HPA, SLURM job arrays, or manual scaling
7. **NFS index**: Already portable (NFS works on any Linux system; the original HPC pipeline used a shared filesystem at `/net/ascratch/`)

The core data processing logic (the bash commands running prefetch, fasterq-dump, STAR, and the R script for DESeq2) requires **zero modification** across environments. Only the orchestration and infrastructure layers need adaptation.

---

## 13. Monitoring and Observability

### 13.1 CloudWatch Dashboard

- **Queue depth** (SQS `ApproximateNumberOfMessagesVisible`): Tracks remaining work
- **Active instances** (ASG `GroupInServiceInstances`): Tracks cluster size
- **Spot interruptions** (custom metric from instance metadata): Tracks cost of interruptions
- **Samples processed per hour** (custom metric from DynamoDB writes): Tracks throughput
- **Mapping rate distribution** (custom metric): Tracks data quality

### 13.2 Alerts (via SNS)

- Queue has been empty for 30 minutes → Pipeline may be complete; verify
- Dead-letter queue has > 10 messages → Systematic failure; investigate
- No samples processed in 30 minutes → Workers may be stuck; check instance health
- Spot capacity drops below 30 instances → Consider on-demand fallback or alternative AZ

### 13.3 DynamoDB Metadata Schema

```
Table: transcriptomics_atlas_samples
- sra_id (PK): String
- tissue_type: String
- status: String (QUEUED | DOWNLOADING | ALIGNING | COMPLETED | FAILED | LOW_MAPPING_RATE | EARLY_STOPPED)
- mapping_rate: Number
- total_reads: Number
- uniquely_mapped_reads: Number
- processing_time_seconds: Number
- instance_id: String
- timestamp: String
- error_message: String (optional)
- star_log: String (S3 path to log file)
- counts_file: String (S3 path to GeneCounts file)
```

---

## 14. Timeline Summary

| Phase | Duration | Key Activities |
|---|---|---|
| **Setup** | 2–3 days | Build AMI, write Terraform, build STAR index, prepare SRA ID lists |
| **Phase 1 test** | 2 hours | Single-sample smoke test |
| **Phase 2 test** | 6 hours | 100-sample batch test with full infrastructure |
| **Phase 3 test** | 24 hours | 700-sample medium-scale validation |
| **Fix issues** | 1–2 days | Address any failures from testing |
| **Phase 4 production** | 24–30 hours | Full 7,250-sample run |
| **Post-processing** | 4 hours | DESeq2 normalization for all 20 tissues, validation |
| **Total** | ~1–2 weeks | Including buffer for debugging |

---

## 15. Risk Register

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Spot capacity unavailable for r7a.2xlarge | Medium | Delays | Configure fallback to r6a.2xlarge, r7i.2xlarge; use capacity-optimized allocation |
| SRA download throttling by NCBI | Low | Delays | Throttle concurrent prefetch calls; use exponential backoff; contact NCBI for bulk access |
| More than 50% samples fail quality filters | Low | Insufficient atlas coverage | Pre-query additional SRA IDs beyond 400 per tissue; relax size filters if needed |
| EBS volume runs out of space | Low | Job failure | Monitor disk usage; skip files estimated > 20 GB FASTQ output |
| STAR version incompatibility with index | Very Low | Pipeline halt | Pin STAR version in AMI; test index loading in Phase 1 |
| NFS server failure | Very Low | All workers stalled | NFS runs on on-demand instance (no spot risk); index is backed up in S3; can relaunch in minutes |
