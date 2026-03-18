# Plan

## AWS-Based RNA-seq Pipeline for Building a Human Transcriptomics Atlas

### Implementation Plan for Processing ~7,250 SRA Samples Across 20 Human Tissue Types

---

## 1. Architecture Overview

The pipeline migrates from a SLURM-based HPC environment to a cloud-native AWS architecture. The design is informed by the published research from the NearData/Sano project (Kica et al., IEEE Cluster 2024; ICCS 2025; CCGrid 2025), which validated this architecture at scale by processing 7,216 SRA files (17.9 TB) on 50 EC2 spot instances for approximately $477.

### High-Level Architecture

```
                          ┌─────────────────┐
                          │  NFS Instance    │
                          │  (STAR index)    │
                          │  c6in.xlarge     │
                          └────────┬────────┘
                                   │ NFS mount
┌──────────┐   ┌─────────┐   ┌────┴────────────────┐   ┌─────────┐
│ Metadata │──>│   SQS   │──>│  EC2 Spot Workers    │──>│   S3    │
│  Query   │   │  Queue   │   │  (AutoScaling Group) │   │ Results │
│  System  │   └─────────┘   │  r7a.2xlarge × 50    │   └─────────┘
└──────────┘                  └─────────┬───────────┘
                                        │
                              ┌─────────┴─────────┐
                              │    DynamoDB        │
                              │  (metadata/logs)   │
                              └───────────────────┘
```

### AWS Services Used

| Service | Role |
|---|---|
| **EC2 Spot Instances** (r7a.2xlarge) | Worker nodes running the full per-sample pipeline (download → align → count) |
| **EC2 On-Demand** (c6in.xlarge) | NFS server hosting the STAR genome index |
| **Amazon SQS** | Job queue distributing SRA IDs to workers |
| **Amazon S3** | Storage for final results (gene count files, BAM files, logs) |
| **Amazon DynamoDB** | Tracking per-sample processing status, metrics, and deduplication |
| **Amazon CloudWatch** | Real-time monitoring of instance utilization and pipeline health |
| **AWS Auto Scaling** | Managing the EC2 spot worker fleet |
| **Terraform** | Infrastructure-as-code deployment of all resources |

---

## 2. Pipeline Stages and Data Flow

Each worker instance independently processes samples by pulling SRA IDs from the SQS queue. The three pipeline stages run sequentially on the same instance for each sample, eliminating inter-node data transfer.

### Stage 1: Download and Convert (SRA → FASTQ)

**Tools**: `prefetch` + `fasterq-dump` (SRA Toolkit 3.x)

```bash
# Download compressed SRA file from NCBI (hosted on AWS us-east-1)
prefetch --max-size 35G "$SRA_ID"

# Convert SRA to paired-end FASTQ
fasterq-dump --split-files --threads 8 "$SRA_ID"
```

**Resource profile**:
- CPU: Low-moderate (I/O bound)
- Memory: ~2-4 GB
- Disk: SRA file (0.2–30 GB) + FASTQ output (on average 7.5× larger than SRA, outliers up to 17×)
- Network: Downloads from NCBI's S3 bucket in us-east-1 (same region = free transfer)
- Duration: Varies with file size; typically 2–15 minutes

**Data flow**: SRA file is downloaded to local EBS, converted to FASTQ on the same disk, then the SRA file is deleted immediately after successful conversion.

### Stage 2: Alignment (FASTQ → Gene Counts)

**Tool**: STAR 2.7.10b with `--quantMode GeneCounts`

```bash
STAR \
  --runThreadN 8 \
  --genomeDir /mnt/nfs/star_index \
  --readFilesIn "${SRA_ID}_1.fastq" "${SRA_ID}_2.fastq" \
  --outSAMtype BAM SortedByCoordinate \
  --quantMode GeneCounts \
  --outFileNamePrefix "STAR_${SRA_ID}_"
```

**Resource profile**:
- CPU: High (8 threads optimal for cost-efficiency on 8-vCPU instances)
- Memory: ~32–36 GB during alignment (29.5 GiB index + working memory); BAM sorting can spike to 50+ GB for large files
- Disk: FASTQ input + BAM output + temporary sorting files; total per sample up to 550 GB for the largest files
- Duration: Typically 3–30 minutes per sample depending on FASTQ size; STAR accounts for ~71% of total pipeline time

**Key outputs**:
- `STAR_${SRA_ID}_ReadsPerGene.out.tab` — per-gene read counts (the primary output needed for DESeq2)
- `STAR_${SRA_ID}_Log.final.out` — alignment statistics including mapping rate
- `STAR_${SRA_ID}_Log.progress.out` — intermediate progress metrics (used for early stopping)

**Early stopping optimization**: A monitoring process watches `Log.progress.out` during alignment. After 10% of reads are processed, if the mapping rate is below 30%, the STAR process is terminated. This saves ~23% of total alignment compute time by aborting non-human or low-quality samples early.

### Stage 3: Normalization (Gene Counts → Normalized Matrix)

**Tool**: DESeq2 (R)

Normalization is performed **per tissue type** after all samples for that tissue have completed Stages 1–2. This is fundamentally different from the per-sample stages — it requires collecting gene count files from all successfully aligned samples of a given tissue.

```r
library(DESeq2)

# Read all ReadsPerGene.out.tab files for a tissue
count_matrix <- build_count_matrix(gene_count_files)

# Create DESeq2 dataset and normalize
dds <- DESeqDataSetFromMatrix(countData = count_matrix,
                               colData = sample_metadata,
                               design = ~ 1)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

# Export per-tissue normalized matrix
write.table(normalized_counts,
            file = paste0(tissue_name, "_normalized_counts.tsv"),
            sep = "\t", quote = FALSE, col.names = NA)
```

**Resource profile**:
- CPU: Moderate (single-threaded)
- Memory: ~8–16 GB (depends on number of samples × genes)
- Duration: Minutes per tissue type
- Runs once per tissue after all samples complete

---

## 3. Pipeline Orchestration

### 3.1 Job Queue Architecture (SQS)

The pipeline uses Amazon SQS as the central work distribution mechanism, replacing SLURM's job scheduler.

**Queue setup**:
- **Main Queue**: Standard SQS queue containing SRA IDs to process. Visibility timeout set to 60 minutes (maximum expected per-sample processing time).
- **Dead Letter Queue (DLQ)**: After 3 failed receive attempts, messages move to the DLQ for manual inspection.
- **Optional: Dual Queue**: Separate queues for small (<10 GB SRA) and large (≥10 GB SRA) files, allowing different instance configurations and reducing the impact of spot interruptions on long-running large-file jobs.

**Message format**:
```json
{
  "sra_id": "SRR13696760",
  "tissue": "liver tissues",
  "sra_size_gb": 2.5
}
```

**Queue population**: A metadata query script queries the NCBI SRA database for each of the 20 tissues, filters by selection criteria (human, Illumina, paired-end, 200 MB–30 GB), samples up to 400 SRA IDs per tissue, and enqueues them. Total: ~7,250 messages (20 tissues × ~362 samples).

### 3.2 Worker Lifecycle

Each EC2 worker instance runs a polling loop:

```
1. BOOT: Launch from custom AMI with pre-installed tools
2. INIT: Mount NFS share, load STAR index into shared memory (~8 min)
3. LOOP:
   a. Poll SQS for next SRA ID
   b. If no messages for 5 minutes → self-terminate
   c. Download SRA → convert to FASTQ
   d. Run STAR alignment (with early stopping monitor)
   e. Upload results (gene counts, logs) to S3
   f. Record status in DynamoDB
   g. Delete SQS message (acknowledge completion)
   h. Clean up local intermediate files
   i. Go to step (a)
4. SHUTDOWN: Instance terminates via Auto Scaling scale-in
```

### 3.3 Dependencies Between Stages

```
Per-sample (embarrassingly parallel):
  Download/Convert → Alignment → Upload counts to S3
  (sequential on same instance, no cross-instance dependency)

Per-tissue (barrier synchronization):
  All samples for tissue_X complete → Normalization for tissue_X
  (triggered when DynamoDB shows all samples for a tissue are done)
```

### 3.4 Normalization Trigger

A Lambda function or a dedicated coordinator script monitors DynamoDB. When all samples for a tissue type have status `COMPLETED` or `FAILED`, it launches the DESeq2 normalization step:

- Collects all `ReadsPerGene.out.tab` files for the tissue from S3
- Filters to only samples with mapping rate ≥ 30%
- Runs DESeq2 normalization
- Uploads the normalized count matrix to S3

This can run on a small on-demand instance (e.g., r7a.large, 2 vCPU, 16 GB RAM) or as an AWS Lambda function (if the data fits in memory).

---

## 4. Resource Management

### 4.1 Instance Selection

Based on the published benchmarks (Kica et al., ICCS 2025), the optimal instance type balances memory-per-core ratio, CPU efficiency, and spot pricing:

| Component | Instance Type | vCPU | RAM | Rationale |
|---|---|---|---|---|
| **Worker nodes** | r7a.2xlarge | 8 | 64 GiB | Best cost-efficiency for STAR ($3.33 for 50-file benchmark); AMD EPYC 9R14; 8 threads optimal for STAR scalability |
| **NFS index server** | c6in.xlarge | 4 | 8 GiB | Sufficient to serve 29.5 GiB index to 50 workers in ~14 min; high network bandwidth |
| **Normalization** | r7a.large | 2 | 16 GiB | Adequate for DESeq2 on 100–200 samples |

**Why r7a.2xlarge for workers**:
- STAR requires ≥64 GiB RAM (29.5 GiB index + working memory + BAM sorting overhead)
- 8 vCPUs with 8 physical cores (no SMT) provides best per-thread efficiency for STAR
- Spot discount of 50–60% reduces on-demand price of ~$0.61/hr to ~$0.24–0.30/hr
- Low spot interruption rate (<5 interruptions per 1000 files in published experiments)

### 4.2 Storage Configuration

**Per-worker EBS volume**:
- Size: 550 GB (sufficient for largest files: 30 GB SRA → up to 510 GB FASTQ + temporaries)
- Type: gp3
- Throughput: 500 MiB/s
- IOPS: 3,000
- Cost: ~$44/month per volume, but workers run for hours not months

**S3 storage for results**:
- Gene count files: ~100 KB each × 7,250 = ~725 MB
- Alignment logs: ~10 KB each × 7,250 = ~72 MB
- BAM files (if retained): ~2-20 GB each (optional; can be omitted to save cost)
- Total S3 (counts + logs only): < 1 GB

**NFS server EBS**:
- Size: 50 GB (holds the 29.5 GiB STAR index)
- Type: gp3

### 4.3 Fleet Sizing

- **Target fleet**: 50 r7a.2xlarge spot instances
- **Processing rate**: ~40 samples concurrently (after initialization), ~8 min average per sample
- **Estimated wall-clock time**: ~24 hours for 7,250 files (based on large-scale experiment: 80,000 seconds for 7,216 files on 50 instances)
- **Total compute**: ~1,100 node-hours

---

## 5. STAR Genome Index Distribution

The STAR genome index is the critical shared resource: 29.5 GiB (Ensembl release 111, GRCh38 toplevel) that must be loaded into every worker's RAM before alignment can begin.

### 5.1 Index Generation (One-Time)

Run on a dedicated instance before the pipeline starts:

```bash
STAR --runThreadN 8 \
     --runMode genomeGenerate \
     --genomeDir /data/star_index_hg38_r111 \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
     --limitGenomeGenerateRAM 168632691637
```

- Use Ensembl **release 111** (not 108): 12× faster alignment, index is 29.5 GiB vs. 85 GiB
- Store the generated index on S3 as the canonical copy
- Generation takes ~1 hour on a large-memory instance

### 5.2 NFS-Based Distribution (Recommended)

Deploy a single **c6in.xlarge** instance running NFS:

1. Download the pre-built index from S3 to local SSD
2. Export via NFS to the VPC subnet
3. Workers mount the NFS share at boot and load the index into memory via STAR's `--genomeLoad LoadAndKeep`

**Performance**: 50 workers can load the 29.5 GiB index in ~14 minutes. After loading, the NFS server is lightly utilized (index is in worker RAM). The NFS instance costs ~$0.18/hr and runs for the full experiment duration (~24 hours = ~$4.32).

**Cross-AZ data transfer**: ~$0.30 per worker initialization ($0.01/GB × 30 GB). For 50 workers this is ~$15. To minimize, deploy workers in the same AZ as the NFS server.

### 5.3 Alternative: Amazon EFS

For larger fleets or multi-AZ deployments, Amazon EFS provides a managed NFS solution:
- No server to manage
- Automatic scaling
- Higher per-GB cost but eliminates operational overhead
- Consider EFS One Zone for cost reduction if single-AZ is acceptable

---

## 6. Error Handling and Quality Filtering

### 6.1 Download Failures

| Failure Mode | Detection | Response |
|---|---|---|
| Network timeout | `prefetch` exit code ≠ 0 | Retry up to 3 times with exponential backoff |
| SRA file not found | `prefetch` error message | Log to DynamoDB with status `NOT_FOUND`, skip |
| Disk space exhaustion | Check available space before download | Skip files where estimated FASTQ size exceeds available space |
| Corrupted download | `vdb-validate` check | Re-download; after 3 failures mark as `DOWNLOAD_FAILED` |

### 6.2 Alignment Failures

| Failure Mode | Detection | Response |
|---|---|---|
| Low mapping rate (<30%) | **Early stopping**: monitor `Log.progress.out` after 10% of reads processed | Kill STAR process, mark as `LOW_MAPPING_RATE`, clean up |
| Out of memory (BAM sort) | STAR exit code / OOM killer | Mark as `OOM_FAILED`; optionally requeue to a larger instance pool |
| Non-human data (false positive) | Very low mapping rate (<5%) | Detected by early stopping; mark as `NON_HUMAN` |
| STAR crash | Non-zero exit code | Retry once; if persistent, mark as `ALIGNMENT_FAILED` |

### 6.3 Spot Instance Interruptions

- **Detection**: EC2 metadata endpoint provides 2-minute warning before termination
- **Response**: The current SRA ID's SQS message is not deleted, so it becomes visible again after the visibility timeout expires and another worker picks it up
- **Impact**: Based on the published large-scale experiment, spot interruptions affect <3% of total compute time; 138 interruptions across 50 instances processing 7,216 files
- **Mitigation**: No checkpointing is implemented (mean processing time per sample is ~8 min, making checkpoint overhead not worthwhile). The file is simply reprocessed from scratch

### 6.4 Quality Filtering Strategy

Quality filtering occurs at multiple stages:

1. **Pre-pipeline (metadata filtering)**: Query NCBI SRA for human, Illumina, paired-end samples in the 200 MB–30 GB range. Sample 400 per tissue to account for ~50% filtering loss.

2. **During alignment (early stopping)**: Abort samples with <30% mapping rate after 10% of reads are processed. This catches:
   - Non-human data that passed metadata filters
   - Single-cell sequencing data mislabeled as bulk RNA-seq
   - Severely degraded or contaminated samples

3. **Post-alignment (before normalization)**: Review `Log.final.out` for each completed sample:
   - Require final mapping rate ≥ 30%
   - Require minimum number of uniquely mapped reads (e.g., >1 million)
   - Target: 100–200 good-quality samples per tissue

4. **During normalization**: DESeq2's size factor estimation inherently handles remaining outliers; samples with extreme size factors can be flagged and optionally excluded.

### 6.5 DynamoDB Status Tracking

Each sample is tracked in a DynamoDB table:

```json
{
  "sra_id": "SRR13696760",
  "tissue": "liver tissues",
  "status": "COMPLETED",
  "worker_instance_id": "i-0abc123def",
  "download_time_sec": 120,
  "alignment_time_sec": 480,
  "mapping_rate": 0.72,
  "uniquely_mapped_reads": 45000000,
  "star_exit_code": 0,
  "s3_counts_path": "s3://atlas-results/liver/SRR13696760_ReadsPerGene.out.tab",
  "timestamp": "2026-03-18T22:45:00Z",
  "error_message": null
}
```

---

## 7. Data Flow and Storage Lifecycle

### 7.1 Per-Sample Data Flow on a Worker

```
Time →
┌──────────────────────────────────────────────────────────────────┐
│ EBS Local Disk (550 GB)                                          │
│                                                                  │
│  1. prefetch: SRA file appears (0.2–30 GB)                      │
│  2. fasterq-dump: FASTQ files appear (~7.5× SRA size)          │
│  3. DELETE SRA file                                              │
│  4. STAR: BAM + gene counts + logs appear                       │
│  5. UPLOAD gene counts + logs to S3                             │
│  6. DELETE all local files (FASTQ, BAM, counts, logs)           │
│                                                                  │
│  → Disk is clean for next sample                                │
└──────────────────────────────────────────────────────────────────┘
```

### 7.2 Intermediate File Sizes (Per Sample)

| File Type | Typical Size | Maximum Size | Lifetime |
|---|---|---|---|
| SRA (compressed) | 2.5 GB avg | 30 GB | Deleted after FASTQ conversion |
| FASTQ (paired-end) | 19 GB avg | 220 GB | Deleted after alignment |
| BAM (sorted) | 5 GB avg | 40 GB | Deleted after count extraction (not retained by default) |
| Gene counts (TSV) | ~100 KB | ~200 KB | Uploaded to S3, then deleted locally |
| STAR logs | ~10 KB | ~50 KB | Uploaded to S3, then deleted locally |

### 7.3 S3 Bucket Structure

```
s3://transcriptomics-atlas/
├── index/
│   └── star_index_hg38_r111/          # Pre-built STAR index (~30 GB)
├── results/
│   ├── adipose_tissue/
│   │   ├── gene_counts/
│   │   │   ├── SRR_____ReadsPerGene.out.tab
│   │   │   └── ...
│   │   ├── logs/
│   │   │   ├── SRR_____Log.final.out
│   │   │   └── ...
│   │   └── normalized/
│   │       └── adipose_tissue_normalized_counts.tsv
│   ├── breast_cells/
│   │   └── ...
│   └── ... (20 tissues)
└── metadata/
    └── sample_manifest.json
```

### 7.4 Cleanup Policy

- **Local EBS**: Files deleted immediately after each stage; disk is reused across samples
- **S3 gene counts**: Retained permanently (tiny storage cost)
- **S3 BAM files**: Not stored by default (saves ~36–145 TB of S3 storage). Can be enabled for specific tissues if needed
- **EBS volumes**: Automatically destroyed when spot instances terminate
- **NFS instance**: Terminated after all workers complete

---

## 8. Infrastructure Deployment

### 8.1 Custom AMI

Build a custom Amazon Machine Image containing all pre-installed software:

- **OS**: Amazon Linux 2023
- **SRA Toolkit** 3.x (`prefetch`, `fasterq-dump`, `vdb-validate`)
- **STAR** 2.7.10b
- **R** with DESeq2, tximport, readr, dplyr packages
- **NFS client** utilities
- **AWS CLI** v2
- **Worker script** (Python or Bash): the polling loop, error handling, S3 upload, DynamoDB logging
- **CloudWatch agent** for metrics collection

### 8.2 Terraform Deployment

Key resources to provision:

```hcl
# VPC and networking (single AZ for cost optimization)
# SQS queue + dead letter queue
# S3 bucket for results
# DynamoDB table for tracking
# NFS server EC2 instance (on-demand)
# Launch template for worker instances
# Auto Scaling group (spot instances)
# IAM roles and security groups
# CloudWatch alarms
```

### 8.3 Auto Scaling Configuration

```
- Min instances: 0
- Desired instances: 50
- Max instances: 60 (headroom for spot capacity)
- Instance type: r7a.2xlarge (primary), r6a.2xlarge (fallback)
- Allocation strategy: capacity-optimized (reduces interruptions)
- Scale-in policy: Workers self-terminate when queue is empty
```

---

## 9. Cost Estimation

### 9.1 Compute Costs

| Resource | Quantity | Unit Cost | Duration | Total |
|---|---|---|---|---|
| r7a.2xlarge spot workers | 50 instances | ~$0.27/hr (spot) | ~22 hrs avg | **$297** |
| c6in.xlarge NFS server | 1 instance | ~$0.18/hr (on-demand) | 24 hrs | **$4.32** |
| Normalization instance | 1 × r7a.large | ~$0.15/hr | 2 hrs | **$0.30** |
| Index generation | 1 × r7a.2xlarge | ~$0.61/hr | 1.5 hrs | **$0.92** |
| **Compute subtotal** | | | | **~$303** |

### 9.2 Storage Costs

| Resource | Size | Unit Cost | Duration | Total |
|---|---|---|---|---|
| EBS gp3 (50 workers × 550 GB) | 27,500 GB | $0.08/GB-month | ~1 day | **$73** |
| EBS gp3 throughput (500 MiB/s) | 50 volumes × 375 MiB/s add-on | $0.040/MiB/s-month | ~1 day | **$25** |
| EBS IOPS (3000 IOPS) | included in gp3 baseline | $0 | - | **$0** |
| S3 results storage | <1 GB | $0.023/GB-month | ongoing | **<$1** |
| S3 STAR index | 30 GB | $0.023/GB-month | ongoing | **<$1** |
| **Storage subtotal** | | | | **~$100** |

### 9.3 Data Transfer Costs

| Transfer | Volume | Unit Cost | Total |
|---|---|---|---|
| SRA download (same-region S3) | 17 TB | $0 (same region) | **$0** |
| NFS cross-AZ index distribution | 30 GB × 50 workers | $0.01/GB | **$15** |
| Results upload to S3 (same region) | <1 GB | $0 | **$0** |
| **Transfer subtotal** | | | **~$15** |

### 9.4 Other Costs

| Service | Estimated Cost |
|---|---|
| SQS (7,250 messages × multiple polls) | <$1 |
| DynamoDB (7,250 writes + reads) | <$1 |
| CloudWatch (metrics, logs) | ~$5 |
| **Other subtotal** | **~$7** |

### 9.5 Total Estimated Cost

| Category | Cost |
|---|---|
| Compute | ~$303 |
| Storage | ~$100 |
| Data Transfer | ~$15 |
| Other services | ~$7 |
| **Total** | **~$425** |
| **Cost per sample** | **~$0.059** |

This aligns closely with the published result of ~$477 for 7,216 files (Kica et al., ICCS 2025), which reported $0.066 per FASTQ file including compute (70%), storage (18.5%), and data transfer (11.5%). The slight difference reflects the use of Ensembl release 111 (smaller index, faster alignment) and single-AZ deployment reducing transfer costs.

### 9.6 Cost Optimization Levers

- **Spot instances**: Already included; saves 50–60% vs. on-demand
- **Early stopping**: Saves ~23% of STAR compute time
- **Ensembl release 111**: 12× faster alignment than release 108; 29.5 GiB vs. 85 GiB index
- **Single-AZ deployment**: Eliminates ~$15 cross-AZ transfer costs
- **Dual queue architecture**: Route large files (>10 GB) to on-demand instances to avoid spot interruption waste
- **EBS size right-sizing**: Use 200 GB volumes for the small-file queue (~97% of files are <10 GB SRA)

---

## 10. Testing Approach

### 10.1 Phase 1: Single-Sample Validation (1–2 hours)

**Goal**: Verify the full pipeline works end-to-end on a single sample.

1. Launch one r7a.2xlarge on-demand instance from the custom AMI
2. Manually run the pipeline on one known-good SRA ID per tissue (e.g., a sample from each tissue used in previous HPC runs)
3. Verify:
   - `prefetch` + `fasterq-dump` produce valid paired-end FASTQ files
   - STAR produces `ReadsPerGene.out.tab` with non-zero gene counts
   - Mapping rate is reported in `Log.final.out`
   - Files upload correctly to S3
   - DynamoDB entry is created with correct metadata
4. Compare gene counts against HPC results for the same SRA IDs to ensure consistency

### 10.2 Phase 2: Small-Scale Integration Test (4–6 hours)

**Goal**: Validate the full architecture with multiple workers and the SQS-based orchestration.

1. Deploy the full Terraform stack but with:
   - 3 worker instances (spot)
   - 20 SRA IDs in the queue (1 per tissue)
   - Full NFS index distribution
2. Verify:
   - All 3 workers boot, mount NFS, and load the STAR index
   - Workers correctly poll SQS and process different samples
   - Early stopping correctly kills a known-bad sample (enqueue a known single-cell SRA ID)
   - DynamoDB records are correct for all 20 samples
   - Auto Scaling terminates instances when queue is empty
   - Spot interruption handling works (simulate by manually terminating an instance mid-processing)
3. Run DESeq2 normalization on the 20 resulting count files (1 per tissue) to verify the normalization script

### 10.3 Phase 3: Medium-Scale Validation (12–18 hours)

**Goal**: Stress-test at ~10% scale before full run.

1. Deploy with 10 workers, ~725 SRA IDs (10% of full dataset, sampled proportionally across tissues)
2. Monitor:
   - CloudWatch metrics for CPU, memory, disk utilization
   - SQS queue depth over time
   - DynamoDB for failure rates and mapping rate distribution
   - Spot interruption frequency
3. Calculate per-tissue success rates; verify ≥100 good-quality samples are achievable from 400 candidates
4. Validate cost tracking against estimates
5. Run full DESeq2 normalization for 2–3 tissues that have enough completed samples

### 10.4 Phase 4: Full Production Run (~24 hours)

1. Populate SQS with all ~7,250 SRA IDs
2. Launch 50 spot workers
3. Monitor via CloudWatch dashboard
4. After completion, run DESeq2 normalization for all 20 tissues
5. Validate output: 20 normalized count matrices, each covering 100–200 samples

### 10.5 Validation Criteria

| Metric | Expected Value |
|---|---|
| Overall success rate | ≥95% of samples complete without error |
| Mapping rate (successful samples) | 57–87% average depending on tissue |
| Early stopping terminations | ~3–5% of samples |
| OOM failures | <2% of samples |
| Spot interruptions | <3% of total compute time lost |
| Good-quality samples per tissue | ≥100 (from 400 candidates) |
| Total wall-clock time (50 workers) | ~24 hours |
| Total cost | ~$400–500 |

---

## 11. Monitoring and Observability

### 11.1 CloudWatch Dashboard

Create a custom dashboard displaying:
- **SQS**: Messages visible, messages in flight, approximate age of oldest message
- **EC2 Fleet**: Running instance count, CPU utilization (avg, max), memory utilization
- **Pipeline progress**: Samples completed (from DynamoDB via custom metric), samples failed, throughput (samples/hour)
- **Per-tissue progress**: Heatmap showing completion percentage per tissue

### 11.2 Alerting

| Alert | Condition | Action |
|---|---|---|
| Worker count drop | Running instances < 40 for >15 min | Check spot capacity; consider fallback instance types |
| High failure rate | >10% of recent samples failing | Investigate error patterns in DynamoDB |
| Queue stall | Oldest message age > 2 hours | Check for stuck workers |
| Disk space warning | EBS utilization > 90% | Investigate cleanup script issues |

### 11.3 Post-Run Analytics

Query DynamoDB to generate:
- Per-tissue mapping rate distributions
- Processing time histograms by SRA file size
- Failure categorization (download failures, low mapping, OOM, spot interruptions)
- Cost attribution by tissue type

---

## 12. Reproducibility and Re-Runs

### 12.1 Idempotency

- Before processing an SRA ID, the worker checks DynamoDB for existing `COMPLETED` status
- If already completed, the SQS message is deleted without re-processing
- This allows safe re-runs of the full queue without duplicate processing

### 12.2 Re-Processing Failed Samples

- Query DynamoDB for samples with status `DOWNLOAD_FAILED`, `ALIGNMENT_FAILED`, or `OOM_FAILED`
- Re-enqueue to SQS for another attempt (potentially on larger instances for OOM failures)
- Samples with `LOW_MAPPING_RATE` or `NON_HUMAN` are not re-processed (these are data quality issues, not infrastructure failures)

### 12.3 Extending the Atlas

To add new tissues or additional samples:
- Add new SRA IDs to the SQS queue
- Launch workers (the infrastructure is reusable)
- Run DESeq2 normalization on the updated tissue collections
- The STAR index, AMI, and all infrastructure can be reused without changes

---

## 13. Summary of Key Design Decisions

| Decision | Choice | Rationale |
|---|---|---|
| Compute model | EC2 Spot (r7a.2xlarge) | Best cost-efficiency validated at scale; 50–60% savings over on-demand |
| Index distribution | NFS on c6in.xlarge | Simple, fast (14 min for 50 workers), low cost; workers load index to RAM |
| Job distribution | Amazon SQS | Decoupled, fault-tolerant; no central scheduler needed |
| Genome reference | Ensembl release 111 (toplevel) | 12× faster alignment, 3× smaller index vs. release 108 |
| Thread count | 8 threads per STAR job | Optimal cost-efficiency point; beyond 8 threads, per-thread efficiency drops significantly |
| Quality threshold | 30% mapping rate | Filters non-human/single-cell data while retaining bulk RNA-seq samples |
| Early stopping | After 10% of reads, check mapping rate | Saves ~23% of total STAR compute time |
| BAM retention | Not stored by default | Gene counts are the needed output; storing BAMs would add 36–145 TB of S3 costs |
| Per-sample processing | All stages on same instance | Eliminates inter-stage data transfer; simplifies orchestration |
| Normalization | Per-tissue, after all samples complete | DESeq2 requires cross-sample size factor estimation |
