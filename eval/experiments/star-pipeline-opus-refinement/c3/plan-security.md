# Plan

## AWS-Based RNA-seq Pipeline for Building a Human Transcriptomics Atlas

### Executive Summary

This plan describes the architecture, implementation, and security posture for migrating the existing SLURM-based STAR RNA-seq pipeline to AWS. The pipeline processes ~7,250 publicly available SRA samples across 20 human tissue types into uniformly normalized gene expression matrices. The design uses AWS Batch for orchestration, S3 for storage, and containerized tools (SRA Toolkit, STAR, DESeq2) running on appropriately sized EC2 instances.

---

## 1. Architecture Overview

```
┌─────────────┐     ┌──────────────┐     ┌──────────────┐     ┌───────────────┐
│  Step 0      │     │  Step 1       │     │  Step 2       │     │  Step 3        │
│  STAR Index  │────▶│  SRA Download │────▶│  STAR Align   │────▶│  DESeq2        │
│  Generation  │     │  & FASTQ Conv │     │  & GeneCounts │     │  Normalization │
│  (one-time)  │     │  (per-sample) │     │  (per-sample) │     │  (per-tissue)  │
└─────────────┘     └──────────────┘     └──────────────┘     └───────────────┘
       │                    │                    │                      │
       ▼                    ▼                    ▼                      ▼
   S3: index/           S3: fastq/           S3: counts/           S3: atlas/
```

### AWS Services Used

| Service | Role |
|---|---|
| **AWS Batch** | Job scheduling, dependency management, auto-scaling compute |
| **Amazon S3** | Persistent storage for index, intermediates, and final outputs |
| **Amazon ECR** | Private container image registry for pipeline tool images |
| **AWS Step Functions** | Top-level orchestration of the multi-stage pipeline per tissue |
| **Amazon CloudWatch** | Logging, metrics, alarms for pipeline monitoring |
| **AWS IAM** | Fine-grained access control for all services |
| **AWS KMS** | Encryption key management for S3 and EBS |
| **VPC** | Network isolation for compute resources |

### Region Selection

Deploy in **us-east-1** to co-locate with the NCBI SRA archive on AWS, minimizing data transfer latency and cost for the download stage. All S3 buckets and compute resources reside in the same region.

---

## 2. Pipeline Orchestration

### 2.1 AWS Batch Job Definitions

Define three job definitions, each backed by a Docker container in ECR:

1. **sra-download** — SRA Toolkit container (`prefetch` + `fasterq-dump`)
2. **star-align** — STAR aligner container
3. **deseq2-normalize** — R + DESeq2 container

### 2.2 AWS Batch Compute Environments

| Environment | Instance Types | vCPUs | Memory | Use |
|---|---|---|---|---|
| `ce-download` | `c5.2xlarge` or `c5.4xlarge` | 8–16 | 16–32 GB | SRA download & FASTQ conversion |
| `ce-star` | `r5.4xlarge` (128 GB) or `r5.8xlarge` (256 GB) | 16–32 | 128–256 GB | STAR alignment (needs ~32 GB for genome index in RAM, plus working memory) |
| `ce-deseq2` | `r5.xlarge` or `r5.2xlarge` | 4–8 | 32–64 GB | DESeq2 normalization (one job per tissue, ~200 samples) |

> **Note on STAR memory**: The original SLURM scripts allocate 180 GB. The GRCh38 STAR genome index requires ~32 GB RAM to load. With working memory for alignment, 64 GB is typically sufficient for bulk RNA-seq. Using `r5.4xlarge` (128 GB) provides a comfortable margin. The original 180 GB allocation was likely conservative or reflected single-cell mode parameters (which are not needed here).

### 2.3 Job Dependencies and Scheduling

Use **AWS Step Functions** as the top-level orchestrator with the following state machine per tissue type:

```
StartState
  → Parallel Map over sample list (up to 400 samples per tissue)
    → DownloadJob (AWS Batch, ce-download)
      → on success → AlignJob (AWS Batch, ce-star)
        → on success → record to DynamoDB tracking table
      → on failure → mark sample as failed, continue
    → on failure → retry 2x, then mark failed, continue
  → Wait for all samples
  → Filter: select samples with mapping rate ≥ 70%
  → NormalizationJob (AWS Batch, ce-deseq2) — one job per tissue
  → Write final output to S3
```

**Per-sample parallelism**: AWS Batch array jobs handle up to 400 samples per tissue. Step Functions' Map state fans out per-sample, with concurrency limited to ~100–200 simultaneous alignment jobs to stay within Batch quota and Spot capacity.

**Concurrency controls**: Set `maxConcurrency` on the Map state to 150. This caps peak Spot instance usage at ~150 `r5.4xlarge` instances, balancing throughput against availability and cost.

### 2.4 Sample Manifest

Maintain a per-tissue manifest file (TSV) in S3 with columns: `tissue`, `srr_accession`, `expected_size_mb`. These manifests are generated ahead of time by querying the SRA metadata using the Entrez API or BigQuery (SRA metadata is available on Google BigQuery and can be exported). Store the manifest at:

```
s3://atlas-pipeline-{account_id}/manifests/{tissue_name}.tsv
```

---

## 3. Container Images and Tool Invocations

### 3.1 SRA Download Container

**Base**: `ubuntu:22.04` + SRA Toolkit 3.1.x

```bash
# Download SRA file
prefetch --max-size 35G ${SRR_ID} -O /scratch/sra/

# Convert to paired-end FASTQ
fasterq-dump --split-files --threads 8 --temp /scratch/tmp \
  /scratch/sra/${SRR_ID}/${SRR_ID}.sra -O /scratch/fastq/

# Compress FASTQ files
pigz -p 8 /scratch/fastq/${SRR_ID}_1.fastq
pigz -p 8 /scratch/fastq/${SRR_ID}_2.fastq

# Upload to S3
aws s3 cp /scratch/fastq/${SRR_ID}_1.fastq.gz s3://atlas-pipeline/fastq/${TISSUE}/${SRR_ID}_1.fastq.gz
aws s3 cp /scratch/fastq/${SRR_ID}_2.fastq.gz s3://atlas-pipeline/fastq/${TISSUE}/${SRR_ID}_2.fastq.gz
```

**Storage**: `fasterq-dump` needs temporary disk space ~6–10× the compressed SRA file size. Provision 500 GB gp3 EBS for the largest files (30 GB compressed → ~300 GB uncompressed FASTQ). For typical files (1–5 GB), 100 GB suffices. Use AWS Batch launch template to attach appropriately sized EBS volumes.

### 3.2 STAR Alignment Container

**Base**: `ubuntu:22.04` + STAR 2.7.11b

```bash
# Download STAR index from S3 (one-time per worker, cached if using shared volume)
aws s3 sync s3://atlas-pipeline/star-index/ /scratch/star-index/

# Download FASTQ files from S3
aws s3 cp s3://atlas-pipeline/fastq/${TISSUE}/${SRR_ID}_1.fastq.gz /scratch/fastq/
aws s3 cp s3://atlas-pipeline/fastq/${TISSUE}/${SRR_ID}_2.fastq.gz /scratch/fastq/

# Run STAR alignment with gene counting
STAR \
  --runThreadN 12 \
  --genomeDir /scratch/star-index \
  --readFilesIn /scratch/fastq/${SRR_ID}_1.fastq.gz /scratch/fastq/${SRR_ID}_2.fastq.gz \
  --readFilesCommand zcat \
  --outSAMtype BAM SortedByCoordinate \
  --quantMode GeneCounts \
  --outFileNamePrefix /scratch/output/STAR_${SRR_ID}_ \
  --outSAMattributes NH HI AS NM MD

# Extract mapping rate from Log.final.out
MAPPING_RATE=$(grep "Uniquely mapped reads %" /scratch/output/STAR_${SRR_ID}_Log.final.out | awk '{print $NF}' | tr -d '%')

# Upload gene counts and logs to S3
aws s3 cp /scratch/output/STAR_${SRR_ID}_ReadsPerGene.out.tab \
  s3://atlas-pipeline/counts/${TISSUE}/${SRR_ID}_ReadsPerGene.out.tab
aws s3 cp /scratch/output/STAR_${SRR_ID}_Log.final.out \
  s3://atlas-pipeline/logs/${TISSUE}/${SRR_ID}_Log.final.out

# Record mapping rate for quality filtering
echo "${SRR_ID}\t${MAPPING_RATE}" >> /scratch/output/mapping_rate.tsv
aws s3 cp /scratch/output/mapping_rate.tsv \
  s3://atlas-pipeline/qc/${TISSUE}/${SRR_ID}_mapping_rate.tsv
```

**Key difference from original scripts**: The original SLURM scripts used `--soloType CB_UMI_Simple` (single-cell mode). For bulk RNA-seq, we use `--quantMode GeneCounts` instead, which produces the `ReadsPerGene.out.tab` file needed for DESeq2 normalization.

### 3.3 STAR Index Generation (One-Time)

Run as a single AWS Batch job on an `r5.8xlarge` (256 GB RAM, 32 vCPUs):

```bash
STAR --runMode genomeGenerate \
  --runThreadN 24 \
  --genomeDir /scratch/star-index \
  --genomeFastaFiles /scratch/ref/Homo_sapiens.GRCh38.dna.toplevel.fa \
  --sjdbGTFfile /scratch/ref/Homo_sapiens.GRCh38.110.gtf \
  --limitGenomeGenerateRAM 200000000000

# Upload index to S3
aws s3 sync /scratch/star-index/ s3://atlas-pipeline/star-index/
```

**Index size**: ~32 GB on disk. The `--sjdbGTFfile` parameter is included here (missing from the original script) to enable splice junction awareness, which is critical for accurate RNA-seq alignment and gene counting.

### 3.4 DESeq2 Normalization Container

**Base**: `rocker/r-ver:4.3` + DESeq2, readr, dplyr

```r
library(DESeq2)
library(readr)
library(dplyr)

tissue <- Sys.getenv("TISSUE")
counts_dir <- "/scratch/counts"
output_dir <- "/scratch/output"

# Read all ReadsPerGene.out.tab files for this tissue
count_files <- list.files(counts_dir, pattern = "_ReadsPerGene.out.tab$", full.names = TRUE)
sample_ids <- gsub("_ReadsPerGene.out.tab", "", basename(count_files))

# STAR ReadsPerGene.out.tab: col1=geneID, col2=unstranded, col3=sense, col4=antisense
# Use column 2 (unstranded) for most library preps, or detect strandedness
count_list <- lapply(count_files, function(f) {
  df <- read.table(f, header = FALSE, skip = 4)  # skip first 4 summary rows
  setNames(df$V2, df$V1)
})
count_matrix <- do.call(cbind, count_list)
colnames(count_matrix) <- sample_ids

# Create minimal colData (all same tissue, no differential design needed)
col_data <- data.frame(
  sample = sample_ids,
  tissue = rep(tissue, length(sample_ids)),
  row.names = sample_ids
)

# DESeq2 size factor normalization
dds <- DESeqDataSetFromMatrix(countData = count_matrix, colData = col_data, design = ~ 1)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

# Export
write.table(normalized_counts,
  file = file.path(output_dir, paste0(tissue, "_normalized_counts.tsv")),
  sep = "\t", quote = FALSE, col.names = NA
)
```

**Key difference from original script**: The original R script used `tximport` with Salmon `quant.sf` files. Since we now use STAR `--quantMode GeneCounts`, we read `ReadsPerGene.out.tab` files directly into a count matrix and use `DESeqDataSetFromMatrix` instead of `DESeqDataSetFromTximport`. The `design = ~ 1` formula reflects that we are not performing differential expression analysis — only size factor normalization for the atlas.

---

## 4. STAR Genome Index Distribution

The STAR genome index (~32 GB) must be loaded into RAM by every alignment worker. Distribution strategy:

### Option A: S3 Download Per Worker (Recommended)
- Store the index in S3 with S3 Transfer Acceleration enabled
- Each STAR worker downloads the index from S3 to local NVMe/EBS at job start
- At ~500 MB/s S3 throughput, the 32 GB index downloads in ~65 seconds
- **Pros**: Simple, no shared infrastructure to manage, scales to any number of workers
- **Cons**: Redundant downloads; at 150 concurrent workers, this is 4.8 TB of S3 GET traffic

### Option B: Amazon FSx for Lustre (Lazy-Load from S3)
- Create an FSx for Lustre file system linked to the S3 bucket containing the index
- Mount FSx on all STAR workers via the Batch launch template
- The index is loaded from S3 on first access and cached in FSx
- **Pros**: Index is fetched once, all workers read from the shared file system; subsequent reads are fast
- **Cons**: FSx has a minimum provisioning size (1.2 TB); adds infrastructure cost (~$140/TB/month)

### Recommendation
Use **Option A** (S3 direct) for simplicity and cost-effectiveness. The redundant S3 GET traffic costs ~$0.04/TB × 4.8 TB ≈ $0.20 total, which is negligible. FSx is justified only if workers are long-lived and process multiple samples each (reducing per-sample index load overhead).

To amortize index download cost, configure AWS Batch to process **multiple samples per worker** using a wrapper script that downloads the index once, then iterates over a batch of 5–10 samples. This reduces total index downloads from 7,250 to ~725–1,450.

---

## 5. Data Flow and Storage

### 5.1 S3 Bucket Structure

```
s3://atlas-pipeline-{account_id}/
├── manifests/                    # Per-tissue sample lists
│   ├── adipose_tissue.tsv
│   ├── breast_cells.tsv
│   └── ... (20 tissues)
├── star-index/                   # STAR genome index (~32 GB)
├── reference/                    # Genome FASTA + GTF annotations
├── fastq/{tissue}/{SRR_ID}/     # Intermediate FASTQ files
├── counts/{tissue}/{SRR_ID}/    # STAR gene count outputs
├── logs/{tissue}/{SRR_ID}/      # Per-sample alignment logs
├── qc/{tissue}/                 # Mapping rate summaries
└── atlas/                       # Final normalized matrices
    ├── adipose_tissue_normalized_counts.tsv
    └── ...
```

### 5.2 Storage Lifecycle and Cleanup

| Data tier | Retention | S3 Storage Class |
|---|---|---|
| FASTQ files (intermediate) | Delete after successful alignment | S3 Standard, lifecycle rule: delete after 7 days |
| Gene count files | Retain until normalization complete, then archive | S3 Standard → S3 Glacier after 30 days |
| Alignment logs | Retain permanently for reproducibility | S3 Standard-IA |
| STAR index | Retain for reruns | S3 Standard-IA |
| Final atlas TSVs | Permanent | S3 Standard |

**FASTQ cleanup**: After a successful STAR alignment job, the Step Function deletes the corresponding FASTQ files from S3 via an AWS Lambda function. A fallback S3 lifecycle rule deletes any FASTQ files older than 7 days as a safety net.

### 5.3 Local Storage on Workers

| Stage | Local Disk Needed | Provisioning |
|---|---|---|
| SRA Download | 500 GB (largest file: 30 GB SRA → ~300 GB FASTQ) | gp3 EBS, dynamically sized in launch template |
| STAR Alignment | 200 GB (index 32 GB + FASTQ ~60 GB + BAM output ~50 GB) | gp3 EBS or instance NVMe (r5d instances) |
| DESeq2 | 50 GB | Default EBS |

---

## 6. Error Handling and Quality Filtering

### 6.1 Download Failures

| Failure mode | Handling |
|---|---|
| Network timeout / partial download | Retry up to 3 times with exponential backoff (built into Step Functions) |
| SRA file not found (404) | Log and skip; mark sample as `download_failed` in DynamoDB |
| `fasterq-dump` crash (corrupt SRA) | Catch non-zero exit code; mark as `conversion_failed`; skip |
| Disk full | Provision oversized EBS; monitor via CloudWatch; alert if used > 80% |

### 6.2 Alignment Failures

| Failure mode | Handling |
|---|---|
| STAR out-of-memory | Retry on a larger instance (`r5.8xlarge`); if still fails, mark as `oom_failed` |
| Non-human reads (low mapping) | Post-alignment QC check (see below) |
| STAR crash / segfault | Retry once; on second failure, log and mark `alignment_failed` |

### 6.3 Quality Filtering

Apply the following filters **after alignment, before normalization**:

1. **Mapping rate threshold**: Discard samples with uniquely mapped reads < 70%. Parse from `STAR_*_Log.final.out`. This catches non-human contamination, degraded libraries, and adapter-heavy samples.

2. **Total read count threshold**: Discard samples with fewer than 1 million uniquely mapped reads. Insufficient depth produces unreliable gene counts.

3. **Gene detection threshold**: Discard samples where fewer than 10,000 genes have non-zero counts. This indicates library failure or highly biased capture.

4. **Per-tissue target**: After filtering, select the top 200 samples per tissue ranked by mapping rate. If fewer than 100 samples pass QC, flag the tissue for manual review.

The quality filtering step is implemented as a **Lambda function** invoked by Step Functions between the alignment and normalization stages. It reads QC metrics from S3, applies thresholds, and writes the filtered sample list for DESeq2.

---

## 7. Resource Sizing and Cost Estimation

### 7.1 Per-Sample Resource Usage

| Stage | Time per sample | Instance | Cost per sample (Spot) |
|---|---|---|---|
| Download + FASTQ conversion | 15–45 min | `c5.2xlarge` ($0.10/hr Spot) | $0.025–$0.075 |
| STAR alignment | 15–30 min | `r5.4xlarge` ($0.30/hr Spot) | $0.075–$0.15 |
| DESeq2 normalization | 10–30 min per tissue | `r5.2xlarge` ($0.15/hr Spot) | $0.025–$0.075 per tissue |

### 7.2 Full-Scale Cost Estimate

| Component | Calculation | Cost |
|---|---|---|
| **Download compute** | 7,250 samples × 30 min avg × $0.10/hr | ~$362 |
| **STAR alignment compute** | 7,250 samples × 25 min avg × $0.30/hr | ~$906 |
| **DESeq2 normalization** | 20 tissues × 20 min avg × $0.15/hr | ~$1 |
| **S3 storage (peak)** | 17 TB FASTQ (transient) + 1 TB counts + 32 GB index | ~$400/month during run |
| **S3 data transfer** | In-region only (SRA also in us-east-1) | $0 |
| **S3 requests** | ~150K PUT + 300K GET | ~$1 |
| **ECR storage** | 3 images × ~2 GB | ~$0.60/month |
| **Step Functions** | ~30K state transitions | ~$1 |
| **CloudWatch logs** | ~50 GB | ~$25 |
| **EBS volumes** | Ephemeral, ~200 GB avg × 7,250 jobs × 0.5 hr avg / 730 hrs/month × $0.08/GB/month | ~$80 |
| **Total compute** | | **~$1,270** |
| **Total storage (run month)** | | **~$430** |
| **Grand total** | | **~$1,700–$2,500** |

> Using Spot instances at ~30% of On-Demand price. On-Demand would cost ~$4,500–$6,000. Spot interruptions are handled by AWS Batch automatic retry.

### 7.3 Cost Optimization Strategies

- **Spot instances**: Use for all stages. STAR alignment jobs are idempotent and safe to retry.
- **Multi-sample batching**: Process 5–10 samples per STAR worker to amortize index download time.
- **FASTQ cleanup**: Delete intermediate FASTQ immediately after successful alignment to minimize S3 storage.
- **Right-sizing**: Monitor actual memory/CPU usage during pilot run and downsize if possible (e.g., `r5.2xlarge` at 64 GB may suffice for STAR with GRCh38).

---

## 8. Testing Approach

### 8.1 Unit Testing (1–2 Samples)

1. Build and push all three container images to ECR
2. Manually submit one AWS Batch job for each stage using a known-good SRR accession (e.g., `SRR13696760` from the original scripts)
3. Verify:
   - FASTQ files appear in S3 with expected file sizes
   - STAR produces `ReadsPerGene.out.tab` and `Log.final.out`
   - Mapping rate is parseable and reasonable (>70%)
   - DESeq2 produces a normalized counts TSV with expected dimensions

### 8.2 Integration Testing (1 Tissue, ~20 Samples)

1. Select one tissue type (e.g., `liver tissues`) with 20 representative samples
2. Deploy the full Step Functions state machine
3. Run end-to-end and verify:
   - All jobs complete or fail gracefully
   - Failed samples are logged and excluded from normalization
   - FASTQ cleanup triggers correctly
   - Normalized counts matrix has correct dimensions (genes × passing samples)
   - Processing time and costs match estimates

### 8.3 Stress Testing (3 Tissues, ~100 Concurrent Alignment Jobs)

1. Submit 3 tissues simultaneously (~1,200 total samples)
2. Verify:
   - AWS Batch scales compute environment to target capacity
   - Spot interruptions are handled (jobs requeued)
   - S3 throughput is sufficient for concurrent index downloads
   - No resource contention or throttling
   - CloudWatch dashboards show expected metrics

### 8.4 Validation

- Compare gene count outputs for a subset of samples against results from the original HPC pipeline to ensure concordance
- Cross-check normalized expression values against GTEx or similar public atlases for biological plausibility

---

## 9. Security, Confidentiality, Integrity, and Compliance Analysis

### 9.1 Data Classification

| Data type | Sensitivity | Notes |
|---|---|---|
| SRA sequencing data | **Public** | Publicly available from NCBI; however, some SRA datasets may be dbGaP-protected (controlled access). The sample selection process must verify that all accessions are open-access. |
| STAR genome index | **Public** | Derived from public Ensembl reference |
| Gene count matrices | **Low** | Derived from public data; no PII |
| Normalized atlas TSVs | **Low** | Aggregate statistics, no individual-level identifiers |
| Pipeline logs | **Low** | May contain SRR accessions, instance IDs, timestamps |
| AWS credentials | **Critical** | IAM roles, access keys |

### 9.2 Attack Surface Analysis

#### 9.2.1 Container Supply Chain
- **Risk**: Malicious or vulnerable base images (Ubuntu, rocker/r-ver) could contain backdoors, cryptominers, or vulnerable libraries.
- **Mitigation**:
  - Pin all base image versions by SHA256 digest, not just tag
  - Enable Amazon ECR image scanning (Amazon Inspector integration) to detect CVEs
  - Rebuild images from minimal base images; remove unnecessary packages
  - Sign container images using AWS Signer or Notation (Notary v2) and enforce signature verification in Batch launch templates
  - Run containers as non-root users inside the Docker image

#### 9.2.2 SRA Data Integrity
- **Risk**: SRA data could be tampered with during download (man-in-the-middle), or a corrupted file could produce silently wrong alignment results.
- **Mitigation**:
  - `prefetch` uses HTTPS by default for SRA downloads; verify this is enforced (do not configure `http` transport)
  - After download, validate the SRA file using `vdb-validate` (part of SRA Toolkit) before conversion
  - Compute and record SHA256 checksums of all downloaded SRA files and FASTQ outputs
  - Compare downloaded SRA file sizes against expected sizes from metadata

#### 9.2.3 S3 Bucket Security
- **Risk**: Misconfigured S3 bucket could expose intermediate data or allow unauthorized writes (data poisoning of gene counts).
- **Mitigations**:
  - **Block all public access** at the account level (S3 Block Public Access)
  - Enable **S3 bucket versioning** on the atlas output bucket to protect against accidental or malicious overwrites
  - Enable **S3 Object Lock** (governance mode) on final atlas TSVs to prevent deletion
  - Enable **server-side encryption** with AWS KMS (SSE-KMS) using a customer-managed key; enforce via bucket policy denying `PutObject` without `x-amz-server-side-encryption: aws:kms`
  - Apply **least-privilege bucket policies**: download workers can only write to `fastq/`; STAR workers can read `fastq/` and `star-index/`, write to `counts/` and `logs/`; DESeq2 workers can read `counts/` and write to `atlas/`
  - Enable **S3 access logging** to a separate logging bucket
  - Enable **S3 Object Integrity** (SHA256 checksums on PUT)

#### 9.2.4 IAM and Authentication
- **Risk**: Overly permissive IAM roles could allow lateral movement or privilege escalation if a container is compromised.
- **Mitigations**:
  - Create **separate IAM roles** for each pipeline stage (download, alignment, normalization) following least privilege
  - Use **IAM Roles for Batch** (execution roles and job roles) — never embed access keys in containers or environment variables
  - Apply **permission boundaries** on all pipeline IAM roles to cap maximum privileges
  - Enforce **MFA** on the IAM user/role used to deploy and manage the pipeline infrastructure
  - Use **AWS STS session policies** where possible to further restrict temporary credentials
  - Enable **IAM Access Analyzer** to detect unintended resource sharing

  **Example IAM policy for STAR alignment job role**:
  ```json
  {
    "Version": "2012-10-17",
    "Statement": [
      {
        "Effect": "Allow",
        "Action": ["s3:GetObject"],
        "Resource": [
          "arn:aws:s3:::atlas-pipeline-*/star-index/*",
          "arn:aws:s3:::atlas-pipeline-*/fastq/*"
        ]
      },
      {
        "Effect": "Allow",
        "Action": ["s3:PutObject"],
        "Resource": [
          "arn:aws:s3:::atlas-pipeline-*/counts/*",
          "arn:aws:s3:::atlas-pipeline-*/logs/*",
          "arn:aws:s3:::atlas-pipeline-*/qc/*"
        ]
      },
      {
        "Effect": "Allow",
        "Action": ["logs:PutLogEvents", "logs:CreateLogStream"],
        "Resource": "arn:aws:logs:us-east-1:*:log-group:/atlas-pipeline/star:*"
      }
    ]
  }
  ```

#### 9.2.5 Network Security
- **Risk**: Compute instances with public IPs could be attacked; containers could exfiltrate data.
- **Mitigations**:
  - Run all Batch compute in a **private VPC subnet** with no public IPs
  - Use **VPC Endpoints** for S3 (gateway endpoint, free) and ECR (interface endpoint) to keep traffic off the public internet
  - Use **VPC Endpoint for STS** to keep credential requests internal
  - The only required internet egress is to NCBI SRA servers (for `prefetch`); route this through a **NAT Gateway** with restrictive security groups
  - Apply **security groups** that allow no inbound traffic (workers are job runners, not servers) and restrict outbound to HTTPS (443) only
  - Consider using **AWS PrivateLink** for CloudWatch Logs to eliminate further internet exposure

#### 9.2.6 Secrets Management
- **Risk**: The original SLURM scripts contain a hardcoded personal email address (`sabina.licholai@gmail.com`) for job notifications. Similar credential leaks could occur in the AWS migration.
- **Mitigations**:
  - Do **not** embed emails, passwords, API keys, or tokens in container images, environment variables, or scripts stored in S3
  - Use **AWS Secrets Manager** or **SSM Parameter Store** (SecureString) for any credentials needed by the pipeline
  - Use **Amazon SNS** for pipeline notifications instead of hardcoded email addresses; subscribe via confirmed email endpoints
  - Scan all Dockerfiles and scripts with tools like `gitleaks` or `trufflehog` before deployment
  - Enable **Amazon Macie** on S3 buckets to detect accidental PII or credential exposure in stored files

#### 9.2.7 Compute and Runtime Security
- **Risk**: Compromised containers could attempt privilege escalation, cryptocurrency mining, or lateral movement.
- **Mitigations**:
  - Run containers in **non-privileged mode** (no `--privileged` flag in Batch job definitions)
  - Set `readonlyRootFilesystem: true` where possible (write only to mounted volumes)
  - Drop all unnecessary Linux capabilities in the container definition
  - Enable **Amazon GuardDuty** for runtime threat detection across the account
  - Set resource limits (CPU, memory) in job definitions to prevent runaway processes
  - Use AWS Batch **Fargate** platform version for stronger isolation (each job runs in its own micro-VM), though this may not support the required memory sizes for STAR; evaluate feasibility

#### 9.2.8 Logging, Monitoring, and Accountability
- **Risk**: Without comprehensive logging, security incidents or data quality issues cannot be investigated.
- **Mitigations**:
  - Enable **AWS CloudTrail** in the account (all management events + S3 data events for the pipeline bucket)
  - Ship all container stdout/stderr to **CloudWatch Logs** with 90-day retention
  - Create a **CloudWatch Dashboard** showing: jobs submitted/running/failed, S3 storage usage, Spot interruptions, mapping rate distribution
  - Set **CloudWatch Alarms** for: >10% job failure rate, Batch compute environment scaling failures, unusual S3 access patterns
  - Tag all AWS resources with `project:transcriptomics-atlas`, `environment:production`, and `owner:{team}` for cost allocation and accountability
  - Use **AWS Config** rules to enforce: S3 encryption enabled, public access blocked, VPC flow logs enabled

#### 9.2.9 Data Integrity and Reproducibility
- **Risk**: Silent data corruption (bit flips, truncated files, software version drift) could produce invalid atlas results.
- **Mitigations**:
  - Record and store in DynamoDB for every sample: SRA Toolkit version, STAR version, reference genome checksum, GTF annotation checksum, container image digest, all tool parameters
  - Validate output file checksums at each stage transition
  - Use **S3 Object Lock** on final outputs to guarantee immutability
  - Version all container images with semantic versioning; never use `:latest` tag
  - Store the complete pipeline definition (Step Functions ASL, Batch job definitions, Dockerfiles) in version control (Git)
  - The pipeline is deterministic: same inputs + same tool versions = same outputs (STAR with fixed `--seed` and thread count)

#### 9.2.10 dbGaP / Controlled-Access Data Compliance
- **Risk**: The SRA metadata query could inadvertently include dbGaP-protected samples that require a Data Access Committee (DAC) approval and must be handled under specific NIH security requirements.
- **Mitigations**:
  - During manifest generation, explicitly filter for `consent: public` / `access: open` in SRA metadata
  - Cross-reference accessions against the dbGaP controlled-access list
  - If any controlled-access data is needed in the future, implement a separate secure enclave following the [NIH Security Best Practices for Controlled-Access Data](https://sharing.nih.gov/genomic-data-sharing-policy/protecting-research-participant-data)
  - Document the data provenance chain from SRA accession to final atlas output for each sample

### 9.3 Threat Model Summary

| Threat | Likelihood | Impact | Mitigation Priority |
|---|---|---|---|
| S3 bucket misconfiguration (public exposure) | Medium | High | **Critical** — enforce account-level public access block |
| Compromised container image (supply chain) | Low | High | **High** — pin digests, scan images, sign/verify |
| IAM role over-permissioning | Medium | Medium | **High** — separate roles per stage, permission boundaries |
| Inclusion of dbGaP-protected samples | Low | High | **High** — explicit open-access filtering in manifest generation |
| SRA download tampering (MITM) | Very Low | Medium | **Medium** — HTTPS enforced by default, validate checksums |
| Data corruption (silent) | Low | High | **High** — checksums at every stage, version pinning |
| Credential leakage in images/logs | Medium | High | **High** — secret scanning, no embedded credentials |
| Spot instance interruption data loss | Medium | Low | **Low** — handled by Batch retry; no data loss since outputs go to S3 |

---

## 10. Infrastructure as Code

Deploy all resources using **AWS CDK** (TypeScript) or **Terraform**:

1. **VPC stack**: VPC, private subnets, NAT Gateway, S3 gateway endpoint, ECR/STS/CloudWatch VPC endpoints
2. **Storage stack**: S3 bucket with encryption, lifecycle rules, versioning, access logging, Object Lock
3. **IAM stack**: Three job roles (download, align, normalize), execution role, permission boundaries
4. **Batch stack**: Three compute environments, three job queues, three job definitions
5. **Orchestration stack**: Step Functions state machine, Lambda for quality filtering
6. **Monitoring stack**: CloudWatch dashboard, alarms, SNS topic for notifications

Store all IaC in Git with code review requirements. Use **OIDC federation** for CI/CD deployments (no long-lived access keys).

---

## 11. Operational Runbook

### 11.1 Pipeline Launch Sequence

1. Build and push container images to ECR (CI/CD pipeline)
2. Generate STAR genome index (one-time Batch job, ~2 hours)
3. Generate per-tissue sample manifests from SRA metadata queries
4. Validate manifests (open-access check, expected file size ranges)
5. Start Step Functions execution for each tissue type (can run all 20 in parallel)
6. Monitor CloudWatch dashboard for progress and failures
7. After all tissues complete, verify final atlas TSVs in S3
8. Archive intermediate data, delete FASTQ files

### 11.2 Estimated Timeline

| Phase | Duration |
|---|---|
| Infrastructure setup + image building | 1–2 days |
| STAR index generation | 2 hours |
| Pilot run (1 tissue, 20 samples) | 4–6 hours |
| Full-scale run (20 tissues, 7,250 samples) | 24–48 hours (depending on Spot capacity and concurrency) |
| Quality review + re-runs for failed samples | 1–2 days |

### 11.3 Monitoring Checklist During Full Run

- [ ] Batch compute environments scaling to target (check EC2 Auto Scaling)
- [ ] Spot interruption rate < 15% (check Batch job retries)
- [ ] S3 storage growing as expected (~2.5 TB/hour for FASTQ, declining as cleanup runs)
- [ ] No IAM permission errors in CloudTrail
- [ ] Mapping rates within expected distribution (median ~80%, alert if median drops below 60%)
- [ ] DESeq2 normalization jobs launching only after alignment wave completes per tissue

---

## 12. Summary of Differences from Original HPC Pipeline

| Aspect | Original (SLURM) | AWS Migration |
|---|---|---|
| Job scheduler | SLURM `sbatch` | AWS Batch + Step Functions |
| FASTQ conversion | `fastq-dump` (single-threaded) | `fasterq-dump` (multi-threaded, 3–5× faster) |
| STAR mode | `--soloType CB_UMI_Simple` (single-cell) | `--quantMode GeneCounts` (bulk RNA-seq) |
| STAR index | Shared filesystem | S3 → local download per worker (or FSx) |
| STAR GTF annotation | Missing from index build | Included via `--sjdbGTFfile` for splice-aware alignment |
| Memory allocation | 180 GB (likely overprovisioned) | 128 GB (`r5.4xlarge`), validated in pilot |
| DESeq2 input | Salmon quant.sf via tximport | STAR ReadsPerGene.out.tab via DESeqDataSetFromMatrix |
| Quality filtering | Manual/ad-hoc | Automated: mapping rate ≥ 70%, ≥ 1M reads, ≥ 10K genes detected |
| Notifications | Hardcoded personal email in scripts | SNS topic with team subscription |
| Cost model | Grant-allocated HPC time | Pay-per-use Spot instances (~$1,700–$2,500 total) |
| Security | Shared HPC cluster, university network | VPC isolation, IAM least privilege, encryption at rest, audit logging |
