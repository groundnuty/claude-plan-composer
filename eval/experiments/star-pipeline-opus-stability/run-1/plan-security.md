# Plan

## AWS-Based RNA-seq Pipeline for Building a Human Transcriptomics Atlas — Implementation Plan with Security Analysis

---

## 1. Architecture Overview

The pipeline migrates the existing SLURM-based HPC workflow to AWS, processing ~7,250 paired-end RNA-seq samples from the NCBI SRA across 20 human tissue types. The architecture uses **AWS Batch** for orchestration, **Amazon S3** for durable storage, **Amazon ECR** for container images, and **EC2 instances** (memory-optimized) for compute.

### High-Level Flow

```
SRA (us-east-1)
    │
    ▼
┌──────────────┐     ┌──────────────┐     ┌──────────────┐     ┌──────────────┐
│  Stage 0:    │     │  Stage 1:    │     │  Stage 2:    │     │  Stage 3:    │
│  STAR Index  │────▶│  Download &  │────▶│  STAR        │────▶│  DESeq2      │
│  Generation  │     │  Convert     │     │  Alignment   │     │  Normalize   │
└──────────────┘     └──────────────┘     └──────────────┘     └──────────────┘
    (one-time)        (per sample)         (per sample)         (per tissue)
                      AWS Batch            AWS Batch            AWS Batch
                      c5.4xlarge           r5.4xlarge           r5.2xlarge
```

All stages run in the **us-east-1** region to co-locate with SRA data and avoid cross-region transfer costs.

---

## 2. Pipeline Orchestration

### 2.1 Orchestration Engine: AWS Step Functions + AWS Batch

**AWS Step Functions** coordinates the overall workflow with a state machine that:
1. Submits Stage 0 (index build) as a prerequisite.
2. Fans out Stage 1 (download/convert) jobs for all ~7,250 samples in parallel via AWS Batch array jobs.
3. For each completed Stage 1 job, triggers a dependent Stage 2 (alignment) job.
4. After all Stage 2 jobs for a tissue complete, triggers Stage 3 (normalization) for that tissue.

**AWS Batch** manages compute environment provisioning, job queuing, and retry logic.

### 2.2 Job Definitions

| Stage | AWS Batch Job | Container | Dependency |
|-------|--------------|-----------|------------|
| 0 — Index Build | `star-index-build` | STAR 2.7.11b | None |
| 1 — Download/Convert | `sra-download` (array job, size=7250) | SRA Toolkit 3.1.1 | Stage 0 |
| 2 — STAR Alignment | `star-align` (per-sample) | STAR 2.7.11b | Stage 1 (same sample) |
| 3 — DESeq2 Normalization | `deseq2-normalize` (per-tissue) | R 4.3 + DESeq2 | All Stage 2 for that tissue |

### 2.3 Per-Sample Parallelism

- AWS Batch array jobs allow submitting all ~7,250 download jobs at once; the managed compute environment scales EC2 instances to match.
- A maximum vCPU limit on the compute environment (e.g., 2,000 vCPUs) prevents runaway costs while still allowing ~125 concurrent alignment jobs.
- Stage 2 jobs are submitted with a dependency on the corresponding Stage 1 job (`afterOk` semantics).

### 2.4 Manifest-Driven Execution

A **sample manifest** (TSV) drives the pipeline:

```
sample_id    tissue_type       sra_accession    estimated_size_gb
SRR13696760  adipose_tissue    SRR13696760      2.1
SRR13696761  adipose_tissue    SRR13696761      1.8
...
```

This manifest is stored in S3 and each array job index maps to a row in the manifest. The Step Functions state machine reads it to determine fan-out breadth and tissue groupings for Stage 3.

---

## 3. Resource Management

### 3.1 Compute Sizing

| Stage | Instance Type | vCPUs | RAM | Justification |
|-------|-------------|-------|-----|---------------|
| 0 — Index Build | `r5.4xlarge` | 16 | 128 GB | STAR index generation needs ~100 GB RAM (from HPC script: `--limitGenomeGenerateRAM 168632691637`) |
| 1 — Download/Convert | `c5.4xlarge` | 16 | 32 GB | I/O- and CPU-bound; `fasterq-dump` uses multiple threads |
| 2 — STAR Alignment | `r5.4xlarge` | 16 | 128 GB | STAR loads ~32 GB genome index into shared memory; alignment uses ~40 GB peak with BAM sorting. HPC scripts request 180 GB; 128 GB suffices with `--genomeLoad LoadAndKeep` on dedicated instances |
| 3 — DESeq2 Normalize | `r5.2xlarge` | 8 | 64 GB | DESeq2 holds count matrices for 100–200 samples in memory |

### 3.2 Storage Provisioning

| Storage Layer | Type | Size | Purpose |
|---------------|------|------|---------|
| STAR genome index | S3 + EBS | ~30 GB | Built once, distributed to workers |
| Per-sample scratch | EBS gp3 | 100 GB per worker | SRA download, FASTQ conversion, alignment intermediates |
| Final outputs | S3 (Standard) | ~500 GB | Gene count files, normalized matrices, logs |
| Intermediate FASTQ | EBS (ephemeral) | ~50 GB per sample | Deleted after alignment completes |

### 3.3 AWS Batch Compute Environments

Two managed compute environments:

1. **CE-download** — `c5.4xlarge` Spot instances (download is retry-safe), max 500 vCPUs.
2. **CE-alignment** — `r5.4xlarge` Spot instances with On-Demand fallback, max 2,000 vCPUs. Spot is viable because STAR alignment is idempotent and typically completes in 15–45 minutes.

Spot interruption handling: AWS Batch automatically requeues interrupted jobs. Each job is idempotent (overwrites partial outputs).

---

## 4. Container Images

Three Docker images stored in **Amazon ECR**:

### 4.1 `sra-toolkit` Image
```dockerfile
FROM public.ecr.aws/ubuntu/ubuntu:22.04
RUN apt-get update && apt-get install -y wget pigz
RUN wget -qO- https://ftp-trace.ncbi.nlm.nih.gov/sra/sdk/3.1.1/sratoolkit.3.1.1-ubuntu64.tar.gz \
    | tar xz -C /usr/local --strip-components=1
COPY scripts/download_and_convert.sh /opt/
ENTRYPOINT ["/opt/download_and_convert.sh"]
```

### 4.2 `star-aligner` Image
```dockerfile
FROM public.ecr.aws/ubuntu/ubuntu:22.04
RUN apt-get update && apt-get install -y wget
RUN wget -qO- https://github.com/alexdobin/STAR/archive/2.7.11b.tar.gz | tar xz \
    && cd STAR-2.7.11b/source && make STAR && cp STAR /usr/local/bin/
COPY scripts/align.sh /opt/
ENTRYPOINT ["/opt/align.sh"]
```

### 4.3 `deseq2-normalize` Image
```dockerfile
FROM rocker/r-ver:4.3.2
RUN R -e "BiocManager::install(c('DESeq2', 'tximport', 'readr', 'dplyr'))"
COPY scripts/normalize.R /opt/
ENTRYPOINT ["Rscript", "/opt/normalize.R"]
```

---

## 5. Data Flow

### 5.1 Stage 0: STAR Genome Index Generation (One-Time)

1. Download `Homo_sapiens.GRCh38.dna.toplevel.fa` and Ensembl GTF from Ensembl FTP to an EBS volume.
2. Run `STAR --runMode genomeGenerate` with 16 threads and 120 GB RAM limit:
   ```bash
   STAR --runThreadN 16 \
        --runMode genomeGenerate \
        --genomeDir /data/star_index \
        --genomeFastaFiles /data/reference/Homo_sapiens.GRCh38.dna.toplevel.fa \
        --sjdbGTFfile /data/reference/Homo_sapiens.GRCh38.110.gtf \
        --limitGenomeGenerateRAM 120000000000
   ```
3. Upload the resulting index (~30 GB) to `s3://atlas-pipeline-data/star-index/`.
4. Create an **Amazon EBS snapshot** of the index volume for fast attachment to alignment workers.

### 5.2 Stage 1: Download and Convert (Per Sample)

```bash
# Prefetch SRA file (uses NCBI cloud delivery from us-east-1)
prefetch --max-size 35G ${SRA_ACCESSION} -o /scratch/${SRA_ACCESSION}.sra

# Convert to paired-end FASTQ
fasterq-dump --split-files --threads 12 /scratch/${SRA_ACCESSION}.sra -O /scratch/fastq/

# Compress FASTQ files
pigz -p 12 /scratch/fastq/${SRA_ACCESSION}_1.fastq /scratch/fastq/${SRA_ACCESSION}_2.fastq

# Upload FASTQ to S3
aws s3 cp /scratch/fastq/${SRA_ACCESSION}_1.fastq.gz s3://atlas-pipeline-data/fastq/${TISSUE}/
aws s3 cp /scratch/fastq/${SRA_ACCESSION}_2.fastq.gz s3://atlas-pipeline-data/fastq/${TISSUE}/

# Record download success/failure status
echo "${SRA_ACCESSION},download_ok,$(date -Iseconds)" >> /tmp/status.csv
aws s3 cp /tmp/status.csv s3://atlas-pipeline-logs/download/${SRA_ACCESSION}.csv
```

### 5.3 Stage 2: STAR Alignment (Per Sample)

```bash
# Download STAR index from S3 (or restore from EBS snapshot)
aws s3 sync s3://atlas-pipeline-data/star-index/ /data/star_index/

# Download FASTQ files from S3
aws s3 cp s3://atlas-pipeline-data/fastq/${TISSUE}/${SRA_ACCESSION}_1.fastq.gz /scratch/
aws s3 cp s3://atlas-pipeline-data/fastq/${TISSUE}/${SRA_ACCESSION}_2.fastq.gz /scratch/

# Run STAR alignment with gene counting
STAR --genomeDir /data/star_index \
     --readFilesIn /scratch/${SRA_ACCESSION}_1.fastq.gz /scratch/${SRA_ACCESSION}_2.fastq.gz \
     --readFilesCommand zcat \
     --runThreadN 12 \
     --outSAMtype BAM SortedByCoordinate \
     --quantMode GeneCounts \
     --outFileNamePrefix /scratch/aligned/${SRA_ACCESSION}_

# Extract mapping rate from Log.final.out
MAPPING_RATE=$(grep "Uniquely mapped reads %" /scratch/aligned/${SRA_ACCESSION}_Log.final.out | awk '{print $NF}')

# Upload gene counts and logs to S3
aws s3 cp /scratch/aligned/${SRA_ACCESSION}_ReadsPerGene.out.tab \
    s3://atlas-pipeline-data/counts/${TISSUE}/
aws s3 cp /scratch/aligned/${SRA_ACCESSION}_Log.final.out \
    s3://atlas-pipeline-logs/alignment/${TISSUE}/${SRA_ACCESSION}.log

# Clean up intermediate BAM (not needed for atlas)
rm -f /scratch/aligned/${SRA_ACCESSION}_Aligned.sortedByCoord.out.bam
```

### 5.4 Stage 3: DESeq2 Normalization (Per Tissue)

```r
library(DESeq2)

# Read all gene count files for this tissue from S3
count_files <- list.files("/data/counts/", pattern = "ReadsPerGene.out.tab", full.names = TRUE)

# Build count matrix (column 2 = unstranded counts from STAR)
count_matrix <- do.call(cbind, lapply(count_files, function(f) {
  d <- read.table(f, skip = 4, row.names = 1)
  d[, 1]  # Column 1 = unstranded
}))

# Filter low-quality samples (mapping rate < 60%)
quality_df <- read.csv("/data/quality_metrics.csv")
keep <- quality_df$mapping_rate >= 60
count_matrix <- count_matrix[, keep]

# DESeq2 size factor normalization
condition <- rep("baseline", ncol(count_matrix))
col_data <- data.frame(condition = factor(condition))
dds <- DESeqDataSetFromMatrix(countData = count_matrix, colData = col_data, design = ~ 1)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

write.table(normalized_counts, file = paste0(tissue, "_normalized_counts.tsv"),
            sep = "\t", quote = FALSE, col.names = NA)
```

### 5.5 Intermediate Storage Lifecycle

| Data | Created At | Deleted At | Storage |
|------|-----------|-----------|---------|
| `.sra` files | Stage 1 start | Stage 1 end (after FASTQ conversion) | Local EBS |
| FASTQ files (local) | Stage 1 | Stage 1 end (after S3 upload) | Local EBS |
| FASTQ files (S3) | Stage 1 | After Stage 2 completes for that sample | S3 |
| BAM files | Stage 2 | Immediately after count extraction | Local EBS |
| Gene count files (S3) | Stage 2 | Retained permanently | S3 |
| Normalized matrices | Stage 3 | Retained permanently | S3 |

An **S3 Lifecycle Policy** automatically deletes objects under `s3://atlas-pipeline-data/fastq/` after 7 days (safety buffer beyond expected processing time).

---

## 6. Index Distribution Strategy

The STAR genome index (~30 GB) must be available on every alignment worker. Three complementary strategies:

### 6.1 Primary: EBS Snapshot Pre-Loading
1. Build the index once and create an EBS snapshot.
2. Configure the AWS Batch compute environment launch template to attach a volume restored from this snapshot at `/data/star_index`.
3. Workers have the index available immediately at instance launch — no download delay.

### 6.2 Fallback: S3 Sync
If the EBS snapshot approach is not viable (e.g., multi-AZ spread), workers run `aws s3 sync` at job start. With S3 transfer speeds in the same region, ~30 GB downloads in ~2 minutes.

### 6.3 Optimization: Shared Memory Mode
When multiple alignment jobs run on the same instance, configure STAR with `--genomeLoad LoadAndKeep` so the first job loads the index into shared memory and subsequent jobs reuse it. This saves ~32 GB RAM per additional concurrent job on the same host.

---

## 7. Error Handling

### 7.1 Download Failures (Stage 1)

| Failure Mode | Detection | Response |
|-------------|-----------|----------|
| Network timeout / SRA server error | Non-zero exit code from `prefetch` | AWS Batch automatic retry (3 attempts with exponential backoff) |
| Corrupt SRA file | `fasterq-dump` fails or produces zero-length FASTQ | Mark sample as `download_failed` in DynamoDB tracking table; skip downstream stages |
| File exceeds size limit | `prefetch` reports size > 35 GB | Log and skip; these outliers indicate non-standard libraries |

### 7.2 Alignment Failures (Stage 2)

| Failure Mode | Detection | Response |
|-------------|-----------|----------|
| STAR crashes (OOM, segfault) | Non-zero exit code | Retry once on a larger instance (`r5.8xlarge`); if still fails, mark `alignment_failed` |
| Low mapping rate (<60%) | Parse `Log.final.out` after STAR completes | Upload counts but flag sample as `low_quality` in tracking table; exclude from normalization |
| Non-human sample (mapping rate <20%) | Parse `Log.final.out` | Mark as `non_human_suspect`; exclude from atlas entirely |
| Spot instance interruption | AWS Batch detects termination | Automatic requeue to new instance |

### 7.3 Normalization Failures (Stage 3)

| Failure Mode | Detection | Response |
|-------------|-----------|----------|
| Too few samples after QC filtering | Count check before DESeq2 | If <30 samples pass QC for a tissue, flag tissue for manual review and consider relaxing thresholds |
| DESeq2 convergence failure | R error/warning messages | Log and retry with alternative normalization (e.g., median-of-ratios manual implementation) |

### 7.4 Job Tracking

A **DynamoDB table** (`atlas-sample-status`) tracks every sample:

```
PK: sample_id
Attributes: tissue, sra_accession, stage1_status, stage1_timestamp,
            stage2_status, stage2_timestamp, mapping_rate,
            stage3_included, error_message
```

This enables dashboards, retry orchestration, and audit trails.

---

## 8. Quality Filtering

### 8.1 Pre-Alignment Filtering (Metadata-Based)
- Exclude samples outside 200 MB–30 GB compressed size range.
- Require `organism: Homo sapiens`, `platform: ILLUMINA`, `library_layout: PAIRED`.
- Over-sample ~400 accessions per tissue to account for ~50% attrition.

### 8.2 Post-Alignment Filtering (Data-Driven)
After STAR alignment, parse `Log.final.out` for each sample:

| Metric | Threshold | Action |
|--------|-----------|--------|
| Uniquely mapped reads % | ≥ 60% | Include |
| Uniquely mapped reads % | 20–60% | Flag; include only if tissue is under-sampled |
| Uniquely mapped reads % | < 20% | Exclude (likely non-human or degraded) |
| Number of input reads | ≥ 5 million | Include |
| % reads mapped to multiple loci | ≤ 30% | Include |

### 8.3 Normalization-Stage Filtering
DESeq2 size factor estimation can reveal extreme outliers. Samples with size factors >5× the median or <0.2× the median are excluded and normalization is re-run.

### 8.4 Target Per Tissue
After all filtering, aim for **100–200 high-quality samples per tissue**. The 20 tissues × ~150 avg = ~3,000 samples in the final atlas.

---

## 9. Cost Estimation

### 9.1 Compute Costs

| Stage | Instance | Spot Price/hr | Time/Job | Jobs | Total Hours | Cost |
|-------|----------|--------------|----------|------|-------------|------|
| 0 — Index | r5.4xlarge | $0.38 | 2 hr | 1 | 2 | $1 |
| 1 — Download | c5.4xlarge | $0.23 | 0.5 hr avg | 7,250 | 3,625 | $834 |
| 2 — Alignment | r5.4xlarge | $0.38 | 0.75 hr avg | 7,250 | 5,438 | $2,066 |
| 3 — Normalize | r5.2xlarge | $0.19 | 1 hr | 20 | 20 | $4 |
| **Compute Total** | | | | | **9,085** | **~$2,905** |

### 9.2 Storage Costs

| Storage | Size | Duration | Monthly Rate | Cost |
|---------|------|----------|-------------|------|
| S3 — FASTQ intermediates | 50 TB peak | 1 week | $0.023/GB | ~$270 |
| S3 — Gene counts (permanent) | 50 GB | Ongoing | $0.023/GB | ~$1/mo |
| S3 — Normalized matrices | 2 GB | Ongoing | $0.023/GB | ~$0.05/mo |
| EBS scratch volumes | 100 GB × ~125 concurrent | 2 weeks | $0.08/GB | ~$250 |
| S3 — STAR index | 30 GB | Ongoing | $0.023/GB | ~$0.69/mo |
| **Storage Total (pipeline run)** | | | | **~$520** |

### 9.3 Data Transfer

- SRA data is in us-east-1; pipeline runs in us-east-1 → **$0** transfer cost.
- S3 to EC2 in same region → **$0**.
- Final output download to external location: ~50 GB × $0.09/GB = **~$5**.

### 9.4 Other Services

| Service | Estimated Cost |
|---------|---------------|
| AWS Step Functions | ~$1 (7,250 state transitions) |
| DynamoDB (tracking table) | ~$5 |
| ECR storage | ~$1 |
| CloudWatch Logs | ~$10 |
| **Other Total** | **~$17** |

### 9.5 Total Estimated Cost

| Category | Cost |
|----------|------|
| Compute (Spot) | $2,905 |
| Storage | $520 |
| Transfer | $5 |
| Other | $17 |
| **Contingency (+25% for retries, Spot price variance)** | **$862** |
| **Grand Total** | **~$4,300** |

With On-Demand pricing instead of Spot, compute costs roughly triple to ~$8,700, bringing the total to ~$10,000.

---

## 10. Testing Approach

### 10.1 Unit Test (1 sample)
- Process a single known-good SRA accession end-to-end (download → align → count).
- Verify: FASTQ files are paired and non-empty, STAR produces `ReadsPerGene.out.tab`, mapping rate is reasonable.
- Validate container images, IAM permissions, and S3 paths.

### 10.2 Tissue Pilot (1 tissue, ~10 samples)
- Submit 10 samples from one tissue (e.g., liver tissues) as an array job.
- Test parallel execution, dependency chaining (Stage 1 → Stage 2), and DynamoDB tracking.
- Run DESeq2 normalization on the resulting counts.
- Verify: normalized matrix dimensions, sample filtering logic, S3 cleanup lifecycle.

### 10.3 Scale Test (3 tissues, ~100 samples)
- Test with 3 diverse tissues (~30 samples each).
- Validate: Spot interruption recovery, retry logic, autoscaling behavior.
- Profile costs against estimates; adjust instance types or concurrency limits if needed.
- Include intentionally problematic accessions (known non-human, known corrupt) to test error handling paths.

### 10.4 Full Run (20 tissues, ~7,250 samples)
- Monitor via CloudWatch dashboards: active jobs, failure rates per tissue, cost accumulation.
- Pause/resume capability: Step Functions allows manual intervention if issues arise.
- Post-run validation: verify every tissue has ≥100 passing samples; re-run for under-represented tissues if needed.

### 10.5 Output Validation
- Cross-reference a subset of results against published gene expression databases (GTEx, TCGA) for known tissue-specific marker genes.
- Verify housekeeping genes (GAPDH, ACTB) show consistent expression across tissues.
- Check for batch effects using PCA on the combined normalized matrix.

---

## 11. Security, Confidentiality, Integrity, and Compliance Analysis

This section scrutinizes the pipeline for attack surfaces, missing access controls, and data-protection gaps.

### 11.1 Data Classification and Confidentiality

| Concern | Assessment | Mitigation |
|---------|-----------|------------|
| **SRA data is public** | All input data is publicly available from NCBI — no PHI/PII in the sequence data itself. | Low confidentiality risk for sequence content. |
| **SRA metadata may contain indirect identifiers** | Accession metadata can link to submitter names, institution, study descriptions. While public, aggregation could reveal research interests. | Store metadata only in DynamoDB with restricted read access. Do not expose tracking tables publicly. |
| **Genomic re-identification risk** | Even "anonymized" human sequence data can theoretically re-identify donors when combined with external genotype databases. | Although we do not retain BAM/FASTQ long-term (only aggregate gene counts), ensure intermediate files are encrypted and promptly deleted. Normalized count matrices (gene-level aggregates) carry negligible re-identification risk. |
| **Pipeline outputs** | Normalized gene expression matrices are derived statistical summaries, not raw sequences. | Low sensitivity. Protect against unauthorized modification rather than leakage. |

### 11.2 Authentication and Access Control

| Attack Surface | Risk | Mitigation |
|----------------|------|------------|
| **AWS IAM over-permissioning** | A compromised container or pipeline operator could access unrelated AWS resources, escalate privileges, or exfiltrate data. | **Principle of least privilege**: Each AWS Batch job role gets a dedicated IAM role with scoped permissions. Stage 1 role: `s3:PutObject` on `s3://atlas-pipeline-data/fastq/*` and `s3://atlas-pipeline-logs/download/*` only. Stage 2 role: `s3:GetObject` on `fastq/*` and `star-index/*`, `s3:PutObject` on `counts/*` and `logs/alignment/*`. Stage 3 role: `s3:GetObject` on `counts/*`, `s3:PutObject` on `normalized/*`. No role gets `s3:*` or `iam:*`. |
| **ECR image pull access** | Unauthorized users could pull or tamper with pipeline container images. | ECR repository policies restrict pull access to the Batch execution roles only. Enable ECR image scanning for known CVEs on push. |
| **SRA Toolkit credentials** | `prefetch` in cloud mode can use NCBI cloud delivery via unsigned S3 requests (public bucket `sra-pub-run-odp`). No NCBI API key needed for public data. | No secrets to manage for data download. If an NCBI API key is used (for rate-limit increases), store it in **AWS Secrets Manager**, not in container environment variables or image layers. |
| **DynamoDB access** | Tracking table contains sample IDs, statuses, and timestamps. | Restrict DynamoDB read/write to pipeline roles and a separate read-only role for monitoring dashboards. Enable DynamoDB encryption at rest (default). |
| **SSH/bastion access** | If operators SSH into Batch instances for debugging, this creates an unaudited access path. | Disable SSH access on Batch compute instances (no key pair in launch template). Use **AWS Systems Manager Session Manager** for authenticated, logged, auditable shell access when debugging is needed. |
| **Step Functions console access** | State machine definitions and execution history are visible to AWS console users. | Restrict `states:*` IAM permissions to pipeline operators only. Execution history may contain sample IDs but no sensitive data. |

### 11.3 Integrity

| Concern | Risk | Mitigation |
|---------|------|------------|
| **SRA file integrity** | Downloaded files could be corrupted in transit or tampered with by a MITM attack. | `prefetch` validates MD5 checksums provided by NCBI after download. If checksums fail, the tool exits non-zero and the job retries. Use HTTPS endpoints for SRA access. |
| **FASTQ integrity after conversion** | `fasterq-dump` could produce truncated output on disk-full or OOM conditions. | After conversion, validate that both paired files have equal line counts (`wc -l`). Compressed FASTQ integrity verified by `pigz` — corrupt files fail compression. |
| **STAR index integrity** | A corrupted index could silently produce wrong alignment results across all samples. | After building the index, compute and store SHA-256 checksums of all index files. Before each alignment job, verify checksums match. Use S3 object lock (governance mode) to prevent accidental deletion or overwriting of the index. |
| **S3 object integrity** | Objects could be corrupted or tampered with in S3. | Enable **S3 Object Lock** (governance mode) on the final output bucket to prevent modification. Enable **S3 Versioning** on all buckets to allow recovery from accidental overwrites. S3 automatically verifies Content-MD5 on upload. |
| **Container image integrity** | Compromised or modified images could inject malicious code into the pipeline. | Enable **ECR image immutable tags** — once an image tag (e.g., `v1.0`) is pushed, it cannot be overwritten. Use image digest (SHA256) references in AWS Batch job definitions rather than mutable tags. Scan images for vulnerabilities with ECR scanning. |
| **Gene count result integrity** | A bug in STAR parameters could silently produce incorrect counts. | Validate a subset of counts against independently processed results (e.g., using an alternative counter like featureCounts). Include a known reference sample (e.g., ENCODE standard) as a positive control in every batch. |

### 11.4 Network Security

| Attack Surface | Risk | Mitigation |
|----------------|------|------------|
| **Outbound internet access from containers** | Pipeline containers need internet for SRA download and Ensembl reference download. However, unrestricted outbound access allows data exfiltration if a container is compromised. | Run Batch containers in a **private subnet** with a **NAT Gateway**. Use **VPC endpoints** for S3, DynamoDB, ECR, and CloudWatch Logs (no internet needed for AWS services). Restrict outbound security group rules to HTTPS (443) only, targeting NCBI/Ensembl CIDRs where feasible. |
| **No inbound access needed** | Batch workers do not serve any traffic. | Security groups allow **no inbound rules** (default deny). |
| **S3 bucket exposure** | Misconfigured bucket policies could expose pipeline data to the internet. | Enforce **S3 Block Public Access** on all pipeline buckets at the account level. Use bucket policies that explicitly deny public access. Enable **AWS Config rules** to detect and remediate public buckets. |
| **DNS/MITM on SRA download** | An attacker intercepting DNS could redirect `prefetch` to a malicious server. | Use HTTPS for all SRA toolkit operations (default in recent versions). The MD5 checksum validation provides an additional integrity check. |

### 11.5 Secrets Management

| Secret | Current Risk | Mitigation |
|--------|-------------|------------|
| **AWS credentials** | Batch containers inherit IAM role credentials via instance metadata. No long-lived credentials needed. | Use IAM roles exclusively. Disable IMDSv1; enforce **IMDSv2** (token-required) to prevent SSRF-based credential theft from the instance metadata service. |
| **NCBI API key (optional)** | If hardcoded in scripts or Dockerfiles, could leak via ECR image inspection or CloudWatch logs. | Store in **AWS Secrets Manager**. Inject at runtime via Batch job `secrets` configuration. Never log the key value. |
| **No other secrets** | Pipeline uses only public data and AWS-native authentication. | Minimal secrets surface. |

### 11.6 Logging, Monitoring, and Accountability

| Requirement | Implementation |
|-------------|----------------|
| **Audit trail** | Enable **AWS CloudTrail** for all API calls. This logs who started/stopped pipeline executions, modified S3 objects, or changed IAM policies. |
| **Job-level logging** | All container stdout/stderr → **CloudWatch Logs** log groups per stage. Retain for 90 days. |
| **Pipeline-level metrics** | CloudWatch custom metrics: jobs completed, jobs failed, mapping rate distribution per tissue, cost accumulation. Dashboard for real-time monitoring. |
| **Alerting** | CloudWatch Alarms on: failure rate > 10% over 1 hour, compute spend > $5,000 (runaway cost), zero jobs completing for > 30 minutes (pipeline stall). SNS notifications to operators. |
| **DynamoDB tracking** | Per-sample status table provides a complete processing audit trail: who submitted what, when, and what the outcome was. |
| **S3 access logging** | Enable **S3 server access logging** on the output bucket to track who accesses the final atlas data. |
| **Immutable logs** | Send CloudTrail logs to an S3 bucket with Object Lock to prevent tampering. |

### 11.7 Compliance Considerations

| Framework | Applicability | Notes |
|-----------|--------------|-------|
| **GDPR** | Low risk — SRA data is publicly deposited by submitters who consented to public release. | Pipeline does not collect or process personal data. However, if the atlas is shared with EU collaborators, ensure the S3 bucket access complies with data residency preferences. |
| **HIPAA** | Not applicable — no protected health information (PHI). | SRA public data has been de-identified. Normalized gene expression matrices are aggregate statistics. |
| **NIH Data Sharing** | Some SRA datasets may have NIH Data Use Agreements. | Verify that all selected accessions are "open access" (not dbGaP controlled-access). The pipeline's SRA metadata filtering should explicitly check the `access` field. |
| **Institutional policies** | Compute costs and data handling may be subject to institutional review. | Maintain a cost audit trail. Use AWS Organizations SCPs to prevent resource creation outside approved regions. |

### 11.8 Supply Chain Security

| Risk | Mitigation |
|------|------------|
| **Compromised base images** | Pin Docker base images to specific digests (not just tags). Use official images only (Ubuntu, Rocker). |
| **Compromised tool binaries** | Download STAR and SRA Toolkit from official sources over HTTPS. Verify checksums against published values. |
| **Dependency confusion in R packages** | Install DESeq2 from Bioconductor only (not CRAN mirrors or GitHub). Pin package versions in the Dockerfile. |
| **CI/CD pipeline compromise** | If using CodeBuild/CodePipeline to build images, restrict who can modify buildspec files. Require PR reviews for Dockerfile changes. |

### 11.9 Threat Summary and Risk Matrix

| Threat | Likelihood | Impact | Risk | Primary Mitigation |
|--------|-----------|--------|------|-------------------|
| S3 bucket made public accidentally | Medium | High — public exposure of intermediate genomic data | **High** | Account-level S3 Block Public Access + AWS Config rules |
| Compromised container image | Low | High — could affect all pipeline outputs | **Medium** | ECR immutable tags, image scanning, digest-pinned job definitions |
| IAM role over-permissioned | Medium | Medium — lateral movement to other AWS resources | **Medium** | Per-stage least-privilege roles, regular IAM Access Analyzer reviews |
| Spot instance credential theft via SSRF | Low | High — temporary credential exposure | **Medium** | Enforce IMDSv2, private subnets, no inbound access |
| Corrupted STAR index propagated to all samples | Low | Very High — all alignment results invalid | **High** | SHA-256 checksums on index, positive control sample, S3 Object Lock |
| Cost runaway from autoscaling bug | Medium | Medium — unexpected charges | **Medium** | vCPU caps on compute environments, CloudWatch cost alarms, budget alerts |
| dbGaP controlled-access data accidentally included | Low | High — compliance violation | **High** | Explicit `access: public` filter in SRA metadata queries; automated audit of accession access levels |

### 11.10 Recommendations Summary

1. **Enforce IMDSv2** on all Batch compute instances to prevent SSRF-based credential theft.
2. **Enable S3 Block Public Access** at the AWS account level — non-negotiable for any bucket in this pipeline.
3. **Use per-stage IAM roles** with scoped S3 path-level permissions; review quarterly with IAM Access Analyzer.
4. **Verify SRA data is open-access** (not dbGaP controlled) before download — add an automated metadata check in the manifest generation step.
5. **Pin and checksum all software** — Docker base images by digest, STAR/SRA Toolkit by version+checksum, R packages by version.
6. **SHA-256 checksum the STAR index** and verify before every alignment job to prevent silent corruption.
7. **Enable CloudTrail + S3 access logging + CloudWatch** for full accountability.
8. **Set hard cost limits** — AWS Budgets alarm at $4,000, hard stop at $6,000 via Lambda-triggered compute environment disabling.
9. **Run VPC endpoints** for S3, DynamoDB, ECR, and CloudWatch to minimize internet exposure.
10. **Delete intermediate FASTQ data promptly** — S3 lifecycle policies + explicit cleanup in job scripts.

---

## 12. Infrastructure as Code

The entire pipeline infrastructure should be defined in **AWS CloudFormation** or **Terraform**:

- VPC, subnets, NAT gateway, VPC endpoints
- S3 buckets (with Block Public Access, versioning, lifecycle policies, object lock)
- ECR repositories (with image scanning and immutable tags)
- IAM roles (per-stage, least-privilege)
- AWS Batch compute environments, job queues, job definitions
- DynamoDB tracking table
- Step Functions state machine
- CloudWatch dashboards, alarms, and log groups
- CloudTrail configuration

IaC ensures reproducibility, enables code review of security configurations, and allows the entire pipeline to be torn down cleanly after processing completes to avoid ongoing costs.

---

## 13. Summary

This plan migrates a SLURM-based RNA-seq pipeline to AWS using Batch + Step Functions, processing ~7,250 SRA samples across 20 tissues into a normalized Transcriptomics Atlas. The architecture is designed for:

- **Scalability**: AWS Batch autoscaling with Spot instances handles thousands of concurrent jobs.
- **Cost efficiency**: ~$4,300 total estimated cost using Spot pricing.
- **Reliability**: Automatic retries, idempotent jobs, DynamoDB tracking, and quality filtering at multiple stages.
- **Security**: Least-privilege IAM, encrypted storage, network isolation, supply chain integrity, and full audit logging.
- **Reproducibility**: Containerized tools, IaC-defined infrastructure, and version-pinned software.

The pipeline should be validated incrementally (1 sample → 10 samples → 100 samples → full scale) before committing to the full ~$4,300 run.
