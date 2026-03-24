# Plan

## AWS-Based RNA-seq Pipeline for Building a Human Transcriptomics Atlas

This plan describes a scalable AWS architecture for uniformly processing ~7,250 RNA-seq samples from the NCBI Sequence Read Archive across 20 human tissue types into normalized gene expression matrices.

---

## 1. Architecture Overview

The pipeline uses a queue-driven, autoscaling worker architecture on AWS:

- **Amazon SQS** — job queue holding SRA IDs to be processed
- **EC2 Spot instances** (AutoScaling Group) — worker nodes that poll the queue, download SRA files, convert to FASTQ, run STAR alignment, and upload results
- **NFS server** (single EC2 instance) — hosts the precomputed STAR genome index, mounted by all workers
- **Amazon S3** — stores final results (gene count files, BAM files, logs)
- **Amazon DynamoDB** — tracks per-sample processing metadata (status, mapping rate, timing, errors)
- **Amazon CloudWatch** — collects instance-level metrics and pipeline logs
- **Terraform** — infrastructure-as-code for reproducible deployment

```
┌─────────────┐     ┌─────────┐     ┌──────────────────────────────┐
│ NCBI SRA    │     │  SQS    │     │  EC2 AutoScaling Group       │
│ (S3, us-    │────▶│  Queue  │────▶│  (r7a.2xlarge Spot workers)  │
│  east-1)    │     │(SRA IDs)│     │                              │
└─────────────┘     └─────────┘     │  Each worker:                │
                                    │  1. Mount NFS (STAR index)   │
┌─────────────┐                     │  2. Load index into RAM      │
│ NFS Server  │────────────────────▶│  3. Poll SQS for SRA IDs     │
│ (c6in.xlarge│  mount /starindex   │  4. prefetch + fasterq-dump  │
│  + EBS)     │                     │  5. STAR --quantMode         │
└─────────────┘                     │  6. Upload results to S3     │
                                    │  7. Record metadata in DDB   │
                                    └──────────┬───────────────────┘
                                               │
                              ┌─────────┐  ┌───┴─────┐  ┌────────────┐
                              │   S3    │  │DynamoDB  │  │ CloudWatch │
                              │(results)│  │(metadata)│  │ (metrics)  │
                              └─────────┘  └─────────┘  └────────────┘
```

### Why this architecture

- **SQS + AutoScaling** provides elastic, fault-tolerant job distribution without a central scheduler. Workers independently poll, process, and delete messages.
- **EC2 Spot** provides 50–60% cost savings over on-demand; r7a.2xlarge instances show low interruption rates (<1% time loss in a 1,000-file experiment).
- **NFS for index distribution** allows workers to load the 29.5 GiB STAR index directly into memory without copying it to local storage. A single c6in.xlarge can serve 50 workers in ~14 minutes.
- **DynamoDB** prevents duplicate processing and enables idempotent retries.

---

## 2. Pipeline Stages in Detail

### Stage 1: Download and Convert (SRA → FASTQ)

**Tools**: `prefetch` and `fasterq-dump` from SRA Toolkit 3.x

**Process per sample**:
1. Worker receives SRA ID (e.g., `SRR13696760`) from SQS
2. `prefetch <SRA_ID>` downloads the compressed SRA file from the NCBI archive (hosted on S3 in us-east-1 — same region as workers, minimizing transfer costs)
3. `fasterq-dump --split-files <SRA_ID>` converts the SRA file to paired-end FASTQ files (`_1.fastq`, `_2.fastq`)
4. The original SRA file is deleted after successful conversion

**Resource profile**:
- CPU: low (1–2 cores)
- Memory: ~2–4 GB
- Disk I/O: high — FASTQ files are on average 7.5× larger than the compressed SRA file (outliers up to 17×)
- Network: moderate (downloading from S3 within same region)

**Storage requirement**: For a 30 GB SRA file (maximum), FASTQ output can reach ~220 GB. With the SRA file and conversion temp space, a single sample may require up to 550 GiB of disk.

### Stage 2: Alignment (FASTQ → Gene Counts)

**Tool**: STAR 2.7.10b with `--quantMode GeneCounts`

**Process per sample**:
1. STAR loads the precomputed genome index from NFS into shared memory (first alignment only; subsequent alignments on the same worker reuse the loaded index)
2. STAR aligns paired-end reads to the human reference genome:
   ```
   STAR --genomeDir /starindex \
        --readFilesIn <SRA_ID>_1.fastq <SRA_ID>_2.fastq \
        --runThreadN 8 \
        --quantMode GeneCounts \
        --outSAMtype BAM SortedByCoordinate \
        --outFileNamePrefix STAR_<SRA_ID>
   ```
3. STAR produces:
   - `ReadsPerGene.out.tab` — per-gene read counts (primary output for downstream normalization)
   - `Aligned.sortedByCoord.out.bam` — sorted BAM file
   - `Log.final.out` — alignment summary statistics including mapping rate
   - `Log.progress.out` — live progress metrics used for early stopping
4. After alignment completes, FASTQ files are deleted

**Resource profile**:
- CPU: 8 threads (optimal cost-efficiency based on scalability analysis; beyond 8 threads, efficiency drops significantly, especially on SMT instances)
- Memory: ~32–36 GB during alignment (29.5 GiB index + 1–20 GiB for BAM sorting). 93% of runs use 45–55% of 64 GiB
- Disk I/O: high throughput needed for reading FASTQ and writing BAM

**Reference genome**: Ensembl GRCh38 Toplevel, Release 111
- Index size: 29.5 GiB (Release 111 is 12× faster and ~3× smaller than Release 108)
- The index is precomputed once and shared via NFS

### Stage 3: Normalization (Gene Counts → Expression Matrices)

**Tool**: DESeq2 (R) with tximport

**Process** (per tissue type, after all samples for that tissue are aligned):
1. Collect all `ReadsPerGene.out.tab` files for samples belonging to one tissue type that passed quality filtering
2. Import gene-level counts into DESeq2
3. Estimate size factors for cross-sample normalization
4. Export normalized count matrices as TSV files

```r
library(DESeq2)
dds <- DESeqDataSetFromMatrix(countData = count_matrix,
                               colData = sample_metadata,
                               design = ~ 1)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)
write.table(normalized_counts, file = "tissue_normalized_counts.tsv",
            sep = "\t", quote = FALSE, col.names = NA)
```

**Resource profile**: Low — a single m5.large instance can normalize all 20 tissues sequentially. Each tissue (100–200 samples) takes minutes.

**Dependency**: This stage runs only after all per-tissue alignment jobs complete. It can be triggered by monitoring DynamoDB for tissue-level completion.

---

## 3. Pipeline Orchestration

### Job Queue Design

1. **Populate SQS queue**: A preparation script queries the NCBI SRA metadata API for each of the 20 tissue types, applies selection criteria (human, Illumina, paired-end, 200 MB–30 GB compressed), samples up to 400 SRA IDs per tissue, and publishes all ~7,250 SRA IDs to the SQS queue. Each message contains:
   - SRA ID
   - Tissue type label
   - Expected compressed file size (from metadata)

2. **SQS configuration**:
   - Visibility timeout: 120 minutes (accommodates the longest files — up to 30 GB SRA → alignment can take 2+ hours)
   - Message retention: 14 days
   - Dead-letter queue (DLQ): after 3 failed receive attempts, messages move to the DLQ for manual inspection

### Worker Lifecycle

Each EC2 worker runs a boot script (baked into the AMI or via user-data) that:

1. Mounts the NFS share containing the STAR genome index
2. Loads the STAR index into shared memory (`STAR --genomeLoad LoadAndKeep`)
3. Enters a polling loop:
   - Receive message from SQS (long polling, 20s)
   - Process the SRA ID through all three stages (download → convert → align)
   - On success: delete the SQS message, upload results to S3, write metadata to DynamoDB
   - On failure: log error to DynamoDB, let the SQS visibility timeout expire (message returns to queue for retry)
   - If queue is empty for 5 minutes: instance signals the AutoScaling Group for scale-in

### AutoScaling Group Configuration

- **Launch template**: r7a.2xlarge Spot instances, custom AMI with STAR, SRA Toolkit, and pipeline scripts pre-installed
- **Desired capacity**: 50 instances (processes ~7,250 files in ~22 hours)
- **Min/Max**: 0 / 60
- **Scaling policy**: Target tracking on SQS `ApproximateNumberOfMessagesVisible` — scale out when queue depth > 0, scale in when queue is empty
- **Spot allocation**: Use capacity-optimized allocation strategy with fallback instance types (r7a.2xlarge preferred, r6a.2xlarge and r7i.2xlarge as alternatives)
- **Instance termination protection**: Workers register a lifecycle hook — on Spot interruption (2-min warning), the current SRA ID's SQS message visibility is reset so another worker can pick it up

### Normalization Trigger

- A scheduled Lambda function (or a lightweight coordinator script) periodically queries DynamoDB to check if all samples for a given tissue type have been processed
- When a tissue type reaches its target count of successfully aligned samples (100–200 with mapping rate ≥ 30%), the Lambda launches an EC2 instance (or Fargate task) to run the DESeq2 normalization R script for that tissue
- Alternatively, all 20 normalizations can run after the full pipeline completes, on a single instance sequentially

---

## 4. Resource Management

### Compute — EC2 Instance Selection

| Component | Instance Type | vCPU | RAM | Rationale |
|---|---|---|---|---|
| STAR workers | r7a.2xlarge (Spot) | 8 | 64 GiB | Best cost-efficiency for STAR. AMD EPYC 9R14 provides fastest processing. 8 vCPU = 8 physical cores (no SMT), optimal thread count for STAR. 64 GiB fits index (29.5 GiB) + BAM sorting overhead |
| NFS server | c6in.xlarge | 4 | 8 GiB | High network bandwidth (up to 30 Gbps) for serving index to 50 workers simultaneously |
| Normalization | m5.large | 2 | 8 GiB | DESeq2 is lightweight; runs per-tissue normalization sequentially |

### Storage

| Storage | Type | Size | IOPS/Throughput | Purpose |
|---|---|---|---|---|
| Worker scratch | EBS gp3 | 550 GiB per worker | 500 MiB/s, 3000 IOPS | Holds SRA, FASTQ, and BAM files during processing. One sample at a time per worker |
| NFS index volume | EBS gp3 | 50 GiB | Default | Holds the 29.5 GiB STAR genome index |
| Results | S3 bucket | ~500 GiB total | N/A | Gene count files, BAM files (optional), logs |

**Why gp3 for workers**: The pipeline requires sustained sequential read/write throughput for FASTQ files. gp3 at 500 MiB/s and 3000 IOPS is sufficient and more cost-effective than io2 or gp2.

**Disk lifecycle per sample**:
1. `prefetch` writes SRA file (0.2–30 GB)
2. `fasterq-dump` writes FASTQ files (1.5–220 GB) + temp space → delete SRA file
3. STAR reads FASTQ, writes BAM + counts → delete FASTQ files
4. Upload gene counts to S3 → delete local BAM (or upload BAM too, if needed)
5. Disk is reused for the next sample

### Memory

- STAR index (Release 111, Toplevel): 29.5 GiB loaded into shared memory
- STAR alignment working memory: ~2–5 GiB
- BAM sorting: typically 1–2 GiB, outliers up to 20.5 GiB
- Total peak: ~35–55 GiB → fits within 64 GiB with headroom

---

## 5. STAR Genome Index Distribution

### Approach: NFS Server

1. **One-time index generation**: Run `STAR --runMode genomeGenerate` on a high-memory instance (r7a.2xlarge) with the GRCh38 Toplevel FASTA (Release 111) and Ensembl GTF annotations:
   ```
   STAR --runThreadN 8 \
        --runMode genomeGenerate \
        --genomeDir /starindex \
        --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
        --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
        --limitGenomeGenerateRAM 60000000000
   ```
   This produces a 29.5 GiB index directory. Store a backup copy on S3.

2. **NFS server setup**: Launch a c6in.xlarge instance with a 50 GiB EBS volume containing the index. Export the index directory via NFS.

3. **Worker initialization**: Each worker mounts the NFS share and runs `STAR --genomeLoad LoadAndKeep` to load the index into shared memory. For 50 workers connecting concurrently, initialization completes in ~14 minutes (8.3 min observed in experiments).

4. **Cost**: Running the NFS server for the full experiment (~24 hours) costs ~$6. Cross-AZ data transfer for index loading costs ~$0.30 per worker ($15 total for 50 workers).

### Alternative considered: EFS

Amazon EFS (Elastic File System) would eliminate the need to manage an NFS server and provide automatic scaling. However, EFS throughput in bursting mode may bottleneck when 50 workers simultaneously read 29.5 GiB. Provisioned throughput mode would work but at higher cost. EFS is a viable option for smaller-scale or ongoing/maintenance processing.

---

## 6. Early Stopping and Quality Filtering

### Problem

SRA metadata queries can return false positives (non-human data, single-cell libraries mislabeled as bulk RNA-seq). Running full alignment on these wastes compute. Input quality cannot be reliably determined before alignment.

### Early Stopping During STAR Alignment

STAR writes live progress statistics to `Log.progress.out`, including the current mapping rate after each chunk of reads is processed. The pipeline implements an early stopping monitor:

1. A background process monitors `Log.progress.out` during alignment
2. After at least 10% of total reads have been processed, if the mapping rate is below 30%, the STAR process is killed
3. The sample is marked as `FAILED_LOW_MAPPING_RATE` in DynamoDB
4. Resources are freed for the next sample

**Impact**: In a large-scale experiment with 7,216 files, early stopping reduced total STAR execution time by 23%. Approximately 3.8% of files are terminated early (mostly single-cell data that passed metadata filters).

### Post-Alignment Quality Filter

For samples that complete alignment:
1. Parse `Log.final.out` for the final uniquely-mapped read percentage
2. If the mapping rate is below 30%, mark the sample as `LOW_QUALITY` in DynamoDB — its gene counts are excluded from normalization
3. Only samples with mapping rate ≥ 30% proceed to the normalization stage

### Per-Tissue Sampling Strategy

- Up to 400 SRA IDs are queued per tissue type to account for quality filtering losses
- Target: 100–200 good-quality samples per tissue after filtering
- If a tissue type has fewer than 100 passing samples, it is flagged for manual review (possible metadata refinement or relaxed threshold)

---

## 7. Error Handling

### Download Failures

| Error | Handling |
|---|---|
| `prefetch` network timeout / partial download | Retry up to 3 times with exponential backoff. SQS visibility timeout ensures automatic retry if worker crashes |
| SRA file not found / access denied | Log to DynamoDB as `DOWNLOAD_FAILED`, delete SQS message (no retry — the file doesn't exist) |
| Disk full during `fasterq-dump` | Should not happen with 550 GiB EBS for max 30 GB SRA files. If it does, log error, clean up partial files, let SQS message return to queue |

### Alignment Failures

| Error | Handling |
|---|---|
| STAR out-of-memory (BAM sorting on very large files) | Log as `OOM_ERROR` in DynamoDB. The ~1% of files causing OOM can be retried on a larger instance (r7a.4xlarge) or skipped |
| Early stopping (mapping rate < 30% at 10% of reads) | Kill STAR, log as `EARLY_STOPPED`, delete intermediate files, proceed to next sample |
| STAR crash / segfault | Log error, let SQS message return to queue for retry on another worker. After 3 failures → DLQ |

### Spot Interruptions

- EC2 provides a 2-minute warning before Spot termination
- Worker catches the interruption signal, resets the SQS message visibility (so another worker picks up the job), and shuts down gracefully
- Observed impact: 5 interruptions out of 1,000 files processed, <1% time loss. At 7,250-file scale with 50 instances, expect ~35 interruptions — handled automatically by SQS retry
- No checkpointing is implemented (mean processing time per file is ~8 min; restarting from scratch is cheaper than checkpoint complexity)

### Dead Letter Queue

Messages that fail 3 times are moved to the SQS dead-letter queue. A CloudWatch alarm notifies the operator when the DLQ has messages. These are investigated manually — common causes:
- Corrupted SRA files
- Non-human data that passed metadata filters
- Unusually large files causing OOM

---

## 8. Data Flow and Intermediate Storage Lifecycle

### Per-Sample Data Flow on a Worker

```
Step 1: prefetch
  NCBI S3 ──▶ /data/SRR12345678.sra  (0.2–30 GB)

Step 2: fasterq-dump
  /data/SRR12345678.sra ──▶ /data/SRR12345678_1.fastq  (0.75–220 GB)
                            /data/SRR12345678_2.fastq
  ✗ Delete SRR12345678.sra

Step 3: STAR alignment
  /data/SRR12345678_*.fastq ──▶ /data/STAR_SRR12345678/ReadsPerGene.out.tab
                                /data/STAR_SRR12345678/Aligned.sortedByCoord.out.bam
                                /data/STAR_SRR12345678/Log.final.out
  ✗ Delete *.fastq files

Step 4: Upload & cleanup
  /data/STAR_SRR12345678/ReadsPerGene.out.tab ──▶ s3://atlas-results/<tissue>/SRR12345678/
  /data/STAR_SRR12345678/Log.final.out         ──▶ s3://atlas-results/<tissue>/SRR12345678/
  ✗ Delete all local STAR output
  ✓ Write metadata row to DynamoDB
  ✓ Delete SQS message
```

### Key Design Decisions

- **One sample at a time per worker**: Simplifies disk management and avoids peak memory conflicts. A worker processes files sequentially from the queue.
- **Aggressive intermediate cleanup**: FASTQ files are deleted immediately after STAR completes. SRA files are deleted after FASTQ conversion. At any point, the worker has at most one sample's intermediates on disk.
- **BAM files**: For the Transcriptomics Atlas, the primary output is gene counts (`ReadsPerGene.out.tab`). BAM files can optionally be uploaded to S3 for future reanalysis, but they are large (comparable to FASTQ size) and significantly increase storage costs. The recommendation is to upload only gene count files and logs unless BAM files are explicitly needed.

### S3 Bucket Structure

```
s3://transcriptomics-atlas/
├── index/                          # Backup of STAR genome index
├── results/
│   ├── adipose_tissue/
│   │   ├── SRR12345678/
│   │   │   ├── ReadsPerGene.out.tab
│   │   │   └── Log.final.out
│   │   ├── SRR12345679/
│   │   └── ...
│   ├── breast_cells/
│   └── ... (20 tissue directories)
├── normalized/
│   ├── adipose_tissue_normalized_counts.tsv
│   ├── breast_cells_normalized_counts.tsv
│   └── ... (20 files)
└── logs/
    └── pipeline_run_20260324/
```

---

## 9. Cost Estimation

### Compute Costs

| Component | Instances | Hours | On-Demand $/hr | Spot $/hr (~50% discount) | Total |
|---|---|---|---|---|---|
| STAR workers (r7a.2xlarge) | 50 | ~22 hrs each = 1,100 instance-hrs | $0.6086 | ~$0.30 | **~$330** |
| NFS server (c6in.xlarge) | 1 | 24 hrs | $0.2268 | On-demand | **~$5.50** |
| Normalization (m5.large) | 1 | 2 hrs | $0.096 | On-demand | **~$0.20** |
| **Compute subtotal** | | | | | **~$336** |

### Storage Costs

| Component | Size | Duration | Unit Cost | Total |
|---|---|---|---|---|
| EBS gp3 (50 workers × 550 GiB) | 27.5 TiB | ~24 hrs | $0.08/GiB-month | **~$73** |
| EBS gp3 (NFS server) | 50 GiB | 24 hrs | $0.08/GiB-month | **~$0.13** |
| S3 (gene counts + logs) | ~10 GiB | Ongoing | $0.023/GB-month | **~$0.23/month** |
| S3 (BAM files, optional) | ~50 TiB | Ongoing | $0.023/GB-month | **~$1,150/month** |
| **Storage subtotal (without BAMs)** | | | | **~$73** |

### Data Transfer Costs

| Transfer | Volume | Unit Cost | Total |
|---|---|---|---|
| NCBI SRA download (S3 → EC2, same region) | 17 TB | Free (same region) | **$0** |
| NFS → workers (cross-AZ index loading) | 29.5 GiB × 50 workers | $0.01/GB | **~$15** |
| EC2 → S3 (results upload) | ~10 GiB | Free | **$0** |
| **Transfer subtotal** | | | | **~$15** |

### Total Estimated Cost

| Category | Cost |
|---|---|
| Compute (Spot) | ~$336 |
| Storage (EBS, 24 hrs) | ~$73 |
| Data transfer | ~$15 |
| DynamoDB (7,250 writes + reads) | ~$1 |
| **Total** | **~$425–$500** |

This aligns with the $477 reported in the large-scale experiment (compute 70%, storage 18.5%, data transfer 11.5%). Per-file cost: ~$0.066.

### Cost Optimization Levers

- **Early stopping** saves ~23% of STAR compute time (~$70)
- **Spot instances** save ~50% of compute costs (~$330 savings vs. on-demand)
- **Release 111 index** (vs. Release 108) provides 12× faster alignment with a 3× smaller index, enabling cheaper instance types
- **Skip BAM upload** to S3 saves ~$1,150/month in storage
- **Reduce EBS size** for workers processing only small files (97% of SRA files < 10 GB): a dual-queue architecture with 200 GiB EBS for the small-file queue would reduce EBS costs by ~60%

---

## 10. Testing Approach

### Phase 1: Single-Sample Validation (1–2 hours)

**Goal**: Verify that the full pipeline (download → convert → align → count) works end-to-end on a single EC2 instance.

1. Launch one r7a.2xlarge on-demand instance with the custom AMI
2. Generate the STAR index from GRCh38 Release 111 (or download from S3 backup)
3. Process 3 known-good SRA IDs of different sizes (small ~1 GB, medium ~5 GB, large ~15 GB)
4. Verify outputs:
   - FASTQ files are paired-end and non-empty
   - `ReadsPerGene.out.tab` contains expected gene count columns
   - `Log.final.out` shows reasonable mapping rate (>50% for known-good samples)
   - BAM file is valid (samtools quickcheck)
5. Test early stopping with a known-bad SRA ID (e.g., single-cell data with low mapping rate)

### Phase 2: Infrastructure Integration Test (2–4 hours)

**Goal**: Validate SQS → EC2 → S3/DynamoDB data flow with a small cluster.

1. Set up the full infrastructure with Terraform (SQS, AutoScaling Group, NFS, S3, DynamoDB)
2. Load 20 SRA IDs (1 per tissue type) into the SQS queue
3. Launch 5 worker instances
4. Verify:
   - Workers correctly poll SQS and process samples
   - NFS index distribution works (all 5 workers load the index)
   - Results appear in S3 with correct directory structure
   - DynamoDB contains metadata for all 20 samples
   - SQS messages are deleted on success
   - Failed samples go to DLQ after retries

### Phase 3: Medium-Scale Stress Test (4–8 hours)

**Goal**: Test at ~10% scale to identify bottlenecks and validate cost estimates.

1. Load 725 SRA IDs (mixed sizes, all 20 tissues) into the SQS queue
2. Launch 20 worker instances
3. Monitor:
   - CloudWatch metrics: CPU utilization, memory usage, disk I/O
   - Processing throughput (samples/hour)
   - Spot interruption handling
   - Early stopping rate
   - Error rate and DLQ accumulation
4. Run DESeq2 normalization on completed tissues to validate the full pipeline
5. Compare actual costs against estimates
6. Expected duration: ~8 hours, expected cost: ~$50

### Phase 4: Full-Scale Execution (~22 hours)

**Goal**: Process all ~7,250 SRA IDs.

1. Load all SRA IDs into SQS
2. Launch with 50 workers
3. Monitor via CloudWatch dashboards
4. After completion:
   - Verify DynamoDB shows all samples processed (success or categorized failure)
   - Check DLQ for unresolved failures
   - Run DESeq2 normalization for all 20 tissues
   - Validate that each tissue has 100–200 good-quality samples
   - Spot-check normalized count matrices for biological plausibility

### Validation Checks for Normalized Output

- Each tissue's normalized count matrix should have 100–200 columns (samples) and ~60,000 rows (Ensembl gene IDs)
- Housekeeping genes (GAPDH, ACTB) should show high, consistent expression across samples within a tissue
- Tissue-specific marker genes should show expected enrichment (e.g., ALB in liver, MYH7 in heart muscle)
- Principal Component Analysis (PCA) on normalized counts should cluster samples by tissue type

---

## 11. Custom AMI Contents

The worker AMI should include:

| Software | Version | Purpose |
|---|---|---|
| SRA Toolkit | 3.x | `prefetch`, `fasterq-dump` |
| STAR | 2.7.10b | Alignment with `--quantMode GeneCounts` |
| samtools | 1.x | BAM validation (optional) |
| AWS CLI v2 | Latest | S3 uploads, DynamoDB writes |
| NFS client (`nfs-utils`) | OS default | Mount NFS share for STAR index |
| Python 3.x | 3.9+ | Pipeline orchestration script |
| CloudWatch agent | Latest | Instance metrics |

The pipeline orchestration script (Python) on each worker handles:
- SQS polling and message management
- Sequential execution of prefetch → fasterq-dump → STAR
- Early stopping monitoring (background thread watching `Log.progress.out`)
- S3 upload of results
- DynamoDB metadata writes
- Spot interruption signal handling
- Disk cleanup between samples

---

## 12. Infrastructure as Code (Terraform)

Key Terraform resources:

```
# Core infrastructure
aws_sqs_queue.pipeline_queue          # Main job queue
aws_sqs_queue.pipeline_dlq            # Dead letter queue
aws_s3_bucket.results                 # Results storage
aws_dynamodb_table.metadata           # Processing metadata

# Compute
aws_launch_template.worker            # r7a.2xlarge Spot, custom AMI, user-data
aws_autoscaling_group.workers         # Min 0, Max 60, desired 50
aws_autoscaling_policy.scale_on_queue # Target tracking on SQS depth

# NFS server
aws_instance.nfs_server               # c6in.xlarge with EBS
aws_security_group.nfs                # Allow NFS (port 2049) from worker SG

# Monitoring
aws_cloudwatch_dashboard.pipeline     # Custom dashboard
aws_cloudwatch_metric_alarm.dlq       # Alert on DLQ messages

# Networking
aws_vpc, aws_subnet, aws_security_group  # All in us-east-1
```

---

## 13. Monitoring and Observability

### CloudWatch Dashboard

- **Queue depth**: SQS `ApproximateNumberOfMessagesVisible` — shows remaining work
- **Active workers**: AutoScaling Group `GroupInServiceInstances`
- **Processing rate**: Custom metric from DynamoDB (samples completed per 5 min)
- **Error rate**: Custom metric (failures per 5 min)
- **Per-instance**: CPU utilization, memory usage, disk I/O, network throughput

### DynamoDB Metadata Table

| Field | Type | Description |
|---|---|---|
| sra_id (PK) | String | SRA accession ID |
| tissue_type | String | Target tissue label |
| status | String | `QUEUED`, `PROCESSING`, `COMPLETED`, `FAILED_*`, `EARLY_STOPPED` |
| mapping_rate | Number | Final uniquely-mapped read percentage |
| processing_time_sec | Number | Total wall-clock time for the sample |
| star_time_sec | Number | STAR alignment time |
| instance_id | String | EC2 instance that processed this sample |
| s3_path | String | S3 location of results |
| error_message | String | Error details if failed |
| timestamp | String | ISO 8601 completion timestamp |

### Alerts

- DLQ messages > 0 → SNS notification to operator
- AutoScaling Group instances = 0 while queue not empty → alert
- Worker instance CPU < 5% for 30 min → possible hang, alert

---

## 14. Summary of Key Design Decisions

| Decision | Choice | Rationale |
|---|---|---|
| Compute service | EC2 Spot (not Fargate) | 50% cheaper than Fargate for large-scale processing. EC2 processed 1,000 files in 138.6h vs. Fargate's 207h. Fargate better suited for small/maintenance batches |
| Instance type | r7a.2xlarge | Best cost-efficiency: 8 vCPU (physical cores, no SMT), 64 GiB RAM, AMD EPYC 9R14. $3.33 total for 50 STAR alignments vs. $3.63–$4.05 for alternatives |
| STAR threads | 8 | Optimal efficiency — using 16 threads on SMT instances drops to 72–84% efficiency |
| Index distribution | NFS on c6in.xlarge | Simple, fast (14 min for 50 workers), low cost (~$6). Workers load index into shared memory without local copy |
| Genome release | Ensembl 111 (not 108) | 12× faster alignment, 29.5 GiB index (vs. 85 GiB), <1% mapping rate difference |
| Job queue | SQS (not Step Functions, Batch) | Simple, scalable, cost-effective for embarrassingly parallel workloads. No per-job scheduling overhead |
| Early stopping | Kill STAR if mapping rate <30% at 10% of reads | 23% reduction in total STAR time, 19.5% compute savings |
| BAM storage | Skip upload by default | Gene counts are the primary output; BAM upload would add ~$1,150/month in S3 costs |
| Spot interruption handling | Reset SQS message visibility, no checkpointing | Mean processing time is ~8 min; restart is cheaper than checkpoint complexity |
