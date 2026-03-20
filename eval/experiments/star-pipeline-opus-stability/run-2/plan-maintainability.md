# Plan

## AWS-Based RNA-seq Pipeline for the Human Transcriptomics Atlas

### 1. Architecture Overview

This pipeline processes ~7,250 SRA files (~17 TB compressed) across 20 human tissue types through three sequential stages: download/convert, STAR alignment, and DESeq2 normalization. All infrastructure runs in AWS us-east-1, co-located with the NCBI SRA data on S3, to eliminate cross-region data transfer costs.

**Core AWS Services:**

| Service | Role |
|---|---|
| AWS Batch | Job scheduling, compute orchestration, retry logic |
| Amazon ECR | Docker image registry for pipeline containers |
| Amazon S3 | Persistent storage for results, genome index, and logs |
| Amazon DynamoDB | Sample tracking, processing metadata, idempotency checks |
| Amazon EFS | Shared filesystem for STAR genome index distribution |
| Amazon CloudWatch | Metrics, alarms, dashboards |
| AWS Step Functions | Tissue-level workflow coordination (alignment → normalization) |
| Terraform | Infrastructure-as-code for all resources |

**High-level data flow:**

```
NCBI SRA (S3, us-east-1)
    |
    v
+-------------------------------------------------------+
|  AWS Batch Job Queue (one job per SRA ID)              |
+------------------------+------------------------------+
                         | dispatch
                         v
+-------------------------------------------------------+
|  AWS Batch Compute Environment (Spot EC2 fleet)        |
|  +---------------------------------------------------+ |
|  | Container per sample:                              | |
|  |  1. prefetch SRA -> local scratch (EBS)            | |
|  |  2. fasterq-dump SRA -> FASTQ on local scratch     | |
|  |  3. STAR align FASTQ -> GeneCounts (index via EFS) | |
|  |  4. Upload ReadsPerGene.out.tab + logs -> S3       | |
|  |  5. Record metadata -> DynamoDB                    | |
|  |  6. Local intermediates auto-cleaned on exit       | |
|  +---------------------------------------------------+ |
+-------------------------------------------------------+
                         |
                         v
+-------------------------------------------------------+
|  S3: s3://atlas-results/{tissue}/counts/               |
+------------------------+------------------------------+
                         | Step Functions trigger
                         v
+-------------------------------------------------------+
|  DESeq2 normalization (Batch job per tissue, R container)|
|  -> Normalized expression matrices (TSV) -> S3         |
+-------------------------------------------------------+
```

---

### 2. Pipeline Orchestration

#### 2.1 AWS Batch as the Scheduling Layer

AWS Batch manages all compute scheduling, retry logic, and EC2 lifecycle. This replaces the SLURM job scheduler from the original HPC scripts.

**Job definition — alignment job:**
- Container image: ECR-hosted Docker image with SRA Toolkit, STAR, Python 3, boto3
- vCPUs: 8
- Memory: 60 GiB
- Mount points: EFS (read-only, for STAR index), local scratch volume (EBS)
- Retry strategy: 3 attempts with exponential backoff
- Timeout: 120 minutes

**Job definition — normalization job:**
- Container image: ECR-hosted Docker image with R 4.x, DESeq2, BiocManager
- vCPUs: 2
- Memory: 16 GiB
- Timeout: 30 minutes

**Job queue configuration:**
- Priority: 1 (single queue)
- Compute environment: Spot-based EC2 fleet
- Fair-share scheduling policy: equal weight across tissue types to prevent any single tissue from monopolizing the fleet

**Submitting jobs:** A Python submission script reads the sample manifest CSV and submits one Batch job per SRA ID. Each job receives environment variables: `SRA_ID`, `TISSUE_TYPE`, `S3_OUTPUT_PREFIX`, `DYNAMODB_TABLE`.

```python
# submit_jobs.py (excerpt)
import boto3, csv

batch = boto3.client('batch')

with open('manifest.csv') as f:
    for row in csv.DictReader(f):
        batch.submit_job(
            jobName=f"star-{row['sra_id']}",
            jobQueue='atlas-alignment-queue',
            jobDefinition='star-alignment:3',
            containerOverrides={
                'environment': [
                    {'name': 'SRA_ID', 'value': row['sra_id']},
                    {'name': 'TISSUE_TYPE', 'value': row['tissue']},
                ]
            }
        )
```

#### 2.2 Dependencies Between Stages

**Per-sample stages (download + alignment)** are atomic — they run inside a single Batch job. There is no value in splitting download and alignment into separate jobs because:
- FASTQ intermediates are large (average 7.5x the SRA file, up to 17x for outliers), making cross-job data transfer expensive
- STAR's index must already be in memory, so using a cheaper instance for download alone saves nothing
- Local EBS I/O is faster than any network transfer for intermediates

**Cross-sample stage (normalization)** depends on all per-sample jobs completing for a tissue. This is coordinated via AWS Step Functions:

1. A Step Function state machine per tissue monitors DynamoDB for completion counts
2. When the number of successfully aligned samples (mapping rate >= quality threshold) reaches the target (100-200 per tissue), the state machine submits a DESeq2 normalization Batch job
3. A CloudWatch Events rule triggers a Lambda every 15 minutes to evaluate tissue completion status

This separation means normalization logic and triggering logic are independent of the alignment pipeline.

#### 2.3 Parallelism Model

Parallelism is achieved by running many single-sample jobs concurrently, not by parallelizing within a sample. Each Batch job processes exactly one SRA ID. AWS Batch's managed compute environment scales the EC2 fleet to match the pending job count, up to a configured maximum (e.g., 50 instances).

**Why single-sample-per-job:** The SLURM scripts follow the same pattern — one SBATCH job per SRA ID (`master_skrypt_star.sh` loops over SRA IDs and submits one `sbatch` per ID). This maps directly to one Batch job per SRA ID. It simplifies error handling (a failed sample doesn't affect others), resource accounting (each job's cost is attributable), and retry logic (Batch retries individual jobs).

---

### 3. Resource Management

#### 3.1 Compute Environment — Alignment Workers

**Instance selection:**

| Parameter | Value |
|---|---|
| Instance types | r6a.2xlarge, r7a.2xlarge (fallback: r6i.2xlarge, r5a.2xlarge) |
| vCPUs | 8 |
| RAM | 64 GiB |
| Allocation strategy | SPOT_PRICE_CAPACITY_OPTIMIZED |
| On-demand price (r7a.2xlarge) | ~$0.61/hr |
| Spot price (typical) | ~$0.18-0.25/hr |

**Why 64 GiB, 8 vCPU:** The SLURM scripts request 180 GB memory and 12 cores, but this is over-provisioned. STAR's genome index for GRCh38 is ~30 GiB (loaded into shared memory). Alignment working memory adds 1-20 GiB depending on sample size. 64 GiB provides sufficient headroom. The original SLURM `--ntasks-per-node=12` allocates 12 cores, but STAR's `--runThreadN 8` in the star_index.slurm suggests 8 threads is the intended parallelism. Eight physical cores on AMD EPYC (no SMT) provide the best throughput-per-dollar for STAR.

**Multiple instance types for Spot resilience:** Specifying 4 instance families increases the available Spot capacity pool, reducing interruption rates. AWS Batch automatically selects the cheapest available type.

#### 3.2 Storage per Worker

Each Batch compute instance includes an EBS root volume configured in the launch template:

| Parameter | Value |
|---|---|
| Volume type | gp3 |
| Size | 600 GiB |
| Throughput | 500 MiB/s |
| IOPS | 3,000 |

**Sizing rationale:**
- The original SRA script uses `fastq-dump --split-files` (we upgrade to `fasterq-dump --split-files` for parallel conversion)
- Largest SRA file: 30 GB compressed
- Worst-case FASTQ expansion: up to 17x = ~510 GB
- fasterq-dump needs temporary space during conversion
- 600 GiB accommodates the worst case with margin
- After alignment completes, all local files are deleted before the next job runs

Batch jobs use the instance's local scratch space (`/scratch`) and clean up on exit. The EBS volume persists across jobs on the same instance — no per-job volume provisioning overhead.

#### 3.3 STAR Genome Index Distribution via EFS

| Parameter | Value |
|---|---|
| Filesystem | Amazon EFS (General Purpose, Bursting throughput) |
| Size | ~35 GiB (index + metadata) |
| Mount mode | Read-only by workers |

**Index preparation (one-time):**

```bash
STAR --runThreadN 8 \
     --runMode genomeGenerate \
     --genomeDir /efs/index/hg38 \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
     --limitGenomeGenerateRAM 60000000000
```

This matches the pattern in `star_index.slurm` which runs `STAR --runThreadN 8 --runMode genomeGenerate` with the toplevel FASTA. The original script omits the GTF, but the task requires `--quantMode GeneCounts`, which needs gene annotations — so the GTF must be provided at index build time.

**Why EFS over alternatives:**
- STAR loads the entire index into shared memory at startup (~30 GiB). With EFS, each worker reads the index once during STAR's `--genomeLoad LoadAndKeep` phase
- No need to manage a dedicated NFS server instance (unlike a self-managed NFS EC2 instance, which is a single point of failure)
- EFS is mounted automatically via the Batch compute environment's launch template
- The index is read-once-per-instance, so EFS burst throughput is sufficient
- **Backup:** The index is also stored in S3 as a tarball for disaster recovery and reproducibility

**Alternative considered — baking index into AMI:** Would make the AMI 30+ GiB, slowing instance boot significantly. Not recommended.

**Alternative considered — S3 download per worker:** Each worker downloads ~30 GiB from S3 to local EBS before starting. Adds 3-5 minutes of startup time per instance and requires additional EBS space. Viable as a fallback if EFS has issues.

#### 3.4 STAR Shared Memory Optimization

STAR supports loading its genome index into shared memory (`--genomeLoad LoadAndKeep`). When multiple Batch jobs run on the same EC2 instance sequentially, the first job loads the index and subsequent jobs reuse it without re-loading. This saves 5-10 minutes per job after the first.

However, AWS Batch by default may schedule only one job per instance (depending on vCPU allocation). To exploit shared memory:
- Configure Batch job vCPUs to 8 (matching the instance's 8 vCPUs) so one job runs at a time
- Configure the compute environment with `desiredvCpus` to control fleet size
- STAR loads the index with `--genomeLoad LoadAndKeep` on first invocation
- Subsequent jobs on the same instance find the index already in shared memory

---

### 4. Per-Sample Processing Detail

#### 4.1 Container Entrypoint Script

The container runs a single script (`process_sample.sh`) that implements all three per-sample stages:

```bash
#!/bin/bash
set -euo pipefail

SRA_ID="${SRA_ID}"
TISSUE="${TISSUE_TYPE}"
SCRATCH="/scratch/${SRA_ID}"
INDEX="/efs/index/hg38"
S3_BUCKET="s3://atlas-results"
DYNAMO_TABLE="atlas-sample-tracking"

mkdir -p "${SCRATCH}"/{sra,fastq,star_output,tmp}

# ---- Stage 1: Download and Convert ----
echo "[$(date)] Downloading ${SRA_ID}..."
prefetch --max-size 35G "${SRA_ID}" -O "${SCRATCH}/sra/"

echo "[$(date)] Converting to FASTQ..."
fasterq-dump --split-files --threads 8 --temp "${SCRATCH}/tmp" \
    "${SCRATCH}/sra/${SRA_ID}/${SRA_ID}.sra" -O "${SCRATCH}/fastq/"

# Clean up SRA file immediately to reclaim disk space
rm -rf "${SCRATCH}/sra/"

# ---- Stage 2: Alignment ----
echo "[$(date)] Running STAR alignment..."
STAR --runThreadN 8 \
     --genomeDir "${INDEX}" \
     --genomeLoad LoadAndKeep \
     --readFilesIn "${SCRATCH}/fastq/${SRA_ID}_1.fastq" \
                   "${SCRATCH}/fastq/${SRA_ID}_2.fastq" \
     --outSAMtype BAM SortedByCoordinate \
     --quantMode GeneCounts \
     --outFileNamePrefix "${SCRATCH}/star_output/${SRA_ID}_" \
     --limitBAMsortRAM 10000000000

# Clean up FASTQ files immediately
rm -rf "${SCRATCH}/fastq/"

# ---- Stage 3: Quality Check and Upload ----
MAPPING_RATE=$(parse_mapping_rate "${SCRATCH}/star_output/${SRA_ID}_Log.final.out")
TOTAL_READS=$(parse_total_reads "${SCRATCH}/star_output/${SRA_ID}_Log.final.out")

echo "[$(date)] Mapping rate: ${MAPPING_RATE}%, Total reads: ${TOTAL_READS}"

# Upload results to S3
aws s3 cp "${SCRATCH}/star_output/${SRA_ID}_ReadsPerGene.out.tab" \
    "${S3_BUCKET}/${TISSUE}/counts/${SRA_ID}_ReadsPerGene.out.tab"
aws s3 cp "${SCRATCH}/star_output/${SRA_ID}_Log.final.out" \
    "${S3_BUCKET}/${TISSUE}/logs/${SRA_ID}_Log.final.out"

# Record metadata in DynamoDB
python3 /app/record_metadata.py \
    --table "${DYNAMO_TABLE}" \
    --sra-id "${SRA_ID}" \
    --tissue "${TISSUE}" \
    --mapping-rate "${MAPPING_RATE}" \
    --total-reads "${TOTAL_READS}" \
    --status "completed"

# Cleanup
rm -rf "${SCRATCH}"
echo "[$(date)] Done processing ${SRA_ID}"
```

**Key differences from the original SLURM scripts:**
- The original `sra.slurm` uses `fastq-dump --split-files` — we use `fasterq-dump --split-files --threads 8` which is significantly faster (parallel conversion)
- The original `star.slurm` uses `--soloCBwhitelist None --soloType CB_UMI_Simple` which are single-cell RNA-seq parameters — the atlas pipeline uses bulk RNA-seq, so these are replaced with `--quantMode GeneCounts` for gene-level counting
- The original `star.slurm` omits `--quantMode GeneCounts` — we add it to produce the `ReadsPerGene.out.tab` file needed by DESeq2
- The original `star_index.slurm` omits the GTF file — we include it because `--quantMode GeneCounts` requires gene annotations at index build time
- Read file order: the original `star.slurm` reads `_2.fastq` then `_1.fastq` (reversed). This may be intentional for the original single-cell workflow but for standard paired-end alignment, `_1.fastq` (R1) should come first

#### 4.2 Early Stopping for Low-Quality Samples

A background monitoring process watches STAR's `Log.progress.out` during alignment. If the mapping rate falls below 30% after at least 10% of reads have been processed, the STAR process is terminated early:

```python
# early_stop_monitor.py
import time, os, signal, re

def monitor_star(star_pid, progress_file, threshold=0.30, min_pct=0.10):
    """Monitor STAR alignment and kill if mapping rate is too low."""
    while True:
        time.sleep(30)
        if not os.path.exists(progress_file):
            continue
        with open(progress_file) as f:
            lines = f.readlines()
        if len(lines) < 2:
            continue
        # Parse last line: timestamp | started | mapped | pct_mapped | ...
        last = lines[-1].strip().split('|')
        if len(last) < 6:
            continue
        mapped_pct = float(last[5].strip().rstrip('%')) / 100.0
        # Estimate progress from reads started vs expected total
        if mapped_pct < threshold and progress_sufficient(lines, min_pct):
            os.kill(star_pid, signal.SIGTERM)
            return "early_stopped", mapped_pct
    return "completed", mapped_pct
```

The monitoring process runs as a background thread in `process_sample.sh`. If early stopping triggers, the sample is marked as `low_mapping_rate` in DynamoDB and the job exits with success (not a retry candidate).

This optimization is valuable because SRA metadata filtering cannot reliably exclude all low-quality or non-human samples. Early stopping avoids wasting 15-120 minutes of alignment time on samples that will be discarded anyway.

#### 4.3 Disk Space Management

The worst-case disk usage scenario:
1. SRA file downloaded: up to 30 GB
2. FASTQ expansion: up to 17x = 510 GB (but SRA file is deleted first, so net ~510 GB)
3. BAM output: ~1-2x the FASTQ size, but written incrementally while FASTQ is being read

The script deletes intermediates eagerly:
- SRA file deleted immediately after FASTQ conversion
- FASTQ files deleted immediately after alignment completes
- All scratch space cleaned on exit

For the 97% of samples where the SRA file is under 10 GB, actual disk usage peaks at ~170 GB — well within the 600 GiB allocation.

---

### 5. Normalization (DESeq2)

Normalization is a cross-sample operation that runs once per tissue type after all qualifying samples have been aligned.

#### 5.1 Trigger Mechanism

An AWS Step Functions state machine per tissue type polls DynamoDB at 15-minute intervals:

```
State: CheckTissueCompletion
  -> Query DynamoDB: count samples WHERE tissue = X AND status = "completed" AND mapping_rate >= 0.30
  -> If count >= target (100-200): -> Submit normalization Batch job
  -> If count < target AND pending jobs exist: -> Wait 15 minutes -> Loop
  -> If count < target AND no pending jobs: -> Alert (insufficient samples for tissue)
```

Alternatively, a simpler approach: after all Batch alignment jobs complete (monitored via Batch job status), run a single coordination script that queries DynamoDB and submits normalization jobs for all qualifying tissues.

#### 5.2 Normalization Script

The DESeq2 normalization adapts the existing R script (`salmon_deseq_tximport_export_atlas.R`) but with significant modifications:

```r
library(DESeq2)

args <- commandArgs(trailingOnly = TRUE)
tissue <- args[1]
s3_bucket <- args[2]
dynamo_table <- args[3]

# 1. Query DynamoDB for qualifying samples
# (via a Python helper that writes a sample list)
system(paste("python3 /app/get_qualifying_samples.py",
             "--table", dynamo_table,
             "--tissue", tissue,
             "--min-mapping-rate 0.30",
             "--min-reads 1000000",
             "--output /tmp/sample_list.csv"))

samples <- read.csv("/tmp/sample_list.csv")

# 2. Download count files from S3
count_dir <- "/tmp/counts"
dir.create(count_dir, recursive = TRUE)
for (sra_id in samples$sra_id) {
    s3_path <- paste0(s3_bucket, "/", tissue, "/counts/", sra_id, "_ReadsPerGene.out.tab")
    local_path <- file.path(count_dir, paste0(sra_id, "_ReadsPerGene.out.tab"))
    system(paste("aws s3 cp", s3_path, local_path))
}

# 3. Build count matrix from STAR ReadsPerGene.out.tab files
# STAR GeneCounts output has 4 columns: gene_id, unstranded, sense, antisense
# Select column 2 (unstranded) for unstranded libraries, or detect strandedness
count_files <- list.files(count_dir, full.names = TRUE)
count_list <- lapply(count_files, function(f) {
    df <- read.table(f, header = FALSE, sep = "\t", skip = 4)  # skip first 4 summary lines
    setNames(df$V2, df$V1)  # gene_id -> unstranded count
})
count_matrix <- do.call(cbind, count_list)
colnames(count_matrix) <- samples$sra_id

# 4. DESeq2 size factor normalization
# Note: original script uses DESeqDataSetFromTximport with Salmon and ~ condition design
# For the atlas we use STAR GeneCounts directly and ~ 1 (intercept-only) design
# because we are computing baseline expression, not differential expression
col_data <- data.frame(
    sample = samples$sra_id,
    row.names = samples$sra_id
)
dds <- DESeqDataSetFromMatrix(
    countData = count_matrix,
    colData = col_data,
    design = ~ 1
)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

# 5. Outlier detection via size factors
size_factors <- sizeFactors(dds)
sf_median <- median(size_factors)
sf_mad <- mad(size_factors)
outliers <- abs(size_factors - sf_median) > 3 * sf_mad
if (any(outliers)) {
    cat("Removing", sum(outliers), "outlier samples based on size factors\n")
    dds <- dds[, !outliers]
    dds <- estimateSizeFactors(dds)
    normalized_counts <- counts(dds, normalized = TRUE)
}

# 6. Export
output_file <- paste0("/tmp/", tissue, "_normalized_counts.tsv")
write.table(normalized_counts, file = output_file, sep = "\t", quote = FALSE, col.names = NA)
system(paste("aws s3 cp", output_file,
             paste0(s3_bucket, "/", tissue, "/normalized/", tissue, "_normalized_counts.tsv")))

# Export sample metadata
meta_file <- paste0("/tmp/", tissue, "_sample_metadata.tsv")
write.table(samples, file = meta_file, sep = "\t", quote = FALSE, row.names = FALSE)
system(paste("aws s3 cp", meta_file,
             paste0(s3_bucket, "/", tissue, "/normalized/", tissue, "_sample_metadata.tsv")))
```

**Key differences from the original R script:**
- Original uses `tximport` with Salmon `quant.sf` files — atlas uses STAR `ReadsPerGene.out.tab` directly
- Original uses `DESeqDataSetFromTximport` — atlas uses `DESeqDataSetFromMatrix`
- Original uses `~ condition` design for differential expression — atlas uses `~ 1` for baseline normalization only
- Added outlier detection via size factor deviation
- Added S3 I/O for cloud operation

#### 5.3 Output

Per-tissue outputs uploaded to `s3://atlas-results/{tissue}/normalized/`:
- `{tissue}_normalized_counts.tsv` — genes (rows) x samples (columns), DESeq2 size-factor normalized
- `{tissue}_sample_metadata.tsv` — SRA IDs, mapping rates, read counts, processing timestamps

---

### 6. Error Handling

#### 6.1 Error Categories and Responses

| Error | Detection | Response | Retry? |
|---|---|---|---|
| **Download failure** (network timeout, SRA unavailable) | Non-zero exit from `prefetch` | Batch automatic retry (up to 3 attempts) | Yes |
| **Corrupt SRA file** | `fasterq-dump` fails or produces empty FASTQ | Mark "corrupt" in DynamoDB, exit 0 (no retry) | No |
| **Disk space exhaustion** | Pre-flight size check or `fasterq-dump` I/O error | Log warning, exit with failure (retry may succeed on a fresh instance) | Yes (1 attempt) |
| **Low mapping rate** | Early stopping monitor or post-alignment check | Mark "low_mapping_rate" in DynamoDB, exit 0 | No |
| **STAR crash / OOM** | Non-zero exit, no output files | Batch automatic retry | Yes |
| **Spot interruption** | EC2 termination notice (Batch handles gracefully) | Job returns to queue, retried on another instance | Yes |
| **EFS unavailable** | Mount failure at boot | Instance fails health check, replaced by Batch | Yes |
| **DynamoDB write failure** | boto3 exception | Retry with exponential backoff (3 attempts) | Yes |

#### 6.2 Idempotency

Before processing, the container script checks DynamoDB:
- If the SRA ID already has `status = "completed"`, exit immediately (duplicate job)
- If it has `status = "in_progress"` with a recent timestamp (< 2 hours), exit (another worker is handling it)
- Otherwise, set `status = "in_progress"` with current timestamp and proceed

This prevents duplicate work from Batch retries or duplicate job submissions.

#### 6.3 Distinguishing Retryable vs. Non-Retryable Failures

The container script uses exit codes to communicate failure type to Batch:
- **Exit 0:** Success, or non-retryable failure (corrupt data, low mapping rate). The script writes the actual status to DynamoDB before exiting.
- **Exit 1:** Retryable failure (network error, transient OOM). Batch will retry.

This is critical for cost efficiency: retrying a sample that produces a 5% mapping rate wastes resources, while retrying a network timeout is worthwhile.

---

### 7. Data Flow and Storage Lifecycle

#### 7.1 Storage Tiers

| Data | Location | Lifecycle |
|---|---|---|
| SRA compressed files | NCBI S3 (source) | Read-only, never copied permanently |
| FASTQ intermediates | Worker local EBS | Deleted after alignment |
| BAM files | Worker local EBS | Deleted after gene count extraction (not uploaded — only counts are needed) |
| `ReadsPerGene.out.tab` (gene counts) | S3 Standard | Permanent (input to normalization) |
| `Log.final.out` (alignment metrics) | S3 Standard | Permanent (audit trail) |
| Normalized count matrices | S3 Standard | Permanent (final output) |
| STAR genome index | EFS + S3 backup | Permanent (reusable) |
| Processing metadata | DynamoDB | Permanent (audit trail) |

#### 7.2 S3 Bucket Structure

```
s3://atlas-results/
├── index/
│   └── hg38_ensembl111.tar.gz          # Backup of STAR index
├── manifests/
│   └── manifest_v1.csv                  # Version-controlled input list
├── adipose_tissue/
│   ├── counts/
│   │   ├── SRR13696760_ReadsPerGene.out.tab
│   │   └── ...
│   ├── logs/
│   │   ├── SRR13696760_Log.final.out
│   │   └── ...
│   └── normalized/
│       ├── adipose_tissue_normalized_counts.tsv
│       └── adipose_tissue_sample_metadata.tsv
├── breast_cells/
│   ├── counts/ ...
│   ├── logs/ ...
│   └── normalized/ ...
└── ... (20 tissue directories)
```

#### 7.3 Intermediate File Cleanup

No intermediate files persist between samples on a worker. The container script's `trap` handler ensures cleanup even on failure:

```bash
cleanup() {
    rm -rf "${SCRATCH}" 2>/dev/null || true
}
trap cleanup EXIT
```

Because AWS Batch recycles EC2 instances across jobs, the local EBS volume is reused. However, if a job crashes without cleanup, subsequent jobs on the same instance may find leftover files. Each job therefore cleans up any pre-existing content in its scratch directory at startup.

#### 7.4 Final Data Volume Estimate

- Per-sample `ReadsPerGene.out.tab`: ~500 KB
- Per-sample `Log.final.out`: ~2 KB
- 7,250 samples: ~3.6 GB counts + ~15 MB logs
- 20 normalized matrices: ~200 MB total
- **Total permanent S3 storage: ~4 GB** — negligible cost

---

### 8. Quality Filtering

Quality filtering is applied at four stages, with all thresholds defined in a single configuration file for maintainability:

```yaml
# quality_config.yaml
quality_thresholds:
  metadata_selection:
    organism: "Homo sapiens"
    platform: "ILLUMINA"
    layout: "PAIRED"
    min_size_mb: 200
    max_size_mb: 30000
    samples_per_tissue: 400  # oversample to account for filtering
  early_stopping:
    enabled: true
    min_pct_reads_processed: 0.10
    min_mapping_rate: 0.30
  post_alignment:
    min_uniquely_mapped_pct: 0.30
    min_total_reads: 1000000
  normalization:
    max_size_factor_zscore: 3.0
    target_samples_per_tissue: [100, 200]
```

#### 8.1 Pre-Pipeline (Metadata-Level)

SRA metadata queries via the NCBI Entrez API or BigQuery (SRA metadata tables) filter for:
- Organism: Homo sapiens
- Platform: Illumina
- Library layout: paired-end
- Compressed size: 200 MB – 30 GB

Up to 400 SRA IDs are sampled per tissue to account for ~50% attrition through subsequent quality filtering. The manifest CSV is version-controlled.

**Known limitation:** SRA metadata can contain false positives (non-human data passing organism filters, single-cell libraries mislabeled as bulk). This is why downstream quality filters are essential.

#### 8.2 During Alignment (Early Stopping)

As described in Section 4.2 — terminate STAR if mapping rate < 30% after processing >= 10% of reads. Catches non-human contamination and single-cell data that passed metadata filters.

#### 8.3 Post-Alignment

After STAR completes, `Log.final.out` provides final alignment metrics. Exclude samples with:
- Uniquely mapped reads < 30%
- Total input reads < 1 million (too shallow for meaningful expression quantification)

These samples are uploaded to S3 for auditability but marked as `filtered_out` in DynamoDB and excluded from normalization.

#### 8.4 During Normalization

DESeq2 size factor estimation can detect extreme outliers. Samples with size factors > 3 MAD from the tissue median are removed and normalization is re-run. This catches mislabeled tissues, library preparation artifacts, and other systematic biases not detectable from alignment metrics alone.

---

### 9. Cost Estimation

#### 9.1 Compute Costs (Alignment)

**Per-sample timing estimates** (based on SLURM script time limits and typical RNA-seq processing):
- Download + FASTQ conversion: 5-30 minutes (median ~10 min)
- STAR alignment: 5-120 minutes (median ~15 min for typical 2-5 GB SRA files)
- Total per-sample: median ~25 min, mean ~35 min

**Fleet-level estimates:**
- 7,250 samples x 35 min average = ~4,230 instance-hours
- With early stopping (~20% savings on failed samples at ~50% failure rate): ~3,800 effective instance-hours
- At 40 concurrent workers: ~95 hours wall-clock time (~4 days)

| Component | On-Demand (r7a.2xlarge) | Spot (~65% discount) |
|---|---|---|
| EC2 compute (3,800 instance-hours) | ~$2,313 | ~$810 |
| EBS gp3 600 GiB (40 instances x 95 hrs) | ~$38 | ~$38 |
| **Alignment subtotal** | **~$2,351** | **~$848** |

**Note:** These are conservative estimates. Actual costs depend heavily on the sample size distribution. If most samples are small (1-3 GB SRA), median processing time drops significantly.

#### 9.2 Infrastructure Costs

| Component | Estimated Cost |
|---|---|
| EFS (35 GiB, ~95 hours of access) | ~$5 |
| DynamoDB (on-demand, ~30K read/write operations) | < $1 |
| S3 storage (~4 GB permanent) | < $0.10/month |
| Step Functions (20 state machines, ~1000 transitions) | < $1 |
| CloudWatch (metrics, logs, alarms) | ~$10 |
| ECR (container storage) | < $1 |
| Data transfer (within us-east-1) | $0 (free within AZ/region for S3, EFS) |
| DESeq2 normalization (20 jobs, ~10 min each) | < $5 |

#### 9.3 Total Estimated Cost

| Scenario | Estimated Total |
|---|---|
| On-demand, no optimizations | ~$2,400 |
| On-demand + early stopping | ~$2,100 |
| Spot + early stopping | **~$880** |
| Spot + early stopping + aggressive instance recycling | ~$750 |

#### 9.4 Cost Controls

- **AWS Budgets alarm** at $1,000 (expected Spot cost + 15% buffer)
- **Batch compute environment maxvCpus** caps fleet size
- **Per-job timeout** (120 min) prevents runaway costs from stuck alignment jobs
- **DynamoDB audit trail** enables per-tissue cost attribution (record instance-hours per sample)

---

### 10. Testing Approach

#### 10.1 Phase 1 — Local Validation (Single Sample, No AWS)

**Goal:** Verify the container processes one sample correctly.

1. Build the Docker image locally
2. Download one known-good SRA file (e.g., `SRR13696760` from the original SLURM scripts)
3. Run the container with a local STAR index and mock DynamoDB/S3 (using LocalStack or file-system stubs)
4. Verify: FASTQ files produced, STAR alignment completes, `ReadsPerGene.out.tab` has expected format and non-zero counts
5. Compare gene counts against the existing HPC results (if available) to ensure identical processing

**Cost:** $0 (local compute only)

#### 10.2 Phase 2 — Single-Sample AWS Integration (1 file)

**Goal:** Validate AWS infrastructure wiring.

1. Deploy Terraform infrastructure (Batch, EFS, S3, DynamoDB)
2. Submit one Batch job for a known-good SRA ID
3. Verify: Batch schedules the job, EC2 instance launches, EFS mounts correctly, STAR index loads, alignment completes, results appear in S3, metadata in DynamoDB
4. Check CloudWatch for logs and metrics

**Cost:** ~$0.50

#### 10.3 Phase 3 — Small Batch (20 files, 2 tissues)

**Goal:** Validate orchestration, error handling, and Spot instance behavior.

1. Submit 20 jobs (10 per tissue, mix of known-good and expected-to-fail SRA IDs)
2. Verify: parallel execution, retries on failures, DynamoDB tracking, S3 output paths
3. Manually terminate one instance mid-processing to test Spot interruption recovery
4. Include at least one SRA ID known to produce low mapping rates to test early stopping
5. Run DESeq2 normalization on the results

**Cost:** ~$5-10

#### 10.4 Phase 4 — Medium-Scale Validation (500 files, 4 tissues)

**Goal:** Performance validation and cost calibration.

1. Submit 500 jobs across 4 tissues with 15-20 concurrent workers
2. Monitor: throughput, Spot interruption rate, EFS performance during burst, average per-sample time
3. Compare actual costs against estimates to refine projections
4. Validate normalized output quality (PCA plots, known tissue-specific gene expression patterns)

**Cost:** ~$30-60

#### 10.5 Phase 5 — Full Production Run (7,250 files, 20 tissues)

1. Submit all jobs, 40 concurrent workers
2. Active monitoring via CloudWatch dashboard
3. Expected duration: ~4 days
4. Post-completion: review DynamoDB for failure rates, inspect DLQ, run all 20 normalization jobs
5. Final QC: cross-tissue PCA, correlation with known expression databases (GTEx)

---

### 11. Infrastructure as Code

All infrastructure is defined in Terraform modules:

```
terraform/
├── main.tf                  # Provider config, backend (S3 + DynamoDB state lock)
├── variables.tf             # Configurable parameters
├── modules/
│   ├── networking/
│   │   ├── vpc.tf           # VPC, subnets (single AZ for data locality)
│   │   └── security_groups.tf
│   ├── storage/
│   │   ├── s3.tf            # Results bucket, lifecycle policies
│   │   ├── efs.tf           # STAR index filesystem
│   │   └── dynamodb.tf      # Sample tracking table
│   ├── compute/
│   │   ├── batch.tf         # Job definitions, queues, compute environments
│   │   ├── launch_template.tf  # EC2 config (EBS, EFS mount, user data)
│   │   └── iam.tf           # Roles for Batch -> S3, DynamoDB, EFS, ECR
│   ├── orchestration/
│   │   ├── step_functions.tf   # Normalization trigger state machines
│   │   └── lambda.tf          # Completion checker
│   └── monitoring/
│       ├── cloudwatch.tf    # Dashboards, alarms
│       └── budgets.tf       # Cost alerts
├── environments/
│   ├── dev.tfvars           # Small-scale testing (2 workers, 20 samples)
│   ├── staging.tfvars       # Medium-scale validation (15 workers, 500 samples)
│   └── prod.tfvars          # Full run (40 workers, 7250 samples)
└── outputs.tf
```

**Container images:**

```
containers/
├── alignment/
│   ├── Dockerfile           # SRA Toolkit + STAR + Python worker
│   ├── process_sample.sh    # Main entrypoint
│   ├── early_stop_monitor.py
│   ├── record_metadata.py
│   └── quality_config.yaml
├── normalization/
│   ├── Dockerfile           # R + DESeq2
│   ├── normalize_tissue.R
│   └── get_qualifying_samples.py
└── buildspec.yaml           # CodeBuild spec for CI/CD
```

**Version pinning:**
- STAR version pinned in Dockerfile (e.g., `STAR==2.7.11b`)
- SRA Toolkit version pinned
- R and DESeq2 versions pinned via `renv.lock`
- Ensembl reference version (release 111) recorded in the index metadata
- Container images tagged with git commit SHA

---

### 12. Maintainability Assessment

#### 12.1 Modularity Strengths

**1. Clean separation between scheduling and processing.** AWS Batch handles all compute orchestration (fleet management, retries, queuing). The container handles only bioinformatics logic. Either can be modified independently. The contract between them is the job definition (environment variables + exit codes).

**2. Per-sample independence.** Each Batch job processes exactly one SRA ID with no cross-sample state. This makes the pipeline embarrassingly parallel, trivially testable (run one job), and resilient to individual failures.

**3. Normalization is fully decoupled from alignment.** The normalization stage depends only on the S3 output format (`ReadsPerGene.out.tab` files) and DynamoDB metadata. It can be re-run independently with different filtering criteria, different DESeq2 parameters, or even a different normalization method — without re-processing any alignment.

**4. Infrastructure is parameterized via Terraform variables.** Switching between dev/staging/prod environments requires only changing a `.tfvars` file, not modifying any infrastructure code.

**5. Input selection is decoupled from processing.** The manifest CSV is the sole input contract. Adding tissues, removing samples, or changing selection criteria requires editing only the manifest — no pipeline code changes.

#### 12.2 Modularity Weaknesses and Risks

**Weakness 1: Monolithic container script.** `process_sample.sh` handles downloading, conversion, alignment, quality checking, uploading, and metadata recording. A bug in S3 upload logic requires rebuilding and redeploying the entire container image.

*Mitigation:* Structure the container as composable modules:

```
alignment/
├── stages/
│   ├── download.sh          # prefetch + fasterq-dump
│   ├── align.sh             # STAR execution
│   ├── quality_check.sh     # Parse Log.final.out, apply thresholds
│   └── upload.sh            # S3 upload + DynamoDB write
├── orchestrator.sh          # Calls stages sequentially, handles errors
├── early_stop_monitor.py    # Background process
└── config/
    └── quality_config.yaml  # All quality thresholds
```

Each stage is a standalone script with defined inputs (environment variables, file paths) and outputs (files, exit codes). The orchestrator calls them sequentially. Each can be tested independently.

**Weakness 2: Quality filtering logic is distributed across four stages.** Metadata filtering happens pre-submission, early stopping happens during alignment, post-alignment filtering happens after STAR, and outlier detection happens during normalization. Changing "what constitutes a good sample" requires modifications in multiple locations.

*Mitigation:* Centralize all thresholds in `quality_config.yaml` (shown in Section 8). Each stage reads thresholds from this file. The DynamoDB record stores the config version used, enabling reproducibility when thresholds change.

**Weakness 3: STAR-specific architecture.** Instance sizing (64 GiB RAM), EFS for index distribution, shared memory optimization, and early stopping logic are all tailored to STAR's unique resource profile. Switching to an alternative aligner (HISAT2, Salmon) would require changes across compute environment, container, and monitoring.

*Mitigation:* This coupling is largely unavoidable — the optimizations are valid precisely because they exploit STAR's characteristics. To reduce switching cost, abstract the aligner interface:

```python
# aligner_interface.py
class Aligner:
    def get_resource_requirements(self) -> dict:
        """Return {'vcpus': N, 'memory_gib': M, 'index_size_gib': I}"""
    def load_index(self, index_path: str) -> None: ...
    def align(self, r1: str, r2: str, output_dir: str, threads: int) -> int: ...
    def get_gene_counts_path(self, output_dir: str) -> str: ...
    def get_mapping_rate(self, output_dir: str) -> float: ...
    def supports_early_stopping(self) -> bool: ...
```

This localizes aligner-specific logic and makes it feasible to compare aligners on the same inputs.

**Weakness 4: Container image as deployment unit.** Updating any tool version (STAR, SRA Toolkit) requires rebuilding the Docker image, pushing to ECR, and updating the Batch job definition. This is slower than editing a script.

*Mitigation:* Use a CI/CD pipeline (CodeBuild + CodePipeline) that automatically builds and tags images on git push. Tag images with semantic versions. The Batch job definition references a specific image tag, making upgrades explicit and rollback trivial.

#### 12.3 Decisions That Make Future Changes Expensive

**1. Choice of AWS Batch over a workflow engine (e.g., Nextflow, Snakemake, or AWS Step Functions for all orchestration).** Batch is simpler for this embarrassingly parallel workload but lacks built-in workflow DAG support. If the pipeline evolves to include additional stages (e.g., FastQC pre-alignment, multi-tool comparison), adding stage dependencies in Batch requires custom coordination logic. A workflow engine would handle this natively.

*Assessment:* Acceptable for current scope. If the pipeline grows beyond 3 stages, consider migrating to Nextflow with AWS Batch as the executor backend — Nextflow manages the DAG while Batch manages compute.

**2. DynamoDB for metadata tracking.** Simple and cost-effective for the current scale, but DynamoDB's query model (partition key + sort key) limits ad-hoc analytical queries. Understanding "which tissues have the highest failure rates" or "what's the distribution of mapping rates" requires scanning the entire table or maintaining secondary indexes.

*Mitigation:* Periodically export DynamoDB to S3 as Parquet and query with Athena for analytics. Or use a relational database (RDS PostgreSQL) if analytical queries become frequent.

**3. Tissue-specific S3 paths.** The S3 structure groups files by tissue type (`s3://atlas-results/{tissue}/counts/`). If the atlas later needs to organize by study, batch, or other dimensions, the path structure would need reworking.

*Mitigation:* Keep the S3 structure as-is (it's the natural grouping for normalization), but make DynamoDB the primary index for querying samples. S3 paths become a storage implementation detail, not a query interface.

#### 12.4 Reusability

**Reusable components (applicable to other bioinformatics pipelines):**
- Terraform modules for Batch + EFS + S3 + DynamoDB infrastructure
- Container-based job pattern with idempotency checking
- Spot instance management and interruption handling
- Early stopping pattern (monitoring a progress file and terminating a subprocess)
- Quality filtering framework with centralized threshold config
- Graduated testing approach (1 → 20 → 500 → full)

**Non-reusable (pipeline-specific):**
- STAR alignment parameters and memory sizing
- SRA download logic (NCBI-specific tooling)
- DESeq2 normalization approach (atlas-specific; other uses need differential expression)
- ReadsPerGene.out.tab parsing

#### 12.5 Testability

**Strengths:**
- Per-sample processing is deterministic given the same SRA file and STAR index — results are reproducible
- Each pipeline stage can be tested independently (download, align, upload are separate scripts)
- The container can run locally with mock AWS services (LocalStack) for integration testing
- The graduated testing phases (Section 10) de-risk the production run progressively

**Gaps and mitigations:**
- *SRA download requires network access:* Cache a few small SRA files in S3 for repeatable integration tests
- *Early stopping is hard to unit test:* Test against pre-recorded `Log.progress.out` files from known-good and known-bad samples
- *Normalization requires aligned counts:* Maintain a fixture set of `ReadsPerGene.out.tab` files for normalization testing

---

### 13. Operational Runbook

#### 13.1 Pre-Flight Checklist

1. Verify EFS filesystem is mounted and index is accessible
2. Verify Batch compute environment is active and can launch instances
3. Verify DynamoDB table exists and is accessible
4. Verify S3 bucket permissions
5. Run Phase 2 test (single sample) to confirm end-to-end

#### 13.2 Launching a Production Run

```bash
# 1. Deploy infrastructure
cd terraform && terraform apply -var-file=environments/prod.tfvars

# 2. Submit all alignment jobs
python3 submit_jobs.py --manifest manifests/manifest_v1.csv \
    --job-queue atlas-alignment-queue \
    --job-definition star-alignment:3

# 3. Monitor progress
# Dashboard URL output by Terraform
aws cloudwatch get-dashboard --dashboard-name atlas-pipeline

# 4. After all alignment jobs complete, normalization triggers automatically
# Or manually:
python3 submit_normalization.py --tissues all --dynamo-table atlas-tracking
```

#### 13.3 Monitoring Alerts

| Alert | Condition | Action |
|---|---|---|
| High failure rate | > 20% of jobs failed in last hour | Check NCBI service status, review container logs |
| Worker launch failures | Batch cannot start instances for > 30 min | Add more instance types to compute environment, check quotas |
| EFS latency spike | p99 latency > 100ms | Check if burst credits are exhausted; consider provisioned throughput |
| Budget threshold | Cost exceeds $1,000 | Review processing efficiency, consider pausing |

#### 13.4 Post-Run Validation

1. Query DynamoDB for completion summary per tissue
2. Review DLQ for permanently failed samples
3. Verify all 20 normalization outputs exist in S3
4. Spot-check normalized counts: known housekeeping genes should show consistent expression across tissues
5. Generate PCA plots per tissue to detect batch effects

---

### 14. Summary of Key Design Decisions

| Decision | Rationale | Trade-off |
|---|---|---|
| AWS Batch over self-managed SQS+ASG | Managed scheduling, built-in retry, Spot handling | Less flexibility than custom orchestration |
| Spot instances (multi-family) | 60-70% cost reduction with resilience | Occasional interruptions (mitigated by retries) |
| r7a/r6a.2xlarge (64 GiB, 8 vCPU) | Matches STAR's memory profile, cost-efficient thread count | Over-provisioned for small samples |
| EFS for genome index | Managed, no SPOF, auto-mounts | Higher per-GB cost than self-managed NFS |
| Container-based workers | Reproducible, versionable, portable | Slower iteration than bare scripts |
| Single job per sample | Simple error handling, clean resource accounting | Cannot overlap download with previous alignment |
| Early stopping at 30% mapping rate | Avoids wasting compute on bad samples | Small risk of false termination |
| `~ 1` design in DESeq2 | Atlas needs baseline expression, not differential | Cannot reuse for DE analysis without re-running |
| gp3 EBS 600 GiB per worker | Handles worst-case FASTQ expansion (17x) | Over-provisioned for 97% of samples |
| Centralized quality_config.yaml | Single source of truth for all thresholds | Must ensure all stages read from it consistently |
