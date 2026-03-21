# Merged Plan

## AWS-Based RNA-seq Pipeline for Building a Human Transcriptomics Atlas

---

## 1. Architecture Overview

The pipeline processes ~7,250 SRA RNA-seq samples across 20 human tissue types through three stages: **Download/Convert**, **STAR Alignment**, and **DESeq2 Normalization**, producing per-tissue normalized gene expression matrices. All resources are deployed in **us-east-1** (co-located with NCBI SRA data on S3).

### High-Level Architecture

```
┌─────────────────────────────────────────────────────────────────────┐
│                        AWS Step Functions                           │
│              (per-tissue-type state machine)                        │
│                                                                     │
│  ┌──────────┐     ┌──────────────┐     ┌─────────────────────┐     │
│  │ Stage 1:  │────▶│  Stage 2:     │────▶│  Stage 3:           │     │
│  │ Download  │     │  Alignment   │     │  Normalization      │     │
│  │ + Convert │     │  (STAR)      │     │  (DESeq2)           │     │
│  │ [Batch]   │     │  [Batch]     │     │  [Batch]            │     │
│  └──────────┘     └──────────────┘     └─────────────────────┘     │
│       │                  │                        │                  │
│       ▼                  ▼                        ▼                  │
│  ┌──────────────────────────────────────────────────────────┐      │
│  │                    Amazon S3                              │      │
│  │  s3://atlas-pipeline-{account-id}/                        │      │
│  │    fastq/ | counts/ | normalized/ | logs/ | index/        │      │
│  └──────────────────────────────────────────────────────────┘      │
└─────────────────────────────────────────────────────────────────────┘
```

### AWS Services Used

| Service | Role | Rationale |
|---|---|---|
| **AWS Batch** | Managed job scheduling on EC2 (Spot + On-Demand) | Elastic scaling with Spot support; handles retries natively |
| **AWS Step Functions** | Workflow orchestration, state management, retries | Durable state; survives orchestrator crashes unlike Python scripts [Source: critical-review] |
| **Amazon S3** | Persistent storage for all input/output/intermediate data | Durable, cost-effective; in-region with SRA data |
| **Amazon ECR** | Private container registry for pipeline Docker images | Secure, private image hosting with vulnerability scanning [Source: security] |
| **AWS CloudWatch** | Logging, metrics, alerting | Centralized observability |
| **AWS IAM** | Fine-grained, per-stage access control | Least-privilege security [Source: security] |
| **Amazon DynamoDB** | Sample tracking and status database | Enables resumability and auditing [Source: maintainability] |
| **VPC Endpoints** | Private network paths to S3, ECR, DynamoDB | Avoids NAT Gateway costs for AWS service traffic [Source: security] |

### Design Principles

1. **Each stage is an independent, containerized module** with a clear input/output contract (input path → output path on S3). [Source: maintainability]
2. **Per-sample parallelism** for Stages 1–2; per-tissue aggregation for Stage 3.
3. **Stateless workers**: All state lives in S3 and DynamoDB; workers can be terminated and retried without corruption.
4. **Fail-forward**: Individual sample failures are logged and skipped; the pipeline continues processing remaining samples.
5. **Least-privilege security**: Each stage has its own IAM role with only the permissions it needs. [Source: security]

### Devil's Advocate: Why Not Nextflow? [Source: critical-review]

**Consideration**: Nextflow with AWS Batch integration is a proven pattern for genomics — it handles retries, dependency management, and container orchestration natively. The nf-core/rnaseq pipeline is production-tested.

**Decision**: Use **AWS Step Functions + Batch** as the primary orchestrator.

**Rationale**: (1) Nextflow introduces a runtime dependency and requires Nextflow expertise. (2) Step Functions provide durable state that survives orchestrator crashes. (3) Our pipeline is a simple 3-stage DAG, not a complex workflow graph where Nextflow's DSL2 excels. (4) Step Functions integrate natively with AWS Batch, DynamoDB, and Lambda. (5) If the team has Nextflow experience and wants portability to other cloud providers, Nextflow is a viable alternative — the container logic is identical in either case.

---

## 2. Pipeline Orchestration

### 2.1 Workflow Engine: AWS Step Functions

Each tissue type is processed as an independent Step Functions state machine execution, enabling parallelism across tissues while maintaining sequential dependencies within each tissue.

**State Machine per Tissue:**

```
StartExecution
  │
  ├─▶ PrepareManifest (Lambda)
  │     - Query SRA metadata via Entrez/BigQuery for this tissue
  │     - Write per-tissue sample manifest to S3 and DynamoDB
  │
  ├─▶ BuildSTARIndex (AWS Batch, single job) [if not cached]
  │     - Download reference FASTA + GTF from Ensembl
  │     - Run STAR --runMode genomeGenerate
  │     - Upload index to S3; create EBS snapshot
  │
  ├─▶ Map State: ProcessSamples (max concurrency = 50)
  │     │
  │     ├─▶ Stage1_Download (AWS Batch job)
  │     │     - prefetch + fasterq-dump → FASTQ
  │     │     - Upload compressed FASTQ to S3
  │     │     - Record status in DynamoDB
  │     │
  │     ├─▶ Stage2_Alignment (AWS Batch job)
  │     │     - STAR alignment with --quantMode GeneCounts
  │     │     - Upload ReadsPerGene.out.tab + Log.final.out to S3
  │     │     - Record metrics in DynamoDB
  │     │
  │     └─▶ QualityGate (Lambda)
  │           - Check uniquely mapped reads rate >= 60%
  │           - Check total mapped >= 70%
  │           - Check input reads >= 5,000,000
  │           - Mark sample as PASS or FAIL in DynamoDB
  │
  ├─▶ FilterSamples (Lambda)
  │     - Select top 100–200 PASS samples per tissue
  │     - Write final sample list to S3
  │
  ├─▶ Stage3_Normalization (AWS Batch job)
  │     - DESeq2 size-factor normalization on all passing samples
  │     - Write normalized TSV and size factors to S3
  │
  └─▶ Cleanup (Lambda)
        - Delete intermediate FASTQ files from S3
        - Generate per-tissue summary report
```

### 2.2 Parallelism Model

- **Cross-tissue parallelism**: All 20 tissue pipelines run concurrently as independent Step Functions executions.
- **Within-tissue parallelism**: Step Functions Map state processes up to 50 samples concurrently per tissue type. AWS Batch manages the actual EC2 fleet capacity.
- **Total peak concurrency**: With 20 tissues × up to 50 concurrent samples, up to 1,000 jobs can be in flight simultaneously, bounded by Batch compute environment maxvCpus.

### 2.3 Per-Sample Stage Chaining [Source: performance]

Instead of waiting for all Stage 1 jobs to finish before starting Stage 2, the Step Functions Map state processes each sample sequentially through Stages 1→2→QualityGate. This means Stage 2 for sample A begins as soon as Stage 1 for sample A completes, while Stage 1 for sample B may still be running. This overlaps stages and reduces wall-clock time by ~30%.

### 2.4 Job Dependencies

| Dependency | Mechanism |
|---|---|
| Stage 2 depends on Stage 1 (per sample) | Step Functions sequential states within Map iteration |
| Stage 3 depends on all Stage 2 jobs (per tissue) | Step Functions waits for Map state completion |
| Cross-tissue independence | Separate Step Functions executions |
| STAR index must exist before Stage 2 | Conditional check in state machine (build if not cached) |

### 2.5 Sample Tracking [Source: maintainability]

A DynamoDB table `atlas-sample-tracker` records per-sample state:

| Column | Type | Description |
|---|---|---|
| `sample_id` (PK) | String | SRA accession (e.g., SRR13696760) |
| `tissue` (GSI) | String | Tissue type |
| `stage1_status` | String | PENDING / SUCCESS / FAILED |
| `stage2_status` | String | PENDING / SUCCESS / FAILED / SKIPPED |
| `mapping_rate` | Number | Uniquely mapped read percentage |
| `total_reads` | Number | Number of input reads |
| `assigned_counts` | Number | Sum of gene counts |
| `qc_pass` | Boolean | Whether sample passed quality gate |
| `stage3_included` | Boolean | Whether included in normalization |
| `error_message` | String | Last error if any |
| `updated_at` | Number | Epoch timestamp |

This table enables:
- **Resumability**: Re-running the pipeline skips already-completed samples (idempotency check at start of each stage) [Source: maintainability]
- **Monitoring**: Query for failure rates per tissue
- **Auditing**: Trace exactly which samples contributed to each tissue matrix
- **Circuit breaker**: If >50% of samples for a tissue fail, pause processing and alert [Source: critical-review]

---

## 3. Container Definitions

### 3.1 Module 1: `sra-download` Container (Stage 1)

**Base image**: `ubuntu:22.04` with SRA Toolkit 3.0+

**Interface** [Source: maintainability]:
- Input env vars: `SAMPLE_ID`, `TISSUE`, `S3_BUCKET`
- Output: `s3://{bucket}/fastq/{tissue}/{sample_id}/{sample_id}_1.fastq.gz`, `..._2.fastq.gz`

**Dockerfile** [Source: security]:
```dockerfile
FROM ubuntu:22.04@sha256:<pinned-digest>
RUN apt-get update && apt-get install -y wget pigz && \
    wget https://ftp-trace.ncbi.nlm.nih.gov/sra/sdk/3.0.7/sratoolkit.3.0.7-ubuntu64.tar.gz && \
    tar xzf sratoolkit.3.0.7-ubuntu64.tar.gz && \
    cp sratoolkit.3.0.7-ubuntu64/bin/* /usr/local/bin/ && \
    rm -rf sratoolkit.3.0.7-ubuntu64*
RUN apt-get install -y awscli && apt-get clean
RUN mkdir -p /root/.ncbi && \
    printf '/LIBS/GUID = "%s"\n/libs/cloud/report_instance_identity = "true"\n/libs/cloud/accept_aws_charges = "true"\n' \
    "$(cat /proc/sys/kernel/random/uuid)" > /root/.ncbi/user-settings.mkfg
COPY download_and_convert.sh /opt/
ENTRYPOINT ["/opt/download_and_convert.sh"]
```

**Script logic**:
```bash
#!/bin/bash
set -euo pipefail

SRR_ID="$1"
TISSUE="$2"
SCRATCH="/scratch/${SRR_ID}"
S3_BUCKET="${S3_BUCKET:-s3://atlas-pipeline}"
mkdir -p "$SCRATCH/tmp" "$SCRATCH/fastq"

echo "{\"stage\":\"download\",\"sample_id\":\"${SRR_ID}\",\"tissue\":\"${TISSUE}\",\"status\":\"started\",\"timestamp\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\"}"

# Validate SRR ID format (security: prevent injection) [Source: security]
if ! [[ "$SRR_ID" =~ ^SRR[0-9]{6,10}$ ]]; then
    echo "ERROR: Invalid SRR ID format: $SRR_ID" >&2
    exit 1
fi

# Check for existing output (idempotency) [Source: maintainability]
if aws s3 ls "${S3_BUCKET}/fastq/${TISSUE}/${SRR_ID}/${SRR_ID}_1.fastq.gz" &>/dev/null; then
    echo "{\"stage\":\"download\",\"sample_id\":\"${SRR_ID}\",\"status\":\"skipped\",\"reason\":\"output_exists\"}"
    exit 0
fi

# PRIMARY: Try S3 direct access (bypasses NCBI API throttling entirely) [Source: critical-review]
SRA_S3_PATH="s3://sra-pub-run-odp/sra/${SRR_ID}/${SRR_ID}"
if aws s3 ls "$SRA_S3_PATH" &>/dev/null; then
    echo "Downloading from S3 direct access (no NCBI API throttling)"
    aws s3 cp "$SRA_S3_PATH" "$SCRATCH/sra/${SRR_ID}/${SRR_ID}.sra"
else
    # FALLBACK: Use prefetch via NCBI API
    echo "S3 direct access unavailable, falling back to prefetch"
    prefetch "$SRR_ID" --max-size 35G --output-directory "$SCRATCH/sra/" \
        2>&1 | tee "$SCRATCH/prefetch.log"
fi

# Convert to FASTQ (paired-end, split files)
# Using fasterq-dump (multi-threaded) instead of fastq-dump from HPC scripts
fasterq-dump "$SCRATCH/sra/${SRR_ID}/${SRR_ID}.sra" \
    --split-files \
    --threads $(nproc) \
    --temp "$SCRATCH/tmp" \
    --outdir "$SCRATCH/fastq/" \
    2>&1 | tee "$SCRATCH/fasterq.log"

# Verify paired-end output [Source: critical-review]
if [ ! -f "$SCRATCH/fastq/${SRR_ID}_1.fastq" ] || [ ! -f "$SCRATCH/fastq/${SRR_ID}_2.fastq" ]; then
    echo "ERROR: Expected paired-end FASTQ files not produced. Sample may be single-end." >&2
    exit 1
fi

# Compress FASTQ files
pigz -p $(nproc) "$SCRATCH/fastq/${SRR_ID}_1.fastq"
pigz -p $(nproc) "$SCRATCH/fastq/${SRR_ID}_2.fastq"

# Upload to S3
aws s3 cp "$SCRATCH/fastq/${SRR_ID}_1.fastq.gz" "${S3_BUCKET}/fastq/${TISSUE}/${SRR_ID}/${SRR_ID}_1.fastq.gz"
aws s3 cp "$SCRATCH/fastq/${SRR_ID}_2.fastq.gz" "${S3_BUCKET}/fastq/${TISSUE}/${SRR_ID}/${SRR_ID}_2.fastq.gz"
aws s3 cp "$SCRATCH/prefetch.log" "${S3_BUCKET}/logs/${TISSUE}/${SRR_ID}/prefetch.log"

echo "{\"stage\":\"download\",\"sample_id\":\"${SRR_ID}\",\"status\":\"success\",\"timestamp\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\"}"
```

### 3.2 Module 2: `star-align` Container (Stage 2)

**Base image**: Custom image with STAR 2.7.11b

**Interface**:
- Input env vars: `SAMPLE_ID`, `TISSUE`, `S3_BUCKET`, `S3_INDEX_PATH`
- Output: `s3://{bucket}/counts/{tissue}/{sample_id}/ReadsPerGene.out.tab`, `Log.final.out`

**Dockerfile** [Source: security]:
```dockerfile
FROM ubuntu:22.04@sha256:<pinned-digest>
RUN apt-get update && apt-get install -y wget build-essential awscli && \
    wget https://github.com/alexdobin/STAR/archive/2.7.11b.tar.gz && \
    tar xzf 2.7.11b.tar.gz && \
    cd STAR-2.7.11b/source && make STAR && \
    cp STAR /usr/local/bin/ && \
    cd / && rm -rf STAR-2.7.11b* && \
    apt-get clean
COPY align.sh /opt/
ENTRYPOINT ["/opt/align.sh"]
```

**Script logic**:
```bash
#!/bin/bash
set -euo pipefail

SRR_ID="$1"
TISSUE="$2"
SCRATCH="/scratch"
INDEX_DIR="/data/star-index"   # Mounted from EBS snapshot [Source: performance]
S3_BUCKET="${S3_BUCKET:-s3://atlas-pipeline}"

mkdir -p "$SCRATCH/fastq" "$SCRATCH/star_out" "$SCRATCH/star_tmp"

# Validate SRR ID format [Source: security]
if ! [[ "$SRR_ID" =~ ^SRR[0-9]{6,10}$ ]]; then
    echo "ERROR: Invalid SRR ID format: $SRR_ID" >&2
    exit 1
fi

# Check for existing output (idempotency) [Source: maintainability]
if aws s3 ls "${S3_BUCKET}/counts/${TISSUE}/${SRR_ID}/ReadsPerGene.out.tab" &>/dev/null; then
    echo "{\"stage\":\"alignment\",\"sample_id\":\"${SRR_ID}\",\"status\":\"skipped\",\"reason\":\"output_exists\"}"
    exit 0
fi

# If index not on local EBS snapshot, download from S3 [Source: performance]
if [ ! -f "$INDEX_DIR/SA" ]; then
    mkdir -p "$INDEX_DIR"
    echo "Downloading STAR index from S3..."
    aws s3 sync "${S3_INDEX_PATH:-${S3_BUCKET}/index/star_grch38/}" "$INDEX_DIR/"
fi

# Download compressed FASTQs from S3
aws s3 cp "${S3_BUCKET}/fastq/${TISSUE}/${SRR_ID}/${SRR_ID}_1.fastq.gz" "$SCRATCH/fastq/"
aws s3 cp "${S3_BUCKET}/fastq/${TISSUE}/${SRR_ID}/${SRR_ID}_2.fastq.gz" "$SCRATCH/fastq/"

# Run STAR alignment with gene counting
# CRITICAL: Using --quantMode GeneCounts for bulk RNA-seq (NOT --soloType from HPC scripts)
# CRITICAL: GTF annotation must be included at index build time for GeneCounts to work
# Using --outSAMtype None to skip BAM generation (we only need gene counts) [Source: performance]
STAR --runThreadN $(nproc) \
     --genomeDir "$INDEX_DIR" \
     --readFilesIn "$SCRATCH/fastq/${SRR_ID}_1.fastq.gz" "$SCRATCH/fastq/${SRR_ID}_2.fastq.gz" \
     --readFilesCommand zcat \
     --quantMode GeneCounts \
     --outSAMtype None \
     --outTmpDir "$SCRATCH/star_tmp" \
     --outFileNamePrefix "$SCRATCH/star_out/${SRR_ID}_"

# Upload counts and logs to S3
aws s3 cp "$SCRATCH/star_out/${SRR_ID}_ReadsPerGene.out.tab" \
    "${S3_BUCKET}/counts/${TISSUE}/${SRR_ID}/ReadsPerGene.out.tab"
aws s3 cp "$SCRATCH/star_out/${SRR_ID}_Log.final.out" \
    "${S3_BUCKET}/logs/${TISSUE}/${SRR_ID}/Log.final.out"

# Extract and report QC metrics as structured JSON [Source: maintainability]
UNIQUE_PCT=$(grep "Uniquely mapped reads %" "$SCRATCH/star_out/${SRR_ID}_Log.final.out" | awk '{print $NF}' | tr -d '%')
TOTAL_READS=$(grep "Number of input reads" "$SCRATCH/star_out/${SRR_ID}_Log.final.out" | awk '{print $NF}')
echo "{\"stage\":\"alignment\",\"sample_id\":\"${SRR_ID}\",\"tissue\":\"${TISSUE}\",\"unique_mapped_pct\":${UNIQUE_PCT},\"total_reads\":${TOTAL_READS},\"status\":\"success\",\"timestamp\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\"}"
```

**Critical corrections from HPC scripts** [Source: critical-review]:
1. The existing `star.slurm` uses `--soloType CB_UMI_Simple` (single-cell mode). For bulk RNA-seq, we use `--quantMode GeneCounts`.
2. The existing `star_index.slurm` omits `--sjdbGTFfile`. The GTF must be provided at index build time for `--quantMode GeneCounts` to work correctly.
3. Using `--outSAMtype None` instead of `BAM SortedByCoordinate` — we only need gene counts, not BAM files. This reduces runtime by ~30%, disk I/O by >50%, and eliminates ~40 TB of storage. [Source: performance]
4. If BAM files are needed for downstream re-analysis, change to `--outSAMtype BAM SortedByCoordinate` with `--limitBAMsortRAM 10000000000`. [Source: critical-review]

### 3.3 Module 3: `deseq2-normalize` Container (Stage 3)

**Base image**: `rocker/r-ver:4.3` with DESeq2

**Interface**:
- Input env vars: `TISSUE`, `S3_BUCKET`, `SAMPLE_LIST_S3`
- Output: `s3://{bucket}/normalized/{tissue}/normalized_counts.tsv`, `size_factors.tsv`

**Dockerfile**:
```dockerfile
FROM rocker/r-ver:4.3.2
RUN R -e 'BiocManager::install(c("DESeq2"), ask=FALSE)'
RUN apt-get update && apt-get install -y awscli && apt-get clean
COPY normalize.R /opt/
ENTRYPOINT ["Rscript", "/opt/normalize.R"]
```

**Script logic**:
```r
library(DESeq2)

args <- commandArgs(trailingOnly = TRUE)
tissue <- args[1]
input_dir <- args[2]   # Local directory with downloaded ReadsPerGene.out.tab files
output_file <- args[3]

# List all count files for this tissue
count_files <- list.files(input_dir, pattern = "ReadsPerGene.out.tab",
                          recursive = TRUE, full.names = TRUE)
sample_ids <- basename(dirname(count_files))

# Auto-detect strandedness per sample [Source: critical-review]
# Compare column totals to determine library type
detect_strandedness <- function(count_file) {
  tab <- read.table(count_file, header = FALSE, sep = "\t", skip = 4)
  col_sums <- c(unstranded = sum(tab$V2), sense = sum(tab$V3), antisense = sum(tab$V4))
  best_col <- which.max(col_sums)
  # If unstranded has highest counts, library is unstranded (use col 2)
  # If sense has highest, use col 3; if antisense, use col 4
  return(best_col + 1)  # +1 because V2=col2, V3=col3, V4=col4
}

# Apply auto-detection: use majority vote across all samples
strandedness_votes <- sapply(count_files, detect_strandedness)
best_column <- as.integer(names(which.max(table(strandedness_votes))))
cat("Detected strandedness column:", best_column, "(2=unstranded, 3=sense, 4=antisense)\n")

# Read and assemble count matrix using auto-detected strandedness column
# STAR GeneCounts: column 2 = unstranded, col 3 = sense, col 4 = antisense
# The auto-detection above replaces the previous hardcoded column 2 default
count_list <- lapply(count_files, function(f) {
  tab <- read.table(f, header = FALSE, sep = "\t", skip = 4)  # skip 4 summary rows
  setNames(tab[[best_column]], tab$V1)
})
count_matrix <- do.call(cbind, count_list)
colnames(count_matrix) <- sample_ids

# Create minimal colData (all same tissue, no contrast)
col_data <- data.frame(
  sample = sample_ids,
  tissue = rep(tissue, length(sample_ids)),
  row.names = sample_ids
)

# DESeq2 size factor normalization (no differential expression, just normalization)
dds <- DESeqDataSetFromMatrix(countData = count_matrix, colData = col_data, design = ~ 1)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

# Export normalized counts
write.table(normalized_counts, file = output_file, sep = "\t", quote = FALSE, col.names = NA)

# Export size factors for QC
sf_file <- sub("normalized_counts", "size_factors", output_file)
write.table(
  data.frame(sample = colnames(dds), size_factor = sizeFactors(dds)),
  file = sf_file, sep = "\t", quote = FALSE, row.names = FALSE
)

cat("Normalization complete for", tissue, ":",
    ncol(normalized_counts), "samples,",
    nrow(normalized_counts), "genes\n")
```

**Critical notes on DESeq2** [Source: critical-review]:
1. The existing R script uses Salmon/tximport for transcript-level quantification. Since we use STAR's `--quantMode GeneCounts`, we bypass tximport and construct the count matrix directly from `ReadsPerGene.out.tab`.
2. **Strandedness**: Column 2 (unstranded) is the safe default. For a robust pipeline, auto-detect strandedness per sample by comparing totals across columns 2, 3, and 4 — the column with the highest total indicates the library type. Document this assumption clearly.
3. **Batch effects**: DESeq2 size factor normalization corrects for sequencing depth but NOT for batch effects across studies. Document this limitation. Consider optional ComBat-seq post-processing for cross-study comparisons. [Source: critical-review]
4. **DESeq2 convergence**: If `estimateSizeFactors()` fails, retry with `type="iterate"` parameter. [Source: performance]

---

## 4. Resource Management

### 4.1 Instance Sizing

| Stage | Instance Type | vCPUs | RAM | Local Storage | Rationale |
|---|---|---|---|---|---|
| **Index Build** | r6i.4xlarge | 16 | 128 GB | 500 GB EBS gp3 | STAR genome generate needs ~100 GB RAM; 128 GB provides safe headroom. Use r6i.8xlarge (256 GB) if index build fails [Source: critical-review] |
| **Stage 1: Download** | c6id.xlarge | 4 | 8 GB | 118 GB NVMe | CPU-bound for fasterq-dump; NVMe avoids EBS provisioning for temp files [Source: critical-review] |
| **Stage 2: Alignment** | r6i.4xlarge | 16 | 128 GB | 300 GB EBS gp3 (from snapshot) | STAR loads ~32 GB genome index into RAM; alignment uses additional ~5-15 GB; 128 GB provides safe headroom for largest samples [Source: performance] |
| **Stage 3: Normalization** | r5.xlarge | 4 | 32 GB | 50 GB EBS gp3 | DESeq2 normalization of 200 samples × ~60K genes is not memory-intensive |

**Alternative for Stages 1 and 3**: AWS Fargate can be used instead of EC2 for Stage 1 (4 vCPU, 16 GB RAM, 200 GB ephemeral storage) and Stage 3 (4 vCPU, 30 GB RAM). Fargate eliminates instance management overhead and provides stronger isolation (no SSH access, no shared tenancy). Trade-off: Fargate has higher per-vCPU cost and no Spot pricing, making it ~2-3x more expensive for Stage 1. Recommended for Stage 3 (only 20 jobs, minimal cost impact). [Source: security]

**STAR Memory Analysis** [Source: performance]:
- STAR genome index (GRCh38 + Ensembl GTF): ~27–32 GB RAM at runtime
- Per-read buffers: ~5–15 GB depending on read depth
- With `--outSAMtype None`: no BAM sorting memory needed
- 128 GB (r6i.4xlarge) provides ample headroom for the largest samples
- The HPC scripts allocate 180 GB, which is conservative; 128 GB is sufficient for bulk RNA-seq with `--outSAMtype None`

**Multi-sample optimization**: If processing multiple samples per instance sequentially, use `--genomeLoad LoadAndKeep` to keep the genome index in shared memory between runs. This avoids re-loading the ~32 GB index for each sample and saves 2-3 minutes per subsequent sample on the same instance. [Source: performance, security]

### 4.2 Spot Instance Strategy

| Stage | Instance Strategy | Rationale |
|---|---|---|
| **Stage 1** | **Spot** (c6id.xlarge, c6i.xlarge, c5.xlarge) | Downloads are idempotent; Batch retry = 3 attempts |
| **Stage 2** | **Spot** (r6i.4xlarge, r5.4xlarge, r5a.4xlarge, m6i.8xlarge) | STAR alignment is deterministic; interrupted jobs re-run from FASTQ. Mixed instance policy across 4+ types maximizes Spot availability. Use `SPOT_CAPACITY_OPTIMIZED` allocation strategy [Source: performance] |
| **Stage 3** | **On-Demand** (r5.xlarge) | Only 20 jobs total; not worth Spot complexity |

**Spot interruption handling** [Source: performance]:
- AWS Batch automatically retries Spot-terminated jobs on new instances
- Set `retryStrategy` attempts to 3 for Stage 1, 2 for Stage 2
- Spread across 4+ instance types and 3+ AZs to minimize correlated interruptions
- Set `attemptDurationSeconds` in job definitions to limit total retry window (7200s = 2 hours)

### 4.3 Concurrency Limits and Capacity Planning [Source: performance]

| Resource | Limit | Mitigation |
|---|---|---|
| AWS Batch maxvCpus | Set to 2,000 vCPUs initially | Monitor queue depth; increase if jobs wait >10 min |
| EC2 Spot capacity (r5/r6i) | Regional pool dependent | Mixed instance policy across 4+ types |
| NCBI SRA download bandwidth | Throttled per IP/connection | Limit concurrent Stage 1 jobs to ~200; use NCBI API key for higher rate limits [Source: security] |
| S3 request rate | 5,500 PUT/s per prefix | Use per-tissue prefixes to distribute load |
| Step Functions execution history | 25,000 events per execution | Each tissue has ~400 samples × ~10 events = 4,000; safe |
| EC2 vCPU service quota | Default ~256 Spot vCPUs | **Request quota increase before starting** [Source: performance] |

**Recommended maxvCpus**: 2,000 for Stage 2 compute environment. This allows ~125 concurrent r6i.4xlarge instances, each processing one sample. At ~20 minutes per alignment, throughput is ~375 samples/hour, completing all 7,250 samples in ~20 hours.

**Throughput scaling table** [Source: performance]:

| Scenario | Concurrent STAR jobs | Throughput (samples/hr) | Total wall-clock |
|---|---|---|---|
| Conservative (1,000 vCPUs) | 62 | ~150 | ~48 hrs |
| Expected (2,000 vCPUs) | 125 | ~300 | ~24 hrs |
| Aggressive (4,000 vCPUs) | 250 | ~600 | ~12 hrs |

---

## 5. STAR Genome Index Distribution

The STAR genome index for GRCh38 is ~27–30 GB on disk. Every Stage 2 worker needs it in local storage.

### 5.1 Strategy: EBS Snapshot-Backed AMI (Recommended) [Source: performance]

1. **Build the index once** on a dedicated r6i.4xlarge instance:
   ```bash
   STAR --runMode genomeGenerate \
        --runThreadN 16 \
        --genomeDir /data/star-index \
        --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
        --sjdbGTFfile Homo_sapiens.GRCh38.110.gtf \
        --sjdbOverhang 100 \
        --limitGenomeGenerateRAM 120000000000
   ```
   **CRITICAL**: The `--sjdbGTFfile` parameter MUST be included at index build time. The reference `star_index.slurm` omits it, which would cause `--quantMode GeneCounts` to produce incorrect results. [Source: critical-review]

2. **Upload to S3** for backup: `aws s3 sync /data/star-index/ s3://atlas-pipeline/index/star_grch38/`

3. **Create an EBS snapshot** of the volume containing the index.

4. **Create a custom AMI** (or Launch Template) that mounts this snapshot as a secondary EBS volume at `/data/star-index`. AWS Batch uses this AMI for the Stage 2 compute environment.

5. **At job start**, the index is already on local EBS. STAR loads it into RAM in ~2–3 minutes (sequential read from EBS gp3 at ~250 MB/s). No network download needed.

**Cost**: EBS snapshot storage: ~$0.05/GB/month × 30 GB = $1.50/month.

### 5.2 Alternatives Considered

| Alternative | Pros | Cons | Verdict |
|---|---|---|---|
| **S3 download per job** | Simplest; no shared state | 3-5 min overhead × 7,250 jobs = ~360 hrs wasted instance time (~$180) [Source: critical-review] | Viable for small scale; too costly at full scale |
| **Amazon EFS** | One copy, many readers; simple mount | Requires provisioned throughput (~$75/week for 500 MB/s) [Source: critical-review] | Good alternative; roughly cost-neutral vs EBS |
| **Amazon FSx for Lustre** | Highest performance; S3-backed | Minimum 1.2 TB ($170/month); overkill for 30 GB read-only index [Source: performance] | Overkill unless also used for FASTQ staging |
| **AMI with baked-in index** | Zero download time; simplest at runtime | Index updates require AMI rebuilds — poor maintainability [Source: maintainability] | Acceptable since index rarely changes |

**Fallback**: If the EBS snapshot approach fails (e.g., EBS provisioning rate limits at scale), each job downloads from S3. The 3-5 min overhead per 30-min job is 10-15% — acceptable. [Source: critical-review]

---

## 6. Data Flow and Storage Architecture

### 6.1 S3 Bucket Structure

```
s3://atlas-pipeline-{account-id}/
├── reference/
│   ├── Homo_sapiens.GRCh38.dna.toplevel.fa
│   ├── Homo_sapiens.GRCh38.110.gtf
│   └── star-index/                    # Backup of STAR genome index (~30 GB)
├── fastq/{tissue}/{SRR_ID}/
│   ├── {SRR}_1.fastq.gz
│   └── {SRR}_2.fastq.gz
├── counts/{tissue}/{SRR_ID}/
│   └── ReadsPerGene.out.tab
├── logs/{tissue}/{SRR_ID}/
│   ├── prefetch.log
│   ├── Log.final.out
│   └── Log.out
├── normalized/{tissue}/
│   ├── normalized_counts.tsv
│   ├── size_factors.tsv
│   └── sample_metadata.tsv
└── manifests/{tissue}/
    ├── accession_list.txt
    ├── download_status.json
    └── alignment_qc.json
```

### 6.2 Centralized Path Construction [Source: maintainability]

Define a shared path module that all containers import to avoid implicit file naming conventions:

```python
# paths.py — imported by all stage scripts and Lambda functions
def fastq_path(bucket, tissue, sample_id, read_num):
    return f"s3://{bucket}/fastq/{tissue}/{sample_id}/{sample_id}_{read_num}.fastq.gz"

def counts_path(bucket, tissue, sample_id):
    return f"s3://{bucket}/counts/{tissue}/{sample_id}/ReadsPerGene.out.tab"

def log_path(bucket, tissue, sample_id, filename):
    return f"s3://{bucket}/logs/{tissue}/{sample_id}/{filename}"

def normalized_path(bucket, tissue):
    return f"s3://{bucket}/normalized/{tissue}/normalized_counts.tsv"
```

### 6.3 Storage Lifecycle and Cleanup

| Storage | Type | Size | Lifecycle |
|---|---|---|---|
| FASTQ intermediates | S3 Standard | ~50 TB peak (gzipped ~17 TB) | Delete per-sample immediately after successful alignment; S3 lifecycle rule with 7-day expiration as safety net [Source: critical-review] |
| Gene count files | S3 Standard | ~2 GB total | Retain for reproducibility |
| Normalized matrices | S3 Standard | ~500 MB total | Permanent (final output); enable S3 versioning [Source: security] |
| Logs | S3 Standard-IA | ~5 GB | Retain 1 year |
| STAR index (S3 backup) | S3 Standard | ~30 GB | Retain for reuse |
| STAR index (EBS snapshot) | EBS | ~30 GB | Delete after pipeline completes |
| Local scratch (per worker) | EBS gp3 / NVMe | 200–500 GB | Ephemeral (terminated with instance) |

**FASTQ cleanup rationale**: Storing 17 TB of gzipped FASTQs on S3 costs ~$400/month. Since FASTQs are re-derivable from SRA, delete them immediately after successful alignment. The DynamoDB tracking table records which samples completed successfully, enabling re-download if needed. [Source: critical-review]

### 6.4 Per-Sample Timing Breakdown [Source: performance]

| Phase | Small sample (200 MB SRA) | Medium sample (2 GB SRA) | Large sample (30 GB SRA) |
|---|---|---|---|
| prefetch download | 1 sec | 5 sec | 60 sec |
| fasterq-dump conversion | 1 min | 5 min | 30 min |
| pigz compression | 30 sec | 3 min | 15 min |
| S3 upload (FASTQs) | 5 sec | 30 sec | 5 min |
| S3 download (for STAR) | 5 sec | 30 sec | 3 min |
| STAR index loading | 2 min (EBS snapshot) | 2 min | 2 min |
| STAR alignment | 3 min | 10 min | 45 min |
| S3 upload (counts) | 1 sec | 1 sec | 1 sec |
| **Total (Stages 1+2)** | **~7 min** | **~21 min** | **~101 min** |

### 6.5 Data Transfer Performance

- **SRA → EC2 (Stage 1)**: In-region S3 access at 200–500 MB/s. Configure SRA Toolkit with `/libs/cloud/accept_aws_charges = true` to use S3 native protocol, avoiding NAT Gateway and its $0.045/GB processing cost. [Source: security]
- **FASTQ S3 ↔ EC2 (Stage 2)**: In-region at 200–500 MB/s. Even 20 GB compressed FASTQ transfers in ~60 seconds.
- **Count files (Stage 3)**: ~1 MB per sample. Negligible.
- **All transfers within us-east-1: $0** for intra-region data transfer.

---

## 7. Error Handling and Quality Filtering

### 7.1 Stage 1: Download Failures

| Failure Mode | Detection | Response | Retry? |
|---|---|---|---|
| `prefetch` network timeout | Non-zero exit code | Automatic retry (up to 3x) with exponential backoff | Yes |
| SRA accession not found / restricted | `prefetch` error code | Mark sample as SKIPPED in DynamoDB; log; continue | No |
| `fasterq-dump` disk full | Exit code / stderr | Retry on c6id.2xlarge (237 GB NVMe) [Source: critical-review] | Yes (1x on bigger instance) |
| `fasterq-dump` produces only 1 file | Check file count after conversion | Sample is single-end, not paired-end — skip [Source: critical-review] | No |
| NCBI rate limiting | HTTP 429 or slow throughput | Stagger job starts; limit concurrency to 200; use NCBI API key [Source: security] | Yes (after backoff) |
| Truncated SRA file | Empty or very small FASTQ output | Re-download; if persistent, mark FAILED | Yes (1x) |
| Corrupted download | MD5 mismatch (prefetch validates internally) | Retry; if persistent, mark as CORRUPT [Source: security] | Yes (1x) |

### 7.2 Stage 2: Alignment Failures

| Failure Mode | Detection | Response | Retry? |
|---|---|---|---|
| STAR out-of-memory | Exit code 137 (OOM kill) | Retry on r6i.8xlarge (256 GB) [Source: critical-review] | Yes (1x on bigger instance) |
| Very low mapping rate (<30%) | Parse `Log.final.out` | Flag as likely non-human contamination; exclude | No |
| Low mapping rate (30-60%) | Parse `Log.final.out` | Mark as LOW_QUALITY; exclude from normalization | No |
| Zero-count output | All zeros in ReadsPerGene.out.tab | Likely wrong annotation or corrupt FASTQ — mark FAILED | No |
| STAR segfault/crash | Non-zero exit, no output | Retry (up to 2x); if persistent, skip with alert | Yes |
| Spot instance interruption | Job terminates unexpectedly | Batch automatic retry | Yes (automatic) |

### 7.3 Stage 3: Normalization Failures

| Failure Mode | Detection | Response | Retry? |
|---|---|---|---|
| Too few passing samples (<30) | Check in FilterSamples Lambda | Alert operator; do not run normalization for this tissue [Source: security] | No |
| DESeq2 convergence failure | R error in estimateSizeFactors | Log; retry with `type="iterate"` parameter [Source: performance] | Yes (1x) |
| Extreme outlier sample | Cook's distance flagging | Remove outlier and re-run normalization [Source: performance] | Yes |
| Memory exhaustion | OOM exit | Increase instance size | Yes (1x) |

### 7.4 Circuit Breaker Pattern [Source: critical-review]

If >50% of samples for a tissue fail in Stage 1 or Stage 2, pause processing for that tissue and alert via SNS. This prevents burning compute on a misconfigured tissue query (e.g., SRA search returned non-human data).

### 7.5 Idempotency [Source: maintainability]

Every stage checks for existing output on S3 before starting work. If the output file already exists and is non-empty, the worker exits successfully without re-processing. This makes the entire pipeline safe to re-run after partial failures.

### 7.6 Quality Filtering Criteria

Applied after Stage 2, before Stage 3:

| Metric | Threshold | Action | Source |
|---|---|---|---|
| Uniquely mapped reads % | ≥ 60% | PASS | `Log.final.out` |
| Uniquely mapped reads % | 40–60% | WARN (include with flag for tissues with <200 available) | `Log.final.out` |
| Uniquely mapped reads % | < 40% | FAIL (exclude) | `Log.final.out` |
| Total mapped reads % | ≥ 70% | PASS | `Log.final.out` |
| Number of input reads | ≥ 5,000,000 | Required minimum | `Log.final.out` |
| Assigned gene counts | ≥ 1,000,000 | Required minimum | `ReadsPerGene.out.tab` (sum of column 2) [Source: performance] |
| % of reads unmapped: too short | ≤ 30% | FAIL if exceeded (adapter contamination) [Source: security] | `Log.final.out` |
| % mapped to multiple loci | ≤ 30% | WARN (rRNA contamination) [Source: maintainability] | `Log.final.out` |

**Quality thresholds should be stored in SSM Parameter Store or an S3 config file**, not hardcoded in Lambda. This enables per-tissue threshold tuning without code redeployment. [Source: maintainability]

### 7.7 Tissue-Level Sample Selection

For each tissue after quality filtering:
1. Start with up to 400 candidate samples
2. Apply quality filters → expect ~50% pass rate → ~200 passing samples
3. If >200 pass: select top 200 by uniquely mapped read percentages [Source: maintainability]
4. If 100–200 pass: use all
5. If 50–100 pass: use all with a quality warning on the tissue [Source: security]
6. If <50 pass: flag tissue as underrepresented; expand SRA query or relax thresholds to 30% for rare tissues [Source: critical-review]

### 7.8 Monitoring and Alerting [Source: performance]

- **CloudWatch Metrics**: Track Batch job success/failure rates, queue depth, instance utilization
- **CloudWatch Alarms**: Alert if failure rate > 20% for any tissue (likely systematic issue)
- **Cost tracking**: AWS Budgets alerts at $1,000, $2,000, $3,500 thresholds [Source: critical-review]
- **DynamoDB tracking**: Query for real-time failure rates per tissue
- **Step Functions console**: Real-time visual of each tissue pipeline's progress
- **Structured JSON logs**: All containers emit JSON-structured logs for CloudWatch Logs Insights queries [Source: maintainability]

---

## 8. Security Architecture [Source: security]

### 8.1 Threat Model

| Attack Surface | Threat | Mitigation |
|---|---|---|
| **S3 Bucket** | Public exposure of data | Bucket policy: deny all public access; enable S3 Block Public Access at account level |
| **ECR Images** | Supply chain attack via tampered images | Enable ECR image scanning; pin base images to SHA256 digest; use private ECR |
| **EC2 / Batch Workers** | Compromised worker escalation | Workers run in private subnets with no public IPs; security group allows only outbound HTTPS |
| **IAM Roles** | Over-privileged execution role | Separate IAM roles per stage with least-privilege |
| **NCBI SRA** | Man-in-the-middle on download | SRA Toolkit uses HTTPS by default; validate with vdb-validate |
| **DynamoDB** | Injection via malicious SRR IDs | Validate SRR IDs match pattern `^SRR[0-9]{6,10}$` before use |
| **Network** | Data exfiltration from workers | VPC endpoints for S3 and ECR; NAT only for SRA access |

### 8.2 Data Classification

All input data is publicly available from NCBI SRA. No PHI, PII, or controlled-access data (dbGaP). This simplifies compliance but does not eliminate security requirements:
- **Integrity**: S3 versioning on `normalized/` to protect final outputs; S3 checksums (SHA-256) on PutObject [Source: security]
- **Encryption at rest**: SSE-S3 (AES-256) as default bucket encryption
- **Encryption in transit**: All AWS API calls use TLS 1.2+; S3 bucket policy enforces `aws:SecureTransport`

### 8.3 IAM Least-Privilege Roles [Source: security]

**Stage 1 Task Role (sra-download-role):**
```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:PutObject"],
      "Resource": [
        "arn:aws:s3:::atlas-pipeline/fastq/*",
        "arn:aws:s3:::atlas-pipeline/logs/*"
      ]
    },
    {
      "Effect": "Allow",
      "Action": ["dynamodb:UpdateItem"],
      "Resource": "arn:aws:dynamodb:us-east-1:*:table/atlas-sample-tracker"
    }
  ]
}
```

**Stage 2 Task Role (star-alignment-role):**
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
      "Resource": "arn:aws:dynamodb:us-east-1:*:table/atlas-sample-tracker"
    }
  ]
}
```

**Stage 3 Task Role (deseq2-normalization-role):**
```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject"],
      "Resource": "arn:aws:s3:::atlas-pipeline/counts/*"
    },
    {
      "Effect": "Allow",
      "Action": ["s3:PutObject"],
      "Resource": [
        "arn:aws:s3:::atlas-pipeline/normalized/*",
        "arn:aws:s3:::atlas-pipeline/logs/*"
      ]
    }
  ]
}
```

**Key principle**: No role has `s3:DeleteObject` permission. Deletion is handled only by S3 lifecycle rules or an admin role.

### 8.4 Network Architecture [Source: security]

```
┌───────────────────────────────────────────────────────┐
│  VPC: 10.0.0.0/16 (us-east-1)                        │
│                                                        │
│  ┌─────────────────┐    ┌─────────────────┐           │
│  │ Public Subnet   │    │ Private Subnet  │           │
│  │ NAT Gateway     │◀───│ Batch Workers   │           │
│  │                 │    │ (no public IP)  │           │
│  └────────┬────────┘    └────────┬────────┘           │
│           │              ┌───────┴────────┐           │
│           │              │ VPC Endpoints   │           │
│           │              │ - S3 (Gateway)  │           │
│           │              │ - ECR (Interface)│          │
│           │              │ - CloudWatch    │           │
│           │              │ - DynamoDB      │           │
│           │              └────────────────┘           │
│  ┌────────▼────────┐                                  │
│  │ Internet Gateway │ (only for NAT GW outbound)     │
│  └─────────────────┘                                  │
└───────────────────────────────────────────────────────┘
```

- **S3 Gateway VPC Endpoint**: S3 traffic stays within AWS network — critical for high-throughput data transfer and avoids NAT Gateway costs ($0.045/GB). [Source: security]
- **NAT Gateway**: Only for SRA downloads from NCBI that don't use S3 protocol.
- **Configure SRA Toolkit** to use S3 native protocol to route through S3 VPC endpoint, avoiding the NAT Gateway cost trap (~$765 for 17 TB without optimization). [Source: security]

### 8.5 Container Security [Source: security]

- **Read-only root filesystem**: Set `readonlyRootFilesystem: true` in Batch job definitions; mount `/scratch` and `/tmp` as writable volumes
- **No privileged containers**: `privileged: false` in all job definitions
- **ECR image scanning**: Enable on push; review CRITICAL CVEs before deployment
- **Pin base images to SHA256 digest** (e.g., `ubuntu:22.04@sha256:abc...`)
- **No secrets in images**: NCBI API key (if used) stored in AWS Secrets Manager, injected at runtime

### 8.6 Audit and Accountability [Source: security]

- **CloudTrail** enabled for all API calls (S3 data events, Batch API, Step Functions, IAM)
- **S3 access logging** enabled on the pipeline bucket
- **VPC Flow Logs** enabled and shipped to CloudWatch
- **Resource tagging**: All resources tagged with `Project=TranscriptomicsAtlas`, `Environment=Production`

---

## 9. Infrastructure as Code [Source: maintainability]

### 9.1 Repository Structure

```
├── infrastructure/
│   ├── main.tf                    # Provider config, backend
│   ├── variables.tf               # Configurable parameters
│   ├── vpc.tf                     # VPC, subnets, NAT, VPC endpoints [Source: security]
│   ├── ecr.tf                     # ECR repos for 3 container images
│   ├── batch.tf                   # Batch compute environments + job definitions
│   ├── step-functions.tf          # State machine definition (parameterized per tissue)
│   ├── dynamodb.tf                # Sample tracking table with all attributes and GSIs
│   ├── s3.tf                      # Pipeline bucket with lifecycle rules
│   ├── iam.tf                     # Per-stage IAM roles [Source: security]
│   ├── cloudwatch.tf              # Dashboards, alarms, log groups
│   ├── lambda/
│   │   ├── quality_gate.py        # QC filtering logic (reads thresholds from SSM)
│   │   └── cleanup.py             # Post-pipeline FASTQ cleanup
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
├── config/
│   ├── pipeline-manifest.json     # Version pinning [Source: maintainability]
│   ├── quality_thresholds.json    # QC thresholds (SSM-synced)
│   └── paths.py                   # Centralized S3 path construction
├── manifests/
│   ├── tissues_list.txt
│   └── generate_manifests.py      # SRA metadata query per tissue
└── versions.json                  # Tool versions for reproducibility
```

### 9.2 Pipeline Manifest for Reproducibility [Source: maintainability]

```json
{
  "pipeline_version": "1.0.0",
  "star_version": "2.7.11b",
  "deseq2_version": "1.42.0",
  "sra_toolkit_version": "3.0.7",
  "genome_assembly": "GRCh38",
  "ensembl_release": "110",
  "gtf_url": "https://ftp.ensembl.org/pub/release-110/gtf/homo_sapiens/Homo_sapiens.GRCh38.110.gtf.gz",
  "container_images": {
    "sra-download": "sha256:...",
    "star-align": "sha256:...",
    "deseq2-normalize": "sha256:..."
  }
}
```

### 9.3 AWS Batch Configuration

```hcl
# Compute Environment for Stage 2 (alignment, memory-optimized, Spot)
resource "aws_batch_compute_environment" "alignment" {
  compute_resources {
    type                = "SPOT"
    allocation_strategy = "SPOT_CAPACITY_OPTIMIZED"
    bid_percentage      = 80
    instance_type       = ["r6i.4xlarge", "r5.4xlarge", "r5a.4xlarge", "m6i.8xlarge"]
    min_vcpus           = 0
    max_vcpus           = 2000  # ~125 concurrent alignment jobs
    desired_vcpus       = 0
    subnets             = var.private_subnet_ids
    security_group_ids  = [aws_security_group.batch_workers.id]
    launch_template {
      launch_template_id = aws_launch_template.alignment_lt.id  # 300 GB gp3 EBS + STAR index snapshot
    }
  }
}

# Job Definition for Stage 2
resource "aws_batch_job_definition" "star_align" {
  name = "star-align"
  type = "container"
  container_properties = jsonencode({
    image      = "${aws_ecr_repository.star_align.repository_url}:latest"
    vcpus      = 16
    memory     = 120000  # 120 GB — leaves headroom on 128 GB instance
    jobRoleArn = aws_iam_role.star_alignment_role.arn
    readonlyRootFilesystem = true
    privileged = false
    volumes = [{
      name = "scratch"
      host = { sourcePath = "/scratch" }
    }]
    mountPoints = [{
      containerPath = "/scratch"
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

### 9.4 Step Functions Retry Configuration [Source: security]

```json
{
  "Retry": [
    {
      "ErrorEquals": ["States.TaskFailed"],
      "IntervalSeconds": 60,
      "MaxAttempts": 3,
      "BackoffRate": 2.0
    }
  ],
  "Catch": [
    {
      "ErrorEquals": ["States.ALL"],
      "Next": "RecordFailure"
    }
  ]
}
```

---

## 10. Cost Estimation

### 10.1 Compute Costs

| Stage | Instance | Spot Price (est.) | Time/Sample | Samples | Total Hours | Cost |
|---|---|---|---|---|---|---|
| Index Build | r6i.4xlarge | $1.008/hr (On-Demand) | ~2 hr | 1 | 2 | $2 |
| Stage 1: Download | c6id.xlarge | ~$0.06/hr (Spot) | ~20 min | 7,250 | 2,417 | ~$145 |
| Stage 2: Alignment | r6i.4xlarge | ~$0.35/hr (Spot) | ~25 min | 7,250 | 3,021 | ~$1,057 |
| Stage 3: DESeq2 | r5.xlarge | $0.252/hr (On-Demand) | ~10 min | 20 | 3.4 | ~$1 |
| **Compute Total** | | | | | | **~$1,205** |

### 10.2 Storage Costs

| Storage | Size | Duration | Cost |
|---|---|---|---|
| S3: FASTQ intermediates | ~17 TB (compressed) | ~3 days avg (delete after alignment) | ~$30 (prorated) |
| S3: Gene counts | ~2 GB | Permanent | ~$0.05/mo |
| S3: Normalized matrices | ~500 MB | Permanent | ~$0.01/mo |
| S3: STAR index backup | ~30 GB | Permanent | ~$0.69/mo |
| S3: Logs | ~5 GB | 1 year | ~$0.12/mo |
| EBS: STAR index snapshot | ~30 GB | 1 month | ~$1.50 |
| EBS: Job scratch (transient) | Included in Spot instance cost | — | ~$150 |
| **Storage Total** | | | **~$185** |

### 10.3 Other Costs

| Service | Cost |
|---|---|
| DynamoDB (on-demand) | ~$5 |
| Step Functions (standard) | ~$2 |
| Lambda (quality gate + cleanup) | ~$1 |
| CloudWatch Logs | ~$10 |
| NAT Gateway (hourly + data processing) | ~$50 (optimized with S3 VPC endpoint) |
| VPC Endpoints (Interface) | ~$22/mo |
| ECR storage | ~$1 |
| **Other Total** | **~$91** |

### 10.4 Total Cost Summary

| Category | Cost |
|---|---|
| Compute (Spot) | ~$1,205 |
| Storage | ~$185 |
| Other services | ~$91 |
| **Subtotal** | **~$1,481** |
| **Contingency (20% for retries, Spot variance, debugging)** | **~$296** |
| **Estimated Total Budget** | **~$1,780** |

### 10.5 Cost Sensitivity Analysis [Source: critical-review]

- If Spot prices spike or On-Demand fallback needed: alignment costs triple to ~$3,000. Total: ~$3,500.
- Spot interruption rate ~5-15% adds ~10% compute overhead.
- If FASTQs linger on S3 for a full month instead of being cleaned up: add ~$400/mo.
- **NAT Gateway trap** [Source: security]: If SRA downloads route through NAT instead of S3 VPC endpoint: add ~$765 in data processing costs.
- **Hidden cost: EBS volumes**: If jobs queue waiting for Spot capacity, EBS volumes may incur charges. Batch mitigates by provisioning only at job start. [Source: critical-review]

### 10.6 Cost Optimization Opportunities [Source: performance]

1. **`--outSAMtype None`**: Already applied — saves ~30% STAR runtime and eliminates ~40 TB disk I/O.
2. **Spot instances**: Already applied — ~65-70% savings vs On-Demand.
3. **FASTQ compression**: Already applied — ~70% S3 storage savings.
4. **Immediate FASTQ cleanup**: Delete after successful alignment — saves ~$400/mo.
5. **Graviton instances** (r7g family): ~20% cheaper than x86. STAR supports ARM64. Consider for future runs. [Source: maintainability]
6. **Merged download+align job** [Source: critical-review]: Combining Stages 1+2 on a single instance eliminates S3 FASTQ round-trip (~34 TB transfer). Trade-off: requires r6i.4xlarge for download (overprovisioned) and complicates retry logic. Recommended only if S3 FASTQ storage costs become significant.

---

## 11. Sample Selection and Metadata

### 11.1 SRA Query Strategy [Source: critical-review]

```python
from Bio import Entrez
Entrez.email = "atlas@example.com"

query = (
    f'"{tissue_name}"[All Fields] AND '
    '"Homo sapiens"[Organism] AND '
    '"ILLUMINA"[Platform] AND '
    '"PAIRED"[Layout] AND '
    '"RNA-Seq"[Strategy]'
)
handle = Entrez.esearch(db="sra", term=query, retmax=500)
```

Filter by file size (200 MB – 30 GB) using SRA Run Info tables. [Source: security]

### 11.2 Critical Risks in Sample Curation [Source: critical-review]

1. **SRA metadata is noisy**: Searching for "heart muscle" may return cardiac organoid, iPSC-derived cardiomyocytes, diseased tissue, or cell lines. **Mitigation**: Manually curate the sample manifest. Restrict to "primary tissue" where possible. Use BioSample attributes (tissue, cell_type) rather than free-text search. This curation step is **the most labor-intensive part of the entire project** and cannot be fully automated.

2. **Rare tissues**: For tissues like retina or urinary bladder, finding 400 paired-end Illumina RNA-seq samples from primary human tissue may be difficult. **Pre-validate sample counts before committing to the pipeline.** If a tissue has only 80 candidates, the 50% QC failure rate leaves only 40 — below target.

3. **NCBI API key**: Register an API key to increase rate limits from 3 to 10 requests/second. Store in AWS Secrets Manager, inject into Stage 1 containers. [Source: security]

---

## 12. Testing Approach

### 12.1 Phase 1: Unit Test (1 sample, ~1 hour, ~$1) [Source: performance]

Test each stage independently:
1. Pick one known-good SRA accession (e.g., SRR13696760 from the HPC scripts)
2. Run Stage 1: verify paired-end FASTQ files exist and are non-empty
3. Build STAR index (if not cached): verify index files exist (~27-31 GB)
4. Run Stage 2: verify `ReadsPerGene.out.tab` has ~60,000 gene rows; `Log.final.out` shows >50% uniquely mapped
5. Run Stage 3: verify output TSV has correct dimensions
6. Compare STAR output metrics to HPC results (if available) for equivalence [Source: security]

### 12.2 Phase 2: Integration Test (10 samples / 2 tissues, ~2 hours, ~$5) [Source: maintainability]

1. Select 5 samples from 2 tissue types (e.g., liver, kidney)
2. Include 1–2 known-bad samples to test error handling and quality filtering
3. Deploy full AWS infrastructure and run complete Step Functions workflow
4. Verify:
   - All jobs tracked correctly in DynamoDB
   - Quality gate correctly excludes bad samples
   - DESeq2 normalization produces valid output matrix
   - Logs in CloudWatch and S3 are complete
   - Intermediate FASTQ cleanup works
5. Measure actual runtimes vs estimates

### 12.3 Phase 3: Scale Test (100–250 samples / 5 tissues, ~4 hours, ~$30) [Source: performance]

1. Select 20-50 samples per tissue across 5 diverse tissues
2. Run with production-level concurrency
3. Verify:
   - Batch scaling behavior (are enough instances launched?)
   - Spot interruption handling (retries work)
   - NCBI download throttling behavior under concurrent load
   - S3 request rate handling
   - No resource contention
4. Measure actual per-job timing distribution
5. Validate DESeq2 normalized outputs against published expression values (GTEx) [Source: critical-review]
6. Profile costs and extrapolate to full scale

### 12.4 Phase 4: Full Production Run (7,250 samples / 20 tissues, ~24-48 hours, ~$1,780)

1. Stagger tissue starts: 5 tissues per day to avoid overwhelming Spot market [Source: critical-review]
2. Monitor via CloudWatch dashboard:
   - Samples in each state (downloading, aligning, passed, failed)
   - Batch job queue depth
   - Compute utilization and Spot availability
   - S3 storage growth
   - Cost accumulation (AWS Budgets)
3. Run DESeq2 for each tissue as soon as its samples complete
4. Final validation:
   - Each tissue has 100–200 passing samples
   - Normalized count matrices have expected dimensions (~60K genes × 100-200 samples)
   - No NaN/Inf values; all values >= 0

### 12.5 Biological Validation [Source: critical-review]

- **Tissue-specific markers**: Known marker genes should show expected patterns (albumin high in liver, troponin high in heart muscle) [Source: security]
- **Correlation with GTEx**: Normalized profiles should correlate (Spearman r > 0.7) with matching GTEx v8 tissue profiles
- **Housekeeping genes**: Spot-check GAPDH, ACTB expression across tissues [Source: performance]
- **Reproducibility**: Re-run 5-10 random samples and confirm identical count files (STAR is deterministic with `--runRNGseed`)

### 12.6 Implementation Timeline

| Week | Activity |
|---|---|
| Week 1 | Sample curation — build and validate SRA manifest for all 20 tissues |
| Week 2 | Infrastructure setup — Docker images, Batch compute environments, S3 bucket, VPC, IaC deployment |
| Week 3 | Phase 1 + Phase 2 testing — single-sample and 10-sample integration tests |
| Week 4 | Phase 3 testing — 100-250 sample scale test, cost validation, benchmark measurements |
| Weeks 5-6 | Full production run — all 7,250 samples, DESeq2 normalization per tissue as completed |
| Week 7 | Validation — compare against GTEx, generate QC reports, document results |

**Total calendar time**: ~7 weeks [Source: critical-review]
**Total active engineering**: ~3-4 weeks (Weeks 1, 3, 5 overlap with pipeline execution)

### 12.7 Benchmarks to Measure During Testing [Source: performance]

During Phase 2 and 3 testing, measure and record these specific benchmarks to validate cost and performance assumptions:

1. Actual `fasterq-dump` throughput on c6id.xlarge — is it CPU-bound or I/O-bound?
2. STAR index load time from EBS gp3 snapshot (expected: 2-3 min)
3. Spot interruption rate for r6i.4xlarge in us-east-1 (check AWS Spot Advisor)
4. NCBI `prefetch` throttling behavior under 50, 100, 200 concurrent connections
5. STAR memory high-water mark for largest samples (30 GB SRA, ~200M read pairs)
6. S3 multipart upload throughput for 20+ GB compressed FASTQ files
7. DESeq2 memory and runtime for 400 samples × 60K genes count matrix

---

## 13. Modularity and Maintainability [Source: maintainability]

### 13.1 Module Boundaries and Contracts

| Module | Input Contract | Output Contract | Dependencies |
|---|---|---|---|
| `sra-download` | SRA accession ID, tissue name | Paired FASTQ.gz files on S3 | SRA Toolkit only |
| `star-align` | FASTQ.gz paths + index path | ReadsPerGene.out.tab + Log.final.out on S3 | STAR + genome index |
| `deseq2-normalize` | List of gene count file paths | Normalized TSV matrix + size factors | R + DESeq2 |

Each module can be independently versioned, tested, and replaced:
- Replacing STAR with HISAT2 → only change `star-align` container
- Switching DESeq2 to edgeR → only change `deseq2-normalize` container
- Adding ENA data source → only change `sra-download` container

### 13.2 Coupling Risks and Mitigations [Source: maintainability]

| Risk | Mitigation |
|---|---|
| Implicit file naming conventions between stages | Centralized `paths.py` module (§6.2) |
| Quality thresholds hardcoded in Lambda | Store in SSM Parameter Store; read at invocation |
| DynamoDB schema only in application code | Define schema in Terraform with all attributes and GSIs |
| STAR version pinned in container image | Acceptable for reproducibility; document in `pipeline-manifest.json` |
| Step Functions tightly couples stage ordering | Inherent; acceptable for 3-stage pipeline |

### 13.3 Decisions Expensive to Change Later [Source: maintainability]

| Decision | Changeability | Impact |
|---|---|---|
| S3 path structure | Low (after production run) | All downstream tools must update |
| STAR `--quantMode GeneCounts` vs. Salmon | Must decide before production | Changes output format and DESeq2 import |
| Gene annotation version (Ensembl release) | Medium | Changes gene IDs in output |
| Region (us-east-1) | Very Low | SRA data in us-east-1; moving adds $0.02/GB cross-region |
| AWS Batch as compute engine | Medium | Container logic stays; only job definitions change |

### 13.4 Long-Term Maintainability Recommendations [Source: maintainability]

1. **Version everything**: `pipeline-manifest.json` records all tool versions, annotation URLs, container SHAs
2. **Separate data selection from processing**: Tissue lists, sample criteria, QC thresholds in version-controlled config files
3. **Emit structured JSON logs**: Enable CloudWatch Logs Insights queries without parsing unstructured text
4. **Plan for re-processing**: Design DynamoDB schema and S3 paths to support versioned runs (`s3://atlas/v1/`, `v2/`)
5. **Avoid ambient state**: No worker depends on another worker's state beyond S3 and DynamoDB

---

## 14. Operational Runbook [Source: security]

### Starting a Full Run
1. Build and push Docker images to ECR
2. Run STAR index build job (if not already done)
3. Verify EBS snapshot and Launch Template are configured
4. Request EC2 vCPU Spot quota increase if needed [Source: performance]
5. Trigger Step Functions execution for each tissue type (stagger 5/day)
6. Monitor CloudWatch dashboard

### Handling Spot Interruptions
- AWS Batch automatically retries Spot-terminated jobs on new instances
- Set `attemptDurationSeconds` in job definition to limit total retry window
- DynamoDB status will show `ALIGNING` for interrupted samples; Batch retry resets them

### Handling NCBI Rate Limiting
- If download failures spike, reduce Map state concurrency from 50 to 20
- Register an NCBI API key to increase rate limits (3 → 10 requests/second)
- Store API key in AWS Secrets Manager, inject into Stage 1 containers

### Post-Run Cleanup
1. Verify all normalized outputs are present in S3
2. Delete FASTQ intermediates: `aws s3 rm s3://atlas-pipeline/fastq/ --recursive`
3. Delete EBS snapshot (if no longer needed)
4. Scale Batch compute environments to 0 vCPUs
5. Archive logs to S3 Glacier
6. Delete NAT Gateway and VPC Endpoints (if no further pipeline runs planned)

---

## 15. Critical Risks and Mitigations Summary

### Risk Matrix

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| NCBI/SRA download throttling | High | Medium (delays) | S3-hosted SRA data; limit concurrency; API key [Source: security] |
| Spot instance interruptions | Medium | Low (retry handles it) | Batch retry; mixed instance types; On-Demand fallback |
| Insufficient samples for rare tissues | Medium | High (incomplete atlas) | Pre-validate counts; relax QC for rare tissues [Source: critical-review] |
| Wrong strandedness column | Medium | Critical (wrong results) | Auto-detect from STAR output; default to unstranded; validate vs known expression [Source: critical-review] |
| Batch effects across studies | High | Medium (noisy data) | Document limitation; optional ComBat-seq [Source: critical-review] |
| SRA metadata false positives | High | Low (caught by QC) | Low mapping rate → auto-filtered |
| Pipeline state loss | Low | High | Step Functions durable state; DynamoDB tracking |
| NAT Gateway cost trap | Medium | Medium ($765 waste) | Configure SRA for S3 protocol; S3 VPC endpoint [Source: security] |
| AWS vCPU service quota | Medium | High (cannot scale) | Request increase before starting [Source: performance] |
| Cost overrun | Medium | Medium | AWS Budgets alerts; Batch max vCPU limits |
| No adapter trimming/QC | Medium | Low-Medium | STAR soft-clips adapters; consider adding fastp for production [Source: critical-review] |

### Weakest Points in This Plan [Source: critical-review]

1. **Sample curation is partially addressed**: The manifest building process is outlined but the labor-intensive manual curation of SRA metadata for tissue specificity cannot be fully automated.
2. **Strandedness handling is fragile**: Defaulting to unstranded counts is safe but may introduce systematic errors for reverse-stranded libraries. Auto-detection from STAR output should be implemented.
3. **No adapter trimming**: Skipping FastQC and adapter trimming (fastp) is acceptable for most samples but may reduce mapping rates for adapter-contaminated libraries.
4. **Batch effects not corrected**: DESeq2 size factor normalization does not address batch effects from mixing samples across studies.

---

## 16. Alternative Architectures Considered [Source: critical-review]

| Alternative | Pros | Cons | Verdict |
|---|---|---|---|
| **Nextflow + AWS Batch** | Proven genomics workflow engine; native retries; portable | Adds runtime dependency; learning curve; tissue-level batching less natural | Viable alternative — container logic identical |
| **AWS ParallelCluster (SLURM)** | Familiar HPC interface; direct port | Over-provisioned fixed cluster; complex setup; poor Spot integration | Rejected |
| **AWS HealthOmics** | Managed genomics service | Opaque pricing; limited customization; vendor lock-in | Rejected |
| **Kubernetes (EKS)** | Flexible; portable | Massive ops overhead for one-shot pipeline | Rejected |
| **Lambda + Step Functions** | Serverless; no idle cost | Lambda 15-min timeout and 10 GB memory limit — incompatible with STAR's 32+ GB requirement | Impossible |
| **Single large EC2 instance** | Simplest approach | r6i.16xlarge running 8 concurrent STAR jobs: ~16 days, ~$6,450 | Last resort |
| **Merged download+align job** | Eliminates FASTQ S3 round-trip | Larger instances for download; complicates retry | Consider if S3 costs dominant |

---

## 17. Comparison Table: Dimension Winners

| Dimension | Weight | Winner | Justification |
|---|---|---|---|
| Infrastructure and Portability | 3 | **Maintainability** + **Security** | Maintainability provides module contracts, centralized paths, IaC structure. Security provides VPC architecture, per-stage IAM, network isolation. Combined: most complete infrastructure. |
| Fault Tolerance and Reliability | 3 | **Critical-Review** + **Maintainability** | Critical-review's circuit breaker, correctness bug detection, and merged-job option. Maintainability's idempotency checks and DynamoDB tracking. Combined: most resilient. |
| Cost and Performance Optimization | 2 | **Performance** | Best timing breakdown, throughput scaling table, EBS snapshot strategy, `--outSAMtype None` optimization, per-sample chaining. Most actionable performance guidance. |
| Data Management and Storage | — | **Maintainability** + **Performance** | Maintainability's lifecycle management and centralized paths. Performance's FASTQ cleanup strategy and storage optimization. |
| Migration Sequencing and Testing | — | **Performance** + **Critical-Review** | Performance's 4-tier testing with cost estimates. Critical-review's biological validation and GTEx comparison. Most thorough test plan. |

### Disagreement Classification

| Topic | Type | Resolution |
|---|---|---|
| Orchestrator (Nextflow vs Step Functions) | GENUINE TRADE-OFF | Step Functions (durable state, native AWS integration); Nextflow noted as viable alternative |
| Index distribution (EFS vs EBS snapshot vs S3 vs FSx) | GENUINE TRADE-OFF | EBS snapshot primary (simplest, cheapest); S3 download fallback; alternatives documented |
| Merged vs separate stages | GENUINE TRADE-OFF | Separate stages default (simpler retry); merged noted as optimization |
| Instance sizing for STAR (64 GB vs 128 GB) | ARBITRARY DIVERGENCE | 128 GB (r6i.4xlarge) — safer for largest samples |
| QC threshold (50% vs 60%) | COMPLEMENTARY | Tiered: FAIL <40%, WARN 40-60%, PASS ≥60% |
| `--outSAMtype None` | COMPLEMENTARY | Applied by default; documented how to enable BAM if needed |
