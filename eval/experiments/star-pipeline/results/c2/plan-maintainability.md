# Plan

## AWS-Based RNA-seq Pipeline for Human Transcriptomics Atlas — Maintainability-Focused Implementation Plan

**Date**: 2026-03-18
**Focus**: Modularity, reusability, analyzability, testability, and long-term change cost

---

## 1. Executive Summary

This plan describes an AWS-based implementation of the STAR/DESeq2 RNA-seq pipeline to process approximately 7,250 SRA files (~17 TB compressed) from NCBI into normalized gene expression matrices covering 20 human tissue types. It is designed with explicit attention to maintainability: how easy it is to understand, extend, debug, rerun, and modify individual components without cascading effects on the rest of the system.

**Key architecture choices:**

- **AWS Batch** for per-sample compute, backed by EC2 Spot (r7a.2xlarge); separate job queues per stage
- **SQS queues** for work distribution and decoupling between stages
- **Amazon EFS** for serving the STAR genome index (read-only) to all alignment workers
- **DynamoDB** as the single source of truth for per-sample lifecycle state
- **S3** as the exclusive persistent layer for inter-stage data exchange (no shared filesystems between stages)
- **SSM Parameter Store** for all tuneable configuration (thresholds, versions, paths)
- **Versioned Docker containers** in ECR, one per pipeline stage, tagged by Git commit hash

**Performance anchor:** Published benchmarks (Kica et al. 2024/2025) validated this exact workload on AWS. r7a.2xlarge (8 vCPU, 64 GB RAM) is the optimal instance type; 50 Spot instances processed 7,216 files in ~22 hours at approximately $477 total. The critical genome index optimization — using Ensembl Release 111 (29.5 GB) instead of Release 108 (85 GB) — enables a 12× faster index load with <1% difference in mapping rates.

**Critical caveat about the HPC reference scripts:** The `star_pipeline/` SLURM scripts contain two disqualifying discrepancies. The `star.slurm` script uses `--soloType CB_UMI_Simple` (STARsolo single-cell mode), which is incompatible with `--quantMode GeneCounts` (bulk RNA-seq, as required here). The `deseq2.R` script uses `tximport()` for Salmon pseudo-alignment output, not STAR `ReadsPerGene.out.tab`. Additionally, `sra.slurm` uses `fastq-dump` rather than `fasterq-dump`. **The SLURM scripts cannot be directly ported.** The pipeline logic should be derived from the published papers and the present plan, not from those scripts.

---

## 2. Target Dataset and Tissue Types

**20 tissue types** (from `tissues_list.txt`):

| # | Tissue | # | Tissue |
|---|--------|---|--------|
| 1 | adipose tissue | 11 | lymphocytes |
| 2 | breast cells | 12 | lymphoid tissue |
| 3 | endometrium | 13 | nervous cells |
| 4 | endothelium | 14 | neutrophiles |
| 5 | epithelium | 15 | ovarian cells |
| 6 | fibrocytes | 16 | prostate tissue |
| 7 | heart muscle | 17 | retina |
| 8 | intestine | 18 | smooth muscle |
| 9 | kidney cells | 19 | thyroid cells |
| 10 | liver tissues | 20 | urinary bladder |

**Scale:** ~7,250 SRA files, ~17 TB compressed, up to 400 candidates sampled per tissue to obtain 100–200 high-quality samples per tissue after quality filtering.

**Data access:** NCBI SRA files are publicly hosted on AWS S3 in `us-east-1` (`s3://sra-pub-run-odp/`). Downloads within the same region incur no egress charges.

---

## 3. Guiding Maintainability Principles

These principles inform every design decision below. When a tradeoff arises, these are the tiebreakers.

1. **Stage isolation**: Each of the three pipeline stages (Download/Convert, Align, Normalize) is independently deployable, independently testable, and independently retryable. Changing STAR parameters must not require modifying the download container or the normalization script.

2. **Explicit contracts via S3**: Every stage reads its inputs from S3 and writes its outputs to S3 at a predictable, documented path. No stage reads runtime state left on a shared filesystem by a previous stage. S3 paths are the interface contracts between stages.

3. **Externalized configuration**: All tuneable values — mapping rate thresholds, instance types, genome release version, STAR parameters, thread counts, minimum sample counts — live in AWS SSM Parameter Store. Scripts consume configuration from the environment; they never hard-code it. Changing a threshold is a single SSM update with an audit trail, not a code change.

4. **Versioned dependencies**: The STAR genome index path encodes the genome release and STAR version. Container images are tagged by Git commit hash. Updating either requires a deliberate, versioned release action, not an in-place overwrite.

5. **Auditable state**: Every sample has a DynamoDB lifecycle record that answers "what happened to this sample and why." The record is the source of truth for debugging, rerunning subsets, and producing the final atlas provenance report.

6. **Idempotent operations**: Every stage checks whether its output already exists before doing work. Requeuing a sample, retrying a failed job, or rerunning a stage after a bug fix produces the same result and does not corrupt state.

---

## 4. System Architecture Overview

```
┌──────────────────────────────────────────────────────────────────────────┐
│                         Control Plane                                    │
│                                                                          │
│  SQS: download-queue     SQS: alignment-queue    DynamoDB: sample-state  │
│  SQS: normalize-queue    SSM Parameter Store     CloudWatch Logs/Metrics │
│                          ECR: versioned images   S3: persistent outputs  │
└──────────────────────────────────────────────────────────────────────────┘
         │                        │                        │
    ┌────▼────────┐         ┌──────▼──────┐         ┌──────▼──────────┐
    │  Stage 1    │         │   Stage 2   │         │    Stage 3      │
    │ Download &  │──S3────▶│    STAR     │──S3────▶│    DESeq2       │
    │ Convert     │         │  Alignment  │         │  Normalization  │
    │ (AWS Batch) │         │ (AWS Batch) │         │  (AWS Batch)    │
    │ c6i.2xlarge │         │ r7a.2xlarge │         │  r7a.xlarge     │
    └─────────────┘         └──────┬──────┘         └─────────────────┘
                                   │ read-only
                            ┌──────▼──────┐
                            │  Amazon EFS │
                            │ STAR index  │
                            │ (29.5 GB,   │
                            │ GRCh38 r111)│
                            └─────────────┘
```

**AWS services used:**

| Service | Role |
|---|---|
| **EC2 Spot + AWS Batch** | Worker compute for all three pipeline stages |
| **Amazon SQS** | Per-stage work queues; decouples producers from consumers |
| **Amazon S3** | All persistent inputs and outputs; exclusive inter-stage exchange medium |
| **Amazon EFS** | Read-only STAR genome index shared across all alignment workers |
| **Amazon DynamoDB** | Per-sample lifecycle state, retry counts, mapping rates, provenance |
| **AWS SSM Parameter Store** | All externalized configuration parameters |
| **Amazon ECR** | Versioned container images (one per stage) |
| **Amazon CloudWatch** | Logs, custom metrics, alarms, and dashboards |
| **Terraform** | Infrastructure-as-code for reproducible deployment and full teardown |

---

## 5. Module Boundaries and Interface Contracts

Each stage is a container with a single entrypoint script. Stages communicate **exclusively through S3**. The contract is the S3 path convention and the DynamoDB status enum. No other coupling exists.

### 5.1 Stage 1: Download and Convert

**Inputs consumed:**
- `SRR_ID` — from SQS message body
- `TISSUE` — from SQS message body
- SRA file — fetched from NCBI S3 by `prefetch`

**Processing:**
```bash
prefetch --output-directory /scratch/${SRR_ID}/ \
         --max-size 35g \
         ${SRR_ID}

fasterq-dump \
    --outdir /scratch/${SRR_ID}/fastq/ \
    --temp /scratch/${SRR_ID}/tmp/ \
    --threads 8 \
    --split-files \
    --skip-technical \
    /scratch/${SRR_ID}/${SRR_ID}.sra

# Remove .sra file to free space before gzip
rm -rf /scratch/${SRR_ID}/${SRR_ID}.sra

gzip /scratch/${SRR_ID}/fastq/*.fastq

aws s3 cp /scratch/${SRR_ID}/fastq/ \
    s3://${ATLAS_BUCKET}/samples/${SRR_ID}/fastq/ --recursive
```

**Outputs written to S3 (interface contract):**
```
s3://${ATLAS_BUCKET}/samples/${SRR_ID}/fastq/${SRR_ID}_1.fastq.gz
s3://${ATLAS_BUCKET}/samples/${SRR_ID}/fastq/${SRR_ID}_2.fastq.gz
s3://${ATLAS_BUCKET}/samples/${SRR_ID}/logs/stage1.log
```

**DynamoDB signal:** `status` updated to `DOWNLOADED` on success; `DOWNLOAD_FAILED` on failure with `error_msg` populated.

**Idempotency:** Before doing any work, check whether `${SRR_ID}_1.fastq.gz` already exists in S3 and DynamoDB `status=DOWNLOADED`. If so, exit 0 immediately without re-downloading.

**Note on `fastq-dump` vs `fasterq-dump`:** The `star_pipeline/sra.slurm` script uses the older `fastq-dump`. This plan uses `fasterq-dump` exclusively — it is threaded, approximately 4× faster, and is the tool used in the published benchmarks for this workload.

### 5.2 Stage 2: STAR Alignment

**Inputs consumed:**
- `SRR_ID` — from SQS message body
- FASTQ files — downloaded from S3 using `SRR_ID`-derived path
- STAR index — mounted read-only from EFS at `/mnt/efs/star-index/GRCh38/ensembl-r111/`
- STAR parameters — from SSM Parameter Store at container startup

**Processing:**
```bash
# Download FASTQ from S3
aws s3 cp s3://${ATLAS_BUCKET}/samples/${SRR_ID}/fastq/ /scratch/${SRR_ID}/ --recursive

STAR \
    --runThreadN ${STAR_THREADS} \
    --genomeDir /mnt/efs/star-index/GRCh38/ensembl-r111/ \
    --readFilesIn /scratch/${SRR_ID}/${SRR_ID}_1.fastq.gz \
                  /scratch/${SRR_ID}/${SRR_ID}_2.fastq.gz \
    --readFilesCommand zcat \
    --outSAMtype BAM SortedByCoordinate \
    --outSAMattributes NH HI AS NM \
    --quantMode GeneCounts \
    --outFileNamePrefix /scratch/${SRR_ID}/star/${SRR_ID}_ \
    --outTmpDir /scratch/${SRR_ID}/star_tmp/ \
    --limitBAMsortRAM 20000000000 &

# Early-stopping monitor runs concurrently (see §9.1)
python3 /opt/pipeline/early_stop_monitor.py \
    /scratch/${SRR_ID}/star/${SRR_ID}_Log.progress.out \
    $STAR_PID

wait $STAR_PID

# Upload outputs and logs, check mapping rate
aws s3 cp /scratch/${SRR_ID}/star/ \
    s3://${ATLAS_BUCKET}/samples/${SRR_ID}/star/ \
    --recursive --exclude "*.bam" --exclude "*_tmp*"
```

**Note on BAM files:** BAM files are large (2–20 GB per sample). For an atlas use case (gene counts only), BAMs are **not uploaded to S3** and are deleted from the worker's scratch disk after `ReadsPerGene.out.tab` is verified. If BAM retention is required for future use cases (splice junction analysis, variant calling), a separate S3 prefix with a lifecycle policy to S3 Glacier Instant Retrieval can be added without modifying this stage's contract.

**Note on `--soloType` vs `--quantMode`:** The `star_pipeline/star.slurm` script uses `--soloType CB_UMI_Simple`, which invokes STARsolo (single-cell mode). This is **incompatible** with the bulk RNA-seq pipeline described in the task. This AWS plan uses `--quantMode GeneCounts` exclusively, consistent with the published papers.

**Outputs written to S3 (interface contract):**
```
s3://${ATLAS_BUCKET}/samples/${SRR_ID}/star/ReadsPerGene.out.tab   ← primary output for DESeq2
s3://${ATLAS_BUCKET}/samples/${SRR_ID}/star/Log.final.out          ← mapping rate summary
s3://${ATLAS_BUCKET}/samples/${SRR_ID}/star/Log.out                ← full alignment log
s3://${ATLAS_BUCKET}/samples/${SRR_ID}/logs/stage2.log             ← pipeline wrapper log
```

**DynamoDB signal:** `status=ALIGNED` (mapping rate ≥ threshold), `status=LOW_QUALITY` (early stop or final mapping rate below threshold), `status=ALIGN_FAILED` (non-zero STAR exit without early stop).

**Idempotency:** Before downloading FASTQ, check whether `ReadsPerGene.out.tab` already exists in S3 and DynamoDB `status ∈ {ALIGNED, LOW_QUALITY}`. If so, exit 0.

### 5.3 Stage 3: DESeq2 Normalization

**Inputs consumed:**
- `TISSUE` — from SQS message body
- Per-sample `ReadsPerGene.out.tab` files — paths derived by querying DynamoDB for `tissue=TISSUE AND status=ALIGNED`, then constructed from the `SRR_ID`-based S3 prefix convention

**Processing (R script):**
```r
library(DESeq2)

tissue   <- Sys.getenv("TISSUE")
bucket   <- Sys.getenv("ATLAS_BUCKET")
run_id   <- Sys.getenv("RUN_ID")

# Read sample manifest: SRR IDs with status=ALIGNED for this tissue
samples <- read.csv(file.path("/scratch", "manifest.csv"))  # downloaded from DynamoDB query output
count_files <- file.path("/scratch/counts", paste0(samples$srr_id, "_ReadsPerGene.out.tab"))

# Read STAR GeneCounts output: column 2 = unstranded counts; skip first 4 header lines
read_star_counts <- function(f, srr_id) {
    d <- read.table(f, header=FALSE, skip=4, sep="\t")
    setNames(d[, c(1, 2)], c("gene_id", srr_id))
}
count_list <- mapply(read_star_counts, count_files, samples$srr_id, SIMPLIFY=FALSE)
count_matrix <- Reduce(function(a, b) merge(a, b, by="gene_id", all=TRUE), count_list)
rownames(count_matrix) <- count_matrix$gene_id
count_matrix <- as.matrix(count_matrix[, -1])
count_matrix[is.na(count_matrix)] <- 0L

# Build DESeqDataSet (design=~1: no contrasts; atlas normalization only)
col_data <- data.frame(sample=samples$srr_id, row.names=samples$srr_id)
dds <- DESeqDataSetFromMatrix(countData=count_matrix, colData=col_data, design=~1)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized=TRUE)

# Export
out_file <- paste0("/scratch/normalized_counts_", tissue, ".tsv")
write.table(normalized_counts, file=out_file, sep="\t", quote=FALSE, col.names=NA)

# Write run metadata
run_meta <- list(
    tissue=tissue, run_id=run_id, date=Sys.time(),
    n_samples=ncol(normalized_counts), n_genes=nrow(normalized_counts),
    star_version=Sys.getenv("STAR_VERSION"),
    genome_release=Sys.getenv("ENSEMBL_RELEASE"),
    deseq2_version=as.character(packageVersion("DESeq2"))
)
jsonlite::write_json(run_meta, path=paste0("/scratch/run_metadata_", tissue, ".json"), pretty=TRUE)
```

**Note on column selection from `ReadsPerGene.out.tab`:** STAR's GeneCounts output has four columns: gene ID, unstranded count, forward-stranded count, reverse-stranded count. Column 2 (unstranded) is the default choice for samples with unknown or mixed strandedness. This choice must be validated against the actual library preparation protocol of the SRA samples. If strandedness is known (e.g., from the SRA metadata `LIBRARY_STRAND` field), use the appropriate column. The column choice is an SSM parameter (`/pipeline/star/counts_column`, default `2`), but changing it after a run requires re-running normalization.

**Note on DESeq2 vs the HPC reference:** The `star_pipeline/deseq2.R` script uses `tximport(type="salmon")` for Salmon pseudo-alignment output (`quant.sf` files), not STAR gene count tables. The above script is a full rewrite using `DESeqDataSetFromMatrix()` with STAR counts.

**Outputs written to S3 (interface contract):**
```
s3://${ATLAS_BUCKET}/atlas/${TISSUE}/normalized_counts.tsv   ← primary deliverable
s3://${ATLAS_BUCKET}/atlas/${TISSUE}/sample_manifest.tsv     ← which SRR IDs contributed
s3://${ATLAS_BUCKET}/atlas/${TISSUE}/run_metadata.json       ← genome, tools, versions, date
```

**DynamoDB signal:** Tissue-level record updated to `status=NORMALIZED`.

---

## 6. Pipeline Orchestration

### 6.1 Pre-Run: Sample Manifest Generation

A standalone Python script (`generate_manifest.py`) runs once before the pipeline:

1. For each tissue in `tissues_list.txt`, query NCBI Entrez/SRA metadata API with filters: `organism=Homo sapiens, platform=ILLUMINA, library_layout=PAIRED, file_size=200MB–30GB, library_strategy=RNA-Seq`.
2. Sample up to 400 SRR IDs per tissue.
3. Write the full manifest to `s3://${ATLAS_BUCKET}/manifests/${RUN_ID}/manifest.tsv` (columns: `srr_id`, `tissue`, `compressed_size_mb`).
4. Initialize DynamoDB records for all SRR IDs with `status=PENDING, run_id=${RUN_ID}`.
5. Enqueue all SRR IDs to SQS `download-queue` as JSON messages: `{"srr_id": "SRR...", "tissue": "liver tissues", "run_id": "run-20260318"}`.

Total: ~8,000 SQS messages (7,250 target + ~750 buffer for expected quality losses).

This script is **idempotent**: if run twice with the same `RUN_ID`, it detects existing DynamoDB records and does not overwrite them.

### 6.2 Stage Dependencies via SQS Chaining

Stage transitions are implemented as SQS → Batch → SQS chains, not a central state machine. Each stage's completion handler enqueues a message to the next stage's queue only if the outcome qualifies:

```
download-queue → Stage 1 worker → (success) → alignment-queue
                                 → (failure after 3 retries) → download-dlq

alignment-queue → Stage 2 worker → (ALIGNED) → normalize-queue (if tissue threshold met)
                                  → (LOW_QUALITY) → [no further work]
                                  → (failure) → alignment-dlq

normalize-queue → Stage 3 worker → normalized_counts.tsv → S3
```

The normalization trigger deserves specific care: DESeq2 normalization for a tissue runs only when the tissue has accumulated at least `MIN_SAMPLES_PER_TISSUE` (SSM default: 20) samples with `status=ALIGNED`. The trigger logic runs in a Lambda function that is invoked on each DynamoDB stream event where `status` transitions to `ALIGNED`. It queries the GSI `tissue-status-index` for `status=ALIGNED AND tissue=<TISSUE>`, and if the count meets the threshold, enqueues a normalization message. A DynamoDB conditional write (`UpdateItem` with condition `attribute_not_exists(normalize_enqueued)`) ensures the normalization job is only enqueued once per tissue per run.

**Why SQS chains over AWS Step Functions for per-sample orchestration:**

The SQS + Batch + Lambda pattern is simpler to debug than a Step Functions state machine at this sample count. A 7,250-sample Step Functions run creates 7,250 execution histories, each with ~20 state transitions — approximately 145,000 tracked state transitions. At $0.025/1,000 for Standard Workflows, this is ~$3.60, which is negligible, but the operational overhead of reading execution histories in the Step Functions console at this scale is not. SQS queues make it easy to see queue depth, DLQ depth, and per-sample status in DynamoDB without navigating the Step Functions console. If a new pipeline stage needs to be added, a new SQS queue and Batch job definition are introduced; existing stages are not modified.

### 6.3 Per-Tissue Parallelism

All 20 tissues are processed in parallel. A tissue does not block any other tissue. Download and alignment are fully concurrent across tissues. The normalization trigger per tissue fires independently. A tissue with widespread quality failures (e.g., all samples are single-cell mislabeled as bulk) reaches `INSUFFICIENT_SAMPLES` status and notifies via SNS without blocking the other 19 tissues.

### 6.4 Target Sample Count Management

DynamoDB tracks `aligned_count` per tissue via an atomic counter (DynamoDB `ADD` operation). When `aligned_count >= MAX_SAMPLES_PER_TISSUE` (SSM default: 200), the alignment worker checks this before processing a new SRR ID for that tissue. If the target is already met, the worker marks the SRR ID as `SKIPPED_TARGET_MET` and deletes the SQS message without downloading or aligning. This prevents over-processing while ensuring the per-tissue quota is filled.

---

## 7. AWS Batch Configuration

Three separate AWS Batch job queues and compute environments, one per stage:

| Queue | Instance family | vCPU | RAM | Purchasing model | Max concurrency |
|---|---|---|---|---|---|
| `download-queue` | c6i.2xlarge | 8 | 16 GB | Spot (90%) + On-Demand (10% fallback) | 200 jobs |
| `alignment-queue` | r7a.2xlarge | 8 | 64 GB | Spot (90%) + On-Demand (10% fallback) | 500 jobs |
| `normalization-queue` | r7a.xlarge | 4 | 32 GB | On-Demand | 20 jobs |

**Why r7a.2xlarge for alignment:** Benchmarks published in Kica et al. (CCGrid 2025) show r7a.2xlarge achieves the best cost-efficiency for STAR on this workload: 5.48 h total STAR time for 50 files vs. 7.66–8.04 h for equivalent r6/r7i. The 64 GB RAM accommodates the 29.5 GB STAR index plus FASTQ buffers, alignment intermediates, and BAM sort buffer (capped at 20 GB via `--limitBAMsortRAM`). STAR's multi-threading scales almost linearly to 8 physical cores; `--runThreadN 8` matches the r7a.2xlarge physical core count.

**Why c6i.2xlarge for downloads:** The download stage is network- and I/O-bound, not memory-intensive. `c6i.2xlarge` (8 vCPU, 16 GB RAM) is sufficient and costs approximately 60% less per hour than r7a.2xlarge. Using a separate compute environment for Stage 1 prevents download jobs from consuming the limited pool of memory-optimized instances needed for alignment.

**Spot interruption handling:** AWS Batch automatically re-queues interrupted Spot jobs. The `JobRetryStrategy` is set to 3 attempts. The idempotency check in each worker ensures re-queued jobs that find completed outputs exit cleanly without re-doing work. The DynamoDB `status` field combined with S3 output existence is the authoritative check; a job that finds `status=DOWNLOADED` and the FASTQ files present in S3 skips all download logic and exits 0.

---

## 8. STAR Genome Index: Build, Storage, and Distribution

The STAR genome index is the pipeline's most important shared resource. Its management is a maintainability concern: the index version is tightly coupled to alignment results, and rebuilding it requires ~170 GB RAM and several hours.

### 8.1 Index Build (One-Time)

Run on a dedicated `r6i.8xlarge` (32 vCPU, 256 GB RAM) instance:

```bash
STAR --runMode genomeGenerate \
     --runThreadN 16 \
     --genomeDir /data/index/GRCh38/ensembl-r111/star-2.7.10b/ \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.111.gtf \
     --limitGenomeGenerateRAM 200000000000
```

**Why Ensembl Release 111 (not 108):** The Release 111 toplevel FASTA produces a 29.5 GB STAR index. Release 108 produces an 85 GB index. The smaller index loads 12× faster from EFS, requires 64 GB RAM on alignment workers (not 128 GB+), and produces <1% difference in mapping rates (Kica et al. 2024). This single choice is responsible for the majority of the cost and time savings in the pipeline.

The reference FASTA and GTF are downloaded once from Ensembl FTP and stored permanently on S3:
```
s3://${ATLAS_BUCKET}/reference/GRCh38/ensembl-r111/
    Homo_sapiens.GRCh38.dna.toplevel.fa
    Homo_sapiens.GRCh38.111.gtf
```

### 8.2 Index Distribution via EFS

**Why EFS over NFS-on-EC2 or AMI-baking:**

| Approach | Pros | Cons |
|---|---|---|
| EFS (chosen) | Managed, durable, multi-AZ, scales automatically | Provisioned throughput cost; slightly higher latency than local NVMe |
| NFS on EC2 (c6in.xlarge) | ~$5 total cost for run | Single point of failure; requires lifecycle management of NFS server; intra-AZ dependency |
| Baked into worker AMI | Fastest load time; no network I/O | Couples genome version to machine image; new AMI needed per genome update; AMI lifecycle management |
| Downloaded from S3 per job | No shared state | 29.5 GB download per job × 7,250 jobs = 213 TB S3 data transfer; ~$5,000 in S3 GET costs; adds 3–5 min per job |

EFS is chosen for maintainability: when the genome release changes (e.g., to Ensembl 112), a new subdirectory is created on EFS (`/mnt/efs/star-index/GRCh38/ensembl-r112/star-2.7.10b/`), and the SSM parameter `/pipeline/star/index_path` is updated. Old results remain valid; new runs use the new index. No AMI rebuild, no NFS server reconfiguration.

**EFS setup:**
```bash
# One-time setup: populate EFS from S3
aws s3 sync s3://${ATLAS_BUCKET}/reference/GRCh38/ensembl-r111/star-2.7.10b-index/ \
    /mnt/efs/star-index/GRCh38/ensembl-r111/
```

**EFS mount in alignment containers:**
```bash
# EFS mount point is declared in Batch compute environment task definition
# Workers access index read-only; no writes to EFS
mount -t efs -o ro ${EFS_ID}:/ /mnt/efs
```

**Provisioned throughput:** Set EFS provisioned throughput to 512 MiB/s for the duration of the run. At 50 concurrent STAR workers each loading a 29.5 GB index simultaneously, the total throughput demand is approximately 50 × 29.5 GB / 8 min ≈ 3 GB/s peak — well above the provisioned 512 MiB/s per worker but spread over time as workers stagger. Reduce provisioned throughput after the run to minimize ongoing costs ($0.008/MiB/s/month for provisioned throughput above the baseline).

**Index versioning:** The active index path is an SSM Parameter (`/pipeline/star/index_path`). Changing the genome release means: (1) build new index on S3, (2) copy to a new EFS path, (3) update SSM parameter, (4) deploy a new container image tag. All four steps are auditable and reversible. Old indexes are not deleted until the new one is validated.

---

## 9. Quality Filtering and Early Stopping

### 9.1 Early Stopping During Alignment

STAR writes real-time progress to `Log.progress.out` during alignment. A Python sidecar process monitors this file and terminates STAR if the mapping rate is below `MIN_MAPPING_RATE_EARLY_STOP` after at least `EARLY_STOP_AFTER_READ_PCT` of reads have been processed.

```python
# early_stop_monitor.py
import os, time, signal, sys

PROGRESS_FILE     = sys.argv[1]
STAR_PID          = int(sys.argv[2])
MIN_MAP_RATE      = float(os.environ.get("MIN_MAPPING_RATE_EARLY_STOP", "30.0"))
CHECK_AFTER_PCT   = float(os.environ.get("EARLY_STOP_AFTER_READ_PCT", "10.0"))
POLL_INTERVAL_SEC = 30

def parse_progress(path):
    """Parse the most recent line of STAR's Log.progress.out.
    Returns dict with 'pct_reads_processed' and 'pct_uniquely_mapped', or None."""
    try:
        with open(path) as f:
            lines = [l for l in f if "%" in l]
        if not lines:
            return None
        # STAR format: "... x% of reads processed; uniquely mapped reads: y%"
        last = lines[-1]
        pct_done = float(last.split("%")[0].split()[-1])
        pct_mapped = float(last.split("uniquely mapped reads: ")[1].split("%")[0])
        return {"pct_reads_processed": pct_done, "pct_uniquely_mapped": pct_mapped}
    except Exception:
        return None

while True:
    time.sleep(POLL_INTERVAL_SEC)
    try:
        os.kill(STAR_PID, 0)   # check STAR still running
    except ProcessLookupError:
        break                   # STAR finished normally; exit monitor
    stats = parse_progress(PROGRESS_FILE)
    if stats and stats["pct_reads_processed"] >= CHECK_AFTER_PCT:
        if stats["pct_uniquely_mapped"] < MIN_MAP_RATE:
            os.kill(STAR_PID, signal.SIGTERM)
            # Caller's wrapper script records LOW_QUALITY in DynamoDB
            sys.exit(42)        # sentinel exit code: early stop triggered
        break                   # passes threshold; stop monitoring
```

All thresholds are read from environment variables, which are populated from SSM Parameter Store at container startup. A threshold change is an SSM update, not a code change.

**Why early stopping matters:** The published benchmarks show that ~23% of total STAR CPU time is saved by early stopping on the Transcriptomics Atlas workload (Kica et al. 2024). Most early-stopped samples are single-cell libraries misidentified as bulk RNA-seq by SRA metadata filters. Early stopping saves compute cost and does not affect atlas quality.

### 9.2 Post-Alignment Quality Gate

After STAR completes (with or without early stopping), the wrapper script reads `Log.final.out` and extracts the final unique mapping rate. If the final rate is below `MIN_MAPPING_RATE_FINAL` (SSM default: 60%), the sample is marked `LOW_QUALITY` and excluded from normalization.

**Why two separate thresholds:**
- The early-stop threshold (30%) is aggressive: it aborts fast for obviously bad samples without waiting for full alignment.
- The final threshold (60%) is the biological quality gate applied to all completed alignments.
- Both are independently configurable, because the optimal early-stop cutoff (minimize wasted CPU) and the quality cutoff (what makes a sample usable for the atlas) are different decisions.

### 9.3 Minimum Sample Count Gate

Before DESeq2 normalization runs for a tissue, a Lambda function queries the DynamoDB GSI `tissue-status-index` for `tissue=<TISSUE> AND status=ALIGNED`. If the count is below `MIN_SAMPLES_PER_TISSUE` (SSM default: 20), normalization is not triggered and the tissue receives status `INSUFFICIENT_SAMPLES`. An SNS alert is sent. This prevents DESeq2's `estimateSizeFactors()` from running on an undersized sample set where the geometric mean estimator is unreliable.

---

## 10. Error Handling

### 10.1 Download Failures

| Failure | Detection | Response |
|---|---|---|
| Network timeout in `prefetch` | Non-zero exit code | Batch retries up to 3× with exponential backoff; after 3 failures → `DOWNLOAD_FAILED` + DLQ |
| SRA ID not found (metadata false positive) | `prefetch` exit code 1, "not found" in stderr | `status=NOT_FOUND`; do not retry; delete SQS message |
| `fasterq-dump` OOM or corrupt SRA | Non-zero exit code | `status=DOWNLOAD_FAILED`; do not retry (data property, not transient); DLQ |
| Disk full during conversion | `fasterq-dump` write error | CloudWatch alarm on EBS utilization > 85%; Batch job marked failed; new job retry gets a clean instance |

### 10.2 Alignment Failures

| Failure | Detection | Response |
|---|---|---|
| Low mapping rate, early stop | Monitor exit code 42 | `status=LOW_QUALITY`; no retry; SQS message deleted |
| Low mapping rate, post-alignment | Final mapping rate < threshold | `status=LOW_QUALITY`; no retry |
| STAR OOM (BAM sort exceeds RAM) | OOM kill signal (exit code 137) | Re-submit to `alignment-fallback-queue` backed by r7a.4xlarge (128 GB RAM); if OOM again → `status=ALIGN_FAILED` |
| STAR crash (other non-zero exit) | STAR exit code ≠ 0, not OOM | Retry up to 2×; after 2 retries → `status=ALIGN_FAILED` + DLQ |
| FASTQ files not in S3 (Stage 1 missed) | S3 `HeadObject` 404 | Re-enqueue to download-queue; do not start alignment |

### 10.3 Spot Instance Interruptions

AWS Batch handles Spot interruption by automatically re-queuing the interrupted job. The worker's idempotency check (S3 output existence + DynamoDB status) ensures the re-queued job resumes cleanly:

- If the job was interrupted during download before any S3 write: S3 outputs are absent, DynamoDB status is `DOWNLOADING`; job restarts from the beginning.
- If interrupted during alignment after FASTQ upload: S3 FASTQ files exist, DynamoDB status is `ALIGNING`; Stage 2 worker skips download and restarts STAR.
- If interrupted after successful upload of `ReadsPerGene.out.tab`: DynamoDB status is `ALIGNED`; re-queued job exits 0 immediately.

### 10.4 Normalization Failures

DESeq2 normalization failures are rare but consequential (they gate the final atlas output). The normalization R script runs with `tryCatch` and emits structured error messages to CloudWatch Logs. A CloudWatch alarm triggers an SNS notification to the team when normalization exits non-zero. Typical root causes:

- **Insufficient samples after filtering:** Caught by the pre-normalization gate in §9.3.
- **Count matrix with all-zero columns:** Indicates a Stage 2 output was uploaded but empty. The DynamoDB record for that SRR ID should be re-checked.
- **R/DESeq2 library version mismatch:** Prevented by pinning all R package versions in the container Dockerfile; `sessionInfo()` output is written to the normalization log.

### 10.5 Dead-Letter Queues

Each SQS queue has a dedicated DLQ (`maxReceiveCount=3`). A CloudWatch alarm triggers immediately when DLQ depth > 0. DLQ messages are inspected manually; the DynamoDB record for each SRR ID in the DLQ contains the `error_msg` and `download_attempt`/`align_attempt` counters. After root cause analysis, samples can be manually re-enqueued or permanently discarded.

---

## 11. Data Flow and Storage Lifecycle

### 11.1 S3 Bucket Layout

Single bucket with prefix-based namespacing. A single-bucket design simplifies IAM policies and cross-prefix operations (e.g., normalization scanning all samples for a tissue).

```
s3://rna-atlas-${ACCOUNT}-${REGION}/
│
├── manifests/
│   └── {run_id}/
│       └── manifest.tsv                      # Input: SRR IDs × tissues
│
├── reference/
│   └── GRCh38/
│       └── ensembl-r111/
│           ├── Homo_sapiens.GRCh38.dna.toplevel.fa
│           ├── Homo_sapiens.GRCh38.111.gtf
│           └── star-2.7.10b-index/
│               └── star-index.tar.gz          # Canonical index archive
│
├── samples/
│   └── {srr_id}/
│       ├── fastq/                             # Stage 1 outputs (TEMPORARY)
│       │   ├── {srr_id}_1.fastq.gz
│       │   └── {srr_id}_2.fastq.gz
│       ├── star/                              # Stage 2 outputs (PERMANENT)
│       │   ├── ReadsPerGene.out.tab
│       │   ├── Log.final.out
│       │   └── Log.out
│       └── logs/
│           ├── stage1.log
│           └── stage2.log
│
└── atlas/
    └── {tissue}/
        ├── normalized_counts.tsv              # Stage 3 outputs (PERMANENT)
        ├── sample_manifest.tsv
        └── run_metadata.json
```

**S3 lifecycle policies:**

| Prefix | Policy | Rationale |
|---|---|---|
| `samples/*/fastq/` | Expire after 30 days; Intelligent-Tiering after 7 days | FASTQ files are only needed during alignment; ~50 TB × $0.023/GB = $1,150/month if retained at Standard |
| `samples/*/star/` | No expiry | Count files are tiny (~1 MB); form the complete audit trail |
| `atlas/` | No expiry | Primary deliverable |
| `reference/` | No expiry | Needed for reruns and future updates |

### 11.2 Per-Worker Scratch Disk Lifecycle (EBS GP3, 550 GB)

```
Job start:
/scratch/{srr_id}/
    {srr_id}.sra             (~2.5 GB avg, up to 30 GB) → deleted after fasterq-dump

After FASTQ conversion:
    fastq/{srr_id}_1.fastq.gz
    fastq/{srr_id}_2.fastq.gz  (~7× SRA size avg)

During alignment:
    star/{srr_id}_*.bam      (large; not uploaded to S3; deleted after ReadsPerGene.out.tab verified)
    star/{srr_id}_ReadsPerGene.out.tab → uploaded to S3
    star/{srr_id}_Log.*.out  → uploaded to S3
    star_tmp/                → deleted after alignment

Job end:
    rm -rf /scratch/{srr_id}/    (unconditionally, even on failure)
    EBS restored to clean state for next job on same instance
```

**Peak disk usage per sample:** SRA (30 GB worst case) + FASTQ pair (~220 GB at 30 GB SRA) + STAR sort temp (~20 GB) ≈ 270 GB peak worst case. The 550 GB EBS budget provides a comfortable 2× safety margin. For 97% of samples (SRA < 10 GB), peak usage is under 100 GB.

### 11.3 DynamoDB Schema

**Table: `atlas-samples`** (per-sample state)

| Attribute | Type | Description |
|---|---|---|
| `srr_id` (PK) | String | SRA accession ID |
| `run_id` | String | Pipeline run identifier (GSI) |
| `tissue` | String | Tissue type label (GSI) |
| `status` | String | Lifecycle state (GSI) |
| `compressed_size_mb` | Number | From SRA metadata |
| `download_attempt` | Number | Retry counter |
| `align_attempt` | Number | Retry counter |
| `mapping_rate_pct` | Number | From `Log.final.out` or early stop |
| `early_stopped` | Boolean | True if alignment was terminated early |
| `filter_reason` | String | Reason for `LOW_QUALITY` or `SKIPPED_TARGET_MET` |
| `fastq_s3_prefix` | String | S3 path written after Stage 1 |
| `star_s3_prefix` | String | S3 path written after Stage 2 |
| `genome_release` | String | Ensembl release used (e.g., `111`) |
| `star_version` | String | STAR version (e.g., `2.7.10b`) |
| `instance_id` | String | EC2 instance that processed this sample |
| `start_time` | String | ISO 8601 |
| `end_time` | String | ISO 8601 |
| `error_msg` | String | Error details if failed |
| `updated_at` | String | ISO 8601; updated on every status transition |

**Global Secondary Indexes (GSIs):**
- `tissue-status-index` on (`tissue`, `status`): critical for "count ALIGNED samples per tissue" queries used by normalization trigger and quality reports.
- `run-status-index` on (`run_id`, `status`): enables querying "all failed samples in run X" for debugging.

**Table: `atlas-tissues`** (per-tissue state)

| Attribute | Type | Description |
|---|---|---|
| `tissue` (PK) | String | Tissue type label |
| `run_id` | String | Pipeline run identifier |
| `aligned_count` | Number | Atomic counter; incremented on each ALIGNED status |
| `normalize_enqueued` | Boolean | Prevents double-enqueuing normalization |
| `status` | String | `PENDING`, `NORMALIZING`, `NORMALIZED`, `INSUFFICIENT_SAMPLES` |
| `n_samples_final` | Number | Samples included in final normalized matrix |

---

## 12. Configuration Management

All pipeline parameters are stored in AWS SSM Parameter Store under `/pipeline/`. Scripts read parameters at startup using the AWS SDK or environment variables injected by Batch job definitions. No parameter is hard-coded in scripts or container images.

| Parameter path | Example value | Who reads it |
|---|---|---|
| `/pipeline/star/version` | `2.7.10b` | Alignment container (informational) |
| `/pipeline/star/index_path` | `/mnt/efs/star-index/GRCh38/ensembl-r111/` | Alignment container |
| `/pipeline/star/threads` | `8` | Alignment container (`--runThreadN`) |
| `/pipeline/star/counts_column` | `2` | Normalization container (unstranded) |
| `/pipeline/star/bam_sort_ram_bytes` | `20000000000` | Alignment container |
| `/pipeline/star/min_mapping_rate_early_stop` | `30.0` | Early-stop monitor |
| `/pipeline/star/early_stop_after_read_pct` | `10.0` | Early-stop monitor |
| `/pipeline/star/min_mapping_rate_final` | `60.0` | Alignment container |
| `/pipeline/deseq2/min_samples_per_tissue` | `20` | Normalization trigger Lambda |
| `/pipeline/pipeline/max_samples_per_tissue` | `200` | Download/alignment workers |
| `/pipeline/pipeline/sra_max_size_gb` | `35` | Download container |
| `/pipeline/s3/bucket` | `rna-atlas-123456789012-us-east-1` | All stages |
| `/pipeline/ensembl/genome_release` | `111` | Alignment container (audit trail) |
| `/pipeline/dynamodb/samples_table` | `atlas-samples` | All stages |
| `/pipeline/dynamodb/tissues_table` | `atlas-tissues` | Normalization trigger |

**Change management:** Updating a threshold (e.g., raising the minimum mapping rate from 60% to 70%) is a single `aws ssm put-parameter` call. SSM Parameter Store maintains version history for every parameter; a bad change is reverted with `aws ssm get-parameter --with-decryption --name /pipeline/star/min_mapping_rate_final --version 2`. If a parameter change should apply only to new jobs (not in-flight jobs), Batch job definitions are updated with the new parameter values at the next deployment.

---

## 13. Containerization and Versioning Strategy

Three container images in ECR, one per stage:

| Image name | Tools | Base image |
|---|---|---|
| `sra-downloader:${GIT_SHA}` | SRA Toolkit 3.x, AWS CLI v2, jq | `ubuntu:22.04` |
| `star-aligner:${GIT_SHA}` | STAR 2.7.10b, samtools, AWS CLI v2, Python 3.11 | `ubuntu:22.04` |
| `deseq2-normalizer:${GIT_SHA}` | R 4.3, DESeq2 1.42, BiocManager, AWS CLI v2 | `bioconductor/bioconductor_docker:RELEASE_3_18` |

**Tagging policy:**
- Every image is built on every merge to `main`, tagged with `${GIT_SHA}` and the semantic version (e.g., `1.3.0`).
- `latest` tags exist in ECR but are **never used in Batch job definitions**. Production job definitions pin to a specific `${GIT_SHA}` tag. This makes every production run deterministic and auditable.
- AWS Batch job definitions are versioned separately from container images. Promoting a new container image to production means creating a new Batch job definition revision — a deliberate, auditable action.

**Dependency pinning in Dockerfiles:**
```dockerfile
# star-aligner Dockerfile (excerpt)
ARG STAR_VERSION=2.7.10b
ARG ENSEMBL_RELEASE=111
LABEL genome.release="${ENSEMBL_RELEASE}" star.version="${STAR_VERSION}"
RUN wget -q "https://github.com/alexdobin/STAR/releases/download/${STAR_VERSION}/STAR_${STAR_VERSION}.tar.gz"
```

The genome release and STAR version are build args encoded into image labels. Inspecting a running container's labels (`docker inspect`) reveals exactly which genome it was built against. This makes the question "which genome release produced these atlas files?" answerable from the container manifest alone, without consulting documentation.

**ECR lifecycle rules:** Keep last 10 tagged images per repository; delete untagged images after 7 days. Images tagged `prod-${DATE}` are excluded from lifecycle deletion.

---

## 14. Infrastructure as Code (Terraform)

All AWS resources are defined in Terraform modules:

```
terraform/
├── modules/
│   ├── networking/           # VPC, subnets, security groups
│   ├── storage/              # S3 bucket, lifecycle policies, DynamoDB tables
│   ├── efs/                  # EFS filesystem, mount targets
│   ├── batch/                # Compute environments, job queues, job definitions
│   ├── sqs/                  # Queues, DLQs, queue policies
│   ├── iam/                  # IAM roles and policies
│   └── monitoring/           # CloudWatch dashboards, alarms, SNS topics
└── environments/
    ├── dev/                  # Smaller limits, On-Demand instances, separate prefix
    └── prod/                 # Full scale, Spot instances, production S3 bucket
```

Key IAM scoping:
- Alignment workers have **S3 GetObject** on `samples/*/fastq/` and **S3 PutObject** on `samples/*/star/` and `samples/*/logs/`. They cannot write to `atlas/` (normalization outputs) or `reference/` (genome data).
- Normalization workers have **S3 GetObject** on `samples/*/star/` and **S3 PutObject** on `atlas/`. They cannot write to `samples/`.
- No stage has **S3 DeleteObject** permissions — cleanup is handled by lifecycle policies, not by worker scripts.

Full teardown after the pipeline run: `terraform destroy` removes all EC2 Spot capacity, EFS provisioned throughput, and SQS queues. S3, DynamoDB, and ECR are retained (no automatic deletion of persistent data).

---

## 15. Monitoring and Observability

### 15.1 Custom CloudWatch Metrics

Workers emit custom metrics via `aws cloudwatch put-metric-data`:

| Metric | Dimension | Description |
|---|---|---|
| `SamplesProcessed` | `Tissue` | Count of `ALIGNED` samples |
| `SamplesLowQuality` | `Tissue` | Count of `LOW_QUALITY` samples |
| `SamplesEarlyStopped` | None | Count of early-stopped alignments |
| `MappingRatePct` | `Tissue` | Per-sample mapping rate |
| `STARWallTimeSec` | None | Per-sample STAR wall-clock time |
| `EBSUsedGB` | `InstanceId` | Scratch disk peak usage per job |
| `DownloadTimeSec` | None | Per-sample `prefetch` + `fasterq-dump` time |

### 15.2 CloudWatch Dashboard

Real-time view:
- SQS queue depths (download, alignment, normalize) and DLQ depths
- Running Batch job count per queue
- Successful samples per tissue (bar chart from DynamoDB scan, refreshed every 5 min)
- Rolling average mapping rate (1-hour window)
- Spot interruption count (from AWS Batch event stream)
- EBS usage distribution

### 15.3 Alarms

| Alarm | Threshold | Action |
|---|---|---|
| Download DLQ depth > 0 | Immediate | SNS → email + Slack |
| Alignment DLQ depth > 0 | Immediate | SNS → email + Slack |
| Average mapping rate < 40% (1h rolling) | 2 consecutive periods | SNS → email (data quality concern) |
| SQS queue empty, total ALIGNED < 6,000 | End of run | SNS — pipeline ended early |
| Batch job failure rate > 5% (1h window) | 2 periods | SNS |
| EFS throughput utilization > 90% | 30 min | SNS — consider increasing provisioned throughput |

---

## 16. Cost Estimation

All costs for AWS `us-east-1`. Spot prices are approximate (confirmed ~50–60% below on-demand for r7a.2xlarge).

### 16.1 Compute

| Stage | Instance | Count | Hours | $/hr (Spot) | Subtotal |
|---|---|---|---|---|---|
| Download/Convert | c6i.2xlarge | 50 avg concurrent | 20 h | $0.085 | $85 |
| STAR Alignment | r7a.2xlarge | 50 avg concurrent | 22 h | $0.245 | $269 |
| Index build (one-time) | r6i.8xlarge | 1 | 3 h | $2.30 (OD) | $7 |
| DESeq2 Normalization | r7a.xlarge | 20 | 0.5 h | $0.23 (OD) | $2 |
| **Compute total** | | | | | **~$363** |

### 16.2 Storage

| Resource | Usage | Rate | Cost |
|---|---|---|---|
| EBS GP3 (alignment, 550 GB × 50 instances × 22h) | 605 GB-months | $0.08/GB-month | ~$48 |
| EBS GP3 (download, 200 GB × 50 instances × 20h) | 274 GB-months | $0.08/GB-month | ~$22 |
| EFS provisioned throughput (512 MiB/s × 2 days) | $0.008/MiB/s/month | ~$0.77/day | ~$1.55 |
| EFS storage (30 GB × 1 month) | $0.30/GB-month | — | ~$9 |
| S3 FASTQ (50 TB peak, 7-day hold before Intelligent-Tiering) | 50,000 GB × $0.023/GB | — | ~$1,150 (first month) |
| S3 count files + logs (~50 GB permanent) | 50 GB × $0.023/GB | — | ~$1.15/month |
| S3 reference + index (~30 GB permanent) | 30 GB × $0.023/GB | — | ~$0.69/month |
| **Storage total (run month)** | | | **~$1,232** |

**Note:** The S3 FASTQ cost dominates storage estimates. If FASTQ files are **not uploaded to S3** and alignment runs directly on the worker's local EBS (Stage 2 worker downloads FASTQ from SRA again or receives the SRA directly), S3 FASTQ storage drops to ~$0. The presented architecture uploads FASTQ to S3 for fault tolerance: if a worker is interrupted mid-alignment, the next worker can download the already-converted FASTQ rather than re-running `fasterq-dump`. The tradeoff is ~$1,150 in S3 Standard storage cost for one month, offset by ~$100–200 in avoided `fasterq-dump` re-processing on interruptions. **Alternative:** Skip FASTQ upload to S3 entirely; Stage 2 runs on the same worker immediately after Stage 1. Spot interruptions trigger a full re-run from SRA download. With r7a.2xlarge having a ~5–8% Spot interruption rate, this affects approximately 360–580 samples that require re-download and re-conversion — a cost of ~$30–50, much less than the S3 FASTQ storage cost.

### 16.3 Auxiliary Services

| Service | Cost |
|---|---|
| SQS (7,250 × ~20 API calls) | <$1 |
| DynamoDB (on-demand, ~50,000 read/write operations) | ~$5 |
| Lambda (normalization triggers, ~20 invocations) | <$1 |
| CloudWatch Logs (ingestion + storage for 7,250 log streams) | ~$20 |
| CloudWatch custom metrics (~50,000 metric points) | ~$15 |
| ECR (image storage, 3 images × ~1 GB each) | ~$3 |
| **Auxiliary total** | **~$45** |

### 16.4 Total Cost Summary

| Scenario | Compute | Storage (S3 FASTQ) | Other | **Total** |
|---|---|---|---|---|
| With FASTQ on S3 (fault-tolerant) | ~$363 | ~$1,232 | ~$45 | **~$1,640** |
| Without FASTQ on S3 (cost-optimized) | ~$363 | ~$82 | ~$45 | **~$490** |

**Recommendation:** For a one-time atlas run, use the cost-optimized approach (no FASTQ on S3). The fault-tolerance benefit of FASTQ persistence does not justify $1,150 in extra storage for a pipeline that typically completes in 22 hours with <10% Spot interruption rate. The `fasterq-dump` re-processing cost on interruptions is approximately $30–50.

**Published reference:** Kica et al. (CCGrid 2025) reported $477 for 7,216 files on 50 r7a.2xlarge Spot instances with early stopping. The present estimate is consistent with this range.

---

## 17. Testing Approach

### 17.1 Unit Tests

Each stage has isolated unit tests that mock AWS APIs and tool binaries:

**`test_download_worker.py`:**
- Mock `prefetch` and `fasterq-dump` (exit 0 / exit 1 / exit 2 for OOM)
- Verify DynamoDB status transitions: `PENDING → DOWNLOADING → DOWNLOADED`
- Verify S3 upload calls with expected paths
- Verify idempotency: if `DOWNLOADED` in DynamoDB and FASTQ exists in S3, script exits 0 without calling `prefetch`
- Verify retry counter increments on failure

**`test_align_worker.py`:**
- Mock STAR binary with synthetic `Log.progress.out` and `Log.final.out` files
- Verify early-stop monitor triggers SIGTERM at correct threshold (30% mapping rate after 10% reads)
- Verify early-stop monitor does NOT trigger if mapping rate is above threshold
- Verify mapping rate parsing from `Log.final.out` (extract `% of reads uniquely mapped`)
- Verify threshold decisions: ALIGNED vs LOW_QUALITY
- Verify idempotency: if `ReadsPerGene.out.tab` exists in S3 and status is ALIGNED, exits 0

**`test_early_stop_monitor.py`:**
- Feed synthetic `Log.progress.out` content through all cases: below threshold at 5%, above threshold at 10%, below threshold at 10%, STAR exits before threshold
- Verify exit code 42 (early stop triggered) vs 0 (STAR finished normally)

**`test_deseq2_normalizer.R`:**
- Unit-test `read_star_counts()` function with fixture `ReadsPerGene.out.tab` files (3-sample, 5-gene synthetic)
- Verify column 2 selection (unstranded)
- Verify that the first 4 header lines are skipped
- Verify output shape: genes × samples
- Verify `run_metadata.json` is written with expected keys

**`test_normalization_trigger_lambda.py`:**
- Mock DynamoDB GSI query response
- Verify trigger fires when count >= MIN_SAMPLES_PER_TISSUE
- Verify trigger does NOT fire below threshold
- Verify `normalize_enqueued` conditional write prevents double-enqueuing

### 17.2 Contract Tests

S3 path contracts between stages are tested as schema assertions:

```python
def test_stage1_to_stage2_contract():
    """Stage 2 must be able to derive Stage 1 output paths from SRR_ID alone."""
    srr_id = "SRR13696760"
    bucket = "rna-atlas-test"
    expected_r1 = f"s3://{bucket}/samples/{srr_id}/fastq/{srr_id}_1.fastq.gz"
    expected_r2 = f"s3://{bucket}/samples/{srr_id}/fastq/{srr_id}_2.fastq.gz"
    assert build_fastq_path(srr_id, bucket, read=1) == expected_r1
    assert build_fastq_path(srr_id, bucket, read=2) == expected_r2
```

Both Stage 1 and Stage 2 import `build_fastq_path()` from a shared `pipeline_utils` module. The contract is defined once and tested once. If the path convention changes, the contract test fails immediately, before any deployed code diverges.

### 17.3 Smoke Test (5 Samples)

Before any large-scale run, validate the full pipeline end-to-end with 5 manually curated SRR IDs (covering diverse sizes: 200 MB, 1 GB, 5 GB, 15 GB, 28 GB; at least one known to have low mapping rate for early-stop validation):

```bash
# Deploy to dev environment
terraform apply -var-file=environments/dev/terraform.tfvars

# Enqueue 5 test SRR IDs
python3 scripts/generate_manifest.py \
    --srr-list tests/smoke-test-srr-ids.txt \
    --run-id smoke-$(date +%Y%m%d)
```

**Validation checklist:**
- [ ] All 5 SRR files downloaded and converted to FASTQ
- [ ] STAR alignment completes for high-quality samples; early-stops for the known-bad sample
- [ ] `ReadsPerGene.out.tab` uploaded to S3 for samples with mapping rate ≥ 60%
- [ ] DynamoDB records correct status for each SRR ID
- [ ] DESeq2 normalization runs successfully on 5-sample matrix (≥ 20,000 genes in output)
- [ ] `run_metadata.json` contains correct `star_version` and `genome_release`
- [ ] CloudWatch custom metrics received
- [ ] Scratch EBS empty after each sample (checked via CloudWatch EBSUsedGB metric)
- [ ] Output TSV passes schema test (§17.5)
- [ ] Total cost < $2

### 17.4 Tissue-Level Integration Test (1 Tissue, 400 Candidates)

Before full-scale execution, run one tissue (e.g., liver tissue) at full scale with 400 candidate SRR IDs and 20 workers. This validates:

- Spot interruption handling at realistic scale
- SQS throughput under hundreds of concurrent jobs
- EFS throughput under 20 concurrent STAR readers (scale test for provisioned throughput estimate)
- DESeq2 normalization with realistic sample count (~100–150 ALIGNED samples)
- Per-tissue target management (`aligned_count` counter reaching 200 and stopping further alignment)
- Cost estimator accuracy: compare projected vs actual cost for 1 tissue, extrapolate to 20

**Expected runtime:** 2–3 hours with 20 workers.
**Expected cost:** $20–35.

### 17.5 Output Schema Regression Test

Run after every DESeq2 normalization job, in CI and in production:

```python
def validate_normalized_counts(tsv_path: str, expected_min_genes: int = 20000):
    import pandas as pd
    df = pd.read_csv(tsv_path, sep='\t', index_col=0)
    assert df.index.dtype == object, "Gene IDs must be strings"
    assert df.shape[0] >= expected_min_genes, f"Expected >= {expected_min_genes} genes, got {df.shape[0]}"
    assert df.shape[1] >= 20, "Expected >= 20 samples in normalized matrix"
    assert (df.values >= 0).all(), "Normalized counts must be non-negative"
    assert not df.isnull().any().any(), "No NaN values in normalized counts"
    assert df.index.str.startswith("ENSG").all(), "Gene IDs must be Ensembl IDs starting with ENSG"
```

This test catches breaking changes in STAR's output format, incorrect column selection from `ReadsPerGene.out.tab`, and DESeq2 normalization producing degenerate output.

### 17.6 Known-Bad Sample Regression Test

Maintain a curated list of 3 SRR IDs known to fail in specific ways:

| SRR ID | Expected outcome | Reason |
|---|---|---|
| `SRR_BAD_001` | `LOW_QUALITY` (early stop) | Non-human sample misannotated as Homo sapiens |
| `SRR_BAD_002` | `LOW_QUALITY` (early stop) | Single-cell library mislabeled as bulk RNA-seq |
| `SRR_BAD_003` | `DOWNLOAD_FAILED` | Empty/corrupt SRA file |

These 3 samples are included in every smoke test run. Correct handling of all three is a mandatory gate before production runs.

---

## 18. Coupling Analysis and Maintainability Risks

### 18.1 Tightly Coupled Components

| Coupling | Risk | Mitigation in this plan |
|---|---|---|
| STAR version ↔ genome index | Upgrading STAR requires rebuilding the index (hours, ~$7 compute) | Encode both in EFS path and container labels; old index retained until new one validated |
| `ReadsPerGene.out.tab` column format ↔ DESeq2 reader | STAR output format change breaks normalization silently | Schema test runs after every normalization job; STAR version pinned in container |
| Tissue name strings ↔ S3 paths, DynamoDB keys, SQS messages | Renaming a tissue (e.g., "nervous cells" → "neurons") requires data migration across three services | Treat tissue names as immutable IDs in all storage; use a separate `tissue_display_name` mapping for UI only |
| SRR IDs ↔ S3 path convention | Changing the `samples/{srr_id}/` path template breaks Stage 2's ability to find Stage 1 outputs | Path template is defined in a single shared constant (`pipeline_utils.build_fastq_path()`); contract test enforces it |
| FASTQ gzip encoding ↔ STAR `--readFilesCommand zcat` | If Stage 1 produces uncompressed FASTQ, Stage 2's `zcat` command fails silently or with an opaque error | Stage 2 entrypoint validates file type before calling STAR; compressed vs uncompressed is documented in the S3 contract |
| Ensembl gene ID format ↔ downstream consumers | Gene IDs in `normalized_counts.tsv` must match what downstream tools expect (Ensembl ENSG IDs vs HGNC symbols) | Document gene ID format in `run_metadata.json`; add gene symbol mapping as a separate post-processing step, not embedded in normalization |

### 18.2 Decisions in the HPC Scripts That Would Become Costly at AWS Scale

The `star_pipeline/` SLURM scripts contain three decisions that must not be carried into the AWS implementation:

1. **`--soloType CB_UMI_Simple` in `star.slurm`:** This is STARsolo (single-cell mode), producing cell-by-gene matrices and requiring cell barcode whitelists. The task requires `--quantMode GeneCounts` (bulk RNA-seq). These flags are mutually incompatible; using `--soloType` would produce structurally different output files that the DESeq2 normalization stage cannot consume. **All STAR invocations in the AWS pipeline use `--quantMode GeneCounts`.**

2. **`tximport(type="salmon")` in `deseq2.R`:** The normalization script reads Salmon pseudo-alignment output (`quant.sf`). STAR produces `ReadsPerGene.out.tab`. The DESeq2 normalization stage requires a complete rewrite using `DESeqDataSetFromMatrix()`, not `DESeqDataSetFromTximport()`. The `deseq2.R` script also contains a syntax error (line break mid-function call) and a hardcoded Windows path — it cannot be run as-is.

3. **`fastq-dump` in `sra.slurm`:** Uses the older, single-threaded tool. The AWS pipeline uses `fasterq-dump` (multi-threaded, ~4× faster). This affects worker sizing: the c6i.2xlarge download instance uses all 8 vCPUs during `fasterq-dump`, whereas `fastq-dump` would leave 7 vCPUs idle.

### 18.3 Future Change Scenarios and Their Cost

| Change | Without this plan | With this plan |
|---|---|---|
| Update genome to Ensembl 112 | Edit index path in all STAR invocations; rebuild containers; test manually | Update one SSM parameter (`/pipeline/star/index_path`); build new index to new EFS path; old results remain valid and traceable |
| Raise minimum mapping rate from 60% to 70% | Edit threshold in worker scripts; rebuild containers; redeploy | Update one SSM parameter; no code change; DynamoDB records filter_reason for all existing LOW_QUALITY samples |
| Add a FastQC/MultiQC QC stage | Modify existing Stage 2 worker to also run FastQC | Add new SQS queue, new Batch job definition, new container; Stage 2 enqueues to new queue after completing; no changes to existing stages |
| Re-run normalization only for liver tissue | No tracking; identify relevant files via S3 listing; risk re-running wrong samples | DynamoDB query: `tissue=liver AND status=ALIGNED`; enqueue single normalization job; Stage 1 and Stage 2 outputs already in S3 |
| Upgrade STAR to 2.8.x | Unclear which output files were produced with which STAR version | New container tag; new EFS index path (STAR 2.7.10b vs 2.8.x may require index rebuild); DynamoDB records `star_version` per sample; old and new samples are distinguishable |
| Switch normalization from DESeq2 to edgeR | Requires modifying Stage 3 | Replace Stage 3 container; Stage 1 and Stage 2 outputs in S3 are untouched; rerun normalization against existing `ReadsPerGene.out.tab` files |
| Debug why one tissue has lower mapping rates | Requires log search in a shared log file | DynamoDB query for tissue; CloudWatch Logs Insights query on `stage2.log` for tissue-specific error patterns; all per-sample data is independently queryable |

### 18.4 Unclear Boundary: FASTQ Column Strand Selection

The choice between columns 2 (unstranded), 3 (forward), and 4 (reverse) in STAR's `ReadsPerGene.out.tab` is a biological decision that depends on the library preparation protocol of each SRA sample. The SRA metadata field `LIBRARY_STRAND` is inconsistently populated. Choosing the wrong column produces expression values that are biologically incorrect but numerically valid — meaning the error is silent and cannot be detected by schema tests.

**Mitigation:** The column index is an SSM parameter (`/pipeline/star/counts_column`, default `2` for unstranded). A separate pre-normalization QC script should estimate strandedness for a random subset of samples (e.g., using the `infer_experiment.py` tool from RSeQC) and compare the count totals in columns 2, 3, and 4. If a clear strand-specific pattern is detected, the SSM parameter should be updated before normalization runs. This decision requires domain expert sign-off.

---

## 19. Deployment Checklist

Before the production run:

- [ ] STAR genome index built (Ensembl Release 111 toplevel FASTA + GTF) and verified via test alignment
- [ ] Index uploaded to S3 and copied to EFS; EFS mount verified from test alignment container
- [ ] All three container images built, tagged with Git SHA, tested, pushed to ECR
- [ ] Terraform applied to `prod` environment; all resources created
- [ ] AWS Batch compute environments, job queues, and job definitions created and enabled
- [ ] DynamoDB tables `atlas-samples` and `atlas-tissues` created with correct GSIs
- [ ] SQS queues created with correct DLQs and `maxReceiveCount=3`
- [ ] SSM Parameter Store populated with all values from §12
- [ ] S3 bucket created with lifecycle policies applied
- [ ] EFS provisioned throughput set to 512 MiB/s
- [ ] IAM roles validated: each stage's role can only access the S3 prefixes it needs
- [ ] Smoke test (5 samples) passed with zero failures in all DLQs
- [ ] Known-bad sample regression test passed (§17.6)
- [ ] Tissue-level integration test (1 tissue, 400 candidates) passed
- [ ] Cost estimate reviewed and budget alert set in AWS Cost Explorer ($200, $400, $600)
- [ ] CloudWatch alarms active and SNS topic subscribed
- [ ] Spot instance availability for r7a.2xlarge in us-east-1a verified (Spot Instance Advisor: <5% interruption frequency)
- [ ] `terraform plan` reviewed and approved; no unintended resource changes

---

## 20. Expected Outputs

Upon completion:

```
s3://rna-atlas-${ACCOUNT}-${REGION}/atlas/
    {tissue}/
        normalized_counts.tsv      # Gene × sample normalized expression matrix (DESeq2)
        sample_manifest.tsv        # SRR IDs, mapping rates, file sizes
        run_metadata.json          # STAR version, Ensembl release, DESeq2 version, date, n_samples

s3://rna-atlas-${ACCOUNT}-${REGION}/samples/{srr_id}/
    star/ReadsPerGene.out.tab      # Per-sample gene counts (retained permanently)
    star/Log.final.out             # Alignment summary metrics
    logs/stage1.log, stage2.log    # Pipeline logs
```

**`pipeline_summary.tsv`** (exported from DynamoDB at run end):

| Column | Description |
|---|---|
| `srr_id` | SRA accession |
| `tissue` | Tissue type |
| `status` | Final status |
| `mapping_rate_pct` | STAR unique mapping rate |
| `early_stopped` | True/False |
| `filter_reason` | Reason for LOW_QUALITY if applicable |
| `star_runtime_sec` | STAR wall time |
| `compressed_size_mb` | Input file size |
| `star_version` | STAR version used |
| `genome_release` | Ensembl release used |
| `instance_id` | EC2 instance |
| `start_time`, `end_time` | ISO 8601 timestamps |

This summary is the full provenance record for the atlas, enabling downstream filtering, reproducibility verification, and audit of quality decisions.

---

## 21. Self-Assessment: Blind Spots and Low-Confidence Areas

### Areas of potential weakness in this plan:

**a) Strandedness choice:** The default of column 2 (unstranded) from `ReadsPerGene.out.tab` is appropriate for samples with unknown strandedness, but bulk RNA-seq libraries are often strand-specific. Using the wrong column produces biologically incorrect expression values that pass all schema tests. This requires a domain expert to audit and potentially re-run normalization with a different column.

**b) DESeq2 normalization assumptions at atlas scale:** DESeq2's `estimateSizeFactors()` assumes most genes are not differentially expressed between samples, which is a reasonable assumption when all samples are the same tissue type from similar conditions. Across the heterogeneous public SRA samples in this atlas (mixed protocols, labs, batch effects), this assumption may be strained. Alternative normalization approaches (e.g., TMM from edgeR, or sample-level QC to detect batch-confounded samples) may be needed. The plan's architecture supports swapping Stage 3 without touching Stages 1 or 2.

**c) EFS throughput under maximum concurrency:** The plan recommends 512 MiB/s provisioned EFS throughput for up to 500 concurrent STAR workers. Whether 512 MiB/s is sufficient for 500 simultaneous `mmap()` reads of a 30 GB index has not been experimentally validated at this scale (published papers tested up to 50 concurrent instances). The tissue-level integration test (§17.4) should specifically measure EFS throughput utilization and index load times under 20 concurrent workers; extrapolating to 500 may require provisioning higher throughput.

**d) Cost estimate range:** The $490–$1,640 range is wide, primarily driven by whether FASTQ files are persisted to S3 (fault-tolerant but expensive) or discarded (cost-optimized but forces re-conversion on interruption). The published $477 figure from Kica et al. corresponds to the cost-optimized approach. The actual cost will also vary with Spot market pricing, which can fluctuate 50% within a week.

**e) SRA metadata false positives:** The pipeline assumes metadata filtering (Homo sapiens, ILLUMINA, PAIRED) produces mostly valid bulk RNA-seq samples. In practice, 15–30% of candidates may be single-cell libraries, non-human contamination, or mislabeled samples. Early stopping handles these cases at low cost, but the 400-candidates-per-tissue buffer may need adjustment if false-positive rates are higher than expected for specific tissues.
