# Merged Plan

## AWS-Based RNA-seq Pipeline for Building a Human Transcriptomics Atlas

---

## 1. Architecture Overview

The pipeline processes ~7,250 SRA samples across 20 human tissue types through three stages: **Download/Convert → STAR Alignment → DESeq2 Normalization**, producing per-tissue normalized gene expression matrices. All infrastructure is deployed in **us-east-1** (co-located with NCBI SRA data on S3).

### High-Level Architecture

```
┌─────────────────────────────────────────────────────────────────────┐
│                        AWS Step Functions                           │
│              (per-tissue-type state machine)                        │
│                                                                     │
│  ┌──────────┐     ┌──────────────┐     ┌─────────────────────┐     │
│  │ Stage 1:  │────▶│  Stage 2:     │────▶│  Stage 3:           │     │
│  │ Download  │     │  STAR         │     │  DESeq2             │     │
│  │ + Convert │     │  Alignment   │     │  Normalization      │     │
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

| Service | Role |
|---|---|
| **AWS Batch** | Managed job scheduling on EC2 Spot/On-Demand |
| **AWS Step Functions** | Workflow orchestration, state management, retries |
| **Amazon S3** | Persistent storage for all input/output/intermediate data |
| **Amazon ECR** | Private container registry for pipeline Docker images |
| **AWS CloudWatch** | Logging, metrics, alerting |
| **AWS IAM** | Fine-grained, per-stage least-privilege access control |
| **Amazon DynamoDB** | Sample tracking and status database |
| **AWS Secrets Manager** | NCBI API key storage (if needed) |

### Design Principles

1. **Each stage is an independent, containerized module** with a clear contract (input path → output path on S3).
2. **Per-sample parallelism** for stages 1–2; per-tissue aggregation for stage 3.
3. **Stateless workers**: all state lives in S3 and a DynamoDB tracking table; workers can be terminated and retried without corruption.
4. **Fail-forward**: individual sample failures are logged and skipped; the pipeline continues processing remaining samples.
5. **Security by default**: workers in private subnets, least-privilege IAM, encryption at rest and in transit.

### Why Step Functions + AWS Batch (Not Nextflow)

**Rationale**: Step Functions + Batch is the recommended orchestration approach because: (a) it provides durable state — if the orchestrator process is interrupted, state is preserved, unlike a standalone Nextflow head node; (b) it integrates natively with AWS Batch, IAM, CloudWatch, and DynamoDB without additional tooling; (c) the pipeline has only 3 stages with a clear per-tissue batching requirement for DESeq2, which maps well to Step Functions Map states.

**Trade-off acknowledged** [Source: critical-review]: Nextflow with AWS Batch is a proven genomics pattern that handles retries natively and reduces boilerplate. If the team has Nextflow experience, a custom Nextflow DSL2 pipeline (not nf-core/rnaseq, which includes unnecessary QC steps) is a viable alternative that offers portability across cloud providers and local HPC. The trade-off is Nextflow's dependency on a head node process and Seqera Tower for monitoring vs. Step Functions' fully managed, serverless orchestration. For a one-shot pipeline with no multi-cloud requirement, Step Functions is preferred.

### Alternative Architectures Considered [Source: critical-review]

| Alternative | Pros | Cons | Verdict |
|-------------|------|------|---------|
| Nextflow + AWS Batch | Proven genomics pattern, portable, handles retries natively | Requires head node, adds dependency | Viable alternative if team has experience |
| AWS ParallelCluster (SLURM) | Familiar HPC interface, direct port from existing scripts | Over-provisioned fixed cluster, no Spot integration | Rejected |
| AWS HealthOmics | Managed genomics service | Opaque pricing, limited customization, vendor lock-in | Rejected |
| Kubernetes (EKS) | Flexible, portable | Massive ops overhead for a one-shot pipeline | Rejected |
| Lambda + Step Functions | Serverless, no idle cost | Lambda 15-min timeout and 10 GB memory limit incompatible with STAR's 32+ GB RAM | Impossible |
| Single large EC2 instance | Simplest approach | ~16 days runtime, ~$6,450 on-demand | Last resort |

---

## 2. Pipeline Orchestration

### 2.1 Step Functions State Machine (per tissue)

Each tissue type is processed as an independent Step Functions execution, enabling parallelism across tissues while maintaining sequential dependencies within each sample.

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
  ├─▶ Map State: ProcessSamples (max concurrency = 50)
  │     │
  │     ├─▶ Stage1_Download (AWS Batch job)
  │     │     - prefetch + fasterq-dump
  │     │     - Upload FASTQ to S3
  │     │     - Record status in DynamoDB
  │     │
  │     ├─▶ Stage2_Alignment (AWS Batch job)
  │     │     - STAR alignment with --quantMode GeneCounts
  │     │     - Upload ReadsPerGene.out.tab to S3
  │     │     - Parse mapping rate from Log.final.out
  │     │     - Record metrics in DynamoDB
  │     │
  │     └─▶ SampleQualityGate (Lambda)
  │           - Check uniquely mapped reads rate >= 60%
  │           - Mark sample as PASS or FAIL in DynamoDB
  │
  ├─▶ FilterSamples (Lambda)
  │     - Select top 100–200 PASS samples per tissue
  │     - Write final sample list to S3
  │     - Enforce circuit breaker: if >50% samples failed, pause and alert
  │
  └─▶ Stage3_Normalization (AWS Batch job)
        - DESeq2 on all passing samples for this tissue
        - Write normalized TSV to S3
```

### 2.2 Parallelism Model

- **Cross-tissue parallelism**: All 20 tissue pipelines run concurrently as independent Step Functions executions.
- **Within-tissue parallelism**: Step Functions Map state processes up to 50 samples concurrently per tissue type. AWS Batch manages the actual EC2 fleet capacity.
- **Per-sample chaining**: Within each Map iteration, Stage 2 starts immediately after Stage 1 succeeds for that sample (no waiting for all Stage 1 jobs). This overlaps stages and reduces wall-clock time by ~30%. [Source: performance]
- **Total peak concurrency**: With 20 tissues × 50 concurrent samples, up to 1,000 jobs can be in flight simultaneously (bounded by Batch compute environment `maxvCpus`).

### 2.3 Merged Download+Alignment Option

**Trade-off** [Source: critical-review]: Combining download and alignment into a single Batch job eliminates ~34 TB of S3 round-trip FASTQ transfer, simplifying the pipeline and reducing cost. The alignment instance (r6i.4xlarge, 128 GB RAM) has sufficient CPU for `fasterq-dump` and STAR sequentially. This requires ~300 GB local storage per job but eliminates the FASTQ intermediate on S3 entirely.

**Recommendation**: Use the two-stage approach (separate download and alignment) as the default, because: (a) it decouples failure modes — alignment can be retried without re-downloading; (b) it enables independent scaling of download and alignment compute environments; (c) debugging is easier with intermediate FASTQ files on S3. Switch to merged jobs only if S3 storage cost becomes a concern or if the majority of failures occur in alignment rather than download.

### 2.4 Sample Tracking (DynamoDB)

A DynamoDB table `atlas-sample-tracker` records per-sample state:

| Column | Type | Description |
|---|---|---|
| `sample_id` (PK) | String | SRA accession (e.g., SRR13696760) |
| `tissue` (GSI) | String | Tissue type |
| `stage1_status` | String | PENDING / SUCCESS / FAILED |
| `stage2_status` | String | PENDING / SUCCESS / FAILED / SKIPPED |
| `mapping_rate` | Number | Uniquely mapped read percentage |
| `total_reads` | Number | Number of input reads |
| `qc_pass` | Boolean | Whether sample passed quality gate |
| `stage3_included` | Boolean | Whether included in normalization |
| `error_message` | String | Last error if any |
| `updated_at` | Number | Epoch timestamp |

This table enables:
- **Resumability**: re-running the pipeline skips already-completed samples (idempotency check at container startup) [Source: maintainability]
- **Monitoring**: query for failure rates per tissue
- **Auditing**: trace exactly which samples contributed to each tissue matrix
- **Circuit breaker**: if >50% of samples for a tissue fail, pause processing and alert [Source: maintainability]

### 2.5 Step Functions Retry Configuration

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

## 3. Container Definitions (Three Modules)

### 3.1 Module Contracts [Source: maintainability]

| Module | Input Contract | Output Contract | Dependencies |
|---|---|---|---|
| `sra-download` | SRA accession ID, S3 output prefix | Paired FASTQ.gz files on S3 | SRA Toolkit only |
| `star-align` | FASTQ.gz paths + index path | ReadsPerGene.out.tab + Log.final.out on S3 | STAR + genome index |
| `deseq2-normalize` | List of gene count file paths | Normalized TSV matrix on S3 | R + DESeq2 |

**Strength**: Each module can be independently versioned, tested, and replaced. For example, replacing STAR with HISAT2 only requires changing the `star-align` container. [Source: maintainability]

### 3.2 Module 1: `sra-download` Container (Stage 1)

**Dockerfile:**
```dockerfile
FROM ubuntu:22.04@sha256:<pinned-digest>

RUN apt-get update && apt-get install -y \
    wget curl pigz awscli \
    && rm -rf /var/lib/apt/lists/*

# Install SRA Toolkit 3.0.7
RUN wget -q https://ftp-trace.ncbi.nlm.nih.gov/sra/sdk/3.0.7/sratoolkit.3.0.7-ubuntu64.tar.gz \
    && tar -xzf sratoolkit.3.0.7-ubuntu64.tar.gz \
    && cp -r sratoolkit.3.0.7-ubuntu64/bin/* /usr/local/bin/ \
    && rm -rf sratoolkit.3.0.7-ubuntu64*

# Configure SRA toolkit for cloud access
RUN mkdir -p /root/.ncbi && \
    printf '/LIBS/GUID = "%s"\n/libs/cloud/report_instance_identity = "true"\n/libs/cloud/accept_aws_charges = "true"\n' \
    "$(cat /proc/sys/kernel/random/uuid)" > /root/.ncbi/user-settings.mkfg

COPY download_and_convert.sh /opt/
ENTRYPOINT ["/opt/download_and_convert.sh"]
```

**Script (`download_and_convert.sh`):**
```bash
#!/bin/bash
set -euo pipefail

SRR_ID="$1"
TISSUE="$2"
S3_BUCKET="$3"
SCRATCH="/scratch/${SRR_ID}"
mkdir -p "$SCRATCH/tmp" "$SCRATCH/fastq" "$SCRATCH/sra"

# Validate SRR ID format (security: prevent injection)
if [[ ! "$SRR_ID" =~ ^SRR[0-9]{6,10}$ ]]; then
  echo "ERROR: Invalid SRR ID format: $SRR_ID" >&2
  exit 1
fi

# Idempotency check: skip if output already exists on S3
if aws s3 ls "${S3_BUCKET}/fastq/${TISSUE}/${SRR_ID}/${SRR_ID}_1.fastq.gz" &>/dev/null; then
  echo "Output already exists for ${SRR_ID}, skipping"
  exit 0
fi

echo "[$(date)] Starting download for $SRR_ID"

# Primary: Try S3-hosted SRA data directly (avoids NCBI API throttling and NAT costs)
# NCBI provides SRA data in S3 at s3://sra-pub-run-odp/ in us-east-1 [Source: critical-review]
SRA_S3_PATH="s3://sra-pub-run-odp/sra/${SRR_ID}/${SRR_ID}"
if aws s3 ls "$SRA_S3_PATH" &>/dev/null; then
  echo "[$(date)] Downloading from S3-hosted SRA mirror..."
  aws s3 cp "$SRA_S3_PATH" "$SCRATCH/sra/${SRR_ID}.sra" 2>&1 | tee "$SCRATCH/prefetch.log"
else
  # Fallback: Use prefetch for accessions not available in S3 mirror
  echo "[$(date)] SRA not in S3 mirror, falling back to prefetch..."
  prefetch "$SRR_ID" --max-size 35G --output-directory "$SCRATCH/sra" \
    2>&1 | tee "$SCRATCH/prefetch.log"
  # prefetch puts the file in a subdirectory; normalize path
  mv "$SCRATCH/sra/${SRR_ID}/${SRR_ID}.sra" "$SCRATCH/sra/${SRR_ID}.sra" 2>/dev/null || true
fi

# Convert to paired FASTQ (multi-threaded, faster than fastq-dump)
fasterq-dump "$SCRATCH/sra/${SRR_ID}.sra" \
  --split-files \
  --threads $(nproc) \
  --temp "$SCRATCH/tmp" \
  --outdir "$SCRATCH/fastq" \
  2>&1 | tee "$SCRATCH/fasterq.log"

# Verify paired-end output
if [[ ! -f "$SCRATCH/fastq/${SRR_ID}_1.fastq" ]] || [[ ! -f "$SCRATCH/fastq/${SRR_ID}_2.fastq" ]]; then
  echo "ERROR: Expected paired-end FASTQs not found. Sample may be single-end." >&2
  exit 1
fi

# Compress and upload
pigz -p $(nproc) "$SCRATCH/fastq/${SRR_ID}_1.fastq" "$SCRATCH/fastq/${SRR_ID}_2.fastq"
aws s3 cp "$SCRATCH/fastq/${SRR_ID}_1.fastq.gz" "${S3_BUCKET}/fastq/${TISSUE}/${SRR_ID}/${SRR_ID}_1.fastq.gz"
aws s3 cp "$SCRATCH/fastq/${SRR_ID}_2.fastq.gz" "${S3_BUCKET}/fastq/${TISSUE}/${SRR_ID}/${SRR_ID}_2.fastq.gz"
aws s3 cp "$SCRATCH/prefetch.log" "${S3_BUCKET}/logs/${TISSUE}/${SRR_ID}/prefetch.log"
aws s3 cp "$SCRATCH/fasterq.log" "${S3_BUCKET}/logs/${TISSUE}/${SRR_ID}/fasterq.log"

# Cleanup local scratch
rm -rf "$SCRATCH"

echo "[$(date)] Download complete for $SRR_ID"
```

**Key design notes:**
- **S3-hosted SRA data** (`s3://sra-pub-run-odp/`) is used as the primary download method. This avoids NCBI API throttling entirely and routes through the S3 VPC Gateway Endpoint, eliminating NAT Gateway data processing costs ($0.045/GB). Not all accessions are available in the S3 mirror, so `prefetch` serves as a fallback. [Source: critical-review, security]
- Upgraded from `fastq-dump` (original HPC script) to `fasterq-dump` for multi-threaded conversion (5–10x speedup).
- Added `pigz` compression to reduce S3 storage and Stage 2 download time.
- Added input validation and idempotency check. [Source: maintainability, security]

### 3.3 Module 2: `star-align` Container (Stage 2)

**Dockerfile:**
```dockerfile
FROM ubuntu:22.04@sha256:<pinned-digest>

RUN apt-get update && apt-get install -y \
    wget unzip awscli \
    && rm -rf /var/lib/apt/lists/*

# Install STAR 2.7.11b
RUN wget -q https://github.com/alexdobin/STAR/releases/download/2.7.11b/STAR_2.7.11b.zip \
    && unzip STAR_2.7.11b.zip \
    && cp STAR_2.7.11b/Linux_x86_64_static/STAR /usr/local/bin/ \
    && rm -rf STAR_2.7.11b*

COPY align.sh /opt/
ENTRYPOINT ["/opt/align.sh"]
```

**Script (`align.sh`):**
```bash
#!/bin/bash
set -euo pipefail

SRR_ID="$1"
TISSUE="$2"
S3_BUCKET="$3"
SCRATCH="/scratch/${SRR_ID}"
INDEX_DIR="/scratch/star_index"
mkdir -p "$SCRATCH" "$INDEX_DIR"

# Validate SRR ID format
if [[ ! "$SRR_ID" =~ ^SRR[0-9]{6,10}$ ]]; then
  echo "ERROR: Invalid SRR ID format: $SRR_ID" >&2
  exit 1
fi

# Idempotency check
if aws s3 ls "${S3_BUCKET}/counts/${TISSUE}/${SRR_ID}/ReadsPerGene.out.tab" &>/dev/null; then
  echo "Output already exists for ${SRR_ID}, skipping"
  exit 0
fi

# Download STAR index from S3 (if not already present via EBS snapshot AMI)
if [ ! -f "$INDEX_DIR/SA" ]; then
  echo "[$(date)] Downloading STAR index..."
  aws s3 sync "${S3_BUCKET}/index/star_grch38/" "$INDEX_DIR/"
fi

# Download FASTQ files
aws s3 cp "${S3_BUCKET}/fastq/${TISSUE}/${SRR_ID}/${SRR_ID}_1.fastq.gz" "$SCRATCH/"
aws s3 cp "${S3_BUCKET}/fastq/${TISSUE}/${SRR_ID}/${SRR_ID}_2.fastq.gz" "$SCRATCH/"

echo "[$(date)] Starting STAR alignment for $SRR_ID"

# STAR alignment with gene counting
# NOTE: Original HPC script used --soloType CB_UMI_Simple (single-cell mode).
# For bulk RNA-seq atlas, we use --quantMode GeneCounts instead.
# NOTE: Original star_index.slurm omitted --sjdbGTFfile; we include it at index
# build time for correct GeneCounts output. [Source: critical-review]
STAR --runMode alignReads \
     --runThreadN $(nproc) \
     --genomeDir "$INDEX_DIR" \
     --readFilesIn "$SCRATCH/${SRR_ID}_1.fastq.gz" "$SCRATCH/${SRR_ID}_2.fastq.gz" \
     --readFilesCommand zcat \
     --outSAMtype None \
     --quantMode GeneCounts \
     --outFileNamePrefix "$SCRATCH/STAR_${SRR_ID}_" \
     --outTmpDir "$SCRATCH/STARtmp"

# --outSAMtype None skips BAM generation entirely — we only need GeneCounts.
# This reduces runtime by ~30%, disk I/O, and eliminates BAM storage. [Source: performance, critical-review]
# Trade-off: BAM files cannot be produced later without re-running alignment.
# If BAM files are needed for downstream analysis, change to: --outSAMtype BAM SortedByCoordinate

# Upload gene counts and alignment log
aws s3 cp "$SCRATCH/STAR_${SRR_ID}_ReadsPerGene.out.tab" \
  "${S3_BUCKET}/counts/${TISSUE}/${SRR_ID}/ReadsPerGene.out.tab"
aws s3 cp "$SCRATCH/STAR_${SRR_ID}_Log.final.out" \
  "${S3_BUCKET}/logs/${TISSUE}/${SRR_ID}/Log.final.out"

# Extract and report QC metrics as structured JSON [Source: maintainability]
UNIQUE_PCT=$(grep "Uniquely mapped reads %" "$SCRATCH/STAR_${SRR_ID}_Log.final.out" | awk '{print $NF}' | tr -d '%')
TOTAL_READS=$(grep "Number of input reads" "$SCRATCH/STAR_${SRR_ID}_Log.final.out" | awk '{print $NF}')
MULTI_PCT=$(grep "% of reads mapped to multiple loci" "$SCRATCH/STAR_${SRR_ID}_Log.final.out" | awk '{print $NF}' | tr -d '%')
echo "{\"srr_id\": \"${SRR_ID}\", \"tissue\": \"${TISSUE}\", \"unique_mapped_pct\": ${UNIQUE_PCT}, \"total_reads\": ${TOTAL_READS}, \"multi_mapped_pct\": ${MULTI_PCT}}" > "$SCRATCH/metrics.json"
aws s3 cp "$SCRATCH/metrics.json" "${S3_BUCKET}/logs/${TISSUE}/${SRR_ID}/metrics.json"

# Delete FASTQ from S3 after successful alignment (cleanup intermediate)
aws s3 rm "${S3_BUCKET}/fastq/${TISSUE}/${SRR_ID}/" --recursive

# Cleanup local scratch
rm -rf "$SCRATCH"

echo "[$(date)] Alignment complete for $SRR_ID — Uniquely mapped: ${UNIQUE_PCT}%"
```

**STAR shared memory optimization** [Source: performance]: If processing multiple samples sequentially on the same instance (e.g., in a merged download+align configuration), use `--genomeLoad LoadAndKeep` to load the genome index into shared memory once and reuse it across multiple STAR invocations. This eliminates the 2–5 minute index loading overhead for all subsequent samples on that instance. Clean up with `STAR --genomeLoad Remove` after the last sample. In the default one-sample-per-container configuration, this is not applicable since each container runs a single STAR invocation.

### 3.4 Module 3: `deseq2-normalize` Container (Stage 3)

**Dockerfile:**
```dockerfile
FROM rocker/r-ver:4.3.2@sha256:<pinned-digest>

RUN R -e 'BiocManager::install(c("DESeq2"), ask=FALSE)'
RUN apt-get update && apt-get install -y awscli && rm -rf /var/lib/apt/lists/*

COPY normalize.R /opt/
ENTRYPOINT ["Rscript", "/opt/normalize.R"]
```

**Script (`normalize.R`):**
```r
library(DESeq2)

args <- commandArgs(trailingOnly = TRUE)
tissue <- args[1]
manifest_file <- args[2]  # Local path to list of passing sample IDs
s3_bucket <- args[3]

# Read manifest of passing samples
samples <- read.table(manifest_file, header = FALSE, stringsAsFactors = FALSE)
colnames(samples) <- c("srr_id")

# Read all ReadsPerGene.out.tab files
# STAR GeneCounts: column 2 = unstranded, col 3 = sense, col 4 = antisense
# Default to column 2 (unstranded) — see strandedness note below
count_list <- lapply(samples$srr_id, function(srr) {
  f <- file.path("/scratch/counts", srr, "ReadsPerGene.out.tab")
  tab <- read.table(f, header = FALSE, sep = "\t", skip = 4)  # skip 4 summary rows
  setNames(tab$V2, tab$V1)
})

count_matrix <- do.call(cbind, count_list)
colnames(count_matrix) <- samples$srr_id

# Remove genes with zero counts across all samples
count_matrix <- count_matrix[rowSums(count_matrix) > 0, ]

# Create minimal colData (all same tissue, no differential comparison)
col_data <- data.frame(
  row.names = samples$srr_id,
  tissue = rep(tissue, nrow(samples))
)

# DESeq2 size factor normalization (no design, just normalization)
dds <- DESeqDataSetFromMatrix(
  countData = count_matrix,
  colData = col_data,
  design = ~ 1
)

dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

# Export normalized counts
output_file <- paste0("/scratch/output/", gsub(" ", "_", tissue), "_normalized_counts.tsv")
dir.create(dirname(output_file), recursive = TRUE, showWarnings = FALSE)
write.table(normalized_counts, file = output_file, sep = "\t", quote = FALSE, col.names = NA)

# Export size factors for QC
sf_file <- paste0("/scratch/output/", gsub(" ", "_", tissue), "_size_factors.tsv")
write.table(
  data.frame(sample = colnames(dds), size_factor = sizeFactors(dds)),
  file = sf_file, sep = "\t", quote = FALSE, row.names = FALSE
)

# Upload to S3
system(paste0("aws s3 cp ", output_file, " ", s3_bucket, "/normalized/", basename(output_file)))
system(paste0("aws s3 cp ", sf_file, " ", s3_bucket, "/normalized/", basename(sf_file)))

cat("Normalization complete for", tissue, ":", ncol(normalized_counts), "samples,", nrow(normalized_counts), "genes\n")
```

**Key differences from original HPC scripts:**
- Original R script uses Salmon/tximport for transcript-level quantification (`DESeqDataSetFromTximport()`). Since we use STAR `--quantMode GeneCounts`, we bypass tximport entirely and construct the count matrix directly with `DESeqDataSetFromMatrix()`. [Source: critical-review, maintainability]

**Strandedness note** [Source: critical-review]: `ReadsPerGene.out.tab` has 4 columns: gene ID, unstranded, sense-strand, antisense-strand. The correct column depends on library strandedness. Defaulting to column 2 (unstranded) is the safest choice for heterogeneous SRA data. A more robust approach would auto-detect strandedness per sample by comparing column sums (if column 4 dominates, the library is reverse-stranded). For an atlas with data from hundreds of studies, this per-sample detection should be implemented as a future improvement.

---

## 4. STAR Genome Index Build (One-Time, Stage 0)

```bash
#!/bin/bash
set -euo pipefail

SCRATCH="/scratch"
S3_BUCKET="$1"

# Download reference files from Ensembl
aws s3 cp "${S3_BUCKET}/reference/Homo_sapiens.GRCh38.dna.toplevel.fa" "$SCRATCH/ref/"
aws s3 cp "${S3_BUCKET}/reference/Homo_sapiens.GRCh38.110.gtf" "$SCRATCH/ref/"

mkdir -p "$SCRATCH/star_index"

STAR --runMode genomeGenerate \
     --runThreadN 16 \
     --genomeDir "$SCRATCH/star_index" \
     --genomeFastaFiles "$SCRATCH/ref/Homo_sapiens.GRCh38.dna.toplevel.fa" \
     --sjdbGTFfile "$SCRATCH/ref/Homo_sapiens.GRCh38.110.gtf" \
     --sjdbOverhang 100 \
     --limitGenomeGenerateRAM 200000000000

# Upload index to S3
aws s3 sync "$SCRATCH/star_index/" "${S3_BUCKET}/index/star_grch38/"
```

- **Instance**: r6i.8xlarge (32 vCPU, 256 GB RAM). Rationale: index generation requires ~170 GB RAM; r6i.4xlarge (128 GB) is insufficient. [Source: critical-review]
- **Runtime**: ~1–2 hours on 16 threads.
- **Resulting index**: ~27–31 GB on disk.
- **Critical note**: The `--sjdbGTFfile` parameter is required for `--quantMode GeneCounts` to work correctly. The reference `star_index.slurm` omits this, which is a correctness bug. [Source: critical-review]

---

## 5. Resource Management

### 5.1 Instance Sizing

| Stage | Instance Type | vCPUs | RAM | Local Storage | Rationale |
|---|---|---|---|---|---|
| **Index Build** | r6i.8xlarge | 32 | 256 GB | 500 GB EBS gp3 | STAR genomeGenerate needs ~170 GB RAM; 128 GB is insufficient |
| **Stage 1: Download** | c6id.xlarge | 4 | 8 GB | 118 GB NVMe | CPU-bound (fasterq-dump); NVMe avoids EBS provisioning for temp files |
| **Stage 2: Alignment** | r6i.4xlarge | 16 | 128 GB | 300 GB EBS gp3 | STAR loads ~32 GB genome index into RAM; 16 threads for alignment; 128 GB provides ample headroom |
| **Stage 3: Normalization** | r6i.large | 2 | 16 GB | 50 GB EBS gp3 | DESeq2 normalization of 200 samples × ~60K genes is modest |

**STAR memory analysis** [Source: performance]: The original SLURM scripts allocate 180 GB for STAR, which is overly conservative. For bulk RNA-seq alignment with `--quantMode GeneCounts` and `--outSAMtype None`:
- STAR genome index (GRCh38 + Ensembl GTF): ~32 GB RAM at runtime
- Per-read buffers: ~5–15 GB depending on read depth
- 128 GB provides comfortable headroom even for the largest samples (~200M read pairs)

**Download instance choice**: c6id.xlarge provides 118 GB NVMe local storage, sufficient for most samples. For the largest samples (30 GB SRA → ~150 GB temp + uncompressed FASTQ), use c6id.2xlarge (237 GB NVMe). [Source: critical-review]

### 5.2 Spot Instance Strategy

- **Stages 1 and 2**: Use Spot instances (60–70% cost reduction). Both stages are idempotent — interrupted jobs are simply retried from scratch. Set AWS Batch retry strategy to 3 attempts.
- **Spot fleet diversification**: Configure multiple instance types per compute environment to maximize Spot availability. Allocation strategy: `SPOT_CAPACITY_OPTIMIZED`.
  - Stage 1: `c6id.xlarge`, `c6i.xlarge`, `c5.xlarge`, `c5a.xlarge`
  - Stage 2: `r6i.4xlarge`, `r5.4xlarge`, `r5a.4xlarge`, `m6i.8xlarge`
- **Stage 3**: On-Demand (only 20 jobs total, one per tissue — not worth Spot complexity).
- **Interruption handling**: AWS Batch detects Spot termination and automatically re-queues the job on a new instance. DynamoDB status shows the sample returning to processing state. The idempotency check at container startup prevents duplicate output.
- **Fallback**: If Spot capacity is unavailable for >10 minutes per Batch's scheduling, allow On-Demand as a fallback by configuring the compute environment with `SPOT_PRICE_CAPACITY_OPTIMIZED` allocation and a maximum price equal to On-Demand price.

### 5.3 Concurrency Limits and Capacity Planning [Source: performance]

| Resource | Limit | Mitigation |
|---|---|---|
| AWS Batch maxvCpus (Stage 2) | Set to 2,000 vCPUs initially | Monitor queue depth; increase if jobs wait >10 min |
| EC2 Spot vCPU service quota | Default may be 256 Spot vCPUs | Request quota increase to 4,000+ before starting |
| NCBI SRA download concurrency | Throttled per IP/connection | Limit concurrent Stage 1 jobs to 30–50; use NCBI API key for higher rate limits |
| S3 request rate | 5,500 PUT/s per prefix | Use per-tissue prefixes to distribute load |
| Step Functions execution history | 25,000 events per execution | Each tissue has ~400 samples × ~10 events = 4,000; safe |

**Throughput at different scales** [Source: performance]:

| Scenario | Concurrent STAR jobs | Throughput (samples/hr) | Total wall-clock |
|---|---|---|---|
| Conservative (1,000 vCPUs) | 62 | ~150 | ~48 hrs |
| Expected (2,000 vCPUs) | 125 | ~300 | ~24 hrs |
| Aggressive (4,000 vCPUs) | 250 | ~600 | ~12 hrs |

### 5.4 AWS Batch Configuration

**Compute Environments:**

```hcl
# CE for download jobs (CPU-optimized, Spot)
resource "aws_batch_compute_environment" "download" {
  compute_resources {
    type                = "SPOT"
    bid_percentage      = 100
    allocation_strategy = "SPOT_CAPACITY_OPTIMIZED"
    instance_type       = ["c6id.xlarge", "c6i.xlarge", "c5.xlarge", "c5a.xlarge"]
    min_vcpus           = 0
    max_vcpus           = 200   # Up to 50 concurrent download jobs
    desired_vcpus       = 0
    subnets             = var.private_subnet_ids
    security_group_ids  = [aws_security_group.batch_workers.id]
    launch_template {
      launch_template_id = aws_launch_template.download_lt.id
    }
  }
}

# CE for alignment jobs (Memory-optimized, Spot)
resource "aws_batch_compute_environment" "alignment" {
  compute_resources {
    type                = "SPOT"
    bid_percentage      = 100
    allocation_strategy = "SPOT_CAPACITY_OPTIMIZED"
    instance_type       = ["r6i.4xlarge", "r5.4xlarge", "r5a.4xlarge", "m6i.8xlarge"]
    min_vcpus           = 0
    max_vcpus           = 2000  # Up to 125 concurrent alignment jobs
    desired_vcpus       = 0
    subnets             = var.private_subnet_ids
    security_group_ids  = [aws_security_group.batch_workers.id]
    launch_template {
      launch_template_id = aws_launch_template.alignment_lt.id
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
    jobRoleArn = aws_iam_role.star_alignment_role.arn
    environment = [
      { name = "S3_BUCKET", value = "s3://${var.bucket}" }
    ]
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

## 6. STAR Genome Index Distribution

The STAR genome index (~30 GB) must be available to every alignment worker. Three strategies are evaluated:

### Strategy Comparison

| Strategy | Startup Overhead | Complexity | Cost (1-week run) | Best For |
|---|---|---|---|---|
| **S3 download per job** | ~60–90 sec | Low | ~$0 (free in-region) | Simplicity, <50 concurrent workers |
| **EBS snapshot AMI** | ~0 sec (already on disk) | Medium | ~$1.50/month snapshot | Performance, many concurrent workers |
| **EFS with provisioned throughput** | ~60 sec at 500 MB/s | Medium | ~$75 (storage + throughput) | High concurrency, shared access |
| **FSx for Lustre** | ~30 sec | High | ~$170/month (min 1.2 TB) | Very high concurrency |

### Recommended Approach: S3 Download Per Job (Default)

**Rationale**: Each worker downloads the ~30 GB index from S3 at startup. With S3's in-region bandwidth (~5–10 Gbps per instance), this takes ~30–60 seconds. The overhead is acceptable given alignment takes 15–45 minutes per sample. This approach is the simplest, cheapest, and handles Spot interruptions gracefully (no shared state).

**When to upgrade**: If running >50 concurrent alignment workers and the 60-second overhead per job becomes a bottleneck, switch to EBS snapshot AMI approach:
1. Build the index on a dedicated instance
2. Create an EBS snapshot of the volume containing the index
3. Create a custom AMI/Launch Template that mounts this snapshot at `/scratch/star_index/`
4. Batch workers start with the index already on local EBS [Source: performance]

**Quantitative justification** [Source: critical-review]: For 7,250 jobs, S3 download adds ~60 sec × 7,250 = 121 hours of wasted instance time. At $0.35/hr (r6i.4xlarge Spot), that's ~$42 — modest compared to EFS costs (~$75) or FSx costs (~$170). The EBS snapshot approach eliminates this overhead at ~$1.50/month, making it the best upgrade path if performance matters.

---

## 7. Data Flow and Storage Architecture

### 7.1 S3 Bucket Structure

```
s3://atlas-pipeline-{account-id}/
├── reference/
│   ├── Homo_sapiens.GRCh38.dna.toplevel.fa
│   └── Homo_sapiens.GRCh38.110.gtf
├── index/
│   └── star_grch38/                    # Pre-built STAR genome index (~30 GB)
├── fastq/{tissue}/{SRR_ID}/            # Intermediate (deleted after alignment)
│   ├── {SRR}_1.fastq.gz
│   └── {SRR}_2.fastq.gz
├── counts/{tissue}/{SRR_ID}/           # Intermediate (retained for reproducibility)
│   └── ReadsPerGene.out.tab
├── logs/{tissue}/{SRR_ID}/             # Processing logs and QC metrics
│   ├── prefetch.log
│   ├── fasterq.log
│   ├── Log.final.out
│   └── metrics.json
├── normalized/{tissue}/                # Final output
│   ├── {tissue}_normalized_counts.tsv
│   └── {tissue}_size_factors.tsv
└── manifests/{tissue}/                 # Sample manifests and QC status
    ├── accession_list.txt
    └── passing_samples.txt
```

### 7.2 Storage Sizing and Lifecycle

| Storage Tier | Size | Contents | Lifecycle |
|---|---|---|---|
| S3: `fastq/` | ~50 TB peak (gzipped: ~17 TB) | Compressed FASTQ pairs (temporary) | Deleted per-sample after Stage 2 succeeds; S3 lifecycle rule: delete after 7 days (safety net) |
| S3: `counts/` | ~2 GB | STAR gene count tables (~300 KB × 7,250) | Retain for reproducibility |
| S3: `index/` | ~30 GB | STAR genome index | Retain for reuse |
| S3: `normalized/` | ~500 MB | Final normalized expression matrices | Permanent; enable S3 versioning |
| S3: `logs/` | ~5 GB | Per-sample processing logs + QC metrics | Transition to S3-IA after 30 days |
| EBS (per worker) | 120–300 GB gp3 | Local scratch during processing | Ephemeral (terminated with instance) |

### 7.3 Data Transfer Costs

- **SRA → EC2** (same region, S3-hosted SRA): **$0** (free in-region). Uses `s3://sra-pub-run-odp/` via S3 VPC Gateway Endpoint, avoiding NAT Gateway traversal. [Source: security, critical-review]
- **EC2 → S3** (same region): **$0**
- **S3 → EC2** (same region): **$0**
- **NAT Gateway**: Only needed for SRA data not available via S3 mirror (fallback to `prefetch`). Minimize by preferring S3 mirror. Potential NAT cost if used: $0.045/GB. [Source: security]
- **S3 GET requests**: ~$3 total (negligible)

### 7.4 Cleanup Strategy

1. **Per-sample FASTQ cleanup**: The Stage 2 container deletes FASTQ files from S3 after successful alignment (built into `align.sh`).
2. **S3 lifecycle rules**: Objects under `fastq/` auto-delete after 7 days (safety net for failed cleanup).
3. **Post-pipeline cleanup**: After all normalization completes, optionally delete the `counts/` prefix (reproducible from SRA, but only ~2 GB — negligible cost to retain).
4. **Local scratch**: Docker handles cleanup when the container exits.

---

## 8. Error Handling and Quality Filtering

### 8.1 Failure Taxonomy and Response

**Stage 1: Download Failures**

| Failure Mode | Detection | Response | Retry? |
|---|---|---|---|
| SRA download timeout / network error | Non-zero exit from `prefetch` or S3 copy | Automatic retry (up to 3x) with exponential backoff via Batch | Yes |
| SRA accession not found / restricted | `prefetch` error "item not found" | Mark as UNAVAILABLE in DynamoDB; skip | No |
| `fasterq-dump` disk full | Non-zero exit, stderr | Retry on larger instance (c6id.2xlarge) | Yes (1x) |
| Single-end instead of paired-end | Missing `_2.fastq` file after `fasterq-dump` | Mark as SKIPPED; log | No |
| NCBI rate limiting | HTTP 429 or slow throughput | Stagger job starts; limit concurrency to 30–50 | Automatic (Batch queuing) |

**Stage 2: Alignment Failures**

| Failure Mode | Detection | Response | Retry? |
|---|---|---|---|
| STAR out-of-memory | Exit code 137 (SIGKILL) | Retry on larger instance (r6i.8xlarge, 256 GB) | Yes (1x on bigger instance) |
| STAR crash (segfault) | Non-zero exit, no output | Retry up to 2x; if persistent, skip sample | Yes |
| Low mapping rate (<60% uniquely mapped) | Parse `Log.final.out` in quality gate | Mark as LOW_QUALITY; exclude from normalization | No |
| Very low mapping rate (<20%) | Parse `Log.final.out` | Flag as likely non-human contamination; exclude | No |
| Zero gene counts | `ReadsPerGene.out.tab` has all zeros | Likely wrong annotation or index mismatch — pipeline bug, halt and investigate | No (alert) |
| Spot instance preemption | AWS Batch detects termination | Automatic re-queue to new instance | Yes (automatic) |

**Stage 3: Normalization Failures**

| Failure Mode | Detection | Response | Retry? |
|---|---|---|---|
| Too few passing samples (<30) | Check in FilterSamples Lambda | Alert; consider relaxing QC thresholds or expanding SRA query | No (alert) |
| DESeq2 convergence failure | R non-zero exit | Attempt with `type="iterate"` parameter; if still fails, alert | Yes (1x) |
| Extreme outlier sample | Cook's distance flagging | Remove outlier and re-run normalization | Yes (automated) |

### 8.2 Circuit Breaker Pattern [Source: maintainability]

If >50% of samples for a tissue fail in Stage 1 or Stage 2, pause processing for that tissue and alert via SNS. This prevents burning compute on a misconfigured tissue query (e.g., wrong SRA search returned non-human data).

### 8.3 Idempotency [Source: maintainability]

Every stage checks for existing output on S3 before starting work. If the output file already exists and is non-empty, the worker exits successfully without re-processing. This makes the entire pipeline safe to re-run after partial failures.

### 8.4 Quality Filtering Criteria

Applied after Stage 2, before Stage 3:

| Metric | Threshold | Source | Rationale |
|---|---|---|---|
| Uniquely mapped reads % | ≥ 60% | `Log.final.out` | Below this likely indicates contamination, adapter issues, or degradation |
| % reads unmapped: too short | ≤ 30% | `Log.final.out` | High values indicate poor library quality |
| Number of input reads | ≥ 1,000,000 | `Log.final.out` | Very low-depth samples give unreliable quantification |
| % mapped to multiple loci | ≤ 30% | `Log.final.out` | Excessive multi-mapping suggests rRNA contamination |

**Threshold adjustment** [Source: critical-review]: For tissues with limited SRA data (<200 available samples), lower the uniquely mapped threshold to 40% to avoid excluding too many samples. For well-represented tissues (>400 candidates), keep the 60% threshold for higher quality. Document this per-tissue in the sample manifest.

### 8.5 Sample Selection for Normalization

For each tissue:
1. Start with up to 400 candidate samples
2. Apply quality filters → expect ~50% pass rate → ~200 passing samples
3. If >200 pass, select the 200 with highest uniquely mapped read percentages
4. If 100–200 pass, use all
5. If <100 pass but >50, use all with a quality warning on the tissue
6. If <50 pass, flag tissue as underrepresented; expand SRA query or relax thresholds

---

## 9. Sample Selection and Metadata [Source: critical-review]

### 9.1 SRA Query Strategy

Use NCBI Entrez/E-utilities or BigQuery SRA metadata tables to find candidate samples:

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

Then filter by file size (200 MB – 30 GB) using SRA Run Info tables.

### 9.2 Metadata Curation Risks

**Critical risk**: SRA metadata is noisy. Searching for "heart muscle" may return cardiac organoid, iPSC-derived cardiomyocytes, diseased tissue, or cell lines. **Mitigation**: Manually curate the sample manifest. Restrict to "primary tissue" where possible. Use BioSample attributes (tissue, cell_type) rather than free-text search. This curation step is **the most labor-intensive part of the entire project** and cannot be fully automated.

**Rare tissue risk**: For tissues like retina or urinary bladder, finding 400 high-quality paired-end Illumina RNA-seq samples from primary human tissue may be difficult. **Validate sample counts for all 20 tissues before committing to the full pipeline run.**

---

## 10. Security Controls [Source: security]

### 10.1 Data Protection

- **Data classification**: All input data is publicly available from NCBI SRA. No PHI, PII, or controlled-access data (dbGaP) is processed.
- **Encryption at rest**: SSE-S3 (AES-256) default bucket encryption
- **Encryption in transit**: All AWS API calls use TLS 1.2+; S3 bucket policy enforces `aws:SecureTransport`
- **S3 versioning**: Enabled on `normalized/` prefix to protect against accidental overwrite of final outputs
- **S3 Block Public Access**: Enabled at account and bucket level

### 10.2 IAM Least-Privilege Roles

Separate IAM roles per stage, each granting only the minimum required permissions:

**Stage 1 Task Role (`sra-download-role`):**
- `s3:PutObject` on `fastq/*` and `logs/*`
- `s3:GetObject` on `sra-pub-run-odp` bucket (for S3-hosted SRA downloads)
- `dynamodb:UpdateItem` on tracking table

**Stage 2 Task Role (`star-alignment-role`):**
- `s3:GetObject` on `fastq/*` and `index/*`
- `s3:PutObject` on `counts/*` and `logs/*`
- `s3:DeleteObject` on `fastq/*` (for cleanup after alignment)
- `dynamodb:UpdateItem` on tracking table

**Stage 3 Task Role (`deseq2-normalization-role`):**
- `s3:GetObject` on `counts/*`
- `s3:PutObject` on `normalized/*` and `logs/*`

**Key principle**: No role has broad `s3:*` permission. Deletion is limited to FASTQ cleanup in Stage 2 and S3 lifecycle rules.

### 10.3 Network Security

- **Batch workers in private subnets** — no direct internet ingress, no public IPs
- **S3 Gateway VPC Endpoint** — S3 traffic stays within AWS network (no NAT traversal); critical for both pipeline S3 access and SRA S3-hosted data downloads
- **NAT Gateway** — only for SRA downloads from NCBI that cannot use S3-hosted SRA data
- **Security Group for Batch workers**: Inbound: none. Outbound: HTTPS (443) to VPC endpoints and NAT gateway
- **VPC Flow Logs** enabled and shipped to CloudWatch for audit

### 10.4 Container Security

- **Pin base images to SHA256 digest** (not mutable tags like `ubuntu:22.04`) for reproducibility and supply chain security
- **Enable ECR image scanning** on push; block deployment of images with CRITICAL CVEs
- **Validate SRR IDs** match pattern `^SRR[0-9]{6,10}$` before use in shell commands (prevent injection)
- **No secrets in container images**; NCBI API key (if used) injected via Secrets Manager at runtime
- **Run as non-root user**: Dockerfiles should include `USER nonroot` where STAR and SRA tools permit. This limits the blast radius of container compromise. [Source: security]
- **Read-only root filesystem**: Set `readonlyRootFilesystem: true` in Batch job definitions; mount `/scratch` and `/tmp` as writable volumes. This prevents container processes from modifying the base image at runtime. [Source: security]
- **No privileged containers**: All Batch job definitions set `privileged: false`. No container requires elevated kernel capabilities. [Source: security]

### 10.5 Audit and Accountability

- **CloudTrail** enabled for all API calls
- **S3 access logging** on the pipeline bucket
- **DynamoDB** sample tracker provides complete provenance: which samples contributed to each tissue matrix
- **CloudWatch Logs** for all container stdout/stderr
- **Resource tagging**: All resources tagged with `Project=TranscriptomicsAtlas`, `Environment=Production`

---

## 11. Cost Estimation

### 11.1 Compute Costs

| Stage | Instance | On-Demand $/hr | Spot $/hr (~65% savings) | Avg time/sample | Total jobs | Total cost (Spot) |
|---|---|---|---|---|---|---|
| Index Build | r6i.8xlarge | $2.016 | N/A (On-Demand) | 2 hr | 1 | $4 |
| Stage 1: Download | c6id.xlarge | $0.2016 | $0.07 | 20 min | 7,250 | $169 |
| Stage 2: Alignment | r6i.4xlarge | $1.008 | $0.35 | 25 min | 7,250 | $1,057 |
| Stage 3: Normalization | r6i.large | $0.126 | N/A (On-Demand) | 15 min | 20 | $1 |
| **Compute Total** | | | | | | **~$1,231** |

### 11.2 Storage Costs

| Resource | Size | Duration | Cost |
|---|---|---|---|
| S3: FASTQ intermediates | ~17 TB (gzipped) | ~3 days avg (deleted per-sample) | ~$30 (prorated) |
| S3: Gene count files | ~2 GB | Permanent | $0.05/month |
| S3: STAR index | ~30 GB | Permanent | $0.69/month |
| S3: Final outputs | ~500 MB | Permanent | $0.01/month |
| S3: Logs | ~5 GB | 1 year | $0.12/month |
| EBS gp3 (transient, concurrent) | ~300 GB × 50 concurrent | ~1 week | ~$60 |
| **Storage Total** | | | **~$95** |

### 11.3 Other Costs

| Service | Cost |
|---|---|
| DynamoDB (on-demand) | ~$5 |
| Step Functions | ~$4 |
| Lambda | ~$1 |
| CloudWatch Logs | ~$10 |
| ECR storage | ~$1 |
| NAT Gateway (hourly + data) | ~$40 (minimized via S3-hosted SRA) |
| VPC Endpoints (Interface) | ~$22 |
| **Other Total** | **~$83** |

### 11.4 Total Cost Summary

| Scenario | Cost |
|---|---|
| **Optimized (Spot + per-sample FASTQ cleanup + S3 index)** | **~$1,410** |
| Conservative (On-Demand Stage 2 + separate stages + EFS) | ~$3,500 |
| Worst case (On-Demand + retries + extended runtime) | ~$5,000 |

**Cost sensitivity analysis** [Source: critical-review, performance]:
- The largest cost driver is STAR alignment Spot pricing. If Spot prices spike or On-Demand fallback is needed, alignment costs could triple to ~$3,000.
- Per-sample timing varies significantly: small samples (200 MB SRA) take ~8 min total; large samples (30 GB SRA) take ~100 min. The 25-min average assumes a typical distribution.
- Spot interruption rate for r6i.4xlarge in us-east-1 is typically 5–15%. With 3 retry attempts, this adds ~10% compute overhead.
- Budget for 30% cost overrun ($400–500) for retries, debugging, and download time variance.
- Set AWS Budgets alerts at $1,000, $2,000, and $3,500 thresholds.

### 11.5 Cost Optimization Opportunities [Source: performance]

1. **`--outSAMtype None`**: Already applied — eliminates BAM writing, reduces STAR runtime by ~30%.
2. **Per-sample FASTQ cleanup**: Already applied — deletes FASTQs from S3 after each successful alignment, reducing peak S3 storage from ~17 TB to ~1–2 TB.
3. **Graviton instances** (r7g family): ~20% cheaper than x86 equivalents. STAR supports ARM64 on Linux. Consider for future runs.
4. **Merged download+alignment jobs**: Eliminates all FASTQ S3 storage. Apply if S3 costs become significant.

---

## 12. Testing Approach

### 12.1 Phase 1: Unit Test (1 sample, ~1 hour, ~$1)

Test each stage independently with 1 known-good sample:

1. **Download test**: Download SRR13696760 (from the reference HPC scripts), convert to FASTQ, verify paired-end files exist and are non-empty.
2. **Index build test**: Build STAR index on r6i.8xlarge. Verify index files exist (~27-31 GB). Confirm `--sjdbGTFfile` was included.
3. **Alignment test**: Align the test sample. Verify `ReadsPerGene.out.tab` exists, has ~60,000 gene rows, and `Log.final.out` shows >50% uniquely mapped.
4. **Normalization test**: Run DESeq2 on 3–5 pre-existing count files. Verify output TSV has correct dimensions.
5. **Compare** STAR output metrics to those from the original HPC run (if available) to confirm equivalent results.

### 12.2 Phase 2: Integration Test (10 samples / 2 tissues, ~2 hours, ~$5)

1. Select 5 samples each from 2 well-represented tissues (e.g., liver, kidney).
2. Include 1–2 known-bad samples (very small file, non-human contamination) to test error handling and quality filtering.
3. Run the complete Step Functions workflow end-to-end.
4. Validate:
   - All samples tracked correctly in DynamoDB
   - Quality gate correctly excludes the bad samples
   - DESeq2 produces a valid output matrix with correct dimensions
   - Error handling, idempotency, and FASTQ cleanup all work
   - All logs present in CloudWatch and S3
5. Verify IAM roles are correctly scoped (no permission errors, no over-privilege).

### 12.3 Phase 3: Scale Test (100–250 samples / 5 tissues, ~4 hours, ~$30)

1. Select 5 diverse tissues with 20–50 samples each.
2. Run with production-level concurrency (30+ simultaneous alignment workers).
3. Stress-test:
   - Batch compute environment scaling behavior
   - Spot interruption handling (verify retries work)
   - NCBI download throttling behavior under concurrent load
   - S3 throughput and request rate
   - Step Functions concurrency limits
4. Validate:
   - Quality filtering produces expected pass/fail ratios
   - DESeq2 runs successfully for each tissue
   - Size factor distributions are reasonable (0.5–2.0 range)
5. **Measure actual cost** and compare to estimates. Refine per-job timing assumptions.

### 12.4 Phase 4: Full Production Run (7,250 samples / 20 tissues, ~24–48 hours)

1. Stagger tissue starts (5 tissues per day) to avoid overwhelming Spot market and SRA download capacity.
2. Monitor via CloudWatch dashboard:
   - Samples in each state (downloading, aligning, passed, failed)
   - Batch job queue depth and compute utilization
   - S3 storage growth
   - Cost accumulation
3. Run DESeq2 for each tissue as soon as its samples complete (don't wait for all tissues).
4. Final validation:
   - Each tissue has 100–200 passing samples
   - Normalized count matrices have expected dimensions (~60,000 genes × 100–200 samples)
   - No NaN/Inf values; all values ≥ 0

### 12.5 Biological Validation [Source: critical-review]

- **Housekeeping genes**: Spot-check 5 samples against published expression values for known housekeeping genes (GAPDH, ACTB).
- **Tissue-specific markers**: Verify tissue-specific genes show expected expression patterns (e.g., ALB high in liver, TTN high in heart muscle).
- **GTEx correlation**: Compare at least one tissue's normalized expression profile against GTEx v8 (publicly available). If our liver expression profile doesn't correlate (Spearman r > 0.7) with GTEx liver, something is wrong.
- **Reproducibility**: Re-run 5–10 random samples and confirm byte-identical count outputs (STAR is deterministic with `--runRNGseed`).

### 12.6 Missing Benchmarks to Measure During Testing [Source: performance]

The following performance benchmarks should be measured during Phases 2–3 and used to refine estimates before the full production run:

1. Actual `fasterq-dump` throughput on c6id.xlarge (CPU vs. I/O bound?)
2. STAR index load time from S3 download vs. EBS gp3 vs. instance store
3. Spot interruption rate for r6i.4xlarge in us-east-1 (compare to historical data)
4. NCBI `prefetch` throttling behavior under 30–50 concurrent connections
5. Memory high-water mark for STAR on largest samples (30 GB SRA, ~200M read pairs)
6. S3 multipart upload throughput for 20+ GB compressed FASTQ files
7. DESeq2 memory and runtime for 400 samples × 60K genes count matrix

---

## 13. Infrastructure as Code

### 13.1 Repository Structure

```
infrastructure/
├── main.tf                    # Provider config, backend
├── variables.tf               # Configurable parameters
├── vpc.tf                     # VPC, private/public subnets, NAT, VPC endpoints
├── s3.tf                      # Pipeline bucket with lifecycle rules, versioning, encryption
├── ecr.tf                     # ECR repos for 3 container images
├── batch.tf                   # Batch compute environments, job queues, job definitions
├── step-functions.tf          # State machine definitions (parameterized per tissue)
├── dynamodb.tf                # Sample tracking table with GSI on tissue
├── iam.tf                     # Per-stage IAM roles and policies (least-privilege)
├── lambda/                    # Quality gate + cleanup Lambda functions
│   ├── quality_gate.py
│   └── cleanup.py
├── cloudwatch.tf              # Dashboards, alarms, log groups
├── outputs.tf
containers/
├── sra-download/
│   ├── Dockerfile
│   └── download_and_convert.sh
├── star-align/
│   ├── Dockerfile
│   └── align.sh
└── deseq2-normalize/
    ├── Dockerfile
    └── normalize.R
manifests/
├── tissues_list.txt
├── generate_manifests.py       # SRA metadata query per tissue
└── pipeline-manifest.json      # Version pinning (see below)
```

### 13.2 Version Pinning [Source: maintainability]

Create a `pipeline-manifest.json` at the repository root that records all tool and reference versions:

```json
{
  "star_version": "2.7.11b",
  "sra_toolkit_version": "3.0.7",
  "deseq2_version": "1.42.0",
  "r_version": "4.3.2",
  "genome_assembly": "GRCh38",
  "ensembl_release": "110",
  "gtf_url": "https://ftp.ensembl.org/pub/release-110/gtf/homo_sapiens/Homo_sapiens.GRCh38.110.gtf.gz",
  "fasta_url": "https://ftp.ensembl.org/pub/release-110/fasta/homo_sapiens/dna/Homo_sapiens.GRCh38.dna.toplevel.fa.gz",
  "container_images": {
    "sra-download": "<account>.dkr.ecr.us-east-1.amazonaws.com/sra-download@sha256:...",
    "star-align": "<account>.dkr.ecr.us-east-1.amazonaws.com/star-align@sha256:...",
    "deseq2-normalize": "<account>.dkr.ecr.us-east-1.amazonaws.com/deseq2-normalize@sha256:..."
  }
}
```

---

## 14. Maintainability and Coupling Risks [Source: maintainability]

### 14.1 Identified Coupling Risks and Mitigations

**Risk 1: Implicit file naming conventions between stages.**
Stage 2 expects FASTQ files named `{SRR_ID}_1.fastq.gz`. Stage 3 expects `ReadsPerGene.out.tab` in a specific directory structure. These conventions are in shell scripts.
*Mitigation*: Centralize S3 path construction in a shared configuration (e.g., a paths module or environment variables sourced by all containers).

**Risk 2: Quality thresholds hardcoded in Lambda.**
*Mitigation*: Store thresholds in SSM Parameter Store or a config file on S3. The Lambda reads thresholds at invocation time, enabling per-tissue tuning without code changes.

**Risk 3: DynamoDB schema is implicit.**
*Mitigation*: Define the schema in Terraform (`dynamodb.tf`) with all attributes and GSIs. Add a shared constants file listing column names.

### 14.2 Decisions Expensive to Change Later

| Decision | Changeability | Note |
|---|---|---|
| S3 path structure | Low (after production) | All downstream tools and consumers depend on it |
| STAR `--quantMode GeneCounts` vs. Salmon | Low (after production) | Changes output format and DESeq2 import logic |
| Gene annotation version (Ensembl 110) | Medium | Changing version changes gene IDs in output |
| Region (us-east-1) | Very Low | SRA data is in us-east-1; moving adds cross-region costs |

### 14.3 Long-Term Maintainability Recommendations

1. **Separate data selection from processing**: Tissue lists, sample inclusion criteria, and quality thresholds should live in version-controlled config files, not in code.
2. **Emit structured JSON logs**: Each container outputs JSON with fields: `sample_id`, `tissue`, `stage`, `status`, `duration_seconds`, `metrics`. Enables CloudWatch Logs Insights queries.
3. **Plan for re-processing**: Support versioned runs (`s3://atlas/v1/`, `s3://atlas/v2/`) for periodic atlas updates as new SRA data becomes available.
4. **Container-level testing**: Each container can be tested locally with `docker run` using a single sample, without AWS infrastructure.

---

## 15. Monitoring and Observability

- **AWS Batch dashboard**: Monitor job queue depth, running/failed/succeeded counts per compute environment.
- **CloudWatch Logs**: All container stdout/stderr → CloudWatch log groups, structured as JSON for queryability.
- **CloudWatch Alarms**: Alert if failure rate > 20% for any tissue (likely systematic issue); alert on cost thresholds.
- **Step Functions console**: Real-time visual view of each tissue pipeline's progress.
- **DynamoDB dashboard**: Query per-tissue completion percentage, average mapping rate, QC pass rate.
- **Cost tracking**: AWS Budgets alerts at $1,000, $2,000, $3,500 thresholds. AWS Cost Explorer for actuals vs. estimates after each test phase.
- **Completion tracking**: DynamoDB table tracks per-sample status (PENDING → DOWNLOADING → ALIGNING → PASSED/FAILED → NORMALIZED).

---

## 16. Risk Register

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| NCBI/SRA download throttling | High | Medium (delays) | Use S3-hosted SRA data (`s3://sra-pub-run-odp/`), limit concurrency to 30–50, use NCBI API key |
| Spot instance interruptions | Medium | Low (retry handles it) | Mixed instance types, SPOT_CAPACITY_OPTIMIZED, Batch retry policy (3x) |
| Insufficient samples for rare tissues | Medium | High (incomplete atlas) | Pre-validate sample counts for all 20 tissues before production run |
| Wrong strandedness column in STAR counts | Medium | Critical (wrong results) | Default to unstranded (column 2); implement per-sample auto-detection as improvement |
| Batch effects across studies | High | Medium (noisy data) | Document limitation; consider ComBat-seq as optional post-processing |
| STAR OOM on large files | Low | Low (retry on bigger instance) | Set memory limits; `--outSAMtype None` reduces memory needs |
| Sample curation quality (SRA metadata noise) | High | Medium (wasted compute) | Manually curate manifests; QC filter catches non-human samples |
| Pipeline state loss | Low | Low (Step Functions durable) | Step Functions maintains state; DynamoDB tracks per-sample status |
| AWS service quota limits (Spot vCPUs) | Medium | Medium (reduced throughput) | Request quota increase before starting; default may be 256 |
| Cost overrun | Medium | Medium | AWS Budgets alerts; Batch maxvCpus limits; kill switch via Batch CE disable |
| No adapter trimming or QC | Medium | Low (STAR soft-clips adapters) | For production atlas, consider adding fastp step (~5 min/sample) [Source: critical-review] |
| Supply chain (Docker base images) | Low | Medium | Pin images to digest; ECR scanning; maintain internal binary mirror [Source: security] |

### Weakest Points in This Plan [Source: critical-review]

1. **Sample curation is the largest unaddressed risk.** Building a curated manifest of ~7,250 SRA accessions requires domain expertise and is a multi-week effort.
2. **Strandedness handling defaults to unstranded.** A proper solution would auto-detect per sample from STAR output column comparison.
3. **No adapter trimming.** Adding fastp before alignment (~5 min/sample) would improve mapping rates for contaminated libraries.
4. **DESeq2 normalization across heterogeneous studies.** Size factor normalization corrects for sequencing depth but not batch effects. Consider TPM for cross-sample comparison or ComBat-seq for batch correction.
5. **Provenance tracking**: The DynamoDB table tracks processing status but a metadata table linking SRR_ID → tissue → QC status → inclusion in final matrix should be exported as part of the final deliverable.

---

## 17. Implementation Timeline

| Week | Activity |
|---|---|
| Week 1 | Sample curation: build and validate SRA manifest for all 20 tissues; request AWS service quota increases |
| Week 2 | Infrastructure setup: Docker images, Batch compute environments, S3 bucket, VPC, IAM roles, Terraform deployment |
| Week 3 | Phase 1 + Phase 2 testing: single-sample validation and 10-sample integration test |
| Week 4 | Phase 3 testing: 100–250 sample scale test, cost validation, parameter tuning |
| Weeks 5–6 | Full production run: all 7,250 samples, DESeq2 normalization, biological validation |
| Week 7 | Validation: compare against GTEx, generate QC reports, document results, cleanup infrastructure |

**Total calendar time: ~7 weeks**
**Total active engineering: ~3–4 weeks** (Weeks 1 and 5 overlap with pipeline execution)

---

## 18. Appendix: Per-Sample Timing Breakdown [Source: performance]

| Phase | Small sample (200 MB SRA) | Medium sample (2 GB SRA) | Large sample (30 GB SRA) |
|---|---|---|---|
| prefetch download | 1 sec | 5 sec | 60 sec |
| fasterq-dump | 1 min | 5 min | 30 min |
| pigz compression | 30 sec | 3 min | 15 min |
| S3 upload (FASTQs) | 5 sec | 30 sec | 5 min |
| S3 download (for STAR) | 5 sec | 30 sec | 3 min |
| STAR index loading | 1 min | 1 min | 1 min |
| STAR alignment | 3 min | 10 min | 45 min |
| S3 upload (counts) | 1 sec | 1 sec | 1 sec |
| **Total (Stages 1+2)** | **~6 min** | **~20 min** | **~100 min** |
