# Plan

## AWS-Based RNA-seq Pipeline for Building a Human Transcriptomics Atlas

---

## 1. Architecture Overview

The pipeline processes ~7,250 SRA samples across 20 human tissue types through three stages: **Download/Convert → Alignment → Normalization**. The architecture uses AWS Batch for compute orchestration, S3 for durable storage, and Step Functions for workflow coordination.

### High-Level Data Flow

```
SRA (NCBI, us-east-1)
       │
       ▼
┌──────────────┐     ┌──────────────┐     ┌──────────────┐     ┌─────────┐
│  Stage 1:    │     │  Stage 2:    │     │  Stage 3:    │     │ Final   │
│  Download &  │────▶│  STAR        │────▶│  DESeq2      │────▶│ Output  │
│  Convert     │     │  Alignment   │     │  Normalize   │     │ on S3   │
└──────────────┘     └──────────────┘     └──────────────┘     └─────────┘
   AWS Batch            AWS Batch           AWS Batch /
   (CPU-opt)            (Memory-opt)        single job
       │                     │                   │
       ▼                     ▼                   ▼
   S3: fastq/            S3: counts/         S3: atlas/
```

### Design Principles

1. **Each stage is an independent, containerized module** with a clear contract (input path → output path on S3).
2. **Per-sample parallelism** for stages 1–2; per-tissue aggregation for stage 3.
3. **Stateless workers**: all state lives in S3 and a DynamoDB tracking table; workers can be terminated and retried without corruption.
4. **Fail-forward**: individual sample failures are logged and skipped; the pipeline continues processing remaining samples.

---

## 2. Pipeline Orchestration

### 2.1 Workflow Engine: AWS Step Functions

AWS Step Functions orchestrates the end-to-end workflow with a state machine structured as:

```
StartExecution
  │
  ├─▶ PrepareManifest (Lambda)
  │     - Query SRA metadata via Entrez/BigQuery for each tissue
  │     - Write per-tissue sample manifests to S3
  │     - Write manifest to DynamoDB tracking table
  │
  ├─▶ BuildSTARIndex (AWS Batch, single job) [if not cached]
  │     - Download reference FASTA + GTF from Ensembl
  │     - Run STAR --runMode genomeGenerate
  │     - Upload index to S3
  │
  ├─▶ ForEach Tissue (Map state, concurrency=20)
  │     │
  │     ├─▶ Stage1: DownloadConvert (AWS Batch Array Job)
  │     │     - One array child per sample (up to 400 per tissue)
  │     │     - prefetch + fasterq-dump → upload FASTQ to S3
  │     │
  │     ├─▶ Stage2: Alignment (AWS Batch Array Job)
  │     │     - Depends on Stage1 completion
  │     │     - One array child per sample
  │     │     - STAR alignment → upload ReadsPerGene.out.tab to S3
  │     │
  │     ├─▶ QualityGate (Lambda)
  │     │     - Read STAR Log.final.out for each sample
  │     │     - Filter by mapping rate threshold (≥60%)
  │     │     - Select top 100-200 passing samples per tissue
  │     │     - Update DynamoDB with pass/fail status
  │     │
  │     └─▶ Stage3: Normalization (AWS Batch, single job per tissue)
  │           - Collect gene count files for passing samples
  │           - Run DESeq2 normalization
  │           - Upload normalized matrix TSV to S3
  │
  └─▶ Cleanup (Lambda)
        - Delete intermediate FASTQ and BAM files from S3
        - Generate final summary report
```

### 2.2 Why Step Functions + AWS Batch

| Concern | Solution |
|---|---|
| Per-sample parallelism | AWS Batch array jobs (up to 10,000 children) |
| Stage dependencies | Step Functions wait-for-completion integrations |
| Retries | AWS Batch automatic retry (up to 3 attempts) + Step Functions Catch/Retry |
| Cost | Batch uses Spot instances; Step Functions is ~$0.025/1000 state transitions |
| Visibility | Step Functions console shows per-execution state; CloudWatch for logs |

### 2.3 Sample Tracking

A DynamoDB table `sample_tracking` records per-sample state:

| Column | Type | Description |
|---|---|---|
| `sample_id` (PK) | String | SRA accession (e.g., SRR13696760) |
| `tissue` (GSI) | String | Tissue type |
| `stage1_status` | String | PENDING / SUCCESS / FAILED |
| `stage2_status` | String | PENDING / SUCCESS / FAILED / SKIPPED |
| `mapping_rate` | Number | Uniquely mapped read percentage |
| `qc_pass` | Boolean | Whether sample passed quality gate |
| `stage3_included` | Boolean | Whether included in normalization |
| `error_message` | String | Last error if any |
| `updated_at` | Number | Epoch timestamp |

This table enables:
- Resumability: re-running the pipeline skips already-completed samples
- Monitoring: query for failure rates per tissue
- Auditing: trace exactly which samples contributed to each tissue matrix

---

## 3. Container Definitions (Three Modules)

### 3.1 Module 1: `sra-download` Container

**Base image**: `ubuntu:22.04` with SRA Toolkit 3.0+

**Interface**:
- Input env vars: `SAMPLE_ID`, `S3_OUTPUT_PREFIX`
- Output: `s3://{bucket}/fastq/{tissue}/{sample_id}/{sample_id}_1.fastq.gz`, `..._2.fastq.gz`

**Script logic** (adapted from existing `sra.slurm`):
```bash
#!/bin/bash
set -euo pipefail

# Configure SRA toolkit for cloud access (use AWS-hosted SRA data)
mkdir -p ~/.ncbi
echo '/repository/user/main/public/root = "/tmp/sra"' > ~/.ncbi/user-settings.mkfg
echo '/repository/user/cache-disabled = "true"' >> ~/.ncbi/user-settings.mkfg

# Download SRA file
prefetch "$SAMPLE_ID" --max-size 35G -O /tmp/sra/

# Convert to FASTQ (paired-end, split files)
fasterq-dump "$SAMPLE_ID" \
  --split-files \
  --threads $(nproc) \
  --temp /tmp/scratch \
  --outdir /tmp/fastq/

# Compress and upload
pigz -p $(nproc) /tmp/fastq/${SAMPLE_ID}_1.fastq /tmp/fastq/${SAMPLE_ID}_2.fastq
aws s3 cp /tmp/fastq/${SAMPLE_ID}_1.fastq.gz "${S3_OUTPUT_PREFIX}/${SAMPLE_ID}_1.fastq.gz"
aws s3 cp /tmp/fastq/${SAMPLE_ID}_2.fastq.gz "${S3_OUTPUT_PREFIX}/${SAMPLE_ID}_2.fastq.gz"
```

**Key design note**: The original HPC script uses `fastq-dump`; we upgrade to `fasterq-dump` for multi-threaded conversion (5–10x speedup). The original script also does not compress output; we add `pigz` compression to reduce S3 storage and transfer costs.

### 3.2 Module 2: `star-align` Container

**Base image**: Custom image with STAR 2.7.11b pre-installed

**Interface**:
- Input env vars: `SAMPLE_ID`, `TISSUE`, `S3_FASTQ_PREFIX`, `S3_INDEX_PATH`, `S3_OUTPUT_PREFIX`
- Output: `s3://{bucket}/counts/{tissue}/{sample_id}/ReadsPerGene.out.tab`, `Log.final.out`

**Script logic** (adapted from existing `star.slurm`):
```bash
#!/bin/bash
set -euo pipefail

# Download STAR index from S3 to local SSD (ramdisk if available)
mkdir -p /tmp/star_index /tmp/fastq /tmp/star_out

aws s3 cp --recursive "${S3_INDEX_PATH}" /tmp/star_index/

# Download FASTQ files
aws s3 cp "${S3_FASTQ_PREFIX}/${SAMPLE_ID}_1.fastq.gz" /tmp/fastq/
aws s3 cp "${S3_FASTQ_PREFIX}/${SAMPLE_ID}_2.fastq.gz" /tmp/fastq/

# Run STAR alignment with gene counting
# Note: original script used --soloType CB_UMI_Simple (single-cell mode)
# For bulk RNA-seq atlas, we use standard paired-end alignment with GeneCounts
STAR \
  --runThreadN $(nproc) \
  --genomeDir /tmp/star_index \
  --readFilesIn /tmp/fastq/${SAMPLE_ID}_1.fastq.gz /tmp/fastq/${SAMPLE_ID}_2.fastq.gz \
  --readFilesCommand zcat \
  --outSAMtype BAM SortedByCoordinate \
  --quantMode GeneCounts \
  --outFileNamePrefix /tmp/star_out/${SAMPLE_ID}_ \
  --outSAMattributes NH HI AS NM MD

# Upload gene counts and log
aws s3 cp /tmp/star_out/${SAMPLE_ID}_ReadsPerGene.out.tab \
  "${S3_OUTPUT_PREFIX}/${SAMPLE_ID}/ReadsPerGene.out.tab"
aws s3 cp /tmp/star_out/${SAMPLE_ID}_Log.final.out \
  "${S3_OUTPUT_PREFIX}/${SAMPLE_ID}/Log.final.out"

# Parse mapping rate and report
MAPPING_RATE=$(grep "Uniquely mapped reads %" /tmp/star_out/${SAMPLE_ID}_Log.final.out | awk '{print $NF}' | tr -d '%')
echo "MAPPING_RATE=${MAPPING_RATE}"
```

**Critical change from original**: The existing `star.slurm` uses `--soloType CB_UMI_Simple` which is a single-cell RNA-seq mode. For a bulk RNA-seq Transcriptomics Atlas, we instead use `--quantMode GeneCounts` which produces the `ReadsPerGene.out.tab` file needed by DESeq2. We also omit BAM upload (only counts and logs are needed), saving significant S3 storage.

### 3.3 Module 3: `deseq2-normalize` Container

**Base image**: `rocker/r-ver:4.3` with BiocManager, DESeq2, tximport

**Interface**:
- Input env vars: `TISSUE`, `S3_COUNTS_PREFIX`, `S3_OUTPUT_PREFIX`, `SAMPLE_LIST_S3`
- Output: `s3://{bucket}/atlas/{tissue}/normalized_counts.tsv`, `size_factors.tsv`

**Script logic** (adapted from existing `salmon_deseq_tximport_export_atlas.R`):
```r
library(DESeq2)
library(dplyr)

# Read sample list (only QC-passing samples)
samples <- read.table("samples.txt", header=TRUE, stringsAsFactors=FALSE)

# Build count matrix from STAR ReadsPerGene.out.tab files
count_files <- file.path("counts", samples$sample_id, "ReadsPerGene.out.tab")
# STAR GeneCounts: column 2 = unstranded, col 3 = sense, col 4 = antisense
# Use column 2 (unstranded) as default; could be parameterized
count_list <- lapply(count_files, function(f) {
  d <- read.table(f, header=FALSE, skip=4)  # skip first 4 summary rows
  setNames(d$V2, d$V1)
})
count_matrix <- do.call(cbind, count_list)
colnames(count_matrix) <- samples$sample_id

# Create DESeq2 dataset (no experimental design - just normalization)
coldata <- data.frame(row.names=samples$sample_id, tissue=rep(tissue_name, nrow(samples)))
dds <- DESeqDataSetFromMatrix(countData=count_matrix, colData=coldata, design=~1)

# Size factor normalization
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized=TRUE)

# Export
write.table(normalized_counts, file="normalized_counts.tsv", sep="\t", quote=FALSE, col.names=NA)
write.table(data.frame(sample=colnames(dds), size_factor=sizeFactors(dds)),
            file="size_factors.tsv", sep="\t", quote=FALSE, row.names=FALSE)
```

**Key difference from original**: The existing R script uses Salmon/tximport for transcript-level quantification. Since we are using STAR's `--quantMode GeneCounts` for gene-level counts, we bypass tximport entirely and construct the count matrix directly from STAR output files. This simplifies the pipeline and eliminates a tool dependency.

---

## 4. Resource Management

### 4.1 Instance Sizing

| Stage | Instance Type | vCPUs | RAM | Local Storage | Rationale |
|---|---|---|---|---|---|
| STAR Index Build | `r6i.8xlarge` | 32 | 256 GB | 500 GB EBS gp3 | One-time job; needs ~180 GB RAM (per `star_index.slurm` requesting 180 GB) and ~30 GB disk for index output |
| Stage 1: Download/Convert | `c6i.2xlarge` | 8 | 16 GB | 200 GB EBS gp3 | CPU-bound (fasterq-dump); ~80 GB scratch per large sample (30 GB SRA → ~60 GB uncompressed FASTQ pair + temp) |
| Stage 2: STAR Alignment | `r6i.4xlarge` | 16 | 128 GB | 300 GB EBS gp3 | STAR genome index requires ~32 GB RAM; alignment uses ~40-60 GB additional; 12 threads from original SLURM scripts |
| Stage 3: DESeq2 | `r6i.2xlarge` | 8 | 64 GB | 50 GB EBS gp3 | DESeq2 normalization of 200 samples; typically needs <32 GB |

### 4.2 Spot Instance Strategy

- **Stages 1 and 2**: Use Spot instances (70–80% cost reduction). AWS Batch handles Spot interruptions with automatic retry.
- **Spot fleet diversification**: Configure multiple instance types per compute environment (e.g., `r6i.4xlarge`, `r5.4xlarge`, `r5a.4xlarge`, `m6i.8xlarge`) to maximize Spot availability.
- **Stage 3**: On-Demand acceptable (only 20 jobs total, one per tissue).

### 4.3 Storage Provisioning

| Storage Tier | Size | Contents | Lifecycle |
|---|---|---|---|
| S3: `s3://{bucket}/fastq/` | ~50 TB peak | Decompressed FASTQ pairs (temporary) | Delete after Stage 2 completes per sample |
| S3: `s3://{bucket}/counts/` | ~2 GB | STAR gene count tables (~300 KB each × 7,250) | Retain as intermediate archive |
| S3: `s3://{bucket}/star-index/` | ~30 GB | Precomputed STAR genome index | Retain for reuse |
| S3: `s3://{bucket}/atlas/` | ~500 MB | Final normalized expression matrices | Permanent |
| S3: `s3://{bucket}/logs/` | ~1 GB | Per-sample processing logs | Retain for auditing |
| EBS (per worker) | 200–300 GB gp3 | Local scratch during processing | Ephemeral (terminated with instance) |

**Critical storage optimization**: FASTQ files are the largest intermediate. Rather than storing all FASTQs before starting alignment, the pipeline can process samples in a streaming fashion — each sample's FASTQ is deleted from S3 as soon as its alignment completes. An S3 lifecycle rule with a 3-day expiration on the `fastq/` prefix provides a safety net.

### 4.4 STAR Genome Index Distribution

The STAR genome index (~30 GB) must be available to every alignment worker. Three strategies, ranked by preference:

1. **S3 download per worker** (recommended): Each worker downloads the index from S3 at startup. With S3's bandwidth (~5–10 Gbps per instance), this takes ~30–50 seconds. Simple, stateless, and handles Spot interruptions gracefully.

2. **Amazon FSx for Lustre backed by S3**: A shared Lustre filesystem mounted on all workers with the index pre-loaded. Eliminates per-worker download time but adds operational complexity and cost ($0.14/GB-month). Best if running many workers simultaneously.

3. **Custom AMI with index baked in**: Build an AMI with the index on the root EBS volume. Fastest startup but index updates require AMI rebuilds — poor maintainability.

**Recommendation**: Start with option 1 (S3 download). The 30–50 second overhead per worker is acceptable given alignment takes 15–60 minutes per sample. If profiling shows index download is a bottleneck (e.g., when processing many small samples), switch to FSx for Lustre.

---

## 5. Error Handling

### 5.1 Failure Taxonomy and Response

| Failure Mode | Detection | Response | Retry? |
|---|---|---|---|
| SRA download timeout/network error | Non-zero exit from `prefetch` | Automatic retry (up to 3x) with exponential backoff | Yes |
| SRA accession not found / restricted | `prefetch` error code | Mark sample as SKIPPED in DynamoDB; log; continue | No |
| `fasterq-dump` disk full | Exit code / stderr | Retry on larger instance type or skip if repeated | Yes (1x) |
| STAR index download fails | S3 copy exit code | Retry; if persistent, check S3 bucket policy | Yes |
| STAR alignment OOM | Exit code 137 (SIGKILL) | Retry on larger instance (`r6i.8xlarge`); if still fails, skip sample | Yes (1x on bigger instance) |
| STAR produces 0 aligned reads | Check `Log.final.out` mapping rate = 0% | Mark as FAILED; likely non-human data or corrupt FASTQ | No |
| Low mapping rate (<60%) | Quality gate Lambda parses `Log.final.out` | Mark as QC_FAIL in DynamoDB; exclude from normalization | No |
| STAR crashes (segfault) | Non-zero exit, no output | Retry (up to 2x); if persistent, skip sample with alert | Yes |
| DESeq2 fails (singular matrix, etc.) | R script non-zero exit | Investigate manually; likely too few samples — lower threshold or add more | No (alert) |
| Spot instance preemption | AWS Batch detects termination | Automatic re-queue to new instance | Yes (automatic) |

### 5.2 Circuit Breaker Pattern

If >50% of samples for a tissue fail in Stage 1 or Stage 2, pause processing for that tissue and alert via SNS. This prevents burning compute on a misconfigured tissue query (e.g., wrong SRA search returned non-human data).

### 5.3 Idempotency

Every stage checks for existing output on S3 before starting work. If the output file already exists and is non-empty, the worker exits successfully without re-processing. This makes the entire pipeline safe to re-run after partial failures.

---

## 6. Quality Filtering

### 6.1 Pre-Alignment Filtering (Stage 1)

- **File size check**: After download, verify the SRA file size is within expected range (200 MB–30 GB compressed). Anomalously small files (<50 MB) are likely metadata-only or truncated.
- **Paired-end verification**: Confirm `fasterq-dump --split-files` produces exactly 2 FASTQ files. If only 1 file is produced, the sample is single-end (not paired-end as expected) — skip it.

### 6.2 Post-Alignment Filtering (Quality Gate)

The quality gate Lambda function reads each sample's `Log.final.out` and evaluates:

| Metric | Threshold | Rationale |
|---|---|---|
| Uniquely mapped reads % | ≥ 60% | Samples below this likely contain non-human contamination, adapter contamination, or severe degradation |
| % of reads unmapped: too short | ≤ 30% | High values indicate poor library quality or extensive adapter contamination |
| Number of input reads | ≥ 1,000,000 | Very low-depth samples provide unreliable quantification |
| % of reads mapped to multiple loci | ≤ 30% | Excessive multi-mapping suggests ribosomal RNA contamination or non-mRNA library |

### 6.3 Sample Selection for Normalization

For each tissue:
1. Start with up to 400 candidate samples
2. Apply quality filters above → expect ~50% pass rate → ~200 passing samples
3. If >200 pass, select the 200 with highest uniquely mapped read percentages
4. If <100 pass, flag tissue for manual review (may need to broaden SRA query or relax thresholds)

---

## 7. Data Flow: Detailed Per-Sample Lifecycle

```
Sample SRR13696760, tissue: liver tissues

1. Download & Convert (Stage 1 worker):
   ├── prefetch SRR13696760 → /tmp/sra/SRR13696760/SRR13696760.sra (3.2 GB)
   ├── fasterq-dump → /tmp/fastq/SRR13696760_{1,2}.fastq (~12 GB each)
   ├── pigz compress → /tmp/fastq/SRR13696760_{1,2}.fastq.gz (~3.5 GB each)
   ├── aws s3 cp → s3://atlas/fastq/liver_tissues/SRR13696760_{1,2}.fastq.gz
   ├── Update DynamoDB: stage1_status=SUCCESS
   └── Local /tmp cleaned up on container exit

2. Alignment (Stage 2 worker):
   ├── aws s3 cp s3://atlas/star-index/ → /tmp/star_index/ (~30 GB, ~40s)
   ├── aws s3 cp → /tmp/fastq/SRR13696760_{1,2}.fastq.gz (~7 GB, ~10s)
   ├── STAR --readFilesCommand zcat → /tmp/star_out/ (~15 min)
   │   ├── SRR13696760_ReadsPerGene.out.tab (300 KB)
   │   ├── SRR13696760_Log.final.out (2 KB)
   │   └── SRR13696760_Aligned.sortedByCoord.out.bam (discarded, not uploaded)
   ├── aws s3 cp counts + log → s3://atlas/counts/liver_tissues/SRR13696760/
   ├── Update DynamoDB: stage2_status=SUCCESS, mapping_rate=82.3
   └── Trigger S3 delete of s3://atlas/fastq/liver_tissues/SRR13696760_*.fastq.gz

3. Quality Gate (Lambda, runs after all liver samples complete Stage 2):
   ├── Query DynamoDB for all liver_tissues samples with stage2_status=SUCCESS
   ├── Read Log.final.out from S3 for each, check thresholds
   ├── Select top 150 samples passing QC
   └── Write sample_list.txt to S3; update DynamoDB: qc_pass=true

4. Normalization (Stage 3 worker):
   ├── Download 150 × ReadsPerGene.out.tab files from S3
   ├── Run DESeq2 R script → normalized_counts.tsv
   ├── Upload to s3://atlas/atlas/liver_tissues/normalized_counts.tsv
   └── Upload size_factors.tsv alongside
```

---

## 8. Infrastructure as Code

### 8.1 Resource Definitions (Terraform/CloudFormation)

```
├── infrastructure/
│   ├── main.tf                    # Provider config, backend
│   ├── variables.tf               # Configurable parameters
│   ├── vpc.tf                     # VPC with public/private subnets in us-east-1
│   ├── ecr.tf                     # ECR repos for 3 container images
│   ├── batch.tf                   # Batch compute environments + job definitions
│   ├── step-functions.tf          # State machine definition
│   ├── dynamodb.tf                # Sample tracking table
│   ├── s3.tf                      # Pipeline bucket with lifecycle rules
│   ├── iam.tf                     # Roles for Batch, Step Functions, Lambda
│   ├── lambda/                    # Quality gate + cleanup Lambda functions
│   │   ├── quality_gate.py
│   │   └── cleanup.py
│   └── outputs.tf
├── containers/
│   ├── sra-download/
│   │   ├── Dockerfile
│   │   └── download_and_convert.sh
│   ├── star-align/
│   │   ├── Dockerfile
│   │   └── align.sh
│   └── deseq2-normalize/
│       ├── Dockerfile
│       └── normalize.R
└── manifests/
    ├── tissues_list.txt
    └── generate_manifests.py       # SRA metadata query per tissue
```

### 8.2 AWS Batch Configuration

**Compute Environments:**

```hcl
# CE for download jobs (CPU-optimized, Spot)
resource "aws_batch_compute_environment" "download" {
  compute_resources {
    type                = "SPOT"
    bid_percentage      = 80
    instance_type       = ["c6i.2xlarge", "c5.2xlarge", "c5a.2xlarge"]
    min_vcpus           = 0
    max_vcpus           = 256   # Up to 32 concurrent download jobs
    desired_vcpus       = 0
    subnets             = var.private_subnet_ids
    launch_template {
      launch_template_id = aws_launch_template.download_lt.id  # 200 GB gp3 EBS
    }
  }
}

# CE for alignment jobs (Memory-optimized, Spot)
resource "aws_batch_compute_environment" "alignment" {
  compute_resources {
    type                = "SPOT"
    bid_percentage      = 80
    instance_type       = ["r6i.4xlarge", "r5.4xlarge", "r5a.4xlarge", "m6i.8xlarge"]
    min_vcpus           = 0
    max_vcpus           = 512   # Up to 32 concurrent alignment jobs
    desired_vcpus       = 0
    subnets             = var.private_subnet_ids
    launch_template {
      launch_template_id = aws_launch_template.alignment_lt.id  # 300 GB gp3 EBS
    }
  }
}
```

**Job Definitions:**

```hcl
resource "aws_batch_job_definition" "star_align" {
  name = "star-align"
  type = "container"
  container_properties = jsonencode({
    image      = "${aws_ecr_repository.star_align.repository_url}:latest"
    vcpus      = 16
    memory     = 120000  # 120 GB — leaves headroom on 128 GB instance
    jobRoleArn = aws_iam_role.batch_job_role.arn
    environment = [
      { name = "S3_INDEX_PATH", value = "s3://${var.bucket}/star-index/" }
    ]
    volumes = [{
      name = "scratch"
      host = { sourcePath = "/tmp" }
    }]
    mountPoints = [{
      containerPath = "/tmp"
      sourceVolume  = "scratch"
    }]
  })
  retry_strategy {
    attempts = 3
  }
  timeout {
    attempt_duration_seconds = 7200  # 2 hours max
  }
}
```

---

## 9. Cost Estimation

### 9.1 Compute Costs

| Stage | Instance | Spot Price (est.) | Time/Sample | Samples | Total Hours | Cost |
|---|---|---|---|---|---|---|
| Index Build | `r6i.8xlarge` | $0.60/hr (On-Demand) | ~2 hr | 1 | 2 | $1.20 |
| Stage 1: Download | `c6i.2xlarge` | $0.10/hr (Spot) | ~20 min | 7,250 | 2,417 | $242 |
| Stage 2: Alignment | `r6i.4xlarge` | $0.30/hr (Spot) | ~30 min | 7,250 | 3,625 | $1,088 |
| Stage 3: DESeq2 | `r6i.2xlarge` | $0.15/hr (Spot) | ~15 min | 20 | 5 | $1 |
| **Compute Total** | | | | | | **~$1,332** |

### 9.2 Storage Costs

| Storage | Size | Duration | Unit Cost | Cost |
|---|---|---|---|---|
| S3: FASTQ (temporary) | ~50 TB peak | ~3 days average | $0.023/GB-mo | ~$115 (prorated) |
| S3: Gene counts | ~2 GB | Permanent | $0.023/GB-mo | ~$0.05/mo |
| S3: STAR index | ~30 GB | Permanent | $0.023/GB-mo | ~$0.69/mo |
| S3: Final atlas | ~500 MB | Permanent | $0.023/GB-mo | ~$0.01/mo |
| S3 data transfer | — | — | Free (same region) | $0 |
| EBS gp3 (ephemeral) | ~300 GB × 32 concurrent | ~5 days | $0.08/GB-mo | ~$13 |

### 9.3 Other Costs

| Service | Estimated Cost |
|---|---|
| DynamoDB (on-demand) | ~$5 (7,250 items, light R/W) |
| Step Functions | ~$1 (standard workflows) |
| Lambda (quality gate) | ~$0.50 |
| CloudWatch Logs | ~$10 |
| ECR storage | ~$1 |
| **Other Total** | **~$18** |

### 9.4 Total Estimated Cost

| Category | Cost |
|---|---|
| Compute | ~$1,332 |
| Storage | ~$130 |
| Other services | ~$18 |
| **Grand Total** | **~$1,480** |

**Sensitivity**: The largest cost driver is STAR alignment Spot pricing. If Spot prices spike or On-Demand fallback is needed, alignment costs could triple to ~$3,000. Budget $2,000–3,000 with contingency.

---

## 10. Testing Approach

### 10.1 Test Tiers

**Tier 1 — Unit Test (1 sample, 1 tissue):**
- Select 1 well-known SRA accession (e.g., a widely-used liver RNA-seq sample)
- Run all 3 stages manually or via a minimal Step Functions execution
- Validate: FASTQ file count, STAR log metrics, DESeq2 output format
- **Purpose**: Verify tool invocations, container builds, IAM permissions, S3 paths
- **Cost**: ~$1, ~1 hour

**Tier 2 — Integration Test (10 samples, 2 tissues):**
- Select 5 samples each from 2 tissues (e.g., liver, kidney)
- Include 1–2 known-bad samples (very small file, non-human contamination) to test error handling
- Run full Step Functions workflow including quality gate
- Validate: error handling, DynamoDB tracking, cleanup, normalized output
- **Purpose**: Verify pipeline orchestration, parallelism, and quality filtering
- **Cost**: ~$5, ~2 hours

**Tier 3 — Scale Test (100 samples, 5 tissues):**
- 20 samples per tissue across 5 diverse tissues
- Run with production-level concurrency (32 simultaneous workers)
- Validate: Batch scaling behavior, Spot interruption handling, throughput
- **Purpose**: Identify bottlenecks, verify cost estimates, tune concurrency limits
- **Cost**: ~$30, ~4 hours

**Tier 4 — Full Production Run (7,250 samples, 20 tissues):**
- All tissues, all samples
- Monitor via CloudWatch dashboards
- Estimated duration: ~24–48 hours with 32 concurrent alignment workers
- **Cost**: ~$1,480

### 10.2 Validation Checks

For each tier, verify:
1. **Output completeness**: Every QC-passing sample has a gene count file; every tissue has a normalized matrix
2. **Output correctness**: Spot-check 5 samples against published expression values for known housekeeping genes (ACTB, GAPDH)
3. **Reproducibility**: Re-run Tier 1 and confirm byte-identical outputs (STAR is deterministic with `--runRNGseed`)
4. **Tracking accuracy**: DynamoDB records match actual S3 contents
5. **Cost actuals vs. estimates**: Compare AWS Cost Explorer after each tier

---

## 11. Modularity, Reusability, and Maintainability Assessment

### 11.1 Module Boundaries and Contracts

The pipeline has three cleanly separated modules with well-defined contracts:

| Module | Input Contract | Output Contract | Dependencies |
|---|---|---|---|
| `sra-download` | SRA accession ID | Paired FASTQ.gz files on S3 | SRA Toolkit only |
| `star-align` | FASTQ.gz paths + index path | ReadsPerGene.out.tab + Log.final.out on S3 | STAR + genome index |
| `deseq2-normalize` | List of gene count files | Normalized TSV matrix | R + DESeq2 |

**Strength**: Each module can be independently versioned, tested, and replaced. For example:
- Replacing STAR with HISAT2 only requires changing the `star-align` container
- Switching from DESeq2 to edgeR only requires changing the `deseq2-normalize` container
- Adding a new data source (e.g., ENA instead of SRA) only requires changing `sra-download`

### 11.2 Identified Coupling Risks

**Risk 1: Implicit file naming conventions between stages.**
Stage 2 expects FASTQ files named `{SAMPLE_ID}_1.fastq.gz` and `{SAMPLE_ID}_2.fastq.gz`. Stage 3 expects `ReadsPerGene.out.tab` in a specific directory structure. These conventions are encoded in shell scripts inside containers rather than in a shared configuration.

*Mitigation*: Define a `paths.py` / `paths.sh` module that all containers import, centralizing S3 path construction:
```python
def fastq_path(bucket, tissue, sample_id, read_num):
    return f"s3://{bucket}/fastq/{tissue}/{sample_id}/{sample_id}_{read_num}.fastq.gz"

def counts_path(bucket, tissue, sample_id):
    return f"s3://{bucket}/counts/{tissue}/{sample_id}/ReadsPerGene.out.tab"
```

**Risk 2: Quality thresholds embedded in Lambda code.**
Mapping rate thresholds (≥60%), minimum read counts, etc., are hardcoded in the quality gate Lambda. Changing these requires redeploying the Lambda.

*Mitigation*: Store thresholds in SSM Parameter Store or a config file on S3. The Lambda reads thresholds at invocation time. This enables per-tissue threshold tuning without code changes.

**Risk 3: STAR version pinned in container image, not in configuration.**
The STAR version affects alignment results and is baked into the Docker image. Upgrading STAR requires rebuilding the image.

*Mitigation*: This is acceptable and actually desired — container images should pin exact tool versions for reproducibility. Document the STAR version in a `versions.json` file at the pipeline root. When upgrading, rebuild the image, update `versions.json`, and re-run from Stage 2 only.

**Risk 4: Step Functions state machine tightly couples stage ordering.**
The state machine hardcodes the flow: Stage1 → Stage2 → QualityGate → Stage3. Adding a new step (e.g., FastQC quality check before alignment) requires modifying the state machine definition.

*Mitigation*: This is inherent to Step Functions and largely acceptable for a 3-stage pipeline. For future extensibility, consider abstracting the state machine into a parameterized template that takes a list of stages. However, over-engineering this for a stable pipeline is not warranted.

**Risk 5: DynamoDB schema is implicit.**
The tracking table schema exists only in application code, not in a formal schema definition.

*Mitigation*: Define the schema in Terraform (`dynamodb.tf`) with all attributes and GSIs. Add a shared constants file listing column names used across Lambda and container code.

### 11.3 Decisions That Are Expensive to Change Later

| Decision | Changeability | Why It Matters |
|---|---|---|
| AWS Batch as compute engine | Medium | Switching to ECS/EKS would require rewriting job definitions but not container logic |
| S3 path structure | Low (after production run) | All downstream tools, dashboards, and consumers would need updating |
| STAR `--quantMode GeneCounts` vs. Salmon | High (before first production run), Low (after) | Changes the output format and DESeq2 import logic. Must decide before production. |
| Gene annotation version (Ensembl release) | Medium | Changing annotation version changes gene IDs in output matrices; consumers must be notified |
| Region (us-east-1) | Very Low | SRA data is in us-east-1; moving would add cross-region transfer costs (~$0.02/GB) |

### 11.4 Testability Assessment

- **Container-level testing**: Each container can be tested locally with `docker run` using a single sample. No AWS infrastructure needed for logic validation.
- **Integration testing**: Step Functions supports local testing via `stepfunctions-local` Docker image. AWS Batch requires real infrastructure but can use small instance types.
- **Observability**: DynamoDB tracking table provides full pipeline state visibility. CloudWatch Logs Insights can query across all container logs for patterns (e.g., "how many samples failed with OOM?").
- **Reproducibility**: Pin STAR version, genome index version, Ensembl annotation version, and R/DESeq2 version in container images. Tag all container images with pipeline version.

### 11.5 Recommendations for Long-Term Maintainability

1. **Version everything**: Create a `pipeline-manifest.json` at the root that records: STAR version, DESeq2 version, Ensembl release, genome assembly, annotation GTF URL, container image SHAs. This is the single source of truth for reproducibility.

2. **Separate data selection from processing**: The SRA metadata query (which samples to process) should be a distinct, versioned module from the processing pipeline. Tissue lists, sample inclusion criteria, and quality thresholds should live in version-controlled config files, not in code.

3. **Emit structured logs**: Each container should output JSON-structured logs with fields: `sample_id`, `tissue`, `stage`, `status`, `duration_seconds`, `metrics`. This enables CloudWatch Logs Insights queries and automated dashboarding without parsing unstructured text.

4. **Plan for re-processing**: The atlas will need periodic updates as new SRA data becomes available. Design the DynamoDB schema and S3 paths to support versioned runs (e.g., `s3://atlas/v1/`, `s3://atlas/v2/`). The incremental cost of re-processing only new samples vs. all samples should be evaluated.

5. **Avoid ambient state**: No worker should depend on the state of another worker or on mutable shared state beyond S3 and DynamoDB. This ensures that any individual job can be retried in isolation.
