# Implementation Plan

## AWS-Based RNA-seq Pipeline for a Human Transcriptomics Atlas

### 1. Architecture Overview

The pipeline migrates a SLURM-based HPC workflow to AWS, processing ~7,250 RNA-seq samples across 20 human tissue types through three stages: SRA download/conversion, STAR alignment, and DESeq2 normalization. The architecture uses **AWS Batch** for compute orchestration, **Amazon S3** for storage, **AWS Step Functions** for workflow coordination, and **Amazon ECR** for container images.

```
┌─────────────────────────────────────────────────────────────────────┐
│                        AWS Step Functions                           │
│         (per-tissue state machine, parallel sample fan-out)         │
└──────────┬──────────────────┬───────────────────┬───────────────────┘
           │                  │                   │
    ┌──────▼──────┐   ┌──────▼──────┐    ┌───────▼──────┐
    │  Stage 1    │   │  Stage 2    │    │  Stage 3     │
    │  SRA        │──▶│  STAR       │──▶ │  DESeq2      │
    │  Download   │   │  Alignment  │    │  Normalize   │
    │  + FASTQ    │   │  + Counts   │    │  (per tissue)│
    │  (Batch)    │   │  (Batch)    │    │  (Batch)     │
    └─────────────┘   └─────────────┘    └──────────────┘
           │                  │                   │
           ▼                  ▼                   ▼
    ┌─────────────────────────────────────────────────────┐
    │                    Amazon S3                         │
    │  s3://atlas-pipeline/{fastq,counts,normalized}/     │
    └─────────────────────────────────────────────────────┘
```

All compute runs in **us-east-1** to minimize data transfer costs (SRA data is hosted there).

---

### 2. Infrastructure Setup

#### 2.1 S3 Bucket Layout

```
s3://transcriptomics-atlas-pipeline/
├── reference/
│   ├── Homo_sapiens.GRCh38.dna.toplevel.fa
│   ├── Homo_sapiens.GRCh38.110.gtf
│   └── star-index/                        # ~30 GB prebuilt STAR index
├── manifests/
│   └── {tissue_name}.tsv                  # SRA accession lists per tissue
├── fastq/
│   └── {SRR_ID}/
│       ├── {SRR_ID}_1.fastq.gz
│       └── {SRR_ID}_2.fastq.gz
├── counts/
│   └── {SRR_ID}/
│       ├── ReadsPerGene.out.tab
│       └── Log.final.out
├── normalized/
│   └── {tissue_name}_normalized_counts.tsv
├── logs/
│   └── {SRR_ID}/
│       ├── download.log
│       ├── alignment.log
│       └── qc_metrics.json
└── qc/
    └── {tissue_name}_sample_status.tsv
```

#### 2.2 Docker Container Images (ECR)

Three container images, one per stage:

| Image | Base | Key packages | Size (approx.) |
|---|---|---|---|
| `atlas-sra` | Ubuntu 22.04 | SRA Toolkit 3.0.x, pigz, awscli | ~1.5 GB |
| `atlas-star` | Ubuntu 22.04 | STAR 2.7.11b, samtools, awscli | ~1 GB |
| `atlas-deseq2` | rocker/r-ver:4.3 | DESeq2, readr, dplyr, awscli | ~2 GB |

#### 2.3 AWS Batch Compute Environments

| Environment | Instance types | vCPUs | Memory | Use |
|---|---|---|---|---|
| `sra-download` | c6i.2xlarge (Spot) | 8 | 16 GB | Download + FASTQ conversion |
| `star-alignment` | r6i.4xlarge (Spot) | 16 | 128 GB | STAR alignment (genome index ~32 GB in RAM) |
| `deseq2-norm` | r6i.xlarge (On-Demand) | 4 | 32 GB | DESeq2 normalization (1 job per tissue) |

**Spot instance strategy**: Use Spot for stages 1–2 (stateless, retryable). Use On-Demand for DESeq2 (only 20 jobs, fast, critical final stage).

#### 2.4 AWS Batch Job Definitions

Three job definitions corresponding to the three stages:

- **sra-download-job**: 8 vCPUs, 14 GB memory, 500 GB EBS scratch (`/scratch`), retry count 3
- **star-alignment-job**: 16 vCPUs, 120 GB memory, 200 GB EBS scratch, retry count 2
- **deseq2-normalization-job**: 4 vCPUs, 28 GB memory, 100 GB EBS scratch, retry count 1

---

### 3. Pipeline Stages — Detailed Design

#### 3.1 Stage 0: Preparation (One-time)

**Sample selection and manifest generation:**

1. Query the NCBI SRA database using Entrez Direct (`esearch`/`efetch`) or the SRA Run Selector for each of the 20 tissues:
   - Organism: Homo sapiens (taxid 9606)
   - Platform: Illumina
   - Library layout: paired-end
   - Library strategy: RNA-Seq
   - Tissue/source keywords from `tissues_list.txt`
   - File size: 200 MB – 30 GB
2. Select up to 400 accessions per tissue (to account for ~50% attrition from QC filtering, targeting 100–200 passing samples per tissue).
3. Write per-tissue manifest TSVs to `s3://transcriptomics-atlas-pipeline/manifests/`.

**STAR genome index generation:**

Run a one-time AWS Batch job on an r6i.4xlarge instance:

```bash
STAR --runThreadN 16 \
     --runMode genomeGenerate \
     --genomeDir /scratch/star-index \
     --genomeFastaFiles /scratch/Homo_sapiens.GRCh38.dna.toplevel.fa \
     --sjdbGTFfile /scratch/Homo_sapiens.GRCh38.110.gtf \
     --sjdbOverhang 100 \
     --limitGenomeGenerateRAM 120000000000
```

- The original HPC script allocates 168 GB for index generation. With 128 GB on r6i.4xlarge this is sufficient (actual peak usage for GRCh38 with GTF annotations is ~100 GB during generation; the resulting index is ~30 GB).
- Upload the finished index to `s3://transcriptomics-atlas-pipeline/reference/star-index/`.
- Index generation takes ~45–60 minutes.

#### 3.2 Stage 1: SRA Download and FASTQ Conversion

**Per-sample job logic** (containerized script):

```bash
#!/bin/bash
set -euo pipefail
SRR_ID=$1

# 1. Download SRA file using prefetch (uses NCBI's cloud-hosted data in us-east-1)
prefetch --max-size 35G -O /scratch/sra "$SRR_ID"

# 2. Convert SRA to paired-end FASTQ
fasterq-dump --split-files --threads 6 --temp /scratch/tmp \
    -O /scratch/fastq /scratch/sra/"$SRR_ID"/"$SRR_ID".sra

# 3. Compress FASTQ files
pigz -p 6 /scratch/fastq/"${SRR_ID}"_1.fastq
pigz -p 6 /scratch/fastq/"${SRR_ID}"_2.fastq

# 4. Upload to S3
aws s3 cp /scratch/fastq/"${SRR_ID}"_1.fastq.gz \
    s3://transcriptomics-atlas-pipeline/fastq/"$SRR_ID"/
aws s3 cp /scratch/fastq/"${SRR_ID}"_2.fastq.gz \
    s3://transcriptomics-atlas-pipeline/fastq/"$SRR_ID"/

# 5. Record status
echo '{"stage":"download","status":"success","srr_id":"'"$SRR_ID"'"}' | \
    aws s3 cp - s3://transcriptomics-atlas-pipeline/logs/"$SRR_ID"/download.log

# 6. Cleanup local scratch
rm -rf /scratch/sra/"$SRR_ID" /scratch/fastq/"${SRR_ID}"* /scratch/tmp/*
```

**Key design decisions:**
- `fasterq-dump` is used instead of `fastq-dump` (the original scripts use the older tool) — it is multi-threaded and 5–10× faster.
- `--split-files` produces the two paired-end FASTQ files required by STAR.
- Compressed FASTQs are uploaded to S3 immediately; local scratch is cleaned.
- The `prefetch` + `fasterq-dump` two-step approach is more reliable than direct streaming for large files.

**Storage requirements per sample:**
- SRA file: up to 30 GB
- Uncompressed FASTQ: up to 90 GB (3× SRA size)
- Compressed FASTQ: ~30 GB
- Peak scratch: ~120 GB → 500 GB EBS provides margin

**Parallelism:** Up to 100 concurrent download jobs. AWS Batch managed compute environment auto-scales up to 100 instances. NCBI has rate limits; 100 concurrent `prefetch` calls are generally tolerated.

#### 3.3 Stage 2: STAR Alignment

**Per-sample job logic:**

```bash
#!/bin/bash
set -euo pipefail
SRR_ID=$1
INDEX_S3="s3://transcriptomics-atlas-pipeline/reference/star-index"

# 1. Download STAR index to shared memory (tmpfs) for faster loading
mkdir -p /dev/shm/star-index
aws s3 cp --recursive "$INDEX_S3"/ /dev/shm/star-index/

# 2. Download FASTQ files
aws s3 cp s3://transcriptomics-atlas-pipeline/fastq/"$SRR_ID"/"${SRR_ID}"_1.fastq.gz /scratch/
aws s3 cp s3://transcriptomics-atlas-pipeline/fastq/"$SRR_ID"/"${SRR_ID}"_2.fastq.gz /scratch/

# 3. Run STAR alignment with gene counting
STAR --runThreadN 14 \
     --genomeDir /dev/shm/star-index \
     --readFilesIn /scratch/"${SRR_ID}"_1.fastq.gz /scratch/"${SRR_ID}"_2.fastq.gz \
     --readFilesCommand zcat \
     --outSAMtype BAM SortedByCoordinate \
     --quantMode GeneCounts \
     --outFileNamePrefix /scratch/STAR_"$SRR_ID"_ \
     --outTmpDir /scratch/star_tmp_"$SRR_ID"

# 4. Extract mapping rate from STAR log
MAPPING_RATE=$(grep "Uniquely mapped reads %" /scratch/STAR_"${SRR_ID}"_Log.final.out | awk '{print $NF}' | tr -d '%')

# 5. Upload gene counts and log
aws s3 cp /scratch/STAR_"${SRR_ID}"_ReadsPerGene.out.tab \
    s3://transcriptomics-atlas-pipeline/counts/"$SRR_ID"/ReadsPerGene.out.tab
aws s3 cp /scratch/STAR_"${SRR_ID}"_Log.final.out \
    s3://transcriptomics-atlas-pipeline/counts/"$SRR_ID"/Log.final.out

# 6. Record QC metrics
echo "{\"srr_id\":\"$SRR_ID\",\"mapping_rate\":$MAPPING_RATE,\"status\":\"success\"}" | \
    aws s3 cp - s3://transcriptomics-atlas-pipeline/logs/"$SRR_ID"/qc_metrics.json

# 7. Cleanup: remove FASTQs from S3 (no longer needed) and local scratch
aws s3 rm --recursive s3://transcriptomics-atlas-pipeline/fastq/"$SRR_ID"/
rm -rf /scratch/STAR_"${SRR_ID}"* /scratch/"${SRR_ID}"* /scratch/star_tmp_"$SRR_ID"
```

**Key design decisions:**

- **Index loading strategy**: The STAR genome index (~30 GB) is downloaded from S3 to `/dev/shm/` (shared memory / tmpfs) on each worker. On an r6i.4xlarge with 128 GB RAM, this leaves ~96 GB for STAR's working memory (STAR needs ~32 GB for the loaded index + working buffers). Loading to shared memory avoids disk I/O bottleneck during the genome loading phase.
  - **Alternative considered — EBS snapshot / AMI baking**: Pre-bake the index into a custom AMI or create an EBS snapshot that gets mounted. This avoids the ~5-minute S3 download per worker but adds AMI management complexity. For a one-time pipeline run, S3 download is simpler. For repeated runs, an AMI with the index pre-loaded would be preferable.
  - **Alternative considered — Amazon FSx for Lustre**: Mount a Lustre filesystem backed by S3 for shared access to the index. Adds cost and setup complexity. Worthwhile only if running >500 concurrent alignment jobs that can share a single filesystem.

- **`--quantMode GeneCounts`**: Produces `ReadsPerGene.out.tab` with per-gene read counts directly, eliminating the need for a separate counting tool (e.g., featureCounts). This matches the task specification.

- **No BAM retention**: The sorted BAM is not uploaded to S3 since only gene counts are needed for the atlas. This saves significant storage costs (BAMs can be 5–20 GB each, totaling 36–145 TB for all samples).

- **FASTQ cleanup**: FASTQs are deleted from S3 after successful alignment to avoid paying for ~17 TB of intermediate storage.

**Resource requirements per sample:**
- STAR genome index in RAM: ~32 GB
- STAR working memory: ~30–40 GB
- Peak RAM: ~70 GB (well within 128 GB)
- Scratch disk: FASTQ (~30 GB) + BAM (~10 GB) + tmp: ~200 GB EBS
- Runtime: 15–60 minutes per sample depending on FASTQ size

**Parallelism:** Up to 50 concurrent alignment jobs. This is the compute-intensive bottleneck of the pipeline. r6i.4xlarge instances cost ~$0.30/hr on Spot.

#### 3.4 Stage 3: DESeq2 Normalization

**Per-tissue job logic** (R script inside container):

```r
library(DESeq2)
library(dplyr)

args <- commandArgs(trailingOnly = TRUE)
tissue_name <- args[1]
counts_dir <- args[2]   # local directory with downloaded count files
output_dir <- args[3]

# 1. Read QC metrics to filter samples
qc_files <- list.files(file.path(counts_dir, "qc"), pattern = "*.json", full.names = TRUE)
qc_data <- do.call(rbind, lapply(qc_files, function(f) {
  jsonlite::fromJSON(f)
}))

# 2. Filter: keep only samples with mapping rate >= 60%
passing_samples <- qc_data %>% filter(mapping_rate >= 60)
cat(sprintf("Tissue: %s | Total samples: %d | Passing QC: %d\n",
            tissue_name, nrow(qc_data), nrow(passing_samples)))

if (nrow(passing_samples) < 50) {
  stop(sprintf("Too few passing samples for %s: %d", tissue_name, nrow(passing_samples)))
}

# 3. Read gene count matrices (column 2 = unstranded counts from ReadsPerGene.out.tab)
count_list <- lapply(passing_samples$srr_id, function(srr) {
  tab <- read.delim(file.path(counts_dir, srr, "ReadsPerGene.out.tab"),
                    header = FALSE, skip = 4)  # skip first 4 summary rows
  counts <- tab$V2
  names(counts) <- tab$V1
  return(counts)
})
count_matrix <- do.call(cbind, count_list)
colnames(count_matrix) <- passing_samples$srr_id

# 4. Create sample metadata (single condition for atlas — no differential expression)
col_data <- data.frame(
  sample = passing_samples$srr_id,
  tissue = tissue_name,
  row.names = passing_samples$srr_id
)

# 5. Run DESeq2 size factor normalization
dds <- DESeqDataSetFromMatrix(countData = count_matrix,
                               colData = col_data,
                               design = ~ 1)  # no contrast, just normalization
dds <- estimateSizeFactors(dds)
normalized_counts <- counts(dds, normalized = TRUE)

# 6. Export
write.table(normalized_counts,
            file = file.path(output_dir, paste0(tissue_name, "_normalized_counts.tsv")),
            sep = "\t", quote = FALSE, col.names = NA)

# 7. Export QC summary
write.table(passing_samples,
            file = file.path(output_dir, paste0(tissue_name, "_sample_status.tsv")),
            sep = "\t", quote = FALSE, row.names = FALSE)
```

**Container wrapper script:**

```bash
#!/bin/bash
set -euo pipefail
TISSUE=$1

# Download all count files for this tissue's samples
mkdir -p /scratch/counts /scratch/qc /scratch/output

# Get sample list from manifest
aws s3 cp s3://transcriptomics-atlas-pipeline/manifests/"$TISSUE".tsv /scratch/manifest.tsv

while read SRR_ID; do
  aws s3 cp s3://transcriptomics-atlas-pipeline/counts/"$SRR_ID"/ReadsPerGene.out.tab \
      /scratch/counts/"$SRR_ID"/ --recursive 2>/dev/null || true
  aws s3 cp s3://transcriptomics-atlas-pipeline/logs/"$SRR_ID"/qc_metrics.json \
      /scratch/qc/"$SRR_ID".json 2>/dev/null || true
done < /scratch/manifest.tsv

# Run DESeq2
Rscript /app/normalize.R "$TISSUE" /scratch/counts /scratch/output

# Upload results
aws s3 cp /scratch/output/ s3://transcriptomics-atlas-pipeline/normalized/ --recursive
```

**Key points:**
- Only 20 jobs total (one per tissue), each taking 5–15 minutes.
- Uses `design = ~ 1` since this is an atlas (no differential expression; normalization only).
- The original R script used tximport with Salmon quantification. This plan adapts it to use STAR's `ReadsPerGene.out.tab` output directly via `DESeqDataSetFromMatrix`.

---

### 4. Pipeline Orchestration

#### 4.1 AWS Step Functions State Machine

The top-level workflow is a Step Functions state machine:

```
StartExecution
│
├── Stage 0: Generate STAR Index (if not exists)
│   └── Single AWS Batch job (r6i.4xlarge)
│
├── Per-Tissue Parallel Map (20 tissues)
│   │
│   ├── Read manifest → list of SRR accessions
│   │
│   ├── Stage 1: Fan-out SRA Downloads (Map state, max 400 per tissue)
│   │   └── Each: AWS Batch job → download + convert + upload FASTQ
│   │   └── Catch: record failure, continue
│   │
│   ├── Stage 2: Fan-out STAR Alignment (Map state, same samples)
│   │   └── Each: AWS Batch job → align + count + upload
│   │   └── Depends on: corresponding Stage 1 job succeeded
│   │   └── Catch: record failure, continue
│   │
│   └── Stage 3: DESeq2 Normalization
│       └── Single AWS Batch job → normalize passing samples
│       └── Depends on: all Stage 2 jobs completed
│
└── Completion: Aggregate QC reports
```

**Concurrency controls:**
- Step Functions Map state `MaxConcurrency`: 100 for Stage 1, 50 for Stage 2
- AWS Batch compute environment `maxvCpus`: limits total cluster size
- This prevents overwhelming NCBI servers or exceeding Spot capacity

**Dependencies:**
- Each Stage 2 job depends on its corresponding Stage 1 job (same SRR_ID)
- Stage 3 depends on all Stage 2 jobs for that tissue completing (success or failure)
- Tissues are processed independently in parallel

#### 4.2 Alternative: Simple Orchestration with a Control Script

For teams preferring less infrastructure, a Python control script on a small EC2 instance (t3.medium) can orchestrate via `boto3`:

```python
import boto3
batch = boto3.client('batch')

for tissue in tissues:
    srr_list = load_manifest(tissue)

    # Submit download jobs
    download_job_ids = {}
    for srr_id in srr_list:
        resp = batch.submit_job(
            jobName=f'download-{srr_id}',
            jobQueue='sra-download-queue',
            jobDefinition='sra-download-job',
            containerOverrides={'command': [srr_id]},
            retryStrategy={'attempts': 3}
        )
        download_job_ids[srr_id] = resp['jobId']

    # Submit alignment jobs with dependency on download
    align_job_ids = {}
    for srr_id in srr_list:
        resp = batch.submit_job(
            jobName=f'align-{srr_id}',
            jobQueue='star-alignment-queue',
            jobDefinition='star-alignment-job',
            containerOverrides={'command': [srr_id]},
            dependsOn=[{'jobId': download_job_ids[srr_id]}],
            retryStrategy={'attempts': 2}
        )
        align_job_ids[srr_id] = resp['jobId']

    # Submit normalization job dependent on all alignments
    batch.submit_job(
        jobName=f'normalize-{tissue}',
        jobQueue='deseq2-queue',
        jobDefinition='deseq2-normalization-job',
        containerOverrides={'command': [tissue]},
        dependsOn=[{'jobId': jid} for jid in align_job_ids.values()]
    )
```

This approach uses AWS Batch's native dependency system (`dependsOn`) and is simpler to debug than Step Functions for a one-time pipeline run.

---

### 5. Error Handling and Resilience

#### 5.1 Download Failures (Stage 1)

| Failure mode | Detection | Response |
|---|---|---|
| NCBI rate limiting / timeout | `prefetch` exit code ≠ 0 | AWS Batch automatic retry (up to 3 attempts with exponential backoff) |
| Corrupted SRA file | `fasterq-dump` fails | Retry once; if persistent, mark sample as failed in log, skip |
| Spot interruption | AWS Batch detects termination | Automatic re-queue to new instance |
| Accession not found | `prefetch` returns "not found" | Log and skip — do not retry |

#### 5.2 Alignment Failures (Stage 2)

| Failure mode | Detection | Response |
|---|---|---|
| STAR out of memory | Exit code 137 (OOM kill) | Log and skip — sample FASTQ may be too large or corrupt |
| Low mapping rate (<60%) | Parse `Log.final.out` after STAR completes | Mark as QC-fail in `qc_metrics.json`; gene counts are still uploaded but flagged |
| Non-human data (false positive in SRA metadata) | Mapping rate <10% | Mark as QC-fail; flag as "likely non-human" |
| Spot interruption | AWS Batch detects termination | Automatic re-queue; STAR is deterministic so re-run is safe |
| Corrupt FASTQ | STAR error on input reading | Log error, mark sample as failed |

**Quality filtering threshold:** Samples with uniquely mapped reads percentage ≥ 60% pass QC. This is applied during the DESeq2 stage when assembling count matrices. The threshold is configurable.

#### 5.3 Normalization Failures (Stage 3)

| Failure mode | Detection | Response |
|---|---|---|
| Too few passing samples (<50) | R script check | Alert via SNS; investigate tissue query criteria |
| DESeq2 error (singular matrix, etc.) | R exit code ≠ 0 | Review count files; remove outliers; retry |

#### 5.4 Monitoring and Alerting

- **CloudWatch Logs**: All container stdout/stderr → CloudWatch log groups
- **CloudWatch Metrics**: Custom metrics for jobs completed, failed, mapping rates
- **SNS Alerts**: Notifications for: >10% failure rate per tissue, Stage 3 failures, pipeline completion
- **DynamoDB tracking table** (optional): Record per-sample status for dashboard visibility

---

### 6. Data Flow and Storage Lifecycle

#### 6.1 Per-Sample Data Flow

```
NCBI SRA (us-east-1)
    │ prefetch
    ▼
Local scratch: SRR.sra (up to 30 GB)
    │ fasterq-dump + pigz
    ▼
Local scratch: SRR_1.fastq.gz + SRR_2.fastq.gz
    │ aws s3 cp
    ▼
S3: fastq/{SRR_ID}/*.fastq.gz  ◄── TEMPORARY (deleted after alignment)
    │ download to alignment worker
    ▼
Local scratch: FASTQ + STAR alignment
    │ STAR --quantMode GeneCounts
    ▼
Local scratch: ReadsPerGene.out.tab + Log.final.out + BAM
    │ upload counts only (BAM discarded)
    ▼
S3: counts/{SRR_ID}/ReadsPerGene.out.tab  ◄── RETAINED
S3: counts/{SRR_ID}/Log.final.out          ◄── RETAINED
S3: logs/{SRR_ID}/qc_metrics.json          ◄── RETAINED
```

#### 6.2 Storage Estimates and Cleanup

| Data | Size per sample | Total (7,250 samples) | Retention |
|---|---|---|---|
| FASTQ (compressed) on S3 | ~2.3 GB avg | ~17 TB peak | Temporary — deleted after alignment |
| Gene count file | ~1 MB | ~7 GB | Permanent |
| STAR log | ~5 KB | ~36 MB | Permanent |
| QC metrics JSON | ~200 B | ~1.5 MB | Permanent |
| Normalized matrices | ~50 MB per tissue | ~1 GB | Permanent |
| STAR genome index | — | 30 GB | Permanent |

**Key insight:** The FASTQ files dominate storage costs. By deleting them after successful alignment (within the Stage 2 job), peak S3 usage is limited by the concurrency of the pipeline rather than the full dataset. With 50 concurrent alignments, peak FASTQ storage ≈ 50 × 2.3 GB ≈ 115 GB on S3 at any time (plus whatever hasn't been aligned yet from the download queue).

**Recommended strategy:** Use a "streaming" approach where Stage 1 and Stage 2 are pipelined per sample. As each download completes, its alignment starts immediately. This keeps the FASTQ "buffer" in S3 small.

#### 6.3 S3 Lifecycle Policies

- `fastq/` prefix: Auto-delete objects older than 7 days (safety net)
- `logs/` prefix: Transition to S3 Glacier after 30 days
- `counts/` prefix: Retain indefinitely (total size ~7 GB — negligible cost)
- `normalized/` prefix: Retain indefinitely

---

### 7. STAR Genome Index Distribution Strategy

The STAR genome index (~30 GB) must be loaded into RAM on every alignment worker. Options considered:

#### Option A: S3 Download per Worker (Recommended)

Each worker downloads the index from S3 at job start:
```bash
aws s3 cp --recursive s3://…/star-index/ /dev/shm/star-index/
```

- **Time**: ~2–3 minutes over network (S3 in same region, ~200 MB/s throughput)
- **Pro**: Simple, no additional infrastructure, index always up to date
- **Con**: Repeated download per worker; ~30 GB × number of unique instances

Since instances process multiple samples sequentially (if job queue depth > instance count), the index download is amortized. AWS Batch reuses instances across jobs by default, but each container starts fresh, so the index must be re-downloaded per job.

**Optimization**: Use an EC2 Launch Template with a user-data script that pre-downloads the index to an instance-store volume at instance boot. AWS Batch jobs then read from the local path. This way the index is downloaded once per instance, not once per job.

```bash
#!/bin/bash
# Launch Template user-data
mkdir -p /mnt/star-index
aws s3 cp --recursive s3://…/star-index/ /mnt/star-index/
```

#### Option B: Custom AMI with Baked Index

Build a custom AMI with the STAR index pre-loaded on an EBS volume or instance store. AWS Batch uses this AMI.

- **Pro**: Zero download time per instance
- **Con**: AMI must be rebuilt if index changes; AMI management overhead; EBS snapshot costs

#### Option C: Amazon FSx for Lustre

Create an FSx for Lustre filesystem linked to the S3 prefix. Mount on all workers.

- **Pro**: Single copy, shared across all workers, lazy-loaded from S3
- **Con**: FSx minimum size is 1.2 TiB ($0.14/GB-month = ~$170/month); adds networking complexity

**Recommendation**: Option A with the Launch Template optimization. For a pipeline processing ~7,250 samples, expect ~100–200 unique EC2 instances over the pipeline's lifetime. The total index download cost is trivial (30 GB × 200 = 6 TB of S3 GET traffic ≈ $0.54).

---

### 8. Quality Filtering Strategy

#### 8.1 Pre-alignment Filtering (Manifest Curation)

Before submitting jobs, filter SRA accessions using metadata:
- Organism: taxid 9606 (Homo sapiens)
- Platform: Illumina
- Library layout: PAIRED
- Library strategy: RNA-Seq
- Compressed file size: 200 MB – 30 GB
- Exclude known problematic BioProjects

This is done once during manifest generation (Stage 0).

#### 8.2 Post-alignment Quality Filtering

After STAR alignment, parse `Log.final.out` for each sample:

| Metric | Threshold | Action if failed |
|---|---|---|
| Uniquely mapped reads % | ≥ 60% | Exclude from normalization |
| % of reads mapped to multiple loci | ≤ 20% | Flag as warning |
| Number of input reads | ≥ 1,000,000 | Exclude (too shallow) |
| % of reads unmapped: too short | ≤ 30% | Flag as warning (possible adapter contamination) |

#### 8.3 Per-tissue QC Summary

After all alignments for a tissue complete, generate a summary:
```
Tissue: liver tissues
Total samples queried:  400
Download succeeded:     385
Alignment succeeded:    372
Mapping rate ≥ 60%:     341
Final included:         341 ✓ (target: 100-200)
```

If fewer than 100 samples pass, consider lowering the mapping rate threshold to 50% or adding more accessions to the manifest.

---

### 9. Cost Estimation

#### 9.1 Compute Costs

**Stage 1: SRA Download + FASTQ Conversion**

- Instance: c6i.2xlarge Spot ≈ $0.10/hr
- Runtime per sample: ~20 minutes average (varies by file size)
- Total: 7,250 × (20/60) hr × $0.10 = **~$242**

**Stage 2: STAR Alignment**

- Instance: r6i.4xlarge Spot ≈ $0.30/hr
- Runtime per sample: ~30 minutes average (15 min for small files, 60 min for large)
- Total: 7,250 × (30/60) hr × $0.30 = **~$1,088**

**Stage 3: DESeq2 Normalization**

- Instance: r6i.xlarge On-Demand ≈ $0.32/hr
- Runtime per tissue: ~10 minutes
- Total: 20 × (10/60) hr × $0.32 = **~$1.07**

**STAR Index Generation (one-time)**

- Instance: r6i.4xlarge On-Demand ≈ $1.01/hr × 1 hr = **~$1.01**

| Stage | Estimated Cost |
|---|---|
| Stage 1: Download | $242 |
| Stage 2: Alignment | $1,088 |
| Stage 3: Normalization | $1 |
| Index generation | $1 |
| **Compute subtotal** | **~$1,332** |

#### 9.2 Storage Costs

| Item | Size | Duration | Monthly rate | Cost |
|---|---|---|---|---|
| FASTQ on S3 (temporary) | ~17 TB peak, but pipelined to ~2 TB avg | ~1 week | $0.023/GB | ~$11 |
| Gene counts on S3 | 7 GB | Permanent | $0.023/GB | <$1 |
| STAR index on S3 | 30 GB | Permanent | $0.023/GB | <$1 |
| Normalized matrices on S3 | 1 GB | Permanent | $0.023/GB | <$1 |
| EBS scratch (attached to instances) | Included in instance cost above | — | — | ~$0* |

*EBS costs are minimal since volumes are provisioned only while instances run.

#### 9.3 Data Transfer Costs

- SRA downloads from NCBI AWS (S3 in us-east-1): **$0** (same region, public data)
- S3 ↔ EC2 within us-east-1: **$0**
- Final download of results to local machine: 1 GB × $0.09/GB = **<$1**

#### 9.4 Other AWS Services

| Service | Estimated Cost |
|---|---|
| Step Functions (state transitions) | ~$5 |
| CloudWatch Logs | ~$10 |
| ECR storage | <$1 |

#### 9.5 Total Estimated Cost

| Category | Cost |
|---|---|
| Compute | $1,332 |
| Storage | $13 |
| Data transfer | $0 |
| Other services | $16 |
| **Total** | **~$1,361** |

**Buffer recommendation:** Budget $1,800–$2,000 to account for retries, Spot price fluctuations, and potential need to re-run failed subsets.

---

### 10. Testing Strategy

#### 10.1 Phase 1: Single-Sample Smoke Test

**Goal:** Validate all three stages work end-to-end on one sample.

1. Pick one small SRA accession (~500 MB, known good quality, e.g., from "liver tissues")
2. Manually run each stage container locally (Docker) to verify:
   - `prefetch` + `fasterq-dump` produce valid paired-end FASTQs
   - STAR alignment completes with reasonable mapping rate
   - `ReadsPerGene.out.tab` has expected format
3. Deploy to AWS Batch and run the single sample through the full pipeline
4. Verify S3 outputs, logs, and QC metrics

**Expected time:** 1–2 hours

#### 10.2 Phase 2: Single-Tissue Pilot (1 tissue, ~400 samples)

**Goal:** Validate parallelism, error handling, and end-to-end data flow.

1. Select one tissue (e.g., "liver tissues") with its full manifest (~400 accessions)
2. Run the complete pipeline with production concurrency settings
3. Validate:
   - Download success rate (expect >90%)
   - Alignment success rate (expect >85%)
   - QC filtering yields 100–200 passing samples
   - DESeq2 normalization produces valid output matrix
   - S3 lifecycle cleanup occurs correctly
   - Spot interruption handling works (force-terminate one instance mid-job)
   - CloudWatch logs and metrics are captured
4. Measure actual per-sample runtimes and compare to estimates
5. Verify cost against per-tissue estimate (~$68)

**Expected time:** 4–8 hours (wall clock, depending on concurrency)

#### 10.3 Phase 3: Multi-Tissue Scale Test (5 tissues)

**Goal:** Validate scaling, concurrency controls, and resource limits.

1. Run 5 tissues simultaneously
2. Monitor AWS Batch queue depths, instance scaling, and Spot availability
3. Verify no resource contention issues (e.g., S3 request rate limits)
4. Confirm that the pipeline handles the expected failure modes across a larger sample

**Expected time:** 8–12 hours

#### 10.4 Phase 4: Full Run (20 tissues)

Deploy the complete pipeline for all 7,250 samples.

**Expected wall-clock time:** 24–48 hours depending on Spot availability and NCBI rate limits.

---

### 11. Operational Runbook

#### 11.1 Pipeline Launch Checklist

- [ ] STAR index built and uploaded to S3
- [ ] Docker images built, tested, pushed to ECR
- [ ] AWS Batch compute environments, job queues, and job definitions created
- [ ] Per-tissue manifest files generated and uploaded to S3
- [ ] IAM roles configured (Batch execution role, instance role with S3 access)
- [ ] CloudWatch alarms and SNS topics configured
- [ ] S3 lifecycle policies applied
- [ ] Smoke test (Phase 1) passed
- [ ] Budget alerts configured in AWS Cost Explorer

#### 11.2 During Execution

- Monitor AWS Batch dashboard for job status
- Watch CloudWatch for error rate spikes
- Check Spot interruption rate — if >20%, consider switching to On-Demand for alignment
- Periodically check S3 storage usage to ensure FASTQ cleanup is working

#### 11.3 Post-Execution

- Generate per-tissue QC summary reports
- Verify all 20 normalized count matrices are present
- Validate matrix dimensions (genes × samples) for each tissue
- Download final results from S3
- Terminate compute environments and delete EBS volumes
- Archive logs to S3 Glacier

---

### 12. Potential Optimizations

1. **Chained Stage 1+2 in a single job**: Instead of uploading FASTQs to S3 and re-downloading them for alignment, run download + alignment on the same instance. This eliminates ~17 TB of S3 intermediate storage and two transfer steps. The trade-off is needing r6i.4xlarge (128 GB RAM) for the combined job, even though downloading alone only needs 16 GB. Given that alignment dominates the cost, this is likely cost-neutral and simplifies data flow.

2. **Array jobs**: AWS Batch Array Jobs can submit all samples for a tissue as a single array, reducing Step Functions state transitions and simplifying the orchestration.

3. **Graviton instances**: r7g/r6g (ARM) instances offer ~20% better price/performance. STAR and SRA Toolkit both compile for ARM/aarch64. Requires building ARM Docker images.

4. **Pre-filtering with FastQC**: Run a lightweight quality check before the expensive STAR alignment. However, FastQC adds per-sample overhead and most quality issues (non-human data, low complexity) are only detectable via alignment anyway.

5. **S3 Transfer Acceleration**: Not needed since all data stays within us-east-1.

6. **Multi-sample STAR runs**: STAR can align multiple samples in series without reloading the genome index (using `--readFilesManifest`). Batching 5–10 samples per instance amortizes the index loading time but complicates error handling and job scheduling.
