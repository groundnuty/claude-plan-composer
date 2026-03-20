# Plan

## AWS-Based RNA-seq Pipeline for Building a Human Transcriptomics Atlas

### Implementation Plan with Security Analysis

---

## 1. Architecture Overview

The pipeline migrates the existing SLURM-based workflow to AWS using **AWS Batch** for compute orchestration and **Amazon S3** for data storage, deployed entirely in **us-east-1** to co-locate with the NCBI SRA data. The three sequential stages — SRA download/conversion, STAR alignment, and DESeq2 normalization — are modeled as dependent AWS Batch jobs within a job queue, with per-sample parallelism managed by array jobs.

### High-Level Architecture

```
┌─────────────────────────────────────────────────────────────────────┐
│  AWS Account (us-east-1)                                           │
│                                                                     │
│  ┌──────────┐    ┌───────────┐    ┌───────────┐    ┌────────────┐  │
│  │ Step      │───▶│ AWS Batch │───▶│ AWS Batch │───▶│ AWS Batch  │  │
│  │ Functions │    │ Stage 1:  │    │ Stage 2:  │    │ Stage 3:   │  │
│  │ (orchest.)│    │ SRA+FASTQ │    │ STAR      │    │ DESeq2     │  │
│  └──────────┘    └─────┬─────┘    └─────┬─────┘    └─────┬──────┘  │
│                        │                │                 │         │
│                   ┌────▼────────────────▼─────────────────▼───┐     │
│                   │              Amazon S3                     │     │
│                   │  s3://atlas-pipeline-data/                │     │
│                   │  ├── fastq/                               │     │
│                   │  ├── star-index/                          │     │
│                   │  ├── counts/                              │     │
│                   │  ├── normalized/                          │     │
│                   │  └── logs/                                │     │
│                   └───────────────────────────────────────────┘     │
│                                                                     │
│  ┌───────────────┐  ┌──────────┐  ┌──────────────┐                 │
│  │ ECR (Docker   │  │ DynamoDB │  │ CloudWatch   │                 │
│  │  images)      │  │ (state)  │  │ (monitoring) │                 │
│  └───────────────┘  └──────────┘  └──────────────┘                 │
└─────────────────────────────────────────────────────────────────────┘
```

---

## 2. Pipeline Orchestration

### 2.1 Orchestrator: AWS Step Functions + AWS Batch

**AWS Step Functions** orchestrates the overall pipeline as a state machine:

1. **Manifest Generation** — A Lambda function queries NCBI SRA metadata (via Entrez API) for each of the 20 tissue types, filters for human/Illumina/paired-end/size criteria, and writes per-tissue sample manifests (SRR accession lists) to S3. Up to 400 accessions are sampled per tissue type to account for quality filtering downstream.

2. **Stage 1: Download & Convert** — An AWS Batch array job is submitted, one child job per SRA accession (~7,250 total). Each job runs `prefetch` followed by `fasterq-dump` in a Docker container.

3. **Stage 2: STAR Alignment** — Upon successful completion of each Stage 1 child, a dependent Stage 2 job is submitted (via Step Functions callback or Batch job dependency). Each job runs STAR alignment with `--quantMode GeneCounts`.

4. **Stage 3: DESeq2 Normalization** — After all Stage 2 jobs for a given tissue are complete, a single Stage 3 job per tissue collects count files and runs DESeq2 normalization. This is 20 jobs total.

### 2.2 Job Dependencies

```
Per-sample:  Stage1(SRRxxxxx) ──▶ Stage2(SRRxxxxx)
Per-tissue:  All Stage2(tissue_X) ──▶ Stage3(tissue_X)
```

- Stage 1 → Stage 2: One-to-one dependency. Modeled as AWS Batch job dependencies (`dependsOn`) or via Step Functions Map state with sequential stages.
- Stage 2 → Stage 3: Many-to-one fan-in. Step Functions waits for all alignments within a tissue to complete, then triggers normalization.

### 2.3 Parallelism

- **Stage 1**: Up to 200 concurrent download jobs (throttled to avoid NCBI rate limiting; NCBI recommends ≤3 requests/second per IP, but `prefetch` from the AWS-hosted SRA bucket is less restrictive). Use AWS Batch compute environment scaling policies.
- **Stage 2**: Up to 50–100 concurrent STAR jobs (limited by memory: each needs ~32 GB RAM). Constrained by Batch compute environment `maxvCpus`.
- **Stage 3**: 20 sequential normalization jobs (one per tissue), can run in parallel across tissues.

### 2.4 State Tracking

A **DynamoDB** table tracks per-sample state:

| Partition Key | Attributes |
|---|---|
| `SRR_accession` | `tissue`, `stage`, `status` (pending/running/success/failed/filtered), `mapping_rate`, `error_message`, `s3_paths`, `timestamps` |

Each container updates its row upon start, completion, or failure. This enables dashboards, retries, and auditing.

---

## 3. Resource Management

### 3.1 Container Images (ECR)

Three Docker images stored in Amazon ECR:

| Image | Contents | Base |
|---|---|---|
| `sra-tools` | SRA Toolkit 3.x (`prefetch`, `fasterq-dump`), `aws-cli`, `pigz` | Ubuntu 22.04 |
| `star-aligner` | STAR 2.7.11b, `samtools`, `aws-cli` | Ubuntu 22.04 |
| `deseq2` | R 4.3+, BiocManager, DESeq2, tximport, readr, dplyr, `aws-cli` | rocker/r-ver:4.3 |

### 3.2 Instance Sizing

| Stage | Instance Family | vCPUs | Memory | Local Storage | Rationale |
|---|---|---|---|---|---|
| Stage 1 (SRA) | `c6i.2xlarge` | 8 | 16 GB | 200 GB EBS gp3 | I/O-bound; `fasterq-dump` uses temp disk; moderate CPU for decompression |
| Stage 2 (STAR) | `r6i.4xlarge` | 16 | 128 GB | 500 GB EBS gp3 | STAR index ~31 GB in RAM; alignment is CPU+memory intensive; original SLURM used 180 GB / 12 cores |
| Stage 3 (DESeq2) | `r6i.xlarge` | 4 | 32 GB | 50 GB EBS gp3 | DESeq2 loads all count matrices per tissue (~200 samples); moderate memory |

**AWS Batch Compute Environments:**
- Managed compute environment with Spot Instances (up to 70% savings) for Stages 1 and 2, with on-demand fallback.
- `maxvCpus` set to 1,600 (≈100 × 16 vCPU STAR instances running concurrently).
- Spot interruption handling: Batch automatically retries on a new instance.

### 3.3 Storage

| Storage | Type | Size | Lifecycle |
|---|---|---|---|
| STAR genome index | S3 + EBS | ~31 GB | Persistent; built once |
| FASTQ files (intermediate) | S3 | ~50 TB uncompressed (gzip → ~17 TB) | Delete after Stage 2 success |
| SRA cache (intermediate) | EBS local | Per-job ~30 GB | Ephemeral with instance |
| Gene count files | S3 | ~500 MB total | Persistent |
| Normalized matrices | S3 | ~200 MB total | Persistent (final output) |
| Logs | S3 + CloudWatch | ~5 GB | Retain 90 days |

---

## 4. Detailed Stage Implementations

### 4.1 Stage 0: STAR Genome Index Generation (One-Time Setup)

Run once before the pipeline begins.

```bash
STAR --runMode genomeGenerate \
     --runThreadN 16 \
     --genomeDir /star_index \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.110.gtf \
     --limitGenomeGenerateRAM 168632691637
```

- Instance: `r6i.4xlarge` (128 GB RAM, 16 vCPUs). The original SLURM script allocated 180 GB, but 128 GB suffices with the `limitGenomeGenerateRAM` parameter.
- Runtime: ~1–2 hours.
- Output: Upload index directory (~31 GB) to `s3://atlas-pipeline-data/star-index/`.
- **The GTF annotations file must be included** (the original scripts omitted `--sjdbGTFfile`; it is required for `--quantMode GeneCounts`).

### 4.2 Stage 1: SRA Download and FASTQ Conversion

Per sample (`$SRR`):

```bash
# Download SRA file from NCBI's AWS-hosted bucket
prefetch --max-size 35G $SRR -O /scratch/sra/

# Convert to paired-end FASTQ (fasterq-dump replaces the older fastq-dump used in original scripts)
fasterq-dump --split-files --threads 8 --temp /scratch/tmp \
    /scratch/sra/$SRR/$SRR.sra -O /scratch/fastq/

# Compress FASTQ files
pigz -p 8 /scratch/fastq/${SRR}_1.fastq /scratch/fastq/${SRR}_2.fastq

# Upload to S3
aws s3 cp /scratch/fastq/${SRR}_1.fastq.gz s3://atlas-pipeline-data/fastq/${SRR}/
aws s3 cp /scratch/fastq/${SRR}_2.fastq.gz s3://atlas-pipeline-data/fastq/${SRR}/
```

- **Change from original scripts:** Uses `fasterq-dump` (multi-threaded) instead of `fastq-dump` for ~5x speed improvement. Adds `pigz` compression.
- Estimated time per sample: 10–30 minutes depending on file size (200 MB – 30 GB compressed SRA).

### 4.3 Stage 2: STAR Alignment

Per sample (`$SRR`):

```bash
# Download STAR index from S3 to local EBS (or use pre-cached AMI)
aws s3 sync s3://atlas-pipeline-data/star-index/ /scratch/star-index/

# Download FASTQ files
aws s3 cp s3://atlas-pipeline-data/fastq/${SRR}/${SRR}_1.fastq.gz /scratch/fastq/
aws s3 cp s3://atlas-pipeline-data/fastq/${SRR}/${SRR}_2.fastq.gz /scratch/fastq/

# Run STAR alignment with gene counting
STAR --runThreadN 12 \
     --genomeDir /scratch/star-index \
     --readFilesIn /scratch/fastq/${SRR}_1.fastq.gz /scratch/fastq/${SRR}_2.fastq.gz \
     --readFilesCommand zcat \
     --outSAMtype BAM SortedByCoordinate \
     --quantMode GeneCounts \
     --outFileNamePrefix /scratch/output/STAR_${SRR}_

# Extract mapping rate from STAR Log.final.out
MAPPING_RATE=$(grep "Uniquely mapped reads %" /scratch/output/STAR_${SRR}_Log.final.out | awk '{print $NF}' | tr -d '%')

# Quality gate: reject samples with <60% unique mapping rate
if (( $(echo "$MAPPING_RATE < 60" | bc -l) )); then
    echo "FILTERED: Low mapping rate ($MAPPING_RATE%)"
    # Update DynamoDB: status=filtered
    exit 0  # Graceful exit, not a failure
fi

# Upload gene counts to S3
aws s3 cp /scratch/output/STAR_${SRR}_ReadsPerGene.out.tab \
    s3://atlas-pipeline-data/counts/${TISSUE}/${SRR}_ReadsPerGene.out.tab

# Upload alignment log
aws s3 cp /scratch/output/STAR_${SRR}_Log.final.out \
    s3://atlas-pipeline-data/logs/star/${SRR}_Log.final.out
```

**Key differences from original SLURM scripts:**
- Adds `--quantMode GeneCounts` (the original `star.slurm` used solo-mode for single-cell; this pipeline is bulk RNA-seq).
- Adds `--readFilesCommand zcat` for compressed FASTQ input.
- Removes solo-mode parameters (`--soloCBwhitelist`, `--soloType`) — not applicable for bulk RNA-seq.
- Adds quality gate on mapping rate.

### 4.4 Stage 3: DESeq2 Normalization

Per tissue type:

```r
library(DESeq2)

# List all count files for this tissue
count_files <- list.files("counts/", pattern = "_ReadsPerGene.out.tab", full.names = TRUE)

# Read STAR GeneCounts (column 2 = unstranded counts)
read_star_counts <- function(f) {
  df <- read.table(f, header = FALSE, skip = 4,
                   col.names = c("gene_id", "unstranded", "sense", "antisense"))
  df[, c("gene_id", "unstranded")]
}

# Build count matrix
count_list <- lapply(count_files, read_star_counts)
count_matrix <- Reduce(function(a, b) merge(a, b, by = "gene_id"), count_list)
rownames(count_matrix) <- count_matrix$gene_id
count_matrix$gene_id <- NULL

# Sample metadata
col_data <- data.frame(
  sample = colnames(count_matrix),
  tissue = rep(TISSUE, ncol(count_matrix)),
  row.names = colnames(count_matrix)
)

# DESeq2 normalization (size factor estimation only, no differential expression)
dds <- DESeqDataSetFromMatrix(countData = count_matrix, colData = col_data, design = ~ 1)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

# Export
write.table(normalized_counts, file = paste0(TISSUE, "_normalized_counts.tsv"),
            sep = "\t", quote = FALSE, col.names = NA)
```

**Change from original scripts:** Uses STAR GeneCounts directly instead of Salmon/tximport. Uses `design = ~ 1` (no differential expression, only normalization).

---

## 5. STAR Index Distribution Strategy

The STAR genome index (~31 GB) must be available in RAM on every alignment worker. Several strategies:

### Recommended: Custom AMI with Pre-cached Index

1. Build the STAR index once (Stage 0).
2. Launch an EC2 instance, download the index to a local NVMe/EBS path, create an AMI snapshot.
3. Configure the AWS Batch compute environment to use this custom AMI.
4. On job start, the index is already on local disk — STAR loads it into RAM (~3 minutes).

**Advantages:** Eliminates per-job S3 download (~5 min), reduces data transfer costs, deterministic startup time.

**Alternative:** Use **Amazon FSx for Lustre** linked to the S3 bucket containing the index. All Batch workers mount FSx and read the index from a shared POSIX filesystem. This is simpler but adds ~$0.14/GB-month cost.

**Fallback:** Each job downloads from S3 at startup. At 31 GB × 7,250 jobs, this is ~225 TB of S3 GET traffic (~$20 in transfer within us-east-1, but adds 3–5 min latency per job).

### Recommendation

Use the **custom AMI** approach for production runs. For testing, direct S3 download is acceptable.

---

## 6. Data Flow and Intermediate Cleanup

```
NCBI SRA (AWS)                  S3 Bucket                       Final Output
     │                              │                                │
     ▼                              ▼                                ▼
  prefetch ──▶ .sra (local) ──▶ fasterq-dump ──▶ .fastq.gz ──▶ S3:fastq/
                 (delete)                           (delete)         │
                                                                     ▼
                              STAR index (S3/AMI) ──────────▶ STAR alignment
                                                                     │
                                                              ReadsPerGene.out.tab ──▶ S3:counts/
                                                              BAM (discard – not needed)
                                                                     │
                                                                     ▼
                                                              DESeq2 ──▶ S3:normalized/
```

### Cleanup Policy

| Data | When to delete | Method |
|---|---|---|
| Local SRA cache | After FASTQ conversion succeeds | Container script `rm` |
| Local FASTQ | After S3 upload verified | Container script `rm` |
| S3 FASTQ files | After STAR alignment succeeds | S3 Lifecycle rule (30-day expiry) or explicit delete in Step Functions |
| BAM files | Not uploaded; discarded on container | Container script (only gene counts are needed) |
| S3 count files | After DESeq2 completes | Retain permanently (small, useful for re-analysis) |
| Normalized matrices | Never | Final output |

**S3 Lifecycle Rules:** Set a lifecycle policy on `s3://atlas-pipeline-data/fastq/` to transition objects to Glacier after 30 days and delete after 90 days, as a safety net for intermediate cleanup.

---

## 7. Error Handling and Retry Strategy

### 7.1 Download Failures (Stage 1)

| Error | Handling |
|---|---|
| Network timeout / NCBI rate limit | Retry up to 3 times with exponential backoff (AWS Batch `attempts: 3`) |
| SRA file not found (accession removed) | Log as permanently failed; skip sample |
| Corrupted download | `vdb-validate` check after `prefetch`; retry if invalid |
| Disk full | Use `--max-size 35G` flag; skip oversized files |

### 7.2 Alignment Failures (Stage 2)

| Error | Handling |
|---|---|
| STAR out of memory | Should not occur with 128 GB instances; if it does, flag for manual review |
| STAR segfault / crash | Retry up to 2 times (AWS Batch `attempts: 2`); log as failed if persists |
| Low mapping rate (<60%) | Mark as `filtered` in DynamoDB; do not include in DESeq2 |
| Non-human data (very low mapping) | Captured by mapping rate filter; mapping rate <10% flagged as "likely non-human" |
| Spot interruption | AWS Batch automatically reschedules on new instance |

### 7.3 Normalization Failures (Stage 3)

| Error | Handling |
|---|---|
| Too few samples after filtering | If <50 samples pass QC for a tissue, log warning; still produce matrix |
| DESeq2 convergence issues | Unlikely with size-factor-only normalization; log and report |
| R out of memory | 32 GB sufficient for ~200 samples × ~60K genes; scale instance if needed |

### 7.4 Monitoring

- **CloudWatch Alarms:** Alert on >20% job failure rate per tissue, job queue depth stall, or Batch compute environment scaling failures.
- **CloudWatch Dashboard:** Track active jobs, completed/failed counts, average runtime per stage.
- **DynamoDB scan:** Lambda function runs hourly to report pipeline progress by tissue type.

---

## 8. Quality Filtering

### 8.1 Pre-alignment Filters (Metadata-Level)

Applied during manifest generation (Lambda/Step Functions):
- Organism: Homo sapiens (NCBI taxonomy ID 9606)
- Platform: Illumina
- Layout: PAIRED
- File size: 200 MB – 30 GB (compressed SRA)
- Exclude known problematic BioProjects (manually curated blocklist)

### 8.2 Post-alignment Filters (Data-Level)

Applied after STAR alignment (within Stage 2 container):

| Metric | Threshold | Action |
|---|---|---|
| Uniquely mapped reads % | < 60% | Exclude from normalization |
| % reads mapped to too many loci | > 20% | Flag for review |
| Number of input reads | < 1 million | Exclude (insufficient depth) |
| % of reads unmapped: too short | > 30% | Flag potential adapter contamination |

### 8.3 Sample Counts

- 400 samples queried per tissue (8,000 total)
- ~10% expected download failures → 360 per tissue
- ~20% expected quality filtering → 280 per tissue passing
- Target: 100–200 high-quality samples per tissue for DESeq2
- Sufficient margin for the 20 tissue types

---

## 9. Cost Estimation

### 9.1 Compute Costs

| Stage | Instance | Spot $/hr | Time/sample | Samples | Total Hours | Cost |
|---|---|---|---|---|---|---|
| Stage 0 (Index) | r6i.4xlarge | $0.30 | 2 hrs | 1 | 2 | $0.60 |
| Stage 1 (SRA) | c6i.2xlarge | $0.10 | 0.33 hrs (20 min avg) | 7,250 | 2,393 | $239 |
| Stage 2 (STAR) | r6i.4xlarge | $0.30 | 0.5 hrs (30 min avg) | 7,250 | 3,625 | $1,088 |
| Stage 3 (DESeq2) | r6i.xlarge | $0.08 | 0.5 hrs | 20 | 10 | $0.80 |
| **Compute Total** | | | | | **6,030** | **~$1,330** |

### 9.2 Storage Costs

| Storage | Size | Duration | Monthly Rate | Cost |
|---|---|---|---|---|
| S3: FASTQ (intermediate) | 50 TB | 1 month | $0.023/GB | $1,150 |
| S3: Index | 31 GB | 3 months | $0.023/GB | $2 |
| S3: Counts + Normalized | 1 GB | Permanent | $0.023/GB | <$1 |
| EBS (gp3) per instance | ~500 GB × 100 concurrent | Peak | $0.08/GB-mo | ~$130 |
| **Storage Total** | | | | **~$1,280** |

### 9.3 Other Costs

| Service | Estimate |
|---|---|
| S3 API requests (PUTs, GETs) | ~$50 |
| Data transfer (within us-east-1) | $0 |
| Step Functions (state transitions) | ~$5 |
| DynamoDB (on-demand) | ~$10 |
| CloudWatch Logs | ~$20 |
| ECR storage | <$5 |
| **Other Total** | **~$90** |

### 9.4 Grand Total

| Category | Cost |
|---|---|
| Compute (Spot) | $1,330 |
| Storage | $1,280 |
| Other | $90 |
| **Total** | **~$2,700** |

With on-demand instances instead of Spot, compute would be ~$4,400, bringing the total to ~$5,770.

**Cost optimization levers:**
- Aggressive FASTQ cleanup (delete immediately after alignment, not after 30 days) saves ~$1,100 in S3 storage.
- Using gzip-compressed FASTQ in S3 reduces storage to ~17 TB ($391/month).
- Graviton instances (r7g family) offer ~20% better price-performance.

---

## 10. Testing Approach

### 10.1 Unit Testing (Day 1–2)

- **Single sample end-to-end:** Process 1 known-good SRA accession through all three stages manually on a single EC2 instance.
- Verify: FASTQ file integrity, STAR output files (BAM, ReadsPerGene.out.tab, Log.final.out), DESeq2 normalized output format.
- Compare STAR output metrics against published baselines for the same sample.

### 10.2 Integration Testing (Day 3–5)

- **10 samples, 2 tissues (5 per tissue):** Deploy full Step Functions + AWS Batch infrastructure via CloudFormation/CDK.
- Test: Job dependencies fire correctly, DynamoDB state tracking works, S3 paths are correct, cleanup runs.
- Include 1–2 known-bad samples (e.g., a non-human accession) to verify error handling and quality filtering.
- Validate DESeq2 output: correct number of genes, reasonable size factor estimates.

### 10.3 Scale Testing (Day 6–8)

- **100 samples, 4 tissues (25 per tissue):** Test at 1.5% scale.
- Monitor: Spot interruption recovery, concurrent job limits, S3 throughput, CloudWatch dashboards.
- Measure actual runtime per stage; refine cost estimates.
- Verify FASTQ cleanup lifecycle triggers correctly.

### 10.4 Full Run (Day 9+)

- Submit all ~7,250 samples across 20 tissues.
- Ramp concurrency gradually: start with 20 concurrent, increase to 100 over 2 hours.
- Monitor failure rates per tissue; pause if >30% failures detected.
- Expected wall-clock time: 24–48 hours with 100 concurrent alignment jobs.

### 10.5 Output Validation

- For each tissue: confirm 100–200 samples in normalized matrix.
- Spot-check gene expression of housekeeping genes (GAPDH, ACTB) — should show consistent high expression across tissues.
- Cross-reference a subset of results with published GTEx expression values for the same tissues.
- Verify all 20 TSV files are present and well-formed.

---

## 11. Infrastructure as Code

Deploy with **AWS CDK** (TypeScript) or **CloudFormation**:

```
cdk/
├── lib/
│   ├── batch-stack.ts          # Compute environments, job definitions, job queues
│   ├── storage-stack.ts        # S3 buckets, lifecycle rules
│   ├── orchestration-stack.ts  # Step Functions state machine
│   ├── monitoring-stack.ts     # CloudWatch dashboards, alarms, SNS topics
│   ├── networking-stack.ts     # VPC, subnets, security groups
│   └── state-stack.ts          # DynamoDB table
├── docker/
│   ├── sra-tools/Dockerfile
│   ├── star-aligner/Dockerfile
│   └── deseq2/Dockerfile
└── scripts/
    ├── generate-manifests.py   # Query NCBI Entrez for SRR accessions
    ├── stage1-sra.sh           # Container entrypoint for download+convert
    ├── stage2-star.sh          # Container entrypoint for alignment
    └── stage3-deseq2.R         # Container entrypoint for normalization
```

---

## 12. Security Analysis

### 12.1 Attack Surface Assessment

#### Network Exposure

| Surface | Risk | Mitigation |
|---|---|---|
| **NCBI SRA download (outbound)** | Man-in-the-middle on SRA data; data integrity compromise | Use HTTPS for SRA Toolkit (`prefetch` uses HTTPS by default when accessing AWS-hosted SRA). Validate downloads with `vdb-validate`. |
| **AWS Batch compute instances** | Unnecessary inbound access | Deploy Batch compute in **private subnets** with no public IPs. Use NAT Gateway or VPC endpoints for outbound S3/ECR/DynamoDB/CloudWatch access. No SSH access enabled by default. |
| **S3 bucket** | Public exposure of pipeline data | Block all public access (`BlockPublicAcls`, `BlockPublicPolicy`, `IgnorePublicAcls`, `RestrictPublicBuckets`). Enforce bucket policy requiring `aws:SecureTransport`. |
| **ECR repositories** | Unauthorized image pull/push | Private repositories with resource-based policies limiting access to the pipeline's AWS account. Enable image scanning for CVEs. |
| **DynamoDB table** | Unauthorized read/write of pipeline state | Access restricted via IAM roles; no public endpoint. Enable encryption at rest. |

#### Compute Isolation

| Concern | Mitigation |
|---|---|
| Container escape | AWS Batch uses ECS/Fargate. For higher isolation, use **Fargate** launch type (each task runs in its own micro-VM). If using EC2 launch type, use Amazon Linux 2023 with latest patches. |
| Shared tenancy (Spot instances) | Use `dedicated` tenancy if processing sensitive derived data. For public SRA data, default shared tenancy is acceptable. |
| Malicious SRA content | SRA files are binary-formatted sequencing data; attack surface is limited to SRA Toolkit and STAR parser vulnerabilities. Use pinned, up-to-date tool versions in Docker images. |

### 12.2 Authentication and Access Control

#### IAM Roles (Principle of Least Privilege)

| Role | Permissions | Notes |
|---|---|---|
| `BatchServiceRole` | AWS-managed `AWSBatchServiceRole` | Allows Batch to manage EC2/ECS resources |
| `Stage1TaskRole` | `s3:PutObject` on `s3://atlas-pipeline-data/fastq/*`, `s3:PutObject` on `logs/*`, `dynamodb:UpdateItem` on state table | **No read access to counts/normalized data.** No access to other S3 buckets. |
| `Stage2TaskRole` | `s3:GetObject` on `fastq/*` and `star-index/*`, `s3:PutObject` on `counts/*` and `logs/*`, `dynamodb:UpdateItem` | Read FASTQ + index, write counts. Cannot modify FASTQ or index. |
| `Stage3TaskRole` | `s3:GetObject` on `counts/*`, `s3:PutObject` on `normalized/*` and `logs/*`, `dynamodb:UpdateItem` | Read counts, write normalized. No FASTQ access. |
| `StepFunctionsRole` | `batch:SubmitJob`, `batch:DescribeJobs`, `dynamodb:Query`, `lambda:InvokeFunction` | Orchestration only; no direct S3 data access. |
| `ManifestLambdaRole` | `s3:PutObject` on `manifests/*`, outbound HTTPS to NCBI API | No access to pipeline data. |

**Key controls:**
- Each stage's task role is narrowly scoped — a compromised Stage 1 container cannot read alignment results.
- No IAM users or long-lived access keys; all access is via IAM roles assumed by services.
- Enable **IAM Access Analyzer** to detect overly permissive policies.

#### NCBI API Access

- `prefetch` accesses the SRA public bucket (`s3://sra-pub-run-odp`) — no credentials needed for public data.
- NCBI Entrez API for metadata queries: use an API key stored in **AWS Secrets Manager**, not hardcoded in Lambda. NCBI API keys are free but increase rate limits from 3 to 10 requests/second.

### 12.3 Data Protection

#### Confidentiality

| Aspect | Implementation |
|---|---|
| **Data at rest** | S3 default encryption (SSE-S3 or SSE-KMS with customer-managed key). DynamoDB encryption at rest (AWS-managed key). EBS encryption enabled on all Batch compute instances. |
| **Data in transit** | All S3 access via HTTPS (enforce via bucket policy `aws:SecureTransport`). VPC endpoints for S3/DynamoDB eliminate internet transit. ECR pulled over HTTPS. |
| **Sensitive data exposure** | The input data (SRA) is public. However, derived data (expression matrices) could reveal population-level health patterns. Treat normalized matrices as **internal-only** until publication. Apply S3 bucket policy restricting access to specific IAM principals. |

#### Integrity

| Aspect | Implementation |
|---|---|
| **Download integrity** | `vdb-validate` after `prefetch` to verify SRA file checksums. Retry on checksum mismatch. |
| **S3 object integrity** | Enable S3 Object Lock (governance mode) on `normalized/` prefix to prevent accidental deletion or overwrite of final outputs. Enable S3 versioning on the entire bucket. |
| **Container image integrity** | Pin Docker base images by digest (not tag). Enable ECR image immutability to prevent tag reassignment. Scan images with ECR native scanning. |
| **Pipeline reproducibility** | Tag all Docker images with pipeline version. Record exact tool versions, reference genome Ensembl release, and GTF version in a `pipeline_manifest.json` stored alongside outputs. |

#### Availability

| Aspect | Implementation |
|---|---|
| **Spot interruption** | AWS Batch retries automatically. DynamoDB state tracking ensures no duplicate processing. Idempotent container scripts (check if output already exists in S3 before re-processing). |
| **S3 durability** | 99.999999999% (11 nines). No additional backup needed. |
| **Cross-region DR** | Not required for this research workload. Enable S3 Cross-Region Replication if the atlas becomes a production resource. |

### 12.4 Accountability and Auditing

| Requirement | Implementation |
|---|---|
| **API audit trail** | Enable **AWS CloudTrail** for all management events. Enable data events for S3 on the pipeline bucket (logs every GetObject/PutObject). |
| **Job audit trail** | DynamoDB state table with timestamps for every state transition. CloudWatch Logs with 90-day retention for all container stdout/stderr. |
| **Cost attribution** | Tag all resources with `Project: TranscriptomicsAtlas`, `Stage: 1/2/3`, `Tissue: <name>`. Enable AWS Cost Explorer with tag-based cost allocation. |
| **Change control** | All infrastructure defined in CDK/CloudFormation (version-controlled in Git). No manual console changes. |

### 12.5 Compliance Considerations

| Concern | Assessment |
|---|---|
| **Human subjects data** | SRA data used here is publicly available with open consent. However, some SRA accessions may be under dbGaP restricted access. **The manifest generation step must filter to only `public` access status** (verified via Entrez query filter `access=public`). |
| **GDPR / personal data** | Raw sequencing reads are not directly identifiable, but could theoretically be used for re-identification. Since we only retain gene-level counts (not reads), and discard BAM/FASTQ after processing, the re-identification risk is minimal. |
| **HIPAA** | Not applicable — no protected health information. Public SRA data is de-identified by submitters. |
| **Data sovereignty** | All processing in us-east-1. No cross-border transfer issues for US-hosted public data. If the team is EU-based, note that results stored in S3 us-east-1 are subject to US jurisdiction. Consider eu-west-1 deployment for EU compliance if needed. |

### 12.6 Security Recommendations Summary

1. **Deploy in private subnets** with VPC endpoints for S3, ECR, DynamoDB, and CloudWatch — no direct internet access from compute instances (use NAT Gateway only for NCBI SRA downloads).
2. **Enforce least-privilege IAM** with separate task roles per stage; no shared credentials.
3. **Enable encryption everywhere**: S3 (SSE-KMS), EBS, DynamoDB at rest; HTTPS in transit.
4. **Enable CloudTrail** with S3 data events for full audit trail.
5. **Block public S3 access** at the account level (S3 Block Public Access).
6. **Pin and scan Docker images** — do not use `latest` tags; scan for CVEs before deployment.
7. **Store NCBI API key in Secrets Manager**, not in environment variables or code.
8. **Validate download integrity** with `vdb-validate` before proceeding to alignment.
9. **Enable S3 Object Lock** on final output prefix to protect against accidental deletion.
10. **Filter for `access=public`** in SRA metadata queries to avoid inadvertently processing restricted-access (dbGaP) data, which would require a Data Access Committee approval and separate security controls.
11. **Rotate and audit** — periodically review IAM policies with Access Analyzer; rotate any API keys; review CloudTrail logs for anomalous access patterns.
12. **Tag all resources** for cost accountability and incident response scoping.

---

## 13. Operational Runbook

### 13.1 Pre-flight Checklist

- [ ] CDK/CloudFormation stack deployed and validated
- [ ] Docker images built, scanned, and pushed to ECR
- [ ] STAR genome index built and uploaded to S3
- [ ] Custom AMI created with cached STAR index (if using AMI approach)
- [ ] DynamoDB state table created
- [ ] Sample manifests generated for all 20 tissues
- [ ] CloudWatch alarms configured (SNS topic with email notification)
- [ ] Integration test passed (10 samples, 2 tissues)
- [ ] S3 lifecycle rules configured for intermediate cleanup
- [ ] CloudTrail enabled with S3 data events
- [ ] IAM policies reviewed with Access Analyzer

### 13.2 Monitoring During Execution

- **CloudWatch Dashboard:** Jobs running, completed, failed per stage and tissue.
- **DynamoDB scan (hourly Lambda):** Progress report — samples completed per tissue, current failure rate.
- **Cost Explorer:** Daily cost check against budget ($2,700 target).
- **Batch console:** Queue depth, compute environment utilization, Spot interruption rate.

### 13.3 Post-Execution

- Verify all 20 normalized TSV files exist in `s3://atlas-pipeline-data/normalized/`.
- Run validation script: check gene count, sample count per tissue, housekeeping gene expression.
- Export DynamoDB state table to S3 as a processing audit log.
- Trigger S3 lifecycle rules to clean up FASTQ intermediates.
- Generate final cost report from Cost Explorer.
- Archive pipeline configuration (CDK code, Docker images, manifest files) alongside results.

---

## 14. Timeline

| Day | Activity |
|---|---|
| 1–2 | Set up AWS infrastructure (CDK), build Docker images, generate STAR index |
| 3–4 | Single-sample testing, debug container scripts |
| 5–6 | Integration test (10 samples), fix issues |
| 7–8 | Scale test (100 samples), tune concurrency and Spot settings |
| 9–10 | Full pipeline run (~7,250 samples) |
| 11–12 | Output validation, quality review, cost reconciliation |
| 13 | Documentation, cleanup, archive |
