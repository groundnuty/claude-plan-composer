# Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas — Implementation Plan with Security Analysis

---

## 1. Architecture Overview

The pipeline migrates a SLURM-based HPC workflow to AWS, processing ~7,250 RNA-seq samples from NCBI SRA across 20 human tissue types into normalized gene expression matrices. The architecture uses **AWS Batch** for compute orchestration, **S3** for durable storage, **DynamoDB** for job tracking, and **Step Functions** for workflow coordination.

### High-Level Dataflow

```
SRA (us-east-1)
    │  prefetch + fasterq-dump
    ▼
FASTQ files (S3 staging bucket)
    │  STAR alignment (--quantMode GeneCounts)
    ▼
Gene count files (S3 results bucket)
    │  DESeq2 normalization (per tissue)
    ▼
Normalized expression matrices (S3 final bucket)
```

### Target Tissues (20)

adipose tissue, breast cells, endometrium, endothelium, epithelium, fibrocytes, heart muscle, intestine, kidney cells, liver tissues, lymphocytes, lymphoid tissue, nervous cells, neutrophiles, ovarian cells, prostate tissue, retina, smooth muscle, thyroid cells, urinary bladder

---

## 2. Pipeline Orchestration

### 2.1 Orchestration Engine: AWS Step Functions + AWS Batch

**AWS Step Functions** manages the top-level workflow with three phases:

1. **Phase 1 — Download & Convert** (per-sample, massively parallel)
2. **Phase 2 — STAR Alignment** (per-sample, massively parallel, depends on Phase 1 per sample)
3. **Phase 3 — DESeq2 Normalization** (per-tissue, depends on all Phase 2 completions for that tissue)

**AWS Batch** handles compute scheduling, queue management, and instance provisioning.

### 2.2 Job Dependency Model

```
For each sample S_i:
  download_job(S_i) → alignment_job(S_i)

For each tissue T_j:
  all alignment_jobs for T_j → normalization_job(T_j)
```

A **Step Functions Map state** fans out per-sample processing. Each Map iteration runs download then alignment sequentially. A second Map state fans out per-tissue normalization after aggregating completion signals.

### 2.3 Per-Sample Parallelism

- **Concurrency target**: 200–500 samples in parallel (tunable via Batch Compute Environment max vCPUs)
- **Rate limiting**: SRA download concurrency capped at ~100 concurrent downloads to avoid NCBI throttling
- **Batch job queues**: Separate queues for download jobs (I/O-bound) and alignment jobs (CPU/memory-bound)

### 2.4 Job Tracking

A **DynamoDB table** (`pipeline-job-tracker`) records per-sample state:

| Field | Description |
|---|---|
| `sample_id` (PK) | SRR accession |
| `tissue_type` | Target tissue |
| `status` | `PENDING`, `DOWNLOADING`, `DOWNLOADED`, `ALIGNING`, `ALIGNED`, `FAILED`, `FILTERED` |
| `download_time_s` | Download duration |
| `mapping_rate` | STAR uniquely mapped % |
| `error_message` | Failure reason if applicable |
| `s3_counts_key` | S3 path to ReadsPerGene.out.tab |

---

## 3. Resource Management

### 3.1 Compute — AWS Batch Compute Environments

| Stage | Instance Types | vCPUs | Memory | Storage | Rationale |
|---|---|---|---|---|---|
| Download/Convert | `c6i.2xlarge` or `m6i.2xlarge` | 8 | 32 GB | 500 GB gp3 EBS | `fasterq-dump` is I/O-bound; needs scratch space for FASTQ (~10× compressed SRA size) |
| STAR Alignment | `r6i.4xlarge` or `r6i.8xlarge` | 16–32 | 128–256 GB | 200 GB gp3 EBS | STAR genome index requires ~32 GB RAM; alignment uses ~40–60 GB peak with sorting. The original SLURM scripts allocated 180 GB. Using 128 GB is sufficient with `--quantMode GeneCounts` (no BAM sort needed) |
| DESeq2 Normalization | `r6i.2xlarge` | 8 | 64 GB | 50 GB gp3 EBS | R/DESeq2 on ~200 samples, moderate memory |

**Spot Instances**: Use Spot for download and alignment jobs (70–80% cost savings). Alignment jobs are idempotent and can be retried on interruption. Use a mixed allocation strategy (`SPOT_CAPACITY_OPTIMIZED`) with On-Demand fallback.

### 3.2 Storage Architecture

| Storage | Purpose | Size Estimate | Lifecycle |
|---|---|---|---|
| S3 `atlas-sra-raw/` | Downloaded .sra files | ~17 TB | Delete after FASTQ conversion confirmed |
| S3 `atlas-fastq/` | Converted FASTQ files | ~50 TB (uncompressed) or ~17 TB (gzipped) | Delete after alignment confirmed |
| S3 `atlas-counts/` | STAR ReadsPerGene.out.tab files | ~500 MB total | Retained |
| S3 `atlas-results/` | DESeq2 normalized matrices | ~100 MB total | Retained permanently |
| S3 `atlas-logs/` | All processing logs | ~5 GB | Retained for audit |
| S3 `atlas-reference/` | STAR genome index, FASTA, GTF | ~30 GB | Retained |
| EBS (per worker) | Local scratch for active processing | 200–500 GB gp3 | Ephemeral, released with instance |

**S3 Lifecycle Policies**: Automatically transition intermediate buckets to deletion after 30 days (safety margin). Use S3 Intelligent-Tiering for results bucket.

### 3.3 STAR Genome Index: ~27 GB

Built once, stored in S3, distributed to alignment workers via:

1. **Primary approach**: Pre-bake the index into a custom AMI for the alignment Compute Environment. The index is stored on an EBS snapshot that is attached at launch. This avoids a ~15-minute download per worker.
2. **Alternative**: Use **Amazon FSx for Lustre** linked to the S3 reference bucket, mounted on all alignment workers. This gives shared POSIX access with lazy loading.
3. **Fallback**: Download from S3 to local EBS at job start (acceptable if workers process many samples sequentially).

**Recommendation**: AMI-baked EBS snapshot approach for simplicity and speed.

---

## 4. Container Definitions

### 4.1 Docker Images (stored in Amazon ECR)

**Image 1: `sra-tools`**
```dockerfile
FROM ubuntu:22.04
RUN apt-get update && apt-get install -y wget pigz
RUN wget -q https://ftp-trace.ncbi.nlm.nih.gov/sra/sdk/3.0.7/sratoolkit.3.0.7-ubuntu64.tar.gz \
    && tar xzf sratoolkit.3.0.7-ubuntu64.tar.gz \
    && mv sratoolkit.3.0.7-ubuntu64/bin/* /usr/local/bin/
COPY download_and_convert.sh /opt/
ENTRYPOINT ["/opt/download_and_convert.sh"]
```

**Image 2: `star-aligner`**
```dockerfile
FROM ubuntu:22.04
RUN apt-get update && apt-get install -y wget build-essential
RUN wget -q https://github.com/alexdobin/STAR/archive/2.7.11b.tar.gz \
    && tar xzf 2.7.11b.tar.gz \
    && cd STAR-2.7.11b/source && make STAR \
    && mv STAR /usr/local/bin/
COPY align.sh /opt/
ENTRYPOINT ["/opt/align.sh"]
```

**Image 3: `deseq2-norm`**
```dockerfile
FROM rocker/r-ver:4.3.2
RUN R -e 'BiocManager::install(c("DESeq2", "tximport"))'
RUN R -e 'install.packages(c("readr", "dplyr"))'
COPY normalize.R /opt/
ENTRYPOINT ["Rscript", "/opt/normalize.R"]
```

---

## 5. Detailed Stage Implementations

### 5.1 Stage 1: Download and Convert

**Script logic** (`download_and_convert.sh`):
```bash
#!/bin/bash
set -euo pipefail
SAMPLE_ID=$1
SCRATCH=/scratch/${SAMPLE_ID}
mkdir -p ${SCRATCH}

# Download SRA file
prefetch ${SAMPLE_ID} --output-directory ${SCRATCH} --max-size 35G

# Convert to FASTQ (paired-end)
fasterq-dump ${SCRATCH}/${SAMPLE_ID}/${SAMPLE_ID}.sra \
  --outdir ${SCRATCH} \
  --split-files \
  --threads 8 \
  --temp ${SCRATCH}/tmp

# Compress FASTQs
pigz -p 8 ${SCRATCH}/${SAMPLE_ID}_1.fastq
pigz -p 8 ${SCRATCH}/${SAMPLE_ID}_2.fastq

# Upload to S3
aws s3 cp ${SCRATCH}/${SAMPLE_ID}_1.fastq.gz s3://atlas-fastq/${SAMPLE_ID}/
aws s3 cp ${SCRATCH}/${SAMPLE_ID}_2.fastq.gz s3://atlas-fastq/${SAMPLE_ID}/

# Cleanup
rm -rf ${SCRATCH}
```

**Key differences from original SLURM script**: The original used `fastq-dump --split-files` (single-threaded). This plan uses `fasterq-dump` (multi-threaded) with `pigz` compression for significantly faster processing.

### 5.2 Stage 2: STAR Alignment

**Script logic** (`align.sh`):
```bash
#!/bin/bash
set -euo pipefail
SAMPLE_ID=$1
SCRATCH=/scratch/${SAMPLE_ID}
INDEX=/reference/star_index  # Pre-loaded via AMI or FSx mount
mkdir -p ${SCRATCH}

# Download FASTQ from S3
aws s3 cp s3://atlas-fastq/${SAMPLE_ID}/${SAMPLE_ID}_1.fastq.gz ${SCRATCH}/
aws s3 cp s3://atlas-fastq/${SAMPLE_ID}/${SAMPLE_ID}_2.fastq.gz ${SCRATCH}/

# Run STAR alignment with gene counting
STAR \
  --runThreadN 16 \
  --genomeDir ${INDEX} \
  --readFilesIn ${SCRATCH}/${SAMPLE_ID}_1.fastq.gz ${SCRATCH}/${SAMPLE_ID}_2.fastq.gz \
  --readFilesCommand zcat \
  --outSAMtype None \
  --quantMode GeneCounts \
  --outFileNamePrefix ${SCRATCH}/STAR_${SAMPLE_ID}_

# Extract mapping rate from Log.final.out
MAPPING_RATE=$(grep "Uniquely mapped reads %" ${SCRATCH}/STAR_${SAMPLE_ID}_Log.final.out | awk '{print $NF}' | tr -d '%')

# Upload results
aws s3 cp ${SCRATCH}/STAR_${SAMPLE_ID}_ReadsPerGene.out.tab s3://atlas-counts/${SAMPLE_ID}/
aws s3 cp ${SCRATCH}/STAR_${SAMPLE_ID}_Log.final.out s3://atlas-logs/${SAMPLE_ID}/

# Report mapping rate (written to DynamoDB by wrapper)
echo "MAPPING_RATE=${MAPPING_RATE}"

# Cleanup
rm -rf ${SCRATCH}
```

**Key design decisions**:
- `--outSAMtype None`: No BAM output needed since we only want gene counts. This drastically reduces memory (from ~180 GB in original scripts to ~40 GB) and eliminates disk I/O for BAM writing.
- `--quantMode GeneCounts`: Produces `ReadsPerGene.out.tab` directly, replacing the need for a separate counting tool.
- `--readFilesCommand zcat`: Reads compressed FASTQ directly, avoiding decompression to disk.

### 5.3 Stage 3: DESeq2 Normalization

**Script logic** (`normalize.R`):
```r
library(DESeq2)
library(readr)

args <- commandArgs(trailingOnly = TRUE)
tissue <- args[1]
counts_dir <- args[2]  # Local directory with downloaded count files
output_file <- args[3]

# Read all count files for this tissue
count_files <- list.files(counts_dir, pattern = "ReadsPerGene.out.tab",
                          full.names = TRUE, recursive = TRUE)

# Parse STAR gene count files (column 2 = unstranded counts)
read_star_counts <- function(f) {
  df <- read.table(f, header = FALSE, sep = "\t", skip = 4)
  setNames(df$V2, df$V1)
}

count_list <- lapply(count_files, read_star_counts)
count_matrix <- do.call(cbind, count_list)
colnames(count_matrix) <- gsub(".*/(SRR[0-9]+)/.*", "\\1", count_files)

# Create minimal colData
col_data <- data.frame(
  sample = colnames(count_matrix),
  tissue = rep(tissue, ncol(count_matrix)),
  row.names = colnames(count_matrix)
)

# DESeq2 size factor normalization
dds <- DESeqDataSetFromMatrix(countData = count_matrix,
                               colData = col_data,
                               design = ~ 1)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

# Export
write.table(normalized_counts, file = output_file, sep = "\t",
            quote = FALSE, col.names = NA)
```

**Key difference from original**: The original script used Salmon/tximport. This plan uses STAR `ReadsPerGene.out.tab` directly with `DESeqDataSetFromMatrix`, simplifying the pipeline.

---

## 6. STAR Genome Index Build

A one-time preparatory step before the main pipeline runs:

```bash
STAR \
  --runThreadN 16 \
  --runMode genomeGenerate \
  --genomeDir /reference/star_index \
  --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
  --sjdbGTFfile Homo_sapiens.GRCh38.109.gtf \
  --sjdbOverhang 100 \
  --limitGenomeGenerateRAM 170000000000
```

- Run on an `r6i.4xlarge` (128 GB RAM, 16 vCPUs); takes ~45 minutes
- Upload the resulting index (~27 GB) to `s3://atlas-reference/star_index/`
- Bake into an AMI EBS snapshot for alignment workers

**Note**: The original `star_index.slurm` script omitted `--sjdbGTFfile` and `--sjdbOverhang`. Adding the GTF annotation at index-build time is critical for splice junction awareness and for `--quantMode GeneCounts` to work correctly.

---

## 7. Error Handling and Resilience

### 7.1 Download Failures

| Failure Mode | Handling |
|---|---|
| Network timeout / NCBI throttling | Automatic retry (AWS Batch `attempts: 3` with exponential backoff) |
| SRA file not found / withdrawn | Mark as `FAILED` in DynamoDB, log reason, continue pipeline |
| Disk space exhaustion | Use 500 GB EBS for download workers; monitor via CloudWatch; alert if >80% |
| Spot interruption | AWS Batch automatically requeues on a new instance |

### 7.2 Alignment Failures

| Failure Mode | Handling |
|---|---|
| STAR out-of-memory | Use `r6i.8xlarge` (256 GB) as fallback in a secondary Compute Environment |
| Corrupted FASTQ | STAR exits non-zero; log error, mark as `FAILED` |
| Abnormally long runtime (>2 hrs) | Batch job timeout terminates the job; mark for investigation |
| Non-human sample (low mapping rate) | Post-alignment filter (see §8) |

### 7.3 Retry Strategy

```
AWS Batch Job Definition:
  retryStrategy:
    attempts: 3
    evaluateOnExit:
      - onStatusReason: "Host EC2*"   # Spot reclaim
        action: RETRY
      - onExitCode: "137"             # OOM kill
        action: RETRY                 # Will land on larger instance if mixed CE
      - onExitCode: "*"
        action: EXIT                  # Don't retry unknown failures infinitely
```

---

## 8. Quality Filtering

### 8.1 Pre-Alignment Filters (metadata-based)

Applied during sample selection (before pipeline execution):
- Only human samples (`organism: Homo sapiens`)
- Only Illumina platform
- Only paired-end layout
- Compressed file size: 200 MB–30 GB (excludes trivially small or suspiciously large files)
- Sample 400 per tissue type to allow for ~50% dropout

### 8.2 Post-Alignment Filters

Applied after STAR alignment, reading `Log.final.out`:

| Metric | Threshold | Action |
|---|---|---|
| Uniquely mapped reads % | < 60% | Discard (likely non-human, contaminated, or degraded) |
| % of reads mapped to multiple loci | > 30% | Flag for review |
| Number of input reads | < 1,000,000 | Discard (insufficient depth) |
| % reads unmapped: too short | > 40% | Discard (adapter contamination or degradation) |

### 8.3 Filtering Implementation

A post-alignment Lambda function (or lightweight Batch job) scans STAR logs in S3, parses metrics, updates DynamoDB, and produces per-tissue lists of passing samples for DESeq2. Target: 100–200 passing samples per tissue.

---

## 9. Data Flow and Storage Lifecycle

```
Time ─────────────────────────────────────────────────────►

SRA download ──► .sra on EBS ──► delete after fasterq-dump
                      │
              fasterq-dump + pigz
                      │
                      ▼
              .fastq.gz on EBS ──► upload to S3 ──► delete local
                                        │
                                   STAR worker downloads from S3
                                        │
                                        ▼
                              .fastq.gz on EBS ──► delete after STAR
                                        │
                                   STAR alignment
                                        │
                                        ▼
                              ReadsPerGene.out.tab ──► upload to S3
                                                           │
                                                     DESeq2 aggregation
                                                           │
                                                           ▼
                                                  Normalized TSV ──► S3 (permanent)
```

### Intermediate Cleanup Schedule

| Data | When to Delete |
|---|---|
| `.sra` files (EBS) | Immediately after FASTQ conversion succeeds |
| `.fastq.gz` files (S3) | After STAR alignment succeeds and count file is confirmed in S3 |
| `.fastq.gz` files (EBS) | Immediately after STAR alignment completes |
| Count files (S3) | Retained (small, ~70 KB each) |

**S3 Lifecycle Rule**: Delete objects in `atlas-fastq/` prefix after 14 days. This provides a safety window for re-running failed alignments without re-downloading.

---

## 10. Cost Estimation

### 10.1 Compute Costs

| Stage | Instance | Spot Price/hr | Time/sample | Samples | Total Hours | Cost |
|---|---|---|---|---|---|---|
| Download/Convert | `c6i.2xlarge` | ~$0.10 | ~30 min | 7,250 | 3,625 hrs | ~$363 |
| STAR Alignment | `r6i.4xlarge` | ~$0.30 | ~20 min | 7,250 | 2,417 hrs | ~$725 |
| DESeq2 Normalization | `r6i.2xlarge` | ~$0.15 | ~15 min | 20 | 5 hrs | ~$1 |
| Index Build | `r6i.4xlarge` | ~$0.30 | 45 min | 1 | 0.75 hrs | ~$0.25 |

**Compute subtotal: ~$1,090** (Spot pricing)

### 10.2 Storage Costs

| Storage | Size | Duration | Monthly Rate | Cost |
|---|---|---|---|---|
| S3 FASTQ (intermediate) | ~17 TB | 1 month | $0.023/GB | ~$391 |
| S3 Counts (permanent) | ~0.5 GB | ongoing | negligible | ~$0 |
| S3 Results (permanent) | ~0.1 GB | ongoing | negligible | ~$0 |
| S3 Reference data | ~30 GB | ongoing | $0.023/GB | ~$0.69/mo |
| EBS (ephemeral, amortized) | 500 GB × ~100 concurrent | included in instance | — | ~$200 |

**Storage subtotal: ~$600** (one-time pipeline run)

### 10.3 Other Costs

| Service | Estimate |
|---|---|
| Data transfer (within us-east-1) | Free (SRA and S3 in same region) |
| Step Functions | ~$0.25 per 1000 transitions | ~$5 |
| DynamoDB | On-demand, ~7,250 writes + reads | ~$1 |
| ECR | Image storage | ~$1 |
| CloudWatch Logs | ~$5 |

### 10.4 Total Estimated Cost

| Category | Cost |
|---|---|
| Compute (Spot) | ~$1,090 |
| Storage | ~$600 |
| Other services | ~$12 |
| **Total** | **~$1,700** |

With On-Demand instances instead of Spot: ~$4,500. Budget buffer recommendation: **$2,500** (includes retries and overhead).

---

## 11. Testing Approach

### 11.1 Unit Test (1 sample, 1 tissue)

- Select 1 small SRA file (~500 MB) from a well-characterized tissue (e.g., liver)
- Run full pipeline end-to-end manually (download → align → normalize with a trivial 1-sample DESeq2 run)
- Validate: FASTQ file count, STAR exit code, ReadsPerGene.out.tab format, mapping rate plausibility
- **Expected duration**: ~30 minutes, ~$0.50

### 11.2 Integration Test (10 samples, 2 tissues)

- Select 5 samples each from 2 tissues
- Run via Step Functions with Batch
- Validate: parallelism works, DynamoDB tracking is correct, S3 data flow is complete, DESeq2 produces 2 output matrices
- Intentionally include 1 known-bad sample (e.g., very small file) to test error handling
- **Expected duration**: ~1 hour, ~$5

### 11.3 Scale Test (100 samples, 5 tissues)

- 20 samples × 5 tissues
- Test Spot interruption recovery (manually terminate instances mid-job)
- Validate: retry behavior, queue backpressure, EBS provisioning, CloudWatch metrics
- Measure actual per-sample timings to refine cost estimates
- **Expected duration**: ~2 hours, ~$25

### 11.4 Full Run Validation

- Before launching all 7,250 samples, run a "dry-run" mode that validates all SRR accessions exist (HEAD requests to SRA) and pre-creates DynamoDB entries
- Launch in batches of 1,000 samples, monitoring error rates before proceeding to next batch
- Dashboard: CloudWatch dashboard showing jobs in progress, completed, failed, filtered

---

## 12. Monitoring and Observability

### 12.1 CloudWatch Dashboard

- **Batch job states**: SUBMITTED, PENDING, RUNNABLE, RUNNING, SUCCEEDED, FAILED
- **Per-stage completion rates**: download %, alignment %, normalization %
- **Error rates**: failures per hour, by failure type
- **Spot interruption frequency**
- **Per-tissue progress**: samples passing QC vs. target (100–200)

### 12.2 Alerts

| Alert | Threshold | Action |
|---|---|---|
| Failure rate > 20% in 1 hour | SNS → email | Investigate; possibly pause pipeline |
| Spot capacity < 50% of requested | SNS → email | Consider switching to On-Demand |
| S3 storage > 40 TB | SNS → email | Check cleanup is running |
| DynamoDB throttling | SNS → email | Increase capacity |

---

## 13. Security Analysis

### 13.1 Confidentiality

| Concern | Assessment | Mitigation |
|---|---|---|
| **Data classification** | All input data is publicly available from NCBI SRA. No patient-identifiable genomic data is generated (gene-level counts, not variant calls). Risk: LOW. | Document data provenance. Confirm no dbGaP-controlled access data is inadvertently included. |
| **S3 bucket exposure** | Misconfigured S3 buckets could expose intermediate or result data. While data is non-sensitive, unauthorized access could enable data poisoning. | Enable S3 Block Public Access on all buckets. Use bucket policies restricting access to the pipeline's IAM roles only. Enable S3 access logging. |
| **STAR index / reference genome** | Publicly available data (Ensembl), no confidentiality concern. | None required beyond standard access controls. |
| **Processing logs** | Logs may contain SRR accession IDs, file paths, and infrastructure details (instance IDs, IP addresses). | Restrict CloudWatch Logs access to the pipeline service role and operators. Do not log AWS credentials or tokens. |
| **Container images in ECR** | Images contain only open-source tools but could be analyzed to identify software versions and potential vulnerabilities. | Set ECR repository policies to restrict pull access. Enable ECR image scanning. |

### 13.2 Integrity

| Concern | Assessment | Mitigation |
|---|---|---|
| **Input data tampering** | SRA data is fetched from NCBI's AWS-hosted archive. Man-in-the-middle attacks are mitigated by HTTPS. However, `prefetch` uses NCBI's own protocol; verify it uses TLS. | Use `prefetch` with `--verify yes` to validate checksums after download. Cross-check file sizes against SRA metadata. |
| **Reference genome integrity** | A tampered genome index would silently corrupt all alignment results. This is a high-impact, low-probability risk. | Download FASTA and GTF from Ensembl over HTTPS. Verify MD5 checksums against Ensembl-published values. Store checksums alongside the index in S3. Document the exact Ensembl release version used. |
| **STAR index integrity** | If the index in S3 or the AMI is corrupted (accidentally or maliciously), all alignments are invalid. | Compute and store SHA-256 of the genome index directory. Verify at alignment job startup. |
| **Container image supply chain** | Base images (`ubuntu:22.04`, `rocker/r-ver`) and tool binaries could be compromised. | Pin image digests (not just tags). Use ECR image scanning for CVEs. Build images in a controlled CI pipeline. Sign images with cosign/Notation if compliance requires it. |
| **Result tampering** | Unauthorized modification of count files or normalized matrices in S3 would corrupt the atlas. | Enable S3 Object Lock (governance mode) on the results bucket. Enable S3 versioning on all buckets. Use S3 Object Integrity (SHA-256 checksums) on upload. |
| **DynamoDB record integrity** | Manipulated job status records could cause samples to be skipped or re-processed incorrectly. | Restrict DynamoDB write access to the pipeline execution role only. Enable DynamoDB Point-in-Time Recovery. |

### 13.3 Authentication and Authorization

| Concern | Assessment | Mitigation |
|---|---|---|
| **IAM over-privilege** | A single IAM role with broad S3 + Batch + DynamoDB access creates blast radius if compromised. | Create separate IAM roles per stage: (1) `atlas-download-role` — S3 PutObject to `atlas-fastq/`, SRA access; (2) `atlas-alignment-role` — S3 GetObject from `atlas-fastq/`, PutObject to `atlas-counts/` and `atlas-logs/`, read-only to `atlas-reference/`; (3) `atlas-normalization-role` — S3 GetObject from `atlas-counts/`, PutObject to `atlas-results/`; (4) `atlas-orchestration-role` — Batch SubmitJob, DynamoDB read/write, Step Functions execution. All roles use least-privilege policies with resource-level ARN constraints. |
| **NCBI/SRA authentication** | Public SRA data requires no authentication. However, `prefetch` may use NCBI API keys for higher rate limits. | If API keys are used, store them in AWS Secrets Manager (not environment variables or container images). Rotate periodically. |
| **Container registry access** | ECR images must be pullable by Batch workers but not by unauthorized principals. | Use ECR resource policies. Ensure Batch execution role has `ecr:GetDownloadUrlForLayer` and `ecr:BatchGetImage` but nothing else. |
| **AWS account access** | Operators managing the pipeline need console/CLI access. | Enforce MFA for all IAM users. Use AWS SSO/Identity Center for human access. Use IAM roles (not long-lived keys) for all programmatic access. |
| **Cross-account / cross-region** | SRA data is in `us-east-1`; pipeline should run in same region. No cross-account access needed. | Deploy all resources in `us-east-1`. Use VPC endpoints for S3, DynamoDB, ECR to avoid public internet traversal. |

### 13.4 Accountability and Auditing

| Concern | Assessment | Mitigation |
|---|---|---|
| **Audit trail for data provenance** | Scientific reproducibility requires knowing exactly which software versions, parameters, and reference data produced each result. | Record in each job's DynamoDB entry: Docker image digest, STAR version, reference genome checksum, GTF checksum, all command-line parameters. Export this metadata alongside final results. |
| **AWS API auditing** | Need to detect unauthorized access to pipeline resources. | Enable AWS CloudTrail for all API calls in the account. Enable S3 server access logging. Set up CloudTrail alerts for IAM policy changes, S3 bucket policy changes, or unusual Batch activity. |
| **Job-level logging** | All stdout/stderr from Batch jobs should be captured. | Configure Batch job definitions to send logs to CloudWatch Logs with a dedicated log group per stage (`/atlas/download`, `/atlas/alignment`, `/atlas/normalization`). Set retention to 90 days. |
| **Change management** | Container image updates or parameter changes must be tracked. | Tag all ECR images with build timestamps and git commit SHAs. Use infrastructure-as-code (CloudFormation/CDK) for all AWS resource definitions. All changes go through version-controlled PR review. |

### 13.5 Network Security

| Concern | Assessment | Mitigation |
|---|---|---|
| **Data in transit** | FASTQ data moves between S3 and EC2 within the same region. | Enforce `aws:SecureTransport` condition on all S3 bucket policies (HTTPS only). Use VPC endpoints for S3 to keep traffic on the AWS backbone. |
| **Outbound internet access** | Download workers need internet access to reach NCBI SRA. Alignment and normalization workers do not. | Place alignment and normalization workers in private subnets with no internet gateway. Use VPC endpoints for S3, DynamoDB, ECR, and CloudWatch. Only download workers get NAT gateway access. |
| **Inbound access** | No inbound access to workers is needed. | No public IPs on Batch instances. Security groups: allow outbound HTTPS (443) only; no inbound rules. |

### 13.6 Data Protection and Compliance

| Concern | Assessment | Mitigation |
|---|---|---|
| **GDPR / human data** | SRA data is publicly deposited with consent. Gene-level expression counts are not personally identifiable. However, raw FASTQ reads could theoretically enable re-identification if linked to specific individuals. | Delete raw FASTQ intermediates as soon as alignment is confirmed (see §9). Do not retain BAM files. Document that only aggregate gene counts are stored long-term. |
| **Data residency** | All processing stays within `us-east-1`. | Enforce via S3 bucket policy conditions and AWS Organizations SCPs restricting resource creation to `us-east-1`. |
| **Encryption at rest** | S3 and EBS should encrypt data at rest. | Enable S3 default encryption (SSE-S3 or SSE-KMS). Enable EBS encryption by default in the account. Use AWS-managed KMS keys (sufficient for public data; use customer-managed keys if institutional policy requires). |
| **Encryption in transit** | Covered by TLS/HTTPS enforcement above. | See network security section. |

### 13.7 Attack Surface Summary

| Attack Surface | Severity | Likelihood | Key Mitigation |
|---|---|---|---|
| S3 bucket misconfiguration (public access) | HIGH | MEDIUM | S3 Block Public Access + bucket policies |
| Container supply chain compromise | HIGH | LOW | Pin image digests, ECR scanning, controlled build pipeline |
| Reference genome/index tampering | HIGH | LOW | Checksum verification at build and runtime |
| IAM credential theft (over-privileged role) | HIGH | LOW | Least-privilege per-stage roles, no long-lived keys |
| DynamoDB record manipulation | MEDIUM | LOW | Restricted write access, PITR enabled |
| SRA download interception | LOW | LOW | HTTPS + checksum verification |
| Log data leakage | LOW | LOW | Restrict CloudWatch access, avoid logging credentials |

---

## 14. Implementation Timeline

| Week | Milestone |
|---|---|
| 1 | Build Docker images, create STAR genome index, set up S3 buckets and IAM roles |
| 2 | Implement Batch job definitions, test download + alignment on 1 sample |
| 2 | Implement Step Functions workflow, DynamoDB tracking |
| 3 | Integration test (10 samples, 2 tissues), implement quality filtering logic |
| 3 | Scale test (100 samples, 5 tissues), tune Spot strategy and concurrency |
| 4 | Full production run (~7,250 samples), monitoring, incremental batch launches |
| 5 | QC review, re-run failures, DESeq2 normalization for all 20 tissues |
| 5 | Final validation, documentation, results export |

---

## 15. Reproducibility and Documentation

To ensure the atlas is scientifically reproducible:

1. **Version lock all software**: STAR 2.7.11b, SRA Toolkit 3.0.7, DESeq2 (Bioconductor 3.18), R 4.3.2
2. **Record exact reference data**: Ensembl release number, FASTA MD5, GTF MD5
3. **Archive Docker images**: Push final images with immutable tags to ECR; export as `.tar.gz` to S3
4. **Export full metadata**: For each sample in the final atlas, record: SRR accession, tissue type, mapping rate, number of input reads, number of uniquely mapped reads, size factor from DESeq2
5. **Infrastructure as Code**: All AWS resources defined in CloudFormation or CDK templates, version-controlled in Git
