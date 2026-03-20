# Merged Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas: Implementation Plan

---

## 1. Architecture Overview

The pipeline processes ~7,250 paired-end RNA-seq samples from the NCBI SRA across 20 human tissue types through three stages: (1) SRA download and FASTQ conversion, (2) STAR alignment with gene counting, and (3) DESeq2 normalization. All infrastructure runs in **us-east-1** to co-locate with the NCBI SRA data hosted on AWS, eliminating cross-region transfer costs.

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
│                   │  ├── manifests/                           │     │
│                   │  ├── fastq/                               │     │
│                   │  ├── star-index/                          │     │
│                   │  ├── counts/                              │     │
│                   │  ├── normalized/                          │     │
│                   │  ├── logs/                                │     │
│                   │  └── qc/                                  │     │
│                   └───────────────────────────────────────────┘     │
│                                                                     │
│  ┌───────────────┐  ┌──────────┐  ┌──────────────┐                 │
│  │ ECR (Docker   │  │ DynamoDB │  │ CloudWatch   │                 │
│  │  images)      │  │ (state)  │  │ (monitoring) │                 │
│  └───────────────┘  └──────────┘  └──────────────┘                 │
└─────────────────────────────────────────────────────────────────────┘
```

### Key Design Decisions

| Decision | Choice | Rationale |
|----------|--------|-----------|
| Orchestrator | AWS Step Functions + AWS Batch | Managed service, no head node, native retry/error handling, visual debugging. For a 3-stage pipeline this is sufficient; Nextflow adds portability but operational overhead. |
| Region | us-east-1 | Co-located with NCBI SRA data on AWS — eliminates all cross-region data transfer costs. |
| Compute | Spot instances (Stages 1–2), On-Demand (Stage 3) | 60–80% savings on compute-heavy stages. Retries handle Spot interruptions. Stage 3 is critical and cheap enough for On-Demand. |
| Index distribution | EBS snapshot in launch template | Zero download latency per job, simple, ~$0.08/hr per instance. |
| BAM retention | Not retained (`--outSAMtype None`) | Saves ~40 TB S3 storage. Only gene counts are needed for the atlas. |
| FASTQ intermediate | Compress with pigz, delete after alignment | Storage savings dominate the ~10–15% alignment overhead from decompression. |
| Normalization scope | Per-tissue | DESeq2 size factors are meaningful within comparable samples. Cross-tissue normalization conflates biological and technical variation. |

### Critical Warning: Bulk vs. Single-Cell Parameters [Source: critical-review]

The existing SLURM `star.slurm` script uses `--soloCBwhitelist None --soloType CB_UMI_Simple`, which are **single-cell RNA-seq parameters**. For bulk RNA-seq (paired-end tissue samples), these parameters produce incorrect results. This pipeline uses standard bulk RNA-seq STAR parameters. **This must be confirmed with the team before implementation** — if the atlas includes single-cell data, a separate branch is required.

### Alternative Evaluation: Nextflow/nf-core [Source: critical-review]

Before committing to a custom AWS Batch solution, the team should evaluate **nf-core/rnaseq** with an AWS Batch executor. The nf-core pipeline provides resume semantics, container support, and established QC. The trade-off: nf-core bundles opinionated steps (Salmon by default, FastQC, MultiQC) that may diverge from the STAR `--quantMode GeneCounts` approach. Customizing nf-core may still cost less engineering time than building from scratch — **the largest hidden cost of this project is engineering time ($6,400–$24,000 at $80–150/hr), which dwarfs the ~$2,000 compute cost**.

---

## 2. Pipeline Orchestration

### 2.1 Orchestrator: AWS Step Functions + AWS Batch

**AWS Step Functions** defines the workflow as a state machine with Distributed Map states. **AWS Batch** executes containerized compute jobs with auto-scaling, Spot instance management, and automatic retries.

### 2.2 Workflow Structure

```
Step Function: ProcessAtlas
  ├── Task: BuildStarIndex (one-time, if not cached)
  └── Map: ForEachTissue (20 iterations, parallel)
       └── DistributedMap: ForEachSample (100–400 per tissue)
            ├── BatchJob: DownloadAndConvert (Stage 1)
            ├── BatchJob: StarAlignment (Stage 2, depends on Stage 1)
            └── Pass: RecordResult
       └── Task: QualityGate (Lambda — filter by mapping rate)
       └── BatchJob: DESeq2Normalization (Stage 3, per tissue)
```

The manifest is a JSON file in S3 listing each sample:
```json
[
  {"accession": "SRR13696760", "tissue": "liver_tissues", "expected_size_mb": 2300},
  {"accession": "SRR13696761", "tissue": "liver_tissues", "expected_size_mb": 1800}
]
```

### 2.3 Sample-Level Dependency Chaining

Stages 1 and 2 are chained per sample — Stage 2 for sample X depends only on Stage 1 for sample X completing. This avoids waiting for all downloads to finish before any alignment begins, maximizing throughput.

Stage 3 requires a barrier: all Stage 2 jobs for a given tissue must complete. Step Functions' Map state with a downstream aggregation task handles this natively.

### 2.4 Parallelism and Concurrency Limits

| Stage | Max Concurrent Jobs | Rationale |
|-------|-------------------|-----------|
| Stage 1 (Download) | 200 | SRA/NCBI may throttle beyond this. Start at 50, ramp to 200. |
| Stage 2 (Alignment) | 100 | Constrained by Spot capacity for high-memory instances (1,600 vCPUs). |
| Stage 3 (Normalization) | 20 | One per tissue, lightweight. |

### 2.5 Scheduling Throughput Risks

- **AWS Batch scaling latency**: Managed compute environments take 2–5 minutes to launch new EC2 instances. **Mitigation**: Pre-warm the compute environment by setting `minvCpus` to a non-zero value (e.g., 200 vCPUs) before launching the pipeline, then reset to 0 after completion. [Source: performance]
- **Step Functions is the tightest scaling margin** at ~2.5× headroom (200/s peak vs. 500/s default state transition limit). If fan-out exceeds this, request a quota increase or add jitter delays. [Source: performance]
- **Batch scheduler bottleneck**: Submitting >5,000 pending jobs at once can slow the Batch scheduler. Submit in batches of 500–1,000 with pacing. [Source: critical-review]

### 2.6 Centralized State Tracking

A **DynamoDB** table (`atlas_job_status`) tracks per-sample state:

| Partition Key | Sort Key | Attributes |
|---|---|---|
| `srr_accession` | `tissue` | `stage`, `status` (pending/running/success/failed/filtered), `mapping_rate`, `input_reads`, `error_message`, `s3_paths`, `timestamps`, `attempt_count` |

Each container updates its row upon start, completion, or failure. This enables dashboards, retries, auditing, and resume-after-failure semantics.

---

## 3. Resource Management

### 3.1 Instance Sizing

| Stage | Instance Type | vCPUs | RAM | Local Storage | Rationale |
|-------|--------------|-------|-----|---------------|-----------|
| STAR Index Build (one-time) | r6i.4xlarge (On-Demand) | 16 | 128 GB | 500 GB gp3 EBS | Index generation for GRCh38 with GTF. One-time cost ~$2. |
| Stage 1: Download+Convert | c6i.xlarge (Spot) | 4 | 8 GB | 200 GB gp3 EBS (500 GB for large files) | I/O-bound; `fasterq-dump` uses ~4 threads. Route files >10 GB to 500 GB EBS template. |
| Stage 2: STAR Alignment | r6i.4xlarge (Spot) | 16 | 128 GB | 500 GB gp3 (6,000 IOPS, 400 MB/s) | STAR index ~32 GB RAM; alignment uses 12 threads; 128 GB provides 2× safety margin over typical usage. |
| Stage 3: DESeq2 | r6i.xlarge (On-Demand) | 4 | 32 GB | 50 GB gp3 EBS | R single-threaded; 200 samples × 60K genes fits in ~8 GB. On-Demand for reliability. |

**EBS throughput note**: Default gp3 volumes provide 3,000 IOPS and 125 MB/s. STAR alignment benefits from higher throughput. Configure alignment instance launch templates with **6,000 IOPS and 400 MB/s throughput** (additional cost ~$0.02/hr per instance). [Source: performance]

**Why 128 GB and not less?** With `--outSAMtype None` (no BAM generation), STAR's memory footprint is the genome index (~32 GB) plus alignment working memory (read buffering, splice junction tables, thread-local storage for 12 threads), totaling ~40–45 GB for typical samples. However, the largest samples (200M+ read pairs) can push working memory higher. 128 GB provides a safe 2.5× margin while keeping Spot costs reasonable at ~$0.30–0.35/hr. The original SLURM scripts allocated 180 GB, which included BAM sorting overhead that this pipeline avoids.

### 3.2 Spot Instance Strategy

- **Allocation strategy**: `SPOT_CAPACITY_OPTIMIZED` across multiple instance families: `r6i.4xlarge`, `r6i.8xlarge`, `r5.4xlarge`, `r5a.4xlarge`, `r7i.4xlarge` — anything with 128+ GB RAM. [Source: performance]
- **Interruption handling**: AWS Batch `attempts: 3` with automatic re-queue on a new instance. Idempotent container scripts ensure no partial state issues (all uploads are atomic to S3).
- **On-Demand fallback**: The compute environment includes `BEST_FIT_PROGRESSIVE` with mixed allocation that activates if Spot capacity is unavailable for >10 minutes. [Source: performance]
- **Spot capacity risk**: During peak demand periods (conference seasons, re:Invent), bioinformatics Spot capacity in us-east-1 can tighten. Instance family diversification is the primary mitigation.

### 3.3 STAR Index Distribution

The STAR genome index (~32 GB) must be available to every Stage 2 worker. Strategy evaluation:

| Strategy | Latency | Cost | Complexity |
|---|---|---|---|
| **A. EBS Snapshot (recommended)** | <1 min (pre-attached) | Snapshot $1.50/mo + EBS per instance | Medium |
| B. S3 download per job | 3–5 min per job | ~$100–300 in wasted instance-hours | Low |
| C. FSx for Lustre | Sub-second | ~$174/mo minimum (overkill) | High |
| D. Custom AMI with index on root | <1 min | AMI management overhead | Medium |

**Recommendation: Strategy A — EBS Snapshot** with the launch template attaching a volume created from the snapshot, mounted read-only at `/ref/star_index`. Every alignment instance boots with the index already on local disk.

**Use SSM Parameter Store** to reference the current snapshot ID. Updating the index (e.g., new genome release) only requires updating the SSM parameter — no launch template changes. [Source: maintainability]

**EBS snapshot lazy-loading warning** [Source: critical-review]: EBS volumes created from snapshots use lazy loading — data is fetched from S3 on first access. The first STAR job on a fresh instance may experience slower index loading (~3–5 min instead of ~30 seconds) as pages are faulted in. **Mitigations**: (1) Enable **EBS Fast Snapshot Restore (FSR)** on the snapshot in the target AZs — this pre-initializes volumes for instant full performance, costing $0.75/AZ/hour (for a 48-hour run across 2 AZs: ~$72). (2) Alternatively, add a `dd if=/ref/star_index/SA of=/dev/null bs=1M` warmup step at the start of the alignment script to force-read the largest index files before STAR starts.

**Why not `--genomeLoad LoadAndKeep`?** If alignment jobs run in separate Docker containers on the same EC2 instance, shared memory requires containers to share the `/dev/shm` namespace. AWS Batch with ECS isolates `/dev/shm` by default (64 MB limit). Configuring `sharedMemorySize: 40000` is non-trivial and can silently fall back to per-container loading, causing OOM kills. The EBS snapshot approach avoids this entirely. [Source: critical-review]

---

## 4. Container Definitions

Three Docker images, stored in Amazon ECR. Each image has a single responsibility, communicating exclusively through S3.

### 4.1 Image: `atlas-sra-tools`
```dockerfile
FROM ubuntu:22.04@sha256:<pinned-digest>
RUN apt-get update && apt-get install -y wget pigz awscli bc
RUN wget -O sratoolkit.tar.gz \
    https://ftp-trace.ncbi.nlm.nih.gov/sra/sdk/3.1.0/sratoolkit.3.1.0-ubuntu64.tar.gz \
    && tar xzf sratoolkit.tar.gz && mv sratoolkit.3.1.0-ubuntu64 /opt/sratoolkit
ENV PATH="/opt/sratoolkit/bin:$PATH"
COPY scripts/download_and_convert.sh /opt/scripts/
ENTRYPOINT ["/opt/scripts/download_and_convert.sh"]
```

### 4.2 Image: `atlas-star-aligner`
```dockerfile
FROM ubuntu:22.04@sha256:<pinned-digest>
RUN apt-get update && apt-get install -y wget awscli python3 bc
RUN wget https://github.com/alexdobin/STAR/releases/download/2.7.11b/STAR_2.7.11b.zip \
    && unzip STAR_2.7.11b.zip \
    && mv STAR-2.7.11b/bin/Linux_x86_64_static/STAR /usr/local/bin/
COPY scripts/align_and_count.sh /opt/scripts/
COPY scripts/parse_star_log.py /opt/scripts/
ENTRYPOINT ["/opt/scripts/align_and_count.sh"]
```

### 4.3 Image: `atlas-deseq2`
```dockerfile
FROM bioconductor/bioconductor_docker:RELEASE_3_18@sha256:<pinned-digest>
RUN R -e "BiocManager::install(c('DESeq2', 'readr', 'dplyr'))"
COPY scripts/normalize_counts.R /opt/scripts/
ENTRYPOINT ["Rscript", "/opt/scripts/normalize_counts.R"]
```

**Container image integrity** [Source: security]:
- Pin all base images by **digest** (not tag) to ensure reproducibility.
- Enable **ECR image immutability** to prevent tag reassignment.
- Enable **ECR native scanning** for CVEs before deployment.
- Record exact tool versions in a `pipeline_manifest.json` stored alongside outputs.

---

## 5. Detailed Stage Implementations

### 5.1 Stage 0: STAR Genome Index Generation (One-Time Setup)

```bash
STAR --runMode genomeGenerate \
     --runThreadN 16 \
     --genomeDir /mnt/star-index \
     --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile Homo_sapiens.GRCh38.110.gtf \
     --sjdbOverhang 100 \
     --limitGenomeGenerateRAM 120000000000
```

**CRITICAL: The original SLURM script is missing `--sjdbGTFfile`.** Without the GTF annotation, STAR cannot perform splice-aware alignment or gene counting. The `--quantMode GeneCounts` option requires GTF to have been provided at index build time. This is a critical omission in the reference scripts. [Source: critical-review]

- **Instance**: r6i.4xlarge (128 GB RAM, 16 vCPUs). Runtime ~1–2 hours.
- **Output**: ~32 GB genome index directory. Upload to S3, then create EBS snapshot for distribution.
- **`--sjdbOverhang 100`**: Standard for 101bp Illumina reads (read length - 1).

### 5.2 Stage 1: SRA Download and FASTQ Conversion

```bash
#!/bin/bash
# download_and_convert.sh
set -euo pipefail

SRR_ID=$1
TISSUE=$2
S3_BUCKET=$3
WORKDIR="/scratch/${SRR_ID}"

mkdir -p "${WORKDIR}" && cd "${WORKDIR}"

# Download SRA file (uses HTTPS by default for AWS-hosted SRA)
prefetch --max-size 35G --output-directory . "${SRR_ID}"

# Validate download integrity [Source: security]
vdb-validate "${SRR_ID}/${SRR_ID}.sra"

# Convert to paired-end FASTQ (multi-threaded, ~5x faster than fastq-dump)
fasterq-dump --split-files --threads 4 --temp /scratch/tmp "${SRR_ID}/${SRR_ID}.sra"

# Verify paired-end output exists
if [[ ! -s "${SRR_ID}_1.fastq" ]] || [[ ! -s "${SRR_ID}_2.fastq" ]]; then
    echo "{\"srr_id\":\"${SRR_ID}\",\"tissue\":\"${TISSUE}\",\"status\":\"unexpected_layout\"}" \
      | aws s3 cp - "s3://${S3_BUCKET}/logs/${TISSUE}/${SRR_ID}/download.json"
    exit 1
fi

# Compress FASTQ files
pigz -p 4 "${SRR_ID}_1.fastq" "${SRR_ID}_2.fastq"

# Upload to S3
aws s3 cp "${SRR_ID}_1.fastq.gz" "s3://${S3_BUCKET}/fastq/${TISSUE}/${SRR_ID}/${SRR_ID}_1.fastq.gz"
aws s3 cp "${SRR_ID}_2.fastq.gz" "s3://${S3_BUCKET}/fastq/${TISSUE}/${SRR_ID}/${SRR_ID}_2.fastq.gz"

# Log success
echo "{\"srr_id\":\"${SRR_ID}\",\"tissue\":\"${TISSUE}\",\"status\":\"download_success\",\"timestamp\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\"}" \
  | aws s3 cp - "s3://${S3_BUCKET}/logs/${TISSUE}/${SRR_ID}/download.json"

# Update DynamoDB
aws dynamodb update-item --table-name atlas_job_status \
  --key "{\"srr_accession\":{\"S\":\"${SRR_ID}\"},\"tissue\":{\"S\":\"${TISSUE}\"}}" \
  --update-expression "SET stage1_status = :s, stage1_ts = :t" \
  --expression-attribute-values "{\":s\":{\"S\":\"success\"},\":t\":{\"S\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\"}}"

rm -rf "${WORKDIR}"
```

**Key changes from original SLURM scripts**:
- Uses `fasterq-dump` (multi-threaded, ~5× faster) instead of `fastq-dump`.
- Adds `vdb-validate` for download integrity verification. [Source: security]
- Adds paired-end output verification.
- Compresses with `pigz` for faster upload and cheaper S3 storage.

**Timing estimate**: 10–30 min per sample (median ~15 min). At 200 concurrent, ~800 samples/hr → ~9 hours for all 7,250 samples.

**`fasterq-dump` temporary space risk**: fasterq-dump creates temp files ~6–8× the compressed SRA size. A 30 GB SRA file needs ~200 GB scratch. The 200 GB EBS is insufficient for the largest files. **Mitigation**: Route files >10 GB (based on SRA metadata) to instances with 500 GB EBS volumes via a separate launch template. [Source: critical-review, performance]

### 5.3 Stage 2: STAR Alignment

```bash
#!/bin/bash
# align_and_count.sh
set -euo pipefail

SRR_ID=$1
TISSUE=$2
S3_BUCKET=$3
INDEX_DIR="/ref/star_index"   # Mounted from EBS snapshot
WORKDIR="/scratch/${SRR_ID}"
MIN_MAPPING_RATE="${MIN_MAPPING_RATE:-50}"  # Configurable via env var [Source: maintainability]
MIN_INPUT_READS="${MIN_INPUT_READS:-5000000}"

mkdir -p "${WORKDIR}" && cd "${WORKDIR}"

# Download compressed FASTQ from S3
aws s3 cp "s3://${S3_BUCKET}/fastq/${TISSUE}/${SRR_ID}/${SRR_ID}_1.fastq.gz" .
aws s3 cp "s3://${S3_BUCKET}/fastq/${TISSUE}/${SRR_ID}/${SRR_ID}_2.fastq.gz" .

# Run STAR alignment with gene counting — BULK RNA-seq parameters
STAR \
  --runThreadN 12 \
  --genomeDir "${INDEX_DIR}" \
  --readFilesIn "${SRR_ID}_1.fastq.gz" "${SRR_ID}_2.fastq.gz" \
  --readFilesCommand zcat \
  --outSAMtype None \
  --quantMode GeneCounts \
  --outFileNamePrefix "STAR_${SRR_ID}_"

# Parse Log.final.out for QC metrics
MAPPING_RATE=$(grep "Uniquely mapped reads %" "STAR_${SRR_ID}_Log.final.out" | awk '{print $NF}' | tr -d '%')
INPUT_READS=$(grep "Number of input reads" "STAR_${SRR_ID}_Log.final.out" | awk '{print $NF}')
MULTI_MAP=$(grep "% of reads mapped to multiple loci" "STAR_${SRR_ID}_Log.final.out" | awk '{print $NF}' | tr -d '%')
MISMATCH_RATE=$(grep "Mismatch rate per base, %" "STAR_${SRR_ID}_Log.final.out" | awk '{print $NF}' | tr -d '%')

# Build QC JSON
QC_STATUS="pass"
QC_FLAGS=""

if (( $(echo "${MAPPING_RATE} < ${MIN_MAPPING_RATE}" | bc -l) )); then
    QC_STATUS="qc_failed"
    QC_FLAGS="low_mapping_rate"
fi
if (( $(echo "${INPUT_READS} < ${MIN_INPUT_READS}" | bc -l) )); then
    QC_STATUS="qc_failed"
    QC_FLAGS="${QC_FLAGS},low_depth"
fi
if (( $(echo "${MAPPING_RATE} < 10" | bc -l) )); then
    QC_FLAGS="${QC_FLAGS},likely_non_human"
fi
if (( $(echo "${MULTI_MAP} > 20" | bc -l) )); then
    QC_FLAGS="${QC_FLAGS},high_multimap"
fi
if (( $(echo "${MISMATCH_RATE} > 2" | bc -l) )); then
    QC_FLAGS="${QC_FLAGS},possible_cross_species"
fi

# Upload QC metrics regardless of pass/fail
echo "{\"srr_id\":\"${SRR_ID}\",\"tissue\":\"${TISSUE}\",\"status\":\"${QC_STATUS}\",\"mapping_rate\":${MAPPING_RATE},\"input_reads\":${INPUT_READS},\"multi_map_pct\":${MULTI_MAP},\"mismatch_rate\":${MISMATCH_RATE},\"flags\":\"${QC_FLAGS}\"}" \
  | aws s3 cp - "s3://${S3_BUCKET}/qc/${TISSUE}/${SRR_ID}_qc.json"

# Upload Log.final.out
aws s3 cp "STAR_${SRR_ID}_Log.final.out" "s3://${S3_BUCKET}/logs/${TISSUE}/${SRR_ID}/Log.final.out"

if [[ "${QC_STATUS}" == "pass" ]]; then
    # Upload gene counts
    aws s3 cp "STAR_${SRR_ID}_ReadsPerGene.out.tab" \
      "s3://${S3_BUCKET}/counts/${TISSUE}/${SRR_ID}/ReadsPerGene.out.tab"
fi

# Delete FASTQ intermediates from S3 to save storage
aws s3 rm "s3://${S3_BUCKET}/fastq/${TISSUE}/${SRR_ID}/" --recursive

# Update DynamoDB
aws dynamodb update-item --table-name atlas_job_status \
  --key "{\"srr_accession\":{\"S\":\"${SRR_ID}\"},\"tissue\":{\"S\":\"${TISSUE}\"}}" \
  --update-expression "SET stage2_status = :s, mapping_rate = :m, input_reads = :r" \
  --expression-attribute-values "{\":s\":{\"S\":\"${QC_STATUS}\"},\":m\":{\"N\":\"${MAPPING_RATE}\"},\":r\":{\"N\":\"${INPUT_READS}\"}}"

rm -rf "${WORKDIR}"
```

**Critical differences from original SLURM scripts**:
- **Removes single-cell parameters** (`--soloCBwhitelist`, `--soloType`) — not applicable for bulk RNA-seq. [Source: critical-review]
- Uses `--outSAMtype None` — no BAM output needed, dramatically reducing disk I/O and storage.
- Adds `--readFilesCommand zcat` for compressed FASTQ input.
- Adds comprehensive quality gate with multiple metrics (not just mapping rate).
- Quality thresholds passed as environment variables for per-run tuning without container rebuilds. [Source: maintainability]
- Detects silent failures: cross-species contamination via mismatch rate >2%, likely non-human via mapping <10%. [Source: critical-review]

**Timing estimate**: 10–25 min per sample (median ~15 min). At 100 concurrent, ~400 samples/hr → ~18 hours for all 7,250 samples.

### 5.4 Stage 3: DESeq2 Normalization

```r
# normalize_counts.R
library(DESeq2)

args <- commandArgs(trailingOnly = TRUE)
tissue <- args[1]
counts_dir <- args[2]
output_file <- args[3]

# List all count files for this tissue
count_files <- list.files(counts_dir, pattern = "ReadsPerGene.out.tab",
                          recursive = TRUE, full.names = TRUE)

if (length(count_files) < 30) {
  warning(sprintf("Only %d samples passed QC for tissue '%s'. Minimum 30 recommended.",
                  length(count_files), tissue))
  if (length(count_files) < 10) {
    stop(sprintf("Too few samples (%d) for tissue '%s'. Aborting normalization.",
                 length(count_files), tissue))
  }
}

# Parse STAR GeneCounts output (column 2 = unstranded counts)
# NOTE: ReadsPerGene.out.tab has 4 header lines (N_unmapped, N_multimapping, etc.)
# then gene_id  unstranded  sense  antisense
read_star_counts <- function(filepath) {
  df <- read.delim(filepath, header = FALSE, skip = 4,
                   col.names = c("gene_id", "unstranded", "sense", "antisense"))
  # Validate format
  stopifnot(ncol(df) == 4)
  counts <- df$unstranded
  names(counts) <- df$gene_id
  return(counts)
}

# Build count matrix
count_list <- lapply(count_files, read_star_counts)
sample_ids <- basename(dirname(count_files))
count_matrix <- do.call(cbind, count_list)
colnames(count_matrix) <- sample_ids

# Create minimal colData — atlas uses intercept-only design (no condition)
col_data <- data.frame(
  sample = sample_ids,
  tissue = rep(tissue, length(sample_ids)),
  row.names = sample_ids
)

# DESeq2 size factor normalization only (no differential expression)
dds <- DESeqDataSetFromMatrix(
  countData = count_matrix,
  colData = col_data,
  design = ~ 1  # Intercept only — normalization, not DE
)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

# Log size factors for QC
size_factors <- sizeFactors(dds)
sf_cv <- sd(size_factors) / mean(size_factors)
if (sf_cv > 2) {
  warning(sprintf("High size factor CV (%.2f) for tissue '%s' — check for outliers.", sf_cv, tissue))
}

# Export normalized counts
write.table(normalized_counts, file = output_file,
            sep = "\t", quote = FALSE, col.names = NA)

# Export size factors for audit
sf_df <- data.frame(sample = names(size_factors), size_factor = size_factors)
write.table(sf_df, file = sub("\\.tsv$", "_size_factors.tsv", output_file),
            sep = "\t", quote = FALSE, row.names = FALSE)

cat(sprintf("Normalized %d samples for tissue '%s'. Size factor CV: %.2f. Output: %s\n",
            ncol(normalized_counts), tissue, sf_cv, output_file))
```

**Key differences from original R script**:
- Uses `DESeqDataSetFromMatrix` (STAR counts) instead of `DESeqDataSetFromTximport` (Salmon/tximport). [Source: maintainability]
- Uses `design = ~ 1` (no condition) instead of `~ condition`. The original script assumes stimulus/control conditions; for an atlas of baseline expression, intercept-only is correct. [Source: critical-review]
- Adds format validation (`stopifnot(ncol(df) == 4)`) to catch STAR version changes. [Source: maintainability]
- Adds size factor CV check to flag tissues with potential outliers. [Source: performance]
- Exports size factors separately for audit.

### 5.5 Open Question: Strandedness [Source: critical-review]

STAR `ReadsPerGene.out.tab` produces counts for three strand modes: unstranded (column 2), sense (column 3), antisense (column 4). The R script above uses column 2 (unstranded). The correct column depends on the library preparation protocol, which **varies across SRA samples**. Options:
1. Use unstranded counts (current approach) — safe default but potentially less accurate.
2. Infer strandedness per sample from the ratio of sense to antisense counts in STAR output.
3. Use Salmon (which auto-detects strandedness) as a complement.

**Recommendation**: Use unstranded counts for the atlas. Strandedness inference adds complexity with marginal benefit for a large-scale atlas where consistency matters more than per-sample optimization.

---

## 6. Error Handling

### 6.1 Download Failures (Stage 1)

| Error | Detection | Response |
|---|---|---|
| Network timeout / NCBI rate limit | `prefetch` non-zero exit or slow transfer (<1 MB/s) | Retry up to 3 times with exponential backoff (30s, 120s, 300s). Reduce concurrency if widespread. |
| SRA file not found (accession removed) | `prefetch` exit code | Mark as permanently failed in DynamoDB; skip sample. |
| Corrupted download | `vdb-validate` fails | Retry from `prefetch` (attempt 2/3). If persistent, mark as `CORRUPT`. |
| Disk full during `fasterq-dump` | Exit code + disk check | Re-route to 500 GB EBS launch template; retry. |
| Single-end instead of paired-end | Both `_1.fastq` and `_2.fastq` must exist and be non-empty | Log as `unexpected_layout`; skip (pipeline targets paired-end only). |

### 6.2 Alignment Failures (Stage 2)

| Error | Detection | Response |
|---|---|---|
| STAR out of memory (OOM kill) | Exit code 137 | Retry on r6i.8xlarge (256 GB) via fallback job definition. |
| STAR segfault (rare, corrupt input) | Exit code 139 | Retry up to 2 times; mark as `ALIGN_FAILED` if persistent. |
| Low mapping rate (<50%) | Parse `Log.final.out` | Mark as `qc_failed`; exclude from normalization. Exit 0 (not a pipeline error). |
| Very low mapping rate (<10%) | Same parsing | Flag as `likely_non_human`; exclude. |
| High mismatch rate (>2%) | Parse `Log.final.out` | Flag as `possible_cross_species`; exclude. [Source: critical-review] |
| Timeout (>2 hours) | AWS Batch job timeout | Likely very large file; retry on r6i.8xlarge with 4-hour timeout. |
| Spot interruption | AWS Batch detects reclamation | Automatic re-queue to another instance. Idempotent scripts ensure no partial state. |

### 6.3 Normalization Failures (Stage 3)

| Error | Detection | Response |
|---|---|---|
| Too few samples (<30 pass QC) | Pre-normalization count check in R script | Log warning; proceed with available samples if ≥10. Flag tissue as low-confidence. |
| Too few samples (<10) | R script `stop()` | Alert operator; expand SRA query for this tissue. |
| DESeq2 convergence failure | R non-zero exit | Investigate outlier samples; remove highest-leverage sample and retry. |
| High size factor CV (>2) | R script warning | Flag tissue for manual review; possible batch effects or outliers. |

### 6.4 Silent Failure Detection [Source: critical-review]

The most dangerous failures are **silent** — STAR completes with exit code 0 but produces unreliable output:

| Silent Failure | Cause | Detection |
|---|---|---|
| Single-end mislabeled as paired-end | SRA metadata error | STAR aligns only read 1; check that `Number of input reads` ≈ expected from file size. |
| Wrong organism (mouse contamination) | Mislabeled SRA sample | Mapping rate 15–25% (non-zero but low); mismatch rate >1.5%. |
| Interleaved reads processed as paired-end | `fasterq-dump --split-files` produces unexpected output | Check that read 1 and read 2 file sizes are approximately equal. |
| rRNA-contaminated samples | Poor library prep | `% of reads mapped to too many loci` >10%. |

**Mitigation**: Parse `Log.final.out` programmatically for every sample and enforce multiple metrics (mapping rate, input reads, multi-mapping %, mismatch rate). Log all metrics as structured JSON to S3 for post-hoc analysis.

---

## 7. Quality Filtering

### 7.1 Pre-Alignment Filtering (Metadata-Based)

Before downloading, filter SRA metadata using the NCBI Entrez API:
- `organism = "Homo sapiens"` (NCBI taxon ID 9606)
- `platform = "ILLUMINA"`
- `library_layout = "PAIRED"`
- `library_strategy = "RNA-Seq"`
- `library_source = "TRANSCRIPTOMIC"`
- `access = "public"` — **critical to avoid inadvertently processing restricted-access dbGaP data** [Source: security]
- File size between 200 MB and 30 GB

Sample ~400 accessions per tissue to account for ~50% dropout rate.

### 7.2 Post-Alignment Filtering (Quality-Based)

After STAR alignment, apply automated QC filters by parsing `Log.final.out`:

| Metric | Pass | Flag | Reject |
|---|---|---|---|
| Uniquely mapped reads % | ≥ 50% | 30–50% (marginal) | < 30% |
| Number of input reads | ≥ 5,000,000 | — | < 5,000,000 |
| % mapped to multiple loci | < 20% | 20–30% | > 30% |
| Mismatch rate per base | < 1.5% | 1.5–2% | > 2% |
| % unmapped: too short | < 20% | 20–30% | > 30% |

Samples marked "flag" are included only if needed to reach 100 samples for a tissue.

### 7.3 Tissue-Level Quality Gate

A Lambda function between alignment and normalization:
1. Query DynamoDB for all completed Stage 2 jobs for a tissue.
2. Apply filtering thresholds.
3. If ≥100 samples pass → trigger DESeq2 with passing sample list.
4. If 50–99 samples pass → trigger DESeq2 but flag tissue as below-target.
5. If <50 samples pass → alert operator; expand SRA query.

### 7.4 Oversampling Rationale

400 candidates per tissue with ~50% pass rate yields 150–250 passing samples per tissue. If a tissue has >75% rejection rate, the pipeline alerts the operator to expand the candidate pool with relaxed metadata criteria.

**Tissue-specific threshold consideration** [Source: critical-review]: The 50% mapping rate threshold may be too stringent for some tissues (e.g., immune cells with high immunoglobulin rearrangement) or too lenient for tissues where 70%+ is typical. Consider deriving per-tissue thresholds from the distribution of mapping rates (e.g., exclude below 10th percentile per tissue) after the first full run.

---

## 8. Data Flow and Storage Lifecycle

### 8.1 S3 Storage Layout

```
s3://atlas-pipeline-data/
├── manifests/
│   └── samples.json
├── reference/
│   ├── star-index/                     # STAR genome index (backup)
│   ├── Homo_sapiens.GRCh38.dna.toplevel.fa
│   └── Homo_sapiens.GRCh38.110.gtf
├── fastq/{tissue}/{SRR_ID}/           # Intermediate — deleted after alignment
│   ├── {SRR_ID}_1.fastq.gz
│   └── {SRR_ID}_2.fastq.gz
├── counts/{tissue}/{SRR_ID}/          # Permanent — small (~100 KB each)
│   └── ReadsPerGene.out.tab
├── logs/{tissue}/{SRR_ID}/            # Permanent
│   ├── download.json
│   └── Log.final.out
├── qc/{tissue}/                       # Permanent
│   └── {SRR_ID}_qc.json
├── normalized/{tissue}/               # Final output — permanent
│   ├── {tissue}_normalized_counts.tsv
│   └── {tissue}_size_factors.tsv
└── pipeline_manifest.json             # Tool versions, parameters
```

### 8.2 Storage Lifecycle per Sample

```
Time ──────────────────────────────────────────────────────────────►

Stage 1:  [prefetch SRA → vdb-validate → fasterq-dump → pigz → S3 upload]
          │  Local: SRA + FASTQ + tmp (~30 GB peak)                    │
          │  Cleaned at end of job                                     │
                                                                        │
S3:       ──────────── FASTQ.gz in S3 ──────────────┐                  │
                                                     │                  │
Stage 2:  [S3 download → STAR align → S3 upload counts → S3 delete FASTQ]
          │  Local: FASTQ + STAR output (~15 GB peak)│                  │
          │  Cleaned at end of job                   │                  │
                                              S3: delete FASTQ          │
                                                                        │
S3:       ──────────── counts in S3 ──────────────────────────────────►
                                                                        │
Stage 3:  [S3 download all counts → DESeq2 → S3 upload matrix]         │
                                                                        │
S3:       ──────────── normalized matrix ──────────────────────────────►
```

### 8.3 Intermediate Cleanup Policy

- **FASTQs on S3**: Deleted immediately after Stage 2 succeeds (within the Stage 2 container script). S3 lifecycle rule on `fastq/` prefix as safety net: delete after 7 days.
- **BAM files**: Never generated (`--outSAMtype None`). Saves ~40 TB of S3 storage.
- **Gene count files**: Tiny (~100 KB each, ~700 MB total). Retained permanently.
- **Normalized matrices**: Retained permanently. Enable **S3 Object Lock** (governance mode) on `normalized/` prefix to prevent accidental deletion. [Source: security]

### 8.4 Peak Storage and Cost Impact

By deleting FASTQs immediately after alignment, peak FASTQ storage is proportional to concurrent Stage 2 jobs (100 concurrent × ~5 GB average = ~500 GB), not the full dataset. This reduces S3 storage cost from ~$1,150/month (50 TB retained) to ~$12/month (500 GB peak).

### 8.5 Alternative: Chain Stages 1 and 2 [Source: critical-review]

Running download + alignment on the **same instance** eliminates S3 round-trip for FASTQs entirely:

| Aspect | Chained | Separated |
|--------|---------|-----------|
| S3 FASTQ storage | $0 | ~$12 (peak 500 GB) |
| Instance cost | Higher (r6i.4xlarge for both download + align) | Lower (c6i.xlarge for download) |
| Failure isolation | Download failure wastes expensive instance time | Stages fail independently |
| Operational simplicity | Simpler (one job per sample) | More complex (two jobs + dependency) |

**Recommendation**: Use separated stages for the initial implementation (better failure isolation, easier debugging). Consider chaining as an optimization after the pipeline is validated.

---

## 9. Infrastructure as Code and Security [Source: security]

### 9.1 CDK Project Structure

```
cdk/
├── lib/
│   ├── batch-stack.ts          # Compute environments, job definitions, job queues
│   ├── storage-stack.ts        # S3 bucket, lifecycle rules, Object Lock
│   ├── orchestration-stack.ts  # Step Functions state machine
│   ├── monitoring-stack.ts     # CloudWatch dashboards, alarms, SNS topics
│   ├── networking-stack.ts     # VPC, subnets, security groups, VPC endpoints
│   └── state-stack.ts          # DynamoDB table
├── docker/
│   ├── atlas-sra-tools/Dockerfile
│   ├── atlas-star-aligner/Dockerfile
│   └── atlas-deseq2/Dockerfile
└── scripts/
    ├── generate-manifests.py
    ├── download_and_convert.sh
    ├── align_and_count.sh
    ├── parse_star_log.py
    └── normalize_counts.R
```

### 9.2 Networking

- Deploy Batch compute in **private subnets** with no public IPs.
- **S3 Gateway VPC Endpoint**: Free, avoids NAT Gateway data charges for all S3 traffic.
- **NAT Gateway**: Required only for NCBI SRA downloads (outbound HTTPS). Alternatively, use the SRA data on AWS Open Data (`s3://sra-pub-run-odp/`) via the S3 endpoint to avoid NAT entirely.
- **VPC endpoints** for ECR, DynamoDB, CloudWatch Logs to eliminate internet transit.

**NAT Gateway hidden cost warning** [Source: critical-review]: A NAT Gateway costs $0.045/hr + $0.045/GB processed. Downloading 17 TB through NAT = **~$765**. Use the AWS-hosted SRA S3 mirror via VPC endpoint to eliminate this cost. If HTTPS access to NCBI is required, consider running download jobs in a public subnet with auto-assigned public IPs instead.

### 9.3 IAM Roles (Principle of Least Privilege) [Source: security]

| Role | Permissions | Rationale |
|---|---|---|
| `Stage1TaskRole` | `s3:PutObject` on `fastq/*` and `logs/*`, `dynamodb:UpdateItem` | Cannot read counts or normalized data. |
| `Stage2TaskRole` | `s3:GetObject` on `fastq/*` and `star-index/*`, `s3:PutObject` on `counts/*`, `logs/*`, `qc/*`, `s3:DeleteObject` on `fastq/*`, `dynamodb:UpdateItem` | Read FASTQ + index, write counts, delete FASTQ after alignment. Cannot modify index. |
| `Stage3TaskRole` | `s3:GetObject` on `counts/*`, `s3:PutObject` on `normalized/*` and `logs/*`, `dynamodb:UpdateItem` | Read counts, write normalized. No FASTQ access. |
| `StepFunctionsRole` | `batch:SubmitJob`, `batch:DescribeJobs`, `dynamodb:Query`, `lambda:InvokeFunction` | Orchestration only; no direct S3 data access. |
| `ManifestLambdaRole` | `s3:PutObject` on `manifests/*`, outbound HTTPS to NCBI API | No access to pipeline data. |

Key controls:
- Each stage's task role is narrowly scoped — a compromised Stage 1 container cannot read alignment results.
- No IAM users or long-lived access keys; all access is via IAM roles assumed by services.
- Enable **IAM Access Analyzer** to detect overly permissive policies.
- Store NCBI API key in **AWS Secrets Manager**, not in environment variables.

### 9.4 Data Protection

| Aspect | Implementation |
|---|---|
| Data at rest | S3 SSE-S3 default encryption. DynamoDB encryption at rest. EBS encryption enabled on all Batch instances. |
| Data in transit | All S3 access via HTTPS (enforce via bucket policy `aws:SecureTransport`). VPC endpoints eliminate internet transit for S3/DynamoDB/ECR. |
| Public access | Block all public S3 access (`BlockPublicAcls`, `BlockPublicPolicy`, `IgnorePublicAcls`, `RestrictPublicBuckets`). |
| Audit trail | AWS CloudTrail for all management events. S3 data events on pipeline bucket. |
| Change control | All infrastructure in CDK (version-controlled in Git). No manual console changes. |
| Resource tagging | All resources tagged with `Project: TranscriptomicsAtlas`, `Stage: 1/2/3`, `Tissue: <name>` for cost attribution. |

### 9.5 Compute Isolation [Source: security]

AWS Batch uses ECS containers by default (EC2 launch type). For higher isolation, consider **AWS Fargate** launch type, where each task runs in its own micro-VM — eliminating container escape risk entirely. The trade-off: Fargate does not support EBS snapshot mounts or custom AMIs, so the STAR index must be downloaded from S3 at job start (adding 3–5 min latency). For this pipeline with public SRA data and no sensitive derived data, the default EC2 launch type with shared tenancy is acceptable. Use Amazon Linux 2023 with latest patches on Batch compute instances.

### 9.6 Compliance Notes [Source: security]

- **dbGaP data risk**: The manifest generation step **must filter to `access=public`** only. Inadvertently processing restricted-access dbGaP data would require Data Access Committee approval and separate security controls.
- **Re-identification risk**: Raw sequencing reads could theoretically enable re-identification. Since only gene-level counts are retained (BAMs and FASTQs discarded), this risk is minimal.
- **Data sovereignty**: All processing in us-east-1. If the team is EU-based, consider eu-west-1 for GDPR compliance (SRA cross-region transfer adds ~$340).

---

## 10. Cost Estimation

### 10.1 Compute Costs

| Stage | Instance | Spot $/hr | Time/sample | Samples | Total Hours | Cost |
|---|---|---|---|---|---|---|
| Index Build | r6i.4xlarge (On-Demand) | $1.008 | 2 hrs | 1 | 2 | $2 |
| Stage 1 (Download) | c6i.xlarge (Spot) | ~$0.06 | ~15 min | 7,250 | 1,813 | ~$109 |
| Stage 2 (STAR) | r6i.4xlarge (Spot) | ~$0.35 | ~15 min | 7,250 | 1,813 | ~$635 |
| Stage 2 outliers (+20%) | r6i.4xlarge (Spot) | ~$0.35 | 30+ min | ~360 | ~300 | ~$105 |
| Stage 3 (DESeq2) | r6i.xlarge (On-Demand) | $0.252 | ~10 min | 20 | 3.3 | ~$1 |
| **Compute Total** | | | | | | **~$852** |

### 10.2 Storage Costs

| Item | Size | Duration | Cost |
|---|---|---|---|
| S3 FASTQ (peak ~500 GB with immediate cleanup) | 500 GB | 2 days avg | ~$1 |
| S3 gene counts | ~700 MB | Permanent | ~$0.02/mo |
| S3 normalized matrices | ~200 MB | Permanent | Negligible |
| S3 logs + QC files | ~2 GB | Permanent | ~$0.05/mo |
| EBS volumes (transient) | 500 GB × ~100 concurrent | Hours | ~$220 |
| EBS STAR index snapshot | 32 GB | 1 month | ~$1.50 |
| S3 API requests | ~60K PUTs + GETs | Once | ~$3 |
| EBS Fast Snapshot Restore (optional) | 2 AZs × 48 hr | Once | ~$72 |
| **Storage Total** | | | **~$226–$298** |

### 10.3 Other Costs

| Item | Cost |
|---|---|
| DynamoDB (on-demand mode) | ~$5 |
| Step Functions (7,250 × 5 transitions) | ~$1 |
| CloudWatch Logs (~100 GB) | ~$50 |
| ECR image storage | ~$1 |
| NAT Gateway (if needed for NCBI, not S3) | $5–50 (minimal if using S3 SRA mirror) |
| Data transfer (all within us-east-1 via VPC endpoint) | $0 |
| **Other Total** | **~$62** |

### 10.4 Grand Total

| Category | Cost |
|---|---|
| Compute | ~$852 |
| Storage | ~$226–$298 |
| Other | ~$62 |
| **Subtotal** | **~$1,140–$1,212** |
| Contingency (30%: Spot fluctuation, retries, debugging) | ~$342–$364 |
| **Budget with contingency** | **~$1,482–$1,576** |

### 10.5 Cost Sensitivity Analysis [Source: performance]

| Variable | Impact if 2× worse |
|---|---|
| Spot price doubles | +$744 → total ~$2,226 |
| 50% of samples need retry | +$370 → total ~$1,852 |
| All samples use max alignment time (30 min) | +$635 → total ~$2,117 |
| FASTQ retained 30 days instead of deleted | +$1,150 → total ~$2,632 |
| NAT Gateway for all downloads (no S3 mirror) | +$765 → total ~$2,247 |

**Dominant cost driver**: Alignment compute (74% of total). Optimization priority: right-size alignment instances, maximize Spot usage, diversify instance families.

### 10.6 Hidden Cost Warning [Source: critical-review]

**Engineering time dwarfs compute cost.** Building, testing, and debugging this pipeline will take 2–4 weeks of an engineer's time. At $80–150/hr, that's $6,400–$24,000. Evaluate Nextflow/nf-core before committing to a fully custom solution — it could cut engineering time by 50–70%.

---

## 11. Performance Analysis and Bottlenecks [Source: performance]

### 11.1 End-to-End Timeline

| Phase | Duration | Limiting Factor |
|---|---|---|
| STAR index build (one-time) | 1–2 hr | I/O + compute bound |
| Download/Convert (200 concurrent) | ~9 hr | SRA download bandwidth |
| Alignment (100 concurrent) | ~18 hr | STAR compute (pipeline bottleneck) |
| Normalization (20 parallel) | ~10 min | Trivial |
| **Total wall-clock time** | **~20 hr** | Alignment stage dominates |

Download and alignment overlap: alignment jobs start as soon as FASTQs are available. Effective wall-clock ≈ max(download, alignment) + normalization ≈ **20 hours**.

### 11.2 Identified Bottlenecks

| Bottleneck | Nature | Current Capacity | To Halve Time |
|---|---|---|---|
| STAR alignment (PRIMARY) | CPU+memory bound | 100 concurrent r6i.4xlarge = 400 samples/hr | 200 instances (3,200 vCPUs) |
| SRA download bandwidth | Network bound, NCBI throttling | 200 concurrent = 800 samples/hr | Use AWS Open Data S3 mirror |
| EBS for large samples | Top 5% exceed 200 GB scratch | Two launch templates (200/500 GB) | Route by SRA metadata size |
| EBS I/O during alignment | Default gp3 = 125 MB/s | 6,000 IOPS + 400 MB/s provisioned | Already addressed |

### 11.3 Missing Benchmarks (Establish Before Full Run)

These benchmarks must be established during the testing phase to validate assumptions:

1. **fasterq-dump disk usage ratio**: Measure peak disk consumption for 10 samples spanning the size range (200 MB, 1 GB, 5 GB, 15 GB, 30 GB). Determines EBS sizing.
2. **NCBI concurrent connection limit**: Test with 10, 50, 100, 200 simultaneous prefetch jobs. Measure per-connection throughput degradation.
3. **STAR alignment time distribution**: Align 50 samples spanning the size range. Establish median, P90, P99 alignment times.
4. **EBS I/O profile during alignment**: Monitor read/write throughput during STAR runs. Validate if default gp3 throughput is sufficient.
5. **Spot interruption rate for r6i.4xlarge in us-east-1**: Monitor over 24 hours with 50 instances. If >15%, broaden instance family diversification.

### 11.4 Scalability Under Peak Load

| Resource | Demand | Limit | Margin |
|---|---|---|---|
| AWS Batch vCPUs | 4,800 | 10,000 (default quota) | 2.1× |
| EC2 Spot instances | 100 (r6i.4xlarge) | Regional capacity ~5,000+ | 50× |
| S3 PUT requests | ~500/min | 3,500/s per prefix | 420× |
| DynamoDB writes | ~30/s | 4,000 WCU (on-demand) | 130× |
| Step Functions transitions | ~200/s peak | 500/s default | 2.5× (tightest) |

---

## 12. Testing Approach

### Phase 1: Unit Testing — Single-Sample Smoke Test (Day 1–2)

Test each container independently on EC2 with deliberately diverse samples:

1. **Download container**: Process 3 samples of varying sizes (small: 200 MB, medium: 2 GB, large: 15 GB). Verify FASTQ output integrity. **Measure actual disk usage** to validate EBS sizing.
2. **Alignment container**: Align the 3 test FASTQs. Verify `ReadsPerGene.out.tab` output (non-zero counts for housekeeping genes GAPDH, ACTB). **Measure RAM, timing, I/O throughput** to validate instance sizing.
3. **Normalization container**: Run DESeq2 on a synthetic set of 50 count files. Verify output format and size factor values (should be 0.5–2.0 range).
4. **STAR index build**: Build from GRCh38 + GTF. Verify index size (~32 GB). Create EBS snapshot.

**Expected cost**: ~$10

**Don't test only "happy path"** [Source: critical-review]: Include a known-bad SRA accession, a truncated FASTQ, and the largest/smallest available samples. Hand-picked "known-good" samples always succeed — failures come from the long tail.

### Phase 2: Integration Testing (Day 3–5)

Deploy full Step Functions + AWS Batch infrastructure. Process 20 samples across 2 tissues:

- Validate job dependency ordering (Stage 2 starts only after Stage 1 for same sample).
- Verify DynamoDB state tracking (correct status progression per sample).
- Verify error handling: intentionally submit 2 invalid SRR IDs and 1 known low-quality sample.
- Verify quality gate correctly filters by mapping rate.
- Verify FASTQ cleanup executes after alignment.
- Verify IAM role isolation (Stage 1 container cannot read `counts/`).

**Expected cost**: ~$20

### Phase 3: Scale Test (Day 6–8)

Process one full tissue (~400 samples for a well-characterized tissue like liver):

- **Establish the 5 missing benchmarks** (Section 11.3) from this run.
- Monitor AWS Batch scaling behavior, Spot interruption rate, S3 throughput.
- Verify DESeq2 produces sensible output: PCA should show tissue clustering, housekeeping genes should be highly expressed.
- Measure actual per-sample timing and cost. **Compare with estimates in Section 10.**
- Verify no orphaned resources (EBS volumes, running instances).

**Expected cost**: ~$80

**10 samples won't reveal concurrency issues** [Source: critical-review]: S3 throttling, NCBI rate limiting, Batch scheduler delays, and Spot capacity exhaustion only appear at scale. This tissue-scale test is the real integration test.

### Phase 4: Full-Scale Run (Day 9+)

- Submit all 7,250 samples across 20 tissues.
- Ramp concurrency gradually: start at 20 concurrent, increase to 100 over 2 hours.
- Monitor via CloudWatch dashboard (Section 13).
- Set alerts for: failed jobs >10%, Spot interruption rate >20%, S3 storage exceeding budget.
- Expected wall-clock time: ~20–24 hours with 100 concurrent alignment jobs.

### Phase 5: Output Validation

After full run:
- Cross-reference normalized expression for housekeeping genes against GTEx/Human Protein Atlas.
- Verify tissue-specific markers (ALB high in liver, not heart).
- Generate PCA plots — samples should cluster by tissue type.
- DESeq2 with only 10 test samples produces unstable size factors — always validate normalization with ≥50 samples. [Source: critical-review]

### Total Testing Cost: ~$110

---

## 13. Monitoring and Observability

### 13.1 CloudWatch Dashboard

A single dashboard showing:
- **Pipeline progress**: Samples completed vs. total, by tissue (bar chart).
- **Failure rate**: Over time, by stage.
- **Mapping rate distribution**: Histogram per tissue.
- **Spot interruption events**: Timeline.
- **Cost accumulation**: Daily spend vs. budget.
- **Active/pending/failed jobs**: Per queue.

### 13.2 Custom Metrics (emitted from containers)

- `SamplesProcessed` (per tissue, per stage)
- `SamplesFailed` (per tissue, per stage, per failure reason)
- `MappingRate` (per sample)
- `JobDuration` (per stage — detect outliers)

### 13.3 Alarms

| Alert | Threshold | Action |
|---|---|---|
| Job failure rate | > 10% in 1 hour | Investigate, pause submissions |
| No jobs completing | 0 completions in 30 min | Check Batch capacity, Spot availability |
| Spot interruption rate | > 20% per hour | Broaden instance families or add On-Demand fallback |
| S3 storage | > 5 TB | Verify FASTQ cleanup is running |
| Daily cost | > $500 | Review and approve continuation |
| Tissue with <50 passing samples | After all Stage 2 jobs complete | Alert operator to expand SRA query |

---

## 14. Manifest Preparation (Pre-Pipeline)

### 14.1 SRA Metadata Query

```bash
esearch -db sra -query \
  '"Homo sapiens"[Organism] AND "ILLUMINA"[Platform] AND "PAIRED"[Layout] \
   AND "RNA-Seq"[Strategy] AND "TRANSCRIPTOMIC"[Source] AND "adipose tissue"[Tissue] \
   AND public[Access]' \
| efetch -format runinfo \
| csvtk filter -f 'size_MB>200,size_MB<30000' \
| csvtk cut -f Run,BioProject,size_MB,Platform,LibraryLayout \
| head -n 400 \
> manifests/adipose_tissue.tsv
```

**Critical**: Filter for `public[Access]` to avoid inadvertently processing restricted dbGaP data. [Source: security]

### 14.2 Manifest Storage

Manifests stored in S3 with versioning enabled. This decouples sample selection from pipeline execution, enabling:
- Re-running the pipeline on the same samples (reproducibility).
- Auditing which samples were processed.
- Adding new tissues or samples without re-querying SRA.

---

## 15. AWS Batch Configuration

### 15.1 Compute Environments

```
Compute Environments:
  1. "download-ce"
     - Instance types: c6i.xlarge, c6i.2xlarge
     - SPOT_CAPACITY_OPTIMIZED allocation
     - Max vCPUs: 800 (200 concurrent downloads)
     - Min vCPUs: 0 (pre-warm to 100 before launch)

  2. "alignment-ce"
     - Instance types: r6i.4xlarge, r6i.8xlarge, r5.4xlarge, r5a.4xlarge, r7i.4xlarge
     - SPOT_CAPACITY_OPTIMIZED with On-Demand fallback
     - Max vCPUs: 1,600 (100 concurrent alignments)
     - Min vCPUs: 0 (pre-warm to 200 before launch)
     - Launch template: EBS snapshot with STAR index, 500 GB gp3 with 6,000 IOPS / 400 MB/s

  3. "normalization-ce"
     - Instance types: r6i.xlarge
     - On-Demand (critical, cheap)
     - Max vCPUs: 80 (20 concurrent normalization jobs)
     - Min vCPUs: 0

Job Queues:
  1. "download-queue" → download-ce
  2. "alignment-queue" → alignment-ce
  3. "normalization-queue" → normalization-ce

Job Definitions:
  1. "download-job": image=atlas-sra-tools, vcpus=4, memory=7500, role=Stage1TaskRole
     volumes=[{200GB gp3 → /scratch}], attempts=3, timeout=1800s
  2. "download-job-large": same but volumes=[{500GB gp3 → /scratch}]
  3. "alignment-job": image=atlas-star-aligner, vcpus=12, memory=120000, role=Stage2TaskRole
     volumes=[{500GB gp3 → /scratch}, {snap-xxx → /ref/star_index ro}], attempts=3, timeout=7200s
  4. "normalization-job": image=atlas-deseq2, vcpus=4, memory=30000, role=Stage3TaskRole
     volumes=[{50GB gp3 → /scratch}], attempts=2, timeout=1800s
```

---

## 16. Operational Runbook

### 16.1 Pre-Launch Checklist

- [ ] CDK stack deployed and validated
- [ ] Docker images built, scanned (ECR), and pushed with pinned digests
- [ ] STAR genome index built (with GTF!) and stored as EBS snapshot
- [ ] EBS snapshot ID stored in SSM Parameter Store
- [ ] DynamoDB state table created
- [ ] Sample manifests generated for all 20 tissues (with `access=public` filter)
- [ ] CloudWatch alarms and dashboard configured
- [ ] S3 lifecycle rules configured (7-day safety net on `fastq/`)
- [ ] S3 Object Lock enabled on `normalized/` prefix
- [ ] CloudTrail enabled with S3 data events
- [ ] IAM policies reviewed with Access Analyzer
- [ ] VPC endpoints configured (S3, ECR, DynamoDB, CloudWatch)
- [ ] Spot instance quota verified (≥5,000 vCPUs in us-east-1)
- [ ] Integration test passed (20 samples, 2 tissues)
- [ ] Scale test passed (400 samples, 1 tissue)
- [ ] Missing benchmarks established (Section 11.3)
- [ ] `pipeline_manifest.json` created (STAR 2.7.11b, DESeq2 version, GRCh38, Ensembl 110 GTF)

### 16.2 Full Pipeline Execution

```bash
# 1. Build and push Docker images to ECR
for img in atlas-sra-tools atlas-star-aligner atlas-deseq2; do
  docker build -t ${AWS_ACCOUNT}.dkr.ecr.us-east-1.amazonaws.com/${img}:v1 ./docker/${img}/
  docker push ${AWS_ACCOUNT}.dkr.ecr.us-east-1.amazonaws.com/${img}:v1
done

# 2. Pre-warm compute environments
aws batch update-compute-environment --compute-environment download-ce \
  --compute-resources minvCpus=100
aws batch update-compute-environment --compute-environment alignment-ce \
  --compute-resources minvCpus=200

# 3. Launch Step Functions execution
aws stepfunctions start-execution \
  --state-machine-arn arn:aws:states:us-east-1:${AWS_ACCOUNT}:stateMachine:rna-seq-atlas \
  --input '{"bucket":"atlas-pipeline-data","manifest":"s3://atlas-pipeline-data/manifests/samples.json"}'

# 4. After completion, reset compute environments
aws batch update-compute-environment --compute-environment download-ce \
  --compute-resources minvCpus=0
aws batch update-compute-environment --compute-environment alignment-ce \
  --compute-resources minvCpus=0
```

### 16.3 Resuming After Failures

```bash
# Query DynamoDB for failed samples
aws dynamodb scan --table-name atlas_job_status \
  --filter-expression "stage1_status = :s OR stage2_status = :s" \
  --expression-attribute-values '{":s":{"S":"failed"}}' \
  --projection-expression "srr_accession, tissue, stage1_status, stage2_status"

# Re-submit individual sample
aws batch submit-job --job-name retry-SRR12345678 \
  --job-definition download-job --job-queue download-queue \
  --container-overrides '{"command":["SRR12345678","adipose_tissue","atlas-pipeline-data"]}'
```

### 16.4 Adding a New Tissue

```bash
# Generate manifest
python scripts/generate-manifests.py --tissue "new_tissue_name" \
  --output s3://atlas-pipeline-data/manifests/

# Submit to existing pipeline
aws stepfunctions start-execution \
  --state-machine-arn arn:aws:states:us-east-1:${AWS_ACCOUNT}:stateMachine:rna-seq-atlas \
  --input '{"bucket":"atlas-pipeline-data","tissues":["new_tissue_name"]}'
```

### 16.5 Post-Completion

1. Verify all 20 normalized TSV files exist in `s3://atlas-pipeline-data/normalized/`.
2. Run validation script (Section 12, Phase 5).
3. Export DynamoDB table to S3 as processing audit log.
4. Trigger FASTQ cleanup (should already be done; verify).
5. Reset Batch compute environments to `minvCpus=0`.
6. Generate final cost report from Cost Explorer.
7. Archive `pipeline_manifest.json` alongside results.

---

## 17. Risk Register

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Original STAR scripts use single-cell parameters for bulk RNA-seq | High | **Critical** — wrong results | Rewrite STAR command for bulk RNA-seq (done in this plan) |
| Missing GTF annotation in index build | High | **Critical** — no gene counts | Add `--sjdbGTFfile` (done in this plan) |
| Spot interruptions during alignment | Medium | Moderate — wasted compute | AWS Batch retry (3×), instance type diversification across 5+ families |
| NCBI/SRA download throttling at high concurrency | Medium | Moderate — slow pipeline | Start at 50 concurrent, ramp up; use AWS Open Data S3 mirror |
| `fasterq-dump` temp files exceed disk space | Medium | High — job failure | Two launch templates (200/500 GB); route by SRA metadata size |
| NAT Gateway data charges ($765 if overlooked) | High | Moderate — cost overrun | VPC endpoint for S3; use S3-based SRA mirror; public subnet for downloads |
| DESeq2 design formula wrong (`~ condition` vs `~ 1`) | High | Moderate — wrong normalization | Use `~ 1` (done in this plan) |
| Engineering time exceeds compute cost | High | High — budget overrun | Evaluate Nextflow/nf-core before building custom |
| Restricted dbGaP data inadvertently processed | Low | High — compliance violation | Filter `access=public` in SRA queries |
| >60% samples rejected for a tissue | Low-Medium | Moderate — insufficient data | Pre-screen with pilot batch; expand candidate pool |
| Step Functions transition rate limit hit | Low | Moderate — pipeline stalls | Add jitter to fan-out; request quota increase |
| STAR index EBS snapshot corruption | Very Low | High — all alignments fail | Keep S3 backup of index; rebuild in 40 min |

---

## 18. Maintainability Assessment [Source: maintainability]

### 18.1 Coupling Risks and Mitigations

| Coupling Point | Risk | Mitigation |
|---|---|---|
| S3 path convention is implicit contract | Changing paths requires updating all 3 containers | Pass path templates as environment variables from Step Functions |
| STAR output format assumed by DESeq2 | STAR version change could break R parser | Format validation in R script (`stopifnot`); pin STAR version |
| Quality thresholds hardcoded in script | Changing thresholds requires container rebuild | Pass as environment variables with defaults |
| EBS snapshot ID in launch template | Index rebuild requires template update | Store snapshot ID in SSM Parameter Store |

### 18.2 Reusability

- **Easy**: Adding new tissues (new manifest, same pipeline), re-running failed samples, processing additional samples.
- **Moderate**: Switching aligner (replace `star-align` container), processing single-end reads (modify `fasterq-dump` flags).
- **Requires redesign**: Cross-tissue normalization, mixed single-cell and bulk processing.

---

## 19. Recommended Timeline

| Day | Activity |
|---|---|
| 1–2 | CDK infrastructure setup. Build Docker images. Generate STAR index (with GTF). |
| 3–4 | Single-sample smoke testing. Debug container scripts. Validate STAR bulk RNA-seq parameters. |
| 5–6 | Integration test (20 samples, 2 tissues). Fix issues. Validate IAM isolation. |
| 7–8 | Scale test (400 samples, 1 tissue). Establish missing benchmarks. Tune concurrency. |
| 9–10 | Full pipeline run (7,250 samples). Monitor and troubleshoot. |
| 11–12 | Output validation, QC review, re-run failed samples. |
| 13 | Cost reconciliation, documentation, cleanup, archive. |

---

## 20. Open Questions Requiring Team Decision

1. **Nextflow vs. custom AWS Batch**: Has the team evaluated nf-core/rnaseq? Engineering cost savings may outweigh flexibility lost.
2. **Bulk vs. single-cell**: The original STAR scripts contain single-cell parameters. Is the atlas bulk RNA-seq only, or a mix? This fundamentally changes the pipeline.
3. **BAM retention**: Are BAMs needed for downstream analysis (variant calling, splice junction analysis)? If yes, add ~30–50 TB S3 storage to the budget.
4. **Strandedness**: Which column of STAR's ReadsPerGene.out.tab should DESeq2 use? Depends on library preparation protocol, which varies across SRA samples.
5. **Cross-tissue normalization**: Should tissues be normalized independently (current plan) or jointly? Joint normalization enables cross-tissue comparisons but is methodologically complex.
6. **Reproducibility**: Pin all tool versions (STAR 2.7.11b, DESeq2 version, Ensembl 110 GTF). Document in `pipeline_manifest.json`.
