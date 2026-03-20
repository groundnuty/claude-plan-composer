# Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas

---

## 1. Architecture Overview

The pipeline migrates a SLURM-based HPC workflow to AWS, processing ~7,250 SRA samples across 20 human tissue types through three stages: (1) SRA download/conversion, (2) STAR alignment with gene counting, and (3) DESeq2 normalization. AWS Batch orchestrates per-sample parallelism, with S3 as the central data store and containerized tools for reproducibility.

### High-Level Data Flow

```
NCBI SRA (us-east-1)
       │
       ▼
┌──────────────────┐     ┌──────────────────┐     ┌──────────────────┐
│  Stage 1: SRA    │     │  Stage 2: STAR   │     │  Stage 3: DESeq2 │
│  Download +      │────▶│  Alignment +     │────▶│  Normalization   │
│  FASTQ Convert   │     │  Gene Counting   │     │  (per tissue)    │
│  (AWS Batch)     │     │  (AWS Batch)     │     │  (AWS Batch)     │
└──────────────────┘     └──────────────────┘     └──────────────────┘
       │                        │                        │
       ▼                        ▼                        ▼
   S3: fastq/              S3: counts/              S3: atlas/
```

### AWS Services Used

| Service | Role |
|---|---|
| **AWS Batch** | Job scheduling, per-sample parallelism, dependency management |
| **Amazon S3** | Central storage for all inputs, intermediates, and outputs |
| **Amazon ECR** | Container registry for pipeline Docker images |
| **Amazon EC2** (via Batch) | Compute: memory-optimized (r6i) for STAR, general-purpose (m6i) for SRA download |
| **AWS Step Functions** | Top-level orchestration of the three stages per tissue |
| **Amazon DynamoDB** | Job tracking, sample metadata, QC status |
| **Amazon CloudWatch** | Logging, metrics, alarms |
| **AWS IAM** | Access control for all services |
| **AWS KMS** | Encryption key management for S3 and DynamoDB |

---

## 2. Pipeline Orchestration

### 2.1 Job Scheduling with AWS Batch

**Three Job Definitions**, each backed by a Docker container in ECR:

1. **sra-download** — runs `prefetch` + `fasterq-dump`, uploads FASTQs to S3
2. **star-align** — downloads FASTQs and STAR index from S3, runs STAR alignment, uploads gene counts to S3
3. **deseq2-normalize** — downloads all gene count files for a tissue, runs DESeq2, uploads normalized matrices

**Three Compute Environments:**

| Environment | Instance Types | vCPUs | Memory | Use |
|---|---|---|---|---|
| `ce-download` | m6i.xlarge, m6i.2xlarge | 4–8 | 16–32 GB | SRA download + FASTQ conversion |
| `ce-star` | r6i.4xlarge | 16 | 128 GB | STAR alignment (genome index requires ~32 GB RAM; 128 GB provides headroom) |
| `ce-deseq2` | m6i.xlarge | 4 | 16 GB | DESeq2 normalization |

All compute environments use Spot instances with on-demand fallback (mixed allocation strategy) to reduce costs by ~60–70%.

### 2.2 Dependency Management

AWS Batch native job dependencies enforce stage ordering:

```
For each sample s in tissue t:
  job1[s] = submit sra-download(s)
  job2[s] = submit star-align(s), dependsOn=job1[s]

For each tissue t:
  job3[t] = submit deseq2-normalize(t), dependsOn=[job2[s] for all s in t]
```

### 2.3 Step Functions Workflow

A top-level Step Functions state machine per tissue type:

1. **Query SRA metadata** — Retrieve sample accession list for the tissue (up to 400 samples)
2. **Submit Batch array job** — Stage 1 (SRA download) as an array job (one child per sample)
3. **Wait for completion** — Poll Batch job status
4. **Submit Batch array job** — Stage 2 (STAR alignment) as an array job with per-element dependency on the corresponding Stage 1 child
5. **Quality gate** — Lambda function checks mapping rates from STAR logs in S3, marks samples pass/fail in DynamoDB, verifies ≥100 samples pass QC per tissue
6. **Submit single job** — Stage 3 (DESeq2) on passing samples only
7. **Finalize** — Record completion status, trigger cleanup of intermediates

A parent Step Functions workflow dispatches all 20 tissue workflows in parallel with a concurrency limit (e.g., 5 tissues at a time) to control Spot instance pressure.

### 2.4 Sample Tracking

A **DynamoDB table** (`atlas-sample-tracking`) tracks each sample:

| Key | Attributes |
|---|---|
| `sample_id` (PK) | `tissue`, `stage`, `status`, `mapping_rate`, `star_log_s3`, `error_message`, `attempt_count`, `last_updated` |

Status values: `PENDING → DOWNLOADING → DOWNLOADED → ALIGNING → ALIGNED → QC_PASS/QC_FAIL → NORMALIZED`

---

## 3. Resource Management

### 3.1 Compute Sizing

**Stage 1 — SRA Download + FASTQ Conversion:**
- `prefetch` downloads SRA files (200 MB – 30 GB each); `fasterq-dump` converts to FASTQ
- Per the original SLURM script: 12 cores, 80 GB memory (over-provisioned)
- AWS sizing: **m6i.xlarge** (4 vCPU, 16 GB RAM) with 500 GB gp3 EBS for scratch
- `fasterq-dump` uses `--threads 4 --split-files` to match vCPU count
- Estimated time: 10–60 min per sample depending on file size

**Stage 2 — STAR Alignment:**
- Original SLURM: 12 cores, 180 GB memory, 1-hour time limit
- STAR genome index for GRCh38 toplevel: ~31 GB in RAM
- AWS sizing: **r6i.4xlarge** (16 vCPU, 128 GB RAM)
  - 128 GB provides ~32 GB for index + ~96 GB for STAR working memory and OS
  - STAR invocation: `STAR --runThreadN 12 --genomeDir /mnt/index --readFilesIn R1.fastq R2.fastq --quantMode GeneCounts --outSAMtype BAM SortedByCoordinate --outFileNamePrefix STAR_{sample_id}`
- Estimated time: 15–45 min per sample

**Stage 3 — DESeq2 Normalization:**
- One job per tissue, processing 100–200 gene count files
- AWS sizing: **m6i.xlarge** (4 vCPU, 16 GB RAM)
- Estimated time: 5–15 min per tissue

### 3.2 Storage Provisioning

| Storage | Type | Size | Lifecycle |
|---|---|---|---|
| SRA files (downloaded) | S3 Standard | ~17 TB | Delete after FASTQ conversion (within hours) |
| FASTQ files | S3 Standard | ~50 TB (uncompressed) | Delete after alignment (within hours) |
| STAR genome index | S3 Standard | ~27 GB (compressed) | Persistent (reusable) |
| STAR output (BAM + counts) | S3 Standard | ~30 TB BAM, ~50 MB counts | BAM deleted after QC; counts persistent |
| Normalized matrices | S3 Standard | ~100 MB total | Persistent (final output) |
| Processing logs | S3 Standard-IA | ~5 GB | Persistent (audit trail) |

**S3 Lifecycle Policies:**
- `s3://atlas-pipeline/fastq/` — Expire objects after 7 days
- `s3://atlas-pipeline/sra-cache/` — Expire after 3 days
- `s3://atlas-pipeline/star-bam/` — Expire after 14 days
- `s3://atlas-pipeline/counts/` and `s3://atlas-pipeline/atlas/` — No expiration

**EBS Volumes for Batch Workers:**
- Stage 1: 500 GB gp3 per worker (scratch for SRA → FASTQ conversion; largest files expand to ~100 GB FASTQ)
- Stage 2: 300 GB gp3 per worker (index + FASTQ input + BAM output)
- Use Batch Launch Templates to attach appropriately sized EBS volumes

### 3.3 STAR Genome Index Distribution

The STAR genome index (~27 GB compressed, ~31 GB on disk) is critical for Stage 2. Options considered:

**Chosen approach: Pre-built AMI with index baked in**

1. Build the STAR genome index once on an r6i.4xlarge instance:
   ```bash
   STAR --runMode genomeGenerate --runThreadN 16 \
     --genomeDir /mnt/star_index \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.110.gtf \
     --limitGenomeGenerateRAM 120000000000
   ```
2. Store the index on a dedicated EBS snapshot
3. Configure the Batch compute environment launch template to attach this snapshot as a secondary volume mounted at `/mnt/star_index`
4. Also keep a compressed copy in S3 (`s3://atlas-pipeline/reference/star-index/`) as backup

**Rationale:** Avoids downloading 27 GB per worker at startup. EBS snapshots are restored lazily by EC2 (fast attach). All workers in the `ce-star` compute environment automatically get the index volume.

**Alternative considered (rejected):** Amazon FSx for Lustre backed by S3. Better for very high parallelism but adds operational complexity and cost for a batch workload.

---

## 4. Container Definitions

### 4.1 SRA Download Container

```dockerfile
FROM ubuntu:22.04
RUN apt-get update && apt-get install -y wget curl pigz python3
RUN wget -q https://ftp-trace.ncbi.nlm.nih.gov/sra/sdk/3.0.7/sratoolkit.3.0.7-ubuntu64.tar.gz \
    && tar xzf sratoolkit.3.0.7-ubuntu64.tar.gz \
    && mv sratoolkit.3.0.7-ubuntu64/bin/* /usr/local/bin/
RUN pip3 install awscli
COPY scripts/download_and_convert.sh /opt/pipeline/
ENTRYPOINT ["/opt/pipeline/download_and_convert.sh"]
```

**download_and_convert.sh:**
```bash
#!/bin/bash
set -euo pipefail
SAMPLE_ID=$1
SCRATCH=/mnt/scratch
mkdir -p $SCRATCH

# Download SRA file
prefetch --max-size 35G -O $SCRATCH $SAMPLE_ID

# Convert to FASTQ (paired-end)
fasterq-dump --split-files --threads 4 --temp $SCRATCH/tmp \
  -O $SCRATCH/fastq $SCRATCH/$SAMPLE_ID/$SAMPLE_ID.sra

# Upload FASTQs to S3
aws s3 cp $SCRATCH/fastq/${SAMPLE_ID}_1.fastq s3://atlas-pipeline/fastq/${SAMPLE_ID}_1.fastq
aws s3 cp $SCRATCH/fastq/${SAMPLE_ID}_2.fastq s3://atlas-pipeline/fastq/${SAMPLE_ID}_2.fastq

# Cleanup local
rm -rf $SCRATCH/$SAMPLE_ID $SCRATCH/fastq
```

### 4.2 STAR Alignment Container

```dockerfile
FROM ubuntu:22.04
RUN apt-get update && apt-get install -y wget build-essential
RUN wget -q https://github.com/alexdobin/STAR/archive/2.7.11b.tar.gz \
    && tar xzf 2.7.11b.tar.gz \
    && cd STAR-2.7.11b/source && make STAR && mv STAR /usr/local/bin/
RUN pip3 install awscli
COPY scripts/run_star.sh /opt/pipeline/
ENTRYPOINT ["/opt/pipeline/run_star.sh"]
```

**run_star.sh:**
```bash
#!/bin/bash
set -euo pipefail
SAMPLE_ID=$1
SCRATCH=/mnt/scratch
INDEX=/mnt/star_index
mkdir -p $SCRATCH/fastq $SCRATCH/star_out

# Download FASTQs from S3
aws s3 cp s3://atlas-pipeline/fastq/${SAMPLE_ID}_1.fastq $SCRATCH/fastq/
aws s3 cp s3://atlas-pipeline/fastq/${SAMPLE_ID}_2.fastq $SCRATCH/fastq/

# Run STAR alignment with gene counting
STAR --runThreadN 12 \
  --genomeDir $INDEX \
  --readFilesIn $SCRATCH/fastq/${SAMPLE_ID}_1.fastq $SCRATCH/fastq/${SAMPLE_ID}_2.fastq \
  --quantMode GeneCounts \
  --outSAMtype BAM SortedByCoordinate \
  --outFileNamePrefix $SCRATCH/star_out/STAR_${SAMPLE_ID}_ \
  --outBAMsortingThreadN 4

# Extract mapping rate from STAR log
MAPPING_RATE=$(grep "Uniquely mapped reads %" $SCRATCH/star_out/STAR_${SAMPLE_ID}_Log.final.out | awk '{print $NF}' | tr -d '%')

# Upload results to S3
aws s3 cp $SCRATCH/star_out/STAR_${SAMPLE_ID}_ReadsPerGene.out.tab \
  s3://atlas-pipeline/counts/${SAMPLE_ID}_ReadsPerGene.out.tab
aws s3 cp $SCRATCH/star_out/STAR_${SAMPLE_ID}_Log.final.out \
  s3://atlas-pipeline/logs/${SAMPLE_ID}_Log.final.out

# Record mapping rate for QC (written to stdout, captured by CloudWatch)
echo "MAPPING_RATE=${MAPPING_RATE} SAMPLE=${SAMPLE_ID}"

# Cleanup
rm -rf $SCRATCH/fastq $SCRATCH/star_out
```

### 4.3 DESeq2 Normalization Container

```dockerfile
FROM rocker/r-ver:4.3.2
RUN R -e 'install.packages("BiocManager"); BiocManager::install(c("DESeq2","tximport","readr","dplyr"))'
RUN pip3 install awscli
COPY scripts/normalize.R /opt/pipeline/
COPY scripts/run_deseq2.sh /opt/pipeline/
ENTRYPOINT ["/opt/pipeline/run_deseq2.sh"]
```

**normalize.R** (adapted from original):
```r
library(DESeq2)
library(dplyr)

args <- commandArgs(trailingOnly = TRUE)
tissue <- args[1]
counts_dir <- args[2]
output_file <- args[3]
samples_file <- args[4]

# Read sample metadata (accession, tissue, condition)
samples <- read.table(samples_file, header = TRUE, sep = "\t")

# Build count matrix from STAR ReadsPerGene files (column 2 = unstranded counts)
count_files <- file.path(counts_dir, paste0(samples$run, "_ReadsPerGene.out.tab"))
count_list <- lapply(count_files, function(f) {
  d <- read.table(f, header = FALSE, skip = 4, sep = "\t")
  setNames(d$V2, d$V1)
})
count_matrix <- do.call(cbind, count_list)
colnames(count_matrix) <- samples$run

# DESeq2 normalization (size factor estimation only, no DE testing)
dds <- DESeqDataSetFromMatrix(countData = count_matrix,
                               colData = samples,
                               design = ~ 1)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

write.table(normalized_counts,
            file = output_file,
            sep = "\t", quote = FALSE, col.names = NA)
```

---

## 5. Error Handling

### 5.1 Download Failures

| Failure Mode | Handling |
|---|---|
| Network timeout / SRA server error | AWS Batch automatic retry: 3 attempts with exponential backoff (configured in job definition) |
| File not found in SRA | Mark sample as `DOWNLOAD_FAILED` in DynamoDB; skip in downstream stages |
| Insufficient disk space | Monitored via CloudWatch disk metrics on EBS; alert triggers increase in launch template EBS size |
| Corrupted download | `fasterq-dump` will fail on corrupt SRA; caught by `set -euo pipefail`, triggers retry |

### 5.2 Alignment Failures

| Failure Mode | Handling |
|---|---|
| STAR crashes (OOM, segfault) | Batch retries up to 2 times; if persistent, logged and sample marked `ALIGN_FAILED` |
| Low mapping rate (<30% uniquely mapped) | QC Lambda post-alignment marks sample `QC_FAIL`; excluded from normalization |
| Non-human data (despite SRA metadata filters) | Detected via very low mapping rate (<5%); flagged as `SPECIES_MISMATCH` |
| Missing FASTQ in S3 | Pre-check in `run_star.sh` verifies S3 objects exist before starting; fails fast if missing |

### 5.3 Normalization Failures

| Failure Mode | Handling |
|---|---|
| Too few samples pass QC (<100 for a tissue) | Step Functions alerts via SNS; tissue marked for manual review or additional sample sourcing |
| DESeq2 errors (singular matrix, etc.) | Logged; retry after excluding outlier samples identified by PCA in a follow-up manual step |

### 5.4 Global Retry and Dead Letter Policy

- All Batch jobs configured with `attempts: 3` in job definition
- Failed jobs after all retries are logged to a DynamoDB `failed-jobs` table with full error context
- An SNS topic (`atlas-pipeline-alerts`) sends email notifications for:
  - Any tissue with >20% sample failure rate
  - Any Stage 3 failure
  - Spot instance interruptions exceeding threshold

---

## 6. Quality Filtering

### 6.1 QC Criteria

Applied after Stage 2 (STAR alignment) by a Lambda function invoked from Step Functions:

| Metric | Threshold | Source |
|---|---|---|
| Uniquely mapped reads % | ≥ 30% | STAR `Log.final.out` |
| Total mapped reads (unique + multi) | ≥ 50% | STAR `Log.final.out` |
| Number of input reads | ≥ 1,000,000 | STAR `Log.final.out` |
| Mismatch rate per base | ≤ 2% | STAR `Log.final.out` |

### 6.2 QC Workflow

1. Lambda reads `Log.final.out` from S3 for each sample in the tissue
2. Parses metrics and evaluates against thresholds
3. Updates DynamoDB status to `QC_PASS` or `QC_FAIL` with reason
4. Generates QC summary report in S3: `s3://atlas-pipeline/qc/{tissue}_qc_report.tsv`
5. If fewer than 100 samples pass for a tissue, raises alert; workflow pauses for manual intervention

### 6.3 Oversampling Strategy

- Query up to 400 samples per tissue from SRA metadata
- Target: ≥100 high-quality (QC-passing) samples per tissue after filtering
- The 2× oversampling margin accounts for:
  - ~10–15% download failures
  - ~15–25% low mapping rate / non-human data
  - ~5–10% other quality issues

---

## 7. Data Flow and Storage Lifecycle

### 7.1 S3 Bucket Structure

```
s3://atlas-pipeline/
├── reference/
│   ├── star-index/              # STAR genome index (persistent)
│   ├── genome/                  # GRCh38 FASTA + GTF (persistent)
│   └── checksums.sha256         # Integrity verification
├── metadata/
│   ├── sample_lists/            # Per-tissue accession lists
│   └── tissue_manifest.json     # Master manifest
├── sra-cache/                   # Raw SRA files (TTL: 3 days)
├── fastq/                       # Converted FASTQ files (TTL: 7 days)
│   ├── {sample_id}_1.fastq
│   └── {sample_id}_2.fastq
├── counts/                      # STAR gene count files (persistent)
│   └── {sample_id}_ReadsPerGene.out.tab
├── logs/                        # STAR alignment logs (persistent)
│   └── {sample_id}_Log.final.out
├── qc/                          # QC reports per tissue (persistent)
│   └── {tissue}_qc_report.tsv
└── atlas/                       # Final normalized matrices (persistent)
    └── {tissue}_normalized_counts.tsv
```

### 7.2 Intermediate Cleanup

- **Aggressive local cleanup**: Each container deletes local scratch after S3 upload
- **S3 lifecycle rules**: Automated expiration for `sra-cache/` (3 days), `fastq/` (7 days)
- **Post-QC BAM deletion**: BAM files are not uploaded to S3 (only gene counts are needed for the atlas); this saves ~30 TB of S3 storage
- **Manual cleanup trigger**: Step Functions final state can invoke a Lambda to delete intermediates for completed tissues

---

## 8. Cost Estimation

### 8.1 Compute Costs

**Stage 1 — SRA Download (m6i.xlarge Spot @ ~$0.06/hr):**
- 7,250 samples × 0.5 hr avg = 3,625 instance-hours
- Cost: **~$218**

**Stage 2 — STAR Alignment (r6i.4xlarge Spot @ ~$0.30/hr):**
- 7,250 samples × 0.5 hr avg = 3,625 instance-hours
- Cost: **~$1,088**

**Stage 3 — DESeq2 (m6i.xlarge Spot @ ~$0.06/hr):**
- 20 tissues × 0.25 hr = 5 instance-hours
- Cost: **~$0.30**

**STAR Index Build (one-time, r6i.4xlarge On-Demand @ ~$1.01/hr):**
- 1 instance × 2 hr
- Cost: **~$2**

### 8.2 Storage Costs

| Storage | Size | Duration | Cost |
|---|---|---|---|
| S3 — FASTQ intermediates | ~50 TB peak | ~7 days rolling | ~$165 |
| S3 — Gene counts + logs | ~5 GB | Persistent | ~$0.12/mo |
| S3 — Atlas output | ~100 MB | Persistent | negligible |
| S3 — STAR index | ~27 GB | Persistent | ~$0.62/mo |
| EBS snapshots (index) | ~30 GB | Persistent | ~$1.50/mo |

### 8.3 Data Transfer Costs

- SRA data is in us-east-1; pipeline runs in us-east-1 → **$0 transfer** for SRA downloads
- All S3 operations within us-east-1 → **$0 transfer**
- S3 PUT/GET requests: ~50,000 operations → **~$0.25**

### 8.4 Other AWS Costs

| Service | Estimated Cost |
|---|---|
| AWS Step Functions | ~$0.50 (20 executions, ~500 state transitions each) |
| DynamoDB | ~$5/mo (on-demand, ~7,250 items, light read/write) |
| CloudWatch Logs | ~$10 (log ingestion + storage) |
| ECR | ~$1/mo (3 container images) |
| Lambda (QC function) | ~$0.10 |

### 8.5 Total Estimated Cost

| Category | Cost |
|---|---|
| Compute (Spot) | ~$1,310 |
| Storage (S3 + EBS) | ~$170 |
| Other services | ~$17 |
| **Total** | **~$1,500** |

**Note:** On-Demand pricing would approximately triple compute costs to ~$3,900 total. The estimate assumes us-east-1 pricing and typical Spot discounts of 60–70%.

---

## 9. Testing Approach

### 9.1 Unit Testing (Day 1)

- Build and test each Docker container locally with a single known-good sample (e.g., `SRR13696760` from the original scripts)
- Verify: SRA download completes, FASTQ files are valid, STAR alignment produces gene counts, DESeq2 produces normalized output
- Validate STAR parameters match the original pipeline (read file order, quantMode, etc.)

### 9.2 Integration Testing (Days 2–3)

- Deploy infrastructure via CloudFormation/Terraform (all three Batch compute environments, job definitions, S3 bucket, DynamoDB table)
- Run end-to-end for **5 samples from 2 tissues** (10 samples total)
- Validate:
  - Job dependencies execute in correct order
  - S3 data flow is correct (files appear in expected paths)
  - DynamoDB tracking entries are accurate
  - QC Lambda correctly classifies pass/fail samples
  - DESeq2 produces tissue-level normalized matrices
  - CloudWatch logs capture all pipeline events

### 9.3 Scale Testing (Days 4–5)

- Run **50 samples from 5 tissues** (250 samples total)
- Validate:
  - Spot instance provisioning at moderate scale
  - Batch array jobs scale correctly
  - Concurrent downloads don't trigger SRA rate limiting (throttle to ~20 concurrent `prefetch` calls if needed)
  - EBS volume sizing is adequate for the largest files
  - S3 lifecycle rules activate correctly
  - Error handling works (intentionally include known-bad accession IDs)
  - Cost tracking aligns with estimates

### 9.4 Acceptance Criteria Before Full Run

- [ ] All 3 stages complete successfully for test samples
- [ ] Mapping rates for known-good samples match expected ranges (>70% for clean human samples)
- [ ] DESeq2 output matches expected format (gene × sample matrix with normalized counts)
- [ ] No orphaned resources (EBS volumes, running instances) after pipeline completion
- [ ] Cost per sample is within 2× of estimate
- [ ] All CloudWatch alarms fire correctly for simulated failures
- [ ] DynamoDB tracking is consistent with actual job outcomes

### 9.5 Full Execution (Days 6–14)

- Execute all 20 tissues in batches of 5 to manage Spot capacity
- Monitor via CloudWatch dashboard: active jobs, failure rates, Spot interruptions, S3 storage growth
- Daily review of QC reports per tissue

---

## 10. Security, Confidentiality, and Compliance Assessment

### 10.1 Attack Surface Analysis

| Attack Surface | Risk Level | Description |
|---|---|---|
| **NCBI SRA downloads (external data ingestion)** | **Medium** | Pipeline ingests data from an external public repository. While SRA is a trusted source, data is not cryptographically signed. A compromised download or man-in-the-middle attack could inject malicious content. |
| **Container images** | **Medium** | Docker images pull dependencies from public repositories (Ubuntu, CRAN, GitHub). Supply chain attacks on base images or bioinformatics tools could introduce malware. |
| **S3 bucket exposure** | **High** | Misconfigured bucket policies could expose sensitive intermediate data or allow unauthorized writes that corrupt pipeline outputs. |
| **IAM over-permissioning** | **High** | Batch job roles with overly broad permissions could be exploited if a container is compromised. |
| **DynamoDB data integrity** | **Low** | Tracking metadata is operational, not sensitive, but tampering could cause the pipeline to skip QC or process wrong samples. |
| **Secrets in container environment** | **Medium** | AWS credentials passed to containers via Batch job roles; misconfiguration could leak credentials in logs. |

### 10.2 Confidentiality Concerns

- **Data classification**: All SRA data used is publicly available and does not contain protected health information (PHI) under HIPAA, as SRA public data is de-identified. However:
  - ⚠️ **Risk**: Some SRA submissions may inadvertently contain identifiable genomic sequences. While the pipeline processes RNA-seq (transcriptome, not whole genome), RNA-seq reads can still reveal germline variants.
  - **Mitigation**: The pipeline does not retain raw reads (FASTQ) or alignments (BAM) long-term. Only aggregated gene counts are stored persistently. S3 lifecycle rules enforce deletion of intermediates.
  - **Recommendation**: Add a data governance review to confirm that all selected SRA accessions are from consented, de-identified public datasets. Cross-reference with dbGaP to ensure none require controlled access.

- **Pipeline outputs**: Normalized gene expression matrices are aggregated across samples and do not contain individual-level identifiable data. These are low-sensitivity.

### 10.3 Integrity Controls

| Control | Implementation |
|---|---|
| **Input validation** | Verify SRA file checksums after `prefetch` download (SRA Toolkit validates automatically against NCBI checksums) |
| **Reference genome integrity** | Store SHA-256 checksums for `GRCh38.dna.toplevel.fa` and GTF in `s3://atlas-pipeline/reference/checksums.sha256`; validate before index build |
| **Container image integrity** | Use ECR image scanning; pin image digests (not tags) in Batch job definitions; enable ECR image immutability |
| **S3 object integrity** | Enable S3 Object Lock (governance mode) on `atlas/` prefix for final outputs; enable versioning on the entire bucket |
| **Output validation** | DESeq2 script validates row/column counts and checks for NaN/Inf values before writing output |
| **Pipeline reproducibility** | Record STAR version, genome build, GTF version, container image digests, and all tool parameters in a manifest file stored alongside outputs |

### 10.4 Authentication and Authorization

**IAM Roles (least-privilege design):**

| Role | Permissions | Scope |
|---|---|---|
| `atlas-batch-execution-role` | Batch:SubmitJob, Batch:DescribeJobs | Only the pipeline's job queues |
| `atlas-sra-download-task-role` | S3:PutObject on `s3://atlas-pipeline/fastq/*` and `sra-cache/*`; S3:GetObject on `reference/*` | Write to specific prefixes only |
| `atlas-star-task-role` | S3:GetObject on `fastq/*` and `reference/*`; S3:PutObject on `counts/*` and `logs/*` | Read FASTQ, write counts |
| `atlas-deseq2-task-role` | S3:GetObject on `counts/*`; S3:PutObject on `atlas/*` and `qc/*` | Read counts, write atlas |
| `atlas-qc-lambda-role` | S3:GetObject on `logs/*`; DynamoDB read/write on `atlas-sample-tracking` | QC evaluation only |
| `atlas-stepfunctions-role` | Batch:SubmitJob, Lambda:InvokeFunction, DynamoDB read/write | Orchestration only |

**Key restrictions:**
- No role has `s3:*` or `*` resource permissions
- No role has `iam:*` or `sts:AssumeRole` for other roles
- Batch compute environments use instance profiles with no direct S3 access; only task roles grant S3 access
- MFA not applicable (service roles), but human operators managing the pipeline should require MFA for console/CLI access

### 10.5 Accountability and Audit

| Requirement | Implementation |
|---|---|
| **CloudTrail** | Enable CloudTrail for all S3, Batch, IAM, Lambda API calls in the account; log to a separate audit S3 bucket with Object Lock |
| **S3 access logging** | Enable server access logging on `atlas-pipeline` bucket |
| **CloudWatch Logs** | All container stdout/stderr captured via Batch → CloudWatch Logs; retention: 90 days |
| **DynamoDB audit** | DynamoDB Streams enabled on tracking table for change capture |
| **Pipeline provenance** | Each run generates a manifest in `s3://atlas-pipeline/atlas/{tissue}_manifest.json` recording: input sample list, tool versions, container digests, execution timestamps, QC summary |

### 10.6 Encryption

| Layer | Implementation |
|---|---|
| **S3 at rest** | SSE-KMS with a dedicated CMK (`alias/atlas-pipeline-key`); bucket policy denies PutObject without `aws:kms` encryption |
| **EBS at rest** | Default EBS encryption enabled at the account level (uses aws/ebs KMS key) |
| **DynamoDB at rest** | Encryption with AWS-managed key (default) |
| **In transit** | All S3 operations use HTTPS (enforce via bucket policy: `aws:SecureTransport`); SRA Toolkit uses HTTPS for downloads |
| **KMS key policy** | Only `atlas-*` IAM roles have `kms:Decrypt`/`kms:GenerateDataKey` permissions on the CMK |

### 10.7 Network Security

| Control | Implementation |
|---|---|
| **VPC isolation** | Batch compute environments run in a dedicated VPC with private subnets |
| **S3 VPC Endpoint** | Gateway endpoint for S3 in the VPC; route table entries ensure S3 traffic stays within AWS backbone |
| **NAT Gateway** | Required for `prefetch` to reach NCBI SRA (external HTTPS); outbound traffic only |
| **Security Groups** | Batch instances: allow outbound HTTPS (443) only; no inbound rules |
| **NCBI egress restriction** | ⚠️ Consider restricting NAT Gateway egress to NCBI IP ranges (published by NIH) to prevent exfiltration via compromised containers. However, this may be impractical if NCBI uses CDN IPs. Alternative: Use AWS Network Firewall with domain-based filtering to allow only `*.ncbi.nlm.nih.gov` and `*.amazonaws.com`. |

### 10.8 Identified Gaps and Recommendations

| # | Gap | Severity | Recommendation |
|---|---|---|---|
| 1 | **No input data signing/verification beyond SRA internal checksums** | Medium | SRA Toolkit's built-in checksum validation is adequate for integrity but does not protect against a compromised SRA mirror. Accept this risk given that NCBI is the authoritative source and data is accessed via HTTPS. |
| 2 | **Container supply chain risk** | Medium | Use ECR image scanning on push. Pin all package versions in Dockerfiles. Consider using Chainguard or Bioconda-verified base images. Run containers as non-root user. |
| 3 | **No WAF/API protection on pipeline control plane** | Low | Step Functions and Batch APIs are accessed via IAM-authenticated AWS API calls, not public endpoints. Risk is low if IAM policies are correct. |
| 4 | **Batch Spot interruption could leave partial data** | Low | STAR writes outputs atomically at the end. If interrupted mid-write, the file won't exist in S3, and the Batch retry will re-run the entire alignment. No data corruption risk, but verify this behavior in integration testing. |
| 5 | **DynamoDB tracking table lacks row-level access control** | Low | Single-table design accessed by multiple roles. All roles need read/write. Risk: a compromised Stage 1 container could mark Stage 2 as complete. Mitigation: Use IAM conditions to restrict DynamoDB writes to specific `status` transitions per role (e.g., download role can only write `DOWNLOADING`/`DOWNLOADED`). |
| 6 | **CloudWatch logs may contain accession IDs mapped to tissue types** | Low | Accession-to-tissue mapping is public information (available in SRA metadata). No PHI concern, but log retention should still follow organizational data retention policies. |
| 7 | **No SBOM (Software Bill of Materials) for containers** | Medium | Generate SBOMs using Syft or Trivy during container build. Store alongside container images in ECR for audit. |
| 8 | **SRA rate limiting / account blocking** | Medium | High-throughput `prefetch` calls from a single IP may trigger NCBI rate limits. Mitigation: Throttle concurrent downloads (max 20 parallel), use SRA Toolkit's cloud-native access mode (`--location s3.us-east-1`) to access SRA data from the AWS Open Data mirror where available, reducing direct NCBI load. |

---

## 11. Infrastructure as Code

All infrastructure should be defined in Terraform or CloudFormation:

```
infrastructure/
├── main.tf                    # Provider, backend config
├── vpc.tf                     # VPC, subnets, NAT, S3 endpoint
├── s3.tf                      # Bucket, lifecycle rules, encryption
├── ecr.tf                     # Container repositories
├── batch.tf                   # Compute environments, job queues, job definitions
├── dynamodb.tf                # Tracking table
├── iam.tf                     # All roles and policies (least privilege)
├── stepfunctions.tf           # State machines
├── lambda.tf                  # QC Lambda function
├── kms.tf                     # CMK for S3 encryption
├── cloudwatch.tf              # Dashboards, alarms, SNS topics
├── variables.tf               # Configurable parameters
└── outputs.tf                 # Pipeline endpoints, bucket names
```

**Key variables:**
- `max_concurrent_downloads` (default: 20)
- `star_instance_type` (default: "r6i.4xlarge")
- `spot_bid_percentage` (default: 70)
- `qc_min_mapping_rate` (default: 30)
- `qc_min_samples_per_tissue` (default: 100)
- `samples_per_tissue` (default: 400)

---

## 12. Operational Runbook

### 12.1 Monitoring Dashboard

CloudWatch dashboard with panels for:
- Active Batch jobs by stage (download / align / normalize)
- Job success/failure rates (5-min rolling)
- Spot interruption count
- S3 storage usage by prefix
- DynamoDB read/write capacity consumption
- Per-tissue completion progress (samples processed / total)

### 12.2 Common Failure Scenarios

| Scenario | Detection | Response |
|---|---|---|
| Spot capacity unavailable | Batch jobs stuck in RUNNABLE | Switch compute environment to On-Demand; re-evaluate after capacity returns |
| SRA rate limiting | Download jobs failing with HTTP 429 | Reduce `max_concurrent_downloads`; add jitter to submission times |
| STAR OOM kills | Batch job exit code 137 | Verify index size; consider r6i.8xlarge if GRCh38 toplevel index exceeds 32 GB with GTF |
| S3 throttling | 503 SlowDown errors | Add exponential backoff to S3 upload scripts; request S3 prefix partitioning from AWS |
| Tissue under minimum samples | QC Lambda alert | Source additional accessions from SRA; rerun pipeline for additional samples |

---

## 13. Timeline

| Phase | Duration | Activities |
|---|---|---|
| **Setup** | Days 1–2 | IaC deployment, container builds, STAR index generation, ECR push |
| **Unit Test** | Day 3 | Single-sample end-to-end validation |
| **Integration Test** | Days 4–5 | 10-sample, 2-tissue test run |
| **Scale Test** | Days 6–7 | 250-sample, 5-tissue test run |
| **Production Run** | Days 8–14 | Full 7,250-sample, 20-tissue execution (4 batches of 5 tissues) |
| **Validation** | Days 15–16 | Output validation, QC review, cost reconciliation |
| **Cleanup** | Day 17 | Delete intermediates, archive logs, document results |
