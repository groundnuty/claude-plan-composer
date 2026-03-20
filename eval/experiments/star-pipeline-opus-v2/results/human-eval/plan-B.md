# Plan

## AWS-Based RNA-seq Pipeline for Building a Human Transcriptomics Atlas

### 1. Architecture Overview

The pipeline processes ~7,250 SRA files across 20 human tissue types through three sequential stages (download/convert → STAR alignment → DESeq2 normalization) using a cloud-native architecture on AWS in the us-east-1 region. The design follows the proven architecture from Kica et al. (2025): EC2 spot instances as workers pulling SRA IDs from an SQS queue, an NFS server distributing the STAR genome index, results stored in S3, and metadata tracked in DynamoDB.

```
┌─────────────┐    ┌─────────────┐    ┌──────────────────────────────────────────────┐
│ NCBI SRA    │    │  Metadata   │    │           NFS on EC2 instance                │
│ (S3 bucket  │    │  query      │──▶ │  (STAR index, ~29.5 GiB)                    │
│  us-east-1) │    │  system     │    └──────────────────┬───────────────────────────┘
└──────┬──────┘    └──────┬──────┘                       │ mount
       │                  │                              ▼
       │                  ▼                 ┌────────────────────────────┐
       │           ┌──────────────┐         │  EC2 Spot Worker Instances │
       │           │  SQS Queue   │────────▶│  (AutoScaling Group)       │
       │           │  (SRA IDs)   │         │  r7a.2xlarge, 50 workers   │
       │           └──────────────┘         └─────────┬──────────────────┘
       │                                              │
       ▼                                              ▼
  prefetch ──▶ fasterq-dump ──▶ STAR ──▶ GeneCounts ──▶ S3 + DynamoDB
```

### 2. Target Tissues

The 20 tissue types (from `tissues_list.txt`), each sampled with up to 400 SRA files to yield 100–200 good-quality aligned samples after quality filtering:

1. Adipose tissue
2. Breast cells
3. Endometrium
4. Endothelium
5. Epithelium
6. Fibrocytes
7. Heart muscle
8. Intestine
9. Kidney cells
10. Liver tissues
11. Lymphocytes
12. Lymphoid tissue
13. Nervous cells
14. Neutrophiles
15. Ovarian cells
16. Prostate tissue
17. Retina
18. Smooth muscle
19. Thyroid cells
20. Urinary bladder

### 3. Pipeline Stages — Detailed Design

#### 3.1 Stage 0: Preparation (One-Time Setup)

**STAR genome index generation:**
- Build the STAR index from `Homo_sapiens.GRCh38.dna.toplevel.fa` (Ensembl release 111) and corresponding GTF annotation file
- Use a single r7a.4xlarge instance (16 vCPU, 128 GiB RAM) with the command:
  ```bash
  STAR --runThreadN 16 --runMode genomeGenerate \
       --genomeDir /star_index \
       --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
       --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
       --limitGenomeGenerateRAM 120000000000
  ```
- Release 111 produces a ~29.5 GiB index (vs. 85 GiB for release 108), which is 12× faster during alignment
- Upload the completed index to an NFS server instance for distribution to workers
- Estimated time: ~1 hour

**Custom AMI creation:**
- Base: Amazon Linux 2023 or Ubuntu 22.04
- Install: SRA Toolkit 3.0+, STAR 2.7.10b, R with DESeq2, CloudWatch agent, NFS client, Python 3 (orchestration scripts)
- Configure SRA Toolkit to use local scratch storage and disable caching
- Bake into an AMI for use by the AutoScaling Group

**NFS server setup:**
- Launch a single c6in.xlarge instance (4 vCPU, 8 GiB RAM, 25 Gbps network)
- Attach an EBS gp3 volume (50 GiB) containing the pre-built STAR index
- Export via NFS; workers mount read-only
- A single c6in.xlarge can distribute the 29.5 GiB index to 50 workers in ~14 minutes
- This instance runs for the entire experiment duration (negligible cost)

**SRA ID collection and SQS population:**
- Query the NCBI SRA database using Entrez/E-utilities for each tissue type with filters: organism=human, platform=Illumina, layout=paired, file size 200 MB–30 GB
- Collect up to 400 SRA IDs per tissue type (~8,000 total candidates)
- Store the tissue-to-SRA mapping in a manifest file (TSV: SRA_ID, tissue_type, expected_size)
- Push all SRA IDs as messages into an SQS queue, with tissue_type as a message attribute

#### 3.2 Stage 1: Download and Convert (Per-Sample)

Each worker instance polls the SQS queue and processes samples sequentially on local storage.

**Download:**
```bash
prefetch --max-size 35G ${SRA_ID} -O /scratch/sra/
```
- SRA data is hosted on AWS S3 in us-east-1, so transfers are fast and free (same region)
- `prefetch` downloads the compressed SRA file to local EBS scratch storage
- Timeout: 30 minutes per file; retry up to 3 times with exponential backoff

**Convert to FASTQ:**
```bash
fasterq-dump --split-files --threads 4 -O /scratch/fastq/ /scratch/sra/${SRA_ID}/${SRA_ID}.sra
```
- `fasterq-dump` is multi-threaded and faster than the older `fastq-dump` used in the original SLURM scripts
- Produces paired-end files: `${SRA_ID}_1.fastq` and `${SRA_ID}_2.fastq`
- FASTQ files are on average 7.5× larger than the source SRA file (outliers up to 17×)
- Temporary space needed: up to 550 GiB for the largest files (30 GB SRA → ~220 GiB FASTQ + working space)

**Cleanup after conversion:**
- Delete the SRA file immediately after successful FASTQ conversion to reclaim disk space

#### 3.3 Stage 2: Alignment with STAR (Per-Sample)

**STAR alignment command:**
```bash
STAR --runThreadN 8 \
     --genomeDir /mnt/nfs/star_index \
     --readFilesIn /scratch/fastq/${SRA_ID}_1.fastq /scratch/fastq/${SRA_ID}_2.fastq \
     --outSAMtype BAM SortedByCoordinate \
     --quantMode GeneCounts \
     --outFileNamePrefix /scratch/star_out/${SRA_ID}_ \
     --outBAMsortingBinsN 50 \
     --limitBAMsortRAM 20000000000
```

Key parameters:
- `--runThreadN 8`: Uses all 8 vCPUs on the r7a.2xlarge instance; research shows best cost-efficiency at 8 threads on this instance type
- `--quantMode GeneCounts`: Produces `ReadsPerGene.out.tab` with per-gene counts (replaces need for separate htseq-count)
- `--outSAMtype BAM SortedByCoordinate`: Sorted BAM for potential downstream use
- `--genomeDir /mnt/nfs/star_index`: Index loaded from NFS mount directly into RAM (~29.5 GiB); once loaded, persists in memory for all subsequent samples on the same instance

**STAR index loading:**
- On first alignment, STAR loads the full index into shared memory (~5-10 minutes from NFS)
- The `--genomeLoad LoadAndKeep` option can be used to keep the index in shared memory for subsequent samples on the same worker
- After the first sample, subsequent samples skip the loading phase entirely

**Early stopping optimization (critical for cost savings):**
- Monitor STAR's `Log.progress.out` file during alignment
- After ≥10% of reads have been processed, check the intermediate mapping rate
- If mapping rate falls below 30%, terminate the STAR process immediately
- This optimization saves ~23% of total STAR execution time across the full dataset
- Early-terminated samples are logged as "low_quality" in DynamoDB with the observed mapping rate

**Post-alignment quality check:**
- Parse `${SRA_ID}_Log.final.out` for the final uniquely mapped reads percentage
- If uniquely mapped rate < 30%: flag as low quality, skip normalization
- Upload `ReadsPerGene.out.tab` (gene counts) and `Log.final.out` to S3
- Delete FASTQ files and BAM files from local storage after successful upload

#### 3.4 Stage 3: Normalization with DESeq2 (Per-Tissue, Batch)

Normalization runs once per tissue type after all samples for that tissue have completed alignment. This is a batch operation, not per-sample.

**Trigger:** A Lambda function monitors DynamoDB for tissue completion (sufficient good-quality samples per tissue). When ≥100 samples with mapping rate ≥30% are available for a tissue, it launches the normalization job.

**Execution environment:** A single r7a.xlarge instance (4 vCPU, 32 GiB RAM) is sufficient — DESeq2 normalization is not memory-intensive for count matrices.

**R script (adapted from existing `salmon_deseq_tximport_export_atlas.R`):**
```R
library(DESeq2)

# Load gene count matrices from STAR ReadsPerGene.out.tab files
tissue <- "adipose_tissue"  # parameterized
count_files <- list.files(paste0("s3://atlas-results/", tissue, "/counts/"),
                          pattern = "ReadsPerGene.out.tab", full.names = TRUE)

# Build count matrix from STAR GeneCounts (column 2 = unstranded counts)
count_matrix <- do.call(cbind, lapply(count_files, function(f) {
  d <- read.table(f, skip = 4, sep = "\t")
  setNames(d$V2, d$V1)
}))

# Create sample metadata
col_data <- data.frame(
  sample = colnames(count_matrix),
  tissue = rep(tissue, ncol(count_matrix)),
  row.names = colnames(count_matrix)
)

# DESeq2 size factor normalization
dds <- DESeqDataSetFromMatrix(countData = count_matrix,
                              colData = col_data,
                              design = ~ 1)  # no experimental design, just normalization
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

# Export
write.table(normalized_counts,
            file = paste0(tissue, "_normalized_counts.tsv"),
            sep = "\t", quote = FALSE, col.names = NA)
```

**Output:** One TSV file per tissue type with normalized gene expression values (genes × samples).

### 4. Pipeline Orchestration

#### 4.1 Job Scheduling and Dependencies

The pipeline uses a **pull-based worker model** with SQS:

1. **SQS Queue** holds all SRA IDs to be processed. Visibility timeout set to 2 hours (covers the longest possible sample processing time).
2. **EC2 workers** (in an AutoScaling Group) continuously poll the queue, process one sample at a time through stages 1–2, then poll for the next.
3. **DynamoDB** tracks the status of each sample: `{SRA_ID, tissue_type, status, mapping_rate, start_time, end_time, error_message}`.
4. **Normalization** (stage 3) is decoupled and triggered per-tissue when enough samples are complete.

**Within-sample dependencies** are enforced sequentially on each worker: download → convert → align → upload. There are no cross-sample dependencies for stages 1–2.

**Cross-sample dependency** exists only for stage 3 (normalization), which requires all samples for a tissue to be complete. This is tracked via DynamoDB queries.

#### 4.2 Worker Lifecycle

```
Worker startup:
  1. Mount NFS share (STAR index)
  2. Load STAR index into shared memory (5-10 min)
  3. Loop:
     a. Poll SQS for next SRA_ID
     b. If queue empty → terminate instance (scale-in)
     c. prefetch SRA_ID → fasterq-dump → STAR alignment
     d. Upload results to S3, update DynamoDB
     e. Clean up local scratch
     f. Go to (a)
```

#### 4.3 AutoScaling Configuration

- **AutoScaling Group**: 50 r7a.2xlarge spot instances (matching the validated large-scale experiment configuration)
- **Scaling policy**: Start with 50 instances; scale in as queue drains (based on SQS `ApproximateNumberOfMessagesVisible`)
- **No scale-out beyond 50**: The NFS server and SQS rate limits are validated for this concurrency level
- **Spot interruption handling**: On 2-minute warning, the worker stops processing, returns the current SRA_ID message to the queue (by not deleting it — the visibility timeout handles this automatically), and the instance terminates gracefully

### 5. Resource Management

#### 5.1 Instance Sizing

| Component | Instance Type | vCPU | RAM (GiB) | Count | Justification |
|---|---|---|---|---|---|
| STAR workers | r7a.2xlarge (Spot) | 8 | 64 | 50 | Best cost-efficiency per the paper: $0.61/h on-demand, ~$0.24/h spot. 8 physical cores (no SMT) gives best STAR efficiency. 64 GiB fits 29.5 GiB index + 20 GiB BAM sorting + OS |
| NFS index server | c6in.xlarge | 4 | 8 | 1 | 25 Gbps network; serves 29.5 GiB index to 50 workers in ~14 min |
| Index build | r7a.4xlarge | 16 | 128 | 1 | One-time job; needs >100 GiB RAM for genome index generation |
| DESeq2 normalization | r7a.xlarge | 4 | 32 | 1 | Lightweight batch job per tissue; runs 20 times |

#### 5.2 Storage Provisioning

**Per-worker EBS (attached to each EC2 spot instance):**
- Size: 550 GiB gp3 volume
- Performance: 500 MiB/s throughput, 3000 IOPS (gp3 baseline is sufficient for sequential I/O)
- Justification: Largest SRA file (30 GB) expands to up to ~220 GiB FASTQ + working space for fasterq-dump + STAR output; 550 GiB provides headroom
- 97% of files are <10 GB SRA, requiring <200 GiB working space; conservative 550 GiB handles outliers

**NFS server EBS:**
- 50 GiB gp3 volume for the 29.5 GiB STAR index

**S3 storage (long-term):**
- Bucket: `s3://transcriptomics-atlas-results/`
- Structure:
  ```
  /{tissue_type}/counts/{SRA_ID}_ReadsPerGene.out.tab
  /{tissue_type}/logs/{SRA_ID}_Log.final.out
  /{tissue_type}/normalized/{tissue_type}_normalized_counts.tsv
  /metadata/processing_manifest.tsv
  ```
- Estimated final size: ~50 GiB (gene count files are small, ~2 MB each; 7,250 × 2 MB ≈ 15 GiB counts + logs + normalized matrices)

#### 5.3 Memory Allocation Detail

On each r7a.2xlarge worker (64 GiB RAM):
- STAR genome index in shared memory: ~29.5 GiB
- STAR alignment working memory: ~15–20 GiB (including BAM sorting buffers, set via `--limitBAMsortRAM`)
- OS and other processes: ~5 GiB
- Headroom for large outlier files: ~10 GiB
- The 1% of files that cause out-of-memory during BAM sorting (as observed in the large-scale experiment) will be caught by error handling and logged

### 6. Error Handling

#### 6.1 Download Failures

| Error | Handling |
|---|---|
| `prefetch` timeout (>30 min) | Retry up to 3 times with exponential backoff (30s, 60s, 120s). If all retries fail, log error to DynamoDB with status `download_failed`, delete SQS message, move to next sample. |
| Network interruption during download | `prefetch` supports resume; if re-invoked it picks up where it left off. |
| SRA file not found / access denied | Log as `not_found` in DynamoDB, skip. These are rare metadata inconsistencies. |
| `fasterq-dump` failure | Retry once. If persistent, log as `conversion_failed`. Usually indicates corrupted SRA file. |
| Disk space exhaustion during conversion | Should not occur with 550 GiB provisioned. If it does, log error and skip the oversized file. |

#### 6.2 Alignment Failures

| Error | Handling |
|---|---|
| Low mapping rate (<30%) detected by early stopping | Terminate STAR process, log as `low_mapping_rate` with the observed rate, clean up and proceed to next sample. Saves ~23% of total STAR compute time. |
| STAR out-of-memory (BAM sorting) | ~1% of files hit this. Log as `oom_error`, skip file. These are typically very large files with abnormal characteristics. |
| STAR crash / segfault | Log error, retry once. If persistent, log as `alignment_failed`. |
| Non-human data (false positive from metadata query) | Detected via very low mapping rate (<5%). Logged as `non_human_suspected`. |

#### 6.3 Spot Instance Interruptions

- AWS provides a 2-minute warning before termination
- Worker catches the interruption signal (via instance metadata polling or CloudWatch)
- Current in-progress SRA_ID is not deleted from SQS; it becomes visible again after the visibility timeout (2 hours)
- Another worker will pick up and reprocess the file from scratch
- Based on the large-scale experiment: with r7a.2xlarge spot instances, only 5 interruptions occurred per 1000 files, wasting <1% of total runtime
- At full 7,250-file scale, expect ~36 interruptions — well within acceptable overhead

#### 6.4 Idempotency and Deduplication

- Before processing, workers check DynamoDB for whether an SRA_ID has already been successfully processed
- If already complete (status = `success`), delete the SQS message and skip
- This handles the case where a spot interruption causes a message to be redelivered after another worker has already processed it
- SQS dead-letter queue configured: messages failing >5 times are moved to a DLQ for manual inspection

### 7. Data Flow and Storage Lifecycle

#### 7.1 Per-Sample Data Flow

```
NCBI SRA (S3, us-east-1)
  │
  ▼ prefetch
Local EBS: /scratch/sra/{SRA_ID}.sra          [200 MB – 30 GB]
  │
  ▼ fasterq-dump                               ← DELETE SRA file after this step
Local EBS: /scratch/fastq/{SRA_ID}_1.fastq     [1.5 GB – 220 GiB pair]
           /scratch/fastq/{SRA_ID}_2.fastq
  │
  ▼ STAR alignment                              ← DELETE FASTQ files after this step
Local EBS: /scratch/star_out/{SRA_ID}_ReadsPerGene.out.tab    [~2 MB]
           /scratch/star_out/{SRA_ID}_Log.final.out           [~5 KB]
           /scratch/star_out/{SRA_ID}_Aligned.sortedByCoord.out.bam  [1-30 GB]
  │
  ▼ Upload to S3                                ← DELETE all local files after upload
S3: s3://atlas-results/{tissue}/counts/{SRA_ID}_ReadsPerGene.out.tab
    s3://atlas-results/{tissue}/logs/{SRA_ID}_Log.final.out
```

**BAM files are NOT uploaded to S3** unless specifically needed. They are large (1–30 GB each) and not required for the atlas (gene counts suffice). This saves ~50 TB of S3 storage costs.

#### 7.2 Intermediate Storage Cleanup

- SRA files: deleted immediately after FASTQ conversion
- FASTQ files: deleted immediately after STAR alignment completes
- BAM files: deleted immediately after gene counts and logs are uploaded to S3
- At any point, a worker holds at most one sample's worth of intermediate data on its 550 GiB EBS volume
- Workers process samples sequentially, so there is no accumulation of intermediate files

#### 7.3 Final Outputs on S3

After all processing and normalization:
```
s3://transcriptomics-atlas-results/
├── adipose_tissue/
│   ├── counts/           # ~200 ReadsPerGene.out.tab files
│   ├── logs/             # ~400 Log.final.out files (including filtered)
│   └── normalized/       # adipose_tissue_normalized_counts.tsv
├── breast_cells/
│   ├── counts/
│   ├── logs/
│   └── normalized/
├── ... (20 tissue directories)
└── metadata/
    ├── processing_manifest.tsv    # Full record of all processed samples
    └── quality_summary.tsv         # Per-tissue quality statistics
```

### 8. STAR Index Distribution Strategy

The STAR genome index (~29.5 GiB for Ensembl release 111, toplevel) must be available to all workers before alignment can begin.

**Chosen approach: NFS server on a dedicated EC2 instance**

1. A single c6in.xlarge instance runs an NFS server exporting the STAR index directory
2. All worker instances mount the NFS share at `/mnt/nfs/star_index` (read-only)
3. STAR loads the index from this NFS mount directly into shared memory on first alignment
4. Subsequent alignments on the same worker reuse the in-memory index (no re-read from NFS)

**Performance characteristics:**
- 50 workers loading the 29.5 GiB index simultaneously: ~14 minutes (validated experimentally)
- Cross-AZ data transfer cost: ~$0.30 per worker initialization ($0.01/GB × 29.5 GiB)
- Total NFS initialization cost for 50 workers: ~$15

**Why NFS over alternatives:**
- **vs. S3 download to local EBS**: NFS avoids consuming 29.5 GiB of each worker's EBS volume and allows STAR to memory-map the index directly. S3 download would require local copy + load, using more disk and time.
- **vs. EFS (Elastic File System)**: EFS would work and is fully managed, but adds latency and cost for this specific pattern. NFS on a dedicated instance is simpler and validated.
- **vs. Pre-baked in AMI**: The 29.5 GiB index would inflate AMI size and slow instance launch times. Not practical for spot instances that need fast startup.
- **vs. S3 Express One-Zone**: A potential future optimization that could reduce cross-AZ transfer costs and improve read performance.

### 9. Quality Filtering

Quality filtering occurs at multiple stages:

#### 9.1 Pre-Processing Filters (During SRA Selection)

Applied during NCBI metadata query before any compute is spent:
- Organism: Homo sapiens only
- Platform: Illumina sequencing
- Library layout: Paired-end reads
- Compressed file size: 200 MB – 30 GB (eliminates trivially small or abnormally large files)
- Library strategy: RNA-Seq
- Up to 400 candidates per tissue to account for ~50% attrition from quality filtering

#### 9.2 During-Alignment Filter (Early Stopping)

- Monitor `Log.progress.out` during STAR execution
- After ≥10% of total reads have been mapped, evaluate intermediate mapping rate
- If mapping rate < 30%: kill the STAR process, log as failed, move to next sample
- Reasons for low mapping rate: non-human contamination, single-cell data mislabeled as bulk, poor library quality, adapter contamination
- This saves significant compute: early-terminated samples consume only ~10% of the time a full alignment would take

#### 9.3 Post-Alignment Filter

- Parse `Log.final.out` for final statistics
- Accept samples with uniquely mapped reads ≥ 30%
- Log all quality metrics to DynamoDB for later analysis
- Accepted samples' gene count files proceed to normalization

#### 9.4 Expected Yield

Based on the large-scale experiment results:
- Input: ~400 SRA files per tissue × 20 tissues = ~8,000 files
- Expected mapping rates: 57%–87% average per tissue (varies by tissue type)
- ~99% of files process without errors
- ~1% fail due to OOM during BAM sorting
- Early stopping identifies ~3.8% of files as low-quality (38 out of 1000 in the experiment)
- Expected good-quality yield: 100–200 samples per tissue (meeting the atlas target)

### 10. Cost Estimation

#### 10.1 Compute Costs

**STAR worker instances (r7a.2xlarge Spot):**
- On-demand price: $0.6086/hour
- Spot price (50–60% discount): ~$0.24/hour
- Total compute time from experiment: 1,102.5 node-hours for 7,216 files
- Scaling to 7,250 files: ~1,105 node-hours
- Spot compute cost: 1,105 × $0.24 = **~$265**

**NFS server (c6in.xlarge On-Demand):**
- Price: ~$0.228/hour
- Duration: ~24 hours (full experiment runtime with 50 workers)
- Cost: 24 × $0.228 = **~$5.50**

**Index build (r7a.4xlarge, one-time):**
- Price: $1.2172/hour
- Duration: ~1 hour
- Cost: **~$1.20**

**DESeq2 normalization (r7a.xlarge, 20 runs):**
- Price: $0.3043/hour
- Duration: ~30 min per tissue × 20 tissues = 10 hours
- Cost: 10 × $0.3043 = **~$3.00**

#### 10.2 Storage Costs

**EBS volumes (gp3, 550 GiB per worker):**
- Price: $0.08/GiB/month = $0.08 × 550 / 720 hours × 24 hours active = ~$1.47 per worker for 24 hours
- 50 workers: 50 × $1.47 = **~$73**
- Note: Actual cost depends on how EBS volumes are provisioned/recycled with spot instances

**S3 storage (final results):**
- ~50 GiB of gene counts, logs, and normalized matrices
- Monthly cost: 50 × $0.023 = **~$1.15/month** (negligible)

**Data transfer:**
- NFS index distribution (cross-AZ): 50 workers × 29.5 GiB × $0.01/GB = **~$15**
- SRA download from NCBI S3 (same region): **$0** (free within us-east-1)
- S3 uploads from workers: **$0** (free)

#### 10.3 Other AWS Services

- **SQS**: ~8,000 messages × negligible per-message cost = **<$1**
- **DynamoDB**: ~8,000 write + 20,000 read operations = **<$1**
- **CloudWatch**: Metrics and logs = **~$5**

#### 10.4 Total Cost Summary

| Category | Cost |
|---|---|
| Compute (Spot instances) | ~$265 |
| Compute (supporting instances) | ~$10 |
| EBS storage | ~$73 |
| Data transfer (NFS index) | ~$15 |
| S3 + SQS + DynamoDB + CloudWatch | ~$8 |
| **Total** | **~$371** |

This aligns with the paper's reported $477 for the full experiment (which included on-demand NFS costs and less optimized EBS provisioning). The cost per sample is approximately **$0.051** (vs. $0.066 reported in the paper, reflecting potential optimizations in EBS sizing).

**Comparison with on-demand pricing:** Using on-demand instances instead of spot would bring compute cost to ~$670, total ~$776 — roughly 2× more expensive.

### 11. Infrastructure as Code (Terraform)

All infrastructure is deployed and managed with Terraform:

```
terraform/
├── main.tf                  # Provider config, backend (S3 state)
├── variables.tf             # Configurable parameters (instance count, types, etc.)
├── vpc.tf                   # VPC, subnets (us-east-1, single AZ preferred to minimize cross-AZ transfer)
├── security_groups.tf       # SG for NFS (port 2049), SSH, egress
├── sqs.tf                   # SQS queue + dead-letter queue
├── dynamodb.tf              # Processing status table
├── s3.tf                    # Results bucket with lifecycle policies
├── nfs_server.tf            # NFS EC2 instance + EBS volume
├── launch_template.tf       # Worker instance launch template (AMI, EBS, user_data)
├── autoscaling.tf           # ASG with spot instance configuration
├── iam.tf                   # IAM roles: worker → S3, SQS, DynamoDB, CloudWatch
├── cloudwatch.tf            # Dashboards, alarms (queue depth, instance count)
└── outputs.tf               # Queue URL, S3 bucket, NFS IP
```

**Key configurations:**
- Single Availability Zone deployment to eliminate cross-AZ data transfer costs for NFS
- Spot instance diversification: primary r7a.2xlarge, fallback to r6a.2xlarge or r7i.2xlarge
- ASG capacity: min=0, desired=50, max=50
- Spot allocation strategy: `capacity-optimized` (minimizes interruption rate)

### 12. Monitoring and Observability

#### 12.1 CloudWatch Dashboard

A real-time dashboard showing:
- Number of running EC2 instances over time
- SQS queue depth (messages remaining)
- Number of successfully processed samples (from DynamoDB)
- Number of failed/filtered samples
- Per-instance CPU and memory utilization
- Estimated time to completion

#### 12.2 DynamoDB Processing Table

Schema:
```
Table: TranscriptomicsAtlasProcessing
  Partition Key: SRA_ID (String)
  Attributes:
    - tissue_type (String)
    - status (String): queued | processing | success | low_mapping_rate |
                        download_failed | alignment_failed | oom_error
    - mapping_rate (Number): final or early-stopped mapping rate
    - processing_time_seconds (Number)
    - worker_instance_id (String)
    - start_timestamp (String, ISO 8601)
    - end_timestamp (String, ISO 8601)
    - error_message (String, optional)
    - star_log_s3_path (String)
    - counts_s3_path (String)
```

#### 12.3 Alerts

- CloudWatch alarm if SQS DLQ depth > 0 (investigate stuck messages)
- CloudWatch alarm if running instances drop below 40 unexpectedly (spot capacity issue)
- SNS notification when all SQS messages are consumed (experiment nearing completion)
- Per-tissue completion notification when ≥100 good-quality samples reach `success` status

### 13. Testing Approach

#### 13.1 Phase 1: Single-Sample Validation (1 hour)

**Goal:** Verify the full pipeline end-to-end on a single sample.

- Launch 1 r7a.2xlarge on-demand instance
- Process 1 known-good SRA file (e.g., SRR13696760 from the original scripts)
- Validate each stage:
  - `prefetch` downloads successfully
  - `fasterq-dump` produces two FASTQ files of expected size
  - STAR produces `ReadsPerGene.out.tab` with non-zero counts and `Log.final.out` with reasonable mapping rate
  - Files upload to S3 correctly
  - DynamoDB entry is created with correct metadata
- Verify cleanup: local scratch is clean after processing

#### 13.2 Phase 2: Small-Scale Integration Test (4–6 hours)

**Goal:** Validate the full orchestration with parallelism and error handling.

- Push 50 SRA IDs to SQS (mixed tissues, including some known-problematic files)
- Launch 5 r7a.2xlarge spot instances via the AutoScaling Group
- Validate:
  - Workers correctly pull from SQS and process in parallel
  - Early stopping triggers correctly on low-quality files
  - Spot interruption recovery works (manually terminate one instance, verify the message returns to the queue)
  - DynamoDB records are accurate for all 50 samples
  - S3 results are organized correctly by tissue type
  - NFS index distribution works at scale (5 simultaneous loads)
- Run DESeq2 normalization on the completed tissue subset
- Verify normalized output TSV is valid and contains expected gene counts

#### 13.3 Phase 3: Medium-Scale Validation (12–18 hours)

**Goal:** Validate at scale before committing to the full run.

- Process ~1,000 SRA files (50 per tissue type) with 20 spot instances
- Validate:
  - Queue drains at expected rate
  - No accumulation of errors beyond expected ~1% failure rate
  - Disk space is managed correctly (no fill-up on any worker)
  - Spot interruption impact is <3% of total runtime
  - Cost tracking matches estimates (~$0.05 per sample)
- Compare mapping rate distribution with results reported in the paper (57%–87% per tissue)
- Run DESeq2 normalization for all 20 tissues on the subset
- Review quality statistics to decide if the 400-per-tissue sampling and 30% mapping threshold are appropriate

#### 13.4 Phase 4: Full-Scale Run (22–24 hours)

- Push all ~7,250 SRA IDs to SQS
- Launch 50 r7a.2xlarge spot instances
- Monitor via CloudWatch dashboard
- Expected duration: ~22 hours (based on 1,102 node-hours / 50 nodes)
- Run DESeq2 normalization for all 20 tissues upon completion

### 14. Operational Procedures

#### 14.1 Launching the Pipeline

```bash
# 1. Deploy infrastructure
cd terraform/ && terraform apply

# 2. Build and upload STAR index (if not already done)
# (Run on the index-build instance)

# 3. Populate SQS queue
python3 scripts/populate_queue.py --manifest data/sra_manifest.tsv --queue-url $QUEUE_URL

# 4. Start workers (ASG scales up)
aws autoscaling set-desired-capacity --auto-scaling-group-name atlas-workers --desired-capacity 50

# 5. Monitor
# Open CloudWatch dashboard: https://console.aws.amazon.com/cloudwatch/...
```

#### 14.2 Post-Processing

```bash
# 1. Verify all samples processed
python3 scripts/check_completion.py --table TranscriptomicsAtlasProcessing

# 2. Run DESeq2 normalization for each tissue
python3 scripts/run_normalization.py --tissues-file tissues_list.txt --s3-bucket atlas-results

# 3. Generate quality report
python3 scripts/generate_report.py --table TranscriptomicsAtlasProcessing --output quality_report.html

# 4. Tear down infrastructure
cd terraform/ && terraform destroy
```

#### 14.3 Reprocessing Failed Samples

- Query DynamoDB for samples with `status != success`
- For `download_failed`: re-queue to SQS for retry (network issues may be transient)
- For `oom_error`: consider reprocessing on a larger instance (r7a.4xlarge with 128 GiB RAM)
- For `low_mapping_rate` and `non_human_suspected`: these are data quality issues, not pipeline errors — no reprocessing needed

### 15. Risks and Mitigations

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Spot instance mass interruption | Low | High | Use `capacity-optimized` allocation. Have fallback to on-demand instances if spot capacity drops below 20 for >30 min. Diversify across instance families (r7a, r6a, r7i). |
| NCBI SRA throttling/unavailability | Medium | Medium | Exponential backoff on download retries. SRA data is on S3 in same region, so throttling is unlikely but possible during outages. |
| EBS volume exhaustion | Low | Low | 550 GiB is conservative. Monitor disk usage via CloudWatch. Largest observed FASTQ expansion is 17× the SRA size. |
| NFS server failure | Low | High | Single point of failure. Mitigation: run NFS on an on-demand instance (not spot). If it fails, workers stall but don't lose data. Recovery: launch a new NFS instance, workers remount. |
| Insufficient good-quality samples per tissue | Medium | Medium | Start with 400 candidates per tissue. If yield is too low for a tissue, query NCBI for additional SRA IDs and run a supplemental batch. |
| Cost overrun | Low | Medium | Set AWS budget alarms. Estimated total is ~$371; set alarm at $500. |

### 16. Summary of Key Design Decisions

1. **EC2 Spot over On-Demand**: 50–60% cost savings, validated low interruption rate for r7a.2xlarge (~5 interruptions per 1000 files)
2. **r7a.2xlarge instance type**: Best cost-efficiency for STAR alignment (8 physical cores, 64 GiB RAM, no SMT overhead)
3. **NFS for index distribution**: Simple, validated, and allows STAR to load index directly into shared memory without local copy
4. **SQS pull model**: Decouples job scheduling from workers; naturally handles variable processing times and spot interruptions
5. **Early stopping at 30% mapping rate**: Saves ~23% of total STAR compute time by aborting low-quality alignments early
6. **Ensembl release 111 index**: 29.5 GiB vs. 85 GiB (release 108), enabling 12× faster alignment and smaller instance requirements
7. **550 GiB EBS per worker**: Handles the worst-case FASTQ expansion (17× SRA size) with headroom
8. **No BAM storage**: Only gene counts and logs are retained, saving ~50 TB of S3 storage
9. **DESeq2 normalization as a separate batch stage**: Runs once per tissue after alignment is complete, not per-sample
10. **DynamoDB for state tracking**: Enables idempotent processing, progress monitoring, and quality reporting
