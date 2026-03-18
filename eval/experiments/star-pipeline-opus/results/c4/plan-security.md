# Plan

## AWS-Based RNA-seq Pipeline for Building a Human Transcriptomics Atlas — Implementation Plan with Security Analysis

---

## 1. Architecture Overview

The pipeline migrates the existing SLURM-based Transcriptomics Atlas workflow to AWS, processing ~7,250 SRA files (~17 TB compressed) across 20 human tissue types through three stages: download/convert, STAR alignment, and DESeq2 normalization.

### High-Level Architecture

```
┌─────────────┐     ┌─────────┐     ┌──────────────────────────────────────────────┐
│ NCBI SRA    │     │  SQS    │     │  EC2 Auto Scaling Group (Spot r7a.2xlarge)   │
│ (S3, us-    │────▶│  Queue  │────▶│  ┌────────┐ ┌────────┐ ┌────────┐           │
│  east-1)    │     │         │     │  │Worker 1│ │Worker 2│ │Worker N│  (up to 50)│
└─────────────┘     └─────────┘     │  └───┬────┘ └───┬────┘ └───┬────┘           │
                                    └──────┼──────────┼──────────┼─────────────────┘
                                           │          │          │
                    ┌──────────┐           │    ┌─────┴────┐     │
                    │ NFS/EFS  │◀──────────┴────┤STAR Index│─────┘
                    │ (Index)  │                │ 29.5 GiB │
                    └──────────┘                └──────────┘
                                                     │
                    ┌──────────┐              ┌──────┴──────┐     ┌────────────┐
                    │ DynamoDB │◀─────────────┤  Results    │────▶│ S3 Bucket  │
                    │ (metadata│              │  (counts,   │     │ (results)  │
                    │  & logs) │              │   logs)     │     └────────────┘
                    └──────────┘              └─────────────┘
```

### Core AWS Services

| Service | Role |
|---|---|
| **EC2 Spot Instances** (r7a.2xlarge) | Worker nodes: download, convert, align each sample |
| **EC2 Auto Scaling Group** | Manages worker fleet (up to 50 instances) |
| **SQS** | Job queue distributing SRA IDs to workers |
| **S3** | Persistent storage for results (gene counts, BAM files, logs) |
| **NFS on EC2** or **EFS** | Distributes the precomputed STAR genome index to workers |
| **DynamoDB** | Tracks per-sample processing status, metrics, and deduplication |
| **CloudWatch** | Instance metrics, alarms, cost monitoring |
| **Custom AMI** | Pre-installed SRA Toolkit, STAR 2.7.10b, R + DESeq2 |

### Design Rationale (from Published Research)

Per Kica et al. (ICCS 2025), the validated large-scale configuration is:
- **Instance type**: r7a.2xlarge (8 vCPU, 64 GiB RAM) — fastest and cheapest for STAR alignment ($0.6086/h on-demand; ~$0.24–0.30/h spot)
- **EBS**: 550 GB GP3 volume per worker (500 MiB/s throughput, 3000 IOPS)
- **Worker fleet**: 50 spot instances in us-east-1
- **STAR index**: Ensembl release 111, toplevel genome, 29.5 GiB (12× faster alignment vs. release 108)
- **Early stopping**: Abort alignment when mapping rate < 30% after 10% of reads processed (saves ~23% total STAR runtime)

---

## 2. Pipeline Orchestration

### 2.1 Pre-Pipeline Setup (One-Time)

1. **Build STAR genome index**
   - Launch a single r7a.2xlarge (or larger) instance
   - Download `Homo_sapiens.GRCh38.dna.toplevel.fa` (Ensembl release 111) and GTF annotations
   - Run: `STAR --runMode genomeGenerate --runThreadN 8 --genomeDir ./index_hg38 --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf --limitGenomeGenerateRAM 60000000000`
   - Upload the resulting 29.5 GiB index to the NFS server / EFS volume
   - Time: ~1–2 hours

2. **Build custom AMI**
   - Base: Amazon Linux 2023 or Ubuntu 22.04
   - Install: SRA Toolkit 3.x (`prefetch`, `fasterq-dump`), STAR 2.7.10b, R with DESeq2, AWS CLI v2, CloudWatch agent
   - Install the worker processing script (Python or Bash) that implements the per-sample pipeline loop
   - Harden: remove unnecessary packages, disable SSH password auth, apply OS security patches

3. **Populate SQS queue**
   - Query NCBI SRA metadata for each of the 20 tissue types (human, Illumina, paired-end, 200 MB–30 GB)
   - Select up to 400 SRA IDs per tissue (8,000 total candidates; expect ~7,250 after pre-filtering)
   - Send each SRA ID as an SQS message with attributes: `tissue_type`, `sra_id`, `expected_size_gb`
   - Set SQS visibility timeout to 60 minutes (covers download + alignment for most samples)

### 2.2 Per-Sample Processing Loop (On Each Worker)

Each EC2 worker runs an autonomous processing loop after initialization:

```
INITIALIZATION:
  1. Mount NFS/EFS volume containing STAR index
  2. Load STAR index into shared memory (genome-load):
     STAR --genomeDir /mnt/nfs/index_hg38 --genomeLoad LoadAndExit
     (Takes ~5-10 minutes; index stays in RAM for subsequent runs)

PROCESSING LOOP:
  while messages_in_queue:
    3. Poll SQS for next SRA ID (long polling, 20s)
    4. DOWNLOAD: prefetch <SRA_ID> --output-directory /scratch/sra/
    5. CONVERT:  fasterq-dump <SRA_ID> --split-files --threads 4 \
                   --outdir /scratch/fastq/ --temp /scratch/tmp/
    6. ALIGN:    STAR --genomeDir /mnt/nfs/index_hg38 \
                   --genomeLoad LoadAndKeep \
                   --readFilesIn <SRA_ID>_1.fastq <SRA_ID>_2.fastq \
                   --runThreadN 8 \
                   --quantMode GeneCounts \
                   --outSAMtype BAM SortedByCoordinate \
                   --outFileNamePrefix /scratch/star/<SRA_ID>_
    7. EARLY STOPPING: Monitor Log.progress.out; abort if mapping rate < 30%
                       after ≥10% of reads processed
    8. QUALITY CHECK: Parse final Log.final.out for mapping rate
    9. UPLOAD: If mapping rate ≥ 30%:
               - Upload ReadsPerGene.out.tab to S3
               - Upload Log.final.out to S3
               - Write success record to DynamoDB
             If mapping rate < 30%:
               - Write rejection record to DynamoDB with reason
   10. CLEANUP: Delete all intermediate files from /scratch/
   11. Delete SQS message (acknowledge completion)
```

### 2.3 Dependencies Between Steps

| Step | Depends On | Parallelism |
|---|---|---|
| Index generation | Reference genome + GTF download | Once, before any workers |
| SQS queue population | Metadata queries | Once, before workers start |
| Worker initialization | AMI, NFS/EFS with index | Per-instance, on launch |
| Download → Convert → Align | Sequential per sample | Fully parallel across samples (one sample per worker at a time) |
| DESeq2 normalization | All per-tissue samples aligned | Once per tissue, after alignment wave completes |

### 2.4 Normalization Stage (DESeq2)

Normalization is a batch operation run per tissue type after all samples for that tissue are aligned:

1. Trigger: Monitor DynamoDB for tissue completion (≥100 successful samples, or all candidates processed)
2. Launch a single m5.xlarge instance (or use an existing coordinator)
3. Download all `ReadsPerGene.out.tab` files for the tissue from S3
4. Run R script:
   ```r
   library(DESeq2)
   # Import gene counts from STAR output
   count_matrix <- read_star_counts(file_list)  # custom helper
   col_data <- data.frame(tissue = rep(tissue_name, ncol(count_matrix)))
   dds <- DESeqDataSetFromMatrix(countData = count_matrix,
                                  colData = col_data,
                                  design = ~ 1)
   dds <- estimateSizeFactors(dds)
   normalized_counts <- counts(dds, normalized = TRUE)
   write.table(normalized_counts, file = paste0(tissue_name, "_normalized_counts.tsv"),
               sep = "\t", quote = FALSE, col.names = NA)
   ```
5. Upload normalized TSV matrix to S3

---

## 3. Resource Management

### 3.1 Compute Sizing

| Component | Instance Type | vCPU | RAM | Count | Justification |
|---|---|---|---|---|---|
| STAR workers | r7a.2xlarge (Spot) | 8 | 64 GiB | 50 | Best cost-efficiency per Kica et al.; 8 vCPU optimal for STAR thread scaling |
| NFS index server | c6in.xlarge | 4 | 8 GiB | 1 | High network bandwidth for serving 29.5 GiB index to 50 workers; low cost |
| DESeq2 normalizer | m5.xlarge | 4 | 16 GiB | 1 | R + DESeq2 needs moderate RAM for count matrices |
| Coordinator / orchestrator | t3.medium | 2 | 4 GiB | 1 | Runs queue management, monitoring scripts |

### 3.2 Storage Provisioning

| Storage | Type | Size | Purpose |
|---|---|---|---|
| Worker local disk | EBS GP3 | 550 GiB per worker | SRA, FASTQ, BAM intermediates. Provisioned at 500 MiB/s, 3000 IOPS |
| NFS index volume | EBS GP3 | 50 GiB | STAR genome index (29.5 GiB) |
| Results bucket | S3 Standard | ~500 GiB | Gene count files (~0.5 MB each × 7250), logs, normalized matrices |
| Archive bucket | S3 Glacier | Optional | Long-term BAM archive if needed |

**Disk space per sample (worst case)**:
- SRA file: up to 30 GB
- FASTQ files: ~7.5× SRA size (up to 225 GB for largest; median ~17 GB)
- BAM output: ~1–20 GiB
- Peak: ~550 GiB handles even outliers; 97% of files are < 10 GB SRA

### 3.3 Memory Allocation

- STAR index in shared memory: ~29.5 GiB (loaded once per instance via `--genomeLoad LoadAndKeep`)
- STAR alignment working memory: ~2–20 GiB for BAM sorting (depends on file size)
- Total per worker: 29.5 + 20 GiB ≈ 50 GiB peak; 64 GiB instance provides adequate headroom
- Note: 1.7% of samples in the large-scale experiment required > 60% of instance memory

---

## 4. Error Handling

### 4.1 Download Failures

| Error | Detection | Response |
|---|---|---|
| Network timeout / SRA server error | `prefetch` non-zero exit code | Retry up to 3 times with exponential backoff (30s, 120s, 480s). If all retries fail, log to DynamoDB with error code and return message to SQS (visibility timeout expires → re-delivery) |
| Corrupted download | `vdb-validate` check after prefetch | Re-download; if persistent, mark sample as failed |
| Disk full during fasterq-dump | Exit code + disk space monitoring | Skip sample (log reason), clean up partial files, continue with next message |

### 4.2 Alignment Failures

| Error | Detection | Response |
|---|---|---|
| Low mapping rate (< 30%) | Early stopping: parse `Log.progress.out` after 10% of reads | Kill STAR process, record as "low_mapping_rate" in DynamoDB, clean up, proceed to next sample |
| Out of memory (BAM sorting) | STAR exit code / OOM killer | Log failure, record in DynamoDB. Consider re-queuing to a dedicated "large file" queue with larger instances |
| STAR crash / segfault | Non-zero exit code | Retry once; if repeated, mark as permanently failed |
| Non-human data (false positive) | Mapping rate ≈ 0% detected by early stopping | Record as "non_human_data" in DynamoDB |

### 4.3 Spot Instance Interruptions

- **Detection**: EC2 metadata endpoint provides 2-minute warning at `http://169.254.169.254/latest/meta-data/spot/instance-action`
- **Response**: Worker polls this endpoint every 5 seconds. On interruption notice:
  1. Stop current alignment (kill STAR process)
  2. The current SRA ID's SQS message visibility timeout will expire, making it available for reprocessing by another worker
  3. No checkpointing is needed — per-sample processing (mean ~8 min) is short enough that restart-from-scratch is acceptable
- **Observed rate**: 138 interruptions across 1,102.5 node-hours in large experiment (2.9% of runtime wasted)
- **Mitigation**: Use Spot placement score and diversify across multiple AZs; r7a.2xlarge has historically low interruption rates (50–60% discount)

### 4.4 Idempotency and Deduplication

- Before processing, check DynamoDB for existing success record for SRA ID
- SQS messages use SRA ID as deduplication key
- On spot interruption, message returns to queue automatically (visibility timeout)
- DynamoDB conditional writes prevent duplicate result records

---

## 5. Data Flow and Storage Lifecycle

### 5.1 Per-Sample Data Flow

```
NCBI SRA (S3, us-east-1)
    │
    ▼ prefetch
/scratch/sra/<SRA_ID>.sra          [temporary, ~2.5 GB avg]
    │
    ▼ fasterq-dump
/scratch/fastq/<SRA_ID>_1.fastq    [temporary, ~7.5× SRA size]
/scratch/fastq/<SRA_ID>_2.fastq
    │  (delete SRA file after conversion)
    ▼ STAR
/scratch/star/<SRA_ID>_Aligned.sortedByCoord.out.bam   [temporary]
/scratch/star/<SRA_ID>_ReadsPerGene.out.tab             [keep → S3]
/scratch/star/<SRA_ID>_Log.final.out                    [keep → S3]
/scratch/star/<SRA_ID>_Log.progress.out                 [temporary]
    │
    ▼ Upload to S3
s3://atlas-results/<tissue>/<SRA_ID>/ReadsPerGene.out.tab
s3://atlas-results/<tissue>/<SRA_ID>/Log.final.out
    │
    ▼ Delete all /scratch/ files for this sample
```

### 5.2 Intermediate File Cleanup

- SRA file deleted immediately after successful FASTQ conversion
- FASTQ files deleted immediately after STAR alignment completes
- BAM file deleted after gene counts uploaded to S3 (unless BAM retention is desired)
- Worker `/scratch/` directory cleaned between every sample
- Aggressive cleanup is critical: FASTQ files can be 17× the SRA file size (outliers reach 225 GB)

### 5.3 Final Output on S3

```
s3://atlas-results/
├── counts/
│   ├── adipose_tissue/
│   │   ├── SRR.../ReadsPerGene.out.tab
│   │   └── ...
│   ├── breast_cells/
│   │   └── ...
│   └── ... (20 tissue directories)
├── normalized/
│   ├── adipose_tissue_normalized_counts.tsv
│   ├── breast_cells_normalized_counts.tsv
│   └── ... (20 TSV files)
├── logs/
│   ├── per_sample/
│   │   └── <SRA_ID>/Log.final.out
│   └── pipeline_summary.json
└── metadata/
    └── sample_manifest.tsv
```

---

## 6. STAR Index Distribution

### 6.1 Recommended Approach: NFS on a Dedicated EC2 Instance

Per the validated architecture (Kica et al., ICCS 2025):

1. Launch a **c6in.xlarge** instance in the same AZ as the majority of workers
2. Attach a 50 GiB GP3 EBS volume containing the precomputed STAR index (29.5 GiB)
3. Export via NFS (`/etc/exports`: `/mnt/star_index *(ro,sync,no_subtree_check)`)
4. Workers mount: `mount -t nfs4 <nfs-ip>:/mnt/star_index /mnt/nfs/index_hg38`
5. STAR loads index from NFS mount directly into shared memory: `STAR --genomeLoad LoadAndKeep`

**Performance**: A single c6in.xlarge can distribute the 29.5 GiB index to 50 workers in ~14 minutes. After initialization, the NFS server is mostly idle.

**Cost**: ~$0.18/h for c6in.xlarge + ~$0.30/worker for cross-AZ transfer ($15 total for 50 workers). Negligible relative to compute costs.

### 6.2 Alternative: Amazon EFS

- Eliminates managing an NFS instance
- Supports higher burst throughput for initial loading
- Higher per-GB cost but simpler operations
- Recommended for production deployments or if running in multiple AZs

### 6.3 Alternative: S3 Express One Zone

- Future improvement identified by the authors
- Would reduce cross-AZ transfer costs and potentially speed initial loading
- Suitable when all workers are in the same AZ

---

## 7. Quality Filtering

### 7.1 Pre-Alignment Filtering (Metadata Level)

- Filter SRA metadata: human origin (`organism = Homo sapiens`), Illumina platform, paired-end layout
- Size filter: 200 MB – 30 GB compressed (excludes trivially small or excessively large files)
- Up to 400 candidates per tissue to yield 100–200 good-quality samples after quality filtering
- **Caveat**: Metadata queries can return false positives (non-human data despite `Homo sapiens` annotation); this cannot be reliably detected until alignment

### 7.2 During-Alignment Filtering (Early Stopping)

- Monitor STAR's `Log.progress.out` file during alignment
- After ≥10% of total reads are processed, check the intermediate mapping rate
- **Threshold**: If mapping rate < 30%, terminate alignment immediately
- This catches:
  - Non-human data (mapping rate ≈ 0%)
  - Single-cell data incorrectly queried as bulk RNA-seq
  - Severely degraded or contaminated samples
- **Impact**: Saves ~23% of total STAR execution time across the full dataset

### 7.3 Post-Alignment Filtering

- Parse `Log.final.out` for final statistics:
  - Uniquely mapped reads percentage
  - Multi-mapped reads percentage
  - Unmapped reads percentage (too many mismatches, too short, other)
- Reject samples with final mapping rate < 30%
- Record all metrics in DynamoDB for downstream analysis
- Per tissue: verify ≥100 passing samples; if not, expand candidate list and reprocess

### 7.4 Per-Tissue Acceptance Criteria

| Metric | Threshold | Action |
|---|---|---|
| Mapping rate | < 30% | Reject sample |
| Passing samples per tissue | < 100 | Query additional SRA candidates, reprocess |
| Passing samples per tissue | 100–200 | Accept for normalization |

---

## 8. Cost Estimation

### 8.1 Compute Costs

Based on the validated large-scale experiment (Kica et al., ICCS 2025) processing 7,216 files:

| Component | Calculation | Cost |
|---|---|---|
| **EC2 Spot workers** | 1,102.5 node-hours × $0.24/h (spot ~60% discount) | ~$265 |
| **NFS index server** | ~24 hours × $0.18/h | ~$4 |
| **DESeq2 instance** | ~5 hours × $0.19/h | ~$1 |
| **Coordinator** | ~24 hours × $0.04/h | ~$1 |
| **Compute subtotal** | | **~$271** |

### 8.2 Storage Costs

| Component | Calculation | Cost |
|---|---|---|
| **EBS GP3 (50 workers)** | 50 × 550 GiB × $0.08/GiB-mo × (24h / 720h) | ~$73 |
| **S3 results** | ~500 GiB × $0.023/GiB-mo (first month) | ~$12 |
| **S3 requests** | ~30,000 PUT requests | < $1 |
| **Storage subtotal** | | **~$86** |

### 8.3 Data Transfer Costs

| Component | Calculation | Cost |
|---|---|---|
| **Cross-AZ NFS index** | 50 workers × 29.5 GiB × $0.01/GB | ~$15 |
| **SRA download** | Free (same region, NCBI data in us-east-1) | $0 |
| **S3 upload** | Free (same region) | $0 |
| **Transfer subtotal** | | **~$15** |

### 8.4 Other Services

| Component | Cost |
|---|---|
| **DynamoDB** | ~$5 (on-demand capacity, ~15K writes + reads) |
| **SQS** | < $1 (first 1M requests free) |
| **CloudWatch** | ~$5 (custom metrics, logs) |
| **Other subtotal** | **~$11** |

### 8.5 Total Estimated Cost

| Category | Cost |
|---|---|
| Compute (Spot) | $271 |
| Storage (EBS + S3) | $86 |
| Data Transfer | $15 |
| Other Services | $11 |
| **Total** | **~$383** |
| Per sample | **~$0.053** |

This aligns with the reported ~$477 total ($0.066/file) from the published experiment, which used slightly less aggressive spot pricing. Further optimizations (reducing EBS size, EFS instead of NFS) could reduce costs by an additional ~20%.

### 8.6 On-Demand Fallback Cost

If spot instances are unavailable and on-demand is required:
- Compute would rise to ~$671 (1,102.5h × $0.6086/h)
- Total: ~$783 (~2× the spot price)

---

## 9. Testing Approach

### 9.1 Phase 1: Single-Sample Smoke Test

**Goal**: Validate every pipeline step end-to-end on one sample.

1. Launch one r7a.2xlarge on-demand instance with the custom AMI
2. Manually run the pipeline for a single known-good SRA ID (e.g., SRR13696760 from the existing scripts)
3. Verify:
   - `prefetch` successfully downloads the SRA file
   - `fasterq-dump` produces valid paired-end FASTQ files
   - STAR alignment completes with expected mapping rate (> 50%)
   - `ReadsPerGene.out.tab` contains valid gene counts
   - Upload to S3 succeeds
   - DynamoDB record is created correctly
4. Estimated time: ~30 minutes
5. Cost: < $1

### 9.2 Phase 2: Small-Scale Integration Test (50 Samples)

**Goal**: Validate queue-based orchestration, error handling, and multi-worker coordination.

1. Populate SQS with 50 SRA IDs across 3–4 tissue types
2. Include intentionally problematic samples (known low-quality, very small, very large)
3. Launch 5 spot workers
4. Verify:
   - Workers correctly poll SQS and process samples independently
   - Early stopping triggers for low-quality samples
   - Failed samples are correctly recorded in DynamoDB
   - No duplicate processing occurs
   - Intermediate files are cleaned up properly
   - Spot interruption handling works (can simulate by terminating an instance)
5. Run DESeq2 normalization on the completed tissue
6. Estimated time: ~2 hours
7. Cost: ~$10

### 9.3 Phase 3: Medium-Scale Validation (1,000 Samples)

**Goal**: Validate scaling behavior, cost model, and NFS distribution under load.

1. Populate SQS with 1,000 SRA IDs (the same scale as the published experiments)
2. Launch 20 workers
3. Measure:
   - Per-sample processing time distribution
   - NFS index distribution time for 20 workers
   - Spot interruption rate and recovery
   - Total cost vs. estimate
   - Sample pass/fail rates per tissue
4. Compare results against published benchmarks (expect ~138h total, ~$96–127 depending on spot vs. Fargate)
5. Estimated time: ~8 hours
6. Cost: ~$50–70

### 9.4 Phase 4: Full-Scale Execution (7,250 Samples)

1. Populate SQS with all ~7,250 candidates
2. Launch 50 spot workers
3. Monitor via CloudWatch dashboards and DynamoDB queries
4. Estimated wall-clock time: ~22 hours (based on published 80,000s ≈ 22h for 7,216 files with 50 workers)
5. Run DESeq2 normalization for all 20 tissues after alignment completes
6. Final QC: verify ≥100 passing samples per tissue type

---

## 10. Infrastructure as Code and Deployment

### 10.1 Terraform Configuration

All infrastructure should be defined in Terraform:

```
modules/
├── vpc/              # VPC, subnets, security groups
├── sqs/              # SQS queue with dead-letter queue
├── s3/               # Results bucket with versioning and lifecycle rules
├── dynamodb/         # Processing status table
├── ec2-nfs/          # NFS index server
├── ec2-asg/          # Auto Scaling Group for workers (spot)
├── iam/              # IAM roles and policies
└── cloudwatch/       # Dashboards, alarms
```

### 10.2 Auto Scaling Group Configuration

```hcl
resource "aws_autoscaling_group" "star_workers" {
  desired_capacity    = 50
  max_size            = 60
  min_size            = 0
  vpc_zone_identifier = [aws_subnet.worker_subnet.id]

  mixed_instances_policy {
    instances_distribution {
      on_demand_base_capacity                  = 0
      on_demand_percentage_above_base_capacity = 0
      spot_allocation_strategy                 = "capacity-optimized"
    }
    launch_template {
      launch_template_specification {
        launch_template_id = aws_launch_template.star_worker.id
      }
      override {
        instance_type = "r7a.2xlarge"
      }
      override {
        instance_type = "r6a.2xlarge"  # fallback
      }
    }
  }
}
```

### 10.3 Worker Initialization (User Data Script)

```bash
#!/bin/bash
# Mount NFS index
mkdir -p /mnt/nfs/index_hg38
mount -t nfs4 ${NFS_SERVER_IP}:/mnt/star_index /mnt/nfs/index_hg38

# Load STAR index into shared memory
STAR --genomeDir /mnt/nfs/index_hg38 --genomeLoad LoadAndExit

# Start worker processing loop
/opt/pipeline/worker.py \
  --queue-url ${SQS_QUEUE_URL} \
  --results-bucket ${S3_RESULTS_BUCKET} \
  --dynamodb-table ${DYNAMODB_TABLE} \
  --scratch-dir /scratch \
  --genome-dir /mnt/nfs/index_hg38 \
  --mapping-rate-threshold 0.30 \
  --early-stopping-reads-pct 0.10
```

---

## 11. Security Analysis

### 11.1 Threat Model and Attack Surface

The pipeline operates on publicly available genomic data and produces derived gene expression matrices. While the input data is public, the infrastructure, processing environment, and AWS account itself are high-value targets.

#### Attack Surface Summary

| Surface | Threat | Severity |
|---|---|---|
| AWS IAM credentials | Overprivileged roles, credential leakage from instances | **Critical** |
| EC2 instance metadata | SSRF or local exploit to steal IAM role credentials | **High** |
| SQS queue | Queue poisoning (injecting malicious SRA IDs), message tampering | **Medium** |
| S3 results bucket | Unauthorized access, data tampering, public exposure | **High** |
| DynamoDB table | Unauthorized reads/writes, metadata manipulation | **Medium** |
| NFS server | Unauthenticated access, data exfiltration, index tampering | **High** |
| Worker AMI / container image | Supply-chain attack (compromised tools in AMI) | **High** |
| SRA Toolkit network access | MITM on downloads from NCBI, substitution of input data | **Medium** |
| Pipeline scripts | Code injection via crafted SRA IDs or filenames | **Medium** |
| Spot interruption handler | Information leakage during unclean shutdown | **Low** |

### 11.2 Confidentiality Concerns

#### 11.2.1 AWS Credentials and Secrets

**Risk**: EC2 worker instances need IAM roles to access SQS, S3, DynamoDB, and CloudWatch. Overprivileged roles or leaked credentials could allow lateral movement across the AWS account.

**Mitigations**:
- **Least-privilege IAM policies**: Each component gets a dedicated IAM role with minimal permissions:
  - Workers: `sqs:ReceiveMessage`, `sqs:DeleteMessage` on the specific queue; `s3:PutObject` on the results prefix; `dynamodb:PutItem`, `dynamodb:GetItem` on the specific table; `cloudwatch:PutMetricData`
  - Workers must NOT have `s3:GetObject` on the results bucket (write-only) — prevents a compromised worker from exfiltrating other samples' results
  - NFS server: No AWS API access needed beyond basic CloudWatch
  - DESeq2 normalizer: `s3:GetObject` on counts prefix, `s3:PutObject` on normalized prefix, `dynamodb:Query`
- **IMDSv2 enforcement**: Require Instance Metadata Service v2 (token-based) on all instances to mitigate SSRF attacks:
  ```hcl
  metadata_options {
    http_tokens   = "required"
    http_endpoint = "enabled"
  }
  ```
- **No long-lived access keys**: Use IAM instance profiles exclusively; never store AWS credentials on disk or in environment variables
- **STS session duration**: Keep IAM role session duration short (1 hour default)

#### 11.2.2 Data Confidentiality

**Risk**: While input data (SRA files) is public, the processed results (normalized expression matrices) may have commercial or research value. Unauthorized access to the S3 results bucket could constitute a confidentiality breach.

**Mitigations**:
- **S3 bucket policy**: Deny all public access; use bucket-level `PublicAccessBlock`
- **S3 encryption**: Enable SSE-S3 or SSE-KMS default encryption on the results bucket
- **VPC endpoints**: Use S3 Gateway endpoint and DynamoDB Gateway endpoint to keep traffic off the public internet
- **S3 access logging**: Enable server access logging to a separate audit bucket

#### 11.2.3 Sensitive Information in Logs

**Risk**: Worker logs, CloudWatch logs, and DynamoDB records may contain file paths, instance IDs, or error messages that reveal infrastructure details.

**Mitigations**:
- Ensure no AWS credentials or tokens appear in log output
- Use CloudWatch Logs with KMS encryption
- DynamoDB encryption at rest (enabled by default)
- Restrict CloudWatch Logs access to pipeline operators only

### 11.3 Integrity Concerns

#### 11.3.1 Input Data Integrity

**Risk**: SRA files downloaded from NCBI could be corrupted in transit or tampered with (MITM). Corrupted input would produce invalid gene counts, silently degrading atlas quality.

**Mitigations**:
- **`prefetch` verification**: SRA Toolkit's `prefetch` performs checksum verification against NCBI's manifest by default
- **Post-download validation**: Run `vdb-validate <SRA_ID>` after each `prefetch` to confirm file integrity
- **HTTPS transport**: Ensure SRA Toolkit is configured to use HTTPS (`--transport https`) for downloads from NCBI's S3 buckets
- **Mapping rate as integrity signal**: Non-human or corrupted data will produce anomalously low mapping rates, caught by early stopping

#### 11.3.2 STAR Index Integrity

**Risk**: If the STAR genome index on the NFS server is corrupted or tampered with, all alignment results would be invalid. This is a single point of failure for data integrity.

**Mitigations**:
- **Checksum verification**: Compute and store SHA-256 hashes of all index files after generation. Workers verify checksums after NFS mount before loading into memory
- **Read-only NFS export**: Export index directory as read-only (`ro` flag in `/etc/exports`)
- **Index provenance**: Record Ensembl release version, FASTA checksum, GTF checksum, and STAR version used for index generation in a metadata file stored alongside the index and in DynamoDB

#### 11.3.3 Results Integrity

**Risk**: A compromised worker could write falsified gene counts to S3, corrupting the atlas.

**Mitigations**:
- **S3 Object Lock**: Consider enabling S3 Object Lock (compliance mode) on the results bucket to prevent modification after upload
- **S3 versioning**: Enable versioning on the results bucket so overwritten objects can be recovered
- **Checksums in DynamoDB**: Store SHA-256 of each uploaded count file in the DynamoDB record; verify during normalization
- **Cross-validation**: During DESeq2 normalization, perform outlier detection on count distributions per tissue — anomalous samples may indicate integrity issues

#### 11.3.4 SQS Message Integrity

**Risk**: Queue poisoning — an attacker injects malicious SRA IDs or modifies messages to cause workers to download attacker-controlled data or execute commands.

**Mitigations**:
- **Input validation**: Workers must validate that SRA IDs match the expected format (`^SRR\d{6,10}$`) before passing to `prefetch`. Reject any ID that doesn't match
- **SQS access policy**: Restrict `sqs:SendMessage` permission to the queue-populating role only; workers should only have `ReceiveMessage` and `DeleteMessage`
- **SQS encryption**: Enable SSE-SQS or SSE-KMS encryption on the queue
- **Command injection prevention**: Never interpolate SRA IDs directly into shell commands; use parameterized subprocess calls (Python `subprocess.run([...])` with list arguments, not string concatenation)

### 11.4 Authentication and Access Control

#### 11.4.1 Network-Level Access Control

**Risk**: Unrestricted network access to pipeline components (NFS server, EC2 instances, SQS endpoint) exposes them to unauthorized access.

**Mitigations**:
- **VPC isolation**: Deploy all pipeline components in a dedicated VPC with private subnets
- **Security groups**:
  - Workers: Outbound to NCBI SRA (HTTPS), NFS server (TCP 2049), and AWS endpoints. No inbound from internet
  - NFS server: Inbound TCP 2049 only from worker security group. No internet access
  - No SSH access by default; use AWS Systems Manager Session Manager for emergency access
- **NFS access control**: `/etc/exports` restricts to the worker subnet CIDR only: `/mnt/star_index 10.0.1.0/24(ro,sync,no_subtree_check,root_squash)`
- **VPC endpoints**: S3 Gateway, DynamoDB Gateway, SQS Interface, CloudWatch Logs Interface — all traffic stays within the AWS network
- **No public IPs on workers**: Workers in private subnets use a NAT Gateway for outbound NCBI access only

#### 11.4.2 Human Access Control

**Risk**: Pipeline operators with overly broad AWS console/CLI access could accidentally or maliciously modify pipeline state.

**Mitigations**:
- **Separate AWS account or dedicated IAM boundary**: Run the pipeline in a dedicated AWS account or use IAM permission boundaries
- **MFA enforcement**: Require MFA for all human IAM users accessing pipeline resources
- **Principle of least privilege for operators**: Separate roles for:
  - Pipeline deployer (Terraform apply): Full infrastructure permissions
  - Pipeline operator (monitoring): Read-only on CloudWatch, DynamoDB, S3; can trigger ASG scaling
  - Data consumer: Read-only on S3 results bucket (normalized matrices only)
- **Break-glass procedure**: Document emergency access procedures for SSH (via Session Manager) with mandatory logging

#### 11.4.3 Service-to-Service Authentication

**Risk**: The NFS protocol does not authenticate clients; any instance that can reach port 2049 on the NFS server can mount the index.

**Mitigations**:
- **Network-level**: Security groups restrict NFS access to the worker security group only
- **UID/GID mapping**: Use `root_squash` and `all_squash` on NFS exports to prevent privilege escalation
- **Alternative — EFS with IAM auth**: If stronger authentication is required, use Amazon EFS with IAM authorization policies, which ties mount permissions to IAM roles
- **SQS and S3**: Authenticated via IAM roles (instance profiles) — no shared secrets

### 11.5 Accountability and Audit Trail

#### 11.5.1 Logging Strategy

| Source | Destination | Contents |
|---|---|---|
| Worker processing logs | CloudWatch Logs (`/pipeline/workers`) | Per-sample: download time, FASTQ conversion time, alignment time, mapping rate, pass/fail, errors |
| AWS API calls | CloudTrail | All IAM-authenticated API calls: S3, SQS, DynamoDB, EC2 |
| S3 access logs | Separate audit S3 bucket | All read/write operations on results bucket |
| DynamoDB streams | Optional: Lambda → S3 | Change log for all processing status records |
| CloudWatch metrics | CloudWatch Dashboards | CPU, memory, disk utilization per instance; custom pipeline throughput metrics |
| NFS server logs | CloudWatch Logs (`/pipeline/nfs`) | Mount/unmount events, I/O errors |

#### 11.5.2 DynamoDB Processing Record Schema

```json
{
  "sra_id": "SRR13696760",
  "tissue_type": "liver tissues",
  "status": "success | failed | rejected",
  "worker_instance_id": "i-0abc123def456789",
  "start_time": "2026-03-18T22:56:15Z",
  "end_time": "2026-03-18T23:04:32Z",
  "download_duration_s": 45,
  "conversion_duration_s": 120,
  "alignment_duration_s": 310,
  "mapping_rate": 0.72,
  "uniquely_mapped_pct": 0.68,
  "gene_counts_s3_key": "counts/liver_tissues/SRR13696760/ReadsPerGene.out.tab",
  "gene_counts_sha256": "a1b2c3d4...",
  "failure_reason": null,
  "star_version": "2.7.10b",
  "index_release": "ensembl_111",
  "attempt_number": 1
}
```

#### 11.5.3 Reproducibility

- Record exact tool versions (STAR, SRA Toolkit, R, DESeq2) in the AMI metadata and in DynamoDB
- Record STAR command-line parameters for each sample
- Store reference genome checksums and Ensembl release version
- Tag all S3 objects with pipeline version and processing timestamp
- The combination of tool versions + reference data + parameters enables full reproducibility

### 11.6 Compliance Considerations

#### 11.6.1 Data Classification

- **Input data**: Public (NCBI SRA, no access restrictions)
- **Processed data**: Derived from public data, but may have research/commercial value
- **Infrastructure metadata**: Internal (instance IDs, VPC configuration, IAM roles) — should not be exposed

#### 11.6.2 Data Residency

- All processing in us-east-1 (same region as SRA data)
- S3 bucket region-locked to us-east-1
- No cross-region data transfer required

#### 11.6.3 Data Retention

- **S3 lifecycle policies**:
  - Gene count files: Retain indefinitely (small, ~0.5 MB each)
  - Normalized matrices: Retain indefinitely
  - Logs: Transition to S3 Glacier after 90 days; delete after 1 year
- **DynamoDB**: TTL on processing records if not needed long-term (or retain for reproducibility)
- **EBS volumes**: Automatically deleted when worker instances terminate (set `delete_on_termination = true`)

#### 11.6.4 Genomic Data Regulations

- The input SRA data used in this pipeline is publicly available and unrestricted
- No personally identifiable information (PII) or protected health information (PHI) is processed — the SRA samples are de-identified public data
- If the pipeline were extended to process controlled-access data (e.g., dbGaP), HIPAA and NIH data use agreement compliance would be required, including encryption at rest, access logging, and data use agreements. The current architecture would need VPC peering to NIH-approved cloud environments and additional access controls.

### 11.7 Security Recommendations Summary

| Priority | Recommendation | Effort |
|---|---|---|
| **Critical** | Enforce IMDSv2 on all instances | Low |
| **Critical** | Least-privilege IAM roles per component | Medium |
| **Critical** | Input validation on SRA IDs (reject non-matching format) | Low |
| **Critical** | Private subnets + VPC endpoints for all AWS service access | Medium |
| **High** | S3 bucket: block public access, enable SSE, enable versioning | Low |
| **High** | SQS: restrict SendMessage to populator role, enable encryption | Low |
| **High** | NFS: read-only export, subnet-restricted, root_squash | Low |
| **High** | CloudTrail enabled for full API audit trail | Low |
| **High** | No SSH keys; use Systems Manager Session Manager for access | Medium |
| **Medium** | SHA-256 checksums for index and output files | Medium |
| **Medium** | S3 Object Lock for results immutability | Low |
| **Medium** | CloudWatch Logs encryption with KMS | Low |
| **Medium** | Separate IAM roles for deployer/operator/consumer | Medium |
| **Low** | DynamoDB Streams for change audit | Low |
| **Low** | Consider EFS with IAM auth instead of self-managed NFS | Medium |

---

## 12. Monitoring and Operational Dashboards

### 12.1 CloudWatch Dashboard

- **Active workers**: Count of running instances in ASG
- **Queue depth**: SQS `ApproximateNumberOfMessagesVisible` (remaining work)
- **Processing rate**: Samples completed per minute (DynamoDB write rate)
- **Failure rate**: Failed/rejected samples per hour
- **Per-instance**: CPU utilization, memory utilization, disk I/O
- **Spot interruptions**: Count of terminated instances

### 12.2 Alerts

| Alert | Condition | Action |
|---|---|---|
| Queue stalled | No messages processed in 30 minutes | Investigate worker health |
| High failure rate | > 20% of recent samples failing | Check for systemic issue (NCBI outage, disk full) |
| Spot capacity | ASG desired > running for > 15 min | Consider on-demand fallback or AZ diversification |
| NFS server down | NFS instance unreachable | All workers stall; restart NFS instance |
| Disk utilization > 90% | Worker disk near full | Investigate cleanup failures |

---

## 13. Summary

This plan migrates the SLURM-based Transcriptomics Atlas pipeline to AWS using an architecture validated by Kica et al. across three published papers. The core design uses:

- **50 r7a.2xlarge EC2 Spot instances** as workers, processing samples independently from an SQS queue
- **NFS-distributed STAR genome index** (Ensembl release 111, 29.5 GiB) loaded into shared memory
- **Early stopping** (30% mapping rate threshold after 10% reads) saving ~23% of alignment time
- **DynamoDB** for idempotent job tracking and deduplication
- **S3** for durable result storage

The pipeline processes ~7,250 SRA files in approximately 22 hours of wall-clock time at an estimated cost of **~$383** using Spot instances ($0.053/sample). A four-phase testing strategy validates correctness from single-sample through full-scale execution.

Security hardening focuses on least-privilege IAM, network isolation (private subnets + VPC endpoints), input validation against injection attacks, data integrity verification (checksums at every stage), and comprehensive audit logging via CloudTrail and CloudWatch. The primary attack surfaces — IAM credential theft via SSRF, SQS queue poisoning, and NFS index tampering — are addressed through IMDSv2 enforcement, strict access policies, and read-only NFS exports with network-level restrictions.
