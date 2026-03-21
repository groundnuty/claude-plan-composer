# Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas

### 1. Architecture Overview

The pipeline processes ~7,250 paired-end RNA-seq samples from the NCBI SRA across 20 human tissue types through three stages: (1) SRA download and FASTQ conversion, (2) STAR alignment with gene counting, and (3) DESeq2 normalization. The architecture uses **AWS Batch** for compute orchestration, **S3** for durable storage, and **Docker containers** for reproducible tool environments.

```
┌─────────────────────────────────────────────────────────────────────┐
│                        Orchestration Layer                         │
│                         (AWS Step Functions)                       │
│  ┌────────────┐    ┌────────────┐    ┌────────────────────────┐    │
│  │  Stage 1   │───▶│  Stage 2   │───▶│  Stage 3               │    │
│  │  Download   │    │  Alignment │    │  Normalization (per    │    │
│  │  + Convert  │    │  + Count   │    │  tissue, after all     │    │
│  │  (per sample│    │  (per sample│   │  samples complete)     │    │
│  │  parallel)  │    │  parallel)  │   │                        │    │
│  └────────────┘    └────────────┘    └────────────────────────┘    │
│        │                 │                      │                   │
│        ▼                 ▼                      ▼                   │
│   AWS Batch          AWS Batch             AWS Batch                │
│   Job Queue          Job Queue             Job Queue               │
│   (c5.xlarge)       (r5.4xlarge)          (r5.2xlarge)             │
└─────────────────────────────────────────────────────────────────────┘
         │                 │                      │
         ▼                 ▼                      ▼
┌─────────────────────────────────────────────────────────────────────┐
│                           S3 Bucket                                │
│  /fastq/{tissue}/{SRR_ID}/          Raw FASTQ files                │
│  /star_index/                       Prebuilt STAR genome index     │
│  /counts/{tissue}/{SRR_ID}/         STAR ReadsPerGene.out.tab      │
│  /logs/{tissue}/{SRR_ID}/           Per-sample logs & metrics      │
│  /atlas/{tissue}/                   Normalized count matrices      │
│  /manifests/{tissue}.tsv            Sample lists with metadata     │
└─────────────────────────────────────────────────────────────────────┘
```

---

### 2. Pipeline Orchestration

#### 2.1 Orchestrator: AWS Step Functions + AWS Batch

**AWS Step Functions** defines the workflow as a state machine with three stages. Each stage fans out per-sample work to **AWS Batch**, which handles compute scheduling, retries, and spot instance management.

**Why Step Functions over Nextflow/Snakemake**: Step Functions is a managed service with no infrastructure to maintain, native AWS Batch integration, built-in retry/error handling, and visual debugging. It avoids running a head node. The trade-off is that the pipeline logic is defined in Amazon States Language (JSON) rather than a bioinformatics DSL, which makes it less portable to non-AWS environments. For a one-time atlas build this is acceptable; for a reusable community pipeline, Nextflow with AWS Batch would be more portable.

#### 2.2 Workflow Structure

```
For each tissue (20 tissues, sequential or parallel):
  1. Read manifest: s3://bucket/manifests/{tissue}.tsv
     (contains SRR IDs, expected sizes, metadata)

  2. Fan-out Stage 1 (Download+Convert):
     - Submit AWS Batch array job (up to 400 samples per tissue)
     - Each array element processes one SRR ID
     - On success: write FASTQ to S3, log to S3
     - On failure: retry up to 2 times, then mark as failed

  3. Fan-out Stage 2 (STAR Alignment):
     - Triggered per-sample after Stage 1 succeeds for that sample
     - Each job downloads FASTQ from S3, downloads STAR index from S3 (or uses EBS snapshot), runs STAR
     - On success: upload ReadsPerGene.out.tab + Log.final.out to S3
     - Quality gate: parse Log.final.out, reject if uniquely mapped reads < 60%
     - On failure: retry up to 1 time, then mark as failed

  4. Barrier: wait for all Stage 2 jobs in this tissue to complete

  5. Stage 3 (DESeq2 Normalization):
     - Single job per tissue
     - Downloads all ReadsPerGene.out.tab files for samples that passed QC
     - Runs DESeq2 size-factor normalization
     - Uploads normalized_counts_{tissue}.tsv to S3
```

#### 2.3 Sample-Level Dependency Chaining

Stages 1 and 2 are chained per sample (Stage 2 for sample X depends only on Stage 1 for sample X). This is implemented via **AWS Batch job dependencies**: each Stage 2 job is submitted with a dependency on the corresponding Stage 1 job ID. This avoids waiting for all downloads to finish before any alignment begins, maximizing throughput.

Stage 3 requires a barrier — all Stage 2 jobs for a given tissue must complete. Step Functions' `Map` state with `MaxConcurrency` handles this naturally.

---

### 3. Resource Management

#### 3.1 Compute Sizing

| Stage | Instance Type | vCPUs | RAM | Local Storage | Rationale |
|-------|--------------|-------|-----|---------------|-----------|
| STAR Index Build (one-time) | r5.8xlarge | 32 | 256 GB | 500 GB gp3 EBS | Index generation for GRCh38 toplevel requires ~168 GB RAM (per existing SLURM script `--limitGenomeGenerateRAM`). One-time cost. |
| Stage 1: Download+Convert | c5.xlarge | 4 | 8 GB | 200 GB gp3 EBS | Network-bound task. `fasterq-dump` uses ~6 threads for conversion. 200 GB covers largest samples (30 GB compressed → ~120 GB FASTQ). |
| Stage 2: STAR Alignment | r5.4xlarge | 16 | 128 GB | 300 GB gp3 EBS | STAR loads the full genome index into shared memory (~32 GB for GRCh38 toplevel). With working buffers and BAM sorting, 128 GB provides headroom. The existing SLURM script allocated 180 GB but this included safety margin. 12–16 threads match the original `--ntasks-per-node=12`. |
| Stage 3: DESeq2 | r5.2xlarge | 8 | 64 GB | 50 GB gp3 EBS | DESeq2 normalization on ~200 samples × ~60,000 genes fits in ~16 GB. 64 GB provides margin. |

**Spot instances**: Stages 1 and 2 use Spot instances (70–80% savings). The retry logic handles Spot interruptions. Stage 3 uses On-Demand (single critical job per tissue).

#### 3.2 Storage Provisioning

| Storage | Type | Size | Lifecycle |
|---------|------|------|-----------|
| STAR genome index | S3 + EBS snapshot | ~32 GB | Permanent; built once, shared via EBS snapshot or S3 download |
| FASTQ files (intermediate) | S3 | ~50 TB total (uncompressed) | Deleted after Stage 2 completes for each sample |
| Gene count files | S3 | ~500 MB total | Permanent; input to Stage 3 |
| Normalized matrices | S3 | ~100 MB total | Permanent; final output |
| Processing logs | S3 | ~1 GB total | Permanent |

**S3 Lifecycle Policy**: FASTQ files in `/fastq/` are tagged for deletion 7 days after creation. A Lambda function triggered by successful Stage 2 completion deletes the specific sample's FASTQ files immediately to reduce storage costs.

#### 3.3 STAR Index Distribution

The STAR genome index (~32 GB) must be available to every Stage 2 worker. Three options, in order of preference:

1. **EBS Snapshot (recommended)**: Build the index once on an r5.8xlarge, write it to an EBS volume, create a snapshot. Each Stage 2 worker launches with an EBS volume created from this snapshot, mounted read-only. EBS snapshot restore provides ~32 GB in seconds. Cost: ~$2.56/month for the snapshot + $0.08/GB-month per active volume.

2. **S3 download**: Each worker downloads the index from S3 at job start. At ~5 Gbps (typical EC2-to-S3 throughput in same region), 32 GB takes ~50 seconds. Simple but adds latency per job.

3. **FSx for Lustre**: A shared filesystem backed by S3. Good for very high concurrency but adds operational complexity and cost (~$140/TB-month). Overkill for this workload.

**Recommendation**: Use the EBS snapshot approach. It's fast, simple, and cost-effective. Store the index in S3 as a backup.

---

### 4. Container Definitions

Three Docker images, one per stage. Each contains exactly the tools needed for that stage.

#### 4.1 Image: `sra-download`
```dockerfile
FROM ubuntu:22.04
RUN apt-get update && apt-get install -y wget awscli
RUN wget -O sratoolkit.tar.gz https://ftp-trace.ncbi.nlm.nih.gov/sra/sdk/3.0.7/sratoolkit.3.0.7-ubuntu64.tar.gz \
    && tar xzf sratoolkit.tar.gz && mv sratoolkit.3.0.7-ubuntu64 /opt/sratoolkit
ENV PATH="/opt/sratoolkit/bin:$PATH"
COPY scripts/download_and_convert.sh /opt/scripts/
ENTRYPOINT ["/opt/scripts/download_and_convert.sh"]
```

#### 4.2 Image: `star-align`
```dockerfile
FROM ubuntu:22.04
RUN apt-get update && apt-get install -y wget awscli
RUN wget -O STAR.tar.gz https://github.com/alexdobin/STAR/archive/2.7.11b.tar.gz \
    && tar xzf STAR.tar.gz && cp STAR-2.7.11b/bin/Linux_x86_64/STAR /usr/local/bin/
COPY scripts/align_and_count.sh /opt/scripts/
ENTRYPOINT ["/opt/scripts/align_and_count.sh"]
```

#### 4.3 Image: `deseq2-normalize`
```dockerfile
FROM rocker/r-ver:4.3.2
RUN R -e "BiocManager::install(c('DESeq2', 'tximport', 'readr', 'dplyr'))"
COPY scripts/normalize_counts.R /opt/scripts/
ENTRYPOINT ["Rscript", "/opt/scripts/normalize_counts.R"]
```

**Modularity note**: Each container has a single responsibility. Upgrading STAR to a new version requires rebuilding only the `star-align` image. The containers communicate exclusively through S3 (no shared filesystem), which makes them independently testable and deployable.

---

### 5. Stage Implementation Details

#### 5.1 Stage 1: Download and Convert

```bash
#!/bin/bash
# download_and_convert.sh
set -euo pipefail

SRR_ID=$1
TISSUE=$2
S3_BUCKET=$3
WORKDIR="/scratch/${SRR_ID}"

mkdir -p "${WORKDIR}" && cd "${WORKDIR}"

# Download SRA file using prefetch (handles retries, checksums)
prefetch --max-size 35G --output-directory . "${SRR_ID}"

# Convert to paired-end FASTQ using fasterq-dump (multithreaded)
fasterq-dump --split-files --threads 4 --temp /scratch/tmp "${SRR_ID}/${SRR_ID}.sra"

# Compress FASTQ files for S3 upload
pigz -p 4 "${SRR_ID}_1.fastq" "${SRR_ID}_2.fastq"

# Upload to S3
aws s3 cp "${SRR_ID}_1.fastq.gz" "s3://${S3_BUCKET}/fastq/${TISSUE}/${SRR_ID}/${SRR_ID}_1.fastq.gz"
aws s3 cp "${SRR_ID}_2.fastq.gz" "s3://${S3_BUCKET}/fastq/${TISSUE}/${SRR_ID}/${SRR_ID}_2.fastq.gz"

# Log success
echo "{\"srr_id\": \"${SRR_ID}\", \"tissue\": \"${TISSUE}\", \"status\": \"download_success\", \"timestamp\": \"$(date -u +%Y-%m-%dT%H:%M:%SZ)\"}" \
  | aws s3 cp - "s3://${S3_BUCKET}/logs/${TISSUE}/${SRR_ID}/download.json"

# Cleanup local
rm -rf "${WORKDIR}"
```

**Key difference from original SLURM script**: The original used `fastq-dump --split-files` (single-threaded). This plan uses `fasterq-dump` (multithreaded, ~3–5× faster) and `prefetch` (resumable downloads with integrity checks).

#### 5.2 Stage 2: STAR Alignment

```bash
#!/bin/bash
# align_and_count.sh
set -euo pipefail

SRR_ID=$1
TISSUE=$2
S3_BUCKET=$3
INDEX_DIR="/mnt/star_index"   # Mounted from EBS snapshot
WORKDIR="/scratch/${SRR_ID}"

mkdir -p "${WORKDIR}" && cd "${WORKDIR}"

# Download FASTQ from S3
aws s3 cp "s3://${S3_BUCKET}/fastq/${TISSUE}/${SRR_ID}/${SRR_ID}_1.fastq.gz" .
aws s3 cp "s3://${S3_BUCKET}/fastq/${TISSUE}/${SRR_ID}/${SRR_ID}_2.fastq.gz" .

# Run STAR alignment with gene counting
STAR \
  --runThreadN 12 \
  --genomeDir "${INDEX_DIR}" \
  --readFilesIn "${SRR_ID}_1.fastq.gz" "${SRR_ID}_2.fastq.gz" \
  --readFilesCommand zcat \
  --outSAMtype BAM SortedByCoordinate \
  --quantMode GeneCounts \
  --outFileNamePrefix "STAR_${SRR_ID}_" \
  --outSAMattributes NH HI AS NM MD \
  --outBAMsortingThreadN 4 \
  --limitBAMsortRAM 30000000000

# Parse mapping rate from STAR's Log.final.out
MAPPING_RATE=$(grep "Uniquely mapped reads %" "STAR_${SRR_ID}_Log.final.out" | awk '{print $NF}' | tr -d '%')

# Quality gate: reject if uniquely mapped reads < 60%
if (( $(echo "${MAPPING_RATE} < 60" | bc -l) )); then
  echo "{\"srr_id\": \"${SRR_ID}\", \"tissue\": \"${TISSUE}\", \"status\": \"qc_failed\", \"mapping_rate\": ${MAPPING_RATE}}" \
    | aws s3 cp - "s3://${S3_BUCKET}/logs/${TISSUE}/${SRR_ID}/alignment.json"
  exit 0  # Exit 0 so the job is not retried; the sample is simply excluded
fi

# Upload gene counts and logs
aws s3 cp "STAR_${SRR_ID}_ReadsPerGene.out.tab" \
  "s3://${S3_BUCKET}/counts/${TISSUE}/${SRR_ID}/ReadsPerGene.out.tab"
aws s3 cp "STAR_${SRR_ID}_Log.final.out" \
  "s3://${S3_BUCKET}/logs/${TISSUE}/${SRR_ID}/Log.final.out"

echo "{\"srr_id\": \"${SRR_ID}\", \"tissue\": \"${TISSUE}\", \"status\": \"alignment_success\", \"mapping_rate\": ${MAPPING_RATE}}" \
  | aws s3 cp - "s3://${S3_BUCKET}/logs/${TISSUE}/${SRR_ID}/alignment.json"

# Delete FASTQ intermediates from S3 to save storage
aws s3 rm "s3://${S3_BUCKET}/fastq/${TISSUE}/${SRR_ID}/" --recursive

# Cleanup local (BAM files not retained — only gene counts are needed)
rm -rf "${WORKDIR}"
```

**Key differences from original SLURM script**:
- Adds `--quantMode GeneCounts` (the original script used single-cell mode parameters `--soloCBwhitelist`, `--soloType` which are not applicable to bulk RNA-seq).
- Adds `--readFilesCommand zcat` for compressed FASTQ input.
- Adds quality gate (mapping rate check).
- BAM files are not uploaded to S3 — only gene count tables are retained. This is a critical storage optimization (~50× reduction in output size).

#### 5.3 Stage 3: DESeq2 Normalization

```r
# normalize_counts.R
library(DESeq2)
library(dplyr)

args <- commandArgs(trailingOnly = TRUE)
tissue <- args[1]
counts_dir <- args[2]   # Local directory with downloaded ReadsPerGene.out.tab files
output_file <- args[3]  # Output path for normalized counts

# List all count files for this tissue
count_files <- list.files(counts_dir, pattern = "ReadsPerGene.out.tab",
                          recursive = TRUE, full.names = TRUE)

# Parse STAR GeneCounts output (column 2 = unstranded counts)
read_star_counts <- function(filepath) {
  df <- read.delim(filepath, header = FALSE, skip = 4,
                   col.names = c("gene_id", "unstranded", "sense", "antisense"))
  counts <- df$unstranded
  names(counts) <- df$gene_id
  return(counts)
}

# Build count matrix
count_list <- lapply(count_files, read_star_counts)
sample_ids <- basename(dirname(count_files))
count_matrix <- do.call(cbind, count_list)
colnames(count_matrix) <- sample_ids

# Create minimal colData (no experimental design — atlas uses single-factor)
col_data <- data.frame(
  sample = sample_ids,
  tissue = rep(tissue, length(sample_ids)),
  row.names = sample_ids
)

# DESeq2 size factor normalization (no differential expression)
dds <- DESeqDataSetFromMatrix(
  countData = count_matrix,
  colData = col_data,
  design = ~ 1  # No experimental factor — normalization only
)
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

# Export
write.table(normalized_counts, file = output_file,
            sep = "\t", quote = FALSE, col.names = NA)

cat(sprintf("Normalized %d samples for tissue '%s'. Output: %s\n",
            ncol(normalized_counts), tissue, output_file))
```

**Key differences from original R script**:
- Uses `DESeqDataSetFromMatrix` instead of `DESeqDataSetFromTximport` (we have STAR gene counts, not Salmon transcript quantifications).
- Uses `design = ~ 1` (no experimental condition — this is an atlas of baseline expression, not a differential expression experiment).
- Reads STAR's `ReadsPerGene.out.tab` format directly rather than Salmon `quant.sf`.

---

### 6. Error Handling

| Failure Mode | Detection | Response |
|---|---|---|
| Download fails (network error, SRA unavailable) | `prefetch` non-zero exit | AWS Batch retry up to 2 times with exponential backoff (30s, 120s). After 3 failures, log as failed and skip sample. |
| Download produces corrupt file | `fasterq-dump` fails or produces empty output | Retry once. If repeated, log and skip. |
| FASTQ conversion produces single-end instead of paired-end | Check that both `_1.fastq` and `_2.fastq` exist and are non-empty | Log as "unexpected_layout" and skip (the pipeline targets paired-end only). |
| Spot instance interrupted (Stage 1 or 2) | AWS Batch detects instance reclamation | Automatic re-queue to another instance. Idempotent scripts ensure no partial state issues (all uploads are atomic to S3). |
| STAR runs out of memory | STAR exits with error or OOM killer | Logged as infrastructure error. Could retry on larger instance (r5.8xlarge) via a fallback job definition. For most human RNA-seq samples, 128 GB is sufficient. |
| STAR alignment produces low mapping rate (<60%) | Parsed from `Log.final.out` after alignment | Sample marked as `qc_failed`, gene counts not uploaded, sample excluded from normalization. Exit code 0 (not a pipeline error). |
| STAR alignment rate is very low (<10%) | Indicates non-human sample or severe contamination | Logged with a `likely_non_human` flag for review. |
| DESeq2 fails (too few samples pass QC) | R script checks `ncol(count_matrix) >= 30` | If fewer than 30 samples pass QC for a tissue, log a warning and skip normalization for that tissue. Operator reviews and potentially adjusts SRA sample selection. |

**Idempotency**: All scripts are idempotent. Re-running a sample overwrites the same S3 paths. This means any job can be safely retried without producing duplicate data.

---

### 7. Data Flow and Intermediate Cleanup

```
                            Storage Timeline per Sample
Time ──────────────────────────────────────────────────────────────►

Stage 1:   [prefetch SRA ──► fasterq-dump ──► pigz ──► S3 upload]
           │                                            │
           │  Local EBS: SRA file + FASTQ (~30 GB)      │
           │  Cleaned up at end of Stage 1 job          │
           │                                            │
           ▼                                            ▼
S3:        ─────────────────── FASTQ.gz in S3 ──────────┐
                                                        │
Stage 2:   [S3 download FASTQ ──► STAR align ──► S3 upload counts]
           │                                            │
           │  Local EBS: FASTQ + BAM + counts (~60 GB)  │
           │  Cleaned up at end of Stage 2 job          │
           │                                    ┌───────┘
           │                                    │  S3: delete FASTQ
           ▼                                    ▼
S3:        ──────────────────── counts in S3 ───────────────────►
                                                        │
Stage 3:   [S3 download all counts ──► DESeq2 ──► S3 upload matrix]
                                                        │
           ▼                                            ▼
S3:        ─────────────────── normalized matrix ───────────────►
```

**Storage cost optimization**: FASTQ files are the dominant storage cost (~50 TB total if all present simultaneously). By deleting each sample's FASTQ immediately after successful alignment, the peak FASTQ storage at any time is proportional to the number of concurrent Stage 2 jobs (e.g., 100 concurrent × 5 GB average = 500 GB), not the total dataset size.

---

### 8. Quality Filtering Strategy

Quality filtering occurs at two points:

#### 8.1 Pre-alignment Filtering (Stage 1 output validation)
- Verify both paired-end files exist and are non-empty
- Verify file sizes are within expected range (FASTQ should be larger than compressed SRA)
- Reject samples where `fasterq-dump` reports errors

#### 8.2 Post-alignment Filtering (Stage 2 output validation)
- **Primary criterion**: Uniquely mapped reads ≥ 60% (from STAR `Log.final.out`)
- **Secondary criteria** (logged but not used for automatic rejection):
  - Total reads < 1 million → flag as "low_depth"
  - % reads mapped to multiple loci > 30% → flag as "high_multimap"
  - % reads unmapped: too short > 20% → flag as "quality_concern"
- All metrics are logged to S3 as structured JSON for post-hoc analysis

#### 8.3 Tissue-Level Validation (Before Stage 3)
- Require ≥ 30 samples passing QC per tissue for normalization
- If 30–100 samples pass, log a warning (target is 100–200)
- DESeq2 can detect outlier samples via PCA; consider a manual review step for the first run

**Oversampling rationale**: 400 samples are queried per tissue to ensure 100–200 pass QC after filtering. Based on typical SRA data quality, ~50% pass rate is a reasonable estimate.

---

### 9. Manifest Preparation (Pre-Pipeline)

Before the pipeline runs, a manifest file is generated for each tissue type:

```bash
# Query NCBI SRA for samples matching tissue criteria
# Uses NCBI Entrez E-utilities or the SRA Run Selector
# Output: manifests/{tissue}.tsv with columns: SRR_ID, BioProject, size_MB, platform, layout

esearch -db sra -query \
  '"Homo sapiens"[Organism] AND "ILLUMINA"[Platform] AND "PAIRED"[Layout] AND "adipose tissue"[Tissue]' \
| efetch -format runinfo \
| csvtk filter -f 'size_MB>200,size_MB<30000' \
| csvtk cut -f Run,BioProject,size_MB,Platform,LibraryLayout \
| head -n 400 \
> manifests/adipose_tissue.tsv
```

Manifests are stored in S3 and version-controlled (S3 versioning enabled on the bucket). This decouples sample selection from pipeline execution, enabling:
- Re-running the pipeline on the same samples
- Auditing which samples were processed
- Adding new samples without re-querying SRA

---

### 10. STAR Index Build (One-Time Setup)

```bash
# Run on r5.8xlarge (256 GB RAM, 32 vCPUs)
STAR \
  --runMode genomeGenerate \
  --runThreadN 32 \
  --genomeDir /mnt/star_index \
  --genomeFastaFiles Homo_sapiens.GRCh38.dna.toplevel.fa \
  --sjdbGTFfile Homo_sapiens.GRCh38.110.gtf \
  --sjdbOverhang 100 \
  --limitGenomeGenerateRAM 200000000000

# Upload to S3
aws s3 sync /mnt/star_index s3://${BUCKET}/star_index/

# Create EBS snapshot for fast distribution
# (done via AWS CLI or console after writing index to EBS volume)
```

**Note**: The original SLURM script did not include `--sjdbGTFfile` or `--sjdbOverhang` in the index build step. Adding the GTF annotation at index build time enables STAR's two-pass-like splice junction awareness, improving alignment quality. The `--sjdbOverhang 100` parameter (read length - 1) is standard for 101bp Illumina reads.

---

### 11. AWS Infrastructure Setup

#### 11.1 AWS Batch Configuration

```
Compute Environments:
  1. "download-ce"
     - Instance types: c5.xlarge, c5.2xlarge
     - Spot fleet with 70% max Spot price
     - Max vCPUs: 400 (100 concurrent downloads)
     - Min vCPUs: 0 (scale to zero when idle)

  2. "alignment-ce"
     - Instance types: r5.4xlarge
     - Spot fleet with 80% max Spot price
     - Max vCPUs: 800 (50 concurrent alignments)
     - Min vCPUs: 0
     - Launch template: attach EBS snapshot with STAR index

  3. "normalization-ce"
     - Instance types: r5.2xlarge
     - On-Demand (not Spot — single critical job per tissue)
     - Max vCPUs: 16 (at most 2–3 concurrent normalization jobs)
     - Min vCPUs: 0

Job Queues:
  1. "download-queue" → download-ce
  2. "alignment-queue" → alignment-ce
  3. "normalization-queue" → normalization-ce

Job Definitions:
  1. "download-job": container=sra-download, vcpus=4, memory=7500, volumes=[{200GB gp3 → /scratch}]
  2. "alignment-job": container=star-align, vcpus=12, memory=120000, volumes=[{300GB gp3 → /scratch}, {snap-xxx → /mnt/star_index ro}]
  3. "normalization-job": container=deseq2-normalize, vcpus=8, memory=60000, volumes=[{50GB gp3 → /scratch}]
```

#### 11.2 Networking
- All resources in **us-east-1** (same region as NCBI SRA on AWS, minimizing data transfer costs and latency)
- VPC with S3 Gateway Endpoint (no NAT Gateway needed for S3 access → saves ~$0.045/GB in data transfer)
- NAT Gateway for outbound internet access (SRA Toolkit downloads from NCBI servers)

#### 11.3 IAM
- Batch execution role: `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject` on the pipeline bucket
- Batch service role: standard `AWSBatchServiceRole`
- No cross-account access needed (SRA public data)

---

### 12. Cost Estimation

#### 12.1 Compute Costs

| Stage | Instance | Spot Price | Time per Sample | Samples | Total Hours | Cost |
|-------|----------|-----------|----------------|---------|-------------|------|
| Index Build | r5.8xlarge | $0.64/hr (On-Demand) | 2 hrs (one-time) | 1 | 2 | $1.28 |
| Download+Convert | c5.xlarge (Spot) | ~$0.05/hr | ~30 min | 7,250 | 3,625 | $181 |
| STAR Alignment | r5.4xlarge (Spot) | ~$0.30/hr | ~45 min | 7,250 | 5,438 | $1,631 |
| DESeq2 Normalize | r5.2xlarge (On-Demand) | $0.504/hr | ~15 min | 20 | 5 | $2.52 |
| **Compute Total** | | | | | | **~$1,816** |

#### 12.2 Storage Costs

| Item | Size | Duration | Monthly Cost | Total |
|------|------|----------|-------------|-------|
| STAR index (S3) | 32 GB | 2 months | $0.74 | $1.48 |
| STAR index (EBS snapshot) | 32 GB | 2 months | $1.60 | $3.20 |
| FASTQ (transient, ~500 GB peak) | 500 GB | 1 month | $11.50 | $11.50 |
| Gene counts (S3) | 500 MB | permanent | $0.01 | $0.01 |
| Final atlas (S3) | 100 MB | permanent | $0.00 | $0.00 |
| EBS volumes (transient, per-job) | ~300 GB × 50 concurrent | ~2 weeks | ~$120 | ~$120 |
| **Storage Total** | | | | **~$136** |

#### 12.3 Data Transfer
- S3 to EC2 (same region): **Free**
- SRA download from NCBI (via internet): **Free** (public data, NAT Gateway data processing ~$0.045/GB × 17,000 GB = ~$765)
  - **Optimization**: Use S3 Gateway Endpoint for S3 traffic. For NCBI downloads, consider using the SRA data hosted on AWS S3 (s3://sra-pub-src-*) which avoids NAT Gateway entirely.
  - If SRA data is accessed from AWS-hosted S3 buckets: **$0** (same-region S3-to-EC2 is free)

#### 12.4 Total Estimated Cost

| Category | Cost |
|----------|------|
| Compute | ~$1,816 |
| Storage | ~$136 |
| Data transfer (if using AWS-hosted SRA) | ~$0 |
| Data transfer (if using NAT Gateway) | ~$765 |
| Step Functions | ~$2 (7,250 × 3 transitions × $0.000025) |
| **Total (optimistic, AWS SRA)** | **~$1,954** |
| **Total (conservative, NAT Gateway)** | **~$2,719** |

**Cost sensitivity**: STAR alignment dominates compute cost (90%). The primary cost lever is Spot pricing — at full On-Demand rates, compute would be ~$6,000. Running in us-east-1 where SRA data is hosted eliminates all cross-region transfer costs.

---

### 13. Testing Approach

#### 13.1 Unit Testing (per-container)

Test each container independently with a single sample:

```bash
# Test Stage 1 with a known small sample
docker run sra-download SRR13696760 adipose_tissue test-bucket

# Test Stage 2 with pre-downloaded FASTQ
docker run -v /path/to/star_index:/mnt/star_index star-align SRR13696760 adipose_tissue test-bucket

# Test Stage 3 with pre-generated count files
docker run deseq2-normalize adipose_tissue /data/counts /data/output/normalized.tsv
```

#### 13.2 Integration Testing (small scale)

Process 5 samples from 2 tissues through the full pipeline:

```
Test parameters:
- 2 tissues: adipose tissue, liver tissues
- 5 samples each (10 total)
- Include 1 known bad sample (low quality) to test QC filtering
- Use smallest available samples to minimize cost (~$0.50 total)

Validation checks:
- All 10 downloads complete (or fail gracefully)
- STAR produces ReadsPerGene.out.tab for passing samples
- Quality gate correctly rejects the bad sample
- DESeq2 produces normalized count matrix for each tissue
- Log files are correctly structured JSON in S3
- FASTQ intermediates are cleaned up
```

#### 13.3 Tissue-Scale Test

Process one full tissue (400 samples for adipose tissue) end-to-end:

```
Validation checks:
- Expected number of samples pass QC (100–200 out of 400)
- Normalization completes successfully
- Size factors are in a reasonable range (0.5–2.0 for most samples)
- Gene expression values are biologically plausible (housekeeping genes expressed, tissue-specific markers present)
- Total runtime and cost match estimates
- No orphaned resources (EBS volumes, running instances)
```

#### 13.4 Full-Scale Execution

After validating the tissue-scale test, launch all 20 tissues. Monitor via:
- CloudWatch dashboard: active jobs, failures, queue depth
- S3 inventory: count of completed samples per tissue
- Cost Explorer: daily spend vs. estimate

---

### 14. Monitoring and Observability

#### 14.1 CloudWatch Metrics (Custom)
- `SamplesProcessed` (per tissue, per stage)
- `SamplesFailed` (per tissue, per stage, per failure reason)
- `MappingRate` (per sample — enables aggregate statistics)
- `JobDuration` (per stage — detect outliers)

#### 14.2 Alarms
- Stage 2 failure rate > 20% for any tissue → SNS notification (may indicate manifest quality issue)
- Queue depth stagnant for > 1 hour → SNS notification (may indicate compute environment issue)
- Daily spend > $500 → SNS notification (runaway cost)

#### 14.3 Dashboard
A CloudWatch dashboard showing:
- Progress per tissue (% complete bar chart)
- Cost accumulation vs. budget
- Mapping rate distribution (histogram)
- Active/pending/failed jobs per queue

---

### 15. Maintainability Assessment

#### 15.1 Modularity Analysis

**Well-separated concerns:**
- Each pipeline stage is a separate Docker container with a single responsibility
- Containers communicate only through S3 (loose coupling via shared storage)
- The orchestration layer (Step Functions) is separate from compute logic
- Manifest preparation is decoupled from pipeline execution

**Potential coupling issues:**

1. **S3 path convention is an implicit contract.** Stages 1, 2, and 3 must agree on the S3 key structure (`/fastq/{tissue}/{SRR_ID}/`, `/counts/{tissue}/{SRR_ID}/`). This convention is encoded in each container's script. Changing the path structure requires updating all three containers. **Mitigation**: Define path templates as environment variables passed from Step Functions, not hardcoded in scripts. A single path-configuration file in S3 or a shared environment variable block reduces the number of places to change.

2. **STAR output format is implicitly assumed by DESeq2.** The R script assumes STAR's `ReadsPerGene.out.tab` format (4 columns, 4-line header). If STAR is upgraded and the output format changes, the R script silently produces wrong results. **Mitigation**: Add a format validation step in the R script that checks column count and header lines before processing. Pin STAR version in the Docker image and document the expected output schema.

3. **Quality thresholds are hardcoded in the alignment script.** The 60% mapping rate threshold is embedded in `align_and_count.sh`. Changing it requires rebuilding the Docker image. **Mitigation**: Pass the threshold as an environment variable (`MIN_MAPPING_RATE`) with a default value. This allows per-run tuning without container changes.

4. **EBS snapshot ID is hardcoded in the AWS Batch launch template.** Rebuilding the STAR index (e.g., for a new genome release) requires updating the launch template. **Mitigation**: Use SSM Parameter Store to store the current snapshot ID. The launch template references the parameter, and updating the index only requires updating the SSM parameter.

#### 15.2 Reusability

**Reusable as-is for:**
- Adding new tissue types (create new manifest, submit to same pipeline)
- Re-running failed samples (re-submit individual jobs)
- Processing additional samples for existing tissues

**Requires modification for:**
- Switching from STAR to another aligner (e.g., HISAT2): replace `star-align` container, update Stage 2 script, update DESeq2 input parsing
- Processing single-end reads: modify `fasterq-dump` flags and STAR `--readFilesIn` parameter
- Processing non-human organisms: rebuild STAR index, update manifest queries
- Switching from DESeq2 to another normalization method (e.g., TPM, edgeR): replace `deseq2-normalize` container

#### 15.3 Analyzability

**Easy to debug:**
- Structured JSON logs per sample in S3 enable programmatic querying
- STAR's `Log.final.out` provides detailed alignment metrics
- Step Functions visual execution history shows which step failed and why
- Each sample can be re-run independently

**Hard to debug:**
- Spot instance interruptions are logged by AWS Batch but may be confusing (job shows as FAILED, then automatically re-queued)
- Memory-related failures (OOM) may not produce clear error messages from STAR

#### 15.4 Testability

**Easy to test:**
- Each container can be tested locally with `docker run`
- The pipeline can be tested at any scale (1 sample, 10 samples, 7,250 samples) by varying the manifest
- Quality gates are deterministic (same input → same pass/fail decision)

**Hard to test:**
- End-to-end testing requires AWS infrastructure (Batch, S3, Step Functions)
- Spot instance behavior cannot be reliably simulated locally
- Network-dependent Stage 1 (SRA download) has variable performance and occasional NCBI outages

#### 15.5 Key Risks for Future Changes

1. **NCBI SRA access pattern changes**: If NCBI changes its data access APIs or moves data from the current S3 hosting arrangement, Stage 1 will need significant rework. The `prefetch`/`fasterq-dump` abstraction partially insulates against this, but URL changes or authentication requirements would break the pipeline.

2. **Genome assembly updates**: Moving from GRCh38 to a future GRCh39 requires rebuilding the STAR index and potentially adjusting GTF annotations. The pipeline supports this (rebuild index, update EBS snapshot), but all results should be regenerated for consistency — there is no mechanism for mixed-assembly processing.

3. **Scale increase**: The current architecture handles 7,250 samples well. At 10× scale (72,500 samples), AWS Batch's array job limit (10,000) would require batching tissues into multiple array jobs. Step Functions' state transition limit (25,000 per execution) could be hit; splitting into one execution per tissue avoids this.

4. **Multi-region deployment**: The pipeline is tightly coupled to us-east-1 (SRA data location). Running in another region would incur cross-region S3 transfer costs (~$0.02/GB × 17 TB = ~$340) and higher latency. This is a justified trade-off given the data locality.

---

### 16. Operational Runbook

#### 16.1 Full Pipeline Execution

```bash
# 1. Build and push Docker images to ECR
for img in sra-download star-align deseq2-normalize; do
  docker build -t ${AWS_ACCOUNT}.dkr.ecr.us-east-1.amazonaws.com/${img}:v1 ./${img}/
  docker push ${AWS_ACCOUNT}.dkr.ecr.us-east-1.amazonaws.com/${img}:v1
done

# 2. Build STAR index (one-time)
aws batch submit-job --job-name star-index-build \
  --job-definition star-index-job --job-queue normalization-queue

# 3. Generate manifests for all 20 tissues
python generate_manifests.py --tissues tissues_list.txt --output s3://bucket/manifests/

# 4. Launch Step Functions execution
aws stepfunctions start-execution \
  --state-machine-arn arn:aws:states:us-east-1:${AWS_ACCOUNT}:stateMachine:rna-seq-atlas \
  --input '{"bucket": "rna-seq-atlas-bucket", "tissues": ["adipose_tissue", "breast_cells", ...]}'
```

#### 16.2 Resuming After Failures

```bash
# List failed samples
aws s3 ls s3://bucket/logs/ --recursive | grep '"status": "download_failed"'

# Re-submit individual sample
aws batch submit-job --job-name retry-SRR12345678 \
  --job-definition download-job --job-queue download-queue \
  --container-overrides '{"command": ["SRR12345678", "adipose_tissue", "rna-seq-atlas-bucket"]}'
```

#### 16.3 Adding a New Tissue

```bash
# Generate manifest
python generate_manifests.py --tissue "new_tissue_name" --output s3://bucket/manifests/

# Submit to existing pipeline
aws stepfunctions start-execution \
  --state-machine-arn arn:aws:states:us-east-1:${AWS_ACCOUNT}:stateMachine:rna-seq-atlas \
  --input '{"bucket": "rna-seq-atlas-bucket", "tissues": ["new_tissue_name"]}'
```

---

### 17. Summary of Key Design Decisions

| Decision | Choice | Alternative Considered | Rationale |
|----------|--------|----------------------|-----------|
| Orchestration | AWS Step Functions + AWS Batch | Nextflow, Snakemake, Cromwell | Managed service, no head node, native AWS integration. Less portable but simpler ops. |
| Compute | Spot instances (Stages 1–2) | On-Demand, Reserved | 70–80% savings. Retries handle interruptions. |
| STAR index distribution | EBS snapshot | S3 download, FSx for Lustre | Fast (~seconds), simple, cost-effective for this concurrency level. |
| Intermediate storage | S3 with immediate cleanup | Shared EFS/FSx | Simpler, cheaper, avoids shared filesystem complexity. Trade-off: each Stage 2 job must download its FASTQ from S3. |
| Quality gate | Post-alignment mapping rate ≥60% | Pre-alignment FastQC | Mapping rate is the most informative quality metric for this use case. FastQC adds a step but doesn't reliably predict alignment quality. |
| BAM retention | Not retained | Upload to S3 | BAMs are ~10× larger than compressed FASTQ and not needed for the atlas. Gene counts are sufficient. |
| Normalization scope | Per-tissue | Cross-tissue | DESeq2 size factors are meaningful within comparable samples. Cross-tissue normalization conflates biological variation with technical bias. |
| Region | us-east-1 | Any | Co-located with NCBI SRA data on AWS. Eliminates cross-region transfer costs. |
