# Plan

## AWS-Based RNA-seq Pipeline for Human Transcriptomics Atlas — Implementation Plan with Security Analysis

---

## 1. Architecture Overview

The pipeline processes ~7,250 RNA-seq samples from the NCBI SRA across 20 human tissue types (adipose tissue, breast cells, endometrium, endothelium, epithelium, fibrocytes, heart muscle, intestine, kidney cells, liver tissues, lymphocytes, lymphoid tissue, nervous cells, neutrophiles, ovarian cells, prostate tissue, retina, smooth muscle, thyroid cells, urinary bladder) through three stages: download/convert → STAR alignment → DESeq2 normalization.

### AWS Services Used

| Service | Role |
|---|---|
| **AWS Batch** | Job scheduling and compute orchestration |
| **Amazon S3** | Persistent storage for inputs, intermediates, outputs, and STAR index |
| **Amazon ECR** | Container registry for Docker images |
| **AWS Step Functions** | Workflow orchestration across stages |
| **Amazon DynamoDB** | Sample tracking, status, and metadata store |
| **Amazon CloudWatch** | Logging, monitoring, and alerting |
| **AWS IAM** | Access control and least-privilege policies |
| **AWS KMS** | Encryption key management |
| **VPC + Security Groups** | Network isolation |

### High-Level Data Flow

```
NCBI SRA (us-east-1)
    │
    ▼
[Stage 1: Download & Convert] ── AWS Batch (c5.4xlarge) ──► S3: fastq/
    │
    ▼
[Stage 2: STAR Alignment] ── AWS Batch (r5.4xlarge, 128GB RAM) ──► S3: counts/
    │
    ▼
[Stage 3: DESeq2 Normalization] ── AWS Batch (r5.2xlarge) ──► S3: atlas/
```

All compute runs in **us-east-1** to minimize data transfer costs from the SRA public bucket.

---

## 2. Pipeline Orchestration

### 2.1 Workflow Engine: AWS Step Functions + AWS Batch

AWS Step Functions orchestrates the three-stage pipeline. Each stage is an AWS Batch job. Step Functions manages dependencies, retries, and fan-out/fan-in patterns.

**Workflow structure:**

1. **Preparation step** — A Lambda function reads the sample manifest from S3 (a JSON/CSV listing all ~7,250 SRA accessions with tissue labels) and partitions samples into batches of ~50 for submission.
2. **Stage 1 fan-out** — A Step Functions Map state submits up to 200 concurrent Stage 1 (download+convert) Batch jobs. Each job processes one sample.
3. **Stage 2 fan-out** — On successful Stage 1 completion for a sample, Stage 2 (STAR alignment) is triggered. Step Functions uses a Map state with concurrency limited to 50–100 workers (to manage r5.4xlarge availability).
4. **Quality gate** — A Lambda evaluates STAR alignment logs. Samples below the mapping-rate threshold are marked as failed in DynamoDB and excluded from Stage 3.
5. **Stage 3 aggregation** — After all samples for a tissue pass Stage 2, a single Stage 3 (DESeq2) job runs per tissue type (20 jobs total).

**Dependency management:**

- Stage 1 → Stage 2: per-sample dependency (each alignment waits for its FASTQ).
- Stage 2 → Stage 3: per-tissue barrier (all samples for a tissue must complete before normalization).
- The STAR genome index must be built once before any Stage 2 job runs (a one-time prerequisite Batch job).

### 2.2 Per-Sample Parallelism

- Stage 1 jobs are embarrassingly parallel — up to 200 concurrent downloads (throttled to avoid NCBI rate limits).
- Stage 2 jobs are embarrassingly parallel but memory-intensive. Each worker loads the ~32 GB STAR index into RAM independently. Concurrency is limited by Batch compute environment capacity.
- Stage 3 runs 20 jobs (one per tissue), each processing 100–200 count files — lightweight and fast.

### 2.3 Sample Tracking with DynamoDB

A DynamoDB table (`atlas-sample-tracker`) tracks every sample:

| Attribute | Type | Description |
|---|---|---|
| `srr_accession` (PK) | String | SRA run accession |
| `tissue_type` | String | One of 20 tissue labels |
| `stage1_status` | String | PENDING / RUNNING / SUCCESS / FAILED |
| `stage2_status` | String | PENDING / RUNNING / SUCCESS / FAILED |
| `mapping_rate` | Number | Uniquely mapped read percentage from STAR |
| `quality_pass` | Boolean | Whether sample passes QC threshold |
| `error_message` | String | Last error description |
| `timestamps` | Map | Start/end times for each stage |

This enables idempotent restarts: if the pipeline is interrupted, restarting skips completed samples.

---

## 3. Resource Management

### 3.1 Container Images (ECR)

Three Docker images, one per stage:

**Image 1: `atlas-sra-download`**
- Base: Ubuntu 22.04
- Tools: SRA Toolkit 3.1.x (`prefetch`, `fasterq-dump`), `pigz`, `aws-cli`
- Size: ~1.5 GB

**Image 2: `atlas-star-align`**
- Base: Ubuntu 22.04
- Tools: STAR 2.7.11b, `samtools`, `aws-cli`
- Size: ~1.2 GB

**Image 3: `atlas-deseq2`**
- Base: `rocker/r-ver:4.3`
- R packages: DESeq2, readr, dplyr
- Size: ~2 GB

### 3.2 Compute Environment Sizing

| Stage | Instance Type | vCPUs | RAM | Disk | Justification |
|---|---|---|---|---|---|
| STAR index build | r5.4xlarge | 16 | 128 GB | 500 GB gp3 | One-time; original scripts request 180 GB but 128 GB suffices with `--limitGenomeGenerateRAM` |
| Stage 1: Download | c5.4xlarge | 16 | 32 GB | 500 GB gp3 | CPU-bound for `fasterq-dump` parallel decompression |
| Stage 2: STAR Align | r5.4xlarge | 16 | 128 GB | 300 GB gp3 | STAR requires ~32 GB for genome index in RAM; 128 GB leaves headroom for BAM sorting and gene counting |
| Stage 3: DESeq2 | r5.2xlarge | 8 | 64 GB | 100 GB gp3 | DESeq2 normalizing 200 samples × 60K genes fits in ~20 GB RAM |

### 3.3 Storage Provisioning (S3)

| S3 Path | Contents | Estimated Size | Lifecycle |
|---|---|---|---|
| `s3://atlas-pipeline/index/` | STAR genome index | ~32 GB | Permanent |
| `s3://atlas-pipeline/fastq/{srr}/` | Paired-end FASTQ files | ~50 TB total (decompressed) | Delete after Stage 2 success |
| `s3://atlas-pipeline/counts/{srr}/` | STAR `ReadsPerGene.out.tab` | ~500 MB total | Delete after Stage 3 success |
| `s3://atlas-pipeline/logs/{srr}/` | STAR `Log.final.out`, download logs | ~1 GB total | Permanent (audit) |
| `s3://atlas-pipeline/atlas/{tissue}/` | Normalized count matrices (TSV) | ~2 GB total | Permanent (final output) |
| `s3://atlas-pipeline/manifests/` | Sample lists, metadata | ~10 MB | Permanent |

**Estimated peak storage**: ~55 TB (dominated by intermediate FASTQ files). With rolling cleanup, active storage stays under ~10 TB at any time.

### 3.4 EBS and Local Storage

Batch jobs use gp3 EBS volumes mounted at `/scratch`. Each job's entrypoint script:
1. Downloads inputs from S3 to `/scratch`
2. Runs the tool
3. Uploads outputs to S3
4. The EBS volume is destroyed when the Batch job terminates

For Stage 2, the STAR index is downloaded from S3 to `/scratch/index/` at job start (~32 GB, takes ~2 minutes from S3 in the same region).

---

## 4. Detailed Stage Specifications

### 4.1 Stage 0: STAR Genome Index Generation (One-Time)

```bash
# Build STAR genome index (run once)
STAR --runMode genomeGenerate \
     --runThreadN 16 \
     --genomeDir /scratch/index \
     --genomeFastaFiles /scratch/ref/Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile /scratch/ref/Homo_sapiens.GRCh38.110.gtf \
     --sjdbOverhang 100 \
     --limitGenomeGenerateRAM 120000000000

# Upload to S3
aws s3 sync /scratch/index/ s3://atlas-pipeline/index/
```

- Instance: r5.4xlarge (128 GB RAM)
- Runtime: ~2 hours
- The `--sjdbGTFfile` parameter is critical — the original SLURM scripts omit it, but it is required for `--quantMode GeneCounts` to work properly.

### 4.2 Stage 1: Download and Convert

```bash
SRR=$1

# Download SRA file
prefetch --max-size 35G --output-directory /scratch/sra/ $SRR

# Convert to paired-end FASTQ
fasterq-dump --split-files --threads 12 --temp /scratch/tmp \
    --outdir /scratch/fastq/ /scratch/sra/$SRR/$SRR.sra

# Compress FASTQs for S3 upload
pigz -p 8 /scratch/fastq/${SRR}_1.fastq /scratch/fastq/${SRR}_2.fastq

# Upload to S3
aws s3 cp /scratch/fastq/${SRR}_1.fastq.gz s3://atlas-pipeline/fastq/${SRR}/
aws s3 cp /scratch/fastq/${SRR}_2.fastq.gz s3://atlas-pipeline/fastq/${SRR}/
```

- The original SLURM script used `fastq-dump`; `fasterq-dump` is 5–10× faster with multi-threaded decompression.
- `--split-files` produces separate files for paired-end reads (R1, R2).
- Compressed FASTQ upload reduces S3 storage and transfer costs.

### 4.3 Stage 2: STAR Alignment

```bash
SRR=$1

# Download STAR index from S3 to local scratch
aws s3 sync s3://atlas-pipeline/index/ /scratch/index/

# Download FASTQs
aws s3 cp s3://atlas-pipeline/fastq/${SRR}/${SRR}_1.fastq.gz /scratch/fastq/
aws s3 cp s3://atlas-pipeline/fastq/${SRR}/${SRR}_2.fastq.gz /scratch/fastq/

# Run STAR alignment with gene counting
STAR --runThreadN 14 \
     --genomeDir /scratch/index \
     --readFilesIn /scratch/fastq/${SRR}_1.fastq.gz /scratch/fastq/${SRR}_2.fastq.gz \
     --readFilesCommand zcat \
     --outSAMtype BAM SortedByCoordinate \
     --quantMode GeneCounts \
     --outFileNamePrefix /scratch/output/STAR_${SRR}_ \
     --outBAMsortingThreadN 4 \
     --limitBAMsortRAM 40000000000

# Upload gene counts and logs
aws s3 cp /scratch/output/STAR_${SRR}_ReadsPerGene.out.tab \
    s3://atlas-pipeline/counts/${SRR}/
aws s3 cp /scratch/output/STAR_${SRR}_Log.final.out \
    s3://atlas-pipeline/logs/${SRR}/
```

**Key differences from original SLURM scripts:**
- Original scripts used single-cell parameters (`--soloCBwhitelist`, `--soloType CB_UMI_Simple`) which are incorrect for bulk RNA-seq. This plan uses `--quantMode GeneCounts` for bulk gene-level counting.
- Added `--readFilesCommand zcat` to read compressed FASTQs directly.
- Added `--sjdbGTFfile` at index generation (not alignment) so gene models are baked into the index.

### 4.4 Stage 3: DESeq2 Normalization

```r
library(DESeq2)
library(readr)
library(dplyr)

args <- commandArgs(trailingOnly = TRUE)
tissue <- args[1]
counts_dir <- args[2]   # /scratch/counts/
output_dir <- args[3]   # /scratch/output/
samples_file <- args[4] # /scratch/samples.tsv

# Read sample metadata (SRR accessions that passed QC for this tissue)
samples <- read_tsv(samples_file)

# Import STAR gene counts (column 2 = unstranded counts)
count_list <- lapply(samples$srr_accession, function(srr) {
  f <- file.path(counts_dir, srr, paste0("STAR_", srr, "_ReadsPerGene.out.tab"))
  d <- read.table(f, header = FALSE, skip = 4)
  setNames(d$V2, d$V1)
})
count_matrix <- do.call(cbind, count_list)
colnames(count_matrix) <- samples$srr_accession

# Build DESeq2 dataset and normalize
col_data <- data.frame(row.names = samples$srr_accession,
                       tissue = rep(tissue, nrow(samples)))
dds <- DESeqDataSetFromMatrix(countData = count_matrix,
                              colData = col_data,
                              design = ~ 1)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

# Export
output_file <- file.path(output_dir, paste0(tissue, "_normalized_counts.tsv"))
write.table(normalized_counts, file = output_file, sep = "\t",
            quote = FALSE, col.names = NA)
```

**Key differences from original script:**
- Original script used Salmon/tximport; this plan reads STAR `ReadsPerGene.out.tab` directly via `DESeqDataSetFromMatrix`.
- Uses `design = ~ 1` (intercept only) because the atlas contains only one condition per tissue — no differential expression is computed, only normalization.

---

## 5. Index Distribution Strategy

The STAR genome index (~32 GB) must be available to every Stage 2 worker. Three options evaluated:

| Strategy | Pros | Cons | Selected? |
|---|---|---|---|
| S3 download per job | Simple, no shared state | ~2 min download per job; 32 GB × N transfers | **Yes** |
| Amazon FSx for Lustre | Shared filesystem, one copy | Additional cost, operational complexity | No |
| EBS snapshot + AMI pre-bake | Fast attach, no download | AMI management overhead, snapshot per-AZ | No |

**Selected: S3 download per job.** At ~2 minutes per download over the S3 VPC endpoint at ~3 GB/s, this is fast enough and operationally simple. S3 GET costs for 32 GB × 7,250 jobs ≈ 230 TB of transfer, but since this is intra-region (S3 to EC2 in us-east-1), there is **no data transfer charge**. S3 GET request costs: ~7,250 × 1,000 GET requests × $0.0004/1000 ≈ $2.90 — negligible.

**Optimization:** Use a Batch compute environment with a Launch Template that provisions an additional gp3 EBS volume pre-loaded with the index from an EBS snapshot, eliminating the S3 download step entirely. This trades ~$0.08/GB-month of snapshot storage for faster job startup. Recommended for production runs.

---

## 6. Error Handling

### 6.1 Stage 1: Download Failures

| Failure Mode | Detection | Action |
|---|---|---|
| NCBI rate limiting / timeout | `prefetch` exit code ≠ 0 | Retry with exponential backoff (3 attempts, 60s/300s/900s delays) |
| Corrupt/truncated SRA file | `fasterq-dump` exit code ≠ 0 | Re-download from scratch; mark FAILED after 3 attempts |
| SRA accession not found | `prefetch` 404 error | Mark as INVALID in DynamoDB; skip permanently |
| Disk space exhaustion | Exit code or `/scratch` full | Increase EBS volume in job definition; alert via CloudWatch |

AWS Batch retry strategy: `attempts: 3` with `evaluateOnExit` rules matching specific exit codes.

### 6.2 Stage 2: Alignment Failures

| Failure Mode | Detection | Action |
|---|---|---|
| STAR out-of-memory | Exit code 137 (OOM kill) | Retry on larger instance (r5.8xlarge fallback); mark FAILED after 1 retry |
| Low mapping rate (< 50% uniquely mapped) | Parse `Log.final.out` for `Uniquely mapped reads %` | Mark `quality_pass = false`; exclude from Stage 3 |
| Non-human sample (mapping rate < 10%) | Same log parsing | Mark as CONTAMINATED; flag for manual review |
| Corrupt FASTQ | STAR error log | Re-trigger Stage 1; mark FAILED after retry |
| Zero gene counts | Empty or all-zero `ReadsPerGene.out.tab` | Mark FAILED |

### 6.3 Stage 3: Normalization Failures

| Failure Mode | Detection | Action |
|---|---|---|
| Too few samples passing QC (< 30 per tissue) | Lambda pre-check | Alert; lower tissue to "low confidence" tier |
| DESeq2 size factor estimation failure | R non-zero exit | Remove outlier samples (extreme library sizes); re-run |
| Inconsistent gene IDs across samples | R error in matrix merge | Ensure all samples use same STAR index/GTF; re-align outliers |

### 6.4 Global Error Handling

- **Dead letter queue:** Failed Batch jobs that exhaust retries send notifications to an SNS topic → SQS dead letter queue for manual triage.
- **CloudWatch alarms:** Alert on >5% failure rate in any stage over a 1-hour window.
- **Idempotency:** Every job checks DynamoDB status before starting; if already SUCCESS, it exits immediately. This makes the entire pipeline safe to restart.

---

## 7. Data Flow and Cleanup

### 7.1 Lifecycle Policy

```
Sample arrives in manifest
  │
  ├─► Stage 1 runs → FASTQ written to S3
  │     │
  │     ├─► Stage 2 runs → counts + logs written to S3
  │     │     │
  │     │     ├─► FASTQ deleted from S3 (S3 lifecycle or explicit delete)
  │     │     │
  │     │     ├─► Quality gate passes → counts retained for Stage 3
  │     │     └─► Quality gate fails → counts deleted, sample excluded
  │     │
  │     └─► Stage 2 fails → FASTQ retained for retry
  │
  └─► Stage 1 fails → nothing to clean
```

### 7.2 S3 Lifecycle Rules

- `fastq/` prefix: Delete objects 7 days after creation (covers retry window).
- `counts/` prefix: Delete objects 30 days after creation (covers normalization window).
- `logs/` and `atlas/` prefixes: Retain indefinitely (transition to S3 Glacier after 90 days).
- All buckets use **S3 Intelligent-Tiering** for intermediate prefixes to auto-optimize costs.

### 7.3 Intermediate Cleanup

Each Batch job's entrypoint script deletes local `/scratch` data at the end, but since EBS volumes are destroyed with the Batch compute node, this is belt-and-suspenders. The S3 lifecycle rules handle persistent intermediate cleanup.

---

## 8. Quality Filtering

### 8.1 Pre-Alignment Filters (Stage 1 Output)

- **File size check:** If decompressed FASTQ is < 100 MB or > 200 GB, flag as suspect (likely too few reads or non-RNA-seq data).
- **Read count check:** `fasterq-dump` reports read counts; samples with < 5 million reads are flagged.

### 8.2 Post-Alignment Filters (Stage 2 Output)

Parsed from `STAR_${SRR}_Log.final.out`:

| Metric | Threshold | Action |
|---|---|---|
| Uniquely mapped reads % | < 50% | Exclude (likely non-human or degraded) |
| % of reads mapped to multiple loci | > 30% | Flag for review (possible contamination) |
| % of reads unmapped: too short | > 40% | Exclude (adapter contamination or degraded) |
| Number of input reads | < 5,000,000 | Exclude (insufficient depth) |

### 8.3 Per-Tissue Sample Budget

- Start with ~400 candidate samples per tissue (8,000 total queries).
- After QC filtering, target 100–200 high-quality samples per tissue.
- If a tissue has < 50 passing samples, expand the SRA query with relaxed metadata terms and re-process additional candidates.

---

## 9. Cost Estimation

### 9.1 Compute Costs

| Stage | Instance | Hours/Sample | Samples | Total Hours | On-Demand $/hr | Spot $/hr (~70% discount) | Total Cost (Spot) |
|---|---|---|---|---|---|---|---|
| Index build | r5.4xlarge | 2 | 1 | 2 | $1.008 | $0.30 | $0.60 |
| Stage 1: Download | c5.4xlarge | 0.75 | 7,250 | 5,438 | $0.680 | $0.20 | $1,088 |
| Stage 2: STAR | r5.4xlarge | 1.0 | 7,250 | 7,250 | $1.008 | $0.30 | $2,175 |
| Stage 3: DESeq2 | r5.2xlarge | 0.5 | 20 | 10 | $0.504 | $0.15 | $1.50 |
| **Compute subtotal** | | | | **12,700** | | | **~$3,265** |

### 9.2 Storage Costs

| Storage | Size | Duration | Monthly $/GB | Cost |
|---|---|---|---|---|
| S3 intermediate (FASTQ) | ~10 TB avg | 1 month | $0.023 | $230 |
| S3 intermediate (counts) | ~0.5 TB | 1 month | $0.023 | $12 |
| S3 permanent (atlas + logs + index) | ~35 GB | ongoing | $0.023 | $0.80/month |
| EBS gp3 (per job, transient) | ~300 GB × 200 concurrent | peak | $0.08/GB-mo (prorated hourly) | ~$150 |

### 9.3 Other Costs

| Item | Estimate |
|---|---|
| S3 data transfer (intra-region) | $0 |
| S3 requests (GET/PUT) | ~$50 |
| Step Functions state transitions | ~$15 (7,250 × 10 transitions × $0.000025) |
| DynamoDB (on-demand) | ~$5 |
| CloudWatch logs | ~$20 |
| ECR storage | ~$1 |
| NAT Gateway (if used) | $100–200 (avoid by using VPC endpoints) |

### 9.4 Total Estimated Cost

| Category | Cost |
|---|---|
| Compute (Spot) | ~$3,265 |
| Storage | ~$393 |
| Other | ~$90 |
| **Total** | **~$3,750** |

With on-demand instances: ~$10,200. **Spot instances are strongly recommended** with AWS Batch managed Spot allocation and instance diversification (r5.4xlarge, r5d.4xlarge, r5a.4xlarge, r6i.4xlarge) to reduce interruptions.

### 9.5 Cost Optimization Levers

- Use **Spot instances** for all stages (70% savings).
- Use **S3 lifecycle rules** to delete FASTQs promptly after alignment.
- Use **VPC endpoints for S3** to avoid NAT Gateway charges.
- Process samples in waves (e.g., 1,000 at a time) to limit peak intermediate storage.

---

## 10. Testing Approach

### 10.1 Unit Testing (1–2 Samples)

1. Select 2 known-good SRA accessions (e.g., well-characterized cell line data with expected mapping rates > 80%).
2. Run the full pipeline end-to-end on a single EC2 instance manually.
3. Verify:
   - FASTQ files are properly paired and non-empty.
   - STAR produces `ReadsPerGene.out.tab` with expected gene counts.
   - DESeq2 outputs a normalized matrix with the correct dimensions.
4. Compare gene counts to published values for the same samples (if available).

### 10.2 Integration Testing (1 Tissue, ~20 Samples)

1. Select one tissue type (e.g., liver tissues — well-studied, many SRA samples).
2. Process 20 samples through the full AWS Batch pipeline.
3. Validate:
   - Step Functions workflow completes without manual intervention.
   - DynamoDB tracking is accurate (statuses match actual outcomes).
   - S3 lifecycle rules work (FASTQs deleted after Stage 2).
   - Error handling works: inject 2–3 known-bad accessions to test QC filtering.
   - CloudWatch logs capture all events.

### 10.3 Scale Testing (3 Tissues, ~100 Samples)

1. Process 3 tissues concurrently (~100 samples total).
2. Validate:
   - Spot instance interruptions are handled gracefully (jobs restart on new instances).
   - Concurrency limits prevent AWS Batch from exhausting instance quotas.
   - No S3 throttling under parallel upload/download load.
   - Cost tracking aligns with estimates.

### 10.4 Full Pipeline Execution

1. Process all 20 tissues in waves of 5 tissues each (~1,500 samples per wave).
2. Monitor cost, failure rate, and throughput dashboards.
3. After each wave, review QC metrics and adjust thresholds if needed.

### 10.5 Output Validation

- Verify gene count matrices have consistent gene IDs across all tissues (same Ensembl GTF version).
- Spot-check normalized expression values for known tissue-specific marker genes (e.g., ALB high in liver, TNNT2 high in heart muscle).
- Ensure no sample duplication across tissues (same SRR appearing in multiple tissue matrices).

---

## 11. Security Analysis

### 11.1 Confidentiality

| Concern | Risk Level | Mitigation |
|---|---|---|
| **SRA data is public** — no patient confidentiality concerns for input data | Low | N/A — data is already publicly available. However, verify that no restricted-access (dbGaP) accessions are inadvertently included in the manifest. |
| **S3 bucket exposure** — intermediate FASTQs and results could be exposed if bucket is misconfigured | **High** | Enable S3 Block Public Access at the account level. Use bucket policies that deny all public access. Use `aws:PrincipalOrgID` conditions to restrict access to the organization. |
| **CloudWatch logs may contain SRA accession patterns** that reveal research focus | Low | Restrict CloudWatch log group access to pipeline IAM roles only. Not truly sensitive since SRA data is public. |
| **STAR index contains human genome** — not confidential (public reference data) | Low | N/A. |
| **Normalized atlas outputs** — these are the valuable research product | Medium | Encrypt at rest with SSE-KMS. Control access via S3 bucket policy restricting to specific IAM principals. Consider S3 Object Lock (governance mode) to prevent accidental deletion. |

**⚠ FLAG: dbGaP Controlled-Access Data.** The SRA contains both open-access and controlled-access data. The pipeline manifest must be validated to confirm all accessions are open-access. Including controlled-access dbGaP data without a Data Access Committee (DAC) approval would violate NIH data use agreements and potentially HIPAA. **Recommendation:** Add an automated check in the manifest generation step that queries the SRA metadata field `access_type` and rejects any non-`public` accessions.

### 11.2 Integrity

| Concern | Risk Level | Mitigation |
|---|---|---|
| **SRA file corruption during download** | Medium | `prefetch` performs checksum validation by default (verifies `.sra` file integrity against NCBI checksums). Keep this enabled. |
| **FASTQ corruption during S3 transfer** | Medium | Enable S3 `Content-MD5` validation on upload. Use S3 checksums (SHA-256) with `--checksum-algorithm SHA256` on `aws s3 cp`. |
| **STAR index tampering or corruption** | **High** | After building the index, compute a SHA-256 checksum manifest and store it alongside the index in S3. Each Stage 2 job verifies the checksum after download, before running STAR. A corrupted index would silently produce wrong gene counts. |
| **S3 object versioning** | Medium | Enable S3 versioning on the `atlas/` prefix to protect final outputs from accidental overwrites. |
| **Container image tampering** | **High** | Enable ECR image scanning. Pin Docker images by SHA-256 digest in Batch job definitions (not `:latest` tags). Sign images with `cosign` or ECR image signing. |
| **DynamoDB record integrity** | Medium | Use IAM policies to restrict DynamoDB write access to pipeline roles only. Enable DynamoDB point-in-time recovery for audit trail. |
| **Reference data provenance** | Medium | Document exact URLs and checksums for `Homo_sapiens.GRCh38.dna.toplevel.fa` and GTF annotations. Store in a `references-manifest.json` with SHA-256 hashes. Verify before index generation. |

**⚠ FLAG: Silent Data Corruption.** STAR does not fail on a corrupted genome index — it may produce subtly wrong alignments. The checksum verification before each alignment job is critical. Similarly, `fasterq-dump` does not always detect truncated SRA files. Adding a post-conversion read count validation (comparing expected read count from SRA metadata with actual FASTQ line count / 4) provides defense-in-depth.

### 11.3 Authentication and Authorization

| Concern | Risk Level | Mitigation |
|---|---|---|
| **IAM over-provisioning** | **High** | Apply least-privilege IAM policies per stage. Stage 1 containers need: S3 PutObject to `fastq/`, DynamoDB UpdateItem. Stage 2 containers need: S3 GetObject from `fastq/` and `index/`, S3 PutObject to `counts/` and `logs/`, DynamoDB UpdateItem. Stage 3 containers need: S3 GetObject from `counts/`, S3 PutObject to `atlas/`, DynamoDB read. No stage should have `s3:*` or `*` permissions. |
| **Batch job role assumption** | Medium | Use separate IAM execution roles for each stage's Batch job definition. Use IAM role session tags to enable CloudTrail attribution. |
| **AWS credential exposure in containers** | **High** | Never bake AWS credentials into Docker images. Use Batch execution roles (instance profiles / ECS task roles) exclusively. Disable IMDS v1; enforce IMDSv2 with hop limit = 1 to prevent SSRF-based credential theft. |
| **NCBI API key** | Medium | If using an NCBI API key (for higher rate limits), store it in AWS Secrets Manager, not in environment variables or Docker images. Reference it via Batch job secrets injection. |
| **S3 cross-account access** | Medium | NCBI SRA on AWS is accessed via public S3 (or NCBI's `sra-pub-run-odp` bucket). Ensure the pipeline's S3 requests to NCBI use the correct public endpoint and do not inadvertently send authenticated requests that could fail or leak credentials. |

**⚠ FLAG: Credential Scope.** If the pipeline uses a single IAM role with broad permissions across all stages, a compromised Stage 1 container (e.g., through a supply-chain attack on `sra-toolkit`) could access or modify final atlas outputs. **Recommendation:** Strict role separation per stage, with no cross-stage write access.

**Recommended IAM Policy Example (Stage 2):**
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
        "arn:aws:s3:::atlas-pipeline/counts/*",
        "arn:aws:s3:::atlas-pipeline/logs/*"
      ]
    },
    {
      "Effect": "Allow",
      "Action": ["dynamodb:UpdateItem"],
      "Resource": "arn:aws:dynamodb:us-east-1:ACCOUNT:table/atlas-sample-tracker"
    }
  ]
}
```

### 11.4 Accountability and Auditability

| Concern | Risk Level | Mitigation |
|---|---|---|
| **CloudTrail logging** | **High** | Enable CloudTrail for all S3 data events on the `atlas-pipeline` bucket. This logs every GET/PUT/DELETE with the IAM principal, timestamp, and source IP. Essential for reproducing the provenance chain. |
| **Batch job audit trail** | Medium | AWS Batch logs all job submissions, status changes, and failures to CloudWatch Logs. Retain these logs for at least 1 year. |
| **DynamoDB as provenance record** | Medium | The DynamoDB `atlas-sample-tracker` table serves as the primary provenance record. Enable DynamoDB Streams to capture all item changes for a complete audit log. Export to S3 periodically. |
| **Reproducibility** | **High** | Pin all tool versions in Docker images (STAR 2.7.11b, SRA Toolkit 3.1.x, DESeq2 1.40.x). Record the exact image digest in each DynamoDB job record. Store the Ensembl release number and GTF version. Without this, the atlas cannot be reproduced. |
| **Cost attribution** | Low | Use AWS Cost Allocation Tags on all resources (Batch compute environments, S3 bucket, DynamoDB table) with a `project:transcriptomics-atlas` tag. |

### 11.5 Network Security

| Concern | Risk Level | Mitigation |
|---|---|---|
| **Batch workers in public subnet** | **High** | Run all Batch compute in **private subnets** within a VPC. Use VPC Endpoints for S3 (Gateway endpoint, free) and DynamoDB (Gateway endpoint, free). Use Interface VPC endpoints for ECR, CloudWatch Logs, and Secrets Manager. No need for internet access after container images are pulled. |
| **NCBI SRA access** | Medium | `prefetch` connects to NCBI servers over HTTPS. If running in a private subnet, a NAT Gateway is needed for NCBI access. Alternatively, use the SRA data hosted on the `sra-pub-run-odp` S3 bucket (accessible via S3 VPC endpoint, no NAT needed). **Recommendation:** Use the S3-hosted SRA data to avoid NAT Gateway costs and reduce attack surface. |
| **DNS exfiltration** | Low | Use VPC DNS settings with Route 53 Resolver DNS Firewall to block exfiltration via DNS tunneling. Low priority given the data is public. |
| **Security Groups** | Medium | Batch compute instances need no inbound rules (no SSH access). Outbound: restrict to VPC endpoint CIDR ranges + NCBI HTTPS (if not using S3-hosted SRA). |

**⚠ FLAG: NAT Gateway as Cost and Security Risk.** A NAT Gateway in us-east-1 costs $0.045/hr + $0.045/GB processed. Downloading 17 TB through NAT would cost ~$765 in data processing alone, plus ~$32/month for the gateway. Using the `sra-pub-run-odp` S3 bucket instead eliminates this cost entirely and removes the need for outbound internet access, significantly reducing the network attack surface.

### 11.6 Supply-Chain and Container Security

| Concern | Risk Level | Mitigation |
|---|---|---|
| **Base image vulnerabilities** | Medium | Use minimal base images (Ubuntu 22.04 LTS, `rocker/r-ver`). Scan with ECR image scanning (Amazon Inspector) before deployment. Rebuild monthly to incorporate OS patches. |
| **Tool binary integrity** | Medium | Download STAR, SRA Toolkit from official sources with GPG/checksum verification in Dockerfile. Pin exact versions. |
| **R package supply chain** | Medium | Pin R package versions in the Dockerfile using `renv` lockfile or explicit `install.packages(version=)`. Bioconductor packages (DESeq2) should be pinned to a specific Bioconductor release. |
| **Dockerfile secrets** | Low | Never embed credentials in Dockerfiles. Use multi-stage builds to minimize image size and attack surface. |

### 11.7 Data Protection Compliance

| Concern | Status |
|---|---|
| **HIPAA** | Not applicable — SRA data used is public/open-access. No PHI involved. However, if the pipeline is ever extended to process controlled-access dbGaP data, HIPAA BAA and compliance controls would be required. |
| **GDPR** | Potentially relevant — some SRA samples may originate from European donors. Public SRA data is considered sufficiently de-identified, but the atlas should not attempt to re-identify donors. |
| **NIH Data Sharing Policy** | If this research is NIH-funded, the atlas outputs may need to be deposited in a public repository (GEO, etc.) per the 2023 Data Management and Sharing Policy. |
| **Encryption at rest** | Enable SSE-S3 (default) or SSE-KMS on all S3 buckets. Enable EBS encryption by default in the account. |
| **Encryption in transit** | All S3 and AWS API communication uses TLS 1.2+. SRA Toolkit uses HTTPS by default. Enforce `aws:SecureTransport` condition in S3 bucket policy. |

---

## 12. Operational Runbook

### 12.1 Pipeline Initialization

1. Create VPC with private subnets, S3/DynamoDB gateway endpoints, and interface endpoints for ECR/CloudWatch.
2. Build and push three Docker images to ECR.
3. Create DynamoDB table with provisioned capacity or on-demand mode.
4. Create S3 bucket with versioning, encryption, lifecycle rules, and Block Public Access.
5. Create IAM roles (one per stage) with least-privilege policies.
6. Create AWS Batch compute environments (Spot, multi-instance-type), job queues, and job definitions.
7. Deploy Step Functions state machine.
8. Run Stage 0 (STAR index generation).
9. Upload the sample manifest to S3.

### 12.2 Monitoring Dashboard

CloudWatch dashboard with:
- Batch job success/failure counts per stage (line chart, 5-min granularity)
- Average and P99 job duration per stage
- DynamoDB sample status breakdown (pie chart: PENDING/RUNNING/SUCCESS/FAILED)
- S3 bucket size over time
- Spot instance interruption rate
- Estimated cost accumulator (via Cost Explorer API)

### 12.3 Emergency Procedures

- **Pipeline pause:** Disable the Batch job queue (jobs in progress complete; no new jobs start).
- **Pipeline cancel:** Terminate all running Batch jobs and disable the queue.
- **Cost runaway:** Set an AWS Budget alarm at $5,000 with automatic SNS notification to the team. At $7,500, trigger a Lambda that disables the Batch job queue.

---

## 13. Summary of Security Recommendations (Priority Order)

1. **[CRITICAL] Validate manifest for open-access only** — Reject dbGaP controlled-access accessions to avoid NIH compliance violations.
2. **[CRITICAL] Separate IAM roles per pipeline stage** — Prevent lateral movement from a compromised container.
3. **[CRITICAL] Enforce IMDSv2** — Prevent SSRF-based credential theft from container workloads.
4. **[HIGH] Verify STAR index integrity** — SHA-256 checksum validation before every alignment to prevent silent data corruption.
5. **[HIGH] S3 Block Public Access** — Account-level setting to prevent accidental bucket exposure.
6. **[HIGH] Private subnets + VPC endpoints** — No public internet exposure for compute nodes.
7. **[HIGH] Pin and sign container images** — Prevent supply-chain attacks via ECR image scanning and digest pinning.
8. **[HIGH] Enable CloudTrail S3 data events** — Full auditability of all data access.
9. **[MEDIUM] Use S3-hosted SRA data** — Eliminate NAT Gateway cost and attack surface.
10. **[MEDIUM] S3 bucket policy enforcing TLS** — Deny unencrypted transport.
11. **[MEDIUM] DynamoDB point-in-time recovery** — Protect provenance records from accidental deletion.
12. **[LOW] Reproducibility pinning** — Lock all tool versions, Ensembl release, GTF version for scientific reproducibility.
